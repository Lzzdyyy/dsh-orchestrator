// 宿主子智能体模型授权的等价实现（PR #5 定稿 v3 / A 路线，2026-12-05）。
//
// 为什么不用 import 宿主包：
//   ① node_modules 内的 .ts 会被 Node 核心拒绝（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）；
//   ② @deepseek-ai/dsh-tool-subagent 的 lib/index.js 只导出 Config/apply/inject/name，
//      assertAllowedModelSelection / preflightChildLlmRoute 没有出口；
//   ③ 深路径 ./lib/index.js 被 package exports 挡住（ERR_PACKAGE_PATH_NOT_EXPORTED）。
// 所以这里只做三件事：
//   1) 从协调者会话自己的事件里读宿主写下的授权集合（事件名 + payload 见下）；
//   2) 按宿主判据的同一套语义自行判定（逐条对照见函数注释，宿主行号都是「语义参照」）；
//   3) 预检直接调宿主公开服务 llm.resolveCallConfig（不需要包）。
import { sessionEventsOf } from './session-events.ts'

/** 宿主在 agent/created 时写入的会话事件名。语义参照：model-selection-settings.ts:73。 */
const WORKER_POLICY_EVENT = 'subagent/model-selection-policy'

/** worker pin 的三个键：形状校验（dispatch）与角色默认路由（parseRoles）都从这里取，不再各写一份白名单。 */
const WORKER_PIN_KEYS = Object.freeze(['provider', 'model', 'reasoningEffort'])

/** worker pin：宿主子智能体路由的三键（reasoningEffort 省略 = 不传）。 */
export interface WorkerPin {
  provider: string
  model: string
  reasoningEffort?: string
}

/** 策略白名单里的一条路由。 */
export interface RoutePair {
  provider: string
  model: string
}

/** 父路由：最新请求 header 的 provider/model 优先，agent creation options 兜底（两键都可能读不到）。 */
export interface ParentRoute {
  provider?: string
  model?: string
}

/** 协调者 agent 的最小结构（只读 session.requestHeader 与 options）。 */
export interface CoordinatorAgentLike {
  session?: { requestHeader?: () => { config?: ParentRoute } | undefined }
  options?: ParentRoute
}

/** 策略读数四态（{@link readAllowedRoutes} 的 `kind`）。 */
export type PolicyKind = 'present' | 'none' | 'invalid' | 'unreadable'

/** 策略读数：只有 `present` 带可用白名单。 */
export type PolicyRead =
  | { kind: 'unreadable' }
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'present', routes: RoutePair[] }

/** 宿主 llm 服务里本模块用到的唯一方法。 */
export interface LlmResolveCallConfig {
  resolveCallConfig(config: { provider: string, model: string, reasoningEffort?: string }, signal?: AbortSignal): Promise<unknown>
}

/** 可选的 llm 服务（读不到时 fail closed）。 */
export interface LlmRegistryLike {
  resolveCallConfig?: LlmResolveCallConfig['resolveCallConfig']
}

const recordOf = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
)

/**
 * 判「为什么不是合法 worker pin」：合法返回 `undefined`，否则返回一句可读原因。
 * 判据与派发期形状校验同一套（dispatch.ts 的 `validateWorkerShape`）：非对象/数组、白名单外键、
 * provider/model 缺失、任一值不是「非空且无首尾空白的字符串」都不合法。
 * 拆出来只为一件事：角色库要按角色逐个报原因（`parseRoles` 的 warn），而 dispatch 只需要布尔结果。
 */
export function workerPinProblem(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '不是对象'
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).find(key => !WORKER_PIN_KEYS.includes(key))
  if (unknown !== undefined) return `含不认识的键 ${unknown}`
  for (const key of ['provider', 'model']) {
    if (!Object.hasOwn(record, key)) return `缺 ${key}`
  }
  for (const key of WORKER_PIN_KEYS) {
    if (!Object.hasOwn(record, key)) continue
    const text = record[key]
    if (typeof text !== 'string' || text === '' || text !== text.trim()) {
      return `${key} 必须是非空且无首尾空白的字符串`
    }
  }
  return undefined
}

/**
 * 从任意值里挑出 worker pin：判据见 {@link workerPinProblem}（合法才挑，形状非法返回 `undefined`）。
 * **不抛错**——调用方自己决定是「拒」还是「忽略」（角色库的非法 worker 只丢默认路由）。
 */
export function pickWorkerPin(value: unknown): WorkerPin | undefined {
  if (workerPinProblem(value) !== undefined) return undefined
  const record = value as Record<string, unknown>
  const provider = record.provider
  const model = record.model
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const pin: WorkerPin = { provider, model }
  const effort = record.reasoningEffort
  if (typeof effort === 'string') pin.reasoningEffort = effort
  return pin
}

const policyCache = new WeakMap<object, PolicyRead>()

/**
 * 策略路由项的取值规则（**不含 trim**）：`provider` / `model` 各须是非空字符串，合法才返回值对象。
 * 策略读取侧（{@link readAllowedRoutes}）与展示侧（`model-routes`）共用这一条；
 * worker pin 另用 {@link workerPinProblem}（多一条「无首尾空白」），两者不合并。
 */
export function routePairOf(value: unknown): RoutePair | undefined {
  const record = recordOf(value)
  const provider = typeof record?.provider === 'string' ? record.provider : ''
  const model = typeof record?.model === 'string' ? record.model : ''
  return provider === '' || model === '' ? undefined : { provider, model }
}

/** 单态语义行：路由来源 + 可选错误码/说明。 */
export interface PolicyKindEntry {
  routes: 'policy' | 'parent'
  dispatchCode?: string
  modelCode?: string
  modelMessage?: string
  note?: boolean
}

/**
 * 策略读数四态（{@link readAllowedRoutes} 的 `kind`）的**唯一语义表**：新增一种 kind 只在这里加一行。
 *   - `routes`：展示侧用哪份路由（`'policy'` = 策略里的，`'parent'` = 回落父路由，仍给一条可派的）；
 *   - `dispatchCode`：派发期拒派码（读得到策略的 `present` / `none` 没有，返回 `undefined`）；
 *   - `modelCode` / `modelMessage`：`model_routes` 的错误码与说明；
 *   - `note`：展示侧是否附「未授权其它模型」。
 */
export const POLICY_KINDS = Object.freeze({
  present: Object.freeze({ routes: 'policy' }),
  none: Object.freeze({ routes: 'parent', note: true }),
  invalid: Object.freeze({
    routes: 'parent',
    dispatchCode: 'WORKER_NOT_AUTHORIZED',
    modelCode: 'MODEL_SELECTION_POLICY_INVALID',
    modelMessage: '会话里的 subagent/model-selection-policy 事件 payload 损坏（allowedModels 为空或含非字符串 provider/model）：派发期会报 WORKER_NOT_AUTHORIZED，别依赖这份清单填 worker',
  }),
  unreadable: Object.freeze({
    routes: 'parent',
    dispatchCode: 'WORKER_UNSUPPORTED',
    modelCode: 'MODEL_SELECTION_POLICY_UNREADABLE',
    modelMessage: '读不到会话事件通道（ownEvents/snapshotEvents/events 都不可用）：派发期会报 WORKER_UNSUPPORTED，不能显式指定 worker',
  }),
} satisfies Readonly<Record<PolicyKind, Readonly<PolicyKindEntry>>>)

/** 查四态语义：未知 kind 显式失败（漏改必须报错，不能静默当成「无策略」放行）。 */
export function policyKindOf(kind: PolicyKind): PolicyKindEntry {
  const entry: PolicyKindEntry | undefined = POLICY_KINDS[kind]
  if (entry === undefined) {
    throw new Error(`未知的策略读数状态 ${kind}：请在 worker-authorizer 的 POLICY_KINDS 补一行`)
  }
  return entry
}

/** kind → 派发期拒派码（`present` / `none` 返回 `undefined`：读得到策略，交给白名单判定）。 */
export function policyCodeOf(kind: PolicyKind): string | undefined {
  return policyKindOf(kind).dispatchCode
}

/**
 * 读本会话的授权集合。取**第一条** `subagent/model-selection-policy`（宿主只写一次，
 * 投影也是「先到先得」，语义参照：model-selection-state.ts:38-46）。
 *   - unreadable：事件读通道不可用；
 *   - none：会话没有写策略（= 设置关闭，或会话建立于开启之前）；
 *   - invalid：事件在但 payload 坏（空数组/非字符串 id）；
 *   - present：可用白名单。
 */
export function readAllowedRoutes(session: unknown): PolicyRead {
  const key = recordOf(session)
  if (key === undefined) return { kind: 'unreadable' }
  const cached = policyCache.get(key)
  if (cached !== undefined) return cached
  const events = sessionEventsOf(key)
  if (events === undefined) return { kind: 'unreadable' } // 不缓存：形状可能是暂时性的
  const event = events.find(candidate => candidate?.type === WORKER_POLICY_EVENT)
  let result: PolicyRead
  if (event === undefined) {
    result = { kind: 'none' }
  } else {
    const data = recordOf(event.data)
    const routes = data?.allowedModels
    const pairs = Array.isArray(routes) ? routes.map(routePairOf) : []
    const valid = pairs.length > 0 && pairs.every(pair => pair !== undefined)
    result = valid
      ? { kind: 'present', routes: pairs.filter((pair): pair is RoutePair => pair !== undefined) }
      : { kind: 'invalid' }
  }
  // 策略一旦写下就不再变（宿主只在 agent/created 写一次），按会话对象缓存。
  // **不缓存 `none`**：会话刚建、策略事件还没落地时读到的是「无策略」，缓存下来会把这一档钉死，
  // 之后事件到了也看不见（表现为新会话里钉了路由的角色一直显示不可派发）。只有事件已在的两态才稳定。
  if (result.kind !== 'none') policyCache.set(key, result)
  return result
}

/**
 * 父路由：最新请求 header 的 provider/model 优先，agent creation options 兜底。
 * 语义参照（不 import）：dsh-subagent child-agent.ts:68-85（`parentAgentOptionsForDelegation`）。
 * @param agent - 派发这条任务的协调者 agent。
 */
export function parentRouteOf(agent: CoordinatorAgentLike | undefined): ParentRoute {
  let config: ParentRoute | undefined
  try {
    config = agent?.session?.requestHeader?.()?.config
  } catch {
    config = undefined
  }
  if (config !== undefined && config !== null) return { provider: config.provider, model: config.model }
  return { provider: agent?.options?.provider, model: agent?.options?.model }
}

/**
 * 授权判定。语义参照（不 import）：dsh-tool-subagent model-selection.ts:136-150
 * （`assertAllowedModelSelection`）：
 *   - `routes === undefined`（无策略）→ 只允许 provider 与 model 都等于父路由；
 *   - 有策略 → 必须精确命中 `routes` 里某一项（逐字段严格相等，不做前缀/大小写归一）。
 * @returns 是否允许（不抛；错误码映射在 {@link workerRouteProblem}）。
 */
export function workerRouteAllowed(routes: readonly RoutePair[] | undefined, parentRoute: ParentRoute, pin: WorkerPin): boolean {
  return routes === undefined
    ? pin.provider === parentRoute.provider && pin.model === parentRoute.model
    : routes.some(route => route.provider === pin.provider && route.model === pin.model)
}

/**
 * 路由预检：只走「显式选择」分支——不继承父 effort、不物化默认值。
 * 语义参照（不 import）：model-selection.ts:173-193（`preflightChildLlmRoute`，
 * `inheritParentReasoningEffort=false` 的分支，对应工具层 index.ts:303）。
 * 参数形状与宿主一致：`reasoningEffort` 省略即不传（由子 Agent 自己解析模型默认）。
 * @throws 宿主 LlmError（NO_ADAPTER / UNSUPPORTED_REASONING_EFFORT / INVALID_MODEL_* …）或 AbortError。
 */
async function preflightWorkerRoute(llm: LlmResolveCallConfig, pin: WorkerPin, signal: AbortSignal | undefined): Promise<void> {
  await llm.resolveCallConfig({
    provider: pin.provider,
    model: pin.model,
    ...(pin.reasoningEffort === undefined ? {} : { reasoningEffort: pin.reasoningEffort }),
  }, signal)
}

/** 派发期路由校验的入参。 */
export interface WorkerRouteProblemOptions {
  session?: unknown
  parent?: CoordinatorAgentLike
  pin?: WorkerPin
  registry?: LlmRegistryLike
  signal?: AbortSignal
}

/**
 * **派发期的路由校验出口（唯一）**：读会话策略 → 拒派码 → 白名单判定 → 宿主路由预检。
 * 返回 `undefined` = 可派；否则返回拒派错误码（`WORKER_UNSUPPORTED` / `WORKER_NOT_AUTHORIZED` /
 * `WORKER_ROUTE_UNAVAILABLE`），由调用方抛成错误——码集合只在这里决定。
 *
 * abort 语义原样保留：预检期间被取消时**透传原错误**（AbortError 不是路由不可兑现）。
 * 新增一条拒派规则只改这里（dispatch 不再有 if 链，也不做错误码映射）。
 */
export async function workerRouteProblem({ session, parent, pin, registry, signal }: WorkerRouteProblemOptions = {}): Promise<string | undefined> {
  if (typeof registry?.resolveCallConfig !== 'function') return 'WORKER_UNSUPPORTED'
  const read = readAllowedRoutes(session)
  const policyCode = policyCodeOf(read.kind)
  if (policyCode !== undefined) return policyCode
  if (pin === undefined) return 'WORKER_NOT_AUTHORIZED'
  const routes = read.kind === 'present' ? read.routes : undefined
  if (!workerRouteAllowed(routes, parentRouteOf(parent), pin)) return 'WORKER_NOT_AUTHORIZED'
  try {
    await preflightWorkerRoute(registry as LlmResolveCallConfig, pin, signal)
  } catch (error) {
    if (signal?.aborted === true) throw error
    return 'WORKER_ROUTE_UNAVAILABLE'
  }
  return undefined
}

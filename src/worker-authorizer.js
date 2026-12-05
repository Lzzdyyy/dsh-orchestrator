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
import { sessionEventsOf } from './session-events.js'

/** 宿主在 agent/created 时写入的会话事件名。语义参照：model-selection-settings.ts:73。 */
const WORKER_POLICY_EVENT = 'subagent/model-selection-policy'

/** worker pin 的三个键：形状校验（dispatch）与角色默认路由（parseRoles）都从这里取，不再各写一份白名单。 */
export const WORKER_PIN_KEYS = Object.freeze(['provider', 'model', 'reasoningEffort'])

/**
 * 判「为什么不是合法 worker pin」：合法返回 `undefined`，否则返回一句可读原因。
 * 判据与派发期形状校验同一套（dispatch.js 的 `validateWorkerShape`）：非对象/数组、白名单外键、
 * provider/model 缺失、任一值不是「非空且无首尾空白的字符串」都不合法。
 * 拆出来只为一件事：角色库要按角色逐个报原因（`parseRoles` 的 warn），而 dispatch 只需要布尔结果。
 * @returns {string | undefined}
 */
export function workerPinProblem(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return '不是对象'
  const unknown = Object.keys(value).find(key => !WORKER_PIN_KEYS.includes(key))
  if (unknown !== undefined) return `含不认识的键 ${unknown}`
  for (const key of ['provider', 'model']) {
    if (!Object.hasOwn(value, key)) return `缺 ${key}`
  }
  for (const key of WORKER_PIN_KEYS) {
    if (!Object.hasOwn(value, key)) continue
    const text = value[key]
    if (typeof text !== 'string' || text === '' || text !== text.trim()) {
      return `${key} 必须是非空且无首尾空白的字符串`
    }
  }
  return undefined
}

/**
 * 从任意值里挑出 worker pin：判据见 {@link workerPinProblem}（合法才挑，形状非法返回 `undefined`）。
 * **不抛错**——调用方自己决定是「拒」还是「忽略」（角色库的非法 worker 只丢默认路由）。
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 */
export function pickWorkerPin(value) {
  if (workerPinProblem(value) !== undefined) return undefined
  const pin = {}
  for (const key of WORKER_PIN_KEYS) {
    if (!Object.hasOwn(value, key)) continue
    pin[key] = value[key]
  }
  return pin
}

const policyCache = new WeakMap()

/**
 * 读本会话的授权集合。取**第一条** `subagent/model-selection-policy`（宿主只写一次，
 * 投影也是「先到先得」，语义参照：model-selection-state.ts:38-46）。
 * @returns { kind: 'unreadable' | 'none' | 'invalid' | 'present', routes?: {provider,model}[] }
 *   - unreadable：事件读通道不可用；
 *   - none：会话没有写策略（= 设置关闭，或会话建立于开启之前）；
 *   - invalid：事件在但 payload 坏（空数组/非字符串 id）；
 *   - present：可用白名单。
 */
export function readAllowedRoutes(session) {
  const cached = policyCache.get(session)
  if (cached !== undefined) return cached
  const events = sessionEventsOf(session)
  if (events === undefined) return { kind: 'unreadable' } // 不缓存：形状可能是暂时性的
  const event = events.find(candidate => candidate?.type === WORKER_POLICY_EVENT)
  let result
  if (event === undefined) {
    result = { kind: 'none' }
  } else {
    const routes = event.data?.allowedModels
    const valid = Array.isArray(routes) && routes.length > 0
      && routes.every(route => typeof route?.provider === 'string' && route.provider !== ''
        && typeof route?.model === 'string' && route.model !== '')
    result = valid
      ? { kind: 'present', routes: routes.map(route => ({ provider: route.provider, model: route.model })) }
      : { kind: 'invalid' }
  }
  // 策略一旦写下就不再变（宿主只在 agent/created 写一次），按会话对象缓存。
  policyCache.set(session, result)
  return result
}

/**
 * 父路由：最新请求 header 的 provider/model 优先，agent creation options 兜底。
 * 语义参照（不 import）：dsh-subagent child-agent.ts:68-85（`parentAgentOptionsForDelegation`）。
 * @param agent - 派发这条任务的协调者 agent。
 * @returns {{ provider?: string, model?: string }}
 */
export function parentRouteOf(agent) {
  let config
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
 * @returns 是否允许（不抛；错误码映射由 dispatch 负责）。
 */
export function workerRouteAllowed(routes, parentRoute, pin) {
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
export async function preflightWorkerRoute(llm, pin, signal) {
  await llm.resolveCallConfig({
    provider: pin.provider,
    model: pin.model,
    ...(pin.reasoningEffort === undefined ? {} : { reasoningEffort: pin.reasoningEffort }),
  }, signal)
}

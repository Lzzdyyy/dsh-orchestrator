// 只读工具 `model_routes`：列本会话可派发的 provider/model + effort 档位。
//
// 数据源只有两处（都不读配置文件 / settings.yaml）：
//   ① 会话冻结策略：宿主在 agent/created 写下的 `subagent/model-selection-policy` 事件，
//      读取复用 kernel/worker-authorizer 的 `readAllowedRoutes`（与派发期授权判定同一份读取）；
//   ② 宿主 llm 注册表：`llm.resolveModelInfo(provider, model)` 给出的 reasoning.efforts / defaultEffort。
//
// 为什么是工具而不是每回合注入一行：派发路由是「按需查」的事实，常驻提示词要付每轮成本。
// 本模块只在协调者显式调用时读一次，不碰任何提示词（提示词码点零增长）、不写配置、不派任务。
//
// 只对协调者开放（预设层 deny + 执行层 `requireMain`，与 role_manage 同口径的纵深防御）：
// 读的是「本会话能派什么模型」，子会话据此挑路由会绕过协调者的授权判定。
import { z } from 'zod'
import { assertNever, attemptAsync, attemptMessage } from '../../../kernel/src/result.ts'
import { parentRouteOf, policyKindOf, readAllowedRoutes, routePairOf } from '../../../kernel/src/worker-authorizer.ts'
import type { RoutePair } from '../../../kernel/src/worker-authorizer.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolAgent, ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import type { LlmRegistryLike, ToolDeps } from './deps.ts'

/** 工具名（preset-tools 的 worker/能力包预设按这个名字遮挡）。 */
const MODEL_ROUTES_TOOL = 'model_routes'

/** 无冻结策略（老会话 / 设置关闭）时的说明：只有父会话自己的路由可派。 */
const NO_OTHER_MODEL_NOTE = '未授权其它模型：会话没有冻结策略，只有父会话自己的 provider/model 可派'

/** llm 注册表不可用时给原因，不编造 effort 档位。 */
const REGISTRY_UNAVAILABLE_REASON = 'llm 服务不可用（ctx.get("llm") 没有 resolveModelInfo）'

/** 注册表没给该模型任何档位时的说明（与「读取失败」分开，后者带宿主原因）。 */
const NO_EFFORT_REASON = '该模型没有 reasoning 档位（宿主注册表未声明）'

/** 入参（zod 真源）：唯一的可选 provider 过滤；非字符串视同没给。 */
const ArgsSchema = z.object({ provider: z.string().trim().min(1).optional().catch(undefined) })

/** 宿主注册表返回值（zod 真源）：只取 reasoning 两键，坏形状/缺字段一律当作「没声明」。 */
const ModelInfoSchema = z.object({
  reasoning: z.object({
    efforts: z.array(z.unknown()).optional(),
    defaultEffort: z.string().optional().catch(undefined),
  }).optional(),
}).catch({ reasoning: undefined })

/** effort 档位条目：只认非空字符串 id（宿主返回任意值，坏条目丢掉）。 */
const EffortEntrySchema = z.object({ id: z.string().min(1) })

const effortIdsOf = (entries: unknown): string[] =>
  z.array(z.unknown()).catch([]).parse(entries).flatMap(entry => {
    const parsed = EffortEntrySchema.safeParse(entry)
    return parsed.success ? [parsed.data.id] : []
  })

/** 单条路由的 effort 读数：声明了 / 没声明 / 读取失败（三态都要如实进回执）。 */
type EffortRead =
  | { kind: 'ok'; efforts: string[]; defaultEffort: string | null }
  | { kind: 'none'; defaultEffort: string | null }
  | { kind: 'failed'; reason: string }

/** effort 读数 → 路由行字段：ok 给档位；none/failed 都空档位 + 原因，不编造。 */
const effortFieldsOf = (read: EffortRead): { efforts: string[]; defaultEffort: string | null; effortReason?: string } => {
  switch (read.kind) {
    case 'ok': return { efforts: read.efforts, defaultEffort: read.defaultEffort }
    case 'none': return { efforts: [], defaultEffort: read.defaultEffort, effortReason: NO_EFFORT_REASON }
    case 'failed': return { efforts: [], defaultEffort: null, effortReason: read.reason }
    default: return assertNever(read)
  }
}

type ResolveModelInfo = NonNullable<LlmRegistryLike['resolveModelInfo']>

/** 单条路由的 effort 档位。失败只丢这一条的档位（给原因），不拖垮整次查询。 */
async function effortsOf(resolve: ResolveModelInfo, route: RoutePair, signal?: AbortSignal): Promise<EffortRead> {
  const info = await attemptAsync(async () =>
    ModelInfoSchema.parse(await resolve(route.provider, route.model, signal)))
  if (!info.ok) return { kind: 'failed', reason: `resolveModelInfo 失败：${attemptMessage(info)}` }
  const defaultEffort = info.value.reasoning?.defaultEffort ?? null
  const efforts = effortIdsOf(info.value.reasoning?.efforts)
  return efforts.length === 0 ? { kind: 'none', defaultEffort } : { kind: 'ok', efforts, defaultEffort }
}

/** 宿主 llm 注册表：拿不到（服务缺失）返回 undefined；拿到时收窄成必存在的读取函数。 */
const registryOf = (llm: LlmRegistryLike | undefined): ResolveModelInfo | undefined => (
  typeof llm?.resolveModelInfo === 'function' ? llm.resolveModelInfo.bind(llm) : undefined
)

/** 注册表整体不可用时每条路由共用的读数（不编造档位，逐条给同一原因）。 */
const REGISTRY_UNAVAILABLE_READ: EffortRead = { kind: 'failed', reason: REGISTRY_UNAVAILABLE_REASON }

/** `listModelRoutes` 的入参。 */
interface ListModelRoutesOptions {
  agent?: ToolAgent
  llm?: LlmRegistryLike
  provider?: string
  signal?: AbortSignal
}

/**
 * 列本会话可派发路由（纯读：不写配置、不改角色、不派任务）。
 *
 * 降级口径（都不静默）：
 *   - 无冻结策略 → 只列父路由 + `policy.note`「未授权其它模型」，`inPolicy:false`；
 *   - 注册表不可用 → 路由照列，`registry.available:false` + 原因，每条 `effortReason` 同一个原因；
 *   - 策略事件损坏（invalid / unreadable）→ `ok:false` + 错误码 + 派发期后果，仍返回父路由（不给空列表）。
 */
async function listModelRoutes({ agent, llm, provider, signal }: ListModelRoutesOptions = {}): Promise<Record<string, unknown>> {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  // 四态的取值/错误码/文案都来自 worker-authorizer 的 POLICY_KINDS（新增 kind 只改那一处）。
  const entry = policyKindOf(policy.kind)
  const inPolicy = policy.kind === 'present'
  const parent = routePairOf(parentRouteOf(agent))
  const routes = inPolicy ? policy.routes : parent === undefined ? [] : [parent]
  const result = entry.modelCode === undefined
    ? { ok: true }
    : { ok: false, code: entry.modelCode, message: entry.modelMessage }
  const all = routes.map(route => ({ ...route, inPolicy }))
  const wanted = provider ?? ''
  const filtered = wanted === '' ? all : all.filter(route => route.provider === wanted)
  const registry = registryOf(llm)
  const withEfforts = await Promise.all(filtered.map(async row => ({
    ...row,
    ...effortFieldsOf(registry === undefined ? REGISTRY_UNAVAILABLE_READ : await effortsOf(registry, row, signal)),
  })))
  const output: Record<string, unknown> = {
    ...result,
    policy: {
      kind: policy.kind,
      ...(entry.note === true ? { note: NO_OTHER_MODEL_NOTE } : {}),
    },
    registry: registry === undefined
      ? { available: false, reason: REGISTRY_UNAVAILABLE_REASON }
      : { available: true },
    routes: withEfforts,
    count: withEfforts.length,
  }
  if (wanted !== '') output.providerFilter = wanted
  if (withEfforts.length === 0) {
    output.note = all.length === 0
      ? '没有可派发路由：会话策略不可用且父路由也取不到'
      : `provider=${wanted} 下没有可派发路由（本会话共 ${all.length} 条）`
  }
  return output
}

/** 首句说清「返回什么」；参数面只有一个可选过滤，越少越好。 */
const MODEL_ROUTES_TOOL_DESC = '返回本会话可派发的 provider/model/effort 档位（只读）：数据源只有会话冻结策略 subagent/model-selection-policy 与宿主 llm 注册表，不读配置文件、不写任何东西。不传参数列出全部可派发路由（每条带 provider/model、是否在冻结策略内 inPolicy、efforts 档位与默认档 defaultEffort）；provider 只列该 provider 下的路由。无策略的老会话只返回父路由并注明未授权其它模型；注册表不可用或策略事件损坏时给原因/错误码。'

export function createModelRoutesTool(deps: ToolDeps): ToolDefinition {
  const { llm, requireMain } = deps
  return wrap(MODEL_ROUTES_TOOL, MODEL_ROUTES_TOOL_DESC, objectSchema({
    provider: str('可选：只列这个 provider 下的路由；不传=全部'),
  }), async (args, exec) => {
    const denied = typeof requireMain === 'function' ? requireMain(exec) : undefined
    if (denied !== undefined) return denied
    const result = await listModelRoutes({
      agent: exec.agent,
      llm: llm?.(),
      provider: ArgsSchema.parse(args).provider,
      signal: exec.signal,
    })
    return JSON.stringify(result, null, 2)
  })
}

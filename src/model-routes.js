// 只读工具 `model_routes`：列本会话可派发的 provider/model + effort 档位。
//
// 数据源只有两处（都不读配置文件 / settings.yaml）：
//   ① 会话冻结策略：宿主在 agent/created 写下的 `subagent/model-selection-policy` 事件，
//      读取复用 src/worker-authorizer.js 的 `readAllowedRoutes`（与派发期授权判定同一份读取）；
//   ② 宿主 llm 注册表：`llm.resolveModelInfo(provider, model)` 给出的 reasoning.efforts / defaultEffort。
//
// 为什么是工具而不是每回合注入一行：派发路由是「按需查」的事实，常驻提示词要付每轮成本。
// 本模块只在协调者显式调用时读一次，不碰任何提示词（提示词码点零增长）、不写配置、不派任务。
import { parentRouteOf, readAllowedRoutes } from './worker-authorizer.js'
import { objectSchema, str, wrap } from './tool-kit.js'

/** 工具名（preset-tools 的 worker/能力包预设按这个名字遮挡）。 */
export const MODEL_ROUTES_TOOL = 'model_routes'

/** 策略读不出来时的错误码：明确可诊断，不返回空列表蒙混。 */
export const POLICY_ERROR_CODES = Object.freeze({
  invalid: 'MODEL_SELECTION_POLICY_INVALID',
  unreadable: 'MODEL_SELECTION_POLICY_UNREADABLE',
})

/** 无冻结策略（老会话 / 设置关闭）时的说明：只有父会话自己的路由可派。 */
export const NO_OTHER_MODEL_NOTE = '未授权其它模型：会话没有冻结策略，只有父会话自己的 provider/model 可派'

/** llm 注册表不可用时给原因，不编造 effort 档位。 */
export const REGISTRY_UNAVAILABLE_REASON = 'llm 服务不可用（ctx.get("llm") 没有 resolveModelInfo）'

const routeOf = value => ({
  provider: typeof value?.provider === 'string' ? value.provider : '',
  model: typeof value?.model === 'string' ? value.model : '',
})

const isRoute = route => route.provider !== '' && route.model !== ''

/** 宿主 llm 注册表：拿不到（服务缺失/形状不对）返回 undefined。 */
const registryOf = llm => (typeof llm?.resolveModelInfo === 'function' ? llm : undefined)

/**
 * 单条路由的 effort 档位。失败只丢这一条的档位（给原因），不拖垮整次查询。
 * @returns {Promise<{ efforts: string[], defaultEffort: string|null, effortReason?: string }>}
 */
async function effortsOf(registry, route, signal) {
  try {
    const info = await registry.resolveModelInfo(route.provider, route.model, signal)
    const efforts = Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts.map(item => item?.id).filter(id => typeof id === 'string' && id !== '')
      : []
    const defaultEffort = typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : null
    return efforts.length === 0
      ? { efforts, defaultEffort, effortReason: '该模型没有 reasoning 档位（宿主注册表未声明）' }
      : { efforts, defaultEffort }
  } catch (error) {
    return { efforts: [], defaultEffort: null, effortReason: `resolveModelInfo 失败：${error?.message ?? error}` }
  }
}

/**
 * 列本会话可派发路由（纯读：不写配置、不改角色、不派任务）。
 *
 * 降级口径（都不静默）：
 *   - 无冻结策略 → 只列父路由 + `policy.note`「未授权其它模型」，`inPolicy:false`；
 *   - 注册表不可用 → 路由照列，`registry.available:false` + 原因，每条 `effortReason` 同一个原因；
 *   - 策略事件损坏（invalid / unreadable）→ `ok:false` + 错误码 + 派发期后果，仍返回父路由（不给空列表）。
 * @param {object} [options]
 * @param {object} [options.agent] 协调者 agent（工具调用的 `exec.agent`）
 * @param {object} [options.llm] 宿主 llm 服务
 * @param {string} [options.provider] 可选过滤：只列这个 provider 的路由
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<object>} 结构化结果（见上）
 */
export async function listModelRoutes({ agent, llm, provider, signal } = {}) {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  const wanted = typeof provider === 'string' ? provider.trim() : ''
  let result
  let routes
  let inPolicy
  if (policy.kind === 'present') {
    routes = policy.routes.map(routeOf)
    inPolicy = true
    result = { ok: true }
  } else if (policy.kind === 'none') {
    routes = [routeOf(parentRouteOf(agent))]
    inPolicy = false
    result = { ok: true }
  } else {
    routes = [routeOf(parentRouteOf(agent))]
    inPolicy = false
    result = {
      ok: false,
      code: POLICY_ERROR_CODES[policy.kind],
      message: policy.kind === 'invalid'
        ? '会话里的 subagent/model-selection-policy 事件 payload 损坏（allowedModels 为空或含非字符串 provider/model）：派发期会报 WORKER_NOT_AUTHORIZED，别依赖这份清单填 worker'
        : '读不到会话事件通道（ownEvents/snapshotEvents/events 都不可用）：派发期会报 WORKER_UNSUPPORTED，不能显式指定 worker',
    }
  }
  const all = routes.filter(isRoute).map(route => ({ ...route, inPolicy }))
  const filtered = wanted === '' ? all : all.filter(route => route.provider === wanted)
  const registry = registryOf(llm)
  const withEfforts = await Promise.all(filtered.map(async route => ({
    ...route,
    ...(registry === undefined
      ? { efforts: [], defaultEffort: null, effortReason: REGISTRY_UNAVAILABLE_REASON }
      : await effortsOf(registry, route, signal)),
  })))
  const output = {
    ...result,
    policy: {
      kind: policy.kind,
      ...(policy.kind === 'none' ? { note: NO_OTHER_MODEL_NOTE } : {}),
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
export const MODEL_ROUTES_TOOL_DESC = '返回本会话可派发的 provider/model/effort 档位（只读）：数据源只有会话冻结策略 subagent/model-selection-policy 与宿主 llm 注册表，不读配置文件、不写任何东西。不传参数列出全部可派发路由（每条带 provider/model、是否在冻结策略内 inPolicy、efforts 档位与默认档 defaultEffort）；provider 只列该 provider 下的路由。无策略的老会话只返回父路由并注明未授权其它模型；注册表不可用或策略事件损坏时给原因/错误码。'

/**
 * @param {{ llm?: () => object }} ctx
 * @param {() => object} [ctx.llm] 宿主 llm 服务（惰性取，加载顺序不保证）
 */
export function createModelRoutesTool({ llm } = {}) {
  return wrap(MODEL_ROUTES_TOOL, MODEL_ROUTES_TOOL_DESC, objectSchema({
    provider: str('可选：只列这个 provider 下的路由；不传=全部'),
  }), async (args, exec) => {
    const result = await listModelRoutes({
      agent: exec?.agent,
      llm: llm?.(),
      provider: args.provider,
      signal: exec?.signal,
    })
    return JSON.stringify(result, null, 2)
  })
}

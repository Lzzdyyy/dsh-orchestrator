// 协调者专用工具 `role_manage`（list / save / delete）：编辑并持久化配置键 `roles`。
//
// 写入只有一条通道：校验完整角色表 → 注入的 `persistRoles` → `src/roles.js#saveRoles`
// → 宿主 `configEditor.edit`（与将来的角色 UI 同一入口）。工具不另写文件/配置。
//
// 保存后是否「立即生效」由调用方回读当前配置判定（volatile 引用 + `.get()`）：读回来不是新值
// 就如实回 `applied:'reload-required'`，不静默假装成功。
//
// 保存时校验（都是纯内存，不预检网络）：
//   - `id` 匹配 `^[a-z0-9][a-z0-9-]*$`、`responsibility` 非空；
//   - `worker` 形状（`workerPinProblem` / `pickWorkerPin`：与派发期形状校验同一实现）；
//   - `worker.provider/model` 必须在本会话冻结白名单内（`policyCodeOf` + `workerRouteAllowed`，
//     与派发期 `workerRouteProblem` 同一判据），越界回可派路由；
//   - `reasoningEffort` 模型明确不支持 → 拒并给档位；目录/模型未列 effort → 警告但放行
//     （宿主注释明确模型目录成员资格是建议性信息）。
//
// 角色库是授权面（worker 决定以后任务用哪个模型、responsibility 进别人的提示词），
// 所以执行层 `requireMain` 只放行协调者名单成员；预设层再 deny 一次（纵深防御）。
import {
  parentRouteOf, pickWorkerPin, policyCodeOf, policyKindOf, readAllowedRoutes, workerPinProblem, workerRouteAllowed,
} from '../worker-authorizer.js'
import { objectSchema, str, wrap } from '../tool-kit.js'

/** 工具名（preset-tools 的 worker/能力包预设按这个名字遮挡）。 */
export const ROLE_MANAGE_TOOL = 'role_manage'

/** 角色 id 规则（与 `parseRoles` 的读入口径一致：小写字母/数字/连字符）。 */
export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

const ROLE_ACTIONS = ['list', 'save', 'delete']

/** 校验失败：统一 `{ok:false, code, message, problems}`，让协调者一次改对。 */
const invalid = (code, message, extra = {}) => ({ ok: false, code, message, ...extra })

const routeList = routes => routes.map(route => ({ provider: route.provider, model: route.model }))

/**
 * 授权判定（**与派发期同一判据**）：四态拒派码来自 `policyCodeOf`，白名单判定来自
 * `workerRouteAllowed`（`routes === undefined` = 无策略，只允许父路由）。
 * 不调 `workerRouteProblem`：保存角色不发起宿主预检（网络），只看形状/白名单。
 * @returns {string | undefined} 拒派码（`undefined` = 可派）
 */
function routeCodeOf(policy, parent, worker) {
  const code = policyCodeOf(policy.kind)
  if (code !== undefined) return code
  return workerRouteAllowed(policy.routes, parent, worker) ? undefined : 'WORKER_NOT_AUTHORIZED'
}

/** 可派发判定：没钉路由 = 走协调者默认 worker（可派）；钉了路由要看本会话白名单。 */
function dispatchableOf(role, policy, parent) {
  if (role.worker === undefined) return { dispatchable: true, note: '没钉路由：派发用协调者默认 worker' }
  const code = routeCodeOf(policy, parent, role.worker)
  if (code === undefined) return { dispatchable: true }
  // 原因按四态语义表分三档：策略内的路由不命中 / 无策略（只许父路由）/ 策略本身不可用。
  const kind = policyKindOf(policy.kind)
  if (kind.routes === 'policy') {
    return { dispatchable: false, reason: `worker 不在本会话冻结白名单内（派发期会报 ${code}）` }
  }
  if (kind.modelCode === undefined) {
    return { dispatchable: false, reason: `本会话没有模型白名单：只有父路由可派（派发期会报 ${code}）` }
  }
  return { dispatchable: false, reason: '读不到本会话模型授权策略，无法判定（派发期会报 WORKER_UNSUPPORTED）' }
}

function listRoles(roles, agent) {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  const parent = parentRouteOf(agent)
  const items = roles().map(role => ({
    id: role.id,
    name: role.name,
    responsibility: role.responsibility,
    worker: role.worker ?? null,
    ...dispatchableOf(role, policy, parent),
  }))
  return { ok: true, count: items.length, roles: items, policy: { kind: policy.kind } }
}

/** 白名单校验：越界回可派路由；会话策略读不到时 fail closed（与派发期同取向）。 */
function routeProblemOf(agent, worker) {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  const parent = parentRouteOf(agent)
  if (routeCodeOf(policy, parent, worker) === undefined) return undefined
  const kind = policyKindOf(policy.kind)
  // 表里只有「策略本身不可用」的两态带展示错误码：它们连白名单都读不到，不能给可派路由。
  if (kind.modelCode !== undefined) {
    return invalid('ROLES_POLICY_UNREADABLE', '读不到本会话的模型授权策略（事件通道不可用或 payload 损坏），无法校验 worker：'
      + '去掉 worker 钉路由，或重启会话后再保存')
  }
  return invalid('ROLE_ROUTE_NOT_AUTHORIZED', kind.routes === 'policy'
    ? `worker ${worker.provider}/${worker.model} 不在本会话冻结白名单内；改用下面可派路由之一`
    : '本会话没有模型白名单：worker 只能等于父路由（或省略 worker）', {
    allowedRoutes: kind.routes === 'policy'
      ? routeList(policy.routes)
      : (parent.provider === undefined || parent.model === undefined ? [] : [parent]),
  })
}

/** effort 校验：明确不支持才拒；目录不可用/未列档位只警告（模型目录成员资格是建议性信息）。 */
async function effortProblemOf(llm, worker, signal) {
  if (worker.reasoningEffort === undefined) return undefined
  if (typeof llm?.resolveModelInfo !== 'function') {
    return { warning: 'MODEL_CATALOG_UNAVAILABLE：llm 服务不可用，未校验 reasoningEffort' }
  }
  let info
  try {
    info = await llm.resolveModelInfo(worker.provider, worker.model, signal)
  } catch {
    return { warning: 'MODEL_CATALOG_UNVERIFIED：模型不在宿主目录，未校验 reasoningEffort' }
  }
  const efforts = Array.isArray(info?.reasoning?.efforts)
    ? info.reasoning.efforts.map(item => item?.id).filter(id => typeof id === 'string' && id !== '')
    : []
  if (efforts.length === 0) {
    return { warning: 'MODEL_CATALOG_UNVERIFIED：宿主没列出该模型的 reasoning 档位，未校验 reasoningEffort' }
  }
  if (efforts.includes(worker.reasoningEffort)) return undefined
  return invalid('ROLE_EFFORT_UNSUPPORTED', `模型 ${worker.provider}/${worker.model} 不支持 reasoningEffort="${worker.reasoningEffort}"`, {
    efforts,
  })
}

/**
 * 把一次 save 入参归一成完整角色（更新时未给的字段沿用原值）。
 * @returns {{ role?: object, problems?: object[] }}
 */
function mergeRole(args, base) {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!ROLE_ID_PATTERN.test(id)) {
    return {
      problems: [{
        field: 'id',
        code: 'ROLE_ID_INVALID',
        message: 'id 必须匹配 ^[a-z0-9][a-z0-9-]*$（小写字母/数字/连字符，不能以连字符开头）',
      }],
    }
  }
  const responsibility = typeof args.responsibility === 'string' && args.responsibility.trim() !== ''
    ? args.responsibility.trim()
    : (base?.responsibility ?? '')
  if (responsibility === '') {
    return { problems: [{ field: 'responsibility', code: 'ROLE_RESPONSIBILITY_REQUIRED', message: 'responsibility 不能为空' }] }
  }
  const name = typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : (base?.name ?? id)
  const worker = args.worker === undefined ? base?.worker : args.worker
  if (worker !== undefined) {
    const problem = workerPinProblem(worker)
    if (problem !== undefined) {
      return { problems: [{ field: 'worker', code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${problem}` }] }
    }
  }
  return {
    role: {
      id,
      name,
      responsibility,
      // 形状已由 workerPinProblem 判过：用 pickWorkerPin 取同一份三键 pin（不另写一遍取值）。
      ...(worker === undefined ? {} : { worker: pickWorkerPin(worker) }),
    },
  }
}

/** 保存后回读比对：读回来不是这张表就说明本进程还没拿到新值（需重载插件），如实回报。 */
function appliedOf(roles, nextRoles) {
  return JSON.stringify(roles()) === JSON.stringify(nextRoles) ? 'immediate' : 'reload-required'
}

const APPLIED_NOTE = {
  immediate: '已写入配置并立即生效（本次未重启、未重载插件）',
  'reload-required': '配置已写入，但本进程读回来仍是旧值（版本不匹配）：需重载插件后才生效',
}

async function executeSave(args, { roles, persistRoles, llm, agent, signal }) {
  const existing = roles()
  const index = existing.findIndex(role => role.id === (typeof args.id === 'string' ? args.id.trim() : ''))
  const merged = mergeRole(args, index === -1 ? undefined : existing[index])
  if (merged.role === undefined) {
    return invalid('ROLES_INVALID', '角色参数不合法，未保存', { problems: merged.problems })
  }
  const role = merged.role
  const warnings = []
  if (role.worker !== undefined) {
    const routeProblem = routeProblemOf(agent, role.worker)
    if (routeProblem !== undefined) return routeProblem
    const effort = await effortProblemOf(llm, role.worker, signal)
    if (effort !== undefined && effort.ok === false) return effort
    if (effort?.warning !== undefined) warnings.push(effort.warning)
  }
  const nextRoles = index === -1 ? [...existing, role] : existing.map((item, at) => at === index ? role : item)
  const saved = await persistRoles(nextRoles)
  if (saved?.ok === false) return invalid(saved.code ?? 'ROLES_SAVE_FAILED', saved.message ?? '保存失败', { retryable: saved.retryable })
  const applied = appliedOf(roles, nextRoles)
  return {
    ok: true,
    action: 'save',
    outcome: index === -1 ? 'created' : 'updated',
    applied,
    note: APPLIED_NOTE[applied],
    role,
    count: nextRoles.length,
    ids: nextRoles.map(item => item.id),
    ...(warnings.length === 0 ? {} : { warnings }),
  }
}

async function executeDelete(args, { roles, persistRoles }) {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (id === '') return invalid('ROLES_INVALID', 'delete 需要 id', { problems: [{ field: 'id', code: 'ROLE_ID_REQUIRED', message: 'delete 需要 id' }] })
  const existing = roles()
  const nextRoles = existing.filter(role => role.id !== id)
  if (nextRoles.length === existing.length) {
    return invalid('ROLE_NOT_FOUND', `没有 id 为 "${id}" 的角色`, { available: existing.map(role => role.id) })
  }
  const saved = await persistRoles(nextRoles)
  if (saved?.ok === false) return invalid(saved.code ?? 'ROLES_SAVE_FAILED', saved.message ?? '保存失败', { retryable: saved.retryable })
  const applied = appliedOf(roles, nextRoles)
  return {
    ok: true,
    action: 'delete',
    applied,
    note: APPLIED_NOTE[applied],
    deleted: id,
    count: nextRoles.length,
    ids: nextRoles.map(role => role.id),
  }
}

/** 首句说清「做什么 + 写哪」；三个 action 都归约到「算好整张表 → 一次写」。 */
export const ROLE_MANAGE_TOOL_DESC = '管理专家角色库（配置键 roles；协调者专用）：单工具三动作 list / save / delete，'
  + '写入统一走 plugins 配置编辑（不写第二份存储、不碰 profile YAML）。'
  + 'list 返回全部角色（id/name/responsibility/worker + 是否可派发 dispatchable）；'
  + 'save 按 id 新增或更新（更新时未给的字段沿用原值）：id 必须匹配 ^[a-z0-9][a-z0-9-]*$、responsibility 必填，'
  + 'worker.provider/model 必须在**本会话冻结白名单**内（越界拒绝并给可派路由 allowedRoutes），'
  + 'reasoningEffort 模型明确不支持则拒绝（给 efforts），模型/目录没列档位则警告但放行；'
  + 'delete 按 id 删除，不存在时回可用 id。保存后回读当前配置：新值读得回来是 applied:"immediate"（不重启即生效），'
  + '读回来仍是旧值则是 "reload-required"（别当成已生效）。'

/**
 * @param {object} deps 统一工具上下文（见 src/tools/deps.js）
 * @param {() => object[]} [deps.roles] 当前角色表（运行时视图；不传则按 config.roles 解析）
 * @param {(nextRoles: object[]) => Promise<object>} [deps.persistRoles] 写入口（index 注入 saveRoles）
 * @param {() => object} [deps.llm] 宿主 llm 服务（惰性取；用于校验 effort）
 * @param {(exec: object) => string | undefined} [deps.requireMain] 协调者闸门
 */
export function createRoleManageTool(deps) {
  const { roles, persistRoles, llm, requireMain } = deps
  return wrap(ROLE_MANAGE_TOOL, ROLE_MANAGE_TOOL_DESC, objectSchema({
    action: {
      type: 'string',
      enum: ROLE_ACTIONS,
      description: 'list=列全部角色；save=按 id 新增或更新；delete=按 id 删除',
    },
    id: str('角色 id（save/delete 必填）：小写字母/数字/连字符，^[a-z0-9][a-z0-9-]*$'),
    name: str('角色显示名（save 可选；缺省 = id；更新时不传则保留原值）'),
    responsibility: str('职责原文（save 新增必填；更新时不传则保留原值）'),
    worker: {
      type: 'object',
      properties: {
        provider: str('provider（必填）'),
        model: str('model（必填）'),
        reasoningEffort: str('可选：reasoning effort 档位'),
      },
      additionalProperties: false,
      description: '可选：角色默认路由。不传 = 不钉路由，派发时用协调者默认 worker；更新时不传则保留原值',
    },
  }), async (args, exec) => {
    const denied = typeof requireMain === 'function' ? requireMain(exec) : undefined
    if (denied !== undefined) return denied
    const action = args.action
    if (!ROLE_ACTIONS.includes(action)) {
      return JSON.stringify(invalid('ROLES_INVALID', `action 只接受 ${ROLE_ACTIONS.join(' / ')}（收到 ${JSON.stringify(action)}）`), null, 2)
    }
    const current = typeof roles === 'function' ? roles : () => []
    const persist = typeof persistRoles === 'function'
      ? persistRoles
      : async () => ({ ok: false, code: 'CONFIG_EDITOR_UNAVAILABLE', message: '插件没有装配角色写入口（configEditor 不可用）' })
    const result = action === 'list'
      ? listRoles(current, exec?.agent)
      : action === 'save'
        ? await executeSave(args, { roles: current, persistRoles: persist, llm: llm?.(), agent: exec?.agent, signal: exec?.signal })
        : await executeDelete(args, { roles: current, persistRoles: persist })
    return JSON.stringify(result, null, 2)
  })
}

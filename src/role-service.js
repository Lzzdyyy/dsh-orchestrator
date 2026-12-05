// 角色库的**读取投影 + 保存校验**：`role_manage` 工具与插件页角色编辑器（端点 roles-snapshot /
// roles-save）共用同一份判据，避免工具和页面对「什么算合法角色」各写一遍。
//
// 写入仍然只有一条通道：调用方注入的 `persistRoles`（= src/roles.js#saveRoles → 宿主 configEditor.edit）。
// 这里不碰文件、不碰 settings，也不做第二条持久化路径。
//
// 校验（都是纯内存，不预检网络）：id 形状/唯一、职责非空、worker 形状、worker 白名单、effort 档位。
// 保存后是否「立即生效」由调用方回读当前配置判定（volatile 引用 + `.get()`），读不回新值就如实说
// `reload-required`，不静默假装成功。
import { createHash } from 'node:crypto'
import {
  parentRouteOf, pickWorkerPin, policyCodeOf, policyKindOf, readAllowedRoutes, workerPinProblem, workerRouteAllowed,
} from './worker-authorizer.js'

/** 角色 id 规则（与 `parseRoles` 的读入口径一致：小写字母/数字/连字符）。 */
export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 角色项允许的键（= `serializeRoles` 落盘的四个键）。 */
const ROLE_KEYS = Object.freeze(['id', 'name', 'responsibility', 'worker'])

/** 校验失败：统一 `{ok:false, code, message, ...}`，让调用方一次改对。 */
export const invalid = (code, message, extra = {}) => ({ ok: false, code, message, ...extra })

const routeList = routes => routes.map(route => ({ provider: route.provider, model: route.model }))

/** 整表版本（快照下发、保存必带）：两个页面各读一份旧表时，后保存的那个不再静默覆盖前者。 */
export const revisionOf = roles => createHash('sha256').update(JSON.stringify(roles)).digest('hex').slice(0, 16)

/**
 * 授权判定（**与派发期同一判据**）：四态拒派码来自 `policyCodeOf`，白名单判定来自
 * `workerRouteAllowed`（`routes === undefined` = 无策略，只允许父路由）。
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

/** 当前可派路由（给 UI 的「可改用下面之一」；读不到策略时为空，不编造）。 */
function allowedRoutesOf(policy, parent) {
  const kind = policyKindOf(policy.kind)
  if (kind.routes === 'policy') return routeList(policy.routes)
  if (kind.modelCode !== undefined) return []
  return parent.provider === undefined || parent.model === undefined ? [] : [{ provider: parent.provider, model: parent.model }]
}

/**
 * 角色表的**读投影**（列表里每一行给 UI / 工具看的字段）：不写盘、不发请求。
 * @param {object[]} roles 已解析的角色表
 * @param {object} [agent] 协调者 agent（读白名单与父路由；缺省 = 读不到策略）
 */
export function roleViewOf(roles, agent) {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  const parent = parentRouteOf(agent)
  return {
    revision: revisionOf(roles),
    roles: roles.map(role => ({
      id: role.id,
      name: role.name,
      responsibility: role.responsibility,
      worker: role.worker ?? null,
      ...dispatchableOf(role, policy, parent),
    })),
    policy: { kind: policy.kind },
    allowedRoutes: allowedRoutesOf(policy, parent),
  }
}

/** `role_manage` 的 list：读投影 + 计数（形状不变）。 */
export function listRoles(roles, agent) {
  const view = roleViewOf(roles(), agent)
  return { ok: true, count: view.roles.length, ...view }
}

/** 白名单校验：越界回可派路由；会话策略读不到时 fail closed（与派发期同取向）。 */
export function routeProblemOf(agent, worker) {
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
    allowedRoutes: allowedRoutesOf(policy, parent),
  })
}

/** effort 校验：明确不支持才拒；目录不可用/未列档位只警告（模型目录成员资格是建议性信息）。 */
export async function effortProblemOf(llm, worker, signal) {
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

/** 保存后回读比对：读回来不是这张表就说明本进程还没拿到新值（需重载插件），如实回报。 */
export const appliedOf = (roles, nextRoles) => (JSON.stringify(roles()) === JSON.stringify(nextRoles) ? 'immediate' : 'reload-required')

export const APPLIED_NOTE = Object.freeze({
  immediate: '已写入配置并立即生效（本次未重启、未重载插件）',
  'reload-required': '配置已写入，但本进程读回来仍是旧值（版本不匹配）：需重载插件后才生效',
})

/**
 * 整表校验（`roles-save` 的前置层）：形状/重复/职责/白名单/effort，**问题一次报全**，
 * 每条带 `index` + `field`，UI 才能把错误内联到对应输入框下。
 * @returns {Promise<{ roles?: object[], problems?: object[], code?: string, allowedRoutes?: object[], efforts?: string[] }>}
 */
export async function validateRoleTable({ nextRoles, llm, agent, signal } = {}) {
  const problems = []
  if (!Array.isArray(nextRoles)) {
    return { code: 'ROLES_INVALID', problems: [{ field: 'roles', code: 'ROLES_INVALID', message: 'roles 必须是数组（整表替换）' }] }
  }
  const seen = new Set()
  const accepted = []
  for (const [index, item] of nextRoles.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problems.push({ index, field: 'role', code: 'ROLES_INVALID', message: '角色必须是对象' })
      continue
    }
    const unknown = Object.keys(item).find(key => !ROLE_KEYS.includes(key))
    if (unknown !== undefined) {
      problems.push({ index, field: unknown, code: 'ROLES_INVALID', message: `不认识的键 ${unknown}（只认 id/name/responsibility/worker）` })
      continue
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!ROLE_ID_PATTERN.test(id)) {
      problems.push({
        index, field: 'id', code: 'ROLE_ID_INVALID',
        message: 'id 必须匹配 ^[a-z0-9][a-z0-9-]*$（小写字母/数字/连字符，不能以连字符开头）',
      })
      continue
    }
    if (seen.has(id)) {
      problems.push({ index, field: 'id', code: 'ROLE_ID_DUP', message: `id "${id}" 重复（同 id 只能有一个角色）` })
      continue
    }
    seen.add(id)
    const responsibility = typeof item.responsibility === 'string' ? item.responsibility.trim() : ''
    if (responsibility === '') {
      problems.push({ index, field: 'responsibility', code: 'ROLE_RESPONSIBILITY_REQUIRED', message: '职责不能为空' })
      continue
    }
    const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : id
    let worker
    if (item.worker !== undefined) {
      const problem = workerPinProblem(item.worker)
      if (problem !== undefined) {
        problems.push({ index, field: 'worker', code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${problem}` })
        continue
      }
      worker = pickWorkerPin(item.worker)
    }
    accepted.push({ index, role: { id, name, responsibility, ...(worker === undefined ? {} : { worker }) } })
  }
  if (problems.length > 0) return { code: problems[0].code, problems }
  // 路由与 effort 要看会话策略/宿主目录：按角色逐个查，问题同样带 index（UI 按行内联）。
  let allowedRoutes
  for (const entry of accepted) {
    if (entry.role.worker === undefined) continue
    const routeProblem = routeProblemOf(agent, entry.role.worker)
    if (routeProblem === undefined) continue
    problems.push({ index: entry.index, field: 'worker', code: routeProblem.code, message: routeProblem.message })
    allowedRoutes = allowedRoutes ?? routeProblem.allowedRoutes
  }
  if (problems.length > 0) {
    return { code: problems[0].code, problems, ...(allowedRoutes === undefined ? {} : { allowedRoutes }) }
  }
  let efforts
  const warnings = []
  for (const entry of accepted) {
    if (entry.role.worker === undefined) continue
    const effort = await effortProblemOf(llm, entry.role.worker, signal)
    if (effort?.ok === false) {
      problems.push({ index: entry.index, field: 'reasoningEffort', code: effort.code, message: effort.message, efforts: effort.efforts })
      efforts = efforts ?? effort.efforts
    } else if (effort?.warning !== undefined) {
      warnings.push(`${entry.role.name}：${effort.warning}`)
    }
  }
  if (problems.length > 0) return { code: problems[0].code, problems, ...(efforts === undefined ? {} : { efforts }) }
  return { roles: accepted.map(entry => entry.role), warnings }
}

/**
 * **整表保存**（角色编辑器与 `role_manage` 共用的写前校验 + 写入口）。
 * 先 `validateRoleTable` 再一次写整张表：不会出现「写了一半」。
 * @param {object} options
 * @param {() => object[]} options.roles 当前角色表（运行时视图，保存后回读用它）
 * @param {unknown} options.nextRoles 待保存的完整角色表
 * @param {string} options.revision 快照下发的整表版本（必带；与当前表不一致 = 409 冲突）
 * @param {(nextRoles: object[]) => Promise<object>} options.persistRoles 唯一写入口（index 注入 saveRoles）
 * @param {() => object} [options.llm] 宿主 llm 服务（校验 effort）
 * @param {object} [options.agent] 协调者 agent（校验白名单）
 */
export async function saveRoleTable({ roles, nextRoles, revision, persistRoles, llm, agent, signal } = {}) {
  // 乐观并发：整表替换会把另一个页面的改动一起抹掉，所以保存必须带快照下发的 revision，
  // 不一致就 409 让页面重读后重试（不静默覆盖）。
  const current = roles()
  if (typeof revision !== 'string' || revision === '') {
    return { ok: false, code: 'ROLES_REVISION_REQUIRED', error: '缺少 revision：保存按整表版本校验，请先读取一次角色快照' }
  }
  if (revision !== revisionOf(current)) {
    return {
      ok: false,
      code: 'ROLES_CONFLICT',
      error: '角色表已被其他页面修改（revision 与当前表不一致），本次未写入；请重新读取最新列表后再保存',
    }
  }
  const checked = await validateRoleTable({ nextRoles, llm, agent, signal })
  if (checked.problems !== undefined) {
    return {
      ok: false,
      code: checked.code ?? 'ROLES_INVALID',
      error: checked.problems.map(item => item.message).join('；'),
      problems: checked.problems,
      ...(checked.allowedRoutes === undefined ? {} : { allowedRoutes: checked.allowedRoutes }),
      ...(checked.efforts === undefined ? {} : { efforts: checked.efforts }),
    }
  }
  const saved = await persistRoles(checked.roles)
  if (saved?.ok === false) {
    return { ok: false, code: saved.code ?? 'ROLES_SAVE_FAILED', error: saved.message ?? '保存配置失败' }
  }
  const applied = appliedOf(roles, checked.roles)
  const view = roleViewOf(checked.roles, agent)
  return {
    ok: true,
    applied,
    // 回传**保存后运行时视图**的整表版本（下一次保存就拿它比对）：UI 用它更新本地状态，
    // 同一页面才能连续保存。`applied=immediate` 时它就是新表 hash；`reload-required` 时
    // 进程读回的还是旧表，下一次保存按旧表 revision 才匹配（与 status 回执口径一致）。
    revision: revisionOf(roles()),
    note: APPLIED_NOTE[applied],
    count: checked.roles.length,
    roles: view.roles,
    policy: view.policy,
    allowedRoutes: view.allowedRoutes,
    ...(checked.warnings.length === 0 ? {} : { warnings: checked.warnings }),
  }
}

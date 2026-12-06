// 角色库的**读取投影 + 保存校验**：`role_manage` 工具与侧栏「专家角色」面板（端点 roles-snapshot /
// roles-save）共用同一份判据，避免工具和页面对「什么算合法角色」各写一遍。
//
// 写入仍然只有一条通道：调用方注入的 `persistRoles`（= src/roles.js#saveRoles → 宿主 configEditor.edit）。
// 这里不碰文件、不碰 settings，也不做第二条持久化路径。
//
// 生效口径 = **内置六角色 + 自定义角色**（同 id 的配置行覆盖内置默认），见 src/builtin-roles.js。
//
// 保存校验（2026-12-05 起与派发期解耦）：
//   - 形状：id 形状/唯一、职责非空、worker 形状；
//   - 路由：**宿主模型目录**（provider/model/effort 存不存在），**不看本会话冻结白名单**——
//     角色库是跨会话的资产，本会话不可派只是「现在派不出去」，不该因此存不进去；
//   - 本会话能不能派仍由 `roleViewOf` 的 `dispatchable` 如实标出，`task_create` 创建期早拒、派发期硬拒。
// 保存后是否「立即生效」由调用方回读当前配置判定（volatile 引用 + `.get()`），读不回新值就如实说
// `reload-required`，不静默假装成功。
import { createHash } from 'node:crypto'
import { builtinRoleOf, completeRoleTable, decorateRoles, roleFieldsOf, storedRolesOf } from './builtin-roles.js'
import {
  parentRouteOf, pickWorkerPin, policyCodeOf, policyKindOf, readAllowedRoutes, workerPinProblem, workerRouteAllowed,
} from './worker-authorizer.js'

/** 角色 id 规则（与 `parseRoles` 的读入口径一致：小写字母/数字/连字符）。 */
export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 角色项允许的键（= `serializeRoles` 落盘的六个键）。 */
const ROLE_KEYS = Object.freeze(['id', 'name', 'responsibility', 'worker', 'sandbox', 'gate'])

/** 角色默认的两键取值（与 `task_create` 的 sandbox / gate 同一份枚举）。 */
export const ROLE_SANDBOX_VALUES = Object.freeze(['write', 'readonly', 'full'])
export const ROLE_GATE_VALUES = Object.freeze(['none', 'plan'])

/** 校验失败：统一 `{ok:false, code, message, ...}`，让调用方一次改对。 */
export const invalid = (code, message, extra = {}) => ({ ok: false, code, message, ...extra })

const routeList = routes => routes.map(route => ({ provider: route.provider, model: route.model }))

/** 归一：只留六键、键序固定 —— revision 与回读比对都按它算（投影元数据与键序都不参与）。 */
export const normalizeRoles = roles => (Array.isArray(roles) ? roles : []).map(roleFieldsOf)

/** 整表版本（快照下发、保存必带）：两个页面各读一份旧表时，后保存的那个不再静默覆盖前者。 */
export const revisionOf = roles => createHash('sha256').update(JSON.stringify(normalizeRoles(roles))).digest('hex').slice(0, 16)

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
  if (role.worker === undefined) return { dispatchable: true, note: '默认继承 worker' }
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
    roles: decorateRoles(roles).map(role => ({
      ...role,
      worker: role.worker ?? null,
      ...dispatchableOf(role, policy, parent),
    })),
    policy: { kind: policy.kind },
    allowedRoutes: allowedRoutesOf(policy, parent),
  }
}

/**
 * `role_manage` 的 list / `roles-snapshot`：读投影 + 计数 + 可写/待重载状态。
 * @param {() => object[]} roles 当前生效表（运行时视图）
 * @param {object} [agent] 协调者 agent（标 dispatchable 与可派路由）
 * @param {{ guard?: object, writable?: boolean }} [options] guard = 写闸门（见 createRoleWriteGuard）
 */
export function listRoles(roles, agent, { guard, writable } = {}) {
  const current = guard === undefined ? roles() : guard.rolesOf(roles)
  const view = roleViewOf(current, agent)
  return {
    ok: true,
    count: view.roles.length,
    ...view,
    writable: writable !== false,
    reloadRequired: guard !== undefined && guard.pending !== undefined,
  }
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
      + '去掉 worker 路由（留空即默认继承 worker），或重启会话后再保存')
  }
  return invalid('ROLE_ROUTE_NOT_AUTHORIZED', kind.routes === 'policy'
    ? `worker ${worker.provider}/${worker.model} 不在本会话冻结白名单内；改用下面可派路由之一`
    : '本会话没有模型白名单：worker 只能等于父路由（或省略 worker）', {
    allowedRoutes: allowedRoutesOf(policy, parent),
  })
}

/** 宿主目录里该模型的 reasoning 档位 id 列表（读不到/没声明 = 空数组，不编造）。 */
async function effortsOf(llm, provider, model, signal) {
  if (typeof llm?.resolveModelInfo !== 'function') return []
  try {
    const info = await llm.resolveModelInfo(provider, model, signal)
    return Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts.map(item => item?.id).filter(id => typeof id === 'string' && id !== '')
      : []
  } catch {
    return []
  }
}

/**
 * **保存期路由校验**（与派发期授权解耦）：只看宿主目录里这个 provider/model/effort 存不存在。
 * 目录读不到就拒（不静默放行一条可能跑不起来的路由）。
 * @returns {Promise<object | undefined>} `invalid(...)` 或 undefined（合法）
 */
export async function catalogProblemOf(llm, worker, signal) {
  if (typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') {
    return invalid('ROLES_CATALOG_UNAVAILABLE', '读不到宿主模型目录（llm 服务缺 listProviders/listModels），无法校验路由；稍后重试')
  }
  let providers
  try {
    providers = await llm.listProviders(signal)
  } catch (error) {
    return invalid('ROLES_CATALOG_UNAVAILABLE', `读宿主模型目录失败：${error?.message ?? error}`)
  }
  const providerIds = Array.isArray(providers) ? providers.map(item => item?.id).filter(id => typeof id === 'string') : []
  if (!providerIds.includes(worker.provider)) {
    return invalid('ROLE_PROVIDER_NOT_FOUND', `宿主目录里没有 provider "${worker.provider}"（可用：${providerIds.join('、') || '无'}）`, {
      providers: providerIds,
    })
  }
  let models
  try {
    models = await llm.listModels(worker.provider, signal)
  } catch (error) {
    return invalid('ROLE_MODEL_NOT_FOUND', `读 provider "${worker.provider}" 的模型列表失败：${error?.message ?? error}`)
  }
  const modelIds = Array.isArray(models) ? models.map(item => item?.id).filter(id => typeof id === 'string') : []
  if (!modelIds.includes(worker.model)) {
    return invalid('ROLE_MODEL_NOT_FOUND', `provider "${worker.provider}" 下没有模型 "${worker.model}"`, { models: modelIds })
  }
  if (worker.reasoningEffort === undefined) return undefined
  const efforts = await effortsOf(llm, worker.provider, worker.model, signal)
  if (efforts.includes(worker.reasoningEffort)) return undefined
  return invalid('ROLE_EFFORT_UNSUPPORTED', efforts.length === 0
    ? `模型 ${worker.provider}/${worker.model} 没有声明任何 reasoning 档位，不能设置 reasoningEffort="${worker.reasoningEffort}"`
    : `模型 ${worker.provider}/${worker.model} 不支持 reasoningEffort="${worker.reasoningEffort}"`, { efforts })
}

/**
 * **角色面板的路由下拉目录**（`roles-catalog`）：宿主 llm 注册表的运行时投影（provider → model → reasoning 档位）。
 * 与保存期校验（`catalogProblemOf`）读的是同一个注册表，所以下拉里选得到的路由保存时不会被目录拒；
 * 读不到就回 `ROLES_CATALOG_UNAVAILABLE`（页面降级成手填），不编造条目。
 * @returns {Promise<{ok: true, groups: object[]} | object>} 目录或 `invalid(...)`
 */
export async function roleCatalog(llm, signal) {
  if (typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') {
    return invalid('ROLES_CATALOG_UNAVAILABLE', '读不到宿主模型目录（llm 服务缺 listProviders/listModels）；请手填 provider/model')
  }
  let providers
  try {
    providers = await llm.listProviders(signal)
  } catch (error) {
    return invalid('ROLES_CATALOG_UNAVAILABLE', `读宿主模型目录失败：${error?.message ?? error}`)
  }
  const groups = []
  for (const provider of Array.isArray(providers) ? providers : []) {
    const providerId = provider?.id
    if (typeof providerId !== 'string' || providerId === '') continue
    let models = []
    try {
      models = await llm.listModels(providerId, signal)
    } catch {
      models = [] // 单个 provider 读失败不拖垮整份目录：这一组留空，页面照实显示。
    }
    const entries = []
    for (const model of Array.isArray(models) ? models : []) {
      const modelId = model?.id
      if (typeof modelId !== 'string' || modelId === '') continue
      const efforts = await effortsOf(llm, providerId, modelId, signal)
      entries.push({
        id: modelId,
        name: typeof model?.name === 'string' && model.name !== '' ? model.name : modelId,
        reasoning: { efforts: efforts.map(effort => ({ id: effort, name: effort })) },
      })
    }
    groups.push({
      id: providerId,
      name: typeof provider?.name === 'string' && provider.name !== '' ? provider.name : providerId,
      models: entries,
    })
  }
  return { ok: true, groups }
}

/**
 * **创建期解析角色默认路由**（`task_create` 用）：
 *   - 角色显式钉了路由 → 原样用；
 *   - 内置角色没钉路由 → **动态继承协调者当前 provider/model**，effort 取偏好序列里第一个该模型支持的档位
 *     （一个都不支持就不传 effort）；
 *   - 自定义角色没钉路由 → undefined（派发期用协调者默认 worker）。
 * @returns {Promise<{provider: string, model: string, reasoningEffort?: string} | undefined>}
 */
export async function resolveRoleWorker({ role, agent, llm, signal } = {}) {
  if (role === null || typeof role !== 'object') return undefined
  if (role.worker !== undefined) return role.worker
  const builtin = builtinRoleOf(role.id)
  if (builtin === undefined) return undefined
  const parent = parentRouteOf(agent)
  if (typeof parent.provider !== 'string' || parent.provider === '') return undefined
  if (typeof parent.model !== 'string' || parent.model === '') return undefined
  const efforts = await effortsOf(llm, parent.provider, parent.model, signal)
  const preferred = builtin.effortPreference.find(effort => efforts.includes(effort))
  return {
    provider: parent.provider,
    model: parent.model,
    ...(preferred === undefined ? {} : { reasoningEffort: preferred }),
  }
}

/**
 * 写闸门：`reload-required` 之后本进程读不回新表——此时把**已写入的生效表**记住，
 * 后续读取回它（页面看到的仍是刚保存的那份），并把之后的写入全部挡成 `ROLES_RELOAD_REQUIRED`
 * （不静默覆盖、也不让页面重读回旧表后再存一次把配置改回去）。重载插件后进程内对象整体重建，闸门自然清空。
 */
export function createRoleWriteGuard() {
  let pending
  return {
    /** 当前生效表：有待重载的写入时回待生效表，否则回运行时视图。 */
    rolesOf(roles) { return pending ?? roles() },
    get pending() { return pending },
    note(nextRoles) { pending = nextRoles },
  }
}

/** 保存后回读比对：读回来不是这张表就说明本进程还没拿到新值（需重载插件），如实回报。 */
export const appliedOf = (roles, nextRoles) => (
  JSON.stringify(normalizeRoles(roles())) === JSON.stringify(normalizeRoles(nextRoles)) ? 'immediate' : 'reload-required'
)

export const APPLIED_NOTE = Object.freeze({
  immediate: '已写入配置并立即生效（本次未重启、未重载插件）',
  'reload-required': '配置已写入，但本进程读回来仍是旧值（版本不匹配）：需重载插件后才生效',
})

export const RELOAD_REQUIRED_MESSAGE = '角色表已写入配置但本进程尚未生效：需重载插件后才能继续修改（重载前不再接受新的写入）'

/**
 * 整表校验（`roles-save` 的前置层）：形状/重复/职责/宿主目录，**问题一次报全**，
 * 每条带 `index` + `field`，UI 才能把错误内联到对应输入框下。
 * @returns {Promise<{ roles?: object[], problems?: object[], code?: string }>}
 */
export async function validateRoleTable({ nextRoles, llm, signal } = {}) {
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
      problems.push({ index, field: unknown, code: 'ROLES_INVALID', message: `不认识的键 ${unknown}（只认 id/name/responsibility/worker/sandbox/gate）` })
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
    // 两键可选：给了就必须命中枚举（角色默认会被 task_create 直接采用，非法值必须在这里拒）。
    const modeKeys = [['sandbox', ROLE_SANDBOX_VALUES], ['gate', ROLE_GATE_VALUES]]
    const mode = {}
    let modeProblem = false
    for (const [key, values] of modeKeys) {
      if (item[key] === undefined) continue
      if (typeof item[key] !== 'string' || !values.includes(item[key])) {
        problems.push({ index, field: key, code: 'ROLE_MODE_INVALID', message: `${key} 只接受 ${values.join(' / ')}` })
        modeProblem = true
        continue
      }
      mode[key] = item[key]
    }
    if (modeProblem) continue
    let worker
    if (item.worker !== undefined) {
      const problem = workerPinProblem(item.worker)
      if (problem !== undefined) {
        problems.push({ index, field: 'worker', code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${problem}` })
        continue
      }
      worker = pickWorkerPin(item.worker)
    }
    accepted.push({ index, role: { id, name, responsibility, ...(worker === undefined ? {} : { worker }), ...mode } })
  }
  if (problems.length > 0) return { code: problems[0].code, problems }
  // 路由与 effort 看宿主目录：按角色逐个查，问题同样带 index（UI 按行内联）。
  for (const entry of accepted) {
    if (entry.role.worker === undefined) continue
    const problem = await catalogProblemOf(llm, entry.role.worker, signal)
    if (problem === undefined) continue
    problems.push({
      index: entry.index,
      field: problem.code === 'ROLE_EFFORT_UNSUPPORTED' ? 'reasoningEffort' : 'worker',
      code: problem.code,
      message: problem.message,
      ...(problem.efforts === undefined ? {} : { efforts: problem.efforts }),
    })
  }
  if (problems.length > 0) return { code: problems[0].code, problems }
  return { roles: accepted.map(entry => entry.role) }
}

/**
 * **整表保存**（角色编辑器与 `role_manage` 共用的写前校验 + 写入口）。
 * 先 `validateRoleTable` 再一次写整张表：不会出现「写了一半」。
 * 落盘只写「自定义角色 + 改动过的内置覆盖」（`storedRolesOf`），未改动的内置角色不占配置。
 * @param {object} options
 * @param {() => object[]} options.roles 当前角色表（运行时视图，保存后回读用它）
 * @param {unknown} options.nextRoles 待保存的完整角色表
 * @param {string} options.revision 快照下发的整表版本（必带；与当前表不一致 = 409 冲突）
 * @param {(nextRoles: object[]) => Promise<object>} options.persistRoles 唯一写入口（index 注入 saveRoles）
 * @param {() => object} [options.llm] 宿主 llm 服务（校验 provider/model/effort）
 * @param {object} [options.agent] 协调者 agent（只用于回执里标 dispatchable）
 * @param {object} [options.guard] 写闸门（createRoleWriteGuard）
 */
export async function saveRoleTable({ roles, nextRoles, revision, persistRoles, llm, agent, signal, guard } = {}) {
  if (guard?.pending !== undefined) {
    return { ok: false, code: 'ROLES_RELOAD_REQUIRED', error: RELOAD_REQUIRED_MESSAGE }
  }
  // 乐观并发：整表替换会把另一个页面的改动一起抹掉，所以保存必须带快照下发的 revision，
  // 不一致就 409 让页面重读后重试（不静默覆盖）。
  const current = guard === undefined ? roles() : guard.rolesOf(roles)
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
  const checked = await validateRoleTable({ nextRoles, llm, signal })
  if (checked.problems !== undefined) {
    return {
      ok: false,
      code: checked.code ?? 'ROLES_INVALID',
      error: checked.problems.map(item => item.message).join('；'),
      problems: checked.problems,
    }
  }
  // 提交的表补齐内置（提交里缺某个内置 = 恢复默认），再算落盘表。
  const effective = completeRoleTable(checked.roles)
  const stored = storedRolesOf(effective)
  const unchanged = JSON.stringify(normalizeRoles(storedRolesOf(current))) === JSON.stringify(normalizeRoles(stored))
  if (!unchanged) {
    const saved = await persistRoles(stored)
    if (saved?.ok === false) {
      return { ok: false, code: saved.code ?? 'ROLES_SAVE_FAILED', error: saved.message ?? '保存配置失败' }
    }
  }
  const applied = unchanged ? 'immediate' : appliedOf(roles, effective)
  if (applied === 'reload-required') guard?.note(effective)
  const view = roleViewOf(effective, agent)
  return {
    ok: true,
    applied,
    reloadRequired: applied === 'reload-required',
    revision: revisionOf(effective),
    note: APPLIED_NOTE[applied],
    count: effective.length,
    roles: view.roles,
    policy: view.policy,
    allowedRoutes: view.allowedRoutes,
  }
}

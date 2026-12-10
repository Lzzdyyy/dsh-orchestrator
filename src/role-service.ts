// 角色库的**读取投影 + 保存校验**：`role_manage` 工具与侧栏「专家角色」面板（端点 roles-snapshot /
// roles-save）共用同一份判据，避免工具和页面对「什么算合法角色」各写一遍。
//
// 写入仍然只有一条通道：调用方注入的 `persistRoles`（= src/roles.ts#saveRoles → 宿主 configEditor.edit）。
// 这里不碰文件、不碰 settings，也不做第二条持久化路径。
//
// 生效口径 = **内置六角色 + 自定义角色**（同 id 的配置行覆盖内置默认），见 src/builtin-roles.ts。
//
// 保存校验（2026-12-05 起与派发期解耦）：
//   - 形状：id 形状/唯一、职责非空、worker 形状；
//   - 路由：**宿主模型目录**（provider/model/effort 存不存在），**不看本会话冻结白名单**——
//     角色库是跨会话的资产，本会话不可派只是「现在派不出去」，不该因此存不进去；
//   - 本会话能不能派仍由 `roleViewOf` 的 `dispatchable` 如实标出，`task_create` 创建期早拒、派发期硬拒。
// 保存后是否「立即生效」由调用方回读当前配置判定（volatile 引用 + `.get()`），读不回新值就如实说
// `reload-required`，不静默假装成功。
import { createHash } from 'node:crypto'
import { builtinRoleOf, completeRoleTable, decorateRoles, roleFieldsOf, storedRolesOf } from './builtin-roles.ts'
import type { DecoratedRole, RoleRow } from './builtin-roles.ts'
import {
  parentRouteOf, pickWorkerPin, policyCodeOf, policyKindOf, readAllowedRoutes, workerPinProblem, workerRouteAllowed,
} from './worker-authorizer.ts'
import type {
  CoordinatorAgentLike, ParentRoute, PolicyKind, PolicyRead, RoutePair, WorkerPin,
} from './worker-authorizer.ts'

/** 角色 id 规则（与 `parseRoles` 的读入口径一致：小写字母/数字/连字符）。 */
export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 角色项允许的键（= `serializeRoles` 落盘的六个键）。 */
const ROLE_KEYS = Object.freeze(['id', 'name', 'responsibility', 'worker', 'sandbox', 'gate'])

/** 角色默认的两键取值（与 `task_create` 的 sandbox / gate 同一份枚举）。 */
export const ROLE_SANDBOX_VALUES = Object.freeze(['write', 'readonly', 'full'] as const)
export const ROLE_GATE_VALUES = Object.freeze(['none', 'plan'] as const)

/** 沙箱档位联合类型（枚举即真源）。 */
export type RoleSandbox = (typeof ROLE_SANDBOX_VALUES)[number]
/** 执行闸门联合类型（枚举即真源）。 */
export type RoleGate = (typeof ROLE_GATE_VALUES)[number]

/** 沙箱档位形状守卫：非字符串 / 不在枚举内一律 false。 */
export const isRoleSandbox = (value: unknown): value is RoleSandbox =>
  typeof value === 'string' && ROLE_SANDBOX_VALUES.some(item => item === value)

/** 执行闸门形状守卫：非字符串 / 不在枚举内一律 false。 */
export const isRoleGate = (value: unknown): value is RoleGate =>
  typeof value === 'string' && ROLE_GATE_VALUES.some(item => item === value)

/** 校验失败/错误回执：统一 `{ok:false, code, message, ...}`，让调用方一次改对。 */
export interface RoleProblemDetail {
  ok: false
  code: string
  message: string
  efforts?: string[]
  providers?: string[]
  models?: string[]
  [key: string]: unknown
}

export const invalid = (code: string, message: string, extra: Record<string, unknown> = {}): RoleProblemDetail => ({
  ok: false, code, message, ...extra,
})

const routeList = (routes: readonly RoutePair[]): RoutePair[] => routes.map(route => ({ provider: route.provider, model: route.model }))

/** 归一：只留六键、键序固定 —— revision 与回读比对都按它算（投影元数据与键序都不参与）。 */
const normalizeRoles = (roles: readonly RoleRow[]): RoleRow[] => (Array.isArray(roles) ? roles : []).map(roleFieldsOf)

/** 整表版本（快照下发、保存必带）：两个页面各读一份旧表时，后保存的那个不再静默覆盖前者。 */
const revisionOf = (roles: readonly RoleRow[]): string => createHash('sha256').update(JSON.stringify(normalizeRoles(roles))).digest('hex').slice(0, 16)

/**
 * 授权判定（**与派发期同一判据**）：四态拒派码来自 `policyCodeOf`，白名单判定来自
 * `workerRouteAllowed`（`routes === undefined` = 无策略，只允许父路由）。
 * @returns 拒派码（`undefined` = 可派）
 */
function routeCodeOf(policy: PolicyRead, parent: ParentRoute, worker: WorkerPin): string | undefined {
  const code = policyCodeOf(policy.kind)
  if (code !== undefined) return code
  const routes = policy.kind === 'present' ? policy.routes : undefined
  return workerRouteAllowed(routes, parent, worker) ? undefined : 'WORKER_NOT_AUTHORIZED'
}

/** 单行的可派发判定结果。 */
export interface DispatchableState {
  dispatchable: boolean
  note?: string
  reason?: string
}

/** 可派发判定：没钉路由 = 走协调者默认 worker（可派）；钉了路由要看本会话白名单。 */
function dispatchableOf(role: RoleRow, policy: PolicyRead, parent: ParentRoute): DispatchableState {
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
function allowedRoutesOf(policy: PolicyRead, parent: ParentRoute): RoutePair[] {
  const kind = policyKindOf(policy.kind)
  if (kind.routes === 'policy') return policy.kind === 'present' ? routeList(policy.routes) : []
  if (kind.modelCode !== undefined) return []
  return parent.provider === undefined || parent.model === undefined ? [] : [{ provider: parent.provider, model: parent.model }]
}

/** 投影行：角色六键 + 本会话可派状态 + 内置元数据（worker 缺省显式投影成 null）。 */
export interface RoleViewRole extends Omit<RoleRow, 'worker'> {
  worker: WorkerPin | null
  dispatchable: boolean
  note?: string
  reason?: string
  builtin: boolean
  overridden: boolean
  effortPreference: string[]
}

/** 读投影（revision + 行 + 策略 + 可派路由）。 */
export interface RoleView {
  revision: string
  roles: RoleViewRole[]
  policy: { kind: PolicyKind }
  allowedRoutes: RoutePair[]
}

/**
 * 角色表的**读投影**（列表里每一行给 UI / 工具看的字段）：不写盘、不发请求。
 * @param roles 已解析的角色表
 * @param agent 协调者 agent（读白名单与父路由；缺省 = 读不到策略）
 */
function roleViewOf(roles: readonly RoleRow[], agent: CoordinatorAgentLike | undefined): RoleView {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  const parent = parentRouteOf(agent)
  return {
    revision: revisionOf(roles),
    roles: decorateRoles(roles).map((role: DecoratedRole) => ({
      ...role,
      worker: role.worker ?? null,
      ...dispatchableOf(role, policy, parent),
    })),
    policy: { kind: policy.kind },
    allowedRoutes: allowedRoutesOf(policy, parent),
  }
}

/** `role_manage` 的 list / `roles-snapshot` 的返回。 */
export interface RoleListResult extends RoleView {
  ok: true
  count: number
  writable: boolean
  reloadRequired: boolean
}

/** `listRoles` 的可注入依赖。 */
export interface ListRolesOptions {
  guard?: RoleWriteGuard
  writable?: boolean
}

/**
 * `role_manage` 的 list / `roles-snapshot`：读投影 + 计数 + 可写/待重载状态。
 * @param roles 当前生效表（运行时视图）
 * @param agent 协调者 agent（标 dispatchable 与可派路由）
 * @param options guard = 写闸门（见 createRoleWriteGuard）
 */
export function listRoles(
  roles: () => readonly RoleRow[],
  agent: CoordinatorAgentLike | undefined,
  { guard, writable }: ListRolesOptions = {},
): RoleListResult {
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
export function routeProblemOf(agent: CoordinatorAgentLike | undefined, worker: WorkerPin): RoleProblemDetail | undefined {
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

/** 宿主 llm 服务里本模块用到的方法（读目录/档位；都可缺省，缺省按「读不到」处理）。 */
export interface LlmCatalogLike {
  listProviders?: (signal?: AbortSignal) => Promise<unknown>
  listModels?: (provider: string, signal?: AbortSignal) => Promise<unknown>
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
}

const recordOf = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
)

/** 错误信息取文本：保持原 `error?.message ?? error` 口径，对 unknown 收窄。 */
const reasonOf = (error: unknown): unknown => (
  error !== null && typeof error === 'object' && 'message' in error ? error.message : error
)

/** 宿主目录里该模型的 reasoning 档位 id 列表（读不到/没声明 = 空数组，不编造）。 */
async function effortsOf(llm: LlmCatalogLike | undefined, provider: string, model: string, signal?: AbortSignal): Promise<string[]> {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return []
  const resolveModelInfo = llm.resolveModelInfo
  try {
    const info = await resolveModelInfo.call(llm, provider, model, signal)
    const efforts = recordOf(recordOf(info)?.reasoning)?.efforts
    return Array.isArray(efforts)
      ? efforts.map(item => recordOf(item)?.id).filter((id): id is string => typeof id === 'string' && id !== '')
      : []
  } catch {
    return []
  }
}

/**
 * **保存期路由校验**（与派发期授权解耦）：只看宿主目录里这个 provider/model/effort 存不存在。
 * 目录读不到就拒（不静默放行一条可能跑不起来的路由）。
 * @returns `invalid(...)` 或 undefined（合法）
 */
async function catalogProblemOf(llm: LlmCatalogLike | undefined, worker: WorkerPin, signal?: AbortSignal): Promise<RoleProblemDetail | undefined> {
  const listProviders = llm?.listProviders
  const listModels = llm?.listModels
  if (llm === undefined || typeof listProviders !== 'function' || typeof listModels !== 'function') {
    return invalid('ROLES_CATALOG_UNAVAILABLE', '读不到宿主模型目录（llm 服务缺 listProviders/listModels），无法校验路由；稍后重试')
  }
  let providers: unknown
  try {
    providers = await listProviders.call(llm, signal)
  } catch (error) {
    return invalid('ROLES_CATALOG_UNAVAILABLE', `读宿主模型目录失败：${reasonOf(error)}`)
  }
  const providerIds = Array.isArray(providers) ? providers.map(item => recordOf(item)?.id).filter((id): id is string => typeof id === 'string') : []
  if (!providerIds.includes(worker.provider)) {
    return invalid('ROLE_PROVIDER_NOT_FOUND', `宿主目录里没有 provider "${worker.provider}"（可用：${providerIds.join('、') || '无'}）`, {
      providers: providerIds,
    })
  }
  let models: unknown
  try {
    models = await listModels.call(llm, worker.provider, signal)
  } catch (error) {
    return invalid('ROLE_MODEL_NOT_FOUND', `读 provider "${worker.provider}" 的模型列表失败：${reasonOf(error)}`)
  }
  const modelIds = Array.isArray(models) ? models.map(item => recordOf(item)?.id).filter((id): id is string => typeof id === 'string') : []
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

/** 路由下拉目录里的一条模型。 */
export interface RoleCatalogModel {
  id: string
  name: string
  reasoning: { efforts: { id: string, name: string }[] }
}

/** 路由下拉目录里的一个 provider。 */
export interface RoleCatalogGroup {
  id: string
  name: string
  models: RoleCatalogModel[]
}

/** `roleCatalog` 的成功返回。 */
export interface RoleCatalogResult {
  ok: true
  groups: RoleCatalogGroup[]
}

/**
 * **角色面板的路由下拉目录**（`roles-catalog`）：宿主 llm 注册表的运行时投影（provider → model → reasoning 档位）。
 * 与保存期校验（`catalogProblemOf`）读的是同一个注册表，所以下拉里选得到的路由保存时不会被目录拒；
 * 读不到就回 `ROLES_CATALOG_UNAVAILABLE`（页面降级成手填），不编造条目。
 * @returns 目录或 `invalid(...)`
 */
export async function roleCatalog(llm: LlmCatalogLike | undefined, signal?: AbortSignal): Promise<RoleCatalogResult | RoleProblemDetail> {
  const listProviders = llm?.listProviders
  const listModels = llm?.listModels
  if (llm === undefined || typeof listProviders !== 'function' || typeof listModels !== 'function') {
    return invalid('ROLES_CATALOG_UNAVAILABLE', '读不到宿主模型目录（llm 服务缺 listProviders/listModels）；请手填 provider/model')
  }
  let providers: unknown
  try {
    providers = await listProviders.call(llm, signal)
  } catch (error) {
    return invalid('ROLES_CATALOG_UNAVAILABLE', `读宿主模型目录失败：${reasonOf(error)}`)
  }
  const groups: RoleCatalogGroup[] = []
  for (const provider of Array.isArray(providers) ? providers : []) {
    const providerRecord = recordOf(provider)
    const providerId = providerRecord?.id
    if (typeof providerId !== 'string' || providerId === '') continue
    let models: unknown = []
    try {
      models = await listModels.call(llm, providerId, signal)
    } catch {
      models = [] // 单个 provider 读失败不拖垮整份目录：这一组留空，页面照实显示。
    }
    const entries: RoleCatalogModel[] = []
    for (const model of Array.isArray(models) ? models : []) {
      const modelRecord = recordOf(model)
      const modelId = modelRecord?.id
      if (typeof modelId !== 'string' || modelId === '') continue
      const efforts = await effortsOf(llm, providerId, modelId, signal)
      entries.push({
        id: modelId,
        name: typeof modelRecord?.name === 'string' && modelRecord.name !== '' ? modelRecord.name : modelId,
        reasoning: { efforts: efforts.map(effort => ({ id: effort, name: effort })) },
      })
    }
    groups.push({
      id: providerId,
      name: typeof providerRecord?.name === 'string' && providerRecord.name !== '' ? providerRecord.name : providerId,
      models: entries,
    })
  }
  return { ok: true, groups }
}

/** `resolveRoleWorker` 的可注入依赖。 */
export interface ResolveRoleWorkerOptions {
  role?: unknown
  agent?: CoordinatorAgentLike
  llm?: LlmCatalogLike
  signal?: AbortSignal
}

/**
 * **创建期解析角色默认路由**（`task_create` 用）：
 *   - 角色显式钉了路由 → 原样用；
 *   - 内置角色没钉路由 → **动态继承协调者当前 provider/model**，effort 取偏好序列里第一个该模型支持的档位
 *     （一个都不支持就不传 effort）；
 *   - 自定义角色没钉路由 → undefined（派发期用协调者默认 worker）。
 */
export async function resolveRoleWorker({ role, agent, llm, signal }: ResolveRoleWorkerOptions = {}): Promise<WorkerPin | undefined> {
  if (role === null || typeof role !== 'object') return undefined
  const record = role as Record<string, unknown>
  // 显式 worker 原样透传（包含形状不对的值）：判据留给派发期，不能在这里静默回落默认路由。
  if (record.worker !== undefined) return record.worker as WorkerPin
  const builtin = builtinRoleOf(record.id)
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

/** 写闸门：`reload-required` 之后本进程读不回新表时的待生效表 + 写入拦截。 */
export interface RoleWriteGuard {
  rolesOf(roles: () => readonly RoleRow[]): readonly RoleRow[]
  readonly pending: readonly RoleRow[] | undefined
  note(nextRoles: readonly RoleRow[]): void
}

/**
 * 写闸门：`reload-required` 之后本进程读不回新表——此时把**已写入的生效表**记住，
 * 后续读取回它（页面看到的仍是刚保存的那份），并把之后的写入全部挡成 `ROLES_RELOAD_REQUIRED`
 * （不静默覆盖、也不让页面重读回旧表后再存一次把配置改回去）。重载插件后进程内对象整体重建，闸门自然清空。
 */
export function createRoleWriteGuard(): RoleWriteGuard {
  let pending: readonly RoleRow[] | undefined
  return {
    /** 当前生效表：有待重载的写入时回待生效表，否则回运行时视图。 */
    rolesOf(roles) { return pending ?? roles() },
    get pending() { return pending },
    note(nextRoles) { pending = nextRoles },
  }
}

/** 保存后回读比对：读回来不是这张表就说明本进程还没拿到新值（需重载插件），如实回报。 */
const appliedOf = (roles: () => readonly RoleRow[], nextRoles: readonly RoleRow[]): 'immediate' | 'reload-required' => (
  JSON.stringify(normalizeRoles(roles())) === JSON.stringify(normalizeRoles(nextRoles)) ? 'immediate' : 'reload-required'
)

const APPLIED_NOTE = Object.freeze({
  immediate: '已写入配置并立即生效（本次未重启、未重载插件）',
  'reload-required': '配置已写入，但本进程读回来仍是旧值（版本不匹配）：需重载插件后才生效',
} satisfies Record<'immediate' | 'reload-required', string>)

const RELOAD_REQUIRED_MESSAGE = '角色表已写入配置但本进程尚未生效：需重载插件后才能继续修改（重载前不再接受新的写入）'

/** 整表校验里的一条问题（带 index/field，UI 才能内联到对应输入框下）。 */
export interface RoleProblem {
  index?: number
  field: string
  code: string
  message: string
  efforts?: string[]
}

/** 整表校验结果：要么给出合法角色表，要么给出问题清单。 */
export interface RoleTableValidation {
  roles?: RoleRow[]
  problems?: RoleProblem[]
  code?: string
}

/** `validateRoleTable` 的入参。 */
export interface ValidateRoleTableOptions {
  nextRoles?: unknown
  llm?: LlmCatalogLike
  signal?: AbortSignal
}

/**
 * 整表校验（`roles-save` 的前置层）：形状/重复/职责/宿主目录，**问题一次报全**，
 * 每条带 `index` + `field`，UI 才能把错误内联到对应输入框下。
 */
async function validateRoleTable({ nextRoles, llm, signal }: ValidateRoleTableOptions = {}): Promise<RoleTableValidation> {
  const problems: RoleProblem[] = []
  if (!Array.isArray(nextRoles)) {
    return { code: 'ROLES_INVALID', problems: [{ field: 'roles', code: 'ROLES_INVALID', message: 'roles 必须是数组（整表替换）' }] }
  }
  const seen = new Set<string>()
  const accepted: { index: number, role: RoleRow }[] = []
  for (const [index, item] of nextRoles.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problems.push({ index, field: 'role', code: 'ROLES_INVALID', message: '角色必须是对象' })
      continue
    }
    const record = item as Record<string, unknown>
    const unknown = Object.keys(record).find(key => !ROLE_KEYS.includes(key))
    if (unknown !== undefined) {
      problems.push({ index, field: unknown, code: 'ROLES_INVALID', message: `不认识的键 ${unknown}（只认 id/name/responsibility/worker/sandbox/gate）` })
      continue
    }
    const id = typeof record.id === 'string' ? record.id.trim() : ''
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
    const responsibility = typeof record.responsibility === 'string' ? record.responsibility.trim() : ''
    if (responsibility === '') {
      problems.push({ index, field: 'responsibility', code: 'ROLE_RESPONSIBILITY_REQUIRED', message: '职责不能为空' })
      continue
    }
    const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name.trim() : id
    // 两键可选：给了就必须命中枚举（角色默认会被 task_create 直接采用，非法值必须在这里拒）。
    const modeKeys = [['sandbox', ROLE_SANDBOX_VALUES], ['gate', ROLE_GATE_VALUES]] as const
    const mode: { sandbox?: RoleSandbox, gate?: RoleGate } = {}
    let modeProblem = false
    for (const [key, values] of modeKeys) {
      const value = record[key]
      if (value === undefined) continue
      if (key === 'sandbox') {
        if (isRoleSandbox(value)) { mode.sandbox = value; continue }
      } else if (isRoleGate(value)) { mode.gate = value; continue }
      problems.push({ index, field: key, code: 'ROLE_MODE_INVALID', message: `${key} 只接受 ${values.join(' / ')}` })
      modeProblem = true
    }
    if (modeProblem) continue
    let worker: WorkerPin | undefined
    if (record.worker !== undefined) {
      const problem = workerPinProblem(record.worker)
      if (problem !== undefined) {
        problems.push({ index, field: 'worker', code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${problem}` })
        continue
      }
      worker = pickWorkerPin(record.worker)
    }
    accepted.push({ index, role: { id, name, responsibility, ...(worker === undefined ? {} : { worker }), ...mode } })
  }
  if (problems.length > 0) return { code: problems[0]!.code, problems }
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
  if (problems.length > 0) return { code: problems[0]!.code, problems }
  return { roles: accepted.map(entry => entry.role) }
}

/** 写入口返回（`saveRoles` 的成功/失败回执，结构对齐）。 */
export interface RolePersistOutcome {
  ok?: boolean
  code?: string
  message?: string
}

/** `saveRoleTable` 的入参。 */
export interface SaveRoleTableOptions {
  /** 当前角色表（运行时视图，保存后回读用它） */
  roles: () => readonly RoleRow[]
  /** 待保存的完整角色表 */
  nextRoles: unknown
  /** 快照下发的整表版本（必带；与当前表不一致 = 409 冲突） */
  revision: unknown
  /** 唯一写入口（index 注入 saveRoles） */
  persistRoles: (nextRoles: RoleRow[]) => Promise<RolePersistOutcome | undefined>
  /** 宿主 llm 服务（校验 provider/model/effort） */
  llm?: LlmCatalogLike
  /** 协调者 agent（只用于回执里标 dispatchable） */
  agent?: CoordinatorAgentLike
  signal?: AbortSignal
  /** 写闸门（createRoleWriteGuard） */
  guard?: RoleWriteGuard
}

/** `saveRoleTable` 的成功返回。 */
export interface SaveRoleTableSuccess extends RoleView {
  ok: true
  applied: 'immediate' | 'reload-required'
  reloadRequired: boolean
  note: string
  count: number
}

/** `saveRoleTable` 的失败返回。 */
export interface SaveRoleTableFailure {
  ok: false
  code: string
  error: string
  problems?: RoleProblem[]
}

/**
 * **整表保存**（角色编辑器与 `role_manage` 共用的写前校验 + 写入口）。
 * 先 `validateRoleTable` 再一次写整张表：不会出现「写了一半」。
 * 落盘只写「自定义角色 + 改动过的内置覆盖」（`storedRolesOf`），未改动的内置角色不占配置。
 */
export async function saveRoleTable({
  roles, nextRoles, revision, persistRoles, llm, agent, signal, guard,
}: SaveRoleTableOptions): Promise<SaveRoleTableSuccess | SaveRoleTableFailure> {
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

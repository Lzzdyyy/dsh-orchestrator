// 角色库的**读取投影 + 保存校验**：`role_manage` 工具与侧栏「专家角色」面板（端点 roles-snapshot /
// roles-save）共用同一份判据，避免工具和页面对「什么算合法角色」各写一遍。
//
// 写入仍然只有一条通道：调用方注入的 `persistRoles`（= src/roles.ts#saveRoles → 宿主 configEditor.edit）。
// 这里不碰文件、不碰 settings，也不做第二条持久化路径。
//
// 生效口径 = **内置六角色 + 自定义角色**（同 id 的配置行覆盖内置默认），见 src/builtin-roles.ts。
//
// 保存校验（2026-12-05 起与派发期解耦）：
//   - 形状：id 形状/唯一、职责非空、worker 形状 —— 判据是 `StrictRoleRowSchema`（zod），这里只把 issue
//     薄映射成 UI 可内联的 `{index, field, code, message}`（错误码与格式不变）；
//   - 路由：**宿主模型目录**（provider/model/effort 存不存在），**不看本会话冻结白名单**——
//     角色库是跨会话的资产，本会话不可派只是「现在派不出去」，不该因此存不进去；
//   - 本会话能不能派仍由 `roleViewOf` 的 `dispatchable` 如实标出，`task_create` 创建期早拒、派发期硬拒。
// 保存后是否「立即生效」由调用方回读当前配置判定（volatile 引用 + `.get()`），读不回新值就如实说
// `reload-required`，不静默假装成功。
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { RoleRowSchema, ROLE_ROW_FIELDS, StrictRoleRowSchema, WorkerPinSchema, builtinRoleOf, completeRoleTable, decorateRoles, roleFieldsOf, storedRolesOf } from './builtin-roles.ts'
import type { DecoratedRole, RoleRow, WorkerPin } from './builtin-roles.ts'
import { parentRouteOf, policyCodeOf, policyKindOf, readAllowedRoutes, workerRouteAllowed } from '../../kernel/src/worker-authorizer.ts'
import type { CoordinatorAgentLike, ParentRoute, PolicyKind, PolicyRead, RoutePair } from '../../kernel/src/worker-authorizer.ts'
import { messageOf, recordOf } from '../../kernel/src/util.ts'
import { ROLE_GATE_VALUES, ROLE_SANDBOX_VALUES } from '../../kernel/src/role-facts.ts'

/** 校验失败/错误回执（zod 真源）：统一 `{ok:false, code, message, ...}`，让调用方一次改对。 */
const RoleProblemDetailSchema = z.looseObject({ ok: z.literal(false), code: z.string(), message: z.string() })
export type RoleProblemDetail = z.infer<typeof RoleProblemDetailSchema>

export const invalid = (code: string, message: string, extra: Record<string, unknown> = {}): RoleProblemDetail =>
  RoleProblemDetailSchema.parse({ ok: false, code, message, ...extra })

/** 归一：只留六键、键序固定 —— revision 与回读比对都按它算（投影元数据与键序都不参与）。 */
const normalizeRoles = (roles: readonly RoleRow[]): RoleRow[] => roles.map(roleFieldsOf)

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
const DispatchableSchema = z.object({
  dispatchable: z.boolean(),
  note: z.string().optional(),
  reason: z.string().optional(),
})
export type DispatchableState = z.infer<typeof DispatchableSchema>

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

const RoutePairSchema = z.object({ provider: z.string(), model: z.string() })

/** 当前可派路由（给 UI 的「可改用下面之一」；读不到策略时为空，不编造）。 */
function allowedRoutesOf(policy: PolicyRead, parent: ParentRoute): RoutePair[] {
  const kind = policyKindOf(policy.kind)
  if (kind.routes === 'policy') return policy.kind === 'present' ? policy.routes.map(route => RoutePairSchema.parse(route)) : []
  if (kind.modelCode !== undefined) return []
  return parent.provider === undefined || parent.model === undefined ? [] : [{ provider: parent.provider, model: parent.model }]
}

/** 投影行（zod 真源）：角色六键 + 本会话可派状态 + 内置元数据（worker 缺省显式投影成 null）。 */
const RoleViewRoleSchema = z.object({
  ...ROLE_ROW_FIELDS,
  worker: WorkerPinSchema.nullable(),
  dispatchable: z.boolean(),
  note: z.string().optional(),
  reason: z.string().optional(),
  builtin: z.boolean(),
  overridden: z.boolean(),
  effortPreference: z.array(z.string()),
})
export type RoleViewRole = z.infer<typeof RoleViewRoleSchema>

/** 读投影（zod 真源：revision + 行 + 策略 + 可派路由）。 */
const PolicyKindSchema = z.enum(['present', 'none', 'invalid', 'unreadable'])
const RoleViewSchema = z.object({
  revision: z.string(),
  roles: z.array(RoleViewRoleSchema),
  policy: z.object({ kind: PolicyKindSchema }),
  allowedRoutes: z.array(RoutePairSchema),
})
export type RoleView = z.infer<typeof RoleViewSchema>

/**
 * 角色表的**读投影**（列表里每一行给 UI / 工具看的字段）：不写盘、不发请求。
 * @param roles 已解析的角色表
 * @param agent 协调者 agent（读白名单与父路由；缺省 = 读不到策略）
 */
function roleViewOf(roles: readonly RoleRow[], agent: CoordinatorAgentLike | undefined): RoleView {
  const policy = readAllowedRoutes(agent?.session ?? agent)
  const parent = parentRouteOf(agent)
  return RoleViewSchema.parse({
    revision: revisionOf(roles),
    roles: decorateRoles(roles).map((role: DecoratedRole) => RoleViewRoleSchema.parse({
      ...role,
      worker: role.worker ?? null,
      ...dispatchableOf(role, policy, parent),
    })),
    policy: { kind: policy.kind },
    allowedRoutes: allowedRoutesOf(policy, parent),
  })
}

/** `role_manage` 的 list / `roles-snapshot` 的返回。 */
const RoleListResultSchema = RoleViewSchema.extend({
  ok: z.literal(true),
  count: z.number(),
  writable: z.boolean(),
  reloadRequired: z.boolean(),
})
export type RoleListResult = z.infer<typeof RoleListResultSchema>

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
  return RoleListResultSchema.parse({
    ok: true,
    count: view.roles.length,
    ...view,
    writable: writable !== false,
    reloadRequired: guard !== undefined && guard.pending !== undefined,
  })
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

/** 目录条目里的 id 列表（坏条目直接丢，不编造）。 */
const CatalogItemSchema = z.looseObject({ id: z.string().optional().catch(undefined) })
const idsOf = (items: unknown): string[] => z.array(CatalogItemSchema).catch([]).parse(items)
  .flatMap(item => item.id === undefined ? [] : [item.id])

/** 宿主目录里该模型的 reasoning 档位 id 列表（读不到/没声明 = 空数组，不编造）。 */
const ModelInfoSchema = z.looseObject({
  reasoning: z.looseObject({ efforts: z.unknown().optional() }).optional().catch(undefined),
})
async function effortsOf(llm: LlmCatalogLike | undefined, provider: string, model: string, signal?: AbortSignal): Promise<string[]> {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return []
  const resolveModelInfo = llm.resolveModelInfo
  try {
    const info = await resolveModelInfo.call(llm, provider, model, signal)
    return idsOf(ModelInfoSchema.catch({}).parse(info).reasoning?.efforts).filter(id => id !== '')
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
    return invalid('ROLES_CATALOG_UNAVAILABLE', `读宿主模型目录失败：${messageOf(error)}`)
  }
  const providerIds = idsOf(providers)
  if (!providerIds.includes(worker.provider)) {
    return invalid('ROLE_PROVIDER_NOT_FOUND', `宿主目录里没有 provider "${worker.provider}"（可用：${providerIds.join('、') || '无'}）`, {
      providers: providerIds,
    })
  }
  let models: unknown
  try {
    models = await listModels.call(llm, worker.provider, signal)
  } catch (error) {
    return invalid('ROLE_MODEL_NOT_FOUND', `读 provider "${worker.provider}" 的模型列表失败：${messageOf(error)}`)
  }
  const modelIds = idsOf(models)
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
const RoleCatalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  reasoning: z.object({ efforts: z.array(z.object({ id: z.string(), name: z.string() })) }),
})
export type RoleCatalogModel = z.infer<typeof RoleCatalogModelSchema>

/** 路由下拉目录里的一个 provider。 */
const RoleCatalogGroupSchema = z.object({ id: z.string(), name: z.string(), models: z.array(RoleCatalogModelSchema) })
export type RoleCatalogGroup = z.infer<typeof RoleCatalogGroupSchema>

/** `roleCatalog` 的成功返回。 */
const RoleCatalogResultSchema = z.object({ ok: z.literal(true), groups: z.array(RoleCatalogGroupSchema) })
export type RoleCatalogResult = z.infer<typeof RoleCatalogResultSchema>

/** 目录条目的名字（缺/空 = 回落 id）。 */
const CatalogEntrySchema = z.looseObject({
  id: z.string().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
})
const nameOfEntry = (entry: z.infer<typeof CatalogEntrySchema>, fallback: string): string => (
  entry.name === undefined || entry.name === '' ? fallback : entry.name
)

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
    return invalid('ROLES_CATALOG_UNAVAILABLE', `读宿主模型目录失败：${messageOf(error)}`)
  }
  const groups: RoleCatalogGroup[] = []
  for (const provider of z.array(CatalogEntrySchema).catch([]).parse(providers)) {
    const providerId = provider.id ?? ''
    if (providerId === '') continue
    let models: unknown = []
    try {
      models = await listModels.call(llm, providerId, signal)
    } catch {
      models = [] // 单个 provider 读失败不拖垮整份目录：这一组留空，页面照实显示。
    }
    const entries: RoleCatalogModel[] = []
    for (const model of z.array(CatalogEntrySchema).catch([]).parse(models)) {
      const modelId = model.id ?? ''
      if (modelId === '') continue
      const efforts = await effortsOf(llm, providerId, modelId, signal)
      entries.push({
        id: modelId,
        name: nameOfEntry(model, modelId),
        reasoning: { efforts: efforts.map(effort => ({ id: effort, name: effort })) },
      })
    }
    groups.push({ id: providerId, name: nameOfEntry(provider, providerId), models: entries })
  }
  return RoleCatalogResultSchema.parse({ ok: true, groups })
}

/** `resolveRoleWorker` 的可注入依赖。 */
export interface ResolveRoleWorkerOptions {
  role?: unknown
  agent?: CoordinatorAgentLike
  llm?: LlmCatalogLike
  signal?: AbortSignal
}

/** 角色项里本函数读的两个字段（`worker` 故意不校验：显式给了就原样透传，形状判据留给派发期）。 */
const RoleRefSchema = z.looseObject({ id: z.unknown().optional(), worker: z.unknown().optional() })
const PassthroughWorker = z.custom<WorkerPin>(() => true)

/**
 * **创建期解析角色默认路由**（`task_create` 用）：
 *   - 角色显式钉了路由 → 原样用；
 *   - 内置角色没钉路由 → **动态继承协调者当前 provider/model**，effort 取偏好序列里第一个该模型支持的档位
 *     （一个都不支持就不传 effort）；
 *   - 自定义角色没钉路由 → undefined（派发期用协调者默认 worker）。
 */
export async function resolveRoleWorker({ role, agent, llm, signal }: ResolveRoleWorkerOptions = {}): Promise<WorkerPin | undefined> {
  const parsed = RoleRefSchema.safeParse(role)
  if (!parsed.success) return undefined
  // 显式 worker 原样透传（包含形状不对的值）：判据留给派发期，不能在这里静默回落默认路由。
  if (parsed.data.worker !== undefined) return PassthroughWorker.parse(parsed.data.worker)
  const builtin = builtinRoleOf(parsed.data.id)
  if (builtin === undefined) return undefined
  const parent = parentRouteOf(agent)
  if (typeof parent.provider !== 'string' || parent.provider === '') return undefined
  if (typeof parent.model !== 'string' || parent.model === '') return undefined
  const efforts = await effortsOf(llm, parent.provider, parent.model, signal)
  const preferred = builtin.effortPreference.find(effort => efforts.includes(effort))
  return WorkerPinSchema.parse({ provider: parent.provider, model: parent.model, ...(preferred === undefined ? {} : { reasoningEffort: preferred }) })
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

/** 整表校验里的一条问题（zod 真源；带 index/field，UI 才能内联到对应输入框下）。 */
const RoleProblemSchema = z.object({
  index: z.number().optional(),
  field: z.string(),
  code: z.string(),
  message: z.string(),
  efforts: z.array(z.string()).optional(),
})
export type RoleProblem = z.infer<typeof RoleProblemSchema>

/** 整表校验结果：要么给出合法角色表，要么给出问题清单。 */
const RoleTableValidationSchema = z.object({
  roles: z.array(RoleRowSchema).optional(),
  problems: z.array(RoleProblemSchema).optional(),
  code: z.string().optional(),
})
export type RoleTableValidation = z.infer<typeof RoleTableValidationSchema>

/** `validateRoleTable` 的入参。 */
export interface ValidateRoleTableOptions {
  nextRoles?: unknown
  llm?: LlmCatalogLike
  signal?: AbortSignal
}

const ROLE_KEYS_TEXT = 'id/name/responsibility/worker/sandbox/gate'

/** 一条 zod issue → UI 可内联的问题行（错误码与 `{index, field, code, message}` 格式不变）。 */
const problemOf = (issue: z.core.$ZodIssue, index: number): RoleProblem => {
  const field = issue.path.length === 0 ? 'role' : String(issue.path[0])
  if (issue.code === 'unrecognized_keys') {
    if (field === 'worker') return { index, field, code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：含不认识的键 ${issue.keys.join('、')}` }
    const unknown = issue.keys[0] ?? ''
    return { index, field: unknown, code: 'ROLES_INVALID', message: `不认识的键 ${unknown}（只认 ${ROLE_KEYS_TEXT}）` }
  }
  if (field === 'role') return { index, field, code: 'ROLES_INVALID', message: '角色必须是对象' }
  if (field === 'id') {
    return { index, field, code: 'ROLE_ID_INVALID', message: 'id 必须匹配 ^[a-z0-9][a-z0-9-]*$（小写字母/数字/连字符，不能以连字符开头）' }
  }
  if (field === 'responsibility') return { index, field, code: 'ROLE_RESPONSIBILITY_REQUIRED', message: '职责不能为空' }
  if (field === 'sandbox' || field === 'gate') {
    const values = field === 'sandbox' ? ROLE_SANDBOX_VALUES : ROLE_GATE_VALUES
    return { index, field, code: 'ROLE_MODE_INVALID', message: `${field} 只接受 ${values.join(' / ')}` }
  }
  if (field === 'worker') {
    // worker 本身不是对象（null / 数字 / 数组）：zod 的默认英文 issue 不适合给 UI，这里收敛回旧文案。
    if (issue.code === 'invalid_type' && issue.path.length === 1) return { index, field, code: 'ROLE_WORKER_SHAPE', message: 'worker 形状非法：不是对象' }
    return { index, field, code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${issue.message}` }
  }
  return { index, field, code: 'ROLES_INVALID', message: issue.message }
}

/**
 * 整表校验（`roles-save` 的前置层）：形状/重复/职责/宿主目录，**问题一次报全**，
 * 每条带 `index` + `field`，UI 才能把错误内联到对应输入框下。
 */
async function validateRoleTable({ nextRoles, llm, signal }: ValidateRoleTableOptions = {}): Promise<RoleTableValidation> {
  const table = z.array(z.unknown()).safeParse(nextRoles)
  if (!table.success) {
    return { code: 'ROLES_INVALID', problems: [{ field: 'roles', code: 'ROLES_INVALID', message: 'roles 必须是数组（整表替换）' }] }
  }
  const problems: RoleProblem[] = []
  const seen = new Set<string>()
  const accepted: { index: number, role: RoleRow }[] = []
  table.data.forEach((item, index) => {
    // 形状（六键 + id 形状 + 职责 + sandbox/gate 枚举 + worker）全由 schema 判，这里只做跨行唯一性。
    const parsed = StrictRoleRowSchema.safeParse(item)
    if (!parsed.success) {
      problems.push(...parsed.error.issues.map(issue => problemOf(issue, index)))
      return
    }
    const id = parsed.data.id
    if (seen.has(id)) {
      problems.push({ index, field: 'id', code: 'ROLE_ID_DUP', message: `id "${id}" 重复（同 id 只能有一个角色）` })
      return
    }
    seen.add(id)
    accepted.push({ index, role: RoleRowSchema.parse(parsed.data) })
  })
  if (problems.length > 0) return { code: problems[0]!.code, problems }
  // 路由与 effort 看宿主目录：按角色逐个查，问题同样带 index（UI 按行内联）。
  for (const entry of accepted) {
    if (entry.role.worker === undefined) continue
    const problem = await catalogProblemOf(llm, entry.role.worker, signal)
    if (problem === undefined) continue
    const efforts = z.array(z.string()).optional().catch(undefined).parse(problem.efforts)
    problems.push({
      index: entry.index,
      field: problem.code === 'ROLE_EFFORT_UNSUPPORTED' ? 'reasoningEffort' : 'worker',
      code: problem.code,
      message: problem.message,
      ...(efforts === undefined ? {} : { efforts }),
    })
  }
  if (problems.length > 0) return { code: problems[0]!.code, problems }
  return { roles: accepted.map(entry => entry.role) }
}

/** 写入口返回（`saveRoles` 的成功/失败回执，结构对齐；zod 真源）。 */
const RolePersistOutcomeSchema = z.object({
  ok: z.boolean().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
})
export type RolePersistOutcome = z.infer<typeof RolePersistOutcomeSchema>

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

/** `saveRoleTable` 的成功返回（zod 真源）。 */
const SaveRoleTableSuccessSchema = RoleViewSchema.extend({
  ok: z.literal(true),
  applied: z.enum(['immediate', 'reload-required']),
  reloadRequired: z.boolean(),
  note: z.string(),
  count: z.number(),
})
export type SaveRoleTableSuccess = z.infer<typeof SaveRoleTableSuccessSchema>

/** `saveRoleTable` 的失败返回（zod 真源）。 */
const SaveRoleTableFailureSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  error: z.string(),
  problems: z.array(RoleProblemSchema).optional(),
})
export type SaveRoleTableFailure = z.infer<typeof SaveRoleTableFailureSchema>
const failedOf = (value: unknown): SaveRoleTableFailure => SaveRoleTableFailureSchema.parse(value)

/**
 * **整表保存**（角色编辑器与 `role_manage` 共用的写前校验 + 写入口）。
 * 先 `validateRoleTable` 再一次写整张表：不会出现「写了一半」。
 * 落盘只写「自定义角色 + 改动过的内置覆盖」（`storedRolesOf`），未改动的内置角色不占配置。
 */
export async function saveRoleTable({
  roles, nextRoles, revision, persistRoles, llm, agent, signal, guard,
}: SaveRoleTableOptions): Promise<SaveRoleTableSuccess | SaveRoleTableFailure> {
  if (guard?.pending !== undefined) {
    return failedOf({ ok: false, code: 'ROLES_RELOAD_REQUIRED', error: RELOAD_REQUIRED_MESSAGE })
  }
  // 乐观并发：整表替换会把另一个页面的改动一起抹掉，所以保存必须带快照下发的 revision，
  // 不一致就 409 让页面重读后重试（不静默覆盖）。
  const current = guard === undefined ? roles() : guard.rolesOf(roles)
  if (typeof revision !== 'string' || revision === '') {
    return failedOf({ ok: false, code: 'ROLES_REVISION_REQUIRED', error: '缺少 revision：保存按整表版本校验，请先读取一次角色快照' })
  }
  if (revision !== revisionOf(current)) {
    return failedOf({
      ok: false,
      code: 'ROLES_CONFLICT',
      error: '角色表已被其他页面修改（revision 与当前表不一致），本次未写入；请重新读取最新列表后再保存',
    })
  }
  const checked = await validateRoleTable({ nextRoles, llm, signal })
  if (checked.problems !== undefined) {
    return failedOf({
      ok: false,
      code: checked.code ?? 'ROLES_INVALID',
      error: checked.problems.map(item => item.message).join('；'),
      problems: checked.problems,
    })
  }
  // 提交的表补齐内置（提交里缺某个内置 = 恢复默认），再算落盘表。
  const effective = completeRoleTable(checked.roles)
  const stored = storedRolesOf(effective)
  const unchanged = JSON.stringify(normalizeRoles(storedRolesOf(current))) === JSON.stringify(normalizeRoles(stored))
  if (!unchanged) {
    const saved = RolePersistOutcomeSchema.catch({}).parse(await persistRoles(stored))
    if (saved.ok === false) {
      return failedOf({ ok: false, code: saved.code ?? 'ROLES_SAVE_FAILED', error: saved.message ?? '保存配置失败' })
    }
  }
  const applied = unchanged ? 'immediate' : appliedOf(roles, effective)
  if (applied === 'reload-required') guard?.note(effective)
  const view = roleViewOf(effective, agent)
  return SaveRoleTableSuccessSchema.parse({
    ok: true,
    applied,
    reloadRequired: applied === 'reload-required',
    revision: revisionOf(effective),
    note: APPLIED_NOTE[applied],
    count: effective.length,
    roles: view.roles,
    policy: view.policy,
    allowedRoutes: view.allowedRoutes,
  })
}

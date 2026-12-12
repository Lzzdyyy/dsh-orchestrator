// 角色库的**读取投影 + 保存校验**：`role_manage` 工具与侧栏「专家角色」面板（端点 roles-snapshot /
// roles-save）共用同一份判据，避免工具和页面对「什么算合法角色」各写一遍。
//
// 写入仍然只有一条通道：调用方注入的 `persistRoles`（= ./roles.ts#saveRoles → 宿主 configEditor.edit）。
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
import type { CoordinatorAgentLike, ParentRoute, PolicyRead, RoutePair } from '../../kernel/src/worker-authorizer.ts'
import { compact, nonEmptyString, traverseSeries } from '../../kernel/src/util.ts'
import { attemptAsync, attemptMessage, isSome, valueOr } from '../../kernel/src/result.ts'

/** 校验失败/错误回执（zod 真源）：统一 `{ok:false, code, message, ...}`，让调用方一次改对。 */
const RoleProblemDetailSchema = z.looseObject({ ok: z.literal(false), code: z.string(), message: z.string() })
export type RoleProblemDetail = z.infer<typeof RoleProblemDetailSchema>

export const roleProblem = (code: string, message: string, extra: Record<string, unknown> = {}): RoleProblemDetail =>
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
const DispatchableSchema = z.object({ dispatchable: z.boolean(), note: z.string().optional(), reason: z.string().optional() })
export type DispatchableState = z.infer<typeof DispatchableSchema>

/** 可派发判定：没钉路由 = 走协调者默认 worker（可派）；钉了路由要看本会话白名单。 */
function dispatchableOf(role: RoleRow, policy: PolicyRead, parent: ParentRoute): DispatchableState {
  if (role.worker === undefined) return { dispatchable: true, note: '默认继承 worker' }
  const code = routeCodeOf(policy, parent, role.worker)
  if (code === undefined) return { dispatchable: true }
  const kind = policyKindOf(policy.kind)
  if (kind.routes === 'policy') return { dispatchable: false, reason: `worker 不在本会话冻结白名单内（派发期会报 ${code}）` }
  return { dispatchable: false, reason: kind.modelCode === undefined
    ? `本会话没有模型白名单：只有父路由可派（派发期会报 ${code}）`
    : '读不到本会话模型授权策略，无法判定（派发期会报 WORKER_UNSUPPORTED）' }
}

const RoutePairSchema = z.object({ provider: z.string(), model: z.string() })

/** 当前可派路由（给 UI 的「可改用下面之一」；读不到策略时为空，不编造）。 */
function allowedRoutesOf(policy: PolicyRead, parent: ParentRoute): RoutePair[] {
  const kind = policyKindOf(policy.kind)
  if (kind.routes === 'policy') return policy.kind === 'present' ? policy.routes.map(route => RoutePairSchema.parse(route)) : []
  return kind.modelCode !== undefined || parent.provider === undefined || parent.model === undefined ? [] : [{ provider: parent.provider, model: parent.model }]
}

/** 投影行（zod 真源）：角色六键 + 本会话可派状态 + 内置元数据（worker 缺省显式投影成 null）。 */
const RoleViewRoleSchema = z.object({
  ...ROLE_ROW_FIELDS, worker: WorkerPinSchema.nullable(), dispatchable: z.boolean(),
  note: z.string().optional(), reason: z.string().optional(),
  builtin: z.boolean(), overridden: z.boolean(), effortPreference: z.array(z.string()),
})
export type RoleViewRole = z.infer<typeof RoleViewRoleSchema>

/** 读投影（zod 真源：revision + 行 + 策略 + 可派路由）。 */
const PolicyKindSchema = z.enum(['present', 'none', 'invalid', 'unreadable'])
const RoleViewSchema = z.object({
  revision: z.string(), roles: z.array(RoleViewRoleSchema),
  policy: z.object({ kind: PolicyKindSchema }), allowedRoutes: z.array(RoutePairSchema),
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
    roles: decorateRoles(roles).map((role: DecoratedRole) => RoleViewRoleSchema.parse({ ...role, worker: role.worker ?? null, ...dispatchableOf(role, policy, parent) })),
    policy: { kind: policy.kind }, allowedRoutes: allowedRoutesOf(policy, parent),
  })
}

/** `role_manage` 的 list / `roles-snapshot` 的返回。 */
const RoleListResultSchema = RoleViewSchema.extend({ ok: z.literal(true), count: z.number(), writable: z.boolean(), reloadRequired: z.boolean() })
export type RoleListResult = z.infer<typeof RoleListResultSchema>

/** `listRoles` 的可注入依赖。 */
export interface ListRolesOptions { guard?: RoleWriteGuard; writable?: boolean }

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
  const current = guard === undefined ? roles() : guard.rolesOf(roles); const view = roleViewOf(current, agent)
  return RoleListResultSchema.parse({ ...view, ok: true, count: view.roles.length, writable: writable !== false, reloadRequired: guard?.pending !== undefined })
}

/** 白名单校验：越界回可派路由；会话策略读不到时 fail closed（与派发期同取向）。 */
export function routeProblemOf(agent: CoordinatorAgentLike | undefined, worker: WorkerPin): RoleProblemDetail | undefined {
  const policy = readAllowedRoutes(agent?.session ?? agent); const parent = parentRouteOf(agent)
  if (routeCodeOf(policy, parent, worker) === undefined) return undefined
  const kind = policyKindOf(policy.kind)
  if (kind.modelCode !== undefined) {
    return roleProblem('ROLES_POLICY_UNREADABLE', '读不到本会话的模型授权策略（事件通道不可用或 payload 损坏），无法校验 worker：去掉 worker 路由（留空即默认继承 worker），或重启会话后再保存')
  }
  return roleProblem('ROLE_ROUTE_NOT_AUTHORIZED', kind.routes === 'policy'
    ? `worker ${worker.provider}/${worker.model} 不在本会话冻结白名单内；改用下面可派路由之一`
    : '本会话没有模型白名单：worker 只能等于父路由（或省略 worker）', { allowedRoutes: allowedRoutesOf(policy, parent) })
}

/** 宿主 llm 服务里本模块用到的方法（读目录/档位；都可缺省，缺省按「读不到」处理）。 */
export interface LlmCatalogLike {
  listProviders?: (signal?: AbortSignal) => Promise<unknown>
  listModels?: (provider: string, signal?: AbortSignal) => Promise<unknown>
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
}

/** 目录条目（provider / model）的 id 与显示名；坏条目直接丢，不编造。 */
const CatalogEntrySchema = z.looseObject({ id: z.string().optional().catch(undefined), name: z.string().optional().catch(undefined) })
const entryNameOf = (entry: z.infer<typeof CatalogEntrySchema>, fallback: string): string =>
  nonEmptyString(entry.name) ?? fallback

/** 宿主目录里该模型的 reasoning 档位 id 列表（读不到/没声明 = 空数组，不编造）。 */
const ModelInfoSchema = z.looseObject({
  reasoning: z.looseObject({ efforts: z.unknown().optional() }).optional().catch(undefined),
})
async function effortsOf(llm: LlmCatalogLike | undefined, provider: string, model: string, signal?: AbortSignal): Promise<string[]> {
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return []
  const resolveModelInfo = llm.resolveModelInfo
  return valueOr(await attemptAsync(async () => {
    const info = await resolveModelInfo.call(llm, provider, model, signal)
    return z.array(CatalogEntrySchema).catch([]).parse(ModelInfoSchema.catch({}).parse(info).reasoning?.efforts)
      .flatMap(item => (item.id === undefined || item.id === '' ? [] : [item.id]))
  }), [])
}

/** 路由下拉目录里的一条模型 / 一个 provider。 */
const RoleCatalogModelSchema = z.object({
  id: z.string(), name: z.string(), reasoning: z.object({ efforts: z.array(z.object({ id: z.string(), name: z.string() })) }),
})
export type RoleCatalogModel = z.infer<typeof RoleCatalogModelSchema>
const RoleCatalogGroupSchema = z.object({ id: z.string(), name: z.string(), models: z.array(RoleCatalogModelSchema) })
export type RoleCatalogGroup = z.infer<typeof RoleCatalogGroupSchema>
const RoleCatalogResultSchema = z.object({ ok: z.literal(true), groups: z.array(RoleCatalogGroupSchema) })
export type RoleCatalogResult = z.infer<typeof RoleCatalogResultSchema>

/** 目录读取的判别联合：保存期校验与下拉目录共用同一段 provider → model → efforts 遍历。 */
type CatalogRead =
  | { kind: 'ok'; groups: RoleCatalogGroup[] }
  | { kind: 'unavailable'; message: string }

/** 目录读取的最小能力面（方法存在性由 scanCatalog 先收窄）。 */
interface ReadableCatalog extends LlmCatalogLike {
  listProviders: (signal: AbortSignal | undefined) => Promise<unknown>
  listModels: (provider: string, signal: AbortSignal | undefined) => Promise<unknown>
}
type CatalogEntry = z.infer<typeof CatalogEntrySchema>

const catalogModelOf = (model: CatalogEntry, id: string, efforts: string[]): RoleCatalogModel => ({
  id, name: entryNameOf(model, id), reasoning: { efforts: efforts.map(effort => ({ id: effort, name: effort })) },
})

async function catalogGroupOf(llm: ReadableCatalog, provider: CatalogEntry, signal: AbortSignal | undefined): Promise<RoleCatalogGroup | undefined> {
  const id = provider.id ?? ''
  if (id === '') return undefined
  const models = valueOr(await attemptAsync(() => llm.listModels(id, signal)), [])
  const entries = compact(await traverseSeries(
    z.array(CatalogEntrySchema).catch([]).parse(models),
    async model => {
      const modelId = model.id ?? ''
      return modelId === '' ? undefined : catalogModelOf(model, modelId, await effortsOf(llm, id, modelId, signal))
    },
  ))
  return { id, name: entryNameOf(provider, id), models: entries }
}

async function scanCatalog(llm: LlmCatalogLike | undefined, signal?: AbortSignal): Promise<CatalogRead> {
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { kind: 'unavailable', message: '读不到宿主模型目录（llm 服务缺 listProviders/listModels）' }
  }
  const catalog: ReadableCatalog = { listProviders: llm.listProviders, listModels: llm.listModels, resolveModelInfo: llm.resolveModelInfo }
  const providers = await attemptAsync(() => catalog.listProviders(signal))
  if (!providers.ok) return { kind: 'unavailable', message: `读宿主模型目录失败：${attemptMessage(providers)}` }
  const groups = compact(await traverseSeries(
    z.array(CatalogEntrySchema).catch([]).parse(providers.value),
    provider => catalogGroupOf(catalog, provider, signal),
  ))
  return { kind: 'ok', groups }
}

/** 保存期路由校验（与派发期授权解耦）：只看宿主目录里这个 provider/model/effort 存不存在。 */
function catalogProblemFrom(catalog: Extract<CatalogRead, { kind: 'ok' }>, worker: WorkerPin): RoleProblemDetail | undefined {
  const providers = catalog.groups.map(group => group.id)
  const provider = catalog.groups.find(group => group.id === worker.provider)
  if (provider === undefined) return roleProblem('ROLE_PROVIDER_NOT_FOUND', `宿主目录里没有 provider "${worker.provider}"（可用：${providers.join('、') || '无'}）`, { providers })
  const model = provider.models.find(item => item.id === worker.model)
  if (model === undefined) return roleProblem('ROLE_MODEL_NOT_FOUND', `provider "${worker.provider}" 下没有模型 "${worker.model}"`, { models: provider.models.map(item => item.id) })
  if (worker.reasoningEffort === undefined) return undefined
  const efforts = model.reasoning.efforts.map(effort => effort.id)
  if (efforts.includes(worker.reasoningEffort)) return undefined
  return roleProblem('ROLE_EFFORT_UNSUPPORTED', efforts.length === 0
    ? `模型 ${worker.provider}/${worker.model} 没有声明任何 reasoning 档位，不能设置 reasoningEffort="${worker.reasoningEffort}"`
    : `模型 ${worker.provider}/${worker.model} 不支持 reasoningEffort="${worker.reasoningEffort}"`, { efforts })
}

/** 角色面板的路由下拉目录（roles-catalog）：与保存期校验读同一段目录遍历。 */
export async function roleCatalog(llm: LlmCatalogLike | undefined, signal?: AbortSignal): Promise<RoleCatalogResult | RoleProblemDetail> {
  const catalog = await scanCatalog(llm, signal)
  if (catalog.kind === 'unavailable') {
    return roleProblem('ROLES_CATALOG_UNAVAILABLE', '读不到宿主模型目录（llm 服务缺 listProviders/listModels）；请手填 provider/model')
  }
  return RoleCatalogResultSchema.parse({ ok: true, groups: catalog.groups })
}

/** `resolveRoleWorker` 的可注入依赖。 */
export interface ResolveRoleWorkerOptions { role?: unknown; agent?: CoordinatorAgentLike; llm?: LlmCatalogLike; signal?: AbortSignal }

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
  const provider = nonEmptyString(parent.provider)
  const model = nonEmptyString(parent.model)
  if (!isSome(provider) || !isSome(model)) return undefined
  const efforts = await effortsOf(llm, provider, model, signal)
  const preferred = builtin.effortPreference.find(effort => efforts.includes(effort))
  return WorkerPinSchema.parse({ provider, model, ...(preferred === undefined ? {} : { reasoningEffort: preferred }) })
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
const appliedOf = (roles: () => readonly RoleRow[], nextRoles: readonly RoleRow[]): 'immediate' | 'reload-required' =>
  (JSON.stringify(normalizeRoles(roles())) === JSON.stringify(normalizeRoles(nextRoles)) ? 'immediate' : 'reload-required')

const APPLIED_NOTE = Object.freeze({
  immediate: '已写入配置并立即生效（本次未重启、未重载插件）',
  'reload-required': '配置已写入，但本进程读回来仍是旧值（版本不匹配）：需重载插件后才生效',
} satisfies Record<'immediate' | 'reload-required', string>)

const RELOAD_REQUIRED_MESSAGE = '角色表已写入配置但本进程尚未生效：需重载插件后才能继续修改（重载前不再接受新的写入）'

/** 整表校验里的一条问题（zod 真源；带 index/field，UI 才能内联到对应输入框下）。 */
const RoleProblemSchema = z.object({
  index: z.number().optional(), field: z.string(), code: z.string(), message: z.string(), efforts: z.array(z.string()).optional(),
})
export type RoleProblem = z.infer<typeof RoleProblemSchema>

/** 整表校验结果：要么给出合法角色表，要么给出问题清单。 */
const RoleTableValidationSchema = z.object({
  roles: z.array(RoleRowSchema).optional(), problems: z.array(RoleProblemSchema).optional(), code: z.string().optional(),
})
export type RoleTableValidation = z.infer<typeof RoleTableValidationSchema>

/** `validateRoleTable` 的入参。 */
export interface ValidateRoleTableOptions { nextRoles?: unknown; llm?: LlmCatalogLike; signal?: AbortSignal }

const ROLE_KEYS_TEXT = 'id/name/responsibility/worker/sandbox/gate'

/** zod 字段 → 错误码；文案直接取 schema 的 message（`builtin-roles` 是唯一真源）。 */
const ROLE_PROBLEM_CODES: Readonly<Record<string, string>> = Object.freeze({
  id: 'ROLE_ID_INVALID', responsibility: 'ROLE_RESPONSIBILITY_REQUIRED',
  sandbox: 'ROLE_MODE_INVALID', gate: 'ROLE_MODE_INVALID', worker: 'ROLE_WORKER_SHAPE',
})

/** zod issue → UI 可内联的问题行（单条 save 不带 index；整表保存带 index）。 */
export const roleProblemOf = (issue: z.core.$ZodIssue, index?: number): RoleProblem => {
  const field = issue.path.length === 0 ? 'role' : String(issue.path[0])
  const at = index === undefined ? {} : { index }
  if (issue.code === 'unrecognized_keys') {
    return field === 'worker'
      ? { ...at, field, code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${issue.message}` }
      : { ...at, field: issue.keys[0] ?? 'role', code: 'ROLES_INVALID', message: `不认识的键 ${issue.keys.join('、')}（只认 ${ROLE_KEYS_TEXT}）` }
  }
  if (field === 'role') return { ...at, field, code: 'ROLES_INVALID', message: '角色必须是对象' }
  if (field === 'worker') return { ...at, field, code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${issue.message}` }
  return { ...at, field, code: ROLE_PROBLEM_CODES[field] ?? 'ROLES_INVALID', message: issue.message }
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
  // 形状（六键 + id 形状 + 职责 + sandbox/gate 枚举 + worker）全由 schema 判，这里只做跨行唯一性。
  const scan = table.data.reduce<{ accepted: { index: number, role: RoleRow }[], problems: RoleProblem[], seen: ReadonlySet<string> }>(
    (state, item, index) => {
      const parsed = StrictRoleRowSchema.safeParse(item)
      if (!parsed.success) return { ...state, problems: [...state.problems, ...parsed.error.issues.map(issue => roleProblemOf(issue, index))] }
      if (state.seen.has(parsed.data.id)) {
        return { ...state, problems: [...state.problems, { index, field: 'id', code: 'ROLE_ID_DUP', message: `id "${parsed.data.id}" 重复（同 id 只能有一个角色）` }] }
      }
      return {
        accepted: [...state.accepted, { index, role: RoleRowSchema.parse(parsed.data) }],
        problems: state.problems,
        seen: new Set([...state.seen, parsed.data.id]),
      }
    },
    { accepted: [], problems: [], seen: new Set() },
  )
  if (scan.problems.length > 0) return { code: scan.problems[0]!.code, problems: scan.problems }
  // 路由与 effort 看宿主目录：整表只扫一次目录，问题带 index（UI 按行内联）。
  const workers = scan.accepted.flatMap(entry => (entry.role.worker === undefined ? [] : [{ index: entry.index, worker: entry.role.worker }]))
  if (workers.length === 0) return { roles: scan.accepted.map(entry => entry.role) }
  const catalog = await scanCatalog(llm, signal)
  if (catalog.kind === 'unavailable') {
    return {
      code: 'ROLES_CATALOG_UNAVAILABLE',
      problems: workers.map(({ index }) => ({ index, field: 'worker', code: 'ROLES_CATALOG_UNAVAILABLE', message: `${catalog.message}，无法校验路由；稍后重试` })),
    }
  }
  const routeProblems = workers.flatMap(({ index, worker }) => {
    const problem = catalogProblemFrom(catalog, worker)
    if (problem === undefined) return []
    const efforts = z.array(z.string()).optional().catch(undefined).parse(problem.efforts)
    return [{
      index, field: problem.code === 'ROLE_EFFORT_UNSUPPORTED' ? 'reasoningEffort' : 'worker',
      code: problem.code, message: problem.message, ...(efforts === undefined ? {} : { efforts }),
    }]
  })
  return routeProblems.length > 0 ? { code: routeProblems[0]!.code, problems: routeProblems } : { roles: scan.accepted.map(entry => entry.role) }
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
  ok: z.literal(true), applied: z.enum(['immediate', 'reload-required']),
  reloadRequired: z.boolean(), note: z.string(), count: z.number(),
})
export type SaveRoleTableSuccess = z.infer<typeof SaveRoleTableSuccessSchema>

/** `saveRoleTable` 的失败返回（zod 真源）。 */
const SaveRoleTableFailureSchema = z.object({
  ok: z.literal(false), code: z.string(), error: z.string(), problems: z.array(RoleProblemSchema).optional(),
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
  if (guard?.pending !== undefined) return failedOf({ ok: false, code: 'ROLES_RELOAD_REQUIRED', error: RELOAD_REQUIRED_MESSAGE })
  // 乐观并发：整表替换会把另一个页面的改动一起抹掉，所以保存必须带快照下发的 revision，
  // 不一致就 409 让页面重读后重试（不静默覆盖）。
  const current = guard === undefined ? roles() : guard.rolesOf(roles)
  if (typeof revision !== 'string' || revision === '') {
    return failedOf({ ok: false, code: 'ROLES_REVISION_REQUIRED', error: '缺少 revision：保存按整表版本校验，请先读取一次角色快照' })
  }
  if (revision !== revisionOf(current)) {
    return failedOf({ ok: false, code: 'ROLES_CONFLICT', error: '角色表已被其他页面修改（revision 与当前表不一致），本次未写入；请重新读取最新列表后再保存' })
  }
  const checked = await validateRoleTable({ nextRoles, llm, signal })
  if (checked.problems !== undefined) {
    return failedOf({ ok: false, code: checked.code ?? 'ROLES_INVALID', error: checked.problems.map(item => item.message).join('；'), problems: checked.problems })
  }
  // 提交的表补齐内置（提交里缺某个内置 = 恢复默认），再算落盘表。
  const effective = completeRoleTable(checked.roles)
  const stored = storedRolesOf(effective)
  const unchanged = JSON.stringify(normalizeRoles(storedRolesOf(current))) === JSON.stringify(normalizeRoles(stored))
  if (!unchanged) {
    const saved = RolePersistOutcomeSchema.catch({}).parse(await persistRoles(stored))
    if (saved.ok === false) return failedOf({ ok: false, code: saved.code ?? 'ROLES_SAVE_FAILED', error: saved.message ?? '保存配置失败' })
  }
  const applied = unchanged ? 'immediate' : appliedOf(roles, effective)
  if (applied === 'reload-required') guard?.note(effective)
  return SaveRoleTableSuccessSchema.parse({
    ...roleViewOf(effective, agent), ok: true, applied, reloadRequired: applied === 'reload-required',
    revision: revisionOf(effective), note: APPLIED_NOTE[applied], count: effective.length,
  })
}

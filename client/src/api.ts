/**
 * 面板与宿主的 HTTP 契约（P7 / T7.2 迁入）：全部走 POST ${ROUTE}，payload 带 endpoint。
 *
 * - 只读：snapshot / detail / artifacts / preview / session-role
 * - 写动作：stop / retry / message / delete（幂等键 clientRequestId）、open-main
 * 端点白名单与零写入约束由服务端 src/host-route.js 与 test/panel/host-route.test.js 兜住。
 */
import { ROUTE } from './constants.ts'
import type {
  ArtifactItem, AutomationRow, CheckSpec, GroupDetail, GroupSummary, PanelSnapshot,
  PanelTask, PreviewData, ReviewStats, TaskArtifact,
} from './types.ts'

/** 服务端统一失败格式 `{ ok:false, code, error }`；`code` 稳定可编程，`error` 是给人看的中文。 */
interface JsonBody {
  ok?: boolean
  error?: string
  code?: string
  [key: string]: unknown
}

/** 面板动作抛出的错误：Error 上同时挂 code/status（再按端点补 problems/efforts）。 */
export interface ActionFailure extends Error {
  code?: string
  status?: number
  problems?: unknown[]
  efforts?: unknown[]
}

/** `open-main` / `open-main` 合并入口的返回值。 */
export interface OpenMainBody {
  ok?: boolean
  sessionId: string
  error?: string
  [key: string]: unknown
}

/** 详情端点下发的 brief（结构化派发说明）。 */
export interface TaskBrief {
  goal?: string | null
  acceptance?: unknown
  constraints?: unknown
  refs?: unknown
  user_verbatim?: unknown
  checks?: CheckSpec[]
  [key: string]: unknown
}

/** 详情端点下发的任务扩展（比快照多 brief / 最新回复 / 目标 / 产物阶段）。 */
export interface DetailTask extends PanelTask {
  group?: string | null
  closeReasonLabel?: string | null
  brief?: TaskBrief | null
  goal?: string | null
  target?: string | null
  lastMessage?: {
    stored?: string
    summary?: string
    text?: string
    path?: string
    at?: number
    chars?: number
    stopReason?: string
  } | null
}

/** 依赖 / 下游行（已删除的前置只留占位 + 墓碑引用）。 */
export interface DepRow { id?: string; ref?: string; title?: string; status?: string; error?: string | null }

/** 详情端点（`endpoint: 'detail'`）：任务 + 正文来源 + 消息 + 依赖 / 下游 + 引用索引。 */
export interface DetailBody {
  ok?: boolean
  task?: DetailTask | null
  body?: { source?: string; unavailable?: string } | null
  refs?: { ref?: string; title?: string; deleted?: boolean }[]
  messages?: {
    id?: string
    seq?: number
    kind?: string
    at?: number
    text?: string
    body?: boolean
    delivery?: string | null
    [key: string]: unknown
  }[]
  dependencies?: DepRow[]
  dependents?: DepRow[]
  artifacts?: TaskArtifact[]
  [key: string]: unknown
}

/** 产物库端点（`endpoint: 'artifacts'`）。 */
export interface ArtifactsBody { ok?: boolean; items?: ArtifactItem[] }

/** 组列表端点（`endpoint: 'groups'`）。 */
export interface GroupsBody {
  ok?: boolean
  groups?: GroupSummary[]
  ungrouped?: { total: number; delivered: number; active: number; failed: number } | null
}

/** 日历端点（`endpoint: 'calendar'`）：每天的任务 + 当天自动化触发。 */
export interface CalendarBody {
  ok?: boolean
  days?: { date: string; tasks: PanelTask[]; automations: { id?: string; title?: string; timingText?: string }[] }[]
}

/** 自动化端点（`endpoint: 'automations'`）。 */
export interface AutomationsBody { ok?: boolean; available?: boolean; rows?: AutomationRow[] }

/** 能力包快照端点（`endpoint: 'pack-snapshot'`）。 */
export interface PackSnapshotBody { ok?: boolean; usable?: boolean; error?: string | null; packs?: PackRowView[]; [key: string]: unknown }

/** 一条健康检查（`src/pack/health.js` 的投影）。 */
export interface PackCheck { ok?: boolean; soft?: boolean; label?: string; detail?: string; [key: string]: unknown }

/** 包健康摘要。 */
export interface PackHealth { checks?: PackCheck[]; [key: string]: unknown }

/** CLI 安装计划的体积估算。 */
export interface PackPlanSize {
  unpackedMiB?: number
  storeMiB?: number
  packages?: number
  coldSeconds?: number
  warmSeconds?: number
}

/** CLI 安装计划（确认卡展示的只读投影）。 */
export interface PackPlan {
  planHash: string
  package?: string
  version?: string
  manager?: string
  scope?: string
  registry?: string
  integrity?: string
  license?: string
  argv?: string[]
  manualCommand?: string
  uninstall?: string
  failure?: string
  impact: string[]
  runnable?: boolean
  size: PackPlanSize
}

/** 包内 CLI 行。 */
export interface PackCli {
  id: string
  package?: string
  version?: string
  status?: string
  plan?: PackPlan
  [key: string]: unknown
}

/** 包内环境变量声明（只下发存在性，从不下发值）。 */
export interface PackEnvRow {
  ref: string
  kind?: string
  purpose?: string
  required?: boolean
  set?: boolean
  [key: string]: unknown
}

/** 包内技能行。 */
export interface PackSkillRow { name: string; description?: string; [key: string]: unknown }

/** 能力包行（面板消费的字段；其余字段原样透传）。 */
export interface PackRowView {
  id: string
  name?: string
  description?: string
  installed?: boolean
  kind?: string
  version?: string
  publisher?: string
  dir?: string
  presetRegistered?: boolean
  deletable?: boolean
  health?: PackHealth | null
  healthLine?: string
  cli?: PackCli[]
  skills?: PackSkillRow[]
  env?: PackEnvRow[]
  error?: string
  [key: string]: unknown
}

/** 角色快照 / 目录端点（`roles-snapshot` / `roles-catalog`）。 */
export interface RolesSnapshotBody {
  ok?: boolean
  roles?: Record<string, unknown>[]
  revision?: number | null
  catalog?: Record<string, unknown>
  [key: string]: unknown
}

const readBody = async (response: Response): Promise<JsonBody> => {
  const parsed: unknown = await response.json()
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as JsonBody : {}
}

export const readSnapshot = async (signal?: AbortSignal): Promise<PanelSnapshot> => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'snapshot' }),
    signal,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = await readBody(response)
  if (body.ok !== true) throw new Error(body.error || 'bad-response')
  return body as PanelSnapshot
}

// 固定入口：由插件创建/打开唯一主会话，创建后直接跳过去。
export const openMainSession = async (): Promise<OpenMainBody> => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'open-main' }),
  })
  const body = await readBody(response)
  if (body.ok === true && typeof body.sessionId === 'string') return { ...body, sessionId: body.sessionId }
  throw new Error(body.error || '打开主会话失败')
}

// 面板动作统一失败格式是 { ok:false, code, error }；code 稳定可编程，error 是给人看的中文。
// Error 上同时挂 code/status，runPanel 才能把错误码显示在面板里。
export const actionFailure = (body: unknown, status: number): ActionFailure => {
  const record = body !== null && typeof body === 'object' ? body as JsonBody : {}
  const failure: ActionFailure = new Error(record.error || `HTTP ${status}`)
  if (typeof record.code === 'string' && record.code !== '') failure.code = record.code
  failure.status = status
  return failure
}

// 每次 message 点击生成一个请求 id：host-route 按 (taskId, clientRequestId) 去重，
// 网络重发/重复点击不会把同一条消息投递两次。
export const newRequestId = (): string => {
  const source = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (source && typeof source.randomUUID === 'function') return source.randomUUID()
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// 面板动作：detail/artifacts 只读，stop/retry/message 是写动作。
export const readDetail = async (taskId: string): Promise<DetailBody> => postEndpoint<DetailBody>({ endpoint: 'detail', taskId })

// 产物库：一次取最多 200 条，前端按项目/日期分组；预览端点只读文件前 64 KiB。
export const readArtifacts = async (limit = 200, signal?: AbortSignal): Promise<ArtifactsBody> => postEndpoint<ArtifactsBody>({ endpoint: 'artifacts', limit }, signal)

export const readPreview = async (taskId: string, path: string): Promise<PreviewData> => postEndpoint<PreviewData>({ endpoint: 'preview', taskId, path })

export const panelAction = async (endpoint: string, taskId: string | null, extra: Record<string, unknown> = {}) => {
  const payload: Record<string, unknown> = { endpoint, taskId, ...extra }
  if (endpoint === 'message' && (typeof payload.clientRequestId !== 'string' || payload.clientRequestId === '')) {
    payload.clientRequestId = newRequestId()
  }
  return postEndpoint(payload)
}

// 面板按钮和侧栏启动器共用同一条 open-main；并发点击合并成一次（平台侧创建没有互斥）。
let openMainInFlight: Promise<OpenMainBody> | null = null
export const openMainOnce = (): Promise<OpenMainBody> => {
  if (openMainInFlight !== null) return openMainInFlight
  const run = openMainSession()
  openMainInFlight = run
  const clear = () => { if (openMainInFlight === run) openMainInFlight = null }
  run.then(clear, clear)
  return run
}

// 0.25.0 / 0.36.0：把指定会话设为协调者（会话头「设为协调者」= 加入协调者名单，不改主协调者）。
// 服务端不改名、不归档、不退役旧会话；失败返回稳定 code（宿主渲染中文文案）。
export const adoptCoordinator = async (sessionId: string) => postEndpoint({ endpoint: 'adopt-session', sessionId })

// 0.36.0：让指定会话退出协调者名单（面板「主会话」行的「本会话退出」，仍需两步确认）。
// 服务端只改名单：删首位则下一位升主；删光等价「尚未打开主会话」。
export const dropCoordinator = async (sessionId: string) => postEndpoint({ endpoint: 'drop-coordinator', sessionId })

// ---------------------------------------------------------------------------
// 工作台 v1（P11）：组 / 排期（L1）/ 自动化（L2）
// 只读端点：groups / group / calendar / automations；写端点：group-save / group-archive /
// plan-set / automation-save / automation-toggle / automation-delete。
// 写端点统一带 clientRequestId（服务端按 endpoint+目标+id 做进程内幂等）与 confirm（危险动作）。
// ---------------------------------------------------------------------------
const postEndpoint = async <T = JsonBody>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal === undefined ? {} : { signal }),
  })
  const body = await readBody(response)
  if (body.ok === true) return body as T
  throw actionFailure(body, response.status)
}

export const readGroups = (signal?: AbortSignal): Promise<GroupsBody> => postEndpoint<GroupsBody>({ endpoint: 'groups' }, signal)

// t-a79e12d8：主会话导航待办（服务端只建会话 + 切指针，跳转只能客户端做）。
// 轮询 `main-nav`；处理完（成功或最终失败）用 `main-nav-ack` 让服务端丢掉这条待办。
export const readMainNav = () => postEndpoint({ endpoint: 'main-nav' })
export const ackMainNav = ({ id, ok, error }: { id?: string; ok?: boolean; error?: string } = {}) => postEndpoint({
  endpoint: 'main-nav-ack',
  id,
  ok: ok === true,
  ...(typeof error === 'string' && error !== '' ? { error } : {}),
})

export const readGroup = (groupId: string, signal?: AbortSignal): Promise<GroupDetail> => postEndpoint<GroupDetail>({ endpoint: 'group', groupId }, signal)

export const readCalendar = (from: number, to: number, signal?: AbortSignal): Promise<CalendarBody> => postEndpoint<CalendarBody>({ endpoint: 'calendar', from, to }, signal)

export const readAutomations = (signal?: AbortSignal): Promise<AutomationsBody> => postEndpoint<AutomationsBody>({ endpoint: 'automations' }, signal)

/** 复盘页：窗口内交付/确认/平均时长/失败归因/产物类型/组排行（服务端只读台账既有时间戳）。 */
export const readStats = (days: number, signal?: AbortSignal): Promise<ReviewStats> => postEndpoint<ReviewStats>({ endpoint: 'stats', days }, signal)

/** 工作台写动作：统一补 clientRequestId，失败按 code 抛（与面板动作同一套错误格式）。 */
const workbenchAction = (endpoint: string, payload: Record<string, unknown>) => postEndpoint({
  endpoint,
  ...payload,
  clientRequestId: payload?.clientRequestId ?? newRequestId(),
})

export const saveGroup = (payload: Record<string, unknown>) => workbenchAction('group-save', payload)

export const archiveGroup = (id: string, archived: boolean) => workbenchAction('group-archive', { id, archived, confirm: true })

export const setPlan = (taskId: string, plannedAt: number | null) => workbenchAction('plan-set', { taskId, plannedAt })

export const toggleAutomation = (id: string, active: boolean) => workbenchAction('automation-toggle', { id, active, confirm: true })

export const deleteAutomation = (id: string) => workbenchAction('automation-delete', { id, confirm: true })

// ---------------------------------------------------------------------------
// 0.32.0 能力包（P4）：一个只读快照 + 窄写口。
// 写动作统一带 clientRequestId（服务端按 endpoint+id+ref 去重）与 confirm；
// env-set 的值只在请求体里过一手，响应与日志都不回显。
// ---------------------------------------------------------------------------
export const readPackSnapshot = (signal?: AbortSignal): Promise<PackSnapshotBody> => postEndpoint<PackSnapshotBody>({ endpoint: 'pack-snapshot' }, signal)

export const openPackSession = (id: string, cwd?: string) => postEndpoint<{ ok?: boolean; sessionId: string }>({
  endpoint: 'pack-open',
  id,
  ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
  clientRequestId: newRequestId(),
})

export const installPackCli = (id: string, cliId: string, planHash: string) => postEndpoint({
  endpoint: 'pack-install', id, cliId, planHash, confirm: true, clientRequestId: newRequestId(),
})

export const uninstallPackCli = (id: string, cliId: string) => postEndpoint({
  endpoint: 'pack-uninstall', id, cliId, clientRequestId: newRequestId(),
})

export const deletePack = (id: string) => postEndpoint({
  endpoint: 'pack-delete', id, confirm: true, clientRequestId: newRequestId(),
})

export const copyPackEnvCommand = (id: string, ref: string) => postEndpoint<{ ok?: boolean; command: string }>({ endpoint: 'pack-env-copy', id, ref })

export const setPackEnv = (id: string, ref: string, value: string) => postEndpoint({
  endpoint: 'pack-env-set', id, ref, value, confirm: true, clientRequestId: newRequestId(),
})

// ---------------------------------------------------------------------------
// 插件页角色编辑器：一个只读投影（当前角色 + 可派路由）+ 一个窄写口（整表保存）。
// 写口只能走 `roles-save`（服务端 → src/roles.js#saveRoles）；页面不直写配置。
// 失败时把 `problems`/`efforts` 挂到 Error 上，供字段下内联报错。
// ---------------------------------------------------------------------------
const withRoleProblems = (body: unknown, failure: ActionFailure): ActionFailure => {
  const record = body !== null && typeof body === 'object' ? body as JsonBody : {}
  if (Array.isArray(record.problems)) failure.problems = record.problems
  if (Array.isArray(record.efforts)) failure.efforts = record.efforts
  return failure
}

export const readRolesSnapshot = (sessionId?: string): Promise<RolesSnapshotBody> => postEndpoint<RolesSnapshotBody>({
  endpoint: 'roles-snapshot',
  ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
})

// 路由下拉目录（provider → model → reasoning 档位）：服务端读宿主 llm 注册表，与保存期校验同一份。
export const readRolesCatalog = (sessionId?: string): Promise<RolesSnapshotBody> => postEndpoint<RolesSnapshotBody>({
  endpoint: 'roles-catalog',
  ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
})

export const saveRolesTable = async ({ roles, revision, sessionId }: {
  roles: unknown
  revision: unknown
  sessionId?: string
}): Promise<RolesSnapshotBody> => {
  const payload = {
    endpoint: 'roles-save',
    roles,
    // 整表版本（roles-snapshot 下发）：与当前表不一致 → 409 ROLES_CONFLICT，不静默覆盖别的页面。
    revision,
    clientRequestId: newRequestId(),
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
  }
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await readBody(response)
  if (body.ok === true) return body as RolesSnapshotBody
  throw withRoleProblems(body, actionFailure(body, response.status))
}

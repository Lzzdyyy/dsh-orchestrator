// 任务台账的任务域：行解析、读取、队列、状态迁移与各列更新（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { ACTIVE_STATUSES, nextStatus } from '../state.ts'
import { statusesWith, type TaskStatus } from '../status-facts.ts'
// 从叶子模块取（worktree/facts 不 import 任何东西）：避免 ledger → worktree/request → worktree/service → ledger 的环。
import { nextWorktreeState } from '../worktree/facts.ts'
import { normalizeFailureRecord, parseFailureRecord } from '../failure-record.ts'
// 版本 B《ID 出口网关》：引用 token 的生成/回填/墓碑（本模块只单向依赖它，它不 import 本模块）。
import { ensureTaskRef, retireTaskRef } from '../task/ref.ts'

// ── 对外数据模型 ─────────────────────────────────────────────────────────────

/** 有限取值的隔离状态（与 worktree/facts.js 的 WORKTREE_STATES 同集合）。 */
export type WorktreeState = 'none' | 'requested' | 'created' | 'reused' | 'degraded' | 'rejected' | 'failed' | 'cleaned'

/** 隔离来源：任务自己决定 / 配置兜底 / 默认。 */
export type WorktreeSource = 'default' | 'task' | 'config'

/** 计划状态六值（四态 + none/rejected，与 plan-mode.ts 的 PLAN_STATES 同集合）。 */
export type PlanState = 'none' | 'planning' | 'waiting_user' | 'revising' | 'approved' | 'rejected'

/** 外部 JSON 对象（brief / goal 镜像 / 消息镜像等）：只保证是普通对象来路，字段按读取方收窄。 */
export interface JsonObject {
  [key: string]: unknown
}

/** 一条交付产物（数组元素；没跑过/坏 JSON 时是空数组）。 */
export interface TaskArtifact {
  path: string
  label?: string
  exists?: boolean
  [key: string]: unknown
}

/** brief 快照（台账 `brief_json` 的解析结果；创建时写入，子会话只读）。 */
export interface BriefSnapshot {
  title?: string
  goal?: string
  target?: string
  inheritedTarget?: string
  readOnly?: boolean
  access?: string
  sandbox?: string
  gate?: string
  modeSource?: string
  acceptance?: unknown
  constraints?: unknown
  refs?: unknown
  user_verbatim?: string
  workspaceIndexEntries?: unknown
  workspaceIndexScript?: string
  experience?: unknown
  checks?: unknown
  dependsOn?: unknown
  role?: unknown
  [key: string]: unknown
}

/** 平台 goal 的只读镜像（`goal_state_json`）。 */
export interface GoalState {
  phase?: string
  [key: string]: unknown
}

/** 最新返回消息的只读镜像（`last_message_json`）。 */
export interface LastMessage {
  digest?: string
  [key: string]: unknown
}

/** 交付前验收记录（`acceptance_json`）：带 results 数组才认。 */
export interface AcceptanceRecord {
  results: unknown[]
  [key: string]: unknown
}

/** 阶段产物收集快照（`artifact_stage_json`）。 */
export interface ArtifactStage {
  mode?: unknown
  complete?: unknown
  git?: { unarchived?: unknown; [key: string]: unknown } | null
  [key: string]: unknown
}

/**
 * 阶段快照的写入形状（落盘列 `ArtifactStage` 不动）：
 * - 完整快照：`artifact/stage.ts` 的 `StageSnapshot`（带 `mode`/`complete`，不写 `reason`）；
 * - 收集失败占位：`artifact/delivery.ts` 的 `{ mode:'unknown', complete:false, reason }`。
 * `reason?: undefined` 只用于把占位挡在第二支，防止 `{mode:'files', complete:false, reason}` 这类非法组合编译通过。
 */
export type ArtifactStageWrite =
  | { mode: unknown; complete: unknown; reason?: undefined }
  | { mode: 'unknown'; complete: false; reason: string }

/**
 * 台账行：tasks 表的原始列（snake_case，SQLite 取值）。
 *
 * 与 `Task` 的差别只在归一：布尔列这里是 0/1，JSON 列这里是字符串，有限取值列是原始文本。
 */
export interface TaskRow {
  id: string
  title: string
  goal: string
  brief_json: string
  status: TaskStatus
  session_id: string | null
  target: string | null
  target_dir: string | null
  artifacts_json: string | null
  coordinator_session: string
  attempts: number
  created_at: number
  updated_at: number
  last_event_at: number
  error: string | null
  queued_at: number | null
  read_only: number
  retry_of: string | null
  depends_json: string | null
  group_id: string | null
  write_scopes_json: string | null
  priority: number
  question: string | null
  question_options_json: string | null
  progress_count: number
  stall_notified_at: number | null
  report_expected_at: number | null
  goal_state_json: string | null
  last_message_json: string | null
  keep_alive_rounds: number
  goal_rounds: number
  plan_first: number
  plan_state: string | null
  plan_path: string | null
  access: string | null
  artifact_dir: string | null
  artifact_store_dir: string | null
  delivery_pending_json: string | null
  artifact_stage_json: string | null
  worktree_path: string | null
  worktree_branch: string | null
  repo_root: string | null
  worktree_base: string | null
  worktree_mode: string | null
  worktree_source: string | null
  worktree_state: string | null
  delivered_at: number | null
  close_reason: string | null
  acceptance_json: string | null
  accepted_by: string | null
  accepted_at: number | null
  accepted_kind: string | null
  resume_count: number
  last_stop_reason: string | null
  team_task_id: string | null
  team_task_revision: number | null
  last_failure_json: string | null
  planned_at: number | null
  /** 读取 SQL LEFT JOIN task_refs 带来；旧库/未回填时是 null。 */
  ref: string | null
}

/**
 * 对外任务对象：台账行 + 归一（布尔/JSON/有限取值/默认值）+ 派生的 camel/snake 便利字段。
 *
 * 运行时字段名保持 snake_case（面板/工具/测试都按它取），这里只把取值收窄成真实形状。
 */
export interface Task extends Omit<TaskRow, 'read_only' | 'plan_first' | 'plan_state' | 'access' | 'worktree_source' | 'worktree_state'> {
  read_only: boolean
  plan_first: boolean
  plan_state: PlanState
  access: 'full' | null
  worktree_source: WorktreeSource
  worktree_state: WorktreeState
  brief: BriefSnapshot
  artifacts: TaskArtifact[]
  delivery_pending: JsonObject | null
  artifact_stage: ArtifactStage | null
  depends_on: string[]
  write_scopes: string[]
  options: string[]
  goal_state: GoalState | null
  last_message: LastMessage | null
  acceptance: AcceptanceRecord | null
  last_failure: object | null
}

// ── 行解析 ───────────────────────────────────────────────────────────────────

/** SQLite 文本列（schema 保证）：按 string 收窄，不改运行时值。 */
const textOf = (value: SQLOutputValue | undefined): string => value as string

/** SQLite 整数列（schema 保证）：按 number 收窄，不改运行时值。 */
const numberOf = (value: SQLOutputValue | undefined): number => value as number

const nullableText = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' ? value : null

const nullableNumber = (value: SQLOutputValue | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const finiteNumber = (value: SQLOutputValue | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const nonEmptyText = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' && value !== '' ? value : null

/** 状态列由状态机写入；旧库/手改值仍原样保留（只做类型收窄，不做运行时归一）。 */
const statusOf = (value: SQLOutputValue | undefined): TaskStatus => value as TaskStatus

const planStateOf = (value: SQLOutputValue | undefined): PlanState =>
  (typeof value === 'string' && value !== '' ? value : 'none') as PlanState

const worktreeStateOf = (value: SQLOutputValue | undefined): WorktreeState =>
  (typeof value === 'string' && value !== '' ? value : 'none') as WorktreeState

const worktreeSourceOf = (value: SQLOutputValue | undefined): WorktreeSource =>
  (typeof value === 'string' && value !== '' ? value : 'default') as WorktreeSource

// ── JSON 列的形状（zod 真源） ────────────────────────────────────────────────
//
// 台账的 JSON 列是外部输入边界：旧库、手改库、降级写入都可能留下坏 JSON 或形状不符的值。
// 形状不符一律按「没有」回落（[] / null），读取路径绝不抛错——否则面板与 task_status 会一起崩。
// 叶子字段仍由读取方收窄：这里只收口「列是数组/对象、元素是对象」这一层。

/** 普通 JSON 对象（排除 null 与数组）；未知键原样保留。 */
const jsonObjectShape = z.record(z.string(), z.unknown())
/** 交付产物清单：元素必须是对象（`path` 由消费方按需修剪）。 */
const artifactListShape = z.array(jsonObjectShape)
/** 字符串数组：夹带的非字符串/空串逐项过滤（历史口径：保留合法项，不整列丢弃）。 */
const stringListShape = z.array(z.unknown())
  .transform(items => items.filter((item): item is string => typeof item === 'string' && item !== ''))
/** 验收记录：必须带 results 数组。 */
const acceptanceShape = z.object({ results: z.array(z.unknown()) }).loose()
/** 阶段产物收集快照：git 是可选对象或 null。 */
const artifactStageShape = z.object({
  mode: z.unknown().optional(),
  complete: z.unknown().optional(),
  git: z
    .object({ unarchived: z.unknown().optional() })
    .loose()
    .nullable()
    .optional(),
}).loose()

/** JSON.parse 的可读回落：null/undefined/坏 JSON 一律 undefined（调用方再决定 [] 还是 null）。 */
const parsedJson = (value: SQLOutputValue | undefined): unknown => {
  if (value === null || value === undefined) return undefined
  try {
    return JSON.parse(textOf(value))
  } catch {
    return undefined
  }
}

const parseArtifacts = (value: SQLOutputValue | undefined): TaskArtifact[] => {
  const parsed = artifactListShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data as TaskArtifact[] : []
}

const parseStringArray = (value: SQLOutputValue | undefined): string[] => {
  const parsed = stringListShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data : []
}

// goal 只读镜像：坏 JSON 当没有（旧库/手工改库都不该让面板/任务读崩）。
const parseGoalState = (value: SQLOutputValue | undefined): GoalState | null => {
  const parsed = jsonObjectShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data as GoalState : null
}

// 最新返回消息只读镜像（B1）：坏 JSON 当没有，读取方（task_status）降级为「没有返回消息」。
const parseLastMessage = (value: SQLOutputValue | undefined): LastMessage | null => {
  const parsed = jsonObjectShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data as LastMessage : null
}

// 验收记录（P2-1）：坏 JSON 当没有，读取方（面板 / task_status）按「没跑过验收」显示。
const parseAcceptance = (value: SQLOutputValue | undefined): AcceptanceRecord | null => {
  const parsed = acceptanceShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data as AcceptanceRecord : null
}

// 交付待收集记录：形状不符当没有（面板只判真假，不看内部字段）。
const parseDeliveryPending = (value: SQLOutputValue | undefined): JsonObject | null => {
  const parsed = jsonObjectShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data : null
}

// 阶段产物收集快照：形状不符当没有（读取方用 mode / complete / git 三个字段）。
const parseArtifactStage = (value: SQLOutputValue | undefined): ArtifactStage | null => {
  const parsed = artifactStageShape.safeParse(parsedJson(value))
  return parsed.success ? parsed.data as ArtifactStage : null
}

/** 有行就归一；行不存在返回 undefined（读取方按「没这条任务」处理）。 */
const taskOfRow = (row: Record<string, SQLOutputValue>): Task => ({
  id: textOf(row.id),
  title: textOf(row.title),
  goal: textOf(row.goal),
  brief_json: textOf(row.brief_json),
  status: statusOf(row.status),
  session_id: nullableText(row.session_id),
  target: nullableText(row.target),
  target_dir: nullableText(row.target_dir),
  artifacts_json: nullableText(row.artifacts_json),
  coordinator_session: textOf(row.coordinator_session),
  attempts: numberOf(row.attempts),
  created_at: numberOf(row.created_at),
  updated_at: numberOf(row.updated_at),
  last_event_at: numberOf(row.last_event_at),
  error: nullableText(row.error),
  queued_at: nullableNumber(row.queued_at),
  read_only: row.read_only === 1 || (typeof row.read_only === 'boolean' && row.read_only),
  retry_of: nullableText(row.retry_of),
  depends_json: nullableText(row.depends_json),
  group_id: nullableText(row.group_id),
  write_scopes_json: nullableText(row.write_scopes_json),
  priority: finiteNumber(row.priority, 0),
  question: nullableText(row.question),
  question_options_json: nullableText(row.question_options_json),
  progress_count: finiteNumber(row.progress_count, 0),
  stall_notified_at: nullableNumber(row.stall_notified_at),
  report_expected_at: nullableNumber(row.report_expected_at),
  goal_state_json: nullableText(row.goal_state_json),
  last_message_json: nullableText(row.last_message_json),
  keep_alive_rounds: finiteNumber(row.keep_alive_rounds, 0),
  goal_rounds: finiteNumber(row.goal_rounds, 0),
  plan_first: row.plan_first === 1 || (typeof row.plan_first === 'boolean' && row.plan_first),
  plan_state: planStateOf(row.plan_state),
  plan_path: nonEmptyText(row.plan_path),
  access: row.access === 'full' ? 'full' : null,
  artifact_dir: nullableText(row.artifact_dir),
  artifact_store_dir: nullableText(row.artifact_store_dir),
  delivery_pending_json: nullableText(row.delivery_pending_json),
  artifact_stage_json: nullableText(row.artifact_stage_json),
  worktree_path: nullableText(row.worktree_path),
  worktree_branch: nullableText(row.worktree_branch),
  repo_root: nullableText(row.repo_root),
  worktree_base: nullableText(row.worktree_base),
  worktree_mode: nullableText(row.worktree_mode),
  worktree_source: worktreeSourceOf(row.worktree_source),
  worktree_state: worktreeStateOf(row.worktree_state),
  delivered_at: nullableNumber(row.delivered_at),
  close_reason: nonEmptyText(row.close_reason),
  acceptance_json: nullableText(row.acceptance_json),
  accepted_by: nonEmptyText(row.accepted_by),
  accepted_at: nullableNumber(row.accepted_at),
  accepted_kind: row.accepted_kind === 'delivery' || row.accepted_kind === 'plan' ? row.accepted_kind : null,
  resume_count: finiteNumber(row.resume_count, 0),
  last_stop_reason: nonEmptyText(row.last_stop_reason),
  team_task_id: nonEmptyText(row.team_task_id),
  team_task_revision:
    typeof row.team_task_revision === 'number' && Number.isSafeInteger(row.team_task_revision) && row.team_task_revision >= 0
      ? row.team_task_revision
      : null,
  last_failure_json: nullableText(row.last_failure_json),
  planned_at: typeof row.planned_at === 'number' && Number.isFinite(row.planned_at) && row.planned_at > 0 ? row.planned_at : null,
  ref: nonEmptyText(row.ref),
  brief: JSON.parse(textOf(row.brief_json)),
  artifacts: parseArtifacts(row.artifacts_json),
  delivery_pending: parseDeliveryPending(row.delivery_pending_json),
  artifact_stage: parseArtifactStage(row.artifact_stage_json),
  depends_on: parseStringArray(row.depends_json),
  write_scopes: parseStringArray(row.write_scopes_json),
  options: parseStringArray(row.question_options_json),
  goal_state: parseGoalState(row.goal_state_json),
  last_message: parseLastMessage(row.last_message_json),
  acceptance: parseAcceptance(row.acceptance_json),
  last_failure: parseFailureRecord(row.last_failure_json),
})

const taskOf = (row: Record<string, SQLOutputValue> | undefined): Task | undefined =>
  row === undefined ? undefined : taskOfRow(row)

// 读任务行一律带引用：`ref` 是出口层唯一的可读引用，读取方不需要各查一次 task_refs。
const TASK_SELECT = 'SELECT t.*, r.token AS ref FROM tasks t LEFT JOIN task_refs r ON r.task_id = t.id'

/**
 * 读一条任务：行上带 `ref`（tk-xxxxxx）。命中但**没有引用**时懒补（旧库/迁移遗漏/并发创建失败）。
 *
 * 懒补是读路径里唯一的写：`ensureTaskRef` 只在缺行时插入，已有引用零写。
 */
export function getTask(db: DatabaseSync, id: string): Task | undefined {
  const task = taskOf(db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id))
  if (task === undefined || task.ref !== null) return task
  // 懒补失败只降级（返回无 ref 的行）——读路径不该因为「补一个引用」而整条失败，
  // 调用方的标签函数还有 4 位短后缀兜底，下一次读取会再试。
  let ref: string | null = null
  try { ref = ensureTaskRef(db, task.id) } catch { ref = null }
  return ref === null ? task : { ...task, ref }
}

/** 按子会话反查任务（回合结束后的自动产物收集用）；同一会话只可能属于一条任务。 */
export function findTaskBySession(
  db: DatabaseSync,
  sessionId: unknown,
  { status }: { status?: string } = {},
): Task | undefined {
  if (sessionId === null || sessionId === undefined || sessionId === '') return undefined
  const row = status === undefined
    ? db.prepare(`${TASK_SELECT} WHERE t.session_id = ? ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1`).get(String(sessionId))
    : db.prepare(`${TASK_SELECT} WHERE t.session_id = ? AND t.status = ? ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1`).get(String(sessionId), status)
  return taskOf(row)
}

// 活跃状态写进 SQL 时由常量生成，不再手抄字面量（0.19.x 这里有两处硬编码，新增状态必漏）。
// 值是冻结常量（STATUS_CAPS 的 key 派生），不含用户输入，没有注入面。
const ACTIVE_SQL = ACTIVE_STATUSES.map(status => `'${status}'`).join(',')

export function listTasks(db: DatabaseSync, { active = false }: { active?: boolean } = {}): Task[] {
  const sql = active
    ? `${TASK_SELECT} WHERE t.status IN (${ACTIVE_SQL}) ORDER BY t.created_at DESC, t.rowid DESC`
    : `${TASK_SELECT} ORDER BY t.created_at DESC, t.rowid DESC`
  return db.prepare(sql).all().map(taskOfRow)
}

/**
 * 重名判定用的「标题 → 条数」计数：labelFor 每次通知都要用，不能再为它解析全表任务行。
 * 只读 title 列（不 JOIN、不解析 JSON）；空标题不参与判重（trim 口径与 task-label.titleOf 一致）。
 */
export function titleCountsOf(db: DatabaseSync): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of db.prepare('SELECT title FROM tasks').all()) {
    const title = String(row?.title ?? '').trim()
    if (title === '') continue
    counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  return counts
}

/**
 * `retry_of` 链上的全部任务 id（自己 + 祖先 + 子孙）。
 *
 * 重派的「重复活跃」判定要放行**同一条重派链**：`A waiting_user → 重派出 B → B 又失败 → 重派 B`
 * 时 A 仍是活跃态，且 B 的 title/goal 与 A 逐字相同（重派沿用原 brief），不排除链就永远拒。
 * 只沿 `retry_of` 走，不按 `group_id` / `depends_on` 扩散——同组其它任务仍算「另一条任务」。
 */
export function retryChainIds(db: DatabaseSync, id: string): Set<string> {
  const parentOf = new Map<string, string | null>(listTasks(db).map(task => [task.id, task.retry_of ?? null]))
  const ids = new Set<string>([id])
  for (let cursor = parentOf.get(id); cursor !== null && cursor !== undefined && !ids.has(cursor); cursor = parentOf.get(cursor)) {
    ids.add(cursor)
  }
  const childrenOf = new Map<string, string[]>()
  for (const [childId, parentId] of parentOf) {
    if (parentId === null || parentId === undefined) continue
    const children = childrenOf.get(parentId)
    if (children === undefined) childrenOf.set(parentId, [childId])
    else children.push(childId)
  }
  const pending = [...ids]
  while (pending.length > 0) {
    for (const childId of childrenOf.get(pending.pop() ?? '') ?? []) {
      if (ids.has(childId)) continue
      ids.add(childId)
      pending.push(childId)
    }
  }
  return ids
}

/** 终态历史：按创建时间倒序取最多 limit 条（面板快照用，避免把活跃任务挤掉）。 */
export function listHistoryTasks(db: DatabaseSync, limit = 200): Task[] {
  return db.prepare(`${TASK_SELECT}
    WHERE t.status NOT IN (${ACTIVE_SQL})
    ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`)
    .all(Math.max(0, Math.floor(limit))).map(taskOfRow)
}

/** 标记「在排队」：pending + queued_at 非空，与「创建后没派出去」区分。 */
export function markQueued(db: DatabaseSync, id: string, at = Date.now()): Task | undefined {
  db.prepare('UPDATE tasks SET queued_at = ?, updated_at = ? WHERE id = ?').run(at, at, id)
  return getTask(db, id)
}

export function clearQueued(db: DatabaseSync, id: string): Task | undefined {
  db.prepare('UPDATE tasks SET queued_at = NULL, updated_at = ? WHERE id = ?').run(Date.now(), id)
  return getTask(db, id)
}

/** 待派发队列：pending 且还没有子会话，按优先级降序、创建顺序升序。 */
export function listPendingQueue(db: DatabaseSync): Task[] {
  return db.prepare(`${TASK_SELECT}
    WHERE t.status = 'pending' AND t.session_id IS NULL
    ORDER BY t.priority DESC, t.created_at ASC, t.rowid ASC`)
    .all().map(taskOfRow)
}

/** 队列安全阀口径：等待依赖的任务也算占位，避免等待中的图无限膨胀。 */
export function countPending(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM tasks WHERE status IN ('pending','waiting_dep')").get()
  return typeof row?.n === 'number' ? row.n : 0
}

// 计划收口口径来自 status-facts 的 `planSettled` 能力（done/failed/cancelled/orphaned/delivered）。
const TERMINAL_PLAN_STATUSES = new Set(statusesWith('planSettled'))

// 计划四态里「还没批准」的三个值（P0-4：任何未批准态进终态都按 rejected 收口）。
// 用数组而不是 Set：`plan_state` 的取值与任务状态同名（waiting_user），静态断言不允许 src 里再出现
// `new Set([... 'waiting_xxx' ...])` 这类本地「状态集合」——口径仍只有 plan-mode.ts 一份。
const UNAPPROVED_PLAN_STATES: readonly string[] = Object.freeze(['planning', 'waiting_user', 'revising'])

/**
 * 计划任务进终态时收口 `plan_state`：还在「没批准」（planning / waiting_user / revising）就结束的，
 * 按「未批准」记；已 approved 的不改——历史里要看得出「用户批准过，并且执行到终态」。
 * 非终态迁移（如 waiting_user → running 之外的路径）不动 plan_state。
 * delivered（已交付待确认）也在这里收口：计划阶段已经结束，追问时不该再走一次「批准」。
 */
const nextPlanStateOnTransition = (task: Task, to: TaskStatus): 'rejected' | undefined => {
  if (task.plan_first !== true) return undefined
  if (!TERMINAL_PLAN_STATUSES.has(to)) return undefined
  if (!UNAPPROVED_PLAN_STATES.includes(task.plan_state)) return undefined
  return 'rejected'
}

/** 状态迁移的观察者事件。 */
export interface TransitionEvent {
  taskId: string
  from: TaskStatus
  to: TaskStatus
  sessionId: string | null
  reason: string | null
  closeReason: string | null
}

export type TransitionObserver = (event: TransitionEvent) => void

/** `transition` 的可选补写列（只写给了的键，没给的列不动）。 */
export interface TransitionPatch {
  sessionId?: string | null
  target?: string | null
  error?: string | null
  closeReason?: string | null
  lastStopReason?: string | null
}

// 状态迁移的审计观察者：`transition` 是**全部**状态变化的唯一入口（19 个调用点），
// 在这里挂一次观察者就能覆盖全部迁移，不必让每个调用方自己记得写日志
// （0.19.x 的 19 个调用点里只有 6 个有对应日志，审计 §4.5 把「状态为什么变」列为最大可观测性缺口）。
// 观察者状态挂在 WeakMap（key = 台账 db）而不是模块级变量：两个台账实例互不可见，
// db 被回收时观察者一并释放（与 ledger/db.ts 的 artifactStoreRoots 同一套做法）。
// P2-3 起观察者在 **UPDATE 落库之后** 触发：订阅方（交接事件）要能读到迁移后的任务行
// （`delivered_at` 就是这次 UPDATE 写的），否则会拿到迁移前的快照。
const transitionObservers = new WeakMap<DatabaseSync, TransitionObserver | null>()
// 兼容旧调用：未绑定台账的默认观察者（生产装配用 `{ db }` 绑定到具体台账）。
let defaultTransitionObserver: TransitionObserver | null = null

/**
 * 注册迁移观察者（index.js 启动时接 logger；测试不注册即静默）。返回解绑函数。
 * 传 `{ db }` 注册到该台账实例（两个台账互不可见）；省略则注册默认观察者（兼容旧调用）。
 */
export function setTransitionObserver(
  observer: TransitionObserver | null | undefined,
  { db }: { db?: DatabaseSync | null } = {},
): () => void {
  const normalized = typeof observer === 'function' ? observer : null
  if (db === null || db === undefined) {
    const previous = defaultTransitionObserver
    defaultTransitionObserver = normalized
    return () => { if (defaultTransitionObserver === normalized) defaultTransitionObserver = previous }
  }
  const had = transitionObservers.has(db)
  const previous = had ? transitionObservers.get(db) : undefined
  transitionObservers.set(db, normalized)
  return () => {
    if (transitionObservers.get(db) !== normalized) return
    if (had) transitionObservers.set(db, previous ?? null)
    else transitionObservers.delete(db)
  }
}

/** 状态无关的通用补写列（所有目标状态都可写）。 */
export type GenericPatch = {
  sessionId?: string | null
  target?: string | null
  /** 状态无关审计列：done/failed/running/orphaned 的真实站点都会写它（按 hasOwn 落库）。 */
  lastStopReason?: string | null
}

/**
 * 按目标状态的补写列白名单（U15）：每个状态只允许它真实会用到的列。
 * `running` 只允许清空 error/closeReason（`null`），`done` 只允许 closeReason，
 * 其余错误态只允许 error；`pending`/`delivered`/`waiting_dep`/`cancelled`/`waiting_auth` 仅通用列。
 */
export type PatchFor<S extends TaskStatus> =
  S extends 'running'
    ? GenericPatch & { error?: null; closeReason?: null }
    : S extends 'done'
      ? GenericPatch & { closeReason?: string | null }
      : S extends 'orphaned'
        ? GenericPatch & { error?: string | null }
        : S extends 'failed' | 'waiting_user'
          ? GenericPatch & { error?: string | null }
          : GenericPatch

function transitionImpl(db: DatabaseSync, id: string, to: TaskStatus, patch: TransitionPatch): Task | undefined {
  const task = getTask(db, id)
  if (task === undefined) throw new Error(`任务不存在：${id}`)
  nextStatus(task.status, to)
  const now = Date.now()
  const sets = ['status = ?', 'updated_at = ?', 'last_event_at = ?', 'progress_count = 0', 'stall_notified_at = NULL']
  const values: SQLInputValue[] = [to, now, now]
  // delivered 超时计时从「本次交付」起算：追问后再交付会重写时间，不会被旧交付时间提前收掉。
  if (to === 'delivered') { sets.push('delivered_at = ?'); values.push(now) }
  const planNext = nextPlanStateOnTransition(task, to)
  if (planNext !== undefined) { sets.push('plan_state = ?'); values.push(planNext) }
  if (Object.hasOwn(patch, 'sessionId')) { sets.push('session_id = ?'); values.push(patch.sessionId ?? null) }
  if (Object.hasOwn(patch, 'target')) { sets.push('target = ?'); values.push(patch.target ?? null) }
  if (Object.hasOwn(patch, 'error')) { sets.push('error = ?'); values.push(patch.error ?? null) }
  if (Object.hasOwn(patch, 'closeReason')) { sets.push('close_reason = ?'); values.push(patch.closeReason ?? null) }
  // v0.24：结算落最近一次 stopReason（resume 判定与面板文案要用）；不传则不动这一列。
  if (Object.hasOwn(patch, 'lastStopReason')) { sets.push('last_stop_reason = ?'); values.push(patch.lastStopReason ?? null) }
  values.push(id)
  db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values)
  // 观察者失败绝不能影响迁移本身（日志/事件是旁路）；放在落库之后，订阅方能读到新行。
  // 重读一次拿到迁移后的行（payload 里的 sessionId 可能就在这次 patch 里写入）——返回值也复用它。
  const updated = getTask(db, id)
  // 按台账实例取：该 db 上显式注册的观察者优先，否则用兼容的默认观察者。
  const observer = transitionObservers.has(db) ? transitionObservers.get(db) : defaultTransitionObserver
  if (observer !== null && observer !== undefined) {
    try {
      observer({
        taskId: id,
        from: task.status,
        to,
        sessionId: updated?.session_id ?? null,
        reason: typeof patch.error === 'string' ? patch.error : null,
        closeReason: patch.closeReason ?? null,
      })
    } catch { /* 日志旁路 */ }
  }
  return updated
}

/**
 * 状态迁移的唯一入口：目标状态是字面量时必须走这里，补写列按 `PatchFor<S>` 白名单收窄。
 * 实现体保留宽参数（`TransitionPatch`），实现签名对调用方不可见，因此不会吞掉白名单检查。
 */
export function transition<S extends TaskStatus>(db: DatabaseSync, id: string, to: S, patch?: PatchFor<S>): Task | undefined
export function transition(db: DatabaseSync, id: string, to: TaskStatus, patch: TransitionPatch = {}): Task | undefined {
  return transitionImpl(db, id, to, patch)
}

/**
 * 动态目标状态的迁移入口（目标不是字面量时使用）：有意绕过 `PatchFor<S>` 的白名单，
 * 仍走同一实现。源码唯一站点是 `src/settlement.ts` 的结算路径。
 */
export function transitionDynamic(db: DatabaseSync, id: string, to: TaskStatus, patch: TransitionPatch = {}): Task | undefined {
  return transitionImpl(db, id, to, patch)
}

/** 记录子会话显式上报的交付产物（数组，元素 {path,label,exists}）；不改任务状态。
 *  同一任务多次回报按 path 合并：不同路径保留，同路径后报覆盖；总数上限 50，避免无限增长。 */
export const MAX_TASK_ARTIFACTS = 50

const artifactPathOf = (item: unknown): string | null => {
  if (item === null || typeof item !== 'object') return null
  const path = (item as { path?: unknown }).path
  return typeof path === 'string' && path !== '' ? path : null
}

/**
 * 按 path 合并 + 截断。`position:'back'`（默认）= 首次出现位置优先、同路径新值覆盖（显式回报）；
 * `position:'front'` = 新条目排前（阶段快照），同路径仍取 current 的值——两者都必须逐字保持。
 */
function mergeArtifacts(
  current: readonly TaskArtifact[],
  incoming: readonly TaskArtifact[] | null | undefined,
  { max = MAX_TASK_ARTIFACTS, position = 'back' }: { max?: number; position?: 'back' | 'front' } = {},
): TaskArtifact[] {
  const order: string[] = []
  const byPath = new Map<string, TaskArtifact>()
  const feed = (items: unknown): void => {
    for (const item of Array.isArray(items) ? items : []) {
      const path = artifactPathOf(item)
      if (path === null) continue
      if (!byPath.has(path)) order.push(path)
      byPath.set(path, item as TaskArtifact)
    }
  }
  if (position === 'front') { feed(incoming); feed(current) } else { feed(current); feed(incoming) }
  return order.slice(0, Math.max(0, Math.floor(max))).flatMap(path => {
    const item = byPath.get(path)
    return item === undefined ? [] : [item]
  })
}

export function setTaskArtifacts(
  db: DatabaseSync,
  id: string,
  artifacts: readonly TaskArtifact[] | null | undefined,
  { position = 'back', touch = true, reread = true }: { position?: 'back' | 'front'; touch?: boolean; reread?: boolean } = {},
): Task | undefined {
  const now = Date.now()
  const current = getTask(db, id)?.artifacts ?? []
  const merged = mergeArtifacts(current, artifacts, { position })
  if (touch) {
    db.prepare('UPDATE tasks SET artifacts_json = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
      .run(JSON.stringify(merged), now, now, id)
  } else {
    // 阶段快照沿用原语义：只改清单，不动 updated_at/last_event_at（队列/看门狗不被收集动作扰动）。
    db.prepare('UPDATE tasks SET artifacts_json = ? WHERE id = ?').run(JSON.stringify(merged), id)
  }
  return reread ? getTask(db, id) : undefined
}

export function setTaskDeliveryPending(
  db: DatabaseSync,
  id: string,
  record: unknown,
  { reread = true }: { reread?: boolean } = {},
): Task | undefined {
  db.prepare('UPDATE tasks SET delivery_pending_json = ? WHERE id = ?').run(record ? JSON.stringify(record) : null, id)
  return reread ? getTask(db, id) : undefined
}

export function setTaskArtifactStage(db: DatabaseSync, id: string, record: ArtifactStageWrite): Task | undefined {
  db.prepare('UPDATE tasks SET artifact_stage_json = ? WHERE id = ?').run(JSON.stringify(record), id)
  return getTask(db, id)
}

/** 记录平台 goal 的只读镜像（G1）：不参与状态机，不改任务状态；null 表示清掉镜像。 */
export function setTaskGoalState(db: DatabaseSync, id: string, state: unknown): Task | undefined {
  const now = Date.now()
  db.prepare('UPDATE tasks SET goal_state_json = ?, updated_at = ? WHERE id = ?')
    .run(state === null || state === undefined ? null : JSON.stringify(state), now, id)
  return getTask(db, id)
}

/**
 * 记录交付前验收结果（P2-1 A1）：只写镜像列，不改状态机。
 * 失败时状态必须保持 running（由调用方保证），这里只负责把 spec + 每条 check 的证据落库。
 */
export function setTaskAcceptance(db: DatabaseSync, id: string, record: unknown): Task | undefined {
  const now = Date.now()
  db.prepare('UPDATE tasks SET acceptance_json = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(record === null || record === undefined ? null : JSON.stringify(record), now, now, id)
  return getTask(db, id)
}

/**
 * 记录交接确认（P2-3 交接契约 v1）：谁确认的（coordinator / panel / timeout / chain）与确认时间。
 * 只写列 + 时间戳，不改状态机——状态迁移由 `closeDelivered` 调 `transition` 完成。
 * 幂等由调用方保证（`closeDelivered` 的 `already` 分支直接返回，不重复写）。
 */
export function setTaskAccepted(
  db: DatabaseSync,
  id: string,
  { acceptedBy = null, acceptedAt = Date.now(), kind = null }: {
    acceptedBy?: string | null
    acceptedAt?: number
    kind?: 'delivery' | 'plan' | null
  } = {},
): Task | undefined {
  const at = Number.isFinite(acceptedAt) ? acceptedAt : Date.now()
  // P0-4：`accepted_kind` 区分「交付确认（delivery）」与「计划批准（plan）」；其它值一律写 null。
  const kindValue = kind === 'delivery' || kind === 'plan' ? kind : null
  db.prepare('UPDATE tasks SET accepted_by = ?, accepted_at = ?, accepted_kind = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(typeof acceptedBy === 'string' && acceptedBy !== '' ? acceptedBy : null, at, kindValue, at, at, id)
  return getTask(db, id)
}

/** 记录子会话最后一次返回消息（B1）：只写镜像，不改状态。
 *  同一段正文（digest 相同）重复落库是幂等的：不重写行、不动 updated_at，
 *  所以派发侧与生命周期事件重复送达、或手动重试，都不会把内容写两遍。 */
export function setTaskLastMessage(
  db: DatabaseSync,
  id: string,
  record: LastMessage | null | undefined,
): Task | undefined {
  if (record === null || record === undefined) return getTask(db, id)
  const task = getTask(db, id)
  if (task === undefined) return undefined
  const current = task.last_message
  if (current !== null && typeof current?.digest === 'string' && current.digest === record.digest) return task
  const now = Date.now()
  db.prepare('UPDATE tasks SET last_message_json = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(JSON.stringify(record), now, now, id)
  return getTask(db, id)
}

/**
 * 记录最近一次子会话工具失败（结构化快照）。
 *
 * 只写 `last_failure_json`，**不动** `status` / `updated_at` / `last_event_at`：
 * 这是观测字段，不能让一次工具失败伪造出「任务刚有进展」。不可用结构直接忽略。
 */
export function setTaskLastFailure(db: DatabaseSync, id: string, failure: unknown): Task | undefined {
  const record = normalizeFailureRecord(typeof failure === 'object' ? failure : null)
  if (record === null) return getTask(db, id)
  db.prepare('UPDATE tasks SET last_failure_json = ? WHERE id = ?').run(JSON.stringify(record), id)
  return getTask(db, id)
}

/** 只更新时间戳，不改状态（progress 回报用）。 */
export function touchTask(db: DatabaseSync, id: string): Task | undefined {
  const now = Date.now()
  db.prepare('UPDATE tasks SET updated_at = ?, last_event_at = ? WHERE id = ?').run(now, now, id)
  return getTask(db, id)
}

/** P8：计划阶段的编排视图（none/planning/approved/rejected）；运行期真相在平台会话日志。 */
export function setPlanState(db: DatabaseSync, id: string, planState: string): Task | undefined {
  const now = Date.now()
  db.prepare('UPDATE tasks SET plan_state = ?, updated_at = ? WHERE id = ?')
    .run(String(planState), now, id)
  return getTask(db, id)
}

/**
 * 版本 B：记下计划文档的落盘路径（文件名=任务名，见 src/plan-doc.ts）。
 *
 * 这是「同一任务二次 plan_save 覆写原文件、不生成 -2」的幂等依据；改名不迁移（旧文件保留）。
 */
export function setTaskPlanPath(db: DatabaseSync, id: string, planPath: string): Task | undefined {
  db.prepare('UPDATE tasks SET plan_path = ?, updated_at = ? WHERE id = ?')
    .run(String(planPath), Date.now(), id)
  return getTask(db, id)
}

/** `setTaskWorktree` 可写的隔离快照字段（只允许这几个键，避免调用方拼错列名）。 */
export interface TaskWorktreePatch {
  path?: string | null
  branch?: string | null
  repoRoot?: string | null
  base?: string | null
  mode?: string | null
  source?: string | null
  state?: WorktreeState | null
  targetDir?: string | null
}

// P9：worktree 列 → 入参字段名（只允许这几个键，避免调用方拼错列名）。
const WORKTREE_FIELDS = {
  path: 'worktree_path',
  branch: 'worktree_branch',
  repoRoot: 'repo_root',
  base: 'worktree_base',
  mode: 'worktree_mode',
  source: 'worktree_source',
  state: 'worktree_state',
} as const

/**
 * P9：更新隔离快照（创建期写请求、派发期写检出、终态写清理）。
 * `targetDir` 一并可写：派发时 target_dir 换成「检出目录 + 原 target 偏移」。
 */
export function setTaskWorktree(db: DatabaseSync, id: string, patch: TaskWorktreePatch = {}): Task | undefined {
  // 转移合法性校验（审计 §2.4）：0.19.x 这里可以写任意值，8 个状态没有任何守卫。
  // 与 `tasks.status` 的 `transition` 同一种做法：非法转移抛错，而不是静默写进去。
  // 只校验「状态」这一项；路径/分支/基线是快照字段，任何时候都可以补写。
  if (Object.hasOwn(patch, 'state') && patch.state !== null && patch.state !== undefined) {
    const current = getTask(db, id)
    if (current !== undefined) nextWorktreeState(current.worktree_state ?? 'none', patch.state)
  }
  const sets: string[] = []
  const values: SQLInputValue[] = []
  for (const key of Object.keys(WORKTREE_FIELDS) as Array<keyof typeof WORKTREE_FIELDS>) {
    if (!Object.hasOwn(patch, key)) continue
    sets.push(`${WORKTREE_FIELDS[key]} = ?`)
    values.push(patch[key] ?? null)
  }
  if (Object.hasOwn(patch, 'targetDir')) {
    sets.push('target_dir = ?')
    values.push(patch.targetDir ?? null)
  }
  if (sets.length === 0) return getTask(db, id)
  const now = Date.now()
  sets.push('updated_at = ?')
  values.push(now)
  values.push(id)
  db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values)
  return getTask(db, id)
}

export function setTaskError(db: DatabaseSync, id: string, error: string | null): Task | undefined {
  const now = Date.now()
  db.prepare('UPDATE tasks SET error = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(error, now, now, id)
  return getTask(db, id)
}

/** 子任务 blocked/needs_auth 时记录问题与选项；完成/继续后清空。 */
export function setTaskQuestion(
  db: DatabaseSync,
  id: string,
  { question = null, options = [] }: { question?: string | null; options?: readonly unknown[] } = {},
): Task | undefined {
  const now = Date.now()
  const text = typeof question === 'string' && question.trim() !== '' ? question.trim().slice(0, 500) : null
  const list = Array.isArray(options)
    ? options
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map(item => item.trim().slice(0, 120)).slice(0, 10)
    : []
  db.prepare('UPDATE tasks SET question = ?, question_options_json = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(text, JSON.stringify(list), now, now, id)
  return getTask(db, id)
}

export function clearTaskQuestion(db: DatabaseSync, id: string, { reread = true }: { reread?: boolean } = {}): Task | undefined {
  const now = Date.now()
  db.prepare('UPDATE tasks SET question = NULL, question_options_json = NULL, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(now, now, id)
  return reread ? getTask(db, id) : undefined
}

/** progress 回报计数；达到阈值且距上次提醒超过 staleMinutes 才返回 shouldNotify。 */
export function recordProgress(
  db: DatabaseSync,
  id: string,
  { stallRounds = 3, staleMinutes = 30, now = Date.now() }: { stallRounds?: number; staleMinutes?: number; now?: number } = {},
): { task: Task | undefined; count: number; shouldNotify: boolean } | undefined {
  const task = getTask(db, id)
  if (task === undefined) return undefined
  const count = (task.progress_count ?? 0) + 1
  const threshold = Number.isFinite(stallRounds) && stallRounds > 0 ? Math.floor(stallRounds) : 3
  const gap = (Number.isFinite(staleMinutes) ? staleMinutes : 30) * 60_000
  const shouldNotify = count >= threshold
    && (task.stall_notified_at === null || task.stall_notified_at === undefined || now - task.stall_notified_at >= gap)
  db.prepare(`UPDATE tasks SET progress_count = ?, stall_notified_at = ?, updated_at = ?, last_event_at = ? WHERE id = ?`)
    .run(count, shouldNotify ? now : (task.stall_notified_at ?? null), now, now, id)
  return { task: getTask(db, id), count, shouldNotify }
}

/**
 * 追问/续跑投递成功：标记「这条任务的下一条回报必达」（notify 的追问必达判据）。
 *
 * 为什么落台账、而不是在 notify 里靠「最近一条 followup」猜：追问可能发生在很久以前，中间还夹着
 * 结算、状态迁移、插件重启；台账一行是唯一能跨回合活下来的事实，也让「谁在等回报」可审计。
 */
export function markReportExpected(db: DatabaseSync, id: string, now = Date.now()): Task | undefined {
  db.prepare('UPDATE tasks SET report_expected_at = ? WHERE id = ?').run(now, id)
  return getTask(db, id)
}

/** 回报到达（progress / done / blocked / needs_auth）：清标记——追问已得到回答，下一条回归正常节奏。 */
export function clearReportExpected(db: DatabaseSync, id: string, { reread = true }: { reread?: boolean } = {}): Task | undefined {
  db.prepare('UPDATE tasks SET report_expected_at = NULL WHERE id = ?').run(id)
  return reread ? getTask(db, id) : undefined
}

/** 启动清理：把超时仍未派发出子会话的 pending 标成 failed；排队中的（queued_at 非空）和 running 不动。 */
export function failStalePending(
  db: DatabaseSync,
  { staleMinutes = 30, now = Date.now() }: { staleMinutes?: number; now?: number } = {},
): { count: number; ids: string[] } {
  const cutoff = now - staleMinutes * 60_000
  const rows = db.prepare("SELECT id FROM tasks WHERE status = 'pending' AND session_id IS NULL AND queued_at IS NULL AND created_at < ?").all(cutoff)
  if (rows.length === 0) return { count: 0, ids: [] }
  const at = Date.now()
  const update = db.prepare("UPDATE tasks SET status = 'failed', error = ?, updated_at = ?, last_event_at = ? WHERE id = ? AND status = 'pending'")
  // id 列是 TEXT：SQLOutputValue（可能含二进制）收窄成字符串再绑定，运行时值不变。
  for (const row of rows) update.run('派发中断：创建后没有派发出子会话', at, at, String(row.id))
  return { count: rows.length, ids: rows.map(row => String(row.id)) }
}

export function incrementAttempts(db: DatabaseSync, id: string): Task | undefined {
  db.prepare('UPDATE tasks SET attempts = attempts + 1 WHERE id = ?').run(id)
  return getTask(db, id)
}

/**
 * v0.24：自动续跑次数（收尾后冷恢复原会话）。只有 `src/auto-resume.js` 调它，且在**发起续跑**时即 +1；
 * 协调者手动 resume 不写这一列（不占自动预算）。与 attempts 分工：自动续跑成功时两者都 +1，追问只 +1 attempts。
 */
export function incrementResumeCount(db: DatabaseSync, id: string): Task | undefined {
  db.prepare('UPDATE tasks SET resume_count = resume_count + 1 WHERE id = ?').run(id)
  return getTask(db, id)
}

/** 自动续跑预算回退：发起时记的那一次在「注定送不出去」时还回去（只 `src/auto-resume.js` 调）。 */
export function decrementResumeCount(db: DatabaseSync, id: string): Task | undefined {
  db.prepare('UPDATE tasks SET resume_count = MAX(resume_count - 1, 0) WHERE id = ?').run(id)
  return getTask(db, id)
}

/**
 * 删除一条任务（面板「删除」/终态收尾）：任务行 + 它的 messages / notifications 一起清掉。
 * 只做台账级联：产物文件、reports 正文文件、记忆（memories）不动——把它们当用户数据/知识，
 * 删台账不该顺手删盘；平台侧的子会话历史也没有删除 API（见 docs/LIMITATIONS.md）。
 * 调用方（panel-actions）负责门控：只允许终态、且不能有活跃下游依赖。
 */
export function deleteTask(
  db: DatabaseSync,
  id: string,
): { task: Task; deleted: { messages: number; notifications: number } } | undefined {
  const task = getTask(db, id)
  if (task === undefined) return undefined
  const messages = Number(db.prepare('DELETE FROM messages WHERE task_id = ?').run(id).changes)
  const notifications = Number(db.prepare('DELETE FROM notifications WHERE task_id = ?').run(id).changes)
  // 版本 B：引用置墓碑（retired_at）——**行保留**，token 永不复用，旧引用解析报「引用已失效」。
  // 计划文档文件同样不删（用户可能还要看），只是 `plan_path` 随行删除。
  retireTaskRef(db, id)
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  return { task, deleted: { messages, notifications } }
}

/** L1 计划日。不动状态机、不唤醒队列：排期是「人看的计划」，不是派发信号。 */
export function setTaskPlannedAt(db: DatabaseSync, id: string, plannedAt: number, now = Date.now()): Task | undefined {
  const value = Number.isFinite(plannedAt) && plannedAt > 0 ? Math.trunc(plannedAt) : null
  const result = db.prepare('UPDATE tasks SET planned_at = ?, updated_at = ? WHERE id = ?').run(value, now, String(id))
  return Number(result.changes) > 0 ? getTask(db, id) : undefined
}

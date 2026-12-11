// 任务台账的任务域：行解析、读取、队列、状态迁移与各列更新。
// 形状只有一份 zod schema（tasks 行 / 对外任务 / 各入口入参）：TS 类型、JSON 列解码、缺省与归一都由它派生。
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { ACTIVE_STATUSES, nextStatus } from '../../../kernel/src/state.ts'
import { STATUSES, statusesWith, type TaskStatus } from '../../../kernel/src/status-facts.ts'
// 从叶子模块取（worktree/facts 不 import 任何东西）：避免 ledger → worktree/request → worktree/service → ledger 的环。
import { WORKTREE_STATES, nextWorktreeState } from '../../../kernel/src/worktree/facts.ts'
import { normalizeFailureRecord, parseFailureRecord } from '../failure-record.ts'
// 版本 B《ID 出口网关》：引用 token 的生成/回填/墓碑（本模块只单向依赖它，它不 import 本模块）。
import { ensureTaskRef, retireTaskRef } from '../../../kernel/src/task/ref.ts'
import { pathOf } from '../../../kernel/src/util.ts'
import {
  column, counter, flag, nonEmptyText, nullableNumber, nullableText, number, optionNumber, optionStamp, orNull,
  parseColumn, patchColumns, text, updateRow,
} from './sql.ts'

// ── 对外形状（zod 真源；类型一律 z.infer） ────────────────────────────────────

/** 隔离状态（与 worktree/facts.ts 的 WORKTREE_STATES 同集合）。 */
const WorktreeStateSchema = z.enum(WORKTREE_STATES)
export type WorktreeState = z.infer<typeof WorktreeStateSchema>
/** 隔离来源：任务自己决定 / 配置兜底 / 默认。 */
const WorktreeSourceSchema = z.enum(['default', 'task', 'config'])
export type WorktreeSource = z.infer<typeof WorktreeSourceSchema>
/** 计划状态六值（四态 + none/rejected，与 plan-mode.ts 的 PLAN_STATES 同集合）。 */
const PlanStateSchema = z.enum(['none', 'planning', 'waiting_user', 'revising', 'approved', 'rejected'])
export type PlanState = z.infer<typeof PlanStateSchema>
/** 外部 JSON 对象（brief / goal 镜像 / 消息镜像等）：只保证是普通对象，字段按读取方收窄。 */
const jsonObject = z.record(z.string(), z.unknown())
export type JsonObject = z.infer<typeof jsonObject>

// 可选 JSON 叶子：类型不符按「没有」处理（只丢这个键，不整列丢弃、不抛错）。
const optText = z.unknown().transform(value => typeof value === 'string' ? value : undefined).optional()
const optFlag = z.unknown().transform(value => typeof value === 'boolean' ? value : undefined).optional()
const anyValue = z.unknown().optional()
/** 一条交付产物（数组元素；没跑过/坏 JSON 时是空数组）；`path` 缺失按空串，消费方按 pathOf 修剪。 */
const artifactShape = z.object({ path: z.string().catch(''), label: optText, exists: optFlag }).catchall(z.unknown())
export type TaskArtifact = z.infer<typeof artifactShape>
/** brief 快照（台账 `brief_json` 的解析结果；创建时写入，子会话只读）。 */
const briefShape = z.object({
  title: optText, goal: optText, target: optText, inheritedTarget: optText, readOnly: optFlag, access: optText,
  sandbox: optText, gate: optText, modeSource: optText, acceptance: anyValue, constraints: anyValue, refs: anyValue,
  user_verbatim: optText, workspaceIndexEntries: anyValue, workspaceIndexScript: optText, experience: anyValue,
  checks: anyValue, dependsOn: anyValue, role: anyValue,
}).catchall(z.unknown())
export type BriefSnapshot = z.infer<typeof briefShape>
/** 平台 goal 的只读镜像（`goal_state_json`）。 */
const goalStateShape = z.object({ phase: optText }).catchall(z.unknown())
export type GoalState = z.infer<typeof goalStateShape>
/** 最新返回消息的只读镜像（`last_message_json`）。 */
const lastMessageShape = z.object({ digest: optText }).catchall(z.unknown())
export type LastMessage = z.infer<typeof lastMessageShape>
/** 交付前验收记录（`acceptance_json`）：带 results 数组才认。 */
const acceptanceShape = z.object({ results: z.array(z.unknown()) }).catchall(z.unknown())
export type AcceptanceRecord = z.infer<typeof acceptanceShape>
/** 阶段产物收集快照（`artifact_stage_json`）。 */
const artifactStageShape = z.object({
  mode: anyValue, complete: anyValue, git: z.object({ unarchived: anyValue }).catchall(z.unknown()).nullable().optional(),
}).catchall(z.unknown())
export type ArtifactStage = z.infer<typeof artifactStageShape>
/**
 * 阶段快照的写入形状（落盘列 `ArtifactStage` 不动）：
 * - 完整快照：`artifact/stage.ts` 的 `StageSnapshot`（带 `mode`/`complete`，不写 `reason`）；
 * - 收集失败占位：`artifact/delivery.ts` 的 `{ mode:'unknown', complete:false, reason }`。
 * schema 只承载类型（写入侧的组合在编译期被挡住），不参与运行时归一。
 */
const artifactStageWriteShape = z.custom<
  | { mode: unknown; complete: unknown; reason?: undefined }
  | { mode: 'unknown'; complete: false; reason: string }
>()
export type ArtifactStageWrite = z.infer<typeof artifactStageWriteShape>
/** 隔离请求/结果快照（path/branch/repoRoot/base/mode/source/state）；创建入参与派发补写共用同一字段表。 */
const worktreeSnapshotShape = z.object({
  path: z.string().nullable().optional(), branch: z.string().nullable().optional(), repoRoot: z.string().nullable().optional(),
  base: z.string().nullable().optional(), mode: z.string().nullable().optional(), source: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
})
export type WorktreeSnapshot = z.infer<typeof worktreeSnapshotShape>
/** `setTaskWorktree` 可写的隔离快照字段（只允许这几个键，避免调用方拼错列名）。 */
const worktreePatchShape = worktreeSnapshotShape.extend({ state: WorktreeStateSchema.nullable().optional(), targetDir: z.string().nullable().optional() })
export type TaskWorktreePatch = z.infer<typeof worktreePatchShape>

// ── JSON 列的形状 ────────────────────────────────────────────────────────────
//
// 台账的 JSON 列是外部输入边界：旧库、手改库、降级写入都可能留下坏 JSON 或形状不符的值。
// 形状不符一律按「没有」回落（[] / null），读取路径绝不抛错——否则面板与 task_status 会一起崩。
// 叶子字段仍由读取方收窄：这里只收口「列是数组/对象、元素是对象」这一层。

/** 字符串数组：夹带的非字符串/空串逐项过滤（历史口径：保留合法项，不整列丢弃）。 */
const stringList = z.array(z.unknown()).transform(items => items.filter((item): item is string => typeof item === 'string' && item !== ''))

// ── tasks 行与对外任务对象 ───────────────────────────────────────────────────

/** 有限取值列的回落：旧库/手改值原样保留（只做类型收窄），空值回落默认。 */
const defaulted = <T extends string>(fallback: T) => z.custom<T>(value => typeof value === 'string' && value !== '').catch(fallback)

/** tasks 表的一行：键即列名；`ref` 来自读取 SQL 的 LEFT JOIN task_refs（旧库/未回填时是 null）。 */
const TaskRowSchema = z.object({
  id: text, title: text, goal: text, brief_json: text, status: z.custom<TaskStatus>(), session_id: nullableText,
  target: nullableText, target_dir: nullableText, artifacts_json: nullableText, coordinator_session: text,
  attempts: number, created_at: number, updated_at: number, last_event_at: number, error: nullableText,
  queued_at: nullableNumber, read_only: flag, retry_of: nullableText, depends_json: nullableText,
  group_id: nullableText, write_scopes_json: nullableText, priority: counter, question: nullableText,
  question_options_json: nullableText, progress_count: counter, stall_notified_at: nullableNumber,
  report_expected_at: nullableNumber, goal_state_json: nullableText, last_message_json: nullableText,
  keep_alive_rounds: counter, goal_rounds: counter, plan_first: flag, plan_state: defaulted<PlanState>('none'),
  plan_path: nonEmptyText, access: column(value => value === 'full' ? 'full' : null), artifact_dir: nullableText,
  artifact_store_dir: nullableText, delivery_pending_json: nullableText, artifact_stage_json: nullableText,
  worktree_path: nullableText, worktree_branch: nullableText, repo_root: nullableText, worktree_base: nullableText,
  worktree_mode: nullableText, worktree_source: defaulted<WorktreeSource>('default'),
  worktree_state: defaulted<WorktreeState>('none'), delivered_at: nullableNumber, close_reason: nonEmptyText,
  acceptance_json: nullableText, accepted_by: nonEmptyText, accepted_at: nullableNumber,
  accepted_kind: column(value => value === 'delivery' || value === 'plan' ? value : null),
  resume_count: counter, last_stop_reason: nonEmptyText, team_task_id: nonEmptyText,
  team_task_revision: orNull(z.number().int().nonnegative()), last_failure_json: nullableText,
  planned_at: orNull(z.number().positive()), ref: nonEmptyText,
})
export type TaskRow = z.infer<typeof TaskRowSchema>

/**
 * 对外任务对象：台账行 + 归一（布尔/JSON/有限取值/默认值）+ 派生的便利字段。
 * 运行时字段名保持 snake_case（面板/工具/测试都按它取），这里只把取值收窄成真实形状。
 */
const TaskSchema = TaskRowSchema.transform(row => ({
  ...row,
  brief: parseColumn<BriefSnapshot>(briefShape, {}, row.brief_json),
  artifacts: parseColumn<TaskArtifact[]>(z.array(artifactShape), [], row.artifacts_json),
  delivery_pending: parseColumn<JsonObject | null>(jsonObject.nullable(), null, row.delivery_pending_json),
  artifact_stage: parseColumn<ArtifactStage | null>(artifactStageShape.nullable(), null, row.artifact_stage_json),
  depends_on: parseColumn<string[]>(stringList, [], row.depends_json),
  write_scopes: parseColumn<string[]>(stringList, [], row.write_scopes_json),
  options: parseColumn<string[]>(stringList, [], row.question_options_json),
  goal_state: parseColumn<GoalState | null>(goalStateShape.nullable(), null, row.goal_state_json),
  last_message: parseColumn<LastMessage | null>(lastMessageShape.nullable(), null, row.last_message_json),
  acceptance: parseColumn<AcceptanceRecord | null>(acceptanceShape.nullable(), null, row.acceptance_json),
  last_failure: parseFailureRecord(row.last_failure_json),
}))
export type Task = z.infer<typeof TaskSchema>

const taskOf = (row: Record<string, SQLOutputValue> | undefined): Task | undefined =>
  row === undefined ? undefined : TaskSchema.parse(row)

// 读任务行一律带引用：`ref` 是出口层唯一的可读引用，读取方不需要各查一次 task_refs。
const TASK_SELECT = 'SELECT t.*, r.token AS ref FROM tasks t LEFT JOIN task_refs r ON r.task_id = t.id'

/**
 * 读一条任务：行上带 `ref`（tk-xxxxxx）。命中但**没有引用**时懒补（旧库/迁移遗漏/并发创建失败）：
 * 懒补是读路径里唯一的写，失败只降级（返回无 ref 的行）——下一次读取会再试。
 */
export function getTask(db: DatabaseSync, id: string): Task | undefined {
  const task = taskOf(db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id))
  if (task === undefined || task.ref !== null) return task
  try {
    const ref: string | null = ensureTaskRef(db, task.id)
    return ref === null ? task : { ...task, ref }
  } catch { return task }
}

/** 按子会话反查任务（回合结束后的自动产物收集用）；同一会话只可能属于一条任务。 */
export function findTaskBySession(db: DatabaseSync, sessionId: unknown, options: { status?: string } = {}): Task | undefined {
  const id = z.string().min(1).catch('').parse(sessionId)
  if (id === '') return undefined
  const { status } = z.object({ status: z.string().optional() }).parse(options)
  const where = status === undefined ? '' : ' AND t.status = ?'
  const args = status === undefined ? [id] : [id, status]
  return taskOf(db.prepare(`${TASK_SELECT} WHERE t.session_id = ?${where} ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1`).get(...args))
}

// 活跃状态写进 SQL 时由常量生成，不再手抄字面量（值是冻结常量，不含用户输入，没有注入面）。
const ACTIVE_SQL = ACTIVE_STATUSES.map(status => `'${status}'`).join(',')

export function listTasks(db: DatabaseSync, options: { active?: boolean } = {}): Task[] {
  const { active } = z.object({ active: z.boolean().default(false) }).parse(options)
  const sql = active
    ? `${TASK_SELECT} WHERE t.status IN (${ACTIVE_SQL}) ORDER BY t.created_at DESC, t.rowid DESC`
    : `${TASK_SELECT} ORDER BY t.created_at DESC, t.rowid DESC`
  return db.prepare(sql).all().map(row => TaskSchema.parse(row))
}

/**
 * 重名判定用的「标题 → 条数」计数：labelFor 每次通知都要用，不能再为它解析全表任务行。
 * 只读 title 列（不 JOIN、不解析 JSON）；空标题不参与判重（trim 口径与 task-label.titleOf 一致）。
 */
export function titleCountsOf(db: DatabaseSync): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of db.prepare('SELECT title FROM tasks').all()) {
    const title = String(row?.title ?? '').trim()
    if (title !== '') counts.set(title, (counts.get(title) ?? 0) + 1)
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
  const parentOf = new Map<string, string | null>()
  const childrenOf = new Map<string, string[]>()
  for (const row of db.prepare('SELECT id, retry_of FROM tasks').all()) {
    const child = String(row.id)
    const parent = row.retry_of === null || row.retry_of === undefined ? null : String(row.retry_of)
    parentOf.set(child, parent)
    if (parent !== null) childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), child])
  }
  const ids = new Set<string>([id])
  for (let cursor = parentOf.get(id); cursor !== null && cursor !== undefined && !ids.has(cursor); cursor = parentOf.get(cursor)) ids.add(cursor)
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
  const cap = z.number().catch(200).default(200).transform(value => Math.max(0, Math.floor(value))).parse(limit)
  return db.prepare(`${TASK_SELECT} WHERE t.status NOT IN (${ACTIVE_SQL}) ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`)
    .all(cap).map(row => TaskSchema.parse(row))
}

// ── 行写入 ───────────────────────────────────────────────────────────────────

/** 时间戳触碰档位：不动 / 只 updated_at / updated_at + last_event_at。 */
type RowTouch = 'none' | 'updated' | 'both'

const ROW_TOUCH_COLUMNS: Readonly<Record<RowTouch, readonly string[]>> = {
  none: [], updated: ['updated_at'], both: ['updated_at', 'last_event_at'],
}

/** 台账行的统一写入口：列补丁 + 时间戳触碰 + 可选重读（reread=false 时不读回，省一次 JOIN）。 */
function patchTask(
  db: DatabaseSync, id: string, patch: Readonly<Record<string, SQLInputValue>>, touch: RowTouch = 'none',
  { now = Date.now(), reread = true, changedOnly = false }: { now?: number; reread?: boolean; changedOnly?: boolean } = {},
): Task | undefined {
  const columns: Record<string, SQLInputValue> = { ...patch }
  for (const name of ROW_TOUCH_COLUMNS[touch]) columns[name] = now
  const changed = updateRow(db, 'tasks', id, columns)
  if (changedOnly && changed === 0) return undefined
  return reread ? getTask(db, id) : undefined
}

/** 标记「在排队」：pending + queued_at 非空，与「创建后没派出去」区分。 */
export function markQueued(db: DatabaseSync, id: string, at = Date.now()): Task | undefined {
  return patchTask(db, id, { queued_at: at }, 'updated', { now: at })
}
export function clearQueued(db: DatabaseSync, id: string): Task | undefined {
  return patchTask(db, id, { queued_at: null }, 'updated')
}

/** 待派发队列：pending 且还没有子会话，按优先级降序、创建顺序升序。 */
export function listPendingQueue(db: DatabaseSync): Task[] {
  return db.prepare(`${TASK_SELECT}
    WHERE t.status = 'pending' AND t.session_id IS NULL
    ORDER BY t.priority DESC, t.created_at ASC, t.rowid ASC`).all().map(row => TaskSchema.parse(row))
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
 * 非终态迁移不动 plan_state；delivered（已交付待确认）也收口：计划阶段已经结束，追问时不该再批准一次。
 */
const nextPlanStateOnTransition = (task: Task, to: TaskStatus): 'rejected' | undefined =>
  task.plan_first === true && TERMINAL_PLAN_STATUSES.has(to) && UNAPPROVED_PLAN_STATES.includes(task.plan_state)
    ? 'rejected' : undefined

/** 状态迁移的观察者事件。 */
const transitionEventShape = z.object({
  taskId: z.string(), from: z.enum(STATUSES), to: z.enum(STATUSES),
  sessionId: z.string().nullable(), reason: z.string().nullable(), closeReason: z.string().nullable(),
})
export type TransitionEvent = z.infer<typeof transitionEventShape>
export type TransitionObserver = (event: TransitionEvent) => void

/** `transition` 的可选补写列（只写给了的键，没给的列不动）。 */
const transitionPatchShape = z.object({
  sessionId: z.string().nullable().optional(), target: z.string().nullable().optional(), error: z.string().nullable().optional(),
  closeReason: z.string().nullable().optional(), lastStopReason: z.string().nullable().optional(),
})
export type TransitionPatch = z.infer<typeof transitionPatchShape>

// 状态迁移的审计观察者：`transition` 是**全部**状态变化的唯一入口（19 个调用点），
// 在这里挂一次观察者就能覆盖全部迁移，不必让每个调用方自己记得写日志。
// 观察者状态挂在 WeakMap（key = 台账 db）而不是模块级变量：两个台账实例互不可见，
// db 被回收时观察者一并释放（与 ledger/db.ts 的 artifactStoreRoots 同一套做法）。
// 观察者在 **UPDATE 落库之后** 触发：订阅方（交接事件）要能读到迁移后的任务行。
const DEFAULT_OBSERVER_KEY = {}
const transitionObservers = new WeakMap<object, TransitionObserver | null>()
const observerOf = (db: DatabaseSync): TransitionObserver | null =>
  transitionObservers.has(db) ? transitionObservers.get(db) ?? null : transitionObservers.get(DEFAULT_OBSERVER_KEY) ?? null

/**
 * 注册迁移观察者（index.ts 启动时接 logger；测试不注册即静默）。返回解绑函数。
 * 传 `{ db }` 注册到该台账实例（两个台账互不可见）；省略则注册默认观察者（兼容旧调用）。
 */
export function setTransitionObserver(observer: TransitionObserver | null | undefined, { db }: { db?: DatabaseSync | null } = {}): () => void {
  const key = db ?? DEFAULT_OBSERVER_KEY
  const had = transitionObservers.has(key)
  const previous = transitionObservers.get(key) ?? null
  const next = typeof observer === 'function' ? observer : null
  transitionObservers.set(key, next)
  return () => {
    if (transitionObservers.get(key) !== next) return
    if (had) transitionObservers.set(key, previous)
    else transitionObservers.delete(key)
  }
}

/** 状态无关的通用补写列（所有目标状态都可写）。 */
export type GenericPatch = Pick<TransitionPatch, 'sessionId' | 'target' | 'lastStopReason'>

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
  const columns: Record<string, SQLInputValue> = { status: to, progress_count: 0, stall_notified_at: null }
  // delivered 超时计时从「本次交付」起算：追问后再交付会重写时间，不会被旧交付时间提前收掉。
  if (to === 'delivered') columns.delivered_at = now
  const planNext = nextPlanStateOnTransition(task, to)
  if (planNext !== undefined) columns.plan_state = planNext
  const supplied = transitionPatchShape.parse(patch)
  if (Object.hasOwn(supplied, 'sessionId')) columns.session_id = supplied.sessionId ?? null
  if (Object.hasOwn(supplied, 'target')) columns.target = supplied.target ?? null
  if (Object.hasOwn(supplied, 'error')) columns.error = supplied.error ?? null
  if (Object.hasOwn(supplied, 'closeReason')) columns.close_reason = supplied.closeReason ?? null
  // v0.24：结算落最近一次 stopReason（resume 判定与面板文案要用）；不传则不动这一列。
  if (Object.hasOwn(supplied, 'lastStopReason')) columns.last_stop_reason = supplied.lastStopReason ?? null
  // 观察者失败绝不能影响迁移本身（日志/事件是旁路）；放在落库之后，订阅方能读到新行。
  const updated = patchTask(db, id, columns, 'both', { now })
  const observer = observerOf(db)
  if (observer !== null) {
    try {
      observer({
        taskId: id, from: task.status, to, sessionId: updated?.session_id ?? null,
        reason: typeof supplied.error === 'string' ? supplied.error : null, closeReason: supplied.closeReason ?? null,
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
 * 动态目标状态的迁移入口（目标不是字面量时使用）：有意绕过 `PatchFor<S>` 的白名单，仍走同一实现。
 * 源码唯一站点是 `src/settlement.ts` 的结算路径。
 */
export function transitionDynamic(db: DatabaseSync, id: string, to: TaskStatus, patch: TransitionPatch = {}): Task | undefined {
  return transitionImpl(db, id, to, patch)
}

/** 记录子会话显式上报的交付产物（数组，元素 {path,label,exists}）；不改任务状态。
 *  同一任务多次回报按 path 合并：不同路径保留，同路径后报覆盖；总数上限 50，避免无限增长。 */
export const MAX_TASK_ARTIFACTS = 50

/**
 * 按 path 合并 + 截断。`position:'back'`（默认）= 首次出现位置优先、同路径新值覆盖（显式回报）；
 * `position:'front'` = 新条目排前（阶段快照），同路径仍取 current 的值——两者都必须逐字保持。
 */
function mergeArtifacts(
  current: readonly TaskArtifact[], incoming: readonly TaskArtifact[] | null | undefined,
  { max = MAX_TASK_ARTIFACTS, position = 'back' }: { max?: number; position?: 'back' | 'front' } = {},
): TaskArtifact[] {
  const order: string[] = []
  const byPath = new Map<string, TaskArtifact>()
  const feed = (items: readonly TaskArtifact[] | null | undefined): void => {
    for (const item of Array.isArray(items) ? items : []) {
      const path = pathOf(item)
      if (path === null) continue
      if (!byPath.has(path)) order.push(path)
      byPath.set(path, item)
    }
  }
  if (position === 'front') { feed(incoming); feed(current) } else { feed(current); feed(incoming) }
  return order.slice(0, Math.max(0, Math.floor(max))).flatMap(path => byPath.get(path) ?? [])
}

/** `setTaskArtifacts` 的入参：合并位置（back/front）、是否触碰时间戳、是否读回。 */
const artifactWriteShape = z.object({
  position: z.enum(['back', 'front']).default('back'), touch: z.boolean().default(true), reread: z.boolean().default(true),
})
export function setTaskArtifacts(
  db: DatabaseSync, id: string, artifacts: readonly TaskArtifact[] | null | undefined, options: z.input<typeof artifactWriteShape> = {},
): Task | undefined {
  const { position, touch, reread } = artifactWriteShape.parse(options)
  const current = getTask(db, id)?.artifacts ?? []
  // 阶段快照沿用原语义：`touch:false` 只改清单，不动 updated_at/last_event_at（队列/看门狗不被收集动作扰动）。
  return patchTask(db, id, { artifacts_json: JSON.stringify(mergeArtifacts(current, artifacts, { position })) }, touch ? 'both' : 'none', { reread })
}

/** 只重读 / 不读回的公共选项。 */
const rereadShape = z.object({ reread: z.boolean().default(true) })

export function setTaskDeliveryPending(db: DatabaseSync, id: string, record: unknown, options: z.input<typeof rereadShape> = {}): Task | undefined {
  return patchTask(db, id, { delivery_pending_json: record ? JSON.stringify(record) : null }, 'none', { reread: rereadShape.parse(options).reread })
}
export function setTaskArtifactStage(db: DatabaseSync, id: string, record: ArtifactStageWrite): Task | undefined {
  return patchTask(db, id, { artifact_stage_json: JSON.stringify(record) }, 'updated')
}

/** 记录平台 goal 的只读镜像（G1）：不参与状态机，不改任务状态；null 表示清掉镜像。 */
export function setTaskGoalState(db: DatabaseSync, id: string, state: unknown): Task | undefined {
  return patchTask(db, id, { goal_state_json: state === null || state === undefined ? null : JSON.stringify(state) }, 'updated')
}

/**
 * 记录交付前验收结果（P2-1 A1）：只写镜像列，不改状态机。
 * 失败时状态必须保持 running（由调用方保证），这里只负责把 spec + 每条 check 的证据落库。
 */
export function setTaskAcceptance(db: DatabaseSync, id: string, record: unknown): Task | undefined {
  return patchTask(db, id, { acceptance_json: record === null || record === undefined ? null : JSON.stringify(record) }, 'both')
}

/** `setTaskAccepted` 的入参：谁确认的（非空串才认）、确认时间（非法回落当前时刻）、确认类型（delivery|plan）。 */
const acceptedShape = z.object({
  acceptedBy: z.unknown().transform(value => typeof value === 'string' && value !== '' ? value : null).default(null),
  acceptedAt: optionStamp(), kind: z.enum(['delivery', 'plan']).nullable().catch(null).default(null),
})
/**
 * 记录交接确认（P2-3 交接契约 v1）：谁确认的（coordinator / panel / timeout / chain）与确认时间。
 * 只写列 + 时间戳，不改状态机——状态迁移由 `closeDelivered` 调 `transition` 完成。
 * 幂等由调用方保证（`closeDelivered` 的 `already` 分支直接返回，不重复写）。
 */
export function setTaskAccepted(db: DatabaseSync, id: string, options: z.input<typeof acceptedShape> = {}): Task | undefined {
  const { acceptedBy, acceptedAt, kind } = acceptedShape.parse(options)
  return patchTask(db, id, { accepted_by: acceptedBy, accepted_at: acceptedAt, accepted_kind: kind }, 'both', { now: acceptedAt })
}

/** 记录子会话最后一次返回消息（B1）：只写镜像，不改状态。
 *  同一段正文（digest 相同）重复落库是幂等的：不重写行、不动 updated_at，
 *  所以派发侧与生命周期事件重复送达、或手动重试，都不会把内容写两遍。 */
export function setTaskLastMessage(db: DatabaseSync, id: string, record: LastMessage | null | undefined): Task | undefined {
  if (record === null || record === undefined) return getTask(db, id)
  const task = getTask(db, id)
  if (task === undefined) return undefined
  const current = task.last_message
  if (current !== null && typeof current.digest === 'string' && current.digest === record.digest) return task
  return patchTask(db, id, { last_message_json: JSON.stringify(record) }, 'both')
}

/**
 * 记录最近一次子会话工具失败（结构化快照）。
 * 只写 `last_failure_json`，**不动** `status` / `updated_at` / `last_event_at`：
 * 这是观测字段，不能让一次工具失败伪造出「任务刚有进展」。不可用结构直接忽略。
 */
export function setTaskLastFailure(db: DatabaseSync, id: string, failure: unknown): Task | undefined {
  const record = normalizeFailureRecord(typeof failure === 'object' ? failure : null)
  if (record === null) return getTask(db, id)
  return patchTask(db, id, { last_failure_json: JSON.stringify(record) })
}

/** 只更新时间戳，不改状态（progress 回报用）。 */
export function touchTask(db: DatabaseSync, id: string): Task | undefined {
  return patchTask(db, id, {}, 'both')
}

/** P8：计划阶段的编排视图（none/planning/approved/rejected）；运行期真相在平台会话日志。 */
export function setPlanState(db: DatabaseSync, id: string, planState: string): Task | undefined {
  return patchTask(db, id, { plan_state: String(planState) }, 'updated')
}

/** 版本 B：记下计划文档的落盘路径（文件名=任务名，见 src/plan-doc.ts）。
 *  这是「同一任务二次 plan_save 覆写原文件、不生成 -2」的幂等依据；改名不迁移（旧文件保留）。 */
export function setTaskPlanPath(db: DatabaseSync, id: string, planPath: string): Task | undefined {
  return patchTask(db, id, { plan_path: String(planPath) }, 'updated')
}

// P9：worktree 列 → 入参字段名（只允许这几个键，避免调用方拼错列名）。
const WORKTREE_FIELDS = {
  path: 'worktree_path', branch: 'worktree_branch', repoRoot: 'repo_root', base: 'worktree_base',
  mode: 'worktree_mode', source: 'worktree_source', state: 'worktree_state', targetDir: 'target_dir',
} as const

/**
 * P9：更新隔离快照（创建期写请求、派发期写检出、终态写清理）。
 * `targetDir` 一并可写：派发时 target_dir 换成「检出目录 + 原 target 偏移」。
 * 转移合法性校验（审计 §2.4）与 `tasks.status` 的 `transition` 同一种做法：非法转移抛错，而不是静默写进去；
 * 只校验「状态」这一项，路径/分支/基线是快照字段，任何时候都可以补写。
 */
export function setTaskWorktree(db: DatabaseSync, id: string, patch: TaskWorktreePatch = {}): Task | undefined {
  const current = getTask(db, id)
  if (current !== undefined && patch.state !== null && patch.state !== undefined) nextWorktreeState(current.worktree_state, patch.state)
  const columns = patchColumns(patch, WORKTREE_FIELDS)
  return Object.keys(columns).length === 0 ? current : patchTask(db, id, columns, 'updated')
}

export function setTaskError(db: DatabaseSync, id: string, error: string | null): Task | undefined {
  return patchTask(db, id, { error }, 'both')
}

/** `setTaskQuestion` 的入参：问题裁剪到 500 字，选项去空/裁剪到 120 字、最多 10 个。 */
const questionShape = z.object({
  question: z.unknown().transform(value => typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 500) : null).default(null),
  options: z.array(z.unknown()).catch([]).default([])
    .transform(items => items.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map(item => item.trim().slice(0, 120)).slice(0, 10)),
})

/** 子任务 blocked/needs_auth 时记录问题与选项；完成/继续后清空。 */
export function setTaskQuestion(db: DatabaseSync, id: string, options: z.input<typeof questionShape> = {}): Task | undefined {
  const { question, options: choices } = questionShape.parse(options)
  return patchTask(db, id, { question, question_options_json: JSON.stringify(choices) }, 'both')
}
export function clearTaskQuestion(db: DatabaseSync, id: string, options: z.input<typeof rereadShape> = {}): Task | undefined {
  return patchTask(db, id, { question: null, question_options_json: null }, 'both', { reread: rereadShape.parse(options).reread })
}

/** `recordProgress` 的入参：停滞阈值（轮次）、提醒间隔（分钟）与当前时刻。 */
const progressShape = z.object({ stallRounds: optionNumber(3), staleMinutes: optionNumber(30), now: optionStamp() })
/** progress 回报计数；达到阈值且距上次提醒超过 staleMinutes 才返回 shouldNotify。 */
export function recordProgress(
  db: DatabaseSync, id: string, options: z.input<typeof progressShape> = {},
): { task: Task | undefined; count: number; shouldNotify: boolean } | undefined {
  const task = getTask(db, id)
  if (task === undefined) return undefined
  const { stallRounds, staleMinutes, now } = progressShape.parse(options)
  const count = (task.progress_count ?? 0) + 1
  const threshold = stallRounds > 0 ? Math.floor(stallRounds) : 3
  const shouldNotify = count >= threshold
    && (task.stall_notified_at === null || task.stall_notified_at === undefined || now - task.stall_notified_at >= staleMinutes * 60_000)
  return { task: patchTask(db, id, { progress_count: count, stall_notified_at: shouldNotify ? now : (task.stall_notified_at ?? null) }, 'both', { now }), count, shouldNotify }
}

/**
 * 追问/续跑投递成功：标记「这条任务的下一条回报必达」（notify 的追问必达判据）。
 *
 * 为什么落台账、而不是在 notify 里靠「最近一条 followup」猜：追问可能发生在很久以前，中间还夹着
 * 结算/状态迁移/插件重启；台账一行是唯一能跨回合活下来的事实，也让「谁在等回报」可审计。
 */
export function markReportExpected(db: DatabaseSync, id: string, now = Date.now()): Task | undefined {
  return patchTask(db, id, { report_expected_at: now })
}

/** 回报到达（progress / done / blocked / needs_auth）：清标记——追问已得到回答，下一条回归正常节奏。 */
export function clearReportExpected(db: DatabaseSync, id: string, options: z.input<typeof rereadShape> = {}): Task | undefined {
  return patchTask(db, id, { report_expected_at: null }, 'none', { reread: rereadShape.parse(options).reread })
}

/** `failStalePending` 的入参：超时阈值（分钟）与当前时刻。 */
const staleShape = z.object({ staleMinutes: optionNumber(30), now: optionStamp() })
/** 启动清理：把超时仍未派发出子会话的 pending 标成 failed；排队中的（queued_at 非空）和 running 不动。 */
export function failStalePending(db: DatabaseSync, options: z.input<typeof staleShape> = {}): { count: number; ids: string[] } {
  const { staleMinutes, now } = staleShape.parse(options)
  const rows = db.prepare("SELECT id FROM tasks WHERE status = 'pending' AND session_id IS NULL AND queued_at IS NULL AND created_at < ?").all(now - staleMinutes * 60_000)
  if (rows.length === 0) return { count: 0, ids: [] }
  const at = Date.now()
  const update = db.prepare("UPDATE tasks SET status = 'failed', error = ?, updated_at = ?, last_event_at = ? WHERE id = ? AND status = 'pending'")
  // id 列是 TEXT：SQLOutputValue（可能含二进制）收窄成字符串再绑定，运行时值不变。
  const ids = rows.map(row => String(row.id))
  for (const id of ids) update.run('派发中断：创建后没有派发出子会话', at, at, id)
  return { count: ids.length, ids }
}

/** 计数器自增/回退：只动一列，不动时间戳（与原先 attempt/resume 的写口径一致）。 */
const stepCounter = (db: DatabaseSync, id: string, columnName: string, expression: string): Task | undefined => {
  db.prepare(`UPDATE tasks SET ${columnName} = ${expression} WHERE id = ?`).run(id)
  return getTask(db, id)
}
export function incrementAttempts(db: DatabaseSync, id: string): Task | undefined {
  return stepCounter(db, id, 'attempts', 'attempts + 1')
}

/**
 * v0.24：自动续跑次数（收尾后冷恢复原会话）。只有 `src/auto-resume.ts` 调它，且在**发起续跑**时即 +1；
 * 协调者手动 resume 不写这一列（不占自动预算）。与 attempts 分工：自动续跑成功时两者都 +1，追问只 +1 attempts。
 */
export function incrementResumeCount(db: DatabaseSync, id: string): Task | undefined {
  return stepCounter(db, id, 'resume_count', 'resume_count + 1')
}

/** 自动续跑预算回退：发起时记的那一次在「注定送不出去」时还回去（只 `src/auto-resume.ts` 调）。 */
export function decrementResumeCount(db: DatabaseSync, id: string): Task | undefined {
  return stepCounter(db, id, 'resume_count', 'MAX(resume_count - 1, 0)')
}

/**
 * 删除一条任务（面板「删除」/终态收尾）：任务行 + 它的 messages / notifications 一起清掉。
 * 只做台账级联：产物文件、reports 正文文件、记忆（memories）不动——把它们当用户数据/知识，
 * 删台账不该顺手删盘；平台侧的子会话历史也没有删除 API（见 docs/LIMITATIONS.md）。
 * 调用方（panel-actions）负责门控：只允许终态、且不能有活跃下游依赖。
 */
export function deleteTask(db: DatabaseSync, id: string): { task: Task; deleted: { messages: number; notifications: number } } | undefined {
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
  const day = orNull(z.number().positive()).parse(plannedAt)
  return patchTask(db, id, { planned_at: day === null ? null : Math.trunc(day) }, 'updated', { now, changedOnly: true })
}

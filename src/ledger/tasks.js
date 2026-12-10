// 任务台账的任务域：行解析、读取、队列、状态迁移与各列更新（从 src/ledger.js 按域拆出，src/ledger.js 仍原样再导出）。
import { ACTIVE_STATUSES, nextStatus } from '../state.js'
import { statusesWith } from '../status-facts.js'
// 从叶子模块取（worktree/facts 不 import 任何东西）：避免 ledger → worktree/request → worktree/service → ledger 的环。
import { nextWorktreeState } from '../worktree/facts.js'
import { normalizeFailureRecord, parseFailureRecord } from '../failure-record.js'
// 版本 B《ID 出口网关》：引用 token 的生成/回填/墓碑（本模块只单向依赖它，它不 import 本模块）。
import { ensureTaskRef, retireTaskRef } from '../task/ref.js'

const parseArtifacts = value => {
  if (value === null || value === undefined) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

const parseStringArray = value => {
  if (value === null || value === undefined) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string' && item !== '') : []
  } catch {
    return []
  }
}

// goal 只读镜像：坏 JSON 当没有（旧库/手工改库都不该让面板/任务读崩）。
const parseGoalState = value => {
  if (value === null || value === undefined) return null
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

// 最新返回消息只读镜像（B1）：坏 JSON 当没有，读取方（task_status）降级为「没有返回消息」。
const parseLastMessage = value => {
  if (value === null || value === undefined) return null
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

// 验收记录（P2-1）：坏 JSON 当没有，读取方（面板 / task_status）按「没跑过验收」显示。
const parseAcceptance = value => {
  if (value === null || value === undefined) return null
  try {
    const parsed = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return Array.isArray(parsed.results) ? parsed : null
  } catch {
    return null
  }
}

const taskOf = row => row === undefined ? undefined : ({
  ...row,
  read_only: row.read_only === 1 || row.read_only === true,
  // P8：计划模式两列 —— 旧行没有 plan_state（NULL）按 none；plan_first 归一成布尔。
  plan_first: row.plan_first === 1 || row.plan_first === true,
  plan_state: typeof row.plan_state === 'string' && row.plan_state !== '' ? row.plan_state : 'none',
  // per-task 访问级别：只有 'full' 是有效值，其余（NULL/旧库/手改坏值）一律归一成 null = 沿用会话策略。
  access: row.access === 'full' ? 'full' : null,
  // P9：worktree 七列 —— 旧行没有状态按 none；来源按 default（面板要能回答「谁决定的」）。
  worktree_path: row.worktree_path ?? null,
  worktree_branch: row.worktree_branch ?? null,
  repo_root: row.repo_root ?? null,
  worktree_base: row.worktree_base ?? null,
  worktree_mode: row.worktree_mode ?? null,
  worktree_source: typeof row.worktree_source === 'string' && row.worktree_source !== '' ? row.worktree_source : 'default',
  worktree_state: typeof row.worktree_state === 'string' && row.worktree_state !== '' ? row.worktree_state : 'none',
  brief: JSON.parse(row.brief_json),
  artifacts: parseArtifacts(row.artifacts_json),
  artifact_dir: row.artifact_dir ?? null,
  artifact_store_dir: row.artifact_store_dir ?? null,
  delivery_pending: row.delivery_pending_json ? JSON.parse(row.delivery_pending_json) : null,
  artifact_stage: row.artifact_stage_json ? JSON.parse(row.artifact_stage_json) : null,
  depends_on: parseStringArray(row.depends_json),
  write_scopes: parseStringArray(row.write_scopes_json),
  priority: Number.isFinite(row.priority) ? row.priority : 0,
  question: row.question ?? null,
  options: parseStringArray(row.question_options_json),
  progress_count: Number.isFinite(row.progress_count) ? row.progress_count : 0,
  // 追问必达（t-99d4a98c）：追问/续跑投递成功后置位，下一条回报按「必达」投递；旧行 NULL = 没在等回报。
  report_expected_at: Number.isFinite(row.report_expected_at) ? row.report_expected_at : null,
  goal_state: parseGoalState(row.goal_state_json),
  last_message: parseLastMessage(row.last_message_json),
  // K2 的轮数列：P2-2 起插件不再写（停写），只为旧库/历史导出保留读取。
  keep_alive_rounds: Number.isFinite(row.keep_alive_rounds) ? row.keep_alive_rounds : 0,
  // P2-2：续跑预算（task_create.goalRounds，0 = 不续跑）；派发时作为平台 goal 的 maxGoalRounds。
  goal_rounds: Number.isFinite(row.goal_rounds) ? row.goal_rounds : 0,
  // delivered 两段式：交付时间（毫秒）与关闭原因（coordinator / timeout）；旧行都是 NULL。
  delivered_at: Number.isFinite(row.delivered_at) ? row.delivered_at : null,
  close_reason: typeof row.close_reason === 'string' && row.close_reason !== '' ? row.close_reason : null,
  // P2-1：最近一次交付前验收的结果（spec + 每条 check 的退出码/耗时/输出尾部）；没跑过是 null。
  acceptance: parseAcceptance(row.acceptance_json),
  // P2-3 交接契约：确认人（coordinator / panel / timeout / chain）与确认时间；未确认（含存量行）都是 null。
  accepted_by: typeof row.accepted_by === 'string' && row.accepted_by !== '' ? row.accepted_by : null,
  accepted_at: Number.isFinite(row.accepted_at) ? row.accepted_at : null,
  // P0-4：确认种类 —— 'delivery'（交付确认）或 'plan'（计划批准）；旧行/坏值按 null（没记录）。验证
  accepted_kind: row.accepted_kind === 'delivery' || row.accepted_kind === 'plan' ? row.accepted_kind : null,
  // P2-4（D6）：官方 Team 板关联（可选）。id 为空/旧库 → null = 没关联，确认时不反写。
  team_task_id: typeof row.team_task_id === 'string' && row.team_task_id !== '' ? row.team_task_id : null,
  team_task_revision: Number.isSafeInteger(row.team_task_revision) && row.team_task_revision >= 0 ? row.team_task_revision : null,
  // v0.24 resume：续跑次数（收尾后被冷恢复的次数）与最近一次结算原因（failed/orphaned 的 stopReason）。
  resume_count: Number.isFinite(row.resume_count) ? row.resume_count : 0,
  last_stop_reason: typeof row.last_stop_reason === 'string' && row.last_stop_reason !== '' ? row.last_stop_reason : null,
  // 子会话工具失败（最近一次）：watcher 判定的 denied/env 或 task_report.failure 自报；没记录/坏 JSON = null。
  last_failure: parseFailureRecord(row.last_failure_json),
  // 工作台 v1（P11）L1：计划日（毫秒）。旧行/旧库 NULL = 未排期；0/负数当未排期。
  planned_at: Number.isFinite(row.planned_at) && row.planned_at > 0 ? row.planned_at : null,
  // 版本 B《ID 出口网关》：**出口层唯一可读引用**（tk-xxxxxx）。由读取 SQL LEFT JOIN task_refs 带来；
  // 旧库/未回填时是 null，读取方用 `taskRefOf` 或标签函数的兜底分支处理（不回退显示裸编号）。
  ref: typeof row.ref === 'string' && row.ref !== '' ? row.ref : null,
  // 版本 B：计划文档落盘路径（文件名=任务名）。NULL = 还没落过计划（幂等覆写靠它）。
  plan_path: typeof row.plan_path === 'string' && row.plan_path !== '' ? row.plan_path : null,
})

// 读任务行一律带引用：`ref` 是出口层唯一的可读引用，读取方不需要各查一次 task_refs。
const TASK_SELECT = 'SELECT t.*, r.token AS ref FROM tasks t LEFT JOIN task_refs r ON r.task_id = t.id'

/**
 * 读一条任务：行上带 `ref`（tk-xxxxxx）。命中但**没有引用**时懒补（旧库/迁移遗漏/并发创建失败）。
 *
 * 懒补是读路径里唯一的写：`ensureTaskRef` 只在缺行时插入，已有引用零写。
 */
export function getTask(db, id) {
  const task = taskOf(db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id))
  if (task === undefined || task.ref !== null) return task
  // 懒补失败只降级（返回无 ref 的行）——读路径不该因为「补一个引用」而整条失败，
  // 调用方的标签函数还有 4 位短后缀兜底，下一次读取会再试。
  let ref = null
  try { ref = ensureTaskRef(db, task.id) } catch { ref = null }
  return ref === null ? task : { ...task, ref }
}

/** 按子会话反查任务（回合结束后的自动产物收集用）；同一会话只可能属于一条任务。 */
export function findTaskBySession(db, sessionId, { status } = {}) {
  if (sessionId === null || sessionId === undefined || sessionId === '') return undefined
  const row = status === undefined
    ? db.prepare(`${TASK_SELECT} WHERE t.session_id = ? ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1`).get(String(sessionId))
    : db.prepare(`${TASK_SELECT} WHERE t.session_id = ? AND t.status = ? ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 1`).get(String(sessionId), status)
  return taskOf(row)
}

// 活跃状态写进 SQL 时由常量生成，不再手抄字面量（0.19.x 这里有两处硬编码，新增状态必漏）。
// 值是冻结常量（STATUS_CAPS 的 key 派生），不含用户输入，没有注入面。
const ACTIVE_SQL = ACTIVE_STATUSES.map(status => `'${status}'`).join(',')

export function listTasks(db, { active = false } = {}) {
  const sql = active
    ? `${TASK_SELECT} WHERE t.status IN (${ACTIVE_SQL}) ORDER BY t.created_at DESC, t.rowid DESC`
    : `${TASK_SELECT} ORDER BY t.created_at DESC, t.rowid DESC`
  return db.prepare(sql).all().map(taskOf)
}

/**
 * 重名判定用的「标题 → 条数」计数：labelFor 每次通知都要用，不能再为它解析全表任务行。
 * 只读 title 列（不 JOIN、不解析 JSON）；空标题不参与判重（trim 口径与 task-label.titleOf 一致）。
 */
export function titleCountsOf(db) {
  const counts = new Map()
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
export function retryChainIds(db, id) {
  const parentOf = new Map(listTasks(db).map(task => [task.id, task.retry_of ?? null]))
  const ids = new Set([id])
  for (let cursor = parentOf.get(id); cursor !== null && cursor !== undefined && !ids.has(cursor); cursor = parentOf.get(cursor)) {
    ids.add(cursor)
  }
  const childrenOf = new Map()
  for (const [childId, parentId] of parentOf) {
    if (parentId === null || parentId === undefined) continue
    const children = childrenOf.get(parentId)
    if (children === undefined) childrenOf.set(parentId, [childId])
    else children.push(childId)
  }
  const pending = [...ids]
  while (pending.length > 0) {
    for (const childId of childrenOf.get(pending.pop()) ?? []) {
      if (ids.has(childId)) continue
      ids.add(childId)
      pending.push(childId)
    }
  }
  return ids
}

/** 终态历史：按创建时间倒序取最多 limit 条（面板快照用，避免把活跃任务挤掉）。 */
export function listHistoryTasks(db, limit = 200) {
  return db.prepare(`${TASK_SELECT}
    WHERE t.status NOT IN (${ACTIVE_SQL})
    ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`)
    .all(Math.max(0, Math.floor(limit))).map(taskOf)
}

/** 标记「在排队」：pending + queued_at 非空，与「创建后没派出去」区分。 */
export function markQueued(db, id, at = Date.now()) {
  db.prepare('UPDATE tasks SET queued_at = ?, updated_at = ? WHERE id = ?').run(at, at, id)
  return getTask(db, id)
}

export function clearQueued(db, id) {
  db.prepare('UPDATE tasks SET queued_at = NULL, updated_at = ? WHERE id = ?').run(Date.now(), id)
  return getTask(db, id)
}

/** 待派发队列：pending 且还没有子会话，按优先级降序、创建顺序升序。 */
export function listPendingQueue(db) {
  return db.prepare(`${TASK_SELECT}
    WHERE t.status = 'pending' AND t.session_id IS NULL
    ORDER BY t.priority DESC, t.created_at ASC, t.rowid ASC`)
    .all().map(taskOf)
}

/** 队列安全阀口径：等待依赖的任务也算占位，避免等待中的图无限膨胀。 */
export function countPending(db) {
  return db.prepare("SELECT count(*) AS n FROM tasks WHERE status IN ('pending','waiting_dep')").get().n
}

// 计划收口口径来自 status-facts 的 `planSettled` 能力（done/failed/cancelled/orphaned/delivered）。
const TERMINAL_PLAN_STATUSES = new Set(statusesWith('planSettled'))

// 计划四态里「还没批准」的三个值（P0-4：任何未批准态进终态都按 rejected 收口）。
// 用数组而不是 Set：`plan_state` 的取值与任务状态同名（waiting_user），静态断言不允许 src 里再出现
// `new Set([... 'waiting_xxx' ...])` 这类本地「状态集合」——口径仍只有 plan-mode.js 一份。
const UNAPPROVED_PLAN_STATES = Object.freeze(['planning', 'waiting_user', 'revising'])

/**
 * 计划任务进终态时收口 `plan_state`：还在「没批准」（planning / waiting_user / revising）就结束的，
 * 按「未批准」记；已 approved 的不改——历史里要看得出「用户批准过，并且执行到终态」。
 * 非终态迁移（如 waiting_user → running 之外的路径）不动 plan_state。
 * delivered（已交付待确认）也在这里收口：计划阶段已经结束，追问时不该再走一次「批准」。
 */
const nextPlanStateOnTransition = (task, to) => {
  if (task.plan_first !== true) return undefined
  if (!TERMINAL_PLAN_STATUSES.has(to)) return undefined
  if (!UNAPPROVED_PLAN_STATES.includes(task.plan_state)) return undefined
  return 'rejected'
}

// 状态迁移的审计观察者：`transition` 是**全部**状态变化的唯一入口（19 个调用点），
// 在这里挂一次观察者就能覆盖全部迁移，不必让每个调用方自己记得写日志
// （0.19.x 的 19 个调用点里只有 6 个有对应日志，审计 §4.5 把「状态为什么变」列为最大可观测性缺口）。
// 观察者状态挂在 WeakMap（key = 台账 db）而不是模块级变量：两个台账实例互不可见，
// db 被回收时观察者一并释放（与 ledger/db.js 的 artifactStoreRoots 同一套做法）。
// P2-3 起观察者在 **UPDATE 落库之后** 触发：订阅方（交接事件）要能读到迁移后的任务行
// （`delivered_at` 就是这次 UPDATE 写的），否则会拿到迁移前的快照。
const transitionObservers = new WeakMap()
// 兼容旧调用：未绑定台账的默认观察者（生产装配用 `{ db }` 绑定到具体台账）。
let defaultTransitionObserver = null

/**
 * 注册迁移观察者（index.js 启动时接 logger；测试不注册即静默）。返回解绑函数。
 * 传 `{ db }` 注册到该台账实例（两个台账互不可见）；省略则注册默认观察者（兼容旧调用）。
 */
export function setTransitionObserver(observer, { db } = {}) {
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
    if (had) transitionObservers.set(db, previous)
    else transitionObservers.delete(db)
  }
}

export function transition(db, id, to, patch = {}) {
  const task = getTask(db, id)
  if (task === undefined) throw new Error(`任务不存在：${id}`)
  nextStatus(task.status, to)
  const now = Date.now()
  const sets = ['status = ?', 'updated_at = ?', 'last_event_at = ?', 'progress_count = 0', 'stall_notified_at = NULL']
  const values = [to, now, now]
  // delivered 超时计时从「本次交付」起算：追问后再交付会重写时间，不会被旧交付时间提前收掉。
  if (to === 'delivered') { sets.push('delivered_at = ?', 'question_version = question_version + 1'); values.push(now) }
  const planNext = nextPlanStateOnTransition(task, to)
  if (planNext !== undefined) { sets.push('plan_state = ?'); values.push(planNext) }
  if (Object.hasOwn(patch, 'sessionId')) { sets.push('session_id = ?'); values.push(patch.sessionId) }
  if (Object.hasOwn(patch, 'target')) { sets.push('target = ?'); values.push(patch.target) }
  if (Object.hasOwn(patch, 'error')) { sets.push('error = ?'); values.push(patch.error) }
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

/** 记录子会话显式上报的交付产物（数组，元素 {path,label,exists}）；不改任务状态。
 *  同一任务多次回报按 path 合并：不同路径保留，同路径后报覆盖；总数上限 50，避免无限增长。 */
export const MAX_TASK_ARTIFACTS = 50

/**
 * 按 path 合并 + 截断。`position:'back'`（默认）= 首次出现位置优先、同路径新值覆盖（显式回报）；
 * `position:'front'` = 新条目排前（阶段快照），同路径仍取 current 的值——两者都必须逐字保持。
 */
function mergeArtifacts(current, incoming, { max = MAX_TASK_ARTIFACTS, position = 'back' } = {}) {
  const order = []
  const byPath = new Map()
  const feed = items => {
    for (const item of Array.isArray(items) ? items : []) {
      if (item === null || typeof item !== 'object' || typeof item.path !== 'string' || item.path === '') continue
      if (!byPath.has(item.path)) order.push(item.path)
      byPath.set(item.path, item)
    }
  }
  if (position === 'front') { feed(incoming); feed(current) } else { feed(current); feed(incoming) }
  return order.slice(0, Math.max(0, Math.floor(max))).map(path => byPath.get(path))
}

export function setTaskArtifacts(db, id, artifacts, { position = 'back', touch = true, reread = true } = {}) {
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

export function setTaskDeliveryPending(db, id, record, { reread = true } = {}) {
  db.prepare('UPDATE tasks SET delivery_pending_json = ? WHERE id = ?').run(record ? JSON.stringify(record) : null, id)
  return reread ? getTask(db, id) : undefined
}

export function setTaskArtifactStage(db, id, record) {
  db.prepare('UPDATE tasks SET artifact_stage_json = ? WHERE id = ?').run(JSON.stringify(record), id)
  return getTask(db, id)
}

/** 记录平台 goal 的只读镜像（G1）：不参与状态机，不改任务状态；null 表示清掉镜像。 */
export function setTaskGoalState(db, id, state) {
  const now = Date.now()
  db.prepare('UPDATE tasks SET goal_state_json = ?, updated_at = ? WHERE id = ?')
    .run(state === null || state === undefined ? null : JSON.stringify(state), now, id)
  return getTask(db, id)
}

/**
 * 记录交付前验收结果（P2-1 A1）：只写镜像列，不改状态机。
 * 失败时状态必须保持 running（由调用方保证），这里只负责把 spec + 每条 check 的证据落库。
 */
export function setTaskAcceptance(db, id, record) {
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
export function setTaskAccepted(db, id, { acceptedBy = null, acceptedAt = Date.now(), kind = null } = {}) {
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
export function setTaskLastMessage(db, id, record) {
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
export function setTaskLastFailure(db, id, failure) {
  const record = normalizeFailureRecord(failure)
  if (record === null) return getTask(db, id)
  db.prepare('UPDATE tasks SET last_failure_json = ? WHERE id = ?').run(JSON.stringify(record), id)
  return getTask(db, id)
}

/** 只更新时间戳，不改状态（progress 回报用）。 */
export function touchTask(db, id) {
  const now = Date.now()
  db.prepare('UPDATE tasks SET updated_at = ?, last_event_at = ? WHERE id = ?').run(now, now, id)
  return getTask(db, id)
}

/** P8：计划阶段的编排视图（none/planning/approved/rejected）；运行期真相在平台会话日志。 */
export function setPlanState(db, id, planState) {
  const now = Date.now()
  db.prepare('UPDATE tasks SET plan_state = ?, updated_at = ? WHERE id = ?')
    .run(String(planState), now, id)
  return getTask(db, id)
}

/**
 * 版本 B：记下计划文档的落盘路径（文件名=任务名，见 src/plan-doc.js）。
 *
 * 这是「同一任务二次 plan_save 覆写原文件、不生成 -2」的幂等依据；改名不迁移（旧文件保留）。
 */
export function setTaskPlanPath(db, id, planPath) {
  db.prepare('UPDATE tasks SET plan_path = ?, updated_at = ? WHERE id = ?')
    .run(String(planPath), Date.now(), id)
  return getTask(db, id)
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
}

/**
 * P9：更新隔离快照（创建期写请求、派发期写检出、终态写清理）。
 * `targetDir` 一并可写：派发时 target_dir 换成「检出目录 + 原 target 偏移」。
 */
export function setTaskWorktree(db, id, patch = {}) {
  // 转移合法性校验（审计 §2.4）：0.19.x 这里可以写任意值，8 个状态没有任何守卫。
  // 与 `tasks.status` 的 `transition` 同一种做法：非法转移抛错，而不是静默写进去。
  // 只校验「状态」这一项；路径/分支/基线是快照字段，任何时候都可以补写。
  if (Object.hasOwn(patch, 'state') && patch.state !== null && patch.state !== undefined) {
    const current = getTask(db, id)
    if (current !== undefined) nextWorktreeState(current.worktree_state ?? 'none', patch.state)
  }
  const sets = []
  const values = []
  for (const [key, column] of Object.entries(WORKTREE_FIELDS)) {
    if (!Object.hasOwn(patch, key)) continue
    sets.push(`${column} = ?`)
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

export function setTaskError(db, id, error) {
  const now = Date.now()
  db.prepare('UPDATE tasks SET error = ?, updated_at = ?, last_event_at = ? WHERE id = ?')
    .run(error, now, now, id)
  return getTask(db, id)
}

/** 子任务 blocked/needs_auth 时记录问题与选项；完成/继续后清空。 */
export function setTaskQuestion(db, id, { question = null, options = [], kind = null } = {}) {
  const now = Date.now()
  const text = typeof question === 'string' && question.trim() !== '' ? question.trim().slice(0, 500) : null
  const list = Array.isArray(options)
    ? options.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim().slice(0, 120)).slice(0, 10)
    : []
  db.prepare(`UPDATE tasks SET question = ?, question_options_json = ?, question_kind = ?,
    question_version = question_version + 1, updated_at = ?, last_event_at = ? WHERE id = ?`)
    .run(text, JSON.stringify(list), kind, now, now, id)
  return getTask(db, id)
}

export function clearTaskQuestion(db, id, { reread = true } = {}) {
  const now = Date.now()
  db.prepare(`UPDATE tasks SET question = NULL, question_options_json = NULL, question_kind = NULL,
    question_version = question_version + 1, updated_at = ?, last_event_at = ? WHERE id = ?`)
    .run(now, now, id)
  return reread ? getTask(db, id) : undefined
}

/** progress 回报计数；达到阈值且距上次提醒超过 staleMinutes 才返回 shouldNotify。 */
export function recordProgress(db, id, { stallRounds = 3, staleMinutes = 30, now = Date.now() } = {}) {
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
export function markReportExpected(db, id, now = Date.now()) {
  db.prepare('UPDATE tasks SET report_expected_at = ? WHERE id = ?').run(now, id)
  return getTask(db, id)
}

/** 回报到达（progress / done / blocked / needs_auth）：清标记——追问已得到回答，下一条回归正常节奏。 */
export function clearReportExpected(db, id, { reread = true } = {}) {
  db.prepare('UPDATE tasks SET report_expected_at = NULL WHERE id = ?').run(id)
  return reread ? getTask(db, id) : undefined
}

/** 启动清理：把超时仍未派发出子会话的 pending 标成 failed；排队中的（queued_at 非空）和 running 不动。 */
export function failStalePending(db, { staleMinutes = 30, now = Date.now() } = {}) {
  const cutoff = now - staleMinutes * 60_000
  const rows = db.prepare("SELECT id FROM tasks WHERE status = 'pending' AND session_id IS NULL AND queued_at IS NULL AND created_at < ?").all(cutoff)
  if (rows.length === 0) return { count: 0, ids: [] }
  const at = Date.now()
  const update = db.prepare("UPDATE tasks SET status = 'failed', error = ?, updated_at = ?, last_event_at = ? WHERE id = ? AND status = 'pending'")
  for (const row of rows) update.run('派发中断：创建后没有派发出子会话', at, at, row.id)
  return { count: rows.length, ids: rows.map(row => row.id) }
}

export function incrementAttempts(db, id) {
  db.prepare('UPDATE tasks SET attempts = attempts + 1 WHERE id = ?').run(id)
  return getTask(db, id)
}

/**
 * v0.24：自动续跑次数（收尾后冷恢复原会话）。只有 `src/auto-resume.js` 调它，且在**发起续跑**时即 +1；
 * 协调者手动 resume 不写这一列（不占自动预算）。与 attempts 分工：自动续跑成功时两者都 +1，追问只 +1 attempts。
 */
export function incrementResumeCount(db, id) {
  db.prepare('UPDATE tasks SET resume_count = resume_count + 1 WHERE id = ?').run(id)
  return getTask(db, id)
}

/** 自动续跑预算回退：发起时记的那一次在「注定送不出去」时还回去（只 `src/auto-resume.js` 调）。 */
export function decrementResumeCount(db, id) {
  db.prepare('UPDATE tasks SET resume_count = MAX(resume_count - 1, 0) WHERE id = ?').run(id)
  return getTask(db, id)
}

/**
 * 删除一条任务（面板「删除」/终态收尾）：任务行 + 它的 messages / notifications 一起清掉。
 * 只做台账级联：产物文件、reports 正文文件、记忆（memories）不动——把它们当用户数据/知识，
 * 删台账不该顺手删盘；平台侧的子会话历史也没有删除 API（见 docs/LIMITATIONS.md）。
 * 调用方（panel-actions）负责门控：只允许终态、且不能有活跃下游依赖。
 * @returns {undefined | {task: object, deleted: {messages: number, notifications: number}}}
 */
export function deleteTask(db, id) {
  const task = getTask(db, id)
  if (task === undefined) return undefined
  const messages = Number(db.prepare('DELETE FROM messages WHERE task_id = ?').run(id).changes)
  const notifications = Number(db.prepare('DELETE FROM notifications WHERE task_id = ?').run(id).changes)
  db.prepare('DELETE FROM decision_requests WHERE task_id = ?').run(id)
  // 版本 B：引用置墓碑（retired_at）——**行保留**，token 永不复用，旧引用解析报「引用已失效」。
  // 计划文档文件同样不删（用户可能还要看），只是 `plan_path` 随行删除。
  retireTaskRef(db, id)
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
  return { task, deleted: { messages, notifications } }
}

/** L1 计划日。不动状态机、不唤醒队列：排期是「人看的计划」，不是派发信号。 */
export function setTaskPlannedAt(db, id, plannedAt, now = Date.now()) {
  const value = Number.isFinite(plannedAt) && plannedAt > 0 ? Math.trunc(plannedAt) : null
  const result = db.prepare('UPDATE tasks SET planned_at = ?, updated_at = ? WHERE id = ?').run(value, now, String(id))
  return Number(result.changes) > 0 ? getTask(db, id) : undefined
}

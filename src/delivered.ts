// delivered 两段式终态（D1）：子会话交付后停在「已交付待确认」（delivered），
// 由协调者 `task_message({ action: 'close' })`（或面板「确认交付」）确认，或超过 `deliveredTimeoutMinutes` 自动收成 done。
// done 仍是不可逆终态；delivered 是唯一允许「追问复用原会话」的收尾态。
//
// 为什么单独一个模块：确认有两条触发路径（工具层 / 面板）和一条兜底（超时 sweeper），
// 加上链式自动放行（交付钩子：有 waiting_dep 下游在等就放行）共四条，必须做**同一件事**（迁移 + 交接确认 + 审计消息 +
// 释放可写根 + goal 收口 + 检出清理 + 队列补位），否则会出现「工具确认了但检出没清理 / 下游不推进」的分叉。
// P2-3 交接契约 v1：四条路径各自传 `by`（coordinator / panel / timeout / chain），
// 落 `tasks.accepted_by` / `accepted_at` 并发一条 `task.handoff.confirmed` JSONL（见 src/handoff.js）。
import type { DatabaseSync } from 'node:sqlite'
import { addMessage, getTask, listTasks, setTaskAccepted, transition, type Task } from './ledger.ts'
import { statusLabel } from './state.ts'
// 链式自动放行（默认行为）：交付钩子要知道「有没有 waiting_dep 下游在等」——判据只读台账。
import { listWaitingDependents } from './deps.ts'
// S10'：close（确认交付）是终态动作，允许强清该任务的写域占位（owner token 只用于在途投递的 finally）。
import { isWriteHeld as defaultIsWriteHeld, releaseWriteHold as defaultReleaseWriteHold } from './write/hold.ts'
// 统一资源释放：确认交付是「delivered → done」，释放计划由 task/resources 的纯策略生成。
import { planRelease, sessionIdOf, type ResourceTask } from './task/resources.ts'
import { applyReleasePlan } from './task/commit.ts'
// P2-3 交接契约 v1：确认人/确认时间在这里落库，`task.handoff.confirmed` 也只在这里上报一次
// （幂等关闭走已 done 的 early return，不会再写第二条事件）。
import { acceptedByOf, emitHandoffConfirmed, type AcceptedBy } from './handoff.ts'
// P2-4（D6）：确认成功 → 可选反写官方 Team 板（只有任务显式关联了 `team_task_id` 才动）。
// 上报器是进程级 sink（index.js 接一次），没接 / 没关联 / 官方不可用时都是静默 no-op。
import { emitTeamBoardConfirm } from './team-board.ts'

// A8b：唯一的「释放哪个子会话」推导在 task/resources.ts（叶子层），这里转出保持既有导入路径可用。
export { sessionIdOf }

const errorTextOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** 日志口（与 createLogger 兼容的超集）。 */
export interface DeliveredLogger {
  log?: (event: string, fields?: Record<string, unknown>) => unknown
}

export interface ReleaseTaskSessionOptions {
  onError?: (error: unknown) => void
}

/**
 * A8a/A8b：唯一的子会话释放口径。
 * - 空 id（null/undefined/''）提前返回，**不调用** release（更严：真 dispatcher 上是 no-op，但 spy 可观测）；
 * - 释放异常一律吞掉；需要记 warning 的调用点传 `onError`。
 * @returns 是否真的发起了释放
 */
export function releaseTaskSession(
  target: string | ResourceTask | null | undefined,
  release: (id: string) => unknown = () => {},
  { onError }: ReleaseTaskSessionOptions = {},
): boolean {
  const id = sessionIdOf(target)
  if (id === null || id === undefined || id === '') return false
  try {
    release(id)
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

/** 交付后等确认的默认超时（分钟）；`config.deliveredTimeoutMinutes` 可覆盖（1–1440）。 */
export const DELIVERED_TIMEOUT_MINUTES = 60
/** 超时巡检间隔：一分钟一次足够（判据是分钟级），timer 不阻止进程退出。 */
const DELIVERED_SWEEP_INTERVAL_MS = 60_000
/** 关闭原因取值：协调者确认 / 超时自动完成 / 链式自动放行（写 tasks.close_reason，供审计与面板展示）。 */
export const CLOSE_REASONS = Object.freeze({
  coordinator: 'coordinator',
  timeout: 'timeout',
  // 链式自动放行（默认行为）：交付时仍有 waiting_dep 下游 → 自动确认完成。
  // 与 coordinator 区分是刻意的：台账不能写「协调者确认」而实际没人确认。
  chain: 'chain',
} as const)

/** 关闭原因（`tasks.close_reason` 的三个受控取值）。 */
export type CloseReason = (typeof CLOSE_REASONS)[keyof typeof CLOSE_REASONS]

const REASON_LABEL: Readonly<Record<CloseReason, string>> = Object.freeze({
  coordinator: '协调者确认',
  timeout: '超时自动完成',
  chain: '链式自动放行',
})

export const closeReasonLabel = (reason: unknown): string => {
  if (typeof reason === 'string' && Object.hasOwn(REASON_LABEL, reason)) return REASON_LABEL[reason as CloseReason]
  return typeof reason === 'string' && reason !== '' ? reason : '未知'
}

export interface FindExpiredDeliveredOptions {
  db: DatabaseSync
  now?: number
  timeoutMinutes?: unknown
}

/** 等待确认（delivered）里已超时的任务；只读，不写台账、不改状态。 */
export function findExpiredDelivered({
  db,
  now = Date.now(),
  timeoutMinutes = DELIVERED_TIMEOUT_MINUTES,
}: FindExpiredDeliveredOptions): Task[] {
  const minutes = typeof timeoutMinutes === 'number' && Number.isFinite(timeoutMinutes) && timeoutMinutes > 0
    ? Math.min(1440, Math.floor(timeoutMinutes))
    : DELIVERED_TIMEOUT_MINUTES
  const cutoff = now - minutes * 60_000
  return listTasks(db).filter(task => task.status === 'delivered'
    && typeof task.delivered_at === 'number'
    && Number.isFinite(task.delivered_at)
    && task.delivered_at <= cutoff)
}

/** `closeDelivered` 的返回值（判别联合：ok=false 时带原因，能带任务就带）。 */
export type CloseDeliveredResult =
  | { ok: true; task: Task; already: boolean }
  | { ok: false; reason: 'not-found' | 'not-delivered'; task?: Task }

export interface CloseDeliveredOptions {
  db: DatabaseSync
  taskId?: string | null
  reason?: string
  by?: AcceptedBy | string | null
  releaseSession?: (id: string | null) => unknown
  completeGoal?: (task: Task) => unknown
  releaseWriteHold?: (taskId: string | null) => unknown
  cleanupWorktree?: (task: Task) => unknown
  pump?: () => unknown
  logger?: DeliveredLogger
}

/**
 * 把一条 delivered 任务收成 done（协调者确认与超时共用）。
 *
 * 副作用顺序与 settlement 的终态收尾一致：先落库（迁移 + 交接确认 + 审计消息），再释放可写根 / 收口 goal /
 * 按档位清检出 / 唤醒队列。任何一步抛错都不能回滚已经落库的 done。
 */
export function closeDelivered({
  db,
  taskId,
  reason = CLOSE_REASONS.coordinator,
  by,
  releaseSession = () => {},
  completeGoal = () => {},
  releaseWriteHold = defaultReleaseWriteHold,
  cleanupWorktree = () => {},
  pump = () => {},
  logger,
}: CloseDeliveredOptions): CloseDeliveredResult {
  const log = (event: string, fields?: Record<string, unknown>): void => {
    try { logger?.log?.(event, fields) } catch { /* 日志失败不能回滚关闭 */ }
  }
  const acceptedBy = acceptedByOf(by, reason)
  const task = getTask(db, String(taskId ?? ''))
  if (task === undefined) return { ok: false, reason: 'not-found' }
  // 幂等：已经 done（并发确认、超时与手工确认撞车）按成功返回，不再迁移/不再写消息。
  if (task.status === 'done') return { ok: true, task, already: true }
  if (task.status !== 'delivered') return { ok: false, reason: 'not-delivered', task }
  let next: Task
  try {
    const moved = transition(db, task.id, 'done', { closeReason: reason })
    if (moved === undefined) throw new Error(`任务不存在：${task.id}`)
    next = moved
  } catch (error) {
    // 读到 delivered 之后状态被另一次确认/停止改掉：以最新状态为准，不重复收口。
    const latest = getTask(db, task.id)
    if (latest?.status === 'done') return { ok: true, task: latest, already: true }
    log('task.delivered.close-failed', { taskId: task.id, detail: { reason, error: errorTextOf(error) } })
    return { ok: false, reason: 'not-delivered', task: latest }
  }
  try {
    // 交接契约 v1：先落「谁确认、何时确认」，再写审计消息——两者失败都不能回滚已落库的 done。
    // P0-4：accepted_kind 区分「交付确认」与「计划批准」，这里恒为 delivery。
    const accepted = setTaskAccepted(db, task.id, { acceptedBy, kind: 'delivery' })
    if (accepted !== undefined) next = accepted
  } catch (error) {
    log('task.handoff.accept-failed', { taskId: task.id, detail: { acceptedBy, error: errorTextOf(error) } })
  }
  try {
    addMessage(db, task.id, {
      kind: 'close',
      rendered: `[确认] ${closeReasonLabel(reason)}：${statusLabel(next.status)}`,
      meta: { closeReason: reason, status: next.status, acceptedBy },
    })
  } catch (error) {
    log('task.delivered.message-failed', { taskId: task.id, detail: { error: errorTextOf(error) } })
  }
  const sessionId = sessionIdOf(next)
  // 终态收尾统一走释放计划（写占位 → 可写根 → goal complete → 检出清理）。
  // 顺序与旧实现一致，但每个资源各由策略决定，不再在这里手写四段 try/catch。
  applyReleasePlan(planRelease(next, 'done'), {
    // S10'：close（确认交付）是终态动作，允许无 token 强清该任务的写域占位（在途投递已随会话收口）。
    writeHold: op => releaseWriteHold(op.taskId),
    writeRoots: op => releaseSession(op.sessionId),
    goal: op => { if (op.action === 'complete') completeGoal(op.task as Task) },
    checkout: op => cleanupWorktree(op.task as Task),
  }, {
    onError: (error, op) => log('task.delivered.release-failed', {
      taskId: next.id,
      detail: { kind: op.kind, error: errorTextOf(error) },
    }),
  })
  try { pump() } catch { /* 队列补位失败不影响关闭 */ }
  log('task.delivered.closed', { taskId: next.id, sessionId: sessionId ?? null, detail: { reason, acceptedBy } })
  // 交接契约 v1：确认事件只在这里发一次（already 分支已提前返回，重复确认不会重复发）。
  try { emitHandoffConfirmed(next) } catch { /* 事件失败是旁路，不影响已落库的 done */ }
  // P2-4（D6）：反写官方 Team 板（CAS，只对显式关联的任务；失败只 warn，不回滚本地 done）。
  // 把 `acceptedBy` 一并交出去：**超时自动完成不是人的确认**，sweeper 那条路只记 skip、不反写官方板。
  // 放在最后：本地状态已经落库，反写再怎么样都只是「官方板上多一次提醒」。
  try { emitTeamBoardConfirm(next, { acceptedBy }) } catch { /* 反写是旁路，绝不能影响已落库的 done */ }
  return { ok: true, task: next, already: false }
}

/**
 * 链式自动放行（2026-12-05 起是默认行为；`task_create.chain:'auto'` 保留为兼容参数，不再影响结果）。
 *
 * 语义只有一条：**任务交付（落 delivered）时，若台账里还有 `waiting_dep` 的下游依赖它，
 * 就立刻复用 `closeDelivered` 收成 done**。没有下游 → 一个字节都不变（仍等确认）。
 *
 * 为什么做成独立函数而不是给 `closeDelivered` 加分支：`closeDelivered` 是「确认」侧的唯一入口
 * （工具 / 面板 / 超时 / 链式自动放行四条路径），加分支等于让确认动作自己判断要不要确认；这里把判据放在**交付侧**，
 * 只在落 delivered 的两处（settlement 的 completed 分支、task_report 的 done 分支）调用。
 */
export const CHAIN_AUTO = 'auto'

/** 自动放行门控结果（纯判定结果）。 */
export interface ChainAutoGate {
  ok: boolean
  reason?: 'artifacts-incomplete' | 'not-delivered' | 'no-waiting-dependent'
  waiting: string[]
}

/**
 * 自动放行门控（纯读，不写库）。判据只看**客观事实**：产物阶段完整 / 已交付 / 仍有下游在等——
 * `brief.chain` 不参与（`chain:'auto'` 保留为兼容参数，传不传结果一样）。
 */
export function chainAutoGate(db: DatabaseSync, task: Task | null | undefined): ChainAutoGate {
  if (task?.artifact_stage?.mode !== 'git' && task?.artifact_stage?.complete === false) return { ok: false, reason: 'artifacts-incomplete', waiting: [] }
  if (task?.status !== 'delivered') return { ok: false, reason: 'not-delivered', waiting: [] }
  const waiting = listWaitingDependents(db, task.id)
  if (waiting.length === 0) return { ok: false, reason: 'no-waiting-dependent', waiting }
  return { ok: true, waiting }
}

export interface AutoCloseChainOptions {
  db: DatabaseSync
  task?: Task | null
  taskId?: string | null
  releaseSession?: (id: string | null) => unknown
  completeGoal?: (task: Task) => unknown
  releaseWriteHold?: (taskId: string | null) => unknown
  cleanupWorktree?: (task: Task) => unknown
  pump?: () => unknown
  logger?: DeliveredLogger
}

/** `autoCloseChainDelivered` 的返回值。 */
export interface AutoCloseChainResult {
  closed: boolean
  gate: ChainAutoGate
  outcome?: CloseDeliveredResult
  task: Task | undefined
}

/**
 * 交付（落 delivered）后有下游在等是否要立刻放行；要就复用 `closeDelivered` 收成 done。
 *
 * 调用方（settlement / task_report）在**交付落库之后、发通知之前**调用；幂等由 `closeDelivered` 保证：
 * 已经 done → `already:true`（`closed:false`），并发/重复事件不会二次写 `accepted_*`、不会二次晋升。
 * 下游晋升不在这里另调 `promoteDependents`——`closeDelivered` 的 `pump()` 就是 `queue.pump()`，
 * 它开头就做晋升并入队（同一套唯一路径）。
 */
export function autoCloseChainDelivered({
  db,
  task,
  taskId,
  releaseSession = () => {},
  completeGoal = () => {},
  releaseWriteHold = defaultReleaseWriteHold,
  cleanupWorktree = () => {},
  pump = () => {},
  logger,
}: AutoCloseChainOptions): AutoCloseChainResult {
  const log = (event: string, fields?: Record<string, unknown>): void => {
    try { logger?.log?.(event, fields) } catch { /* 日志失败不影响已落库的交付 */ }
  }
  const current = task ?? getTask(db, String(taskId ?? ''))
  const gate = chainAutoGate(db, current)
  if (gate.ok !== true) return { closed: false, gate, task: current }
  if (current === undefined) return { closed: false, gate, task: current }
  let outcome: CloseDeliveredResult
  try {
    outcome = closeDelivered({
      db,
      taskId: current.id,
      reason: CLOSE_REASONS.chain,
      by: 'chain',
      releaseSession,
      completeGoal,
      releaseWriteHold,
      cleanupWorktree,
      pump,
      logger,
    })
  } catch (error) {
    // 自动放行失败不能回滚已落库的 delivered：任务照旧停在「已交付待确认」，等确认/超时兜底。
    log('task.chain.auto-close-failed', { taskId: current.id, detail: { error: errorTextOf(error) } })
    return { closed: false, gate, task: current }
  }
  const closed = outcome.ok === true && outcome.already !== true
  if (closed) {
    log('task.chain.auto-close', {
      taskId: current.id,
      detail: { waiting: gate.waiting.length, acceptedBy: 'chain', closeReason: CLOSE_REASONS.chain },
    })
  }
  return { closed, gate, outcome, task: outcome.ok === true ? outcome.task : (outcome.task ?? current) }
}

/** 超时巡检的返回值。 */
export interface DeliveredSweepResult {
  checked: number
  closed: string[]
  skipped?: 'error'
}

export interface CreateDeliveredSweeperOptions {
  db: DatabaseSync
  config?: { deliveredTimeoutMinutes?: number }
  logger?: DeliveredLogger
  releaseSession?: (id: string | null) => unknown
  completeGoal?: (task: Task) => unknown
  releaseWriteHold?: (taskId: string | null) => unknown
  cleanupWorktree?: (task: Task) => unknown
  pump?: () => unknown
  // 投递在途的唯一判据就是写域占位（追问/续跑/批准在 guard 与真正投递之间占住目标）。
  isWriteHeld?: (taskId: string) => boolean
  now?: () => number
  intervalMs?: number
  onWarn?: (message: string) => void
}

export interface DeliveredSweeper {
  start: () => () => void
  stop: () => void
  sweep: () => DeliveredSweepResult
  timeoutMinutes: () => number
}

/**
 * 超时 sweeper：每分钟扫一次 delivered，超过阈值自动 done；启动时先扫一次（覆盖进程重启期间过期的）。
 */
export function createDeliveredSweeper({
  db,
  config = {},
  logger,
  releaseSession,
  completeGoal,
  releaseWriteHold,
  cleanupWorktree,
  pump,
  isWriteHeld = defaultIsWriteHeld,
  now = () => Date.now(),
  intervalMs = DELIVERED_SWEEP_INTERVAL_MS,
  onWarn = () => {},
}: CreateDeliveredSweeperOptions): DeliveredSweeper {
  const timeoutMinutes = config.deliveredTimeoutMinutes ?? DELIVERED_TIMEOUT_MINUTES
  let timer: ReturnType<typeof setInterval> | null = null
  const sweep = (): DeliveredSweepResult => {
    let expired: Task[]
    try {
      expired = findExpiredDelivered({ db, now: now(), timeoutMinutes })
    } catch (error) {
      onWarn(`dsh-orchestrator: 交付确认超时巡检失败：${errorTextOf(error)}`)
      return { checked: 0, closed: [], skipped: 'error' }
    }
    const closed: string[] = []
    for (const task of expired) {
      // 投递在途（追问 / 续跑正 await send）时不收终态：closeDelivered 会无 token 强清占位，
      // 于是台账 done 而子会话还在写、同目录还能再建任务。等这一轮投递落地，下一轮巡检再收
      // （hold TTL 120s + 30s 心跳，最多延后两分钟左右）。
      if (isWriteHeld(task.id)) continue
      const result = closeDelivered({
        db, taskId: task.id, reason: CLOSE_REASONS.timeout, by: 'timeout',
        releaseSession, completeGoal, releaseWriteHold, cleanupWorktree, pump, logger,
      })
      if (result.ok === true && result.already !== true) closed.push(result.task.id)
    }
    return { checked: expired.length, closed }
  }
  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  const start = (): (() => void) => {
    if (timer !== null) return stop
    sweep()
    timer = setInterval(sweep, intervalMs)
    timer.unref?.()
    return stop
  }
  return { start, stop, sweep, timeoutMinutes: () => timeoutMinutes }
}

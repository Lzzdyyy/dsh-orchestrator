// 追问 / 续跑 / 停止 / 重派 / 批准 / 确认的共同管线：面板动作与 task_message 工具调用同一实现。
// 台账写序（借条先落 → 占位 → 投递 → 失败先标借条再出回执）与写域判定/占位锁语义保持原样。
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { errorMessage } from '../../kernel/src/util.ts'
import { assertNever } from '../../kernel/src/result.ts'
import { WRITE_DOMAIN_DENIED } from '../../kernel/src/action-errors.ts'
import { errorCodeOf } from '../../kernel/src/cause.ts'
import { canTransition } from '../../kernel/src/state.ts'
import { isUnreachable } from '../../kernel/src/unreachable.ts'
import {
  addMessage, clearTaskQuestion, createTask, getTask, incrementAttempts, markReportExpected,
  setMessageDelivery, setTaskError, touchTask, transition,
} from '../../runtime-core/src/ledger.ts'
import type { Task } from '../../runtime-core/src/ledger.ts'
import { compactMessage } from '../../runtime-core/src/message-body.ts'
import { normalizeMessageId } from '../../runtime-task/src/dispatch.ts'
import type { SendOptions } from '../../runtime-task/src/dispatch.ts'
import { planRelease } from '../../runtime-task/src/task/resources.ts'
import { applyReleasePlan } from '../../runtime-task/src/task/commit.ts'
import { dispatchReadOnly, needsPlanWriteSwitch, planPhaseMode } from '../../runtime-agents/src/plan-mode.ts'
import { objectiveForMessage } from '../../runtime-agents/src/goal.ts'
import { releaseTaskSession } from '../../runtime-flow/src/delivered.ts'
import { planRetry, retryTaskPayload, writeRetryBrief } from '../../runtime-task/src/task/actions.ts'
import type { RetryReady } from '../../runtime-task/src/task/actions.ts'
import { taskTargetDir } from '../../runtime-task/src/write/guard.ts'
import { releaseWriteHold, withWriteHold } from '../../runtime-task/src/write/hold.ts'
import { stopIsIdempotent } from './panel-gates.ts'
import { RESUME_STATUS } from './shared.ts'



/** 派发器的最小结构面（面板与工具共用同一实例）。 */
export interface FollowupDispatcher {
  send(target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: string | undefined, access: string | undefined, options?: SendOptions): Promise<unknown>
  sendReliable?: (target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: string | undefined, access: string | undefined, options?: SendOptions) => Promise<unknown>
  stop(target: string, taskId?: string, coordinatorSession?: string): Promise<unknown>
  releaseWritableRoots?: (taskId: string) => unknown
}

/** 共同管线的装配端口（面板 / 工具各自注入自己的队列、日志与资源清理）。 */
export interface FollowupPorts {
  db: DatabaseSync
  dispatcher: FollowupDispatcher
  queue: {
    remove(taskId: string): unknown
    pump(): unknown
    enqueueAndPump(taskId: string): Promise<{ task?: Task; position: number }>
  }
  goalBridge?: { clear?(taskId: unknown, sessionId: unknown): unknown }
  cleanupWorktree?: (task?: Task) => unknown
  log: (event: string, fields?: Record<string, unknown>) => void
}

/** 工具动作通道（判别联合；每个变体只带自己的载荷）。 */
export type FollowupChannel =
  | { kind: 'message'; body: string }
  | { kind: 'approve' }
  | { kind: 'resume'; body: string }
  | { kind: 'stop' }
  | { kind: 'retry' }
  | { kind: 'close' }

/** 通道处理器：每个变体一个小函数，dispatch 处穷尽匹配。 */
export interface FollowupHandlers<R> {
  message(channel: Extract<FollowupChannel, { kind: 'message' }>): R
  approve(channel: Extract<FollowupChannel, { kind: 'approve' }>): R
  resume(channel: Extract<FollowupChannel, { kind: 'resume' }>): R
  stop(channel: Extract<FollowupChannel, { kind: 'stop' }>): R
  retry(channel: Extract<FollowupChannel, { kind: 'retry' }>): R
  close(channel: Extract<FollowupChannel, { kind: 'close' }>): R
}

/** `action` 字符串 → 通道（未知 action 由调用方回可读提示）。 */
export function channelOf(action: unknown, body: unknown): FollowupChannel | null {
  const name = typeof action === 'string' ? action.trim() : ''
  const text = typeof body === 'string' ? body : ''
  switch (name) {
    case '': case 'message': return { kind: 'message', body: text }
    case 'approve': return { kind: 'approve' }
    case 'resume': return { kind: 'resume', body: text }
    case 'stop': return { kind: 'stop' }
    case 'retry': return { kind: 'retry' }
    case 'close': return { kind: 'close' }
    default: return null
  }
}

export function runFollowup<R>(channel: FollowupChannel, handlers: FollowupHandlers<R>): R {
  switch (channel.kind) {
    case 'message': return handlers.message(channel)
    case 'approve': return handlers.approve(channel)
    case 'resume': return handlers.resume(channel)
    case 'stop': return handlers.stop(channel)
    case 'retry': return handlers.retry(channel)
    case 'close': return handlers.close(channel)
    default: return assertNever(channel)
  }
}

/** 资源收尾：终态时按同一份策略释放写根 / goal / 占位 / 检出（单个端口失败不阻断其余）。 */
const releaseResourcesOf = (ports: FollowupPorts) => (task: Task, to: string): void => {
  applyReleasePlan(planRelease(task, to), {
    // S10'：终态收尾允许无 token 强清该任务的写域占位。
    writeHold: op => releaseWriteHold(op.taskId),
    writeRoots: op => releaseTaskSession(op.sessionId, id => ports.dispatcher.releaseWritableRoots?.(id)),
    goal: op => { if (op.action === 'clear') void ports.goalBridge?.clear?.(op.task.id, op.task.session_id) },
    checkout: op => ports.cleanupWorktree?.(op.task as Task),
  }, {
    onError: (error, op) => ports.log('followup.release.failed', {
      taskId: task.id,
      detail: { kind: op.kind, error: errorMessage(error) },
    }),
  })
}

/** 投递载荷：借条行已由调用方先落，这里只做「占位 → 投递 → 失败记账」。 */
export interface DeliveryInput {
  task: Task
  body: string
  seq: number
  attemptKey: string
  planApproved: boolean
  signal?: AbortSignal
  holdToken: string
  failurePrefix: string
  holdReleaseEvent: string
}

/** 新增借条行（追问 / 续跑各自带 kind 与附加 meta），返回 seq。 */
export const registerFollowup = (
  db: DatabaseSync,
  task: Task,
  { kind, body, extraMeta }: { kind: 'followup' | 'resume'; body: string; extraMeta?: Record<string, unknown> },
): number => {
  const compact = compactMessage(kind, body)
  return addMessage(db, task.id, { kind, rendered: compact.rendered, meta: { ...(compact.meta ?? {}), delivery: 'pending', ...extraMeta } })
}

export type DeliveryOutcome =
  | { ok: true; messageId: string | undefined }
  | { ok: false; error: unknown; reason: string }

/** 占住写域 → 投递 → 失败先标借条并补 delivery_failed 行 → 释放占位（finally，只放自己那一条）。 */
export async function deliverFollowup(ports: FollowupPorts, input: DeliveryInput): Promise<DeliveryOutcome> {
  const { db, dispatcher, log } = ports
  const { task, body, seq, attemptKey, planApproved, signal, holdToken, failurePrefix, holdReleaseEvent } = input
  const releaseHold = withWriteHold({
    taskId: task.id,
    ownerToken: holdToken,
    targetDir: taskTargetDir(task),
    writeScopes: task.write_scopes,
    checkoutPath: task.worktree_path,
    onReleaseError: error => log(holdReleaseEvent, { taskId: task.id, detail: { error: errorMessage(error) } }),
  }, () => releaseWriteHold(task.id, holdToken))
  try {
    const sendArgs: [string, string, AbortSignal | undefined, string | undefined, string, boolean, string, string | undefined, SendOptions] = [
      task.target as string, body, signal, taskTargetDir(task) || undefined, task.id,
      dispatchReadOnly(task), objectiveForMessage(task.goal, body),
      task.access === 'full' ? 'full' : undefined,
      { planApproved, planPhase: planPhaseMode(task), attemptKey, coordinatorSession: task.coordinator_session },
    ]
    const sent = typeof dispatcher.sendReliable === 'function'
      ? await dispatcher.sendReliable(...sendArgs)
      : await dispatcher.send(...sendArgs)
    return { ok: true, messageId: normalizeMessageId(sent) }
  } catch (error) {
    const reason = errorMessage(error)
    setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
    addMessage(db, task.id, { kind: 'delivery_failed', rendered: `${failurePrefix} ${reason}` })
    return { ok: false, error, reason }
  } finally {
    releaseHold()
  }
}

/** 投递后的记账（消息已是事实，任何异常都向上抛给调用方只记日志，绝不改成「投递失败」）。 */
export function commitFollowup(
  ports: FollowupPorts,
  { task, seq, messageId, deliveryMeta, forceRunning }: {
    task: Task
    seq: number
    messageId: string | undefined
    deliveryMeta?: Record<string, unknown>
    forceRunning?: boolean
  },
): { wasWaiting: boolean; wasDelivered: boolean } {
  const { db, log } = ports
  setMessageDelivery(db, task.id, seq, 'delivered', { messageId: messageId ?? null, ...deliveryMeta })
  touchTask(db, task.id)
  markReportExpected(db, task.id)
  const current = getTask(db, task.id)
  if (current === undefined) throw new Error('任务不存在')
  if (current.status === 'done') {
    log('task.followup.closed-before-send', {
      taskId: task.id,
      sessionId: task.session_id,
      detail: { closeReason: current.close_reason },
    })
  }
  const waitingUser = current.status === 'waiting_user'
  const waitingAuth = current.status === 'waiting_auth'
  const wasWaiting = waitingUser || waitingAuth
  const wasDelivered = current.status === 'delivered'
  if (forceRunning === true) transition(db, task.id, 'running', { error: null, lastStopReason: null, closeReason: null })
  else if (RESUME_STATUS.has(current.status)) transition(db, task.id, 'running', { error: null })
  clearTaskQuestion(db, task.id)
  incrementAttempts(db, task.id)
  return { wasWaiting, wasDelivered }
}

/** 投递失败的处置分类：写域竞态 / 协调者离线 / 不可达 / 保持原状态 / 转等人 / 失败。 */
export type FailureDisposition = 'write-conflict' | 'coordinator-offline' | 'unreachable' | 'kept' | 'waiting' | 'failed'

/** 按既有纪律处置投递失败（消息未发出）；返回分类供入口映射可读回执。 */
export function settleDeliveryFailure(
  ports: FollowupPorts,
  task: Task,
  { error, reason }: { error: unknown; reason: string },
): FailureDisposition {
  const { db } = ports
  const code = errorCodeOf(error)
  if (code === WRITE_DOMAIN_DENIED) return 'write-conflict'
  if (code === 'COORDINATOR_OFFLINE') return 'coordinator-offline'
  const releaseResources = releaseResourcesOf(ports)
  const current = getTask(db, task.id)
  if (current === undefined) return 'failed'
  if (isUnreachable(error) && canTransition(current.status, 'orphaned')) {
    ports.log('task.orphaned', { taskId: task.id, sessionId: task.session_id, detail: { reason } })
    transition(db, task.id, 'orphaned', { error: `子会话不可达：${reason}` })
    releaseResources(task, 'orphaned')
    return 'unreachable'
  }
  const kept = current.status === 'waiting_user'
    ? true
    : current.status === 'delivered'
  if (kept) {
    setTaskError(db, task.id, reason)
    return 'kept'
  }
  if (canTransition(current.status, 'waiting_user')) {
    transition(db, task.id, 'waiting_user', { error: reason })
    return 'waiting'
  }
  transition(db, task.id, 'failed', { error: reason })
  releaseResources(task, 'failed')
  return 'failed'
}

export interface StopOutcome {
  ok: boolean
  taskId: string
  status: string
  already: boolean
  queued: boolean
  warnings: Array<{ code: string; error: string }>
}

/** 停止核心（面板 stop 与 task_message(action:'stop') 共用）：幂等判定由调用方先做。 */
export async function stopTask(ports: FollowupPorts, task: Task): Promise<StopOutcome> {
  const { db, dispatcher, queue, log } = ports
  const warnings: Array<{ code: string; error: string }> = []
  const warn = (code: string, error: unknown): string => {
    const reason = errorMessage(error)
    warnings.push({ code, error: reason })
    return reason
  }
  if (stopIsIdempotent(task)) return { ok: true, taskId: task.id, status: task.status, already: true, queued: false, warnings }
  const queued = task.status === 'pending' || task.status === 'waiting_dep'
  if (!queued && task.target !== null && task.target !== undefined) {
    try { await dispatcher.stop(task.target, task.id, task.coordinator_session) } catch (error) {
      log('task.stop.failed', { taskId: task.id, detail: { error: warn('STOP_DISPATCH_FAILED', error) } })
      void ports.goalBridge?.clear?.(task.id, task.target)
    }
  }
  try { queue.remove(task.id) } catch (error) {
    log('task.stop.queue.failed', { taskId: task.id, detail: { error: warn('STOP_QUEUE_FAILED', error) } })
  }
  try {
    transition(db, task.id, 'cancelled')
  } catch (error) {
    const latest = getTask(db, task.id)
    if (latest?.status === 'cancelled') {
      return { ok: true, taskId: task.id, status: 'cancelled', already: true, queued, warnings }
    }
    return { ok: false, taskId: task.id, status: task.status, already: false, queued, warnings: [...warnings, { code: 'STOP_FAILED', error: errorMessage(error) }] }
  }
  releaseTaskSession(task, id => ports.dispatcher.releaseWritableRoots?.(id), {
    onError: error => log('task.stop.release.failed', { taskId: task.id, detail: { error: warn('STOP_RELEASE_FAILED', error) } }),
  })
  // S10'：stop 是终态动作，允许无 token 强清该任务的全部占位。
  releaseWriteHold(task.id)
  try { ports.cleanupWorktree?.(getTask(db, task.id) ?? task) } catch (error) {
    log('task.stop.cleanup.failed', { taskId: task.id, detail: { error: warn('STOP_CLEANUP_FAILED', error) } })
  }
  log('task.stop', { taskId: task.id })
  try { queue.pump() } catch (error) {
    log('task.stop.pump.failed', { taskId: task.id, detail: { error: warn('STOP_QUEUE_FAILED', error) } })
  }
  return { ok: true, taskId: task.id, status: 'cancelled', already: false, queued, warnings }
}

/** 重派判定 / 建任务 / 入队的结果（入口各自映射回执文案）。 */
export type RetryOutcome =
  | { kind: 'rejected'; code: string; fields: Record<string, unknown>; log?: Record<string, unknown> }
  | { kind: 'existing'; task: Task }
  | { kind: 'created'; task: Task }
  | { kind: 'unavailable'; task: Task; reason: string }
  | { kind: 'failed'; task: Task; reason: string }

export interface RetryInput {
  task: Task
  mode: string | undefined
  defaultDir: string | undefined
  labelFor: (task: Task) => string
  statusLabelOf: (status: string) => string
  live?: boolean
  artifactRoot: string | undefined
  coordinatorSession: string | undefined
  eventPrefix: string
}

/** 重派核心：planRetry → createTask/brief → 入队（失败如实返回，由入口决定错误形状）。 */
export async function retryTask(ports: FollowupPorts, input: RetryInput): Promise<RetryOutcome> {
  const { db, queue, log } = ports
  const { task, mode, defaultDir, labelFor, statusLabelOf, live, artifactRoot, coordinatorSession, eventPrefix } = input
  const plan = planRetry({
    db, task, mode, defaultDir, labelFor, statusLabelOf,
    ...(live === undefined ? {} : { live }),
  })
  if (plan.ok !== true) {
    if (plan.log !== undefined) log(`${eventPrefix}.retry.rejected`, { taskId: task.id, detail: plan.log })
    return { kind: 'rejected', code: plan.code, fields: plan.fields, ...(plan.log === undefined ? {} : { log: plan.log }) }
  }
  if ('existing' in plan) return { kind: 'existing', task: plan.existing }
  const ready = plan as RetryReady
  if (ready.note !== '') {
    log(`${eventPrefix}.retry.concurrent-write`, {
      taskId: task.id,
      detail: { mode: ready.mode, targetDir: ready.retryTarget ?? null },
    })
  }
  void ports.goalBridge?.clear?.(task.id, task.session_id)
  const created = createTask(db, retryTaskPayload({ task, plan: ready, artifactRoot, coordinatorSession }))
  if (created === undefined) return { kind: 'failed', task, reason: '创建任务失败' }
  writeRetryBrief(db, created)
  log(`${eventPrefix}.retry`, { taskId: created.id, detail: { retryOf: task.id, status: created.status } })
  if (live === false) {
    const reason = '主会话不可用：先打开主会话再重派。'
    log(`${eventPrefix}.spawn.failed`, { taskId: created.id, detail: { error: reason, retryOf: task.id } })
    transition(db, created.id, 'failed', { error: reason })
    return { kind: 'unavailable', task: created, reason }
  }
  if (created.status === 'waiting_dep') return { kind: 'created', task: created }
  let outcome
  try {
    outcome = await queue.enqueueAndPump(created.id)
  } catch (error) {
    return { kind: 'failed', task: created, reason: errorMessage(error) }
  }
  const result = outcome.task ?? created
  if (result.status === 'failed') {
    try { ports.cleanupWorktree?.(result) } catch { /* 清理失败只影响磁盘 */ }
    // S10'：派发失败的终态任务允许无 token 强清占位。
    try { releaseWriteHold(created.id) } catch { /* ignore */ }
    return { kind: 'failed', task: result, reason: result.error ?? '子会话创建失败' }
  }
  return { kind: 'created', task: result }
}

/** 每条借条行的投递幂等键（追问 / 续跑同形）。 */
export const attemptKeyOf = (kind: 'followup' | 'resume', taskId: string, seq: number): string =>
  `${kind}:${taskId}:${seq}`

/** 写域占位 owner token（面板用 requestId、工具用 callId，缺失回落随机串）。 */
export const holdTokenOf = (prefix: 'panel' | 'tool', id: unknown): string =>
  `${prefix}:${typeof id === 'string' && id !== '' ? id : randomUUID()}`


// `task_message`：子任务动作统一入口（message / approve / resume / stop / retry / close）。
//
// 六个 action 的业务实现一字未改，只是从 src/tools.ts 的 createTools 闭包搬进本文件的工厂作用域：
// 入口仍按 action 分派（见文件末尾的 wrap），本文件独占这六个动作的实现与投递 helper。

import { errorMessage } from '../../../kernel/src/util.ts'
import { toolFailure, WRITE_DOMAIN_DENIED } from '../../../kernel/src/action-errors.ts'
import { errorCodeOf } from '../../../kernel/src/cause.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { ensureArtifactDirectory } from '../../../runtime-core/src/artifact/store.ts'
import { CHANGE_REVIEW_FIELDS, DELIVERY_LINES, PLAN_MESSAGE_NOTES } from '../../../kernel/src/copy.ts'
import { CLOSE_REASONS, closeDelivered, closeReasonLabel, releaseTaskSession as releaseSessionOf } from '../../../runtime-flow/src/delivered.ts'
import { countTaskMessages, lastSentMessageId, setPlanState } from '../../../runtime-core/src/ledger.ts'
import { followupGate, stopIsIdempotent } from '../../../surfaces-core/src/panel-gates.ts'
import {
  attemptKeyOf, channelOf, commitFollowup, deliverFollowup, holdTokenOf, registerFollowup,
  retryTask as retryAction, runFollowup, settleDeliveryFailure, stopTask as stopAction,
} from '../../../surfaces-core/src/followup.ts'
import type { FollowupPorts } from '../../../surfaces-core/src/followup.ts'
import { approvalNote, isPlanTask, needsPlanWriteSwitch, planApproveGate, planStateOf, PLAN_STATE_LABEL, recordApproval } from '../../../runtime-agents/src/plan-mode.ts'
import { RESUME_HISTORY_THRESHOLD, resumeGate, resumePrompt } from '../../../runtime-flow/src/resume.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { TASK_REF_UNKNOWN } from '../../../kernel/src/task/ref.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolArgs, ToolDefinition, ToolExecContext } from '../../../kernel/src/tool-kit.ts'
import { decideFollowup, decideRegrant } from '../../../runtime-task/src/write/gate.ts'
import type { RegrantVerdict } from '../../../runtime-task/src/write/guard.ts'
import { taskTargetDir } from '../../../runtime-task/src/write/guard.ts'
// 统一资源释放：追问失败 / 子会话不可达落到终态时，按状态策略释放写根、goal、占位与检出。
import { isUnreachable } from '../../../kernel/src/unreachable.ts'
import { TERMINAL_STATUS, labelOf } from '../../../surfaces-core/src/shared.ts'
import type { FoundTask, LogFields, ToolDeps } from './deps.ts'
import type { Task } from '../../../runtime-core/src/ledger.ts'

const MESSAGE_ACTIONS = ['message', 'approve', 'resume', 'stop', 'retry', 'close']

/** `followupGate` / `resumeGate` 的结果形状（两套门控共用 `ok` + 原因）。 */
interface GateResult {
  ok: boolean
  reason?: string | null
  warn?: string | null
  history?: number
  [key: string]: unknown
}

/** 追问/续跑前置链的入参。 */
interface DeliveryPrologueInput {
  task: Task
  exec: ToolExecContext
  gate: () => GateResult
  gateFailure: (gate: GateResult) => string
  guard: () => RegrantVerdict
  rejectedEvent: string
  concurrentEvent: string
  code: string
}

type DeliveryPrologueResult =
  | { ok: false; message: string }
  | { ok: true; gate: GateResult; verdict: RegrantVerdict }

/** `error?.code` 的收窄版（错误码由派发层给出）。 */
export function createTaskMessageTool(deps: ToolDeps): ToolDefinition {
  const {
    db, dispatcher, queue, config, goalBridge, cleanupWorktree, findTaskInput, labelFor, log,
    workspaceRoot, defaultDir, status, invalidHint, attributorOf, requireMain, unbound, UNBOUND_HINT,
  } = deps

  // 追问 / 续跑 / 停止 / 重派与面板动作共用同一条管线（台账写序与占位锁同源）。
  const ports: FollowupPorts = { db, dispatcher, queue, goalBridge, cleanupWorktree, log }
  const releaseSession = (task: Task | string | null | undefined) => releaseSessionOf(task, (id?: string) => {
    if (id !== undefined) dispatcher.releaseWritableRoots?.(id)
  })

  // 六个 action 的统一前置（唯一顺序：协调者闸门 → 主会话未打开 → 解析任务引用）。
  const mainTaskOf = (exec: ToolExecContext, rawTaskId: unknown): Task | string => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found: FoundTask = findTaskInput(rawTaskId)
    return found.ok === true ? found.task : found.message
  }

  // 追问与续跑共用的前置链（**唯一顺序**：落产物目录 → 门控 → 写域判定 → 拒绝回执 / 并发审计）。
  // 两条路的判据与文案本就不同（followupGate+decideFollowup / resumeGate+decideRegrant，错误码与事件名也不同），
  // 所以判据与「门控为什么不通过」的映射由调用方注入；这里只收口**顺序**与回执/审计的形状。
  // 门控是纯读，调用方早算晚算同一个结果；判定结果原样回传（续跑后面还要用 gate.warn、追问要用 note）。
  const deliveryPrologue = ({ task, exec, gate, gateFailure, guard, rejectedEvent, concurrentEvent, code }: DeliveryPrologueInput): DeliveryPrologueResult => {
    ensureArtifactDirectory(db, task, workspaceRoot())
    const gateResult = gate()
    if (gateResult.ok !== true) return { ok: false, message: gateFailure(gateResult) }
    const verdict = guard()
    const detail = {
      mode: verdict.mode,
      targetDir: task.target_dir ?? null,
      conflicts: [...verdict.targetConflicts, ...verdict.scopeConflicts, ...verdict.checkoutConflicts].map(({ task: item }) => item.id),
      callId: exec?.callId,
    }
    if (verdict.action === 'reject') {
      log(rejectedEvent, { taskId: task.id, sessionId: task.session_id, detail })
      return { ok: false, message: toolFailure(code, { label: labelFor(task), reason: verdict.text }) }
    }
    if (verdict.note !== '') log(concurrentEvent, { taskId: task.id, sessionId: task.session_id, detail })
    return { ok: true, gate: gateResult, verdict }
  }

  // 追加消息：门控 → 写域判定 → 借条先落 → 占位投递 → 失败先标借条再出回执（与面板 message 同一条管线）。
  const messageTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const task = mainTaskOf(exec, args.task_id)
    if (typeof task === 'string') return task
    if (task.delivery_pending) return '交付收集中，暂不能追加；请等回合结束。'
    const pre = deliveryPrologue({
      task,
      exec,
      gate: () => followupGate(task),
      gateFailure: gate => {
        if (gate.reason === 'waiting_dep') {
          return toolFailure('MESSAGE_WAITING_DEP', { label: labelFor(task), depends: task.depends_on.join('、') })
        }
        if (gate.reason === 'queued') {
          return toolFailure('MESSAGE_QUEUED', { label: labelFor(task), ahead: Math.max(queue.position(task.id) - 1, 0) })
        }
        if (gate.reason === 'failed' || gate.reason === 'not_followable') {
          return toolFailure('MESSAGE_NOT_FOLLOWABLE', { label: labelFor(task), statusLabel: labelOf(task.status) })
        }
        if (gate.reason === 'ended') {
          return toolFailure('MESSAGE_TASK_ENDED', { label: labelFor(task), statusLabel: labelOf(task.status) })
        }
        return toolFailure('MESSAGE_NO_SESSION', { label: labelFor(task) })
      },
      guard: () => decideFollowup({ db, task, mode: config?.sameDirGuard, fallbackTarget: defaultDir() }),
      rejectedEvent: 'task.followup.rejected',
      concurrentEvent: 'task.followup.concurrent-write',
      code: 'MESSAGE_WRITE_CONFLICT',
    })
    if (pre.ok !== true) return pre.message
    const followupGuard = pre.verdict
    const message = typeof args.message === 'string' ? args.message : ''
    const seq = registerFollowup(db, task, { kind: 'followup', body: message })
    const delivery = await deliverFollowup(ports, {
      task,
      body: message,
      seq,
      attemptKey: attemptKeyOf('followup', task.id, seq),
      planApproved: needsPlanWriteSwitch(task),
      signal: exec?.signal,
      holdToken: holdTokenOf('tool', exec?.callId),
      failurePrefix: '[投递失败]',
      holdReleaseEvent: 'task.followup.hold-release-failed',
    })
    if (!delivery.ok) return messageFailureOf(task, delivery, exec)
    try {
      const { wasWaiting, wasDelivered } = commitFollowup(ports, { task, seq, messageId: delivery.messageId })
      // P0-4：计划任务上的普通 message 只记讨论/修订，不改 approved（批准只走 action:'approve'）。
      let planNote = ''
      if (isPlanTask(task)) {
        const planState = planStateOf(task)
        if (planState === 'planning') {
          planNote = `\n${PLAN_MESSAGE_NOTES.discussion}`
        } else if (planState === 'waiting_user' || planState === 'revising') {
          // 投递成功 = 用户要求调整：转「修订中」，子会话仍在只读里改计划。
          setPlanState(db, task.id, 'revising')
          log('task.plan.revising', { taskId: task.id, sessionId: task.target ?? null, detail: { from: planState } })
          planNote = `\n${PLAN_MESSAGE_NOTES.revising}`
        }
      }
      // 只读任务的「等你确认」/「待确认」续派：沙箱仍是 read-only（契约如此）。
      const readOnlyNote = (wasWaiting || wasDelivered) && task.read_only === true && isPlanTask(task) !== true
        ? '\n注意：该任务是只读任务（sandbox:"readonly"），续派后子会话仍是 read-only 沙箱、写操作会被拒。'
          + '要落地执行请二选一：①新派一个可写任务（不要依赖本任务续派）；②下次用 gate:"plan" 计划任务，用 action:"approve" 批准后同一会话会切回可写。'
        : ''
      const deliveredNote = wasDelivered
        ? `\n该任务此前是「${DELIVERY_LINES.state}」，已回到进行中并在同一子会话继续；`
          + `完成后会再次落「${DELIVERY_LINES.state}」，等你/用户确认或${DELIVERY_LINES.timeout}。`
          + (task.read_only === true ? '' : '\n交付时已释放目标目录的写权限，本次追问投递成功后已幂等重建写根。')
        : ''
      const riskNote = followupGuard.note === '' ? '' : `\n${followupGuard.note}`
      return `已把消息追加给任务「${labelFor(task)}」（子会话 ${task.target}）。${planNote}${deliveredNote}${readOnlyNote}${riskNote}`
    } catch (error) {
      log('task.followup.post-send-failed', { taskId: task.id, detail: { error: errorMessage(error), callId: exec?.callId } })
      return `已把消息追加给任务「${labelFor(task)}」（子会话 ${task.target}）；投递已成功，但投递后的台账记账失败（不影响已投递）：${errorMessage(error)}`
    }
  }

  /** 追问投递失败 → 可读回执（状态处置已由共享管线完成）。 */
  const messageFailureOf = (task: Task, delivery: { error: unknown; reason: string }, exec: ToolExecContext): string => {
    const disposition = settleDeliveryFailure(ports, task, delivery)
    switch (disposition) {
      case 'write-conflict':
        log('task.followup.rejected', { taskId: task.id, sessionId: task.session_id, detail: { reason: 'write-domain-denied', callId: exec?.callId } })
        return toolFailure('MESSAGE_WRITE_CONFLICT', { label: labelFor(task), reason: delivery.reason })
      case 'coordinator-offline':
        log('task.followup.rejected', { taskId: task.id, detail: { reason: 'coordinator-offline', callId: exec?.callId } })
        return `未投递（任务状态不变）：${delivery.reason}`
      case 'unreachable':
        return toolFailure('MESSAGE_UNREACHABLE', { label: labelFor(task), reason: delivery.reason })
      case 'kept':
      case 'waiting':
      case 'failed':
        log('task.followup.failed', { taskId: task.id, detail: { error: delivery.reason } })
        return toolFailure('MESSAGE_DELIVERY_FAILED', { label: labelFor(task), reason: delivery.reason })
      default:
        return assertNever(disposition)
    }
  }

  // 「现在为什么不能批准」的一句人话（按计划态/任务态分别说下一步等什么）。
  const approveWaitingDetail = (task: Task, planState: string | null | undefined) => {
    const planLabel = (PLAN_STATE_LABEL as Record<string, string | undefined>)[planState as string] ?? planState
    if (planState === 'revising') {
      return `计划状态是「${planLabel}」，修订版还没交回；等子会话再次 task_report blocked 后再批`
    }
    if (task.status === 'running') {
      return `子会话还在跑（任务状态「${labelOf(task.status)}」）；等它 task_report blocked 停下来后再批`
    }
    return `任务状态是「${labelOf(task.status)}」、计划状态是「${planLabel}」，`
      + '要停在「等你确认」且计划状态为「计划待拍板」才能批准'
  }

  // P0-4 显式计划批准（唯一批准入口）：`task_message({ action: 'approve' })`。
  //
  // 前置（plan-mode.planApproveGate）：是计划任务、plan_state==='waiting_user'（= 已交回 blocked 报告）、
  // status==='waiting_user'（子会话空闲）、plan_path 已落盘。任何一条不满足都只回可读拒绝：
  // 不动沙箱、不写审计、不改状态。
  //
  // v6/v7 语义：**首批准 = 纯记账**（plan_state='approved' + 审计 + 清问题），不投递、不碰沙箱、不调 dispatcher；
  // 写权限在协调者下一步续派投递的 post-send 授予。已 approved 的重批 = **retry grant**（只重试授予，
  // 不重写审计、不投递）：底层 `dispatcher.retryPlanGrant` 不调 `sendMessage`，所以消息绝不重复。
  const approveTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const task = mainTaskOf(exec, args.task_id)
    if (typeof task === 'string') return task
    const gate = planApproveGate(task)
    if (gate.ok !== true) {
      if (gate.code === 'PLAN_APPROVE_NOT_WAITING') {
        return toolFailure(gate.code, { label: labelFor(task), detail: approveWaitingDetail(task, gate.planState) })
      }
      return toolFailure(gate.code, { label: labelFor(task) })
    }
    if (task.target === null || task.target === undefined) return toolFailure('MESSAGE_NO_SESSION', { label: labelFor(task) })
    if (gate.already === true) {
      // 幂等重批：只重试授予（写域判定 + 切 ws + 注册可写根），带 followup 行的 messageId 供跨重启重放。
      const info = (typeof dispatcher?.retryPlanGrant === 'function'
        ? dispatcher.retryPlanGrant(task.target, {
          taskId: task.id,
          targetDir: taskTargetDir(task),
          messageId: lastSentMessageId(db, task.id) ?? undefined,
        })
        : { state: 'unknown' }) as { state?: string; reason?: string }
      log('task.plan.regrant', {
        taskId: task.id,
        sessionId: task.target,
        detail: { state: info?.state ?? null, reason: info?.reason ?? null, callId: exec?.callId },
      })
      return `任务「${labelFor(task)}」${approvalNote({ ok: true, already: true, deferred: info?.state !== 'granted' })}`
    }
    // 批准只校验前置与显式动作；计划正文结构与证据产物是技能/提示词约定，工具层不解析。
    // plan-mode.ts 的 `log = () => {}` 默认值让 JS 侧把参数推断成零参函数，实际按 (event, fields) 调用。
    // 台账/任务两个无默认值的解构键被 JS 侧推断丢掉，故走变量传参（对象字面量会触发多余属性检查）。
    const approvalInput = {
      db, task, acceptedBy: 'coordinator',
      log: ((event: string, fields?: object) => log(event, fields as LogFields | undefined)) as () => void,
    }
    const result = recordApproval(approvalInput)
    return `任务「${labelFor(task)}」${approvalNote(result)}`
  }

  // 停止（与面板 stop 同一实现；工具层把「已收尾」报成可读错误而不是成功）。
  const stopTaskAction = async (args: ToolArgs, exec: ToolExecContext) => {
    const task = mainTaskOf(exec, args.task_id)
    if (typeof task === 'string') return task
    if (stopIsIdempotent(task)) {
      return toolFailure('STOP_TASK_ENDED', { label: labelFor(task), statusLabel: labelOf(task.status) })
    }
    const outcome = await stopAction(ports, task)
    if (!outcome.ok) {
      const reason = outcome.warnings.find(item => item.code === 'STOP_FAILED')?.error ?? '停止失败'
      return toolFailure('STOP_FAILED', { reason })
    }
    if (outcome.queued) {
      return task.status === 'waiting_dep'
        ? `任务「${labelFor(task)}」已取消（还在等待前置任务）。`
        : `任务「${labelFor(task)}」已取消（还在排队，没有派发出去）。`
    }
    return `任务「${labelFor(task)}」已停止。`
  }

  // 重派（与面板 retry 同一实现；工具层把拒绝 / 失败映射成 toolFailure）。
  const retryTaskAction = async (args: ToolArgs, exec: ToolExecContext) => {
    const task = mainTaskOf(exec, args.task_id)
    if (typeof task === 'string') return task
    const current = status()
    const outcome = await retryAction(ports, {
      task,
      mode: config?.sameDirGuard,
      defaultDir: defaultDir(),
      labelFor,
      statusLabelOf: labelOf,
      live: current.anyLive ?? current.live,
      artifactRoot: workspaceRoot(),
      coordinatorSession: attributorOf(exec),
      eventPrefix: 'task',
    })
    if (outcome.kind === 'rejected') return toolFailure(outcome.code, outcome.fields)
    if (outcome.kind === 'existing') {
      return `任务「${labelFor(task)}」已有活跃重派「${taskLabelWithRef(outcome.task)}」（${labelOf(outcome.task.status)}），未重复重派。`
    }
    if (outcome.kind === 'unavailable') return toolFailure('MAIN_SESSION_UNAVAILABLE')
    if (outcome.kind === 'failed') return toolFailure('RETRY_FAILED', { reason: outcome.reason })
    const hint = invalidHint()
    const notes = hint === '' ? '' : `\n${hint}`
    if (outcome.task.status === 'waiting_dep') {
      return `任务「${labelFor(task)}」已重派为「${taskLabelWithRef(outcome.task)}」，等待前置任务完成后派发。`
    }
    if (outcome.task.status === 'running') {
      return `任务「${labelFor(task)}」已重派为「${taskLabelWithRef(outcome.task)}」，子会话 ${outcome.task.target}。${notes}`
    }
    return `任务「${labelFor(task)}」已重派为「${taskLabelWithRef(outcome.task)}」，已进入队列。${notes}`
  }

  // 续跑（v0.24，原会话冷恢复）：resume = 同 task_id + 同一子会话；retry = 新任务 + 新子会话。
  // 投递失败**绝不静默新建任务**——任务留在原状态，由协调者决定改派。
  const resumeTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const task = mainTaskOf(exec, args.task_id)
    if (typeof task === 'string') return task
    const history = countTaskMessages(db, task.id)
    if (task.delivery_pending) return '交付收集中，暂不能续跑。'
    const pre = deliveryPrologue({
      task,
      exec,
      gate: () => resumeGate(task, { history }),
      gateFailure: gate => {
        if (gate.reason === 'closed') return toolFailure('RESUME_CLOSED', { label: labelFor(task), closeReason: closeReasonLabel(task.close_reason) ?? '已确认' })
        if (gate.reason === 'no_session') return toolFailure('RESUME_NO_SESSION', { label: labelFor(task) })
        if (gate.reason === 'checkout_cleaned') return toolFailure('RESUME_CHECKOUT_CLEANED', { label: labelFor(task) })
        return toolFailure('RESUME_NOT_ALLOWED', { label: labelFor(task), statusLabel: labelOf(task.status) })
      },
      guard: () => decideRegrant({ db, task, kind: 'resume', mode: config?.sameDirGuard, fallbackTarget: defaultDir() }),
      rejectedEvent: 'task.resume.rejected',
      concurrentEvent: 'task.resume.concurrent-write',
      code: 'RESUME_WRITE_CONFLICT',
    })
    if (pre.ok !== true) return pre.message
    const gate = pre.gate
    const text = typeof args.message === 'string' ? args.message.trim() : ''
    const body = resumePrompt(task, { history, message: text })
    const from = task.status
    const seq = registerFollowup(db, task, {
      kind: 'resume',
      body,
      extraMeta: { from, stopReason: task.last_stop_reason },
    })
    const delivery = await deliverFollowup(ports, {
      task,
      body,
      seq,
      attemptKey: attemptKeyOf('resume', task.id, seq),
      planApproved: needsPlanWriteSwitch(task),
      signal: exec?.signal,
      holdToken: holdTokenOf('tool', exec?.callId),
      failurePrefix: '[续跑投递失败]',
      holdReleaseEvent: 'task.resume.hold-release-failed',
    })
    if (!delivery.ok) {
      const code = errorCodeOf(delivery.error)
      if (code === WRITE_DOMAIN_DENIED) {
        log('task.resume.rejected', { taskId: task.id, sessionId: task.session_id, detail: { reason: 'write-domain-denied' } })
        return toolFailure('RESUME_WRITE_CONFLICT', { label: labelFor(task), reason: delivery.reason })
      }
      log('task.resume.failed', { taskId: task.id, sessionId: task.session_id, detail: { reason: delivery.reason, from, history } })
      if (code === 'COORDINATOR_OFFLINE') return `未续跑（任务状态不变）：${delivery.reason}`
      return toolFailure(isUnreachable(delivery.error) ? 'RESUME_UNREACHABLE' : 'RESUME_DELIVERY_FAILED', { label: labelFor(task), reason: delivery.reason })
    }
    try {
      commitFollowup(ports, { task, seq, messageId: delivery.messageId, forceRunning: true })
      log('task.resume', { taskId: task.id, sessionId: task.session_id, detail: { from, history, stopReason: task.last_stop_reason } })
      const readOnlyNote = task.read_only === true && isPlanTask(task) !== true
        ? '\n注意：该任务是只读任务（sandbox:"readonly"），续跑后子会话仍是 read-only 沙箱、写操作会被拒；要落地执行请重派可写任务。'
        : ''
      const longNote = gate.warn === 'history_too_long'
        ? `\n注意：历史已有 ${history} 条消息（> ${RESUME_HISTORY_THRESHOLD}），冷恢复会重放整段历史，成本可能高于新派；`
          + "建议改用 task_message({ action: 'retry' }) 新开一条（resume 仍可显式调用）。"
        : ''
      // 不写 resume_count：那一列是**自动续跑**的预算，手动 resume 不该吃掉它。
      return `已续跑任务「${labelFor(task)}」：在原会话 ${task.target} 上冷恢复继续（「${labelOf(from)}」→「进行中」）。`
        + (task.last_stop_reason === null ? '' : `\n上次结束原因：${task.last_stop_reason}`)
        + readOnlyNote + longNote
    } catch (error) {
      log('task.resume.post-send-failed', { taskId: task.id, detail: { error: errorMessage(error), callId: exec?.callId } })
      return `已续跑任务「${labelFor(task)}」：在原会话 ${task.target} 上冷恢复继续；投递已成功，但投递后的台账记账失败（不影响已投递）：${errorMessage(error)}`
    }
  }

  // 确认交付（原 task_close 的实现，行为不变）。
  const closeTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const task = mainTaskOf(exec, args.task_id)
    if (typeof task === 'string') return task
    const outcome = closeDelivered({
      db,
      taskId: task.id,
      // P2-3：工具确认 = 协调者确认（与面板 `panel` / 超时 `timeout` 区分，落 accepted_by）。
      reason: CLOSE_REASONS.coordinator,
      by: 'coordinator',
      releaseSession,
      // G1：确认完成 = 目标达成，complete 并 disarm（桥内部幂等）。
      completeGoal: (closed: Task) => { void goalBridge?.complete?.(closed.id, closed.session_id) },
      cleanupWorktree,
      pump: () => queue.pump(),
      logger: {
        log: (event: string, fields?: object) => log(event, fields as Record<string, unknown> | undefined),
      },
    })
    if (outcome.ok !== true) {
      const latest = (outcome.task ?? task) as Task
      if (outcome.reason === 'not-found') return TASK_REF_UNKNOWN
      if (TERMINAL_STATUS.has(latest.status)) {
        return toolFailure('CLOSE_TASK_ENDED', { label: labelFor(latest), statusLabel: labelOf(latest.status) })
      }
      return toolFailure('CLOSE_NOT_DELIVERED', { label: labelFor(latest), statusLabel: labelOf(latest.status) })
    }
    const closed = outcome.task as Task
    log('task.close', { taskId: task.id, detail: { already: outcome.already === true } })
    return outcome.already === true
      ? `任务「${labelFor(closed)}」已完成（无需重复确认）。`
      : `任务「${labelFor(closed)}」已确认完成。`
  }

  return (
    // P1-B：task_stop / task_retry / task_close 并入本工具的 action（业务实现一字未改，只换入口）。
    // v0.24：新增 action:"resume"（续跑原会话），与 retry 的分工见 resumeTask 的注释。
    wrap('task_message', '子任务动作统一入口（message / approve / resume / stop / retry / close）；task_id 必填，message 用于 message/resume。', objectSchema({
      task_id: str('任务编号'),
      action: {
        type: 'string',
        enum: MESSAGE_ACTIONS,
        description: '动作（默认 message）：message 追加消息｜approve 批准计划｜resume 续跑原会话｜stop 停止｜retry 重派 failed/orphaned｜close 确认交付。',
      },
      message: str('要追加的内容（message 必填；resume 可选）。用户调整时先按协调者 policy 评估（'
        + `${CHANGE_REVIEW_FIELDS}）并取得确认，写清新方向、不动的部分、验收是否变`),
    }), async (args, exec) => {
      const channel = channelOf(args.action, args.message)
      if (channel === null) {
        return `action 只能是 ${MESSAGE_ACTIONS.join(' / ')}（默认 message）：收到的是 ${JSON.stringify(args.action)}。`
      }
      if (channel.kind === 'message' && channel.body.trim() === '') {
        return 'action:"message" 需要 message（要追加的内容）；停止 / 重派 / 确认完成请分别传 action: "stop" / "retry" / "close"。'
      }
      return runFollowup(channel, {
        message: () => messageTask(args, exec),
        approve: () => approveTask(args, exec),
        resume: () => resumeTask(args, exec),
        stop: () => stopTaskAction(args, exec),
        retry: () => retryTaskAction(args, exec),
        close: () => closeTask(args, exec),
      })
    })
  )
}

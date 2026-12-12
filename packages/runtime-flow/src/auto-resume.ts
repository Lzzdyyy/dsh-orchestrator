// 自动续跑（auto-resume）：会话**异常结束**（stopReason=error）时不把任务打成 failed，而是冷恢复
// 同一个子会话再跑一次——任务 id 不变、下游 `waiting_dep` 原地不动，链不断、不连坐。
//
// 为什么放在结算器的唯一漏斗（`createSettlementReporter().report`）里：四个异常来源
// （派发侧 subagent.failed、平台 subagent/end、派发事件装配、启动恢复）都已经汇到那一处
// （`src/settlement.ts` 文件头），放事件层要接四处且会漏；重启对账（`src/reconcile.ts`）在
// 标 orphaned **之前**问同一个门控，于是「重启丢会话」也走这里，不会另造一套。
//
// 预算只有 1 次（`AUTO_RESUME_LIMIT` 常量，**不加配置键**，与「stall 固定 3 次」同口径）：
// - 计数在**发起续跑**的同一同步段里 +1（不是投递成功后）：`resume_count` 只记自动续跑，手动 resume 不占预算，
//   所以第二次 `stopReason=error` 一定落 `waiting_user`，不会趁投递还在飞的时候再投一遍；
//   唯一例外是投递因 `COORDINATOR_OFFLINE` 失败（协调者还没打开，进程重启后的启动对账必然如此）：
//   这次预算还回去、任务留 `running`，等协调者加载后的下一次对账再投；
// - 投递在途（同实例内存 `Set`，结算器与重启对账共用同一个实例）时再来的事件按「已发起」返回：
//   不重投、不迁移状态（任务仍 `running`，子会话还活着）；
// - 成功：任务留在 `running`（不迁移、不释放写根、不判失败），通知走 `progress` 档；
// - 用尽 / 投递失败 / 投递超时 / 写域被占：落既有的 `waiting_user`（不新增状态、不改台账列），带 question+options，
//   后续任一次 pump 都能补派。
//
// 判定不在这里：`reduce(stateOf(task), { type: 'resume', stopReason })` 是唯一一份（见 task/lifecycle.ts），
// 本文件只做记账、投递与落点。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  addMessage, countTaskMessages, decrementResumeCount, getTask, incrementAttempts, incrementResumeCount,
  markReportExpected, setMessageDelivery, setTaskQuestion, touchTask, transition, type Task,
} from '../../runtime-core/src/ledger.ts'
import { normalizeMessageId } from '../../runtime-task/src/dispatch.ts'
import type { Dispatcher } from '../../runtime-task/src/dispatch.ts'
import { objectiveForMessage } from '../../runtime-agents/src/goal.ts'
import { compactMessage } from '../../runtime-core/src/message-body.ts'
import { dispatchReadOnly, needsPlanWriteSwitch, planPhaseMode } from '../../runtime-agents/src/plan-mode.ts'
import { resumePrompt } from './resume.ts'
import { taskTargetDir } from '../../runtime-task/src/write/guard.ts'
import { decideRegrant } from '../../runtime-task/src/write/gate.ts'
import { releaseWriteHold, withWriteHold } from '../../runtime-task/src/write/hold.ts'
import { AUTO_RESUME_LIMIT, reduce, stateOf, type LifecycleSkip } from '../../runtime-core/src/task/lifecycle.ts'
import { guard, noticeOf, quiet } from '../../runtime-task/src/task/effects.ts'
import { errorCodeOf } from '../../kernel/src/cause.ts'
import { errorMessage, safeLogOf } from '../../kernel/src/util.ts'

export { AUTO_RESUME_LIMIT }

/** 续跑投递期间占写域的 owner token（预算只有 1 次，token 固定即可）。 */
const holdTokenOf = (taskId: string): string => `auto-resume:${taskId}`
/**
 * 投递最长等待：投递挂死时写域 hold 会被心跳一直续期（目标目录长期被占），所以给自动续跑的投递设上限。
 * 超时按「投递失败」落 `waiting_user` 并释放 hold（与 `sendReliable` 自己的重试档位互补，不替代它）。
 */
const AUTO_RESUME_DELIVERY_TIMEOUT_MS = 120_000

/** 触发来源的中文标签（审计与通知都要能看出「谁触发的」）。 */
const TRIGGER_LABELS: Readonly<Record<string, string>> = Object.freeze({
  dispatcher: '结算（派发侧）', lifecycle: '结算（平台生命周期）', 'startup-recovery': '启动恢复', reconcile: '重启对账',
})

/** 「这一轮为什么结束」的默认表述（重启对账那条会传自己的口径，不冒充 stopReason=error）。 */
const DEFAULT_SITUATION = '会话异常结束（stopReason=error）'
const triggerLabelOf = (trigger: unknown): unknown =>
  typeof trigger === 'string' && Object.hasOwn(TRIGGER_LABELS, trigger) ? TRIGGER_LABELS[trigger] : trigger

/**
 * 自动续跑的结果（同步结论；投递在后台完成）。
 *
 * `handled:false` 的 reason 就是生命周期判定的 skip 原因（`not-error` / `state` / …），
 * 结算器/对账器据此保持原行为（failed / orphaned）。
 */
export type AutoResumeOutcome =
  | { handled: true; action: 'auto-resumed'; task: Task; reason?: 'in-flight' }
  | { handled: true; action: 'waiting-user'; task: Task; reason: string }
  | { handled: false; reason: LifecycleSkip | 'bookkeeping-failed' }

/** 自动续跑器用到的派发层接口（与 `Dispatcher.sendReliable` 同源；判定保证 target 非空）。 */
export type AutoResumeDispatcher = Pick<Dispatcher, 'sendReliable'>

export interface AutoResumerNotifier { push?: (item: Record<string, unknown>) => unknown }

export interface AutoResumerLogger { log?: (event: string, fields?: Record<string, unknown>) => unknown }

export interface CreateAutoResumerOptions {
  db: DatabaseSync; dispatcher: AutoResumeDispatcher; config?: { sameDirGuard?: unknown }
  logger?: AutoResumerLogger; notifier?: AutoResumerNotifier; labelFor?: (task: unknown) => string; deliveryTimeoutMs?: number
}

/** 一次续跑事件的载荷（结算 / 重启对账两个来源共用；边界校验交给 schema）。 */
const ResumeInputSchema = z.object({
  task: z.custom<Task>(value => typeof value === 'object' && value !== null).nullish(),
  stopReason: z.unknown().optional(), trigger: z.string().optional().catch(undefined), situation: z.string().optional().catch(undefined),
})

export type AutoResumeInput = z.infer<typeof ResumeInputSchema>

export interface AutoResumer { autoResume: (input?: AutoResumeInput) => AutoResumeOutcome }

export interface LandWaitingUserInput { task: Task; reason: string; trigger: string; situation: string; from?: string }

interface DeliverInput {
  task: Task; seq: number; body: string; trigger: string; situation: string; attempt: unknown; releaseHold: () => void
}

/**
 * 自动续跑器：判定 → 记账 → 冷恢复投递 → 失败/用尽落 `waiting_user`。
 *
 * 返回值给结算器/对账器一个同步结论（**不 promise**，结算器是同步函数）：
 * - `{handled:false, reason}`：不适用（调用方保持原行为：failed / orphaned）；
 * - `{handled:true, action:'auto-resumed'}`：已发出续跑（投递在后台完成，成功留 running）；
 *   同一激活的重复事件（`reason:'in-flight'`）也走这一档：续跑在途，不重投、不动状态；
 * - `{handled:true, action:'waiting-user'}`：落 `waiting_user` 等协调者决定。
 */
export function createAutoResumer({
  db, dispatcher, config = {}, logger, notifier, labelFor, deliveryTimeoutMs = AUTO_RESUME_DELIVERY_TIMEOUT_MS,
}: CreateAutoResumerOptions): AutoResumer {
  const log = safeLogOf(logger)
  // 续跑在途（预算 1 次 = 同时最多一条在飞）：结算与重启对账共用本实例，所以这一层能挡住重复事件。
  const inFlight = new Set<string>()
  const labelOf = (task: Task): unknown => (typeof labelFor === 'function' ? labelFor(task) : task.title)

  const notify = (task: Task, status: string, summary: string, extra: Record<string, unknown> = {}): void => {
    if (notifier === undefined) return
    guard(log, 'task.auto-resume.notify-failed', task.id, () => {
      notifier.push?.(noticeOf(task, labelOf(task), { status, summary, ...extra }))
    })
  }

  /** 落 `waiting_user`：留住任务与下游（下游仍是 waiting_dep），问题/选项进台账给协调者判。 */
  const landWaitingUser = ({ task, reason, trigger, situation, from = 'running' }: LandWaitingUserInput): AutoResumeOutcome => {
    const triggerLabel = triggerLabelOf(trigger)
    const question = `${reason}；要接着做请追加消息（会续跑原会话），或 retry 重派、stop 取消这条链`
    const options = ['task_message 追加消息接着干（续跑原会话）', 'retry 重派新任务', 'stop 停掉这条链']
    let next: Task = task
    try {
      const moved = transition(db, task.id, 'waiting_user', { error: reason })
      if (moved !== undefined) next = moved
    } catch (failure) {
      // 状态已被别的动作改掉（协调者刚才 stop / 结算重复到达）：不迁移，只留审计。
      log('task.auto-resume.waiting-user-failed', { taskId: task.id, detail: { reason, error: errorMessage(failure) } })
      return { handled: true, action: 'waiting-user', reason, task: getTask(db, task.id) ?? task }
    }
    quiet(() => {
      const questioned = setTaskQuestion(db, task.id, { question, options })
      if (questioned !== undefined) next = questioned
    })
    guard(log, 'task.auto-resume.message-failed', task.id, () => {
      addMessage(db, task.id, {
        kind: 'settle',
        rendered: `[结算] 等待你决定：${reason}`,
        meta: { status: 'waiting_user', stopReason: 'error', trigger, situation, from, options },
      })
    })
    notify(next, 'blocked', `${reason}（任务与下游都保留，不会连坐）`, { question, options })
    log('task.auto-resume.waiting-user', {
      taskId: task.id,
      detail: { trigger, triggerLabel, reason, situation, resumeCount: next.resume_count ?? 0 },
    })
    return { handled: true, action: 'waiting-user', reason, task: next }
  }

  /** 后台投递：成功留 running；失败/超时落 waiting_user（绝不标 failed、不动下游）。 */
  const deliver = async ({ task, seq, body, trigger, situation, attempt, releaseHold }: DeliverInput): Promise<void> => {
    // 投递挂死时不能一直占着写域（心跳会把 hold 续到天荒地老）：超时就 abort + 按失败结算。
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const sending = dispatcher.sendReliable(
        // 判定已拒绝空 target；这里的 '' 只是类型收口，实际不可达。
        task.target ?? '',
        body,
        abort.signal,
        taskTargetDir(task) || undefined,
        task.id,
        // 计划任务未批准时按只读投递（不注册可写根），与手动 resume 同口径。
        dispatchReadOnly(task),
        objectiveForMessage(task.goal, body),
        task.access === 'full' ? 'full' : undefined,
        {
          planApproved: needsPlanWriteSwitch(task),
          planPhase: planPhaseMode(task),
          attemptKey: `auto-resume:${task.id}:${seq}`,
          coordinatorSession: task.coordinator_session,
        },
      )
      const sent = await Promise.race([
        sending,
        new Promise<unknown>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error(`投递 ${Math.round(deliveryTimeoutMs / 1000)} 秒没有返回`), {
              code: 'AUTO_RESUME_DELIVERY_TIMEOUT',
            }))
            try { abort.abort() } catch { /* 已结束，忽略 */ }
          }, deliveryTimeoutMs)
          timer.unref?.()
        }),
      ])
      setMessageDelivery(db, task.id, seq, 'delivered', { messageId: normalizeMessageId(sent) ?? null })
      // 预算已在「发起续跑」时记过（resume_count +1）；投递成功只补 attempts 与「等回报」标记。
      incrementAttempts(db, task.id)
      markReportExpected(db, task.id)
      touchTask(db, task.id)
      const triggerLabel = triggerLabelOf(trigger)
      log('task.auto-resume', {
        taskId: task.id,
        sessionId: task.session_id,
        detail: { trigger, triggerLabel, attempt, situation, from: task.status },
      })
      notify(getTask(db, task.id) ?? task, 'progress', `${situation}，已自动续跑同一会话（第 ${attempt} 次，由${String(triggerLabel)}触发）；链继续，下游保持等待`)
    } catch (error) {
      const reason = `自动续跑投递失败：${errorMessage(error)}`
      quiet(() => { setMessageDelivery(db, task.id, seq, 'failed', { error: reason }) })
      quiet(() => { addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[${reason}]` }) })
      log('task.auto-resume.failed', {
        taskId: task.id,
        sessionId: task.session_id,
        detail: { trigger, reason, code: errorCodeOf(error) ?? null },
      })
      // 协调者会话还没打开（进程重启后的启动对账必然如此）：这条投递注定送不出去，
      // 不能因此吃掉唯一一次预算、也不能把任务落成 waiting_user —— 留 running，等协调者加载后的下一次对账再投。
      if (errorCodeOf(error) === 'COORDINATOR_OFFLINE') {
        quiet(() => { decrementResumeCount(db, task.id) })
        log('task.auto-resume.deferred', { taskId: task.id, sessionId: task.session_id, detail: { trigger, reason } })
        return
      }
      landWaitingUser({ task: getTask(db, task.id) ?? task, reason, trigger, situation, from: task.status })
    } finally {
      clearTimeout(timer)
      inFlight.delete(task.id)
      releaseHold()
    }
  }

  /**
   * 消费一次「会话异常结束」。
   */
  const autoResume = (input: AutoResumeInput = {}): AutoResumeOutcome => {
    const { task, stopReason = 'error', trigger = 'dispatcher', situation = DEFAULT_SITUATION } = ResumeInputSchema.parse(input)
    if (task === undefined || task === null) return { handled: false, reason: 'state' }
    // 同一次续跑在途时又收到结算/对账事件（同一 activation 的第二条事件、重复对账）：不重投、不动状态。
    // 预算已在发起时用掉，若走判定会命中 exhausted 并把它误落 waiting_user——所以这一档必须排在判定之前。
    if (inFlight.has(task.id)) {
      log('task.auto-resume.in-flight', { taskId: task.id, sessionId: task.session_id, detail: { trigger, situation } })
      return { handled: true, action: 'auto-resumed', reason: 'in-flight', task }
    }
    const decision = reduce(stateOf(task), { type: 'resume', stopReason })
    if (decision.effect === 'none') return { handled: false, reason: decision.reason }
    if (decision.effect === 'ask') {
      return landWaitingUser({
        task,
        reason: `${situation}，自动续跑已用过 ${AUTO_RESUME_LIMIT} 次仍未收尾`,
        trigger,
        situation,
      })
    }
    // 续跑要重新拿写根：与手动 resume 走**同一次**判定；被占就等（落 waiting_user），不判失败。
    const regrant = decideRegrant({ db, task, kind: 'resume', mode: config.sameDirGuard })
    if (regrant.action === 'reject') {
      return landWaitingUser({
        task,
        reason: `自动续跑被写域判定拦下（${regrant.mode}）：${regrant.text.split('\n')[0]}`,
        trigger,
        situation,
      })
    }
    let seq: number
    let body: string
    try {
      body = resumePrompt(task, { history: countTaskMessages(db, task.id), fromLabel: `因${situation}中断` })
      const row = compactMessage('resume', body)
      // 借条行先落、hold 后占（与手动续跑同序：addMessage 抛错不留泄漏的 hold）。
      seq = addMessage(db, task.id, {
        kind: 'resume',
        rendered: row.rendered,
        meta: { ...(row.meta ?? {}), delivery: 'pending', auto: true, trigger, from: task.status, stopReason },
      })
    } catch (error) {
      log('task.auto-resume.bookkeeping-failed', { taskId: task.id, detail: { error: errorMessage(error) } })
      return { handled: false, reason: 'bookkeeping-failed' }
    }
    const ownerToken = holdTokenOf(task.id)
    const releaseHold = withWriteHold({
      taskId: task.id,
      ownerToken,
      targetDir: taskTargetDir(task),
      writeScopes: task.write_scopes,
      checkoutPath: task.worktree_path,
    }, () => releaseWriteHold(task.id, ownerToken))
    // 预算在这里用掉（发起即计数，不等投递结果）：第二次 stopReason=error 因此一定落 waiting_user。
    let booked: Task = task
    try {
      const incremented = incrementResumeCount(db, task.id)
      if (incremented !== undefined) booked = incremented
    } catch (error) {
      log('task.auto-resume.budget-failed', { taskId: task.id, detail: { error: errorMessage(error) } })
    }
    inFlight.add(task.id)
    void deliver({ task, seq, body, trigger, situation, attempt: booked.resume_count ?? AUTO_RESUME_LIMIT, releaseHold })
    log('task.auto-resume.requested', { taskId: task.id, sessionId: task.session_id, detail: { trigger, seq } })
    return { handled: true, action: 'auto-resumed', task }
  }

  return { autoResume }
}

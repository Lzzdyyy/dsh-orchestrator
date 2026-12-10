// `task_message`：子任务动作统一入口（message / approve / resume / stop / retry / close）。
//
// 六个 action 的业务实现一字未改，只是从 src/tools.ts 的 createTools 闭包搬进本文件的工厂作用域：
// 入口仍按 action 分派（见文件末尾的 wrap），本文件独占这六个动作的实现与投递 helper。

import { randomUUID } from 'node:crypto'
import { toolFailure, WRITE_DOMAIN_DENIED } from '../action-errors.ts'
import { ensureArtifactDirectory } from '../artifact/store.ts'
import { CHANGE_REVIEW_FIELDS, DELIVERY_LINES, PLAN_MESSAGE_NOTES } from '../copy.ts'
import { CLOSE_REASONS, closeDelivered, closeReasonLabel, releaseTaskSession as releaseSessionOf } from '../delivered.ts'
import { normalizeMessageId } from '../dispatch.ts'
import { objectiveForMessage } from '../goal.ts'
import { addMessage, createTask, getTask, lastSentMessageId, setMessageDelivery, setTaskError, touchTask, transition, incrementAttempts, clearTaskQuestion, countTaskMessages, markReportExpected, setPlanState } from '../ledger.ts'
import { compactMessage } from '../message-body.ts'
import { followupGate, stopIsIdempotent } from '../panel-gates.ts'
import { approvalNote, dispatchReadOnly, isPlanTask, needsPlanWriteSwitch, planApproveGate, planPhaseMode, planStateOf, PLAN_STATE_LABEL, recordApproval } from '../plan-mode.ts'
import { RESUME_HISTORY_THRESHOLD, resumeGate, resumePrompt } from '../resume.ts'
import { canTransition } from '../state.ts'
import { taskLabelWithRef } from '../task/label.ts'
import { TASK_REF_UNKNOWN } from '../task/ref.ts'
import { objectSchema, str, wrap } from '../tool-kit.ts'
import type { ToolArgs, ToolDefinition, ToolExecContext } from '../tool-kit.ts'
import { decideFollowup, decideRegrant } from '../write/gate.ts'
import type { RegrantVerdict } from '../write/guard.ts'
import { planRetry, retryTaskPayload, writeRetryBrief } from '../task/actions.ts'
import type { RetryReady } from '../task/actions.ts'
import { taskTargetDir } from '../write/guard.ts'
import { releaseWriteHold, withWriteHold } from '../write/hold.ts'
// 统一资源释放：追问失败 / 子会话不可达落到终态时，按状态策略释放写根、goal、占位与检出。
import { planRelease } from '../task/resources.ts'
import { applyReleasePlan } from '../task/commit.ts'
import { isUnreachable } from '../unreachable.ts'
import { RESUME_STATUS, TERMINAL_STATUS, WAITING_STATUS, labelOf } from './shared.ts'
import type { FoundTask, LogFields, ToolDeps } from './deps.ts'
import type { Task } from '../ledger.ts'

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

/** 投递 options（`dispatch.send` 第 9 参）。 */
interface FollowupOptions {
  planApproved?: boolean
  planPhase?: string
  attemptKey?: string
  coordinatorSession?: string
}

/** `reasonOf(error)` 的收窄版（catch 变量是 unknown）。 */
const reasonOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message: unknown }).message
    : undefined
  return message === undefined ? String(error) : String(message)
}

/** `error?.code` 的收窄版（错误码由派发层给出）。 */
const codeOf = (error: unknown): unknown => (
  error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
)

/** 台账写后回读：任务必须存在（原实现随后就解引用，没变）。 */
const taskAfter = (value: Task | undefined): Task => {
  if (value === undefined) throw new Error('任务不存在')
  return value
}

export function createTaskMessageTool(deps: ToolDeps): ToolDefinition {
  const {
    db, dispatcher, queue, config, goalBridge, cleanupWorktree, findTaskInput, labelFor, log,
    workspaceRoot, defaultDir, status, invalidHint, attributorOf, requireMain, unbound, UNBOUND_HINT,
  } = deps

  // targetDir 用于续派前幂等补注册 target 可写根（resume 后 session 对象会换，旧授权不生效）。
  // readOnly 用于只读任务续派时幂等补设沙箱（只读任务不注册可写根）；access='full' 同理补设 danger-full-access。
  // options（第 9 参）：`{ planApproved?, messageId?, attemptKey? }` —— 已批准计划任务的写入意图与投递幂等链。
  const sendFollowup = async (
    target: string | null | undefined,
    message: string,
    signal: AbortSignal | undefined,
    targetDir: string | undefined,
    taskId: string,
    readOnly: boolean,
    objective: string,
    access: 'full' | undefined,
    options: FollowupOptions,
  ): Promise<unknown> => {
    if (typeof dispatcher.sendReliable === 'function') return dispatcher.sendReliable(target as string, message, signal, targetDir, taskId, readOnly, objective, access, options)
    return dispatcher.send(target as string, message, signal, targetDir, taskId, readOnly, objective, access, options)
  }
  // 投递期间的写域 owner token（S10'）：工具投递用 `tool:<callId>`，缺失回退一次性随机串；
  // acquire 与**所有** release（成功/失败/planSandbox 提前/finally）共用同一个 token——否则 finally 一次就误放别人的占位。
  const toolHoldToken = (exec: ToolExecContext | undefined): string => `tool:${typeof exec?.callId === 'string' && exec.callId !== '' ? exec.callId : randomUUID()}`
  // 占住写域 + 30s 心跳（`await send` 可能跨多秒）；返回幂等的释放函数（带自己的 token，绝不抛）。
  const holdWriteDomain = (task: Task, ownerToken: string, { signalLog }: { signalLog?: (error: unknown) => void } = {}) => withWriteHold({
    taskId: task.id,
    ownerToken,
    targetDir: taskTargetDir(task),
    writeScopes: task.write_scopes,
    checkoutPath: task.worktree_path,
    onReleaseError: signalLog,
  }, () => releaseWriteHold(task.id, ownerToken))
  // 「已交付待确认」交付那一刻就释放可写根（同目录才能新建任务）；追问/续派投递成功后由
  // dispatch.send 幂等重建，真终态再兜一次释放。参数可以是任务行，也可以直接是子会话 id。
  const releaseTaskSession = (task: Task | string | null | undefined) => releaseSessionOf(task, (id?: string) => {
    if (id !== undefined) dispatcher.releaseWritableRoots?.(id)
  })
  // 追问失败 / 会话不可达 → 终态收尾：状态已落库，资源按同一份策略计划释放（单个端口失败不阻断其余）。
  const releaseResources = (task: Task, to: string) => applyReleasePlan(planRelease(task, to), {
    // S10'：追问失败 / 会话不可达 = 终态，允许无 token 强清该任务的写域占位。
    writeHold: op => releaseWriteHold(op.taskId),
    // 写根释放统一走 releaseTaskSession（空 id 提前返回、异常吞掉），不在这里另开一条口径。
    writeRoots: op => releaseTaskSession(op.sessionId),
    goal: op => { if (op.action === 'clear') void goalBridge?.clear?.(op.task.id, op.task.session_id) },
    // op.task 就是 planRelease 收到的台账任务行（运行时即 Task，只是端口类型只声明了用到的字段）。
    checkout: op => cleanupWorktree?.(op.task as Task),
  }, {
    onError: (error, op) => log('task.release.failed', {
      taskId: task.id,
      detail: { kind: op.kind, error: reasonOf(error) },
    }),
  })

  // —— P1-B：合并工具的内部实现（工具面 15 → 10）——
  //
  // 收缩只换**入口**，不换语义：stop / retry / close / inbox / history / project 六段实现原样搬到这里，
  // 由 `task_message` 的 `action`、`task_list` 的 `view`、`context` 的 `mode` 分派。搬动时一个字都没改，
  // 所以「同 fixture 同输出」可断言（见 test/tools/tools.test.js 的等价用例）；旧名已删，调用时由
  // index.js 的执行层 guard 返回可读迁移提示（src/tool-migrations.ts）。

  // 六个 action 的统一前置（**唯一顺序**：协调者闸门 → 主会话未打开 → 解析任务引用）。
  // 顺序与文案一个字不变，只是从六处抄写收成一处——漏一道闸门就是一次越权（model_routes 曾漏 requireMain）。
  const mainTask = (exec: ToolExecContext, rawTaskId: unknown): FoundTask => {
    const denied = requireMain(exec)
    if (denied !== undefined) return { ok: false, message: denied }
    if (unbound()) return { ok: false, message: UNBOUND_HINT }
    return findTaskInput(rawTaskId)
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

  // 追加消息（原 task_message 的实现，行为不变）。
  const messageTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const found = mainTask(exec, args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    if (task.delivery_pending) return '交付收集中，暂不能追加；请等回合结束。'
    // P0-3：交付时已释放写根，追问会让原会话重新开工——投递前按 target / 写域复判（与面板「追加」同源）。
    // 被占用就不投递、不改状态、不写 followup 行：否则等于静默放行两个子会话写同一份工作树。
    const pre = deliveryPrologue({
      task,
      exec,
      // 与面板「追加」按钮同源（src/panel-gates.js）：终态/等前置/待派发/失败/无会话各自给可执行提示。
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
    // 已批准计划任务：投递即记账（B 语义）——写权限在 dispatch.send 的 post-send 授予，投递前不再切沙箱。
    const planApproved = needsPlanWriteSwitch(task)
    const message = typeof args.message === 'string' ? args.message : ''
    // 与面板 message 同口径：先 pending，投递成功 delivered，失败 failed（详情抽屉显示三态）。
    // P1：正文不再进台账（真源是子会话在宿主的 user/message），这里只留 digest + 摘要。
    // P1-4（审计 2026-11-23）：借条行先落、hold 后占 —— addMessage 抛错时不会再留下没人释放的 hold 与心跳。
    const followupBody = compactMessage('followup', message)
    const seq = addMessage(db, task.id, { kind: 'followup', rendered: followupBody.rendered, meta: { ...(followupBody.meta ?? {}), delivery: 'pending' } })
    // P0-3：guard 通过后先用内存 hold 占住目标（与检出），再 await 投递——
    // 否则 `await send` 的窗口里另一条 task_create 能通过判定，两个子会话同时写同一目录。
    // owner token 固定 `tool:<callId>`：finally 只放自己那一条（面板同时投递时不能互放）。
    const holdToken = toolHoldToken(exec)
    const releaseHold = holdWriteDomain(task, holdToken, {
      signalLog: error => log('task.followup.hold-release-failed', { taskId: task.id, detail: { error: reasonOf(error) } }),
    })
    let messageId: string | undefined
    try {
      const sent = await sendFollowup(
        task.target,
        message,
        exec?.signal,
        taskTargetDir(task) || undefined,
        task.id,
        // P0-2（审计）：计划任务未批准时也按只读投递（= 不注册可写根），否则批准前就会注册可写根。
        dispatchReadOnly(task),
        objectiveForMessage(task.goal, message),
        task.access === 'full' ? 'full' : undefined,
        // attemptKey 同一次 followup 行的逻辑投递键：重放时只重试授予，不再二次投递。
        // planPhase：计划阶段把沙箱补成 workspace-write（$TMPDIR/scratch 可写），但仍不注册可写根。
        // coordinatorSession（0.36.0）：parent/默认 cwd 用任务自己的协调者；它没打开时给可读失败。
        { planApproved, planPhase: planPhaseMode(task), attemptKey: `followup:${task.id}:${seq}`, coordinatorSession: task.coordinator_session },
      )
      messageId = normalizeMessageId(sent)
    } catch (error) {
      // chokepoint 竞态（hold 之外还有别的活跃写者）：消息没发出去，按写域冲突回执，不写失败行以外的状态。
      if (codeOf(error) === WRITE_DOMAIN_DENIED) {
        setMessageDelivery(db, task.id, seq, 'failed', { error: reasonOf(error) })
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reasonOf(error)}` })
        log('task.followup.rejected', {
          taskId: task.id,
          sessionId: task.session_id,
          detail: { reason: 'write-domain-denied', callId: exec?.callId },
        })
        return toolFailure('MESSAGE_WRITE_CONFLICT', { label: labelFor(task), reason: reasonOf(error) })
      }
      const reason = reasonOf(error)
      // 0.36.0（多协调者，用户拍板决策 3）：创建者协调者没打开 → 不投递、不改状态，回可读中文。
      if (codeOf(error) === 'COORDINATOR_OFFLINE') {
        setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reason}` })
        log('task.followup.rejected', { taskId: task.id, detail: { reason: 'coordinator-offline', callId: exec?.callId } })
        return `未投递（任务状态不变）：${reason}`
      }
      setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
      addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reason}` })
      const current = taskAfter(getTask(db, task.id))
      if (isUnreachable(error) && canTransition(current.status, 'orphaned')) {
        log('task.orphaned', { taskId: task.id, sessionId: task.session_id, detail: { reason } })
        transition(db, task.id, 'orphaned', { error: `子会话不可达：${reason}` })
        releaseResources(task, 'orphaned')
        return toolFailure('MESSAGE_UNREACHABLE', { label: labelFor(task), reason })
      }
      // 两个分支体相同，但状态字面量必须分行列出：test/state/status-facts.test.js 的静态断言
      // 禁止一行出现两个状态字面量（防止状态名在事实表之外扩散）。
      if (current.status === 'waiting_user') {
        setTaskError(db, task.id, reason)
      } else if (current.status === 'delivered') {
        // 待确认任务追问失败：交付结果还在，保持 delivered 只记原因，别把它降级成等待/失败。
        setTaskError(db, task.id, reason)
      } else if (canTransition(current.status, 'waiting_user')) {
        transition(db, task.id, 'waiting_user', { error: reason })
      } else {
        transition(db, task.id, 'failed', { error: reason })
        releaseResources(task, 'failed')
      }
      return toolFailure('MESSAGE_DELIVERY_FAILED', { label: labelFor(task), reason })
    } finally {
      releaseHold()
    }
    // —— post-send：消息已是事实。这里整段只记账，任何异常只 log，绝不把「已投递」变成「失败」 ——
    try {
      setMessageDelivery(db, task.id, seq, 'delivered', {
        messageId: messageId ?? null,
        // 追问路径在 gate 里已保证子会话存在；target 形状由台账/门控保证，这里只收窄类型。
        planWrite: planApproved ? (dispatcher.planWriteInfo?.(task.target as string)?.state ?? null) : null,
      })
      touchTask(db, task.id)
      // 追问必达（t-99d4a98c）：投递成功 = 协调者在等这条任务的下一份回报。下一份 progress 不看
      // 通知水位、立刻送达（判据在 task_report → notify.push 的 answeredFollowup）。
      markReportExpected(db, task.id)
      const current = taskAfter(getTask(db, task.id))
      // 投递在途时交付确认超时巡检可能已经把任务收成 done（sweep 已跳过在途投递，这里是兜底）：
      // done 不在 RESUME_STATUS 里，状态不会被改回 running——如实留一条审计，别让回执假装一切正常。
      if (current.status === 'done') {
        log('task.followup.closed-before-send', {
          taskId: task.id,
          sessionId: task.session_id,
          detail: { closeReason: current.close_reason, callId: exec?.callId },
        })
      }
      // 「等你确认」状态收到续派：计划任务上只是「讨论/修订」，**不是批准**（P0-4）。
      const wasWaiting = WAITING_STATUS.has(current.status)
      // 「已交付待确认」上的追问：投递成功即回到 running，复用同一个子会话（可写根没释放，仍能写）。
      const wasDelivered = current.status === 'delivered'
      if (RESUME_STATUS.has(current.status)) transition(db, task.id, 'running', { error: null })
      clearTaskQuestion(db, task.id)
      incrementAttempts(db, task.id)
      // P0-4：计划任务的普通 message 只记讨论/修订 —— 不改 approved（批准只走 action:'approve'）。
      //   plan_state 以**投递前**的快照判断（投递失败在上面已 return，这里的状态已是成功后的）。
      let planNote = ''
      if (isPlanTask(task)) {
        const planState = planStateOf(task)
        if (planState === 'planning') {
          planNote = `\n${PLAN_MESSAGE_NOTES.discussion}`
        } else if (planState === 'waiting_user' || planState === 'revising') {
          // 投递成功 = 用户要求调整：转「修订中」，子会话仍在只读里改计划，改完再 blocked 交回。
          setPlanState(db, task.id, 'revising')
          log('task.plan.revising', { taskId: task.id, sessionId: task.target ?? null, detail: { from: planState } })
          planNote = `\n${PLAN_MESSAGE_NOTES.revising}`
        }
      }
      // 只读任务的「等你确认」/「待确认」续派：沙箱仍是 read-only（契约如此，见 docs/LIMITATIONS.md）。
      // 真机踩过：协调者拿不准这条，最后新开可写任务/新会话，原会话永远停在「等你确认」。
      // 这里如实说清代价并给出两条出口，别让「投递成功」被误解成「已切可写」。
      const readOnlyNote = (wasWaiting || wasDelivered) && task.read_only === true && isPlanTask(task) !== true
        ? '\n注意：该任务是只读任务（sandbox:"readonly"），续派后子会话仍是 read-only 沙箱、写操作会被拒。'
          + '要落地执行请二选一：①新派一个可写任务（不要依赖本任务续派）；②下次用 gate:"plan" 计划任务，用 action:\'approve\' 批准后同一会话会切回可写。'
        : ''
      const deliveredNote = wasDelivered
        ? `\n该任务此前是「${DELIVERY_LINES.state}」，已回到进行中并在同一子会话继续；`
          + `完成后会再次落「${DELIVERY_LINES.state}」，等你/用户确认或${DELIVERY_LINES.timeout}。`
          + (task.read_only === true ? '' : '\n交付时已释放目标目录的写权限，本次追问投递成功后已幂等重建写根。')
        : ''
      const riskNote = followupGuard.note === '' ? '' : `\n${followupGuard.note}`
      return `已把消息追加给任务「${labelFor(task)}」（子会话 ${task.target}）。${planNote}${deliveredNote}${readOnlyNote}${riskNote}`
    } catch (error) {
      // 投递已成功：记账失败只是台账少一笔，绝不能让它变成「投递失败」触发上层重发。
      log('task.followup.post-send-failed', { taskId: task.id, detail: { error: reasonOf(error), callId: exec?.callId } })
      return `已把消息追加给任务「${labelFor(task)}」（子会话 ${task.target}）；投递已成功，但投递后的台账记账失败（不影响已投递）：${reasonOf(error)}`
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
    const found = mainTask(exec, args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    const gate = planApproveGate(task)
    if (gate.ok !== true) {
      if (gate.code === 'PLAN_APPROVE_NOT_WAITING') {
        return toolFailure(gate.code, { label: labelFor(task), detail: approveWaitingDetail(task, gate.planState) })
      }
      return toolFailure(gate.code as string, { label: labelFor(task) })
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

  // 停止（原 task_stop 的实现，行为不变）。
  const stopTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const found = mainTask(exec, args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    // 「已收尾」判据与面板 stop 同源（stopIsIdempotent = releases 能力）：done/failed/cancelled/orphaned
    // 都不该再迁一次。0.19.x 这里用的是不含 failed 的「流程终态」，于是对失败任务执行停止会把它
    // 改成「已取消」，抹掉失败信息（审计 §2.3.2 第 3 条）。
    if (stopIsIdempotent(task)) {
      return toolFailure('STOP_TASK_ENDED', { label: labelFor(task), statusLabel: labelOf(task.status) })
    }
    if (task.status === 'pending' || task.status === 'waiting_dep') {
      queue.remove(task.id)
      transition(db, task.id, 'cancelled')
      releaseTaskSession(task)
      releaseWriteHold(task.id) // S10'：stop（排队/等前置）是终态动作，允许无 token 强清占位
      queue.pump()
      cleanupWorktree?.(getTask(db, task.id))
      return task.status === 'waiting_dep'
        ? `任务「${labelFor(task)}」已取消（还在等待前置任务）。`
        : `任务「${labelFor(task)}」已取消（还在排队，没有派发出去）。`
    }
    if (task.target !== null && task.target !== undefined) {
      // 停止失败也要把任务标掉：用户要的是「停」，不是让 stop 抛错卡住。
      try {
        await dispatcher.stop(task.target, task.id, task.coordinator_session)
      } catch (error) {
        log('task.stop.failed', { taskId: task.id, sessionId: task.session_id, detail: { reason: reasonOf(error) } })
        // dispatch.stop 的 finally 已尽力清 goal；自定义派发器/极端路径再兜一次（幂等）。
        void goalBridge?.clear?.(task.id, task.target)
      }
    }
    queue.remove(task.id)
    transition(db, task.id, 'cancelled')
    releaseTaskSession(task)
    releaseWriteHold(task.id) // S10'：stop（有会话）是终态动作，允许无 token 强清占位
    queue.pump()
    cleanupWorktree?.(getTask(db, task.id))
    return `任务「${labelFor(task)}」已停止。`
  }

  // 重派（原 task_retry 的实现，行为不变）。
  const retryTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const found = mainTask(exec, args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    // 判定序列与面板层同一份（src/task/actions.ts）；工具层不判「主会话失效先拒绝」（保持历史行为：建完再标 failed）。
    const plan = planRetry({
      db,
      task,
      mode: config?.sameDirGuard,
      defaultDir: defaultDir(),
      labelFor,
      statusLabelOf: labelOf,
    })
    if (plan.ok !== true) {
      if (plan.log !== undefined) log('task.retry.rejected', { taskId: task.id, detail: { ...plan.log, callId: exec?.callId } })
      return toolFailure(plan.code, plan.fields)
    }
    if ('existing' in plan && plan.existing !== undefined) {
      return `任务「${labelFor(task)}」已有活跃重派「${taskLabelWithRef(plan.existing)}」（${labelOf(plan.existing.status)}），未重复重派。`
    }
    const ready = plan as RetryReady
    if (ready.note !== '') {
      log('task.retry.concurrent-write', {
        taskId: task.id,
        detail: { mode: ready.mode, targetDir: ready.retryTarget ?? null, callId: exec?.callId },
      })
    }
    const current = status()
    // G1：旧尝试的目标到此为止（failed/orphaned），清掉后再建新任务；新子会话派发时重新 create。
    void goalBridge?.clear?.(task.id, task.session_id)
    const retried = taskAfter(createTask(db, retryTaskPayload({
      task,
      plan: ready,
      artifactRoot: workspaceRoot(),
      coordinatorSession: attributorOf(exec),
    })))
    log('task.retry', {
      taskId: retried.id,
      sessionId: current.id,
      detail: { retryOf: task.id, dependsOn: ready.depends.ids, status: retried.status, access: retried.access ?? null, callId: exec?.callId },
    })
    // P1：重派也走借条（与 task_create / 面板重派同口径）。
    writeRetryBrief(db, retried)
    if ((current.anyLive ?? current.live) === false) {
      const message = invalidHint() === '' ? toolFailure('MAIN_SESSION_UNAVAILABLE') : invalidHint()
      log('task.spawn.failed', { taskId: retried.id, agentId: exec?.agent?.id, detail: { error: message, retryOf: task.id } })
      transition(db, retried.id, 'failed', { error: message })
      throw new Error(message)
    }
    if (retried.status === 'waiting_dep') {
      return `任务「${labelFor(task)}」已重派为「${taskLabelWithRef(retried)}」，等待前置任务完成后派发。`
    }
    const outcome = await queue.enqueueAndPump(retried.id)
    const resultTask = outcome.task
    if (resultTask?.status === 'failed') throw new Error(resultTask.error ?? toolFailure('RETRY_FAILED', {}))
    const hint = invalidHint()
    const notes = hint === '' ? '' : `\n${hint}`
    if (resultTask?.status === 'running') {
      return `任务「${labelFor(task)}」已重派为「${taskLabelWithRef(retried)}」，子会话 ${resultTask.target}。${notes}`
    }
    const ahead = Math.max(outcome.position - 1, 0)
    return `任务「${labelFor(task)}」已重派为「${taskLabelWithRef(retried)}」，前面还有 ${ahead} 个任务在排队。${notes}`
  }

  // 续跑（v0.24，原会话冷恢复）：resume = 同 task_id + 同一子会话（失败/额度中断/重启孤儿的默认出口）；
  // retry = 新任务 + 新子会话（上下文污染、换检出/权限、会话不可达时用）。纪律（真机踩过的反面）：
  // 投递失败**绝不静默新建任务**——任务留在原状态，由协调者决定改派。
  const resumeTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const found = mainTask(exec, args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    const history = countTaskMessages(db, task.id)
    if (task.delivery_pending) return '交付收集中，暂不能续跑。'
    // P0-2：续跑也会重新拿写根（原会话冷恢复后就能写 target），必须与追问/建任务走**同一次判定**。
    // 以前这里完全绕过判定：同一目录上一条活跃任务在写，resume 照样投进去，两个子会话互相覆盖。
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
    // P1：续跑指令正文同样只留借条（宿主 user/message 是真源）。
    // P1-4（审计 2026-11-23）：借条行先落、hold 后占（addMessage 抛错不留泄漏的 hold）。
    const resumeBody = compactMessage('resume', body)
    const planApproved = needsPlanWriteSwitch(task)
    const seq = addMessage(db, task.id, { kind: 'resume', rendered: resumeBody.rendered, meta: { ...(resumeBody.meta ?? {}), delivery: 'pending', from, stopReason: task.last_stop_reason } })
    // guard 通过 → 先占住目标，再 await 投递（失败/成功都释放；状态纪律不变：投递成功才迁 running）。
    // owner token 固定 `tool:<callId>`：与 messageTask 同口径，释放只放自己那一条。
    const holdToken = toolHoldToken(exec)
    const releaseHold = holdWriteDomain(task, holdToken, {
      signalLog: error => log('task.resume.hold-release-failed', { taskId: task.id, detail: { error: reasonOf(error) } }),
    })
    let messageId
    try {
      // 与追问同一条投递链：dispatch.send 内部就是冷恢复 + 幂等补沙箱 / target 可写根 / goal。
      const sent = await sendFollowup(
        task.target,
        body,
        exec?.signal,
        taskTargetDir(task) || undefined,
        task.id,
        // P0-2（审计）：计划任务未批准时也按只读投递（= 不注册可写根），否则批准前就会注册可写根。
        dispatchReadOnly(task),
        objectiveForMessage(task.goal, body),
        task.access === 'full' ? 'full' : undefined,
        // planPhase：计划阶段把沙箱补成 workspace-write（$TMPDIR/scratch 可写），但仍不注册可写根。
        // coordinatorSession（0.36.0）：parent/默认 cwd 用任务自己的协调者；它没打开时给可读失败。
        { planApproved, planPhase: planPhaseMode(task), attemptKey: `resume:${task.id}:${seq}`, coordinatorSession: task.coordinator_session },
      )
      messageId = normalizeMessageId(sent)
    } catch (error) {
      if (codeOf(error) === WRITE_DOMAIN_DENIED) {
        // chokepoint 竞态：消息没发出去。状态、死因、resume_count 全不变（与投递失败同一纪律）。
        const denied = reasonOf(error)
        setMessageDelivery(db, task.id, seq, 'failed', { error: denied })
        // 与追问路径同口径：借条标 failed 之外还要留一条 delivery_failed（否则详情抽屉只看到一条没标记的借条）。
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[续跑投递失败] ${denied}` })
        log('task.resume.rejected', { taskId: task.id, sessionId: task.session_id, detail: { reason: 'write-domain-denied' } })
        return toolFailure('RESUME_WRITE_CONFLICT', { label: labelFor(task), reason: denied })
      }
      const reason = reasonOf(error)
      setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
      addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[续跑投递失败] ${reason}` })
      log('task.resume.failed', { taskId: task.id, sessionId: task.session_id, detail: { reason, from, history } })
      // 0.36.0：创建者协调者没打开 → 续跑不成立（不迁状态、不改死因），回可读中文。
      if (codeOf(error) === 'COORDINATOR_OFFLINE') return `未续跑（任务状态不变）：${reason}`
      // 不新建、不改状态：原状态与死因都留着。不可达是终局（只能换新会话）→ 专门错误码并指 retry；
      // 其余投递错误可能是暂时的，回执里留「可再试一次 resume」的口子。
      return toolFailure(isUnreachable(error) ? 'RESUME_UNREACHABLE' : 'RESUME_DELIVERY_FAILED', { label: labelFor(task), reason })
    } finally {
      releaseHold()
    }
    // —— post-send：续跑投递已是事实。这里整段只记账，任何异常只 log，绝不把「已投递」变成「投递失败」 ——
    // （与 messageTask 的 post-send 同一纪律：记账失败只是台账少一笔，不能让上层以为要重发。）
    try {
      setMessageDelivery(db, task.id, seq, 'delivered', { messageId: messageId ?? null })
      // 投递成功才迁状态（gate 已保证这条边存在）。清死因/关闭原因（done(timeout) 续跑后不再是「已关闭」、
      // 旧问题也不再有效）——都跟下一次结算重新写。
      transition(db, task.id, 'running', { error: null, lastStopReason: null, closeReason: null })
      clearTaskQuestion(db, task.id)
      // 续跑也是「协调者在等回报」：冷恢复后子会话的第一份 progress 同样必达（不然续跑完还是看不见）。
      markReportExpected(db, task.id)
      incrementAttempts(db, task.id)
      touchTask(db, task.id)
      log('task.resume', { taskId: task.id, sessionId: task.session_id, detail: { from, history, stopReason: task.last_stop_reason } })
      // 如实说清代价：只读任务续跑仍是 read-only（见 docs/LIMITATIONS.md）；历史过长建议 retry（软阈值不拦截）。
      const readOnlyNote = task.read_only === true && isPlanTask(task) !== true
        ? '\n注意：该任务是只读任务（sandbox:"readonly"），续跑后子会话仍是 read-only 沙箱、写操作会被拒；要落地执行请重派可写任务。'
        : ''
      const longNote = gate.warn === 'history_too_long'
        ? `\n注意：历史已有 ${history} 条消息（> ${RESUME_HISTORY_THRESHOLD}），冷恢复会重放整段历史，成本可能高于新派；`
          + '建议改用 task_message({ action: \'retry\' }) 新开一条（resume 仍可显式调用）。'
        : ''
      // 不写 resume_count：那一列是**自动续跑**的预算（`src/auto-resume.js`），手动 resume 不该吃掉它。
      return `已续跑任务「${labelFor(task)}」：在原会话 ${task.target} 上冷恢复继续（「${labelOf(from)}」→「进行中」）。`
        + (task.last_stop_reason === null ? '' : `\n上次结束原因：${task.last_stop_reason}`)
        + readOnlyNote + longNote
    } catch (error) {
      // 投递已成功：记账失败只是台账少一笔，绝不能让它变成「投递失败」触发上层重发。
      log('task.resume.post-send-failed', { taskId: task.id, detail: { error: reasonOf(error), callId: exec?.callId } })
      return `已续跑任务「${labelFor(task)}」：在原会话 ${task.target} 上冷恢复继续；投递已成功，但投递后的台账记账失败（不影响已投递）：${reasonOf(error)}`
    }
  }

  // 确认交付（原 task_close 的实现，行为不变）。
  const closeTask = async (args: ToolArgs, exec: ToolExecContext) => {
    const found = mainTask(exec, args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    const outcome = closeDelivered({
      db,
      taskId: task.id,
      // P2-3：工具确认 = 协调者确认（与面板 `panel` / 超时 `timeout` 区分，落 accepted_by）。
      reason: CLOSE_REASONS.coordinator,
      by: 'coordinator',
      releaseSession: releaseTaskSession,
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
    wrap('task_message', '子任务动作统一入口；每个 action 的语义、前置与副作用见 action 字段。task_id 必填，message 仅 message/resume 可选。', objectSchema({
      task_id: str('任务编号'),
      action: {
        type: 'string',
        enum: MESSAGE_ACTIONS,
        description: '动作：message（默认，追加消息/续派；计划任务上只记讨论或转修订，不批准）｜approve（显式批准计划：只记账（plan_state=approved + 审批审计 + 清问题），沙箱在下一次续派时切回可写）｜resume（续跑原会话：同任务同子会话冷恢复，用于失败/会话丢失后接着干）｜stop（停止任务，吸收原 task_stop）｜retry（重派 failed/orphaned：新任务新会话，吸收原 task_retry）｜close（确认已交付待确认 → done，吸收原 task_close）',
      },
      message: str('要追加的内容（action:"message" 必填；action:"resume" 可选，作为本轮续跑指示）。用户追加调整时先按协调者 policy 评估（'
        + `${CHANGE_REVIEW_FIELDS}）并取得确认，消息里写清新方向、不动的部分、验收是否变`),
    }), async (args, exec) => {
      const action = typeof args.action === 'string' ? args.action.trim() : ''
      if (action === 'approve') return approveTask(args, exec)
      if (action === 'resume') return resumeTask(args, exec)
      if (action === 'stop') return stopTask(args, exec)
      if (action === 'retry') return retryTask(args, exec)
      if (action === 'close') return closeTask(args, exec)
      if (action !== '' && action !== 'message') {
        return `action 只能是 ${MESSAGE_ACTIONS.join(' / ')}（默认 message）：收到的是 ${JSON.stringify(args.action)}。`
          + '旧的 task_stop / task_retry / task_close 已并入本工具，分别对应 action: "stop" / "retry" / "close"（映射见 CHANGELOG「P1-B 工具面 15 → 10」）；'
          + '计划批准用 action: "approve"。'
      }
      // message 动作必须有内容：旧 task_message 允许空串（等于「什么都没说」却改了状态），这里顺手收紧，
      // 顺带把「你是不是想 stop/retry/close」说清楚，别让旧调用只拿到一句「缺参数」。
      const text = typeof args.message === 'string' ? args.message : ''
      if (text.trim() === '') {
        return 'action:"message" 需要 message（要追加的内容）。'
          + '要停止 / 重派 / 确认完成请分别传 action: "stop" / "retry" / "close"——这三个动作吸收自已删除的 task_stop / task_retry / task_close（旧名 → 新调用见 README「工具迁移映射」）。'
      }
      return messageTask(args, exec)
    })
  )
}

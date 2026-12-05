// `task_message`：子任务动作统一入口（message / approve / resume / stop / retry / close）。
//
// 六个 action 的业务实现一字未改，只是从 src/tools.js 的 createTools 闭包搬进本文件的工厂作用域：
// 入口仍按 action 分派（见文件末尾的 wrap），本文件独占这六个动作的实现与投递 helper。

import { randomUUID } from 'node:crypto'
import { toolFailure, WRITE_DOMAIN_DENIED } from '../action-errors.js'
import { ensureArtifactDirectory } from '../artifact-store.js'
import { renderBriefForTask } from '../brief.js'
import { CHANGE_REVIEW_FIELDS, DELIVERY_LINES, PLAN_MESSAGE_NOTES } from '../copy.js'
import { CLOSE_REASONS, closeDelivered, closeReasonLabel } from '../delivered.js'
import { dependencyState, validateDepends } from '../deps.js'
import { normalizeMessageId } from '../dispatch.js'
import { objectiveForMessage } from '../goal.js'
import { addMessage, createTask, getTask, lastSentMessageId, listTasks, retryChainIds, setMessageDelivery, setTaskError, touchTask, transition, incrementAttempts, clearTaskQuestion, countTaskMessages, markReportExpected, setPlanState } from '../ledger.js'
import { compactMessage } from '../message-body.js'
import { followupGate, stopIsIdempotent } from '../panel-gates.js'
import { approvalNote, dispatchReadOnly, isPlanTask, needsPlanWriteSwitch, planApproveGate, planPhaseMode, planStateOf, PLAN_STATE_LABEL, recordApproval } from '../plan-mode.js'
import { RESUME_HISTORY_THRESHOLD, resumeGate, resumePrompt } from '../resume.js'
import { canTransition, statusLabel } from '../state.js'
import { taskLabelWithRef } from '../task-label.js'
import { TASK_REF_UNKNOWN } from '../task-ref.js'
import { objectSchema, str, wrap } from '../tool-kit.js'
import { retryWorktreeOf } from '../worktree.js'
import { decideCreate, decideFollowup, decideRegrant } from '../write-gate.js'
import { checkoutRejection, taskTargetDir } from '../write-guard.js'
import { acquireWriteHold, releaseWriteHold, touchWriteHold } from '../write-hold.js'
import { RESUME_STATUS, RETRYABLE_STATUS, TERMINAL_STATUS, WAITING_STATUS, labelOf } from './shared.js'

const MESSAGE_ACTIONS = ['message', 'approve', 'resume', 'stop', 'retry', 'close']

export function createTaskMessageTool(deps) {
  const {
    db, dispatcher, queue, config, logger, goalBridge, cleanupWorktree, findTaskInput, labelFor, log,
    workspaceRoot, defaultDir, status, invalidHint, attributorOf, requireMain, unbound, UNBOUND_HINT,
  } = deps

  // targetDir 用于续派前幂等补注册 target 可写根（resume 后 session 对象会换，旧授权不生效）。
  // readOnly 用于只读任务续派时幂等补设沙箱（只读任务不注册可写根）；access='full' 同理补设 danger-full-access。
  // options（第 9 参）：`{ planApproved?, messageId?, attemptKey? }` —— 已批准计划任务的写入意图与投递幂等链。
  const sendFollowup = async (target, message, signal, targetDir, taskId, readOnly, objective, access, options) => {
    if (typeof dispatcher.sendReliable === 'function') return dispatcher.sendReliable(target, message, signal, targetDir, taskId, readOnly, objective, access, options)
    return dispatcher.send(target, message, signal, targetDir, taskId, readOnly, objective, access, options)
  }
  // 投递期间的写域 owner token（S10'）：工具投递用 `tool:<callId>`，缺失回退一次性随机串；
  // acquire 与**所有** release（成功/失败/planSandbox 提前/finally）共用同一个 token——否则 finally 一次就误放别人的占位。
  const toolHoldToken = exec => `tool:${typeof exec?.callId === 'string' && exec.callId !== '' ? exec.callId : randomUUID()}`
  // 占住写域 + 30s 心跳（`await send` 可能跨多秒）；返回幂等的释放函数（带自己的 token，绝不抛）。
  const holdWriteDomain = (task, ownerToken, { signalLog } = {}) => {
    acquireWriteHold({
      taskId: task.id,
      ownerToken,
      targetDir: taskTargetDir(task),
      writeScopes: task.write_scopes,
      checkoutPath: task.worktree_path,
    })
    const heartbeat = setInterval(() => {
      try { touchWriteHold(task.id, ownerToken) } catch { /* 续期失败只影响 TTL */ }
    }, 30_000)
    heartbeat.unref?.()
    let released = false
    return () => {
      if (released) return
      released = true
      clearInterval(heartbeat)
      try {
        releaseWriteHold(task.id, ownerToken)
      } catch (error) {
        signalLog?.(error)
      }
    }
  }
  // 「已交付待确认」交付那一刻就释放可写根（同目录才能新建任务）；追问/续派投递成功后由
  // dispatch.send 幂等重建，真终态再兜一次释放。参数可以是任务行，也可以直接是子会话 id。
  const releaseTaskSession = task => {
    const id = typeof task === 'string' ? task : (task?.session_id ?? task?.target)
    if (id === null || id === undefined || id === '') return
    try {
      dispatcher.releaseWritableRoots?.(id)
    } catch { /* 释放失败不影响任务状态 */ }
  }

  // 子会话彻底不可达（被删/不是直接子级）才标 orphaned；协调者未加载不是孤儿。
  const UNREACHABLE_CODES = new Set([
    'NOT_FOUND', 'SUBAGENT_NOT_FOUND', 'UNAUTHORIZED', 'CONTINUATION_UNAVAILABLE', 'UNSUPPORTED_CAPABILITY',
  ])
  const isUnreachable = error => {
    if (UNREACHABLE_CODES.has(error?.code)) return true
    const message = error?.message ?? ''
    if (/未找到协调者会话/.test(message)) return false
    return /not a direct child|does not exist|doesn't exist|not found|会话不存在|子会话不可达/i.test(message)
  }

  // —— P1-B：合并工具的内部实现（工具面 15 → 10）——
  //
  // 收缩只换**入口**，不换语义：stop / retry / close / inbox / history / project 六段实现原样搬到这里，
  // 由 `task_message` 的 `action`、`task_list` 的 `view`、`context` 的 `mode` 分派。搬动时一个字都没改，
  // 所以「同 fixture 同输出」可断言（见 test/tools.test.js 的等价用例）；旧名已删，调用时由
  // index.js 的执行层 guard 返回可读迁移提示（src/tool-migrations.js）。

  // 追加消息（原 task_message 的实现，行为不变）。
  const messageTask = async (args, exec) => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found = findTaskInput(args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    // 与面板「追加」按钮同源（src/panel-gates.js）：终态/等前置/待派发/失败/无会话各自给可执行提示。
    if (task.delivery_pending) return '交付收集中，暂不能追加；请等回合结束。'
    ensureArtifactDirectory(db, task, workspaceRoot())
    const gate = followupGate(task)
    if (gate.ok !== true) {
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
    }
    // P0-3：交付时已释放写根，追问会让原会话重新开工——投递前按 target / 写域复判（与面板「追加」同源）。
    // 被占用就不投递、不改状态、不写 followup 行：否则等于静默放行两个子会话写同一份工作树。
    const followupGuard = decideFollowup({ db, task, mode: config?.sameDirGuard, fallbackTarget: defaultDir() })
    if (followupGuard.action === 'reject') {
      log('task.followup.rejected', {
        taskId: task.id,
        sessionId: task.session_id,
        detail: {
          mode: followupGuard.mode,
          targetDir: task.target_dir ?? null,
          conflicts: [...followupGuard.targetConflicts, ...followupGuard.scopeConflicts, ...followupGuard.checkoutConflicts].map(({ task: item }) => item.id),
          callId: exec?.callId,
        },
      })
      return toolFailure('MESSAGE_WRITE_CONFLICT', { label: labelFor(task), reason: followupGuard.text })
    }
    if (followupGuard.note !== '') {
      log('task.followup.concurrent-write', {
        taskId: task.id,
        sessionId: task.session_id,
        detail: {
          mode: followupGuard.mode,
          targetDir: task.target_dir ?? null,
          conflicts: [...followupGuard.targetConflicts, ...followupGuard.scopeConflicts, ...followupGuard.checkoutConflicts].map(({ task: item }) => item.id),
          callId: exec?.callId,
        },
      })
    }
    // 已批准计划任务：投递即记账（B 语义）——写权限在 dispatch.send 的 post-send 授予，投递前不再切沙箱。
    const planApproved = needsPlanWriteSwitch(task)
    const message = args.message ?? ''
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
      signalLog: error => log('task.followup.hold-release-failed', { taskId: task.id, detail: { error: error?.message ?? String(error) } }),
    })
    let messageId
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
      if (error?.code === WRITE_DOMAIN_DENIED) {
        setMessageDelivery(db, task.id, seq, 'failed', { error: error?.message ?? String(error) })
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${error?.message ?? error}` })
        log('task.followup.rejected', {
          taskId: task.id,
          sessionId: task.session_id,
          detail: { reason: 'write-domain-denied', callId: exec?.callId },
        })
        return toolFailure('MESSAGE_WRITE_CONFLICT', { label: labelFor(task), reason: error?.message ?? String(error) })
      }
      const reason = error?.message ?? String(error)
      // 0.36.0（多协调者，用户拍板决策 3）：创建者协调者没打开 → 不投递、不改状态，回可读中文。
      if (error?.code === 'COORDINATOR_OFFLINE') {
        setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reason}` })
        log('task.followup.rejected', { taskId: task.id, detail: { reason: 'coordinator-offline', callId: exec?.callId } })
        return `未投递（任务状态不变）：${reason}`
      }
      setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
      addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reason}` })
      const current = getTask(db, task.id)
      if (isUnreachable(error) && canTransition(current.status, 'orphaned')) {
        log('task.orphaned', { taskId: task.id, sessionId: task.session_id, detail: { reason } })
        transition(db, task.id, 'orphaned', { error: `子会话不可达：${reason}` })
        releaseTaskSession(task)
        return toolFailure('MESSAGE_UNREACHABLE', { label: labelFor(task), reason })
      }
      if (current.status === 'waiting_user') {
        setTaskError(db, task.id, reason)
      } else if (current.status === 'delivered') {
        // 待确认任务追问失败：交付结果还在，保持 delivered 只记原因，别把它降级成等待/失败。
        setTaskError(db, task.id, reason)
      } else if (canTransition(current.status, 'waiting_user')) {
        transition(db, task.id, 'waiting_user', { error: reason })
      } else {
        transition(db, task.id, 'failed', { error: reason })
        releaseTaskSession(task)
      }
      return toolFailure('MESSAGE_DELIVERY_FAILED', { label: labelFor(task), reason })
    } finally {
      releaseHold()
    }
    // —— post-send：消息已是事实。这里整段只记账，任何异常只 log，绝不把「已投递」变成「失败」 ——
    try {
      setMessageDelivery(db, task.id, seq, 'delivered', {
        messageId: messageId ?? null,
        planWrite: planApproved ? (dispatcher.planWriteInfo?.(task.target)?.state ?? null) : null,
      })
      touchTask(db, task.id)
      // 追问必达（t-99d4a98c）：投递成功 = 协调者在等这条任务的下一份回报。下一份 progress 不看
      // 通知水位、立刻送达（判据在 task_report → notify.push 的 answeredFollowup）。
      markReportExpected(db, task.id)
      const current = getTask(db, task.id)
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
        ? '\n注意：该任务是只读任务（readOnly），续派后子会话仍是 read-only 沙箱、写操作会被拒。'
          + '要落地执行请二选一：①新派一个可写任务（不要依赖本任务续派）；②下次用 planFirst 计划任务，用 action:\'approve\' 批准后同一会话会切回可写。'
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
      log('task.followup.post-send-failed', { taskId: task.id, detail: { error: error?.message ?? String(error), callId: exec?.callId } })
      return `已把消息追加给任务「${labelFor(task)}」（子会话 ${task.target}）；投递已成功，但投递后的台账记账失败（不影响已投递）：${error?.message ?? error}`
    }
  }

  // 「现在为什么不能批准」的一句人话（按计划态/任务态分别说下一步等什么）。
  const approveWaitingDetail = (task, planState) => {
    const planLabel = PLAN_STATE_LABEL[planState] ?? planState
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
  const approveTask = async (args, exec) => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found = findTaskInput(args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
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
      const info = typeof dispatcher?.retryPlanGrant === 'function'
        ? dispatcher.retryPlanGrant(task.target, {
          taskId: task.id,
          targetDir: taskTargetDir(task),
          messageId: lastSentMessageId(db, task.id) ?? undefined,
        })
        : { state: 'unknown' }
      log('task.plan.regrant', {
        taskId: task.id,
        sessionId: task.target,
        detail: { state: info?.state ?? null, reason: info?.reason ?? null, callId: exec?.callId },
      })
      return `任务「${labelFor(task)}」${approvalNote({ ok: true, already: true, deferred: info?.state !== 'granted' })}`
    }
    const result = recordApproval({ db, task, log, acceptedBy: 'coordinator' })
    return `任务「${labelFor(task)}」${approvalNote(result)}`
  }

  // 停止（原 task_stop 的实现，行为不变）。
  const stopTask = async (args, exec) => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found = findTaskInput(args.task_id)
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
        log('task.stop.failed', { taskId: task.id, sessionId: task.session_id, detail: { reason: error?.message ?? String(error) } })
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
  const retryTask = async (args, exec) => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found = findTaskInput(args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    if (!RETRYABLE_STATUS.has(task.status)) {
      return toolFailure('RETRY_NOT_ALLOWED', { label: labelFor(task), statusLabel: labelOf(task.status) })
    }
    // 幂等：同一失败任务已有活跃重派 → 直接返回那一条（与面板 retry 同一口径，双击不会建第二条）。
    const existing = listTasks(db, { active: true }).find(item => item.retry_of === task.id)
    if (existing !== undefined) {
      return `任务「${labelFor(task)}」已有活跃重派「${taskLabelWithRef(existing)}」（${labelOf(existing.status)}），未重复重派。`
    }
    // 排除自己 + `retry_of` 链上的祖先/子孙：`waiting_user` 也是活跃态，且链上旧尝试与当前任务
    // title/goal 逐字相同（重派沿用原 brief）；只有**链外**的同名同目标活跃任务才算重复。
    const chain = retryChainIds(db, task.id)
    const duplicate = listTasks(db, { active: true })
      .find(item => !chain.has(item.id) && item.title.trim() === task.title.trim() && item.goal.trim() === task.goal.trim())
    if (duplicate !== undefined) {
      return toolFailure('RETRY_DUPLICATE_ACTIVE', {
        label: taskLabelWithRef(duplicate),
        statusLabel: labelOf(duplicate.status),
      })
    }
    const current = status()
    const depends = validateDepends(db, task.depends_on)
    if (depends.ok === false) return toolFailure('RETRY_DEPENDS_INVALID', { reason: depends.error })
    const depState = dependencyState(db, { depends_on: depends.ids })
    // P9：隔离任务重派复用原检出（目录还在就复用，被清理过按原基线重建）；普通任务零变化。
    const retryWorktree = retryWorktreeOf(task)
    const retryTarget = retryWorktree === null ? task.target_dir : (task.brief?.target ?? task.target_dir)
    // P0-2：重派等于「给新任务写权限」，以前完全绕过写域判定（`decideWriteGuard` 只在 task_create 里）。
    // 这里用**同一个门面**在同一个同步段里判完再建（中间没有 await，并发也不会一起通过）。
    // 隔离任务（复用/新建检出）不占原 target → 跳过 target/写域判定，改成判它要复用的检出有没有被占。
    const isolatedRetry = retryWorktree !== null
    const retryGuard = decideCreate({
      db,
      // F：无 target 的老任务按协调者 cwd 归一（判定口径与派发一致）。
      target: retryTarget ?? defaultDir(),
      scopes: task.write_scopes,
      dependsOn: depends.ids,
      mode: config?.sameDirGuard,
      skipChecks: isolatedRetry || task.read_only === true,
    })
    if (retryGuard.action === 'reject') {
      log('task.retry.rejected', {
        taskId: task.id,
        detail: {
          reason: retryGuard.targetConflicts.length > 0 ? 'same-dir' : 'write-scope',
          mode: retryGuard.mode,
          targetDir: retryTarget ?? null,
          conflicts: [...retryGuard.targetConflicts, ...retryGuard.scopeConflicts].map(({ task: item }) => item.id),
          callId: exec?.callId,
        },
      })
      return toolFailure('RETRY_WRITE_CONFLICT', { label: labelFor(task), reason: retryGuard.text })
    }
    if (retryGuard.note !== '') {
      log('task.retry.concurrent-write', {
        taskId: task.id,
        detail: { mode: retryGuard.mode, targetDir: retryTarget ?? null, callId: exec?.callId },
      })
    }
    // 复用检出：同一份 worktree 被另一条活跃任务占着 → 两个子会话会互相踩 git 索引，必须拒。
    if (isolatedRetry && retryWorktree.state === 'reused') {
      const regrant = decideRegrant({ db, task, kind: 'retry', mode: config?.sameDirGuard, fallbackTarget: defaultDir() })
      if (regrant.action === 'reject' && regrant.checkoutConflicts.length > 0) {
        log('task.retry.rejected', {
          taskId: task.id,
          detail: { reason: 'checkout-busy', path: retryWorktree.path ?? null, conflicts: regrant.checkoutConflicts.map(({ task: item }) => item.id), callId: exec?.callId },
        })
        return toolFailure('RETRY_WRITE_CONFLICT', {
          label: labelFor(task),
          reason: checkoutRejection({ path: retryWorktree.path, conflicts: regrant.checkoutConflicts }),
        })
      }
    }
    // G1：旧尝试的目标到此为止（failed/orphaned），清掉后再建新任务；新子会话派发时重新 create。
    void goalBridge?.clear?.(task.id, task.session_id)
    const retried = createTask(db, {
      artifactRoot: workspaceRoot(),
      brief: task.brief,
      coordinatorSession: attributorOf(exec),
      targetDir: retryTarget,
      readOnly: task.read_only === true,
      // P8：计划任务重派后重新走一次计划阶段（新会话要重新探索/批准）。
      planFirst: task.plan_first === true,
      planState: task.plan_first === true ? 'planning' : 'none',
      // per-task 访问级别跟着原任务走（重派是同一次尝试的延续，不该静默降级成默认策略）。
      access: task.access === 'full' ? 'full' : null,
      // P2-2：续跑预算同样跟着原任务走（重派不改续跑语义）。
      goalRounds: task.goal_rounds ?? 0,
      worktree: retryWorktree,
      // P2-4：官方 Team 板关联跟着原任务走（重派是同一次尝试的延续；CAS 基线仍用创建时的 revision，
      // 真冲突时反写会重读一次再试一次，不会因为重派就永远写不进去）。
      teamTask: task.team_task_id === null ? null : { id: task.team_task_id, revision: task.team_task_revision },
      retryOf: task.id,
      dependsOn: depends.ids,
      groupId: task.group_id,
      writeScopes: task.write_scopes,
      priority: task.priority,
      status: depState.ready ? 'pending' : 'waiting_dep',
    })
    log('task.retry', {
      taskId: retried.id,
      sessionId: current.id,
      detail: { retryOf: task.id, dependsOn: depends.ids, status: retried.status, access: retried.access ?? null, callId: exec?.callId },
    })
    // P1：重派也走借条（与 task_create / 面板重派同口径）。
    const retriedBrief = compactMessage('brief', renderBriefForTask(retried))
    addMessage(db, retried.id, { kind: 'brief', rendered: retriedBrief.rendered, meta: retriedBrief.meta })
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
  const resumeTask = async (args, exec) => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found = findTaskInput(args.task_id)
    if (found.ok !== true) return found.message
    const task = found.task
    const history = countTaskMessages(db, task.id)
    if (task.delivery_pending) return '交付收集中，暂不能续跑。'
    ensureArtifactDirectory(db, task, workspaceRoot())
    const gate = resumeGate(task, { history })
    if (gate.ok !== true) {
      if (gate.reason === 'closed') return toolFailure('RESUME_CLOSED', { label: labelFor(task), closeReason: closeReasonLabel(task.close_reason) ?? '已确认' })
      if (gate.reason === 'no_session') return toolFailure('RESUME_NO_SESSION', { label: labelFor(task) })
      if (gate.reason === 'checkout_cleaned') return toolFailure('RESUME_CHECKOUT_CLEANED', { label: labelFor(task) })
      return toolFailure('RESUME_NOT_ALLOWED', { label: labelFor(task), statusLabel: labelOf(task.status) })
    }
    const text = typeof args.message === 'string' ? args.message.trim() : ''
    const body = resumePrompt(task, { history, message: text })
    const from = task.status
    // P0-2：续跑也会重新拿写根（原会话冷恢复后就能写 target），必须与追问/建任务走**同一次判定**。
    // 以前这里完全绕过判定：同一目录上一条活跃任务在写，resume 照样投进去，两个子会话互相覆盖。
    const regrant = decideRegrant({ db, task, kind: 'resume', mode: config?.sameDirGuard, fallbackTarget: defaultDir() })
    if (regrant.action === 'reject') {
      log('task.resume.rejected', {
        taskId: task.id,
        sessionId: task.session_id,
        detail: {
          mode: regrant.mode,
          targetDir: task.target_dir ?? null,
          conflicts: [...regrant.targetConflicts, ...regrant.scopeConflicts, ...regrant.checkoutConflicts].map(({ task: item }) => item.id),
          callId: exec?.callId,
        },
      })
      return toolFailure('RESUME_WRITE_CONFLICT', { label: labelFor(task), reason: regrant.text })
    }
    if (regrant.note !== '') {
      log('task.resume.concurrent-write', {
        taskId: task.id,
        sessionId: task.session_id,
        detail: { mode: regrant.mode, targetDir: task.target_dir ?? null, callId: exec?.callId },
      })
    }
    // P1：续跑指令正文同样只留借条（宿主 user/message 是真源）。
    // P1-4（审计 2026-11-23）：借条行先落、hold 后占（addMessage 抛错不留泄漏的 hold）。
    const resumeBody = compactMessage('resume', body)
    const planApproved = needsPlanWriteSwitch(task)
    const seq = addMessage(db, task.id, { kind: 'resume', rendered: resumeBody.rendered, meta: { ...(resumeBody.meta ?? {}), delivery: 'pending', from, stopReason: task.last_stop_reason } })
    // guard 通过 → 先占住目标，再 await 投递（失败/成功都释放；状态纪律不变：投递成功才迁 running）。
    // owner token 固定 `tool:<callId>`：与 messageTask 同口径，释放只放自己那一条。
    const holdToken = toolHoldToken(exec)
    const releaseHold = holdWriteDomain(task, holdToken, {
      signalLog: error => log('task.resume.hold-release-failed', { taskId: task.id, detail: { error: error?.message ?? String(error) } }),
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
      if (error?.code === WRITE_DOMAIN_DENIED) {
        // chokepoint 竞态：消息没发出去。状态、死因、resume_count 全不变（与投递失败同一纪律）。
        setMessageDelivery(db, task.id, seq, 'failed', { error: error?.message ?? String(error) })
        log('task.resume.rejected', { taskId: task.id, sessionId: task.session_id, detail: { reason: 'write-domain-denied' } })
        return toolFailure('RESUME_WRITE_CONFLICT', { label: labelFor(task), reason: error?.message ?? String(error) })
      }
      const reason = error?.message ?? String(error)
      setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
      addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[续跑投递失败] ${reason}` })
      log('task.resume.failed', { taskId: task.id, sessionId: task.session_id, detail: { reason, from, history } })
      // 0.36.0：创建者协调者没打开 → 续跑不成立（不迁状态、不改死因），回可读中文。
      if (error?.code === 'COORDINATOR_OFFLINE') return `未续跑（任务状态不变）：${reason}`
      // 不新建、不改状态：原状态与死因都留着。不可达是终局（只能换新会话）→ 专门错误码并指 retry；
      // 其余投递错误可能是暂时的，回执里留「可再试一次 resume」的口子。
      return toolFailure(isUnreachable(error) ? 'RESUME_UNREACHABLE' : 'RESUME_DELIVERY_FAILED', { label: labelFor(task), reason })
    } finally {
      releaseHold()
    }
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
      ? '\n注意：该任务是只读任务（readOnly），续跑后子会话仍是 read-only 沙箱、写操作会被拒；要落地执行请重派可写任务。'
      : ''
    const longNote = gate.warn === 'history_too_long'
      ? `\n注意：历史已有 ${history} 条消息（> ${RESUME_HISTORY_THRESHOLD}），冷恢复会重放整段历史，成本可能高于新派；`
        + '建议改用 task_message({ action: \'retry\' }) 新开一条（resume 仍可显式调用）。'
      : ''
    // 不写 resume_count：那一列是**自动续跑**的预算（`src/auto-resume.js`），手动 resume 不该吃掉它。
    return `已续跑任务「${labelFor(task)}」：在原会话 ${task.target} 上冷恢复继续（「${labelOf(from)}」→「进行中」）。`
      + (task.last_stop_reason === null ? '' : `\n上次结束原因：${task.last_stop_reason}`)
      + readOnlyNote + longNote
  }

  // 确认交付（原 task_close 的实现，行为不变）。
  const closeTask = async (args, exec) => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    if (unbound()) return UNBOUND_HINT
    const found = findTaskInput(args.task_id)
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
      completeGoal: closed => { void goalBridge?.complete?.(closed.id, closed.session_id) },
      cleanupWorktree,
      pump: () => queue.pump(),
      logger,
    })
    if (outcome.ok !== true) {
      const latest = outcome.task ?? task
      if (outcome.reason === 'not-found') return TASK_REF_UNKNOWN
      if (TERMINAL_STATUS.has(latest.status)) {
        return toolFailure('CLOSE_TASK_ENDED', { label: labelFor(latest), statusLabel: labelOf(latest.status) })
      }
      return toolFailure('CLOSE_NOT_DELIVERED', { label: labelFor(latest), statusLabel: labelOf(latest.status) })
    }
    log('task.close', { taskId: task.id, detail: { already: outcome.already === true } })
    return outcome.already === true
      ? `任务「${labelFor(outcome.task)}」已完成（无需重复确认）。`
      : `任务「${labelFor(outcome.task)}」已确认完成。`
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

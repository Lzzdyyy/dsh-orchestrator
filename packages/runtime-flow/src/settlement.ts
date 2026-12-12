// 结算上报（S1）：子会话结束/中断时自动把台账从 running 推到终态。
// 两段式终态：自然结束先落 delivered（已交付待确认），由协调者 task_message({ action: 'close' }) 或超时 sweeper 收成 done；
// 中断/异常仍直接落 cancelled/failed/orphaned；唯一例外是 `stopReason=error`——它先交给
// src/auto-resume.ts 冷恢复同一会话一次（用尽才落 waiting_user），免得一次异常结束把整条依赖链打断。
// 事件源有两个，都只做同一件事（重复到达由状态机天然幂等）：
//   1) dispatch.ts 的 subagent.settled / subagent.failed（本次派发的那次 activation）；
//   2) 平台 subagent/end 生命周期事件（含续派/冷恢复起的新 activation，见 docs/probes/stop-reason-probe.md）。
// stopReason 取值域来自平台类型：completed / aborted / error / max-tokens / refusal。
// 状态判定不在这里：`reduce(stateOf(task), { type: 'settle', … })` 是唯一一份（见 task/lifecycle.ts），
// 验收缺口 / 索引未存全只作为 `blocked` 原因传进去。
// B1：结算同时把子会话最后一条 assistant 消息落进台账（短内联 / 长写 reports 文件），
//     主会话用 task_status 就能读到全文，不必再打开子会话历史；delivered/done 上只补消息、不改状态。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  addMessage, findTaskBySession, getTask, getSetting, setTaskLastMessage, transitionDynamic, setTaskDeliveryPending, type Task,
} from '../../runtime-core/src/ledger.ts'
import {
  DEFAULT_STATE_TTL_DAYS, addMemory, projectKeyOf, taskLogText, TASK_LOG_KIND, LESSON_KIND, distillLessons,
} from '../../runtime-core/src/memory.ts'
// 链式自动放行（默认行为）：交付时仍有 waiting_dep 下游 → 复用确认入口收成 done（见 src/delivered.ts）。
import { autoCloseChainDelivered, type AutoCloseChainResult } from './delivered.ts'
// 统一资源释放：结算只按目标状态生成计划，具体端口由装配层注入。
import { planRelease, type ResourceTask } from '../../runtime-task/src/task/resources.ts'
import { applyReleasePlan, releasePortsOf } from '../../runtime-task/src/task/commit.ts'
// 自动放行的通知追加句（与 task_report 那条交付路径共用同一句）。
import { CHAIN_AUTO_NOTICE } from '../../kernel/src/copy.ts'
// P0-1：配了可执行验收的任务，自然结束也要有「本轮通过」的证据才能落 delivered（见 acceptanceGapOf）。
import { acceptanceGapOf } from '../../runtime-core/src/acceptance.ts'
// 写占位默认走真实现（与 closeDelivered 同源）：没注入端口时也要真的强清，而不是静默不生效。
import { releaseWriteHold as defaultReleaseWriteHold } from '../../runtime-task/src/write/hold.ts'
import { workspaceIndexSavedKey } from '../../runtime-task/src/workspace/scan.ts'
import { captureLastMessage, messageText, summarizeText, type CapturedLastMessage } from '../../runtime-core/src/last-message.ts'
import { statusLabel } from '../../kernel/src/state.ts'
import type { TaskStatus } from '../../kernel/src/status-facts.ts'
import type { AutoResumeOutcome } from './auto-resume.ts'
import { errorMessage, safeLogOf } from '../../kernel/src/util.ts'
import { reduce, stateOf, type LifecycleDecision } from '../../runtime-core/src/task/lifecycle.ts'
import { guard, noticeOf, quiet } from '../../runtime-task/src/task/effects.ts'

const stopReasonText = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** 索引未完整持久化时的死因（结算失败，可重试）。 */
const INDEX_REASON = '工作区索引未完整持久化（缺少有效 workspace_index 回报），可用 task_message({ action: "retry" }) 重试'

/** 结算器通知口。 */
export interface SettlementNotifier {
  push?: (item: Record<string, unknown>) => unknown
}

/** 结算器日志口。 */
export interface SettlementLogger {
  log?: (event: string, fields?: Record<string, unknown>) => unknown
}

/** 结算器看到的自动续跑钩子入参（比 auto-resume 的核心入参多带摘要与来源）。 */
const AutoResumeSchema = z.looseObject({
  task: z.custom<Task>(value => typeof value === 'object' && value !== null),
  stopReason: z.unknown().optional(), summary: z.string(), error: z.string().nullish(), source: z.string(),
})

export type SettlementAutoResumeInput = z.infer<typeof AutoResumeSchema>

export type SettlementAutoResume = (input: SettlementAutoResumeInput) => AutoResumeOutcome | undefined

export interface SettlementReporterOptions {
  db: DatabaseSync; notifier?: SettlementNotifier; logger?: SettlementLogger; labelFor?: (task: unknown) => string
  // B1 的旧参数（<state>/reports 落盘目录）：P1 起不再写文件（正文真源是宿主会话日志），
  // 保留入参只为不打断 index.js 的装配与老调用方。
  reportsDir?: unknown; releaseSession?: (id: string | null) => unknown; pump?: () => unknown
  // 统一资源释放的端口：没注入 = 只做旧口径（释放可写根 + goal 回调），不假装动其它资源。
  // `onTerminal(task, status)` 保留为兼容入口：只覆盖 goal 收口（complete/clear 都回传对应状态）。
  onTerminal?: (task: ResourceTask, status: string) => unknown
  completeGoal?: (task: ResourceTask) => unknown; clearGoal?: (task: ResourceTask, status: string) => unknown
  releaseWriteHold?: (taskId: string | null) => unknown; cleanupWorktree?: (task: ResourceTask) => unknown
  senderOf?: (sessionId: string | null) => unknown
  // 记忆生命周期：自动沉淀（done → lesson）也要用同一个状态事实 TTL 口径，
  // 否则 memoryStateTtlDays 只对 memory_note 生效、对自动经验不生效（两份口径）。
  stateTtlDays?: number
  // B：会话异常结束（stopReason=error）时的自动续跑钩子（`src/auto-resume.ts` 的 autoResume）。
  // **不注入 = 旧行为**（照旧落 failed）；index.js 装配时注入，测试可只测「不注入时逐字不变」。
  autoResume?: SettlementAutoResume
}

/** 一条结算事件的载荷（平台/派发两个事件源共用；边界校验交给 schema）。 */
const ReportInputSchema = z.object({
  taskId: z.string().nullish().catch(null), sessionId: z.string().nullish().catch(null), stopReason: z.unknown().optional(),
  output: z.unknown().optional(), lastMessage: z.unknown().optional(), error: z.unknown().optional(), source: z.string().optional().catch(undefined),
})

export type SettlementReportInput = z.infer<typeof ReportInputSchema>

/** 落库的最后一条消息（边界快照按这些字段断言）。 */
export interface SettlementLastMessageRef {
  stored: 'host'; bytes: number; chars: number; path: string | null; summary: string; digest: string
}

/** 台账借条 → 对外的 `lastMessage`（`path` 缺省归一成 null；三处返回值共用这一种拼法）。 */
const lastRefOf = (record: CapturedLastMessage): SettlementLastMessageRef => ({
  stored: record.stored, bytes: record.bytes, chars: record.chars,
  path: record.path ?? null, summary: record.summary, digest: record.digest,
})

/** 日志里的借条投影：只留体积三字段，不把摘要塞进日志。 */
const refLogOf = (record: Pick<SettlementLastMessageRef, 'stored' | 'bytes' | 'chars'>): Record<string, unknown> =>
  ({ stored: record.stored, bytes: record.bytes, chars: record.chars })

/** 结算成功/自动续跑共用的台账与回报载荷。 */
interface SettlementCarry {
  taskId: string; from: TaskStatus; to: TaskStatus; reason: string | null
  stopReason: unknown; summary: string; lastMessage: SettlementLastMessageRef | null; task: Task
}

/** 一次结算的返回（按 action 判别；成功成员字段必填，失败成员带机器可读 reason）。 */
export type SettlementReportResult =
  | { action: 'skipped'; reason: 'lookup-failed' | 'no-task' }
  | { action: 'skipped'; reason: 'not-running'; taskId: string; from: TaskStatus }
  | { action: 'captured'; taskId: string; from: TaskStatus; changed: boolean; lastMessage: SettlementLastMessageRef }
  | { action: 'failed'; reason: 'transition-failed'; taskId: string; from: TaskStatus }
  | ({ action: 'updated'; chainAuto: boolean } & SettlementCarry)
  | ({ action: 'auto-resumed' | 'waiting-user'; chainAuto: false } & SettlementCarry)

export interface SettlementReporter {
  report: (input?: SettlementReportInput) => SettlementReportResult
}

/**
 * 结算上报器。所有副作用（台账、消息、通知、可写根释放、队列补位）都在这里，调用方只喂事件。
 * 只改 running 的状态：waiting_user/waiting_auth 是故意停下的（子任务自己报了 blocked/needs_auth）。
 * 但 delivered / done 上仍要补写「最后一条消息」——子任务自己 task_report done 会先把状态推到
 * delivered，本回合的 settle 到这里时已经不在 running，不补写就永远拿不到它最后说了什么（B1 时序修复）。
 */
export function createSettlementReporter({
  db,
  notifier,
  logger,
  labelFor,
  releaseSession = () => {},
  pump = () => {},
  onTerminal = () => {},
  completeGoal,
  clearGoal,
  releaseWriteHold = defaultReleaseWriteHold,
  cleanupWorktree = () => {},
  senderOf = () => undefined,
  stateTtlDays = DEFAULT_STATE_TTL_DAYS,
  autoResume,
}: SettlementReporterOptions): SettlementReporter {
  const log = safeLogOf(logger)

  const notify = (task: Task, status: string, summary: string): void => {
    if (notifier === undefined) return
    guard(log, 'task.settle.notify-failed', task.id, () => {
      notifier.push?.(noticeOf(task, typeof labelFor === 'function' ? labelFor(task) : task.title, {
        // 版本 B / 交付确认：delivered 通知的 `task_message({action:'close', task_id: …})` 要填**引用**
        // （tk-xxxxxx），与 task_report 路径同口径——子会话自然结束（不自调 task_report）是最常见的收场路径。
        status,
        summary,
        // D5：结算是最常见的收场路径（子会话自然结束 → 自动判 done），通知不带产物
        // 就等于主路径永远拿不到 present 交付候选。
        sender: senderOf(task.session_id),
      }))
    })
  }

  // 资源释放端口：goal 的 complete / clear 统一走端口；compat 的 onTerminal 只承担 goal 收口，
  // 且 goal 收口失败不影响已落库的结算（quiet 吞掉，与旧实现同口径）。
  const complete = typeof completeGoal === 'function' ? completeGoal : (task: ResourceTask) => onTerminal(task, 'done')
  const clear = typeof clearGoal === 'function' ? clearGoal : (task: ResourceTask, status: string) => onTerminal(task, status)
  const ports = releasePortsOf<ResourceTask>({
    releaseSession,
    completeGoal: (task: ResourceTask) => quiet(() => { complete(task) }),
    clearGoal: (task: ResourceTask, status: string) => quiet(() => { clear(task, status) }),
    releaseWriteHold,
    cleanupWorktree,
  })

  /**
   * 落盘「子会话最后一条消息」（B1）：P1 起只存借条 `{at, stopReason, bytes, chars, digest, summary}`，
   * 正文留在宿主会话日志里（读侧见 src/last-message.ts 的 resolveLastMessage）。
   * 失败只记日志——结算落库比「看得见最后一段话」优先，不能因此回滚状态。
   */
  const persist = (task: Task, text: string, event: { stopReason: unknown; source: string }): { record: CapturedLastMessage; task: Task } | null => {
    try {
      const record = captureLastMessage({ text, taskId: task.id, stopReason: stopReasonText(event.stopReason), source: event.source })
      if (record === null) return null
      // 同正文重复落库是幂等的（setTaskLastMessage 按 digest 判重）。
      return { record, task: setTaskLastMessage(db, task.id, record) ?? task }
    } catch (failure) {
      log('task.settle.last-message-failed', { taskId: task.id, detail: { error: errorMessage(failure) } })
      return null
    }
  }

  /**
   * 消费一次结算。
   */
  const report = (input?: unknown): SettlementReportResult => {
    const parsed = ReportInputSchema.parse(input ?? {})
    const { taskId, sessionId, stopReason, output, lastMessage, error, source = 'unknown' } = parsed
    const event = { stopReason, source }
    let task: Task | undefined
    try {
      task = taskId === null || taskId === undefined ? findTaskBySession(db, sessionId) : getTask(db, taskId)
    } catch (failure) {
      log('task.settle.lookup-failed', { taskId, detail: { error: errorMessage(failure), source } })
      return { action: 'skipped', reason: 'lookup-failed' }
    }
    if (task === undefined || task === null) {
      log('task.settle.no-task', { sessionId, detail: { stopReason: stopReason ?? null, source } })
      return { action: 'skipped', reason: 'no-task' }
    }
    const from = task.status
    // 完整正文（不截断）先算出来：摘要给通知/死因与台账借条，正文本身留在宿主会话日志；late 分支同样复用它。
    const fullText = typeof lastMessage === 'string' && lastMessage !== '' ? messageText(lastMessage) : messageText(output)
    const state = stateOf(task)
    if (state.phase !== 'running') {
      // B1 时序修复：结算只改 running 的状态，但「最后一条消息」与状态无关。
      // task_report done 会先把任务落到 done（tools.js），本回合结束时到达的 settle 一直被
      // 这里的闸门挡掉，导致 last_message 永远为空（真实台账 104 条 done 全缺）。
      // delivered / done 上只补写消息：不动状态、不发通知、不写 settle 行、不释放会话。
      if (state.phase === 'delivered' || (state.phase === 'closed' && state.done)) {
        const captured = fullText === '' ? null : persist(task, fullText, event)
        if (captured !== null) {
          log('task.settle.late-message', {
            taskId: task.id,
            sessionId: task.session_id ?? sessionId,
            detail: { status: from, stopReason: stopReason ?? null, source, lastMessage: refLogOf(captured.record) },
          })
          return {
            action: 'captured',
            taskId: task.id,
            from,
            changed: task.last_message?.digest !== captured.record.digest,
            lastMessage: lastRefOf(captured.record),
          }
        }
      }
      log('task.settle.ignored', { taskId: task.id, sessionId: task.session_id ?? sessionId, detail: { status: from, stopReason: stopReason ?? null, source } })
      return { action: 'skipped', reason: 'not-running', taskId: task.id, from }
    }
    const pending = task.delivery_pending
    // P0-1：配了 checks 的任务，自然结束（completed）也必须先有**本轮**通过验收的证据，否则不落 delivered。
    // 只对 completed 生效：aborted/error/max-tokens/refusal 与「只报过 progress 的 orphaned」一概不碰。
    const progress = pending === null ? (task.progress_count ?? 0) : 0
    const indexLost = stopReason === 'completed' && Array.isArray(task.brief?.workspaceIndexEntries)
      && getSetting(db, workspaceIndexSavedKey(task.id)) === undefined
    const gap = stopReason === 'completed' && !indexLost && pending === null && progress === 0 ? acceptanceGapOf(task) : undefined
    const decision: LifecycleDecision = reduce(state, {
      type: 'settle',
      stopReason,
      progress,
      blocked: indexLost ? INDEX_REASON : gap?.reason,
    })
    if (decision.effect !== 'move') return { action: 'skipped', reason: 'not-running', taskId: task.id, from }
    if (gap !== undefined) {
      log('task.settle.acceptance-gap', {
        taskId: task.id,
        sessionId: task.session_id ?? sessionId,
        detail: { reason: gap.reason, attempts: task.attempts ?? 0, stopReason: stopReason ?? null, source },
      })
    }
    const pendingSummary = pending?.summary
    const summary = pendingSummary === undefined || pendingSummary === null ? summarizeText(fullText) : String(pendingSummary)
    const extra = typeof error === 'string' && error !== '' ? error : ''
    const detail = decision.reason ?? ''
    const errorText = [detail, summary, extra].filter(part => part !== '').join('：').slice(0, 500) || null
    // 两个成功出口（updated / auto-resumed|waiting-user）共用同一组台账与回报投影。
    const carryOf = ({ to, reason, task: row, record }: {
      to: TaskStatus
      reason: string | null
      task: Task
      record: CapturedLastMessage | null
    }): SettlementCarry => ({
      taskId: row.id,
      from,
      to,
      reason,
      stopReason: stopReason ?? null,
      summary,
      lastMessage: record === null ? null : lastRefOf(record),
      task: row,
    })
    // B（链可靠推进）：会话异常结束（stopReason=error）优先**自动续跑同一会话**（预算 1 次），
    // 任务不离开 running → 下游 waiting_dep 原地不动，链不断、不连坐；预算用尽/投递失败 → waiting_user。
    // 不注入 autoResume 时整段跳过，行为与之前逐字一致。
    if (autoResume !== undefined && stopReason === 'error' && pending === null) {
      let handled: AutoResumeOutcome | undefined
      try {
        handled = autoResume(AutoResumeSchema.parse({ task, stopReason, summary, error: errorText, source }))
      } catch (failure) {
        log('task.settle.auto-resume-failed', { taskId: task.id, detail: { error: errorMessage(failure), source } })
      }
      if (handled?.handled === true) {
        // 任务没有落 failed：最后一条消息照旧补写，状态由自动续跑决定（成功留 running / 用尽落 waiting_user）。
        const captured = fullText === '' ? null : persist(task, fullText, event)
        log('task.settle.auto-resume', {
          taskId: task.id,
          sessionId: task.session_id ?? sessionId,
          detail: { action: handled.action, reason: handled.reason ?? null, source, to: handled.task.status },
        })
        // 落 waiting_user 时子会话已结束、并发位释放了：让队列补位（续跑成功则不需要，槽位随即被原会话重占）。
        if (handled.action === 'waiting-user') quiet(() => { pump() })
        return {
          action: handled.action,
          chainAuto: false,
          ...carryOf({ to: handled.task.status, reason: handled.reason ?? null, task: captured?.task ?? handled.task, record: captured?.record ?? null }),
        }
      }
    }
    let next: Task
    try {
      // delivered 不是失败：清掉 error；只有真正异常收场才写死因。
      const clearsError = decision.to === 'delivered' || decision.to === 'done'
      // v0.24：把 stopReason 落进 last_stop_reason —— failed/orphaned 之后 resume 的判定与文案都靠它，
      // 不必再翻 messages 去找 settle 行。
      const moved = transitionDynamic(db, task.id, decision.to, {
        error: clearsError ? null : errorText,
        lastStopReason: stopReasonText(stopReason),
      })
      if (moved === undefined) throw new Error(`任务不存在：${task.id}`)
      next = moved
      if (pending !== null) {
        const cleared = setTaskDeliveryPending(db, task.id, null)
        if (cleared !== undefined) next = cleared
      }
    } catch (failure) {
      log('task.settle.transition-failed', {
        taskId: task.id,
        sessionId: task.session_id ?? sessionId,
        detail: { from, to: decision.to, error: errorMessage(failure), source },
      })
      return { action: 'failed', reason: 'transition-failed', taskId: task.id, from }
    }
    // B1：把返回消息的**借条**落进台账（P1：正文留在宿主会话日志，台账只存 digest + 摘要）。
    const captured = persist(task, fullText, event)
    const record = captured?.record ?? null
    if (captured !== null) next = captured.task
    const note = detail !== '' ? detail : (summary !== '' ? summary : '子会话已结束')
    guard(log, 'task.settle.message-failed', task.id, () => {
      addMessage(db, task.id, {
        kind: 'settle',
        rendered: `[结算] ${statusLabel(decision.to)}：${note}`,
        meta: { stopReason: stopReason ?? null, status: decision.to, source },
      })
    })
    // 产物补齐发生在回合末（src/artifact/delivery.ts，结算之前），结算器只看台账现值。
    let final = next
    // 链式自动放行（默认行为：交付时仍有下游在等）：同一同步段里复用 closeDelivered 收成 done。
    // 放在通知之前：通知要是「已完成」口径，不能让协调者去 confirm 一个已经 done 的任务。
    // 下游晋升不在这里另调 promoteDependents——closeDelivered 的 pump 就是 queue.pump（开头就晋升）。
    let chainAuto: Pick<AutoCloseChainResult, 'closed' | 'task'> = { closed: false, task: undefined }
    if (decision.to === 'delivered') {
      quiet(() => {
        const projectKey = projectKeyOf(task.brief?.target ?? task.repo_root ?? task.target_dir)
        addMemory(db, {
          projectKey, kind: TASK_LOG_KIND, text: taskLogText(task.title, summary),
          sourceTaskId: task.id, sourceSessionId: task.session_id,
        })
        for (const lesson of distillLessons(summary, { max: 2 })) {
          addMemory(db, {
            projectKey, kind: LESSON_KIND, text: lesson,
            sourceTaskId: task.id, sourceSessionId: task.session_id, stateTtlDays,
          })
        }
      })
      guard(log, 'task.settle.chain-auto-failed', next.id, () => {
        chainAuto = autoCloseChainDelivered({
          db,
          taskId: final.id,
          releaseSession,
          completeGoal: (task: Task) => quiet(() => { complete(task) }),
          releaseWriteHold,
          cleanupWorktree,
          pump,
          logger,
        })
        if (chainAuto.closed && chainAuto.task !== undefined) final = chainAuto.task
      })
    }
    const notifyStatus = chainAuto.closed ? 'done' : decision.to
    const incomplete = final.artifact_stage?.complete === false ? '\n产物收集不完整，请检查阶段清单；不能据此清理来源目录。' : ''
    const notifyBody = (summary !== '' ? `${note}${detail === '' ? '' : `；${summary}`}` : (extra === '' ? note : `${note}；${extra}`)) + incomplete
    notify(final, notifyStatus, chainAuto.closed ? `${notifyBody}\n${CHAIN_AUTO_NOTICE}` : notifyBody)
    // 交付（delivered）也要释放可写根：交付即放手，同目录才能新建任务；追问投递成功时由
    // dispatch.send 幂等重建。goal 仍只留到真终态再收口（见 docs/ARCHITECTURE.md「两段式终态」）。
    // 具体释放项由 task/resources 的状态策略决定：delivered 只放写根；真终态再释放写占位、
    // 收口 goal（done=complete，其余=clear）并按档位清检出。
    applyReleasePlan(planRelease(next, decision.to), ports, {
      onError: (releaseError, op) => log('task.settle.release-failed', {
        taskId: task.id,
        detail: { kind: op.kind, error: errorMessage(releaseError) },
      }),
    })
    quiet(() => { pump() })
    log('task.settle', {
      taskId: task.id,
      sessionId: task.session_id ?? sessionId ?? null,
      detail: {
        from, to: decision.to, stopReason: stopReason ?? null, source,
        chainAuto: chainAuto.closed,
        lastMessage: record === null ? null : refLogOf(record),
      },
    })
    return {
      action: 'updated',
      // 交付后又被链式自动放行收成 done：返回值要能看出来（台账状态已是 done，通知也是 done）。
      chainAuto: chainAuto.closed,
      ...carryOf({ to: decision.to, reason: decision.reason, task: final, record }),
    }
  }

  return { report }
}

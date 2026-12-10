// 结算上报（S1）：子会话结束/中断时自动把台账从 running 推到终态。
// 两段式终态：自然结束先落 delivered（已交付待确认），由协调者 task_message({ action: 'close' }) 或超时 sweeper 收成 done；
// 中断/异常仍直接落 cancelled/failed/orphaned；唯一例外是 `stopReason=error`——它先交给
// src/auto-resume.js 冷恢复同一会话一次（用尽才落 waiting_user），免得一次异常结束把整条依赖链打断。
// 事件源有两个，都只做同一件事（重复到达由状态机天然幂等）：
//   1) dispatch.ts 的 subagent.settled / subagent.failed（本次派发的那次 activation）；
//   2) 平台 subagent/end 生命周期事件（含续派/冷恢复起的新 activation，见 docs/probes/stop-reason-probe.md）。
// stopReason 取值域来自平台类型：completed / aborted / error / max-tokens / refusal。
// B1：结算同时把子会话最后一条 assistant 消息落进台账（短内联 / 长写 reports 文件），
//     主会话用 task_status 就能读到全文，不必再打开子会话历史；delivered/done 上只补消息、不改状态。
import type { DatabaseSync } from 'node:sqlite'
import { addMessage, findTaskBySession, getTask, getSetting, setTaskLastMessage, transitionDynamic, setTaskDeliveryPending, type Task } from './ledger.ts'
import {
  DEFAULT_STATE_TTL_DAYS, addMemory, projectKeyOf, taskLogText, TASK_LOG_KIND, LESSON_KIND, distillLessons,
} from './memory.ts'
// 链式自动放行（chain:'auto'）：交付时仍有 waiting_dep 下游 → 复用确认入口收成 done（见 src/delivered.js）。
import { autoCloseChainDelivered, type AutoCloseChainResult } from './delivered.ts'
// 统一资源释放：结算只按目标状态生成计划，具体端口由装配层注入。
import { planRelease, type ResourceTask } from './task/resources.ts'
import { applyReleasePlan, type ReleasePort } from './task/commit.ts'
// 自动放行的通知追加句（与 task_report 那条交付路径共用同一句）。
import { CHAIN_AUTO_NOTICE } from './copy.ts'
// P0-1：配了可执行验收的任务，自然结束也要有「本轮通过」的证据才能落 delivered（见 acceptanceGapOf）。
import { acceptanceGapOf } from './acceptance.ts'
// 写占位默认走真实现（与 closeDelivered 同源）：没注入端口时也要真的强清，而不是静默不生效。
import { releaseWriteHold as defaultReleaseWriteHold } from './write/hold.ts'
import { workspaceIndexSavedKey } from './workspace/scan.ts'
import { captureLastMessage, messageText, summarizeText, type CapturedLastMessage } from './last-message.ts'
import { statusLabel } from './state.ts'
import { hasCap, type TaskStatus } from './status-facts.ts'
import { notifyWorktreeOf } from './worktree/request.ts'
import { noticeIdentity } from './notify.ts'
import type { AutoResumeOutcome } from './auto-resume.ts'

const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error ? (error as { message?: unknown }).message : undefined
  return typeof message === 'string' ? message : String(error)
}

const stopReasonText = (value: unknown): string | null => typeof value === 'string' ? value : null

/** 一条 stopReason 的映射结果。 */
export interface SettleEntry {
  status: TaskStatus
  reason: string | null
}

/** stopReason → 台账状态与死因。completed 只在「没有只报 progress」时算交付。 */
export const SETTLE_MAP: Readonly<Record<string, SettleEntry>> = {
  // 两段式终态：子会话自然结束先落「已交付待确认」，由协调者 task_message({ action: 'close' })（或超时）收成 done。
  completed: { status: 'delivered', reason: null },
  aborted: { status: 'cancelled', reason: '子会话被中断（stopReason=aborted）' },
  error: { status: 'failed', reason: '子会话异常结束（stopReason=error）' },
  'max-tokens': { status: 'failed', reason: '子会话输出达到长度上限被截断（stopReason=max-tokens），可重派' },
  refusal: { status: 'failed', reason: '子会话被策略拒绝（stopReason=refusal），可重派' },
}

/** 回合结束但只上报过 progress：算「没人接着干」，落 orphaned（可续派/重派），不假报完成。 */
export const PAUSED_REASON = '子会话回合已结束，但只上报过 progress 没报终态（可重派）'
const unknownReason = (stopReason: unknown): string => `结算原因未知（stopReason=${stopReason ?? 'null'}），按会话丢失处理`

/** `mapSettle` 的返回形状（`stopReason` 原样带给后续流程）。 */
export interface SettleMapResult {
  status: TaskStatus
  reason: string | null
  stopReason: unknown
}

/** 纯映射：给定 stopReason 与任务已累计的 progress 轮数，返回目标状态与死因。 */
export function mapSettle(stopReason: unknown, { progressCount = 0 }: { progressCount?: number } = {}): SettleMapResult {
  const known = typeof stopReason === 'string' && Object.hasOwn(SETTLE_MAP, stopReason) ? SETTLE_MAP[stopReason] : undefined
  if (known === undefined) {
    return { status: 'orphaned', reason: unknownReason(stopReason), stopReason: stopReason ?? null }
  }
  if (known.status === 'delivered' && progressCount > 0) {
    return { status: 'orphaned', reason: PAUSED_REASON, stopReason }
  }
  return { ...known, stopReason }
}

const MAX_SUMMARY = 240

/** 从 ContentBlock[] 取可读摘要（平台 SubagentResult.output / lastAssistantMessage 都是这个形状）。 */
export function outputSummary(output: unknown, max = MAX_SUMMARY): string {
  return summarizeText(messageText(output), max)
}

/** 结算器通知口。 */
export interface SettlementNotifier {
  push?: (item: Record<string, unknown>) => unknown
}

/** 结算器日志口。 */
export interface SettlementLogger {
  log?: (event: string, fields?: Record<string, unknown>) => unknown
}

/** 结算器看到的自动续跑钩子入参（比 auto-resume 的核心入参多带摘要与来源）。 */
export interface SettlementAutoResumeInput {
  task: Task
  stopReason: unknown
  summary: string
  error: string | null
  source: string
  [key: string]: unknown
}

export type SettlementAutoResume = (input: SettlementAutoResumeInput) => AutoResumeOutcome | undefined

export interface SettlementReporterOptions {
  db: DatabaseSync
  notifier?: SettlementNotifier
  logger?: SettlementLogger
  labelFor?: (task: unknown) => string
  // B1 的旧参数（<state>/reports 落盘目录）：P1 起不再写文件（正文真源是宿主会话日志），
  // 保留入参只为不打断 index.js 的装配与老调用方。
  reportsDir?: unknown
  releaseSession?: (id: string | null) => unknown
  pump?: () => unknown
  // 统一资源释放的端口：没注入 = 只做旧口径（释放可写根 + goal 回调），不假装动其它资源。
  // `onTerminal(task, status)` 保留为兼容入口：只覆盖 goal 收口（complete/clear 都回传对应状态）。
  onTerminal?: (task: ResourceTask, status: string) => unknown
  completeGoal?: (task: ResourceTask) => unknown
  clearGoal?: (task: ResourceTask, status: string) => unknown
  releaseWriteHold?: (taskId: string | null) => unknown
  cleanupWorktree?: (task: ResourceTask) => unknown
  senderOf?: (sessionId: string | null) => unknown
  // 记忆生命周期：自动沉淀（done → lesson）也要用同一个状态事实 TTL 口径，
  // 否则 memoryStateTtlDays 只对 memory_note 生效、对自动经验不生效（两份口径）。
  stateTtlDays?: number
  // B：会话异常结束（stopReason=error）时的自动续跑钩子（`src/auto-resume.js` 的 autoResume）。
  // **不注入 = 旧行为**（照旧落 failed）；index.js 装配时注入，测试可只测「不注入时逐字不变」。
  autoResume?: SettlementAutoResume
}

export interface SettlementReportInput {
  taskId?: string | null
  sessionId?: string | null
  stopReason?: unknown
  output?: unknown
  lastMessage?: unknown
  error?: unknown
  source?: string
}

export interface SettlementFailInput {
  taskId?: string | null
  sessionId?: string | null
  error?: unknown
  source?: string
}

/** 落库的最后一条消息（边界快照按这些字段断言）。 */
export interface SettlementLastMessageRef {
  stored: 'host'
  bytes: number
  chars: number
  path: string | null
  summary: string
  digest: string
}

/** 结算成功/自动续跑共用的台账与回报载荷。 */
interface SettlementCarry {
  taskId: string
  from: TaskStatus
  to: TaskStatus
  reason: string | null
  stopReason: unknown
  summary: string
  lastMessage: SettlementLastMessageRef | null
  task: Task
}

/** 一次结算的返回（按 action 判别；成功成员字段必填，失败成员带机器可读 reason）。 */
export type SettlementReportResult =
  | { action: 'skipped'; reason: 'lookup-failed' | 'no-task' }
  | { action: 'skipped'; reason: 'not-running'; taskId: string; from: TaskStatus }
  | { action: 'captured'; taskId: string; from: TaskStatus; changed: boolean; lastMessage: SettlementLastMessageRef }
  | { action: 'failed'; reason: 'transition-failed'; taskId: string; from: TaskStatus }
  | ({ action: 'updated'; chainAuto: boolean } & SettlementCarry)
  | ({ action: 'auto-resumed' | 'waiting-user'; chainAuto: false } & SettlementCarry)

/** 落盘「最后一条消息」的结果。 */
interface PersistedLastMessage {
  record: CapturedLastMessage
  task: Task
  changed: boolean
}

export interface SettlementReporter {
  report: (input?: SettlementReportInput) => SettlementReportResult
  fail: (input?: SettlementFailInput) => SettlementReportResult
  mapSettle: typeof mapSettle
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
  reportsDir,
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
  void reportsDir
  const log = (event: string, fields?: Record<string, unknown>): void => {
    try { logger?.log?.(event, fields) } catch { /* 日志失败不能打断结算 */ }
  }

  const notify = (task: Task, status: string, summary: string): void => {
    if (notifier === undefined) return
    try {
      notifier.push?.({
        ...noticeIdentity(task, typeof labelFor === 'function' ? labelFor(task) : task.title),
        // 版本 B / 交付确认：delivered 通知的 `task_message({action:'close', task_id: …})` 要填**引用**
        // （tk-xxxxxx），与 src/tools.ts 的 task_report 路径同口径。缺了 ref 渲染层会替换成空串，
        // 协调者只能自己回想回执里的引用——子会话自然结束（不自调 task_report）是最常见的收场路径，
        // 这条路径漏了就等于多半交付确认都拿到 `task_id: ''`（发版验证 reports/ledger-upgrade-and-id-leak-verify §6.1）。
        ref: task.ref,
        status,
        summary,
        // D5：结算是最常见的收场路径（子会话自然结束 → 自动判 done），通知不带产物
        // 就等于主路径永远拿不到 present 交付候选（reports/t6.1-present.md §5）。
        artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
        // P9：隔离任务在通知里说明产物在哪个分支/检出目录（结算是最常见的收场路径）。
        worktree: notifyWorktreeOf(task),
        system: true,
        sender: senderOf(task.session_id),
      })
    } catch (error) {
      log('task.settle.notify-failed', { taskId: task.id, detail: { error: errorTextOf(error) } })
    }
  }

  // 资源释放端口：goal 的 complete / clear 统一走端口；compat 的 onTerminal 只承担 goal 收口。
  const goalPort = (op: { action: string; status: string; task: ResourceTask }): void => {
    try {
      if (op.action === 'complete') {
        if (typeof completeGoal === 'function') completeGoal(op.task)
        else onTerminal(op.task, 'done')
        return
      }
      if (typeof clearGoal === 'function') clearGoal(op.task, op.status)
      else onTerminal(op.task, op.status)
    } catch { /* goal 收口失败不影响已落库的结算 */ }
  }
  const releasePorts: Record<string, ReleasePort> = {
    writeHold: op => releaseWriteHold(op.taskId),
    writeRoots: op => releaseSession(op.sessionId),
    goal: op => goalPort(op),
    checkout: op => cleanupWorktree(op.task),
  }

  /**
   * 落盘「子会话最后一条消息」（B1）：P1 起只存借条 `{at, stopReason, bytes, chars, digest, summary}`，
   * 正文留在宿主会话日志里（读侧见 src/last-message.js 的 resolveLastMessage）。
   * 失败只记日志——结算落库比「看得见最后一段话」优先，不能因此回滚状态。
   */
  const persistLastMessage = (
    task: Task,
    { text, stopReason, source }: { text: string; stopReason: string | null; source: string },
  ): PersistedLastMessage | null => {
    try {
      const record = captureLastMessage({ text, taskId: task.id, stopReason, source })
      if (record === null) return null
      const prior = task.last_message
      const updated = setTaskLastMessage(db, task.id, record)
      // 同正文重复落库是幂等的（setTaskLastMessage 按 digest 判重）：changed 只给调用方/测试看。
      return { record, task: updated ?? task, changed: prior?.digest !== record.digest }
    } catch (failure) {
      log('task.settle.last-message-failed', { taskId: task.id, detail: { error: errorTextOf(failure) } })
      return null
    }
  }

  /**
   * 消费一次结算。
   */
  const report = ({
    taskId,
    sessionId,
    stopReason,
    output,
    lastMessage,
    error,
    source = 'unknown',
  }: SettlementReportInput = {}): SettlementReportResult => {
    let task: Task | undefined
    try {
      task = taskId === undefined || taskId === null ? findTaskBySession(db, sessionId) : getTask(db, String(taskId))
    } catch (failure) {
      log('task.settle.lookup-failed', { taskId, detail: { error: errorTextOf(failure), source } })
      return { action: 'skipped', reason: 'lookup-failed' }
    }
    if (task === undefined || task === null) {
      log('task.settle.no-task', { sessionId, detail: { stopReason: stopReason ?? null, source } })
      return { action: 'skipped', reason: 'no-task' }
    }
    const from = task.status
    if (from !== 'running') {
      // B1 时序修复：结算只改 running 的状态，但「最后一条消息」与状态无关。
      // task_report done 会先把任务落到 done（tools.js），本回合结束时到达的 settle 一直被
      // 这里的闸门挡掉，导致 last_message 永远为空（真实台账 104 条 done 全缺）。
      // delivered / done 上只补写消息：不动状态、不发通知、不写 settle 行、不释放会话。
      if (from === 'delivered' || from === 'done') {
        const lateText = typeof lastMessage === 'string' && lastMessage !== ''
          ? messageText(lastMessage)
          : messageText(output)
        const captured = lateText === '' ? null : persistLastMessage(task, { text: lateText, stopReason: stopReasonText(stopReason), source })
        if (captured !== null) {
          log('task.settle.late-message', {
            taskId: task.id,
            sessionId: task.session_id ?? sessionId,
            detail: {
              status: from,
              stopReason: stopReason ?? null,
              source,
              lastMessage: { stored: captured.record.stored, bytes: captured.record.bytes, chars: captured.record.chars },
            },
          })
          return {
            action: 'captured',
            taskId: task.id,
            from,
            changed: captured.changed,
            lastMessage: {
              stored: captured.record.stored,
              bytes: captured.record.bytes,
              chars: captured.record.chars,
              path: captured.record.path ?? null,
              summary: captured.record.summary,
              digest: captured.record.digest,
            },
          }
        }
      }
      log('task.settle.ignored', { taskId: task.id, sessionId: task.session_id ?? sessionId, detail: { status: from, stopReason: stopReason ?? null, source } })
      return { action: 'skipped', reason: 'not-running', taskId: task.id, from }
    }
    const pending = task.delivery_pending
    const indexIncomplete = stopReason === 'completed' && Array.isArray(task.brief?.workspaceIndexEntries)
      && getSetting(db, workspaceIndexSavedKey(task.id)) === undefined
    const mapped: SettleMapResult = indexIncomplete
      ? { status: 'failed', reason: '工作区索引未完整持久化（缺少有效 workspace_index 回报），可用 task_message({ action: "retry" }) 重试', stopReason }
      : mapSettle(stopReason, { progressCount: pending ? 0 : (task.progress_count ?? 0) })
    // P0-1：配了 checks 的任务，自然结束（completed）也必须先有**本轮**通过验收的证据，否则不落 delivered。
    // 只对 completed 生效：aborted/error/max-tokens/refusal 与「只报过 progress 的 orphaned」一概不碰。
    const gap = stopReason === 'completed' && mapped.status === 'delivered' ? acceptanceGapOf(task) : undefined
    const settledMap: SettleMapResult = gap === undefined ? mapped : { ...mapped, ...gap }
    if (gap !== undefined) {
      log('task.settle.acceptance-gap', {
        taskId: task.id,
        sessionId: task.session_id ?? sessionId,
        detail: { reason: gap.reason, attempts: task.attempts ?? 0, stopReason: stopReason ?? null, source },
      })
    }
    // 完整正文（不截断）先算出来：摘要给通知/死因与台账借条，正文本身留在宿主会话日志。
    const fullText = typeof lastMessage === 'string' && lastMessage !== '' ? messageText(lastMessage) : messageText(output)
    const pendingSummary = pending?.summary
    const summary = pendingSummary === undefined || pendingSummary === null ? summarizeText(fullText) : String(pendingSummary)
    const extra = typeof error === 'string' && error !== '' ? error : ''
    const detail = settledMap.reason ?? ''
    const errorText = [detail, summary, extra].filter(part => part !== '').join('：').slice(0, 500) || null
    // B（链可靠推进）：会话异常结束（stopReason=error）优先**自动续跑同一会话**（预算 1 次），
    // 任务不离开 running → 下游 waiting_dep 原地不动，链不断、不连坐；预算用尽/投递失败 → waiting_user。
    // 不注入 autoResume 时整段跳过，行为与之前逐字一致。
    if (autoResume !== undefined && settledMap.status === 'failed' && settledMap.stopReason === 'error' && pending === null) {
      let handled: AutoResumeOutcome | undefined
      try {
        handled = autoResume({ task, stopReason: settledMap.stopReason, summary, error: errorText, source })
      } catch (failure) {
        log('task.settle.auto-resume-failed', { taskId: task.id, detail: { error: errorTextOf(failure), source } })
      }
      if (handled?.handled === true) {
        // 任务没有落 failed：最后一条消息照旧补写，状态由自动续跑决定（成功留 running / 用尽落 waiting_user）。
        const captured = fullText === '' ? null : persistLastMessage(task, { text: fullText, stopReason: stopReasonText(settledMap.stopReason), source })
        log('task.settle.auto-resume', {
          taskId: task.id,
          sessionId: task.session_id ?? sessionId,
          detail: {
            action: handled.action,
            reason: handled.reason ?? null,
            source,
            to: handled.task.status,
          },
        })
        // 落 waiting_user 时子会话已结束、并发位释放了：让队列补位（续跑成功则不需要，槽位随即被原会话重占）。
        if (handled.action === 'waiting-user') {
          try { pump() } catch { /* 队列补位失败不影响已落库的等待态 */ }
        }
        const autoResult: { action: 'auto-resumed' | 'waiting-user'; chainAuto: false } & SettlementCarry = {
          action: handled.action,
          taskId: task.id,
          from,
          to: handled.task.status,
          chainAuto: false,
          reason: handled.reason ?? null,
          stopReason: settledMap.stopReason,
          summary,
          lastMessage: captured === null ? null : {
            stored: captured.record.stored,
            bytes: captured.record.bytes,
            chars: captured.record.chars,
            path: captured.record.path ?? null,
            summary: captured.record.summary,
            digest: captured.record.digest,
          },
          task: captured?.task ?? handled.task,
        }
        return autoResult
      }
    }
    let next: Task
    try {
      // delivered 不是失败：清掉 error；只有真正异常收场才写死因。
      const clearsError = settledMap.status === 'delivered' || settledMap.status === 'done'
      // v0.24：把 stopReason 落进 last_stop_reason —— failed/orphaned 之后 resume 的判定与文案都靠它，
      // 不必再翻 messages 去找 settle 行。
      const moved = transitionDynamic(db, task.id, settledMap.status, {
        error: clearsError ? null : errorText,
        lastStopReason: stopReasonText(settledMap.stopReason),
      })
      if (moved === undefined) throw new Error(`任务不存在：${task.id}`)
      next = moved
      if (pending) {
        const cleared = setTaskDeliveryPending(db, task.id, null)
        if (cleared !== undefined) next = cleared
      }
    } catch (failure) {
      log('task.settle.transition-failed', {
        taskId: task.id,
        sessionId: task.session_id ?? sessionId,
        detail: { from, to: settledMap.status, error: errorTextOf(failure), source },
      })
      return { action: 'failed', reason: 'transition-failed', taskId: task.id, from }
    }
    // B1：把返回消息的**借条**落进台账（P1：正文留在宿主会话日志，台账只存 digest + 摘要）。
    const captured = persistLastMessage(task, { text: fullText, stopReason: stopReasonText(settledMap.stopReason), source })
    const lastMessageRecord = captured === null ? null : captured.record
    if (captured !== null) next = captured.task
    const note = detail !== '' ? detail : (summary !== '' ? summary : '子会话已结束')
    try {
      addMessage(db, task.id, {
        kind: 'settle',
        rendered: `[结算] ${statusLabel(settledMap.status)}：${note}`,
        meta: { stopReason: settledMap.stopReason, status: settledMap.status, source },
      })
    } catch (failure) {
      log('task.settle.message-failed', { taskId: task.id, detail: { error: errorTextOf(failure) } })
    }
    // 产物补齐发生在回合末（src/artifact/delivery.ts，结算之前），结算器只看台账现值；
    // 这里不再有「通知前补产物」的钩子（旧钩子生产未接线，已删除）。
    let final = next
    // 链式自动放行（默认行为：交付时仍有下游在等）：同一同步段里复用 closeDelivered 收成 done。
    // 放在通知之前：通知要是「已完成」口径，不能让协调者去 confirm 一个已经 done 的任务。
    // 下游晋升不在这里另调 promoteDependents——closeDelivered 的 pump 就是 queue.pump（开头就晋升）。
    let chainAuto: Pick<AutoCloseChainResult, 'closed' | 'task'> = { closed: false, task: undefined }
    if (settledMap.status === 'delivered') {
      try {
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
      } catch { /* 记忆失败不能影响交付 */ }
      try {
        chainAuto = autoCloseChainDelivered({
          db,
          taskId: final.id,
          releaseSession,
          completeGoal: closed => goalPort({ action: 'complete', task: closed, status: 'done' }),
          releaseWriteHold,
          cleanupWorktree,
          pump,
          logger,
        })
        if (chainAuto.closed && chainAuto.task !== undefined) final = chainAuto.task
      } catch (failure) {
        log('task.settle.chain-auto-failed', { taskId: next.id, detail: { error: errorTextOf(failure) } })
      }
    }
    const notifyStatus = chainAuto.closed ? 'done' : settledMap.status
    const incomplete = final.artifact_stage?.complete === false ? '\n产物收集不完整，请检查阶段清单；不能据此清理来源目录。' : ''
    const notifyBody = (summary !== '' ? `${note}${detail === '' ? '' : `；${summary}`}` : (extra === '' ? note : `${note}；${extra}`)) + incomplete
    notify(final, notifyStatus, chainAuto.closed ? `${notifyBody}\n${CHAIN_AUTO_NOTICE}` : notifyBody)
    // 交付（delivered）也要释放可写根：交付即放手，同目录才能新建任务；追问投递成功时由
    // dispatch.send 幂等重建。goal 仍只留到真终态再收口（见 docs/ARCHITECTURE.md「两段式终态」）。
    // 具体释放项由 task/resources 的状态策略决定：delivered 只放写根；真终态再释放写占位、
    // 收口 goal（done=complete，其余=clear）并按档位清检出。
    if (hasCap(settledMap.status, 'releases') || settledMap.status === 'delivered') {
      applyReleasePlan(planRelease(next, settledMap.status), releasePorts, {
        onError: (releaseError, op) => log('task.settle.release-failed', {
          taskId: task.id,
          detail: { kind: op.kind, error: errorTextOf(releaseError) },
        }),
      })
    }
    try { pump() } catch { /* 队列补位失败不影响结算 */ }
    log('task.settle', {
      taskId: task.id,
      sessionId: task.session_id ?? sessionId ?? null,
      detail: {
        from, to: settledMap.status, stopReason: settledMap.stopReason, source,
        chainAuto: chainAuto.closed,
        lastMessage: lastMessageRecord === null
          ? null
          : { stored: lastMessageRecord.stored, bytes: lastMessageRecord.bytes, chars: lastMessageRecord.chars },
      },
    })
    return {
      action: 'updated',
      taskId: task.id,
      from,
      to: settledMap.status,
      // 交付后又被链式自动放行收成 done：返回值要能看出来（台账状态已是 done，通知也是 done）。
      chainAuto: chainAuto.closed,
      reason: settledMap.reason,
      stopReason: settledMap.stopReason,
      summary,
      lastMessage: lastMessageRecord === null ? null : {
        stored: lastMessageRecord.stored,
        bytes: lastMessageRecord.bytes,
        chars: lastMessageRecord.chars,
        path: lastMessageRecord.path ?? null,
        summary: lastMessageRecord.summary,
        digest: lastMessageRecord.digest,
      },
      task: final,
    }
  }

  /** activation.result 被拒（teardown 失败）：按 failed 记，死因带原始错误。 */
  const fail = ({ taskId, sessionId, error, source = 'dispatcher' }: SettlementFailInput = {}): SettlementReportResult => report({
    taskId,
    sessionId,
    stopReason: 'error',
    error: `子会话结算失败：${error ?? '未知错误'}`,
    source,
  })

  return { report, fail, mapSettle }
}

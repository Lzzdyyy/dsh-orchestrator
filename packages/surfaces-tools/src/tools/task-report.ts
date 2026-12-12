// `task_report`：子任务回报。边界收成命令 ADT（progress / done / blocked / needs_auth），
// 状态迁移由纯 `decide` 给出，副作用按变体各走一个小函数；验收/交付前置语义不变。

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { acceptanceFailureText, acceptancePassText, executionDirOf, normalizeChecks, specOf } from '../../../runtime-core/src/acceptance.ts'
import { collectArtifactStage } from '../../../runtime-flow/src/artifact/stage.ts'
import { ensureArtifactDirectory } from '../../../runtime-core/src/artifact/store.ts'
import { normalizeFailureRecord } from '../../../runtime-core/src/failure-record.ts'
import {
  addMessage, clearReportExpected, clearTaskQuestion, recordProgress, setPlanState, setTaskAcceptance,
  setTaskArtifacts, setTaskDeliveryPending, setTaskLastFailure, setTaskQuestion, touchTask, transition,
} from '../../../runtime-core/src/ledger.ts'
import { compactMessage } from '../../../runtime-core/src/message-body.ts'
import { noticeIdentity } from '../../../runtime-core/src/notify.ts'
import { isPlanTask, planStateOf } from '../../../runtime-agents/src/plan-mode.ts'
import { renderReportText } from '../../../runtime-core/src/session-body.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { nonEmptyString } from '../../../kernel/src/util.ts'
import { objectSchema, str, strList, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolArgs, ToolDefinition, ToolExecContext } from '../../../kernel/src/tool-kit.ts'
import { saveWorkspaceIndex } from '../../../runtime-task/src/workspace/scan.ts'
import { notifyWorktreeOf } from '../../../runtime-task/src/worktree/request.ts'
import { WAITING_STATUS, labelOf } from '../../../surfaces-core/src/shared.ts'
import type { SessionHandle, ToolDeps } from './deps.ts'
import type { Task, TaskArtifact } from '../../../runtime-core/src/ledger.ts'
import type { TaskStatus } from '../../../kernel/src/status-facts.ts'
import type { TaskCheck } from '../../../runtime-task/src/task/create-args.ts'

const REPORT_STATUS = ['progress', 'done', 'blocked', 'needs_auth'] as const
const MAX_ARTIFACTS = 20
const MAX_ARTIFACT_LABEL = 160

const ReportSchema = z.object({
  task_id: z.string().min(1), status: z.enum(REPORT_STATUS), summary: z.string().optional(),
  workspace_index: z.string().optional(), checkpoint: z.boolean().optional(), changedFiles: z.array(z.string()).optional(),
  question: z.string().optional(), options: z.array(z.string()).optional(), artifacts: z.unknown().optional(), failure: z.unknown().optional(),
})
type ReportInput = z.infer<typeof ReportSchema>

type ArtifactEntry = Required<Pick<TaskArtifact, 'path' | 'label' | 'exists'>>

interface NormalizedChecks { ok: boolean; error?: string; checks?: TaskCheck[] }

/** 命令 ADT：每个变体只带自己的载荷（question/options 只属于等待用户的两态）。 */
interface ReportBase { summary: string; changedFiles: string[]; artifacts: unknown; checkpoint: boolean; failure: unknown }
type ReportCommand =
  | (ReportBase & { kind: 'progress' })
  | (ReportBase & { kind: 'done', workspaceIndex?: string })
  | (ReportBase & { kind: 'blocked', question: string, options: string[] })
  | (ReportBase & { kind: 'needs_auth', question: string, options: string[] })

const commandOf = (input: ReportInput): ReportCommand => {
  const base: ReportBase = {
    summary: input.summary ?? '', changedFiles: input.changedFiles ?? [],
    artifacts: input.artifacts, checkpoint: input.checkpoint === true, failure: input.failure,
  }
  switch (input.status) {
    case 'done': return { ...base, kind: 'done', workspaceIndex: input.workspace_index }
    case 'blocked': return { ...base, kind: 'blocked', question: input.question ?? '', options: input.options ?? [] }
    case 'needs_auth': return { ...base, kind: 'needs_auth', question: input.question ?? '', options: input.options ?? [] }
    case 'progress': return { ...base, kind: 'progress' }
    default: return assertNever(input.status)
  }
}

/** 纯决策：命令 + 当前状态 → 要执行的台账变更（不读库、不写库）。 */
interface TaskState { status: TaskStatus; planTask: boolean; planState: ReturnType<typeof planStateOf>; waiting: boolean; settled: boolean }
interface Decision { to: TaskStatus | null; question: 'set' | 'clear' | 'keep'; planWaiting: boolean; late: boolean }

function decide(kind: ReportCommand['kind'], state: TaskState): Decision {
  const base = { to: null, planWaiting: false, late: false }
  switch (kind) {
    case 'done':
      return { ...base, question: 'clear' }
    case 'progress':
      return { ...base, to: state.waiting ? 'running' : null, question: 'clear' }
    case 'blocked':
    case 'needs_auth':
      if (state.settled) return { ...base, question: 'keep', late: true }
      const to: TaskStatus = kind === 'blocked'
        ? 'waiting_user'
        : 'waiting_auth'
      return {
        to,
        question: 'set',
        planWaiting: kind === 'blocked' && state.planTask && state.planState !== 'approved',
        late: false,
      }
    default:
      return assertNever(kind)
  }
}

const stateOf = (task: Task): TaskState => ({
  status: task.status, planTask: isPlanTask(task), planState: planStateOf(task),
  waiting: WAITING_STATUS.has(task.status), settled: task.status === 'delivered' || task.status === 'done',
})

const baseDirOf = (deps: ToolDeps, task: Task): string => {
  if (typeof task?.target_dir === 'string' && task.target_dir !== '') return task.target_dir
  let fallback: string | undefined
  try {
    fallback = typeof deps.defaultCwd === 'function' ? deps.defaultCwd(task) : deps.defaultCwd
  } catch { fallback = undefined }
  return nonEmptyString(fallback) ?? process.cwd()
}

/** 产物路径：相对路径按任务目录解析；非法条目丢弃；只 stat 存在性，不让 report 失败。 */
function normalizeArtifacts(deps: ToolDeps, task: Task, input: unknown, limit: number = MAX_ARTIFACTS): { artifacts: ArtifactEntry[], omitted: number } {
  if (!Array.isArray(input)) return { artifacts: [], omitted: 0 }
  const max = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : MAX_ARTIFACTS))
  const entries = input.slice(0, max)
  const omitted = input.length - entries.length
  const base = baseDirOf(deps, task)
  const out: ArtifactEntry[] = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const raw = typeof record.path === 'string' ? record.path.trim() : ''
    if (raw === '') continue
    let absolute: string
    try {
      absolute = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
    } catch {
      continue
    }
    let exists = false
    try {
      const stats = statSync(absolute)
      exists = stats.isFile() || stats.isDirectory()
    } catch { exists = false }
    const label = typeof record.label === 'string' ? record.label.trim() : ''
    out.push({ path: absolute, label: label.length > MAX_ARTIFACT_LABEL ? `${label.slice(0, MAX_ARTIFACT_LABEL)}…` : label, exists })
  }
  return { artifacts: out, omitted }
}

const taskAfter = (value: Task | undefined): Task => {
  if (value === undefined) throw new Error('任务不存在')
  return value
}

/** done 自动收集：优先用回报方自己的 Session；测试/惰性场景再按 task.session_id 查服务。 */
function reportSession(deps: ToolDeps, task: Task, exec: ToolExecContext): SessionHandle | undefined {
  const direct = exec.agent?.session
  if (direct !== undefined && direct !== null) return direct
  try {
    const service = typeof deps.sessions === 'function' ? deps.sessions() : deps.sessions
    return service?.get?.(task.session_id ?? '')
  } catch {
    return undefined
  }
}

/** done 前置：验收配置坏 → 拒绝交付；验收失败 → 拒绝交付。 */
async function acceptanceGate(deps: ToolDeps, task: Task, summary: string, exec: ToolExecContext): Promise<{ ok: true, notice: string } | { ok: false, text: string }> {
  const normalizedChecks = normalizeChecks(task.brief?.checks ?? task.acceptance?.spec) as NormalizedChecks
  if (normalizedChecks.ok !== true) {
    const failure = `验收配置不可解析：${normalizedChecks.error}。未执行检查，拒绝交付（状态不变）；请协调者修正 checks 后重派。`
    addMessage(deps.db, task.id, { kind: 'acceptance', rendered: failure })
    deps.log('task.acceptance.invalid', { taskId: task.id, detail: { message: normalizedChecks.error, callId: exec.callId } })
    return { ok: false, text: failure }
  }
  const checks = normalizedChecks.checks ?? []
  if (checks.length === 0) return { ok: true, notice: '' }
  const result = await deps.runAcceptance({ checks, cwd: executionDirOf(task) })
  setTaskAcceptance(deps.db, task.id, {
    spec: specOf(checks), ranAt: result.ranAt, cwd: result.cwd, ok: result.ok, total: result.total,
    passed: result.passed, skipped: result.skipped, failed: result.failed,
    attempts: Number.isFinite(task.attempts) ? task.attempts : 0, results: result.results,
  })
  deps.log('task.acceptance', { taskId: task.id, agentId: exec.agent?.id, detail: {
    ok: result.ok, total: result.total, passed: result.passed, skipped: result.skipped, failed: result.failed,
    checks: checks.map(item => item.name), cwd: result.cwd, callId: exec.callId,
  } })
  if (result.ok === true) return { ok: true, notice: acceptancePassText(result) }
  const failureText = acceptanceFailureText(result)
  const reportBody = compactMessage('report', renderReportText('done', summary))
  addMessage(deps.db, task.id, { kind: 'report', rendered: reportBody.rendered, meta: reportBody.meta })
  addMessage(deps.db, task.id, { kind: 'acceptance', rendered: failureText })
  deps.log('task.acceptance.rejected', { taskId: task.id, detail: {
    failed: (result.results as Array<{ name?: string, ok?: boolean, skipped?: boolean }>)
      .filter(item => item.ok !== true && item.skipped !== true).map(item => item.name),
    callId: exec.callId,
  } })
  return { ok: false, text: failureText }
}

/** done：先验收，再登记交付请求（回合结束后统一收集）。 */
async function handleDone(deps: ToolDeps, task: Task, command: Extract<ReportCommand, { kind: 'done' }>, exec: ToolExecContext): Promise<string> {
  const settled = task.status === 'delivered' || task.status === 'done'
  if (!settled && task.status !== 'running' && !WAITING_STATUS.has(task.status)) return '当前任务不能提交交付请求。'
  if (!settled) {
    const gate = await acceptanceGate(deps, task, command.summary, exec)
    if (!gate.ok) return gate.text
    ensureArtifactDirectory(deps.db, task, deps.workspaceRoot())
    if (WAITING_STATUS.has(task.status)) transition(deps.db, task.id, 'running', { error: null })
    const normalized = normalizeArtifacts(deps, task, command.artifacts)
    const request = {
      attempt: task.attempts ?? 0, requestedAt: Date.now(), summary: deps.sanitizeFacing(command.summary),
      artifacts: normalized.artifacts, artifactsOmitted: normalized.omitted,
      changedFiles: command.changedFiles,
      eventSeq: Math.max(0, ...(reportSession(deps, task, exec)?.events ?? []).map(e => (typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : 0))),
    }
    setTaskDeliveryPending(deps.db, task.id, request, { reread: false })
    const frozen = deps.dispatcher.freezeWork?.((task.session_id ?? task.target) as string)
    setTaskDeliveryPending(deps.db, task.id, { ...request, frozen: frozen?.ok === true }, { reread: false })
    if (frozen?.ok === false) deps.log('task.delivery.freeze-failed', { taskId: task.id })
    const reportBody = compactMessage('report', renderReportText('done', request.summary))
    addMessage(deps.db, task.id, { kind: 'report', rendered: reportBody.rendered, meta: reportBody.meta })
    if (gate.notice) addMessage(deps.db, task.id, { kind: 'acceptance', rendered: gate.notice })
    clearTaskQuestion(deps.db, task.id, { reread: false })
    clearReportExpected(deps.db, task.id, { reread: false })
    return `交付请求已记录，回合结束后完成收集；请勿继续修改工作文件。${gate.notice ? `\n${gate.notice}` : ''}`
  }
  // 已交付/已完成上的重复 done：只记消息 + touch，不重复迁移。
  const reportRow = compactMessage('report', renderReportText('done', deps.sanitizeFacing(command.summary)))
  addMessage(deps.db, task.id, { kind: 'report', rendered: reportRow.rendered, meta: reportRow.meta })
  clearReportExpected(deps.db, task.id)
  const next = taskAfter(touchTask(deps.db, task.id))
  deps.log('task.report', {
    taskId: next.id,
    sessionId: task.session_id,
    agentId: exec.agent?.id,
    detail: { status: 'done', summary: command.summary ?? '', access: next.access ?? null, answeredFollowup: true, callId: exec.callId },
  })
  return `已记录任务「${deps.labelFor(next)}」的重复 done 回报（当前${labelOf(next.status)}，未重复迁移）。${hintOf(deps)}`
}

const hintOf = (deps: ToolDeps): string => {
  const hint = deps.invalidHint()
  return hint === '' ? '' : `\n${hint}`
}

/** 非交付回报：既有登记契约 + 统一阶段收集 + 状态机。 */
async function recordReport(deps: ToolDeps, task: Task, command: Exclude<ReportCommand, { kind: 'done' }>, exec: ToolExecContext): Promise<string> {
  let stage: { artifacts?: ArtifactEntry[], path?: string } | undefined
  if (command.checkpoint || (Array.isArray(command.artifacts) && command.artifacts.length > 0)) {
    const service = typeof deps.workspaceChanges === 'function' ? (deps.workspaceChanges as () => unknown)() : deps.workspaceChanges
    const normalized = normalizeArtifacts(deps, task, command.artifacts)
    stage = await collectArtifactStage({
      db: deps.db, task, cwd: baseDirOf(deps, task), mainDir: deps.workspaceRoot(), session: reportSession(deps, task, exec),
      workspaceChanges: service, changedFiles: command.changedFiles, artifacts: normalized.artifacts,
      artifactsOmitted: normalized.omitted, key: `checkpoint:${task.attempts ?? 0}:${exec.callId ?? randomUUID()}`,
    }) as { artifacts?: ArtifactEntry[], path?: string }
  }
  const normalized = normalizeArtifacts(deps, task, command.artifacts)
  const artifacts: ArtifactEntry[] = (stage?.artifacts ?? normalized.artifacts)
    .map(item => (item.label !== '' ? { ...item, label: deps.sanitizeFacing(item.label) } : item))
  const summaryFacing = deps.sanitizeFacing(command.summary)
  if (artifacts.length > 0) {
    setTaskArtifacts(deps.db, task.id, artifacts)
    deps.log('task.report.artifacts', { taskId: task.id, detail: {
      count: artifacts.length, omitted: normalized.omitted,
      missing: artifacts.filter(item => item.exists === false).length, stage: stage?.path ?? null,
    } })
  }
  const reportRow = compactMessage('report', renderReportText(command.kind, summaryFacing))
  addMessage(deps.db, task.id, { kind: 'report', rendered: reportRow.rendered, meta: reportRow.meta })
  const answeredFollowup = task.report_expected_at !== null && task.report_expected_at !== undefined
  if (answeredFollowup) clearReportExpected(deps.db, task.id)
  const decision = decide(command.kind, stateOf(task))
  let next = decision.to === null
    ? taskAfter(touchTask(deps.db, task.id))
    : taskAfter(transition(deps.db, task.id, decision.to, { error: null }))
  if (decision.late) {
    deps.log('task.report.inconsistent', { taskId: task.id, detail: { reported: command.kind, status: task.status, callId: exec.callId } })
  }
  if (decision.question === 'set') {
    const rawQuestion = command.kind === 'blocked' || command.kind === 'needs_auth' ? command.question : ''
    const rawOptions = command.kind === 'blocked' || command.kind === 'needs_auth' ? command.options : []
    const question = deps.sanitizeFacing(rawQuestion.trim()).slice(0, 500)
    const options = rawOptions.filter(item => item.trim() !== '')
      .map(item => deps.sanitizeFacing(item.trim()).slice(0, 120)).slice(0, 10)
    next = taskAfter(setTaskQuestion(deps.db, task.id, { question, options }))
  } else if (decision.question === 'clear') {
    next = taskAfter(clearTaskQuestion(deps.db, task.id))
  }
  if (decision.planWaiting) {
    next = taskAfter(setPlanState(deps.db, task.id, 'waiting_user'))
    deps.log('task.plan.reported', { taskId: next.id, sessionId: next.session_id, detail: { planPath: next.plan_path ?? null, callId: exec.callId } })
  }
  let progressInfo
  if (command.kind === 'progress') {
    progressInfo = recordProgress(deps.db, next.id, { staleMinutes: deps.config?.staleMinutes ?? 30 })
    if (progressInfo !== undefined) next = taskAfter(progressInfo.task)
  }
  const displayName = deps.labelFor(next)
  const waitingForUser = command.kind === 'blocked' || command.kind === 'needs_auth'
  const question = waitingForUser ? deps.sanitizeFacing(command.question.trim()).slice(0, 500) : ''
  const options = waitingForUser
    ? command.options.filter(item => item.trim() !== '').map(item => deps.sanitizeFacing(item.trim()).slice(0, 120)).slice(0, 10)
    : []
  deps.notifier.push({
    ...noticeIdentity(next, displayName), ref: next.ref, status: command.kind, summary: summaryFacing,
    question: waitingForUser ? question : null, options: waitingForUser ? options : [],
    artifacts, artifactsTruncated: normalized.omitted, worktree: notifyWorktreeOf(next),
    sender: exec.agent, signal: exec.signal, answeredFollowup,
  })
  if (progressInfo?.shouldNotify === true) {
    deps.notifier.push({
      ...noticeIdentity(next, displayName), status: 'stalled', system: true,
      summary: `连续 ${progressInfo.count} 次 progress 无状态变化，可能卡住；用 task_query({ view: 'status' }) 查看`,
    })
    deps.log('task.stalled', { taskId: next.id, detail: { count: progressInfo.count } })
  }
  deps.log('task.report', { taskId: next.id, sessionId: task.session_id, agentId: exec.agent?.id,
    detail: { status: command.kind, summary: command.summary ?? '', access: next.access ?? null, answeredFollowup, callId: exec.callId } })
  if (next.status === 'failed' || next.status === 'cancelled') deps.queue.pump()
  return `已记录任务「${deps.labelFor(next)}」的 ${command.kind} 回报。${hintOf(deps)}`
}

/** workspace_index 只允许任务自己的子会话在 done 时持久化。 */

export function createTaskReportTool(deps: ToolDeps): ToolDefinition {
  return wrap(
    'task_report',
    '子任务每轮结束必须调用：progress（有进展未完成）、done（完成；配了 checks 先在任务目录自动验收，未通过拒绝交付）、blocked（卡住等人决定）、needs_auth（需要授权）。协调者据此决定是否打扰用户。',
    objectSchema({
      task_id: str('任务编号，创建时给过'),
      status: { type: 'string', enum: [...REPORT_STATUS], description: 'progress / done / blocked / needs_auth' },
      summary: str('一句话说明这轮做了什么'),
      workspace_index: str('只读工作区与仓库索引任务专用：完整扫描 JSON，仅 done 且本人可持久化'),
      checkpoint: { type: 'boolean', description: '请求保存一次阶段快照（done 自动保存最终阶段）' },
      changedFiles: strList('补充改动文件清单，相对任务工作目录'),
      question: str('blocked / needs_auth 时可选：要用户拍板的问题'),
      options: strList('blocked / needs_auth 时可选：给用户的选项'),
      artifacts: {
        type: 'array', description: '可选：交付产物列表；path 可相对（按任务目录解析）',
        items: { type: 'object', additionalProperties: false, properties: {
          path: { type: 'string', description: '文件路径，可相对任务目录' }, label: { type: 'string', description: '一句说明，可空' },
        } },
      },
      failure: {
        type: 'object', description: '可选：权限/沙箱/锁/环境失败时填写；至少给 tool/code/category/message/exit_code 之一，不放凭据。',
        additionalProperties: false,
        properties: {
          tool: { type: 'string', description: '失败的宿主工具名' }, code: { type: 'string', description: '宿主错误码或命令失败标识' },
          category: { type: 'string', description: 'git_index_locked｜git_index_write_denied｜environment' }, message: { type: 'string', description: '证据首行（会脱敏、截 240 字）' },
          exit_code: { type: 'number', description: '命令退出码' }, retryable: { type: 'boolean', description: '是否可重试' }, action: { type: 'string', description: '建议动作' },
        },
      },
    }),
    async (args: ToolArgs, exec: ToolExecContext) => {
      const parsed = ReportSchema.safeParse(args)
      if (!parsed.success) return `task_report 入参不合法：status 只能是 ${REPORT_STATUS.join(' / ')}。`
      const input = parsed.data
      const found = deps.findTaskInput(input.task_id)
      if (found.ok !== true) return found.message
      const task = found.task
      if (task.delivery_pending) return '交付请求已记录，回合结束后完成收集；请勿继续修改工作文件。'
      const reporterId = exec.agent?.id ?? exec.agent?.session?.id
      if (exec.agent !== undefined && task.session_id !== null && task.session_id !== undefined
        && String(reporterId) !== String(task.session_id)) {
        return `回报被拒绝：任务「${deps.labelFor(task)}」属于子会话 ${task.target ?? task.session_id}，当前回报方不是它。`
      }
      if (input.failure !== undefined && input.failure !== null) {
        const record = normalizeFailureRecord(input.failure)
        if (record === null) {
          return 'failure 结构不可用：至少提供 tool / code / category / message / exit_code 之一'
            + '（不要放整段日志或凭据）；本次回报未记录，任务状态未变。'
        }
        setTaskLastFailure(deps.db, task.id, record)
      }
      if (input.workspace_index !== undefined) {
        if (input.status !== 'done' || String(reporterId) !== String(task.session_id) || !reporterId) return '索引回报被拒：仅任务自己的子会话 done 可持久化。'
        try { saveWorkspaceIndex(deps.db, task, input.workspace_index) } catch {
          return '索引未保存、任务未交付：格式或名单不合法；修正后重新回报。'
        }
      }
      if (input.status === 'done' && Array.isArray(task.brief?.workspaceIndexEntries) && input.workspace_index === undefined) {
        return '索引任务必须用 workspace_index 回报完整JSON；尚未交付，请补充回报。'
      }
      const command = commandOf(input)
      switch (command.kind) {
        case 'done': return handleDone(deps, task, command, exec)
        case 'progress':
        case 'blocked':
        case 'needs_auth': return recordReport(deps, task, command, exec)
        default: return assertNever(command)
      }
    },
  )
}

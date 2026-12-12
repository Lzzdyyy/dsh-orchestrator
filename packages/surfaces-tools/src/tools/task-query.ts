// `task_query`：任务读取的唯一入口。边界是 zod 判别联合 `view`，域内按 ADT 匹配到四个渲染函数。

import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { acceptanceStatusLines, checksOf } from '../../../runtime-core/src/acceptance.ts'
import { ACCESS_FULL, DELIVERY_LINES } from '../../../kernel/src/copy.ts'
import { DELIVERED_TIMEOUT_MINUTES, closeReasonLabel } from '../../../runtime-flow/src/delivered.ts'
import { upstreamBrief } from '../../../runtime-core/src/deps.ts'
import { failureRecordLines } from '../../../runtime-core/src/failure-record.ts'
import { handoffOfTask, handoffStatusLines } from '../../../runtime-agents/src/handoff.ts'
import { PREVIEW_CHARS, readLastMessage, resolveLastMessage } from '../../../runtime-core/src/last-message.ts'
import { getTask, listTasks, recentMessages } from '../../../runtime-core/src/ledger.ts'
import type { LastMessage, Task } from '../../../runtime-core/src/ledger.ts'
import { artifactLines } from '../../../runtime-core/src/notify.ts'
import { planListMarker, planStatusLine } from '../../../runtime-agents/src/plan-mode.ts'
import { loadTaskPreferences, renderTaskPreferenceBlock } from '../../../runtime-agents/src/preferences.ts'
import { HOST_LOG_MISSING } from '../../../runtime-core/src/session-body.ts'
import { renderTaskDetail } from '../../../runtime-task/src/task/detail.ts'
import type { DetailExperience } from '../../../runtime-task/src/task/detail.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { teamLinkStatusLine } from '../../../kernel/src/team-board.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolDefinition, ToolExecContext } from '../../../kernel/src/tool-kit.ts'
import { worktreeListMarker, worktreeStatusLine } from '../../../runtime-task/src/worktree/request.ts'
import { mainOnly } from './deps.ts'
import type { ToolDeps } from './deps.ts'
import { ACTIVE_STATUS, WAITING_STATUS, labelOf, short } from '../../../surfaces-core/src/shared.ts'

const QuerySchema = z.discriminatedUnion('view', [
  z.object({ view: z.literal('list'), active: z.boolean().optional(), group: z.string().optional() }),
  z.object({ view: z.literal('inbox'), limit: z.number().optional() }),
  z.object({ view: z.literal('status'), task_id: z.string().min(1), include: z.literal('full').optional() }),
  z.object({ view: z.literal('detail'), task_id: z.string().min(1) }),
])
type TaskQuery = z.infer<typeof QuerySchema>

/** 平台 goal 相位 → 中文（未知相位原样显示）。 */
const GOAL_PHASE_LABEL: Record<string, string> = {
  active: '进行中', paused: '已暂停', blocked: '受阻', complete: '已完成', cleared: '已清除',
}

function taskLine(db: DatabaseSync, task: Task, staleMinutes: number): string {
  const state = task.read_only ? `${labelOf(task.status)}·只读`
    : `${labelOf(task.status)}${task.access === 'full' ? '·完整访问' : ''}`
  const parts = [
    `- ${taskLabelWithRef(task)}`, `${state}${worktreeListMarker(task)}${planListMarker(task)}`,
    `子会话 ${task.target ?? '-'}`, `目标：${short(task.goal)}`,
  ]
  if (task.status === 'waiting_dep') parts.push(`等前置 ${task.depends_on.length} 个${task.priority ? `｜P${task.priority}` : ''}`)
  if (task.group_id) parts.push(`组 ${task.group_id}`)
  const latest = recentMessages(db, task.id, 1)[0]
  parts.push(`最近：${latest === undefined ? '-' : short(latest.rendered)}`)
  if (task.status === 'pending' && task.session_id === null) parts.push(task.queued_at == null ? '待派发' : '排队中（等并发槽位）')
  if (ACTIVE_STATUS.has(task.status) && Date.now() - task.last_event_at > staleMinutes * 60_000) {
    parts.push(`⚠ 已 ${Math.floor((Date.now() - task.last_event_at) / 60_000)} 分钟无动静`)
  }
  return parts.join('｜')
}

function renderList(deps: ToolDeps, query: Extract<TaskQuery, { view: 'list' }>): string {
  const all = listTasks(deps.db, { active: query.active !== false })
  const group = query.group?.trim() ?? ''
  const tasks = group === '' ? all : all.filter(task => task.group_id === group)
  if (tasks.length === 0) {
    return group !== '' ? `组「${group}」里没有任务。` : (query.active === false ? '台账里还没有任何任务。' : '没有活跃任务。')
  }
  const delivered = tasks.filter(task => task.status === 'delivered').length
  const header = group === '' ? ''
    : `组「${group}」：${tasks.filter(task => task.status === 'done').length}/${tasks.length} 完成${delivered > 0 ? `｜待确认 ${delivered}` : ''}\n`
  return header + tasks.map(task => taskLine(deps.db, task, deps.staleMinutes)).join('\n')
}

const inboxLine = (task: Task): string => {
  const question = task.question ? `｜问题：${short(task.question, 80)}` : ''
  const options = task.options?.length > 0 ? `｜选项：${task.options.join(' / ')}` : ''
  return `- ${taskLabelWithRef(task)}｜${labelOf(task.status)}${question}${options}`
}

function renderInbox(deps: ToolDeps, query: Extract<TaskQuery, { view: 'inbox' }>): string {
  const limit = query.limit !== undefined && Number.isFinite(query.limit)
    ? Math.min(20, Math.max(1, Math.floor(query.limit))) : 10
  const active = listTasks(deps.db, { active: true })
  const take = (rows: Task[], keep: (task: Task) => boolean): Task[] => rows.filter(keep).slice(0, limit)
  const waiting = take(active, task => WAITING_STATUS.has(task.status))
  const confirm = take(active, task => task.status === 'delivered')
  const failed = take(listTasks(deps.db, { active: false }), task => task.status === 'failed' || task.status === 'orphaned')
  const stale = take(active, task => (task.status === 'running' || task.status === 'pending' || task.status === 'waiting_dep')
    && Date.now() - task.last_event_at > deps.staleMinutes * 60_000)
  if (waiting.length === 0 && confirm.length === 0 && failed.length === 0 && stale.length === 0) {
    return '收件箱是空的，没有待你决定或需要关注的任务。'
  }
  const blocks: string[] = []
  if (waiting.length > 0) blocks.push(`【待你决定】${waiting.length}\n${waiting.map(inboxLine).join('\n')}`)
  if (confirm.length > 0) {
    blocks.push(`【待确认】${confirm.length}（${DELIVERY_LINES.state}：默认保持、等你或用户拍板；`
      + `要改 ${DELIVERY_LINES.followupRule}，用户确认后才 ${DELIVERY_LINES.closeCall}，${DELIVERY_LINES.timeout}）\n${confirm.map(inboxLine).join('\n')}`)
  }
  if (failed.length > 0) blocks.push(`【失败/丢失】${failed.length}\n${failed.map(inboxLine).join('\n')}`)
  if (stale.length > 0) blocks.push(`【长时间没动静】${stale.length}\n${stale.map(inboxLine).join('\n')}`)
  return blocks.join('\n')
}

const depLabel = (deps: ToolDeps) => (id: string): string => {  const dep = deps.findTaskInput(id)
  return dep.ok !== true ? '已不存在的任务' : taskLabelWithRef(dep.task)
}

/** 状态主体：关键事实一行一个；验收/交接/失败/产物是可选段。 */
function statusLines(deps: ToolDeps, task: Task): string[] {
  const dep = depLabel(deps)
  const planLine = planStatusLine(task)
  const worktreeLine = worktreeStatusLine(task)
  const lines = [
    `任务「${taskLabelWithRef(task)}」`,
    `状态：${labelOf(task.status)}`,
    ...(task.read_only ? ['权限：只读（读正常，写文件/写 shell 被拒绝）'] : []),
    ...(task.access === 'full' ? [`访问级别：${ACCESS_FULL.label}`] : []),
    ...(planLine === undefined ? [] : [planLine]),
    ...(worktreeLine === undefined ? [] : [worktreeLine]),
    ...(task.group_id ? [`分组：${task.group_id}`] : []),
    ...(task.priority !== 0 ? [`优先级：${task.priority}`] : []),
    `子会话：${task.target ?? '-'}`,
    `目标：${task.goal}`,
  ]
  if (task.depends_on.length > 0) lines.push(`前置任务：${task.depends_on.map(dep).join('、')}`)
  if (task.write_scopes.length > 0) lines.push(`写域：${task.write_scopes.join('、')}`)
  if (task.artifact_dir) lines.push(`产物目录：${task.artifact_dir}`)
  if (task.artifact_store_dir) lines.push(`产物真源：${task.artifact_store_dir}`)
  if (task.goal_state !== null && task.goal_state !== undefined) {
    const phaseText = task.goal_state.phase
    const phase = (phaseText === undefined ? undefined : GOAL_PHASE_LABEL[phaseText]) ?? phaseText ?? '未知'
    const activation = task.goal_state.activation === 'armed' ? '自动续轮（宿主 goal 轮次驱动）' : '不自动续轮'
    const revision = task.goal_state.revision === undefined ? '' : `｜修订 ${task.goal_state.revision}`
    lines.push(`目标状态：${phase}｜${activation}${revision}`)
    const started = typeof task.goal_state.roundsStarted === 'number' && Number.isFinite(task.goal_state.roundsStarted) ? task.goal_state.roundsStarted : 0
    if (started > 0 || task.goal_state.activation === 'armed') lines.push(`目标轮次：${started}/${task.goal_state.maxGoalRounds ?? '?'}`)
  } else if ((task.goal_rounds ?? 0) > 0) {
    lines.push(`续跑：已配置 goalRounds=${task.goal_rounds}，但平台 goal 尚未建立（当前不会自动续轮）`)
  }
  if (task.question) {
    lines.push(`问题：${task.question}`)
    if (task.options.length > 0) lines.push(`选项：${task.options.join(' / ')}`)
  }
  if (task.status === 'delivered') {
    const configured = deps.config?.deliveredTimeoutMinutes
    const timeout = typeof configured === 'number' && Number.isFinite(configured)
      ? Math.max(1, Math.min(1440, Math.floor(configured))) : DELIVERED_TIMEOUT_MINUTES
    lines.push(`交付：${DELIVERY_LINES.state}（默认等你或用户确认；超过 ${timeout} 分钟自动完成）`)
  }
  if (task.close_reason !== null && task.close_reason !== undefined) lines.push(`关闭：${closeReasonLabel(task.close_reason)}`)
  lines.push(...handoffStatusLines(handoffOfTask(deps.db, task)))
  const teamLine = teamLinkStatusLine(task)
  if (teamLine !== '') lines.push(teamLine)
  if (task.acceptance !== null) lines.push(...acceptanceStatusLines(task.acceptance))
  else if ((checksOf(task) ?? []).length > 0) lines.push(`验收：已配置 ${(checksOf(task) ?? []).length} 条可执行检查（交付前自动执行，未通过拒绝交付）`)
  if (task.retry_of) {
    const source = getTask(deps.db, task.retry_of)
    lines.push(`重派自：${source === undefined ? '已不存在的任务' : taskLabelWithRef(source)}`)
  }
  if (task.error !== null && task.error !== undefined) lines.push(`原因：${task.error}`)
  if (task.last_failure !== null && task.last_failure !== undefined) lines.push(...failureRecordLines(task.last_failure))
  lines.push(...artifactLines({ artifacts: task.artifacts }, { counts: true }))
  return lines
}

function lastMessageLines(
  record: LastMessage,
  { full = false, resolved = null }: { full?: boolean, resolved?: { text: string, source?: string, unavailable?: string } | null } = {},
): string[] {
  const where = record.stored === 'file' ? '全文存 reports 文件' : (record.stored === 'host' ? '正文在子会话（宿主会话日志）' : '内联存台账')
  const head = `最近返回（结算 ${record.stopReason ?? '未知'}｜${record.chars ?? '?'} 字｜${where}）：`
  const text = resolved === null ? readLastMessage(record) : resolved.text
  const degraded = resolved !== null && resolved.source === 'summary' ? `（正文不可读：${resolved.unavailable ?? HOST_LOG_MISSING}；以下只是摘要）` : ''
  if (full) return [head, ...(degraded === '' ? [] : [degraded]), text === '' ? '- 空' : text]
  if (record.stored === 'file' && resolved === null) {
    return [head, `全文：${record.path ?? '(路径缺失)'}`, `摘要：${record.summary || '-'}`, '看全文：task_query({ view: \'status\', include: \'full\' })']
  }
  if (text.length <= PREVIEW_CHARS) return [head, ...(degraded === '' ? [] : [degraded]), text]
  return [head, ...(degraded === '' ? [] : [degraded]), `${text.slice(0, PREVIEW_CHARS)}…`, `（已截断，共 ${record.chars ?? text.length} 字；全文用 include=full）`]
}

async function renderStatus(deps: ToolDeps, query: Extract<TaskQuery, { view: 'status' }>): Promise<string> {
  const found = deps.findTaskInput(query.task_id)
  if (found.ok !== true) return found.message
  const task = found.task
  const lines = statusLines(deps, task)
  if (task.last_message !== null && task.last_message !== undefined) {
    const full = query.include === 'full'
    const resolved = full ? await resolveLastMessage(task.last_message, { body: deps.bodySource, sessionId: task.session_id ?? undefined }) : null
    lines.push(...lastMessageLines(task.last_message, { full, resolved }))
  }
  if (task.session_id !== null && task.session_id !== undefined) {
    lines.push('打开方式：协调者会话的子代理目录（subagent catalog），按上面的子会话 id 打开。')
  }
  const recent = recentMessages(deps.db, task.id, 3).map(row => `- [${row.kind}] ${short(row.rendered, 80)}`).join('\n')
  lines.push(`最近消息：\n${recent || '- 无'}`)
  return lines.join('\n')
}

function renderDetail(deps: ToolDeps, query: Extract<TaskQuery, { view: 'detail' }>, exec: ToolExecContext): string {
  const found = deps.findTaskInput(query.task_id)
  if (found.ok !== true) return found.message
  const task = found.task
  const caller = exec.agent?.id ?? exec.agent?.session?.id
  const callerId = caller == null ? undefined : String(caller)
  const ownerId = task.session_id == null ? undefined : String(task.session_id)
  if (ownerId === undefined || callerId === undefined || callerId !== ownerId) {
    deps.log('task.detail.rejected', { taskId: task.id, agentId: exec.agent?.id, detail: { caller: callerId ?? null, owner: ownerId ?? null } })
    return `读取被拒绝：detail 视图只对任务自己的子会话开放（任务「${taskLabelWithRef(task)}」属于子会话 ${task.target ?? ownerId ?? '（尚未派发）'}，当前调用方 ${callerId ?? '（未知）'}）。主会话查任务用 view: 'status'。`
  }
  return renderTaskDetail(task, {
    dependencies: upstreamBrief(deps.db, task.depends_on),
    experience: task.brief?.experience as DetailExperience | undefined,
    artifacts: task.artifacts,
    preferences: renderTaskPreferenceBlock(loadTaskPreferences(deps.db, [task.target_dir, task.brief?.target])),
  })
}

export function createTaskQueryTool(deps: ToolDeps): ToolDefinition {
  const mainList = mainOnly(deps, (query: Extract<TaskQuery, { view: 'list' }>) => renderList(deps, query))
  const mainInbox = mainOnly(deps, (query: Extract<TaskQuery, { view: 'inbox' }>) => renderInbox(deps, query))
  const mainStatus = mainOnly(deps, (query: Extract<TaskQuery, { view: 'status' }>) => renderStatus(deps, query))
  return wrap(
    'task_query',
    '读任务：view:"list"（默认）列活跃任务，view:"inbox" 收件箱（待你决定/待确认/失败丢失/长时间没动静），view:"status" 单任务详情，view:"detail" 子会话读自己的创建详情。只读；list/inbox/status 仅协调者，detail 仅任务自己的子会话。',
    objectSchema({
      view: { type: 'string', enum: ['list', 'inbox', 'status', 'detail'], description: '视图，默认 list；status/detail 需要 task_id' },
      active: { type: 'boolean', description: 'list：是否只看活跃任务，默认 true' }, group: { type: 'string', description: 'list：可选，只看这个分组' },
      limit: { type: 'number', description: 'inbox：每类最多几条，默认 10，最大 20' },
      task_id: str('status/detail：任务编号，如 t-1a2b3c4d'), include: str('status：填 full 时冷读子会话最新返回全文'),
    }),
    async (args, exec) => {
      const parsed = QuerySchema.safeParse({ ...args, view: args.view === undefined || args.view === '' ? 'list' : args.view })
      if (!parsed.success) return `task_query 入参不合法：view 只能是 list / inbox / status / detail，status/detail 需要 task_id。收到 ${JSON.stringify(args.view)}。`
      const query = parsed.data
      switch (query.view) {
        case 'list': return mainList(query, exec)
        case 'inbox': return mainInbox(query, exec)
        case 'status': return mainStatus(query, exec)
        case 'detail': return renderDetail(deps, query, exec)
        default: return assertNever(query)
      }
    },
  )
}

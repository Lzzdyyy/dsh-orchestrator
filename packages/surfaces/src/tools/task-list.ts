// `task_list`：任务名册（view:"list"）与收件箱（view:"inbox"，原 task_inbox 的实现，输出逐字不变）。

import type { DatabaseSync } from 'node:sqlite'
import { DELIVERY_LINES } from '../../../kernel/src/copy.ts'
import { listTasks, recentMessages } from '../../../runtime/src/ledger.ts'
import type { Task } from '../../../runtime/src/ledger.ts'
import { planListMarker } from '../../../runtime/src/plan-mode.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolArgs, ToolExecContext, ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import { worktreeListMarker } from '../../../runtime/src/worktree/request.ts'
import type { ToolDeps } from './deps.ts'
import { ACTIVE_STATUS, WAITING_STATUS, labelOf, short } from './shared.ts'

function taskLine(db: DatabaseSync, task: Task, { staleMinutes = 30 }: { staleMinutes?: number } = {}): string {
  const planMarker = `${worktreeListMarker(task)}${planListMarker(task)}`
  // 权限标记：只读优先（互斥保证两者不会同时出现），完整访问在状态词后缀「·完整访问」。
  const stateLabel = task.read_only
    ? `${labelOf(task.status)}·只读`
    : `${labelOf(task.status)}${task.access === 'full' ? '·完整访问' : ''}`
  const parts = [
    `- ${taskLabelWithRef(task)}`,
    `${stateLabel}${planMarker}`,
    `子会话 ${task.target ?? '-'}`,
    `目标：${short(task.goal)}`,
  ]
  if (task.status === 'waiting_dep') {
    parts.push(`等前置 ${task.depends_on.length} 个${task.priority ? `｜P${task.priority}` : ''}`)
  }
  if (task.group_id) parts.push(`组 ${task.group_id}`)
  const latest = recentMessages(db, task.id, 1)[0]
  parts.push(`最近：${latest === undefined ? '-' : short(latest.rendered)}`)
  if (task.status === 'pending' && task.session_id === null) {
    parts.push(task.queued_at === null || task.queued_at === undefined ? '待派发' : '排队中（等并发槽位）')
  }
  if (ACTIVE_STATUS.has(task.status)) {
    const idleMs = Date.now() - task.last_event_at
    if (idleMs > staleMinutes * 60_000) parts.push(`⚠ 已 ${Math.floor(idleMs / 60_000)} 分钟无动静`)
  }
  return parts.join('｜')
}

export function createTaskListTool(deps: ToolDeps): ToolDefinition {
  const { db, staleMinutes, requireMain } = deps

  // 收件箱（原 task_inbox 的实现，输出逐字不变）。
  const inboxView = async (args: ToolArgs, exec: ToolExecContext): Promise<string> => {
    const denied = requireMain(exec)
    if (denied !== undefined) return denied
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.min(20, Math.max(1, Math.floor(args.limit)))
      : 10
    const active = listTasks(db, { active: true })
    const take = (rows: Task[], keep: (task: Task) => boolean): Task[] => rows.filter(keep).slice(0, limit)
    const waiting = take(active, task => WAITING_STATUS.has(task.status))
    // 两段式终态：已交付待确认的任务要协调者/用户拍板（确认或追问），单独一栏。
    const confirm = take(active, task => task.status === 'delivered')
    const failed = take(listTasks(db, { active: false }), task => task.status === 'failed' || task.status === 'orphaned')
    const stale = take(active, task => (task.status === 'running' || task.status === 'pending' || task.status === 'waiting_dep')
      && Date.now() - task.last_event_at > staleMinutes * 60_000)
    if (waiting.length === 0 && confirm.length === 0 && failed.length === 0 && stale.length === 0) {
      return '收件箱是空的，没有待你决定或需要关注的任务。'
    }
    const blocks: string[] = []
    const lineOf = (task: Task): string => {
      const question = task.question ? `｜问题：${short(task.question, 80)}` : ''
      const options = task.options?.length > 0 ? `｜选项：${task.options.join(' / ')}` : ''
      return `- ${taskLabelWithRef(task)}｜${labelOf(task.status)}${question}${options}`
    }
    if (waiting.length > 0) blocks.push(`【待你决定】${waiting.length}\n${waiting.map(lineOf).join('\n')}`)
    if (confirm.length > 0) {
      blocks.push(`【待确认】${confirm.length}（${DELIVERY_LINES.state}：默认保持、等你或用户拍板；`
        + `要改 ${DELIVERY_LINES.followupRule}，用户确认后才 ${DELIVERY_LINES.closeCall}，${DELIVERY_LINES.timeout}）\n${confirm.map(lineOf).join('\n')}`)
    }
    if (failed.length > 0) blocks.push(`【失败/丢失】${failed.length}\n${failed.map(lineOf).join('\n')}`)
    if (stale.length > 0) blocks.push(`【长时间没动静】${stale.length}\n${stale.map(lineOf).join('\n')}`)
    return blocks.join('\n')
  }

  return (
    wrap('task_list', '列出任务。view:"list"（默认）列活跃任务（waiting_dep/pending/running/waiting/待确认），active=false 连历史一起列，可按 group 过滤看组进度；view:"inbox" 是收件箱（待你决定/待确认/失败丢失/长时间没动静，只读不写台账，原 task_inbox）。', objectSchema({
      view: { type: 'string', enum: ['list', 'inbox'], description: '视图：list（默认，任务列表）｜inbox（收件箱，吸收原 task_inbox）' },
      active: { type: 'boolean', description: 'list 视图：是否只看活跃任务，默认 true' },
      group: str('list 视图：可选，只看这个分组的任务'),
      limit: { type: 'number', description: 'inbox 视图：每类最多几条，默认 10，最大 20' },
    }), async (args, exec) => {
      const view = typeof args.view === 'string' ? args.view.trim() : ''
      if (view === 'inbox') return inboxView(args, exec)
      if (view !== '' && view !== 'list') {
        return `view 只能是 list / inbox（默认 list）：收到的是 ${JSON.stringify(args.view)}。旧的 task_inbox 已并入本工具，改成 task_list({ view: 'inbox' })。`
      }
      if (view === '' && args.limit !== undefined) {
        return 'limit 只在收件箱视图生效：要看「待你决定/失败/长时间没动静」请传 view: \'inbox\'（原 task_inbox 已并入本工具）。'
      }
      const denied = requireMain(exec)
      if (denied !== undefined) return denied
      const all = listTasks(db, { active: args.active !== false })
      const group = typeof args.group === 'string' ? args.group.trim() : ''
      const tasks = group === '' ? all : all.filter(task => task.group_id === group)
      if (tasks.length === 0) {
        if (group !== '') return `组「${group}」里没有任务。`
        return args.active === false ? '台账里还没有任何任务。' : '没有活跃任务。'
      }
      const delivered = tasks.filter(task => task.status === 'delivered').length
      const header = group === ''
        ? ''
        : `组「${group}」：${tasks.filter(task => task.status === 'done').length}/${tasks.length} 完成`
          + `${delivered > 0 ? `｜待确认 ${delivered}` : ''}\n`
      return header + tasks.map(task => taskLine(db, task, { staleMinutes })).join('\n')
    })
  )
}

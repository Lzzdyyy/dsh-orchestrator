import type { DatabaseSync } from 'node:sqlite'
import type { Automation, GroupMeta, GroupStatusCounts, Task } from '../../../runtime/src/ledger.ts'
import { getGroupMeta, getTask } from '../../../runtime/src/ledger.ts'
import { statusesWith } from '../../../kernel/src/status-facts.ts'
import { text } from '../../../kernel/src/util.ts'
import { DAY_MS, WORKBENCH_LIMITS } from './limits.ts'
import { dayKeyOf } from '../../../kernel/src/workbench/date.ts'
import { timingText } from './timing.ts'

export const ACTIVE_FOR_GROUP = statusesWith('active')

/** 数值守卫（`Number.isFinite` 在 TS 里不收窄 unknown / nullable）。 */
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** 组卡的状态计数。 */
export interface GroupCounts {
  total: number
  active: number
  delivered: number
  done: number
  failed: number
}

/** 组卡投影的一行（面板直接渲染）。 */
export interface GroupRollup {
  id: string
  name: string
  goal: string | null
  color: string | null
  archived: boolean
  virtual: boolean
  updatedAt: number | null
  counts: GroupCounts
  artifactCount: number
  lastEventAt: number | null
  nextPlannedAt: number | null
  automationCount: number
  automationActiveCount: number
  canRename: boolean
  canArchive: boolean
}

/** groupRollups 的输入。 */
export interface GroupRollupInput {
  keys?: readonly string[]
  meta?: readonly GroupMeta[]
  counts?: ReadonlyMap<string, GroupStatusCounts>
  tasks?: readonly Task[]
  automations?: readonly Automation[]
  now?: number
}

/**
 * 组卡投影（纯函数）：把「组键并集 + 元数据 + 状态计数 + 任务 + 自动化」压成面板要的行。
 * 顺序：未归档在前、最近活跃在前。
 */
export function groupRollups({
  keys = [],
  meta = [],
  counts = new Map(),
  tasks = [],
  automations = [],
  now = Date.now(),
}: GroupRollupInput = {}): GroupRollup[] {
  const metaById = new Map(meta.map(row => [row.id, row]))
  const taskByGroup = new Map<string, Task[]>()
  for (const task of tasks) {
    const id = task.group_id
    if (typeof id !== 'string' || id === '') continue
    const list = taskByGroup.get(id) ?? []
    list.push(task)
    taskByGroup.set(id, list)
  }
  const automationByGroup = new Map<string, Automation[]>()
  for (const row of automations) {
    if (row.kind !== 'group' || row.deleted_at !== null) continue
    const key = row.ref_id ?? ''
    const list = automationByGroup.get(key) ?? []
    list.push(row)
    automationByGroup.set(key, list)
  }
  const rows: GroupRollup[] = []
  for (const id of keys) {
    const row = metaById.get(id) ?? null
    const stat = counts.get(id) ?? { total: 0 }
    const groupTasks = taskByGroup.get(id) ?? []
    // 台账的 `active` 能力含 delivered（待确认也算活跃）；组卡把「待确认」单列，所以这里减掉它。
    const active = ACTIVE_FOR_GROUP.reduce((sum, status) => sum + (stat[status] ?? 0), 0) - (stat.delivered ?? 0)
    const failed = (stat.failed ?? 0) + (stat.orphaned ?? 0)
    let artifactCount = 0
    let lastEventAt = 0
    let nextPlannedAt: number | null = null
    for (const task of groupTasks) {
      artifactCount += Array.isArray(task.artifacts) ? task.artifacts.length : 0
      if (isNum(task.last_event_at)) lastEventAt = Math.max(lastEventAt, task.last_event_at)
      if (isNum(task.planned_at) && task.planned_at > now) {
        nextPlannedAt = nextPlannedAt === null ? task.planned_at : Math.min(nextPlannedAt, task.planned_at)
      }
    }
    const automationsOfGroup = automationByGroup.get(id) ?? []
    rows.push({
      id,
      name: row === null ? id : row.name,
      goal: row === null ? null : row.goal,
      color: row === null ? null : row.color,
      archived: row === null ? false : row.archived === true,
      // virtual = 只有 tasks.group_id、还没有元数据行（工作台第一次改名时会补上元数据）
      virtual: row === null,
      updatedAt: row === null ? null : row.updated_at,
      counts: {
        total: stat.total ?? 0,
        active,
        delivered: stat.delivered ?? 0,
        done: stat.done ?? 0,
        failed,
      },
      artifactCount,
      lastEventAt: lastEventAt === 0 ? null : lastEventAt,
      nextPlannedAt,
      automationCount: automationsOfGroup.length,
      automationActiveCount: automationsOfGroup.filter(item => item.active === true).length,
      // 与动作同源：归档组不能改名，未归档组都能归档（软删）。
      canRename: row === null ? true : row.archived !== true,
      canArchive: true,
    })
  }
  rows.sort((left, right) => {
    if (left.archived !== right.archived) return left.archived ? 1 : -1
    const leftAt = left.lastEventAt ?? 0
    const rightAt = right.lastEventAt ?? 0
    if (leftAt !== rightAt) return rightAt - leftAt
    return left.id.localeCompare(right.id)
  })
  return rows
}

/** 日历里的一条任务。 */
export interface CalendarTask {
  id: string
  ref: string | null
  title: string
  status: Task['status']
  groupId: string | null
  plannedAt: number
  artifactCount: number
}

/** 日历里的一条自动化（`nextFireAt` 由调用方从宿主缓存补）。 */
export interface CalendarAutomation {
  id: string
  title: string
  kind: string
  refId: string | null
  timingText: string
  nextFireAt: number
  active: boolean
}

/** 日历的一天。 */
export interface CalendarDay {
  date: string
  tasks: CalendarTask[]
  automations: CalendarAutomation[]
}

/** 日历投影。 */
export interface CalendarProjection {
  from: number
  to: number
  days: CalendarDay[]
}

/** 日历投影的自动化输入（镜像行 + 进程内缓存的下次触发时间）。 */
export type CalendarAutomationInput = Automation & { nextFireAt?: number | null }

/** calendarWindow 的输入。 */
export interface CalendarWindowInput {
  tasks?: readonly Task[]
  automations?: readonly CalendarAutomationInput[]
  from: number
  to: number
}

/**
 * 日历投影（纯函数）：只取 [from, to] 窗口内「有排期任务」或「有自动化触发」的日子。
 */
export function calendarWindow({
  tasks = [],
  automations = [],
  from,
  to,
}: CalendarWindowInput): CalendarProjection {
  const days = new Map<string, CalendarDay>()
  const bucket = (date: string): CalendarDay => {
    const found = days.get(date) ?? { date, tasks: [], automations: [] }
    days.set(date, found)
    return found
  }
  for (const task of tasks) {
    if (!isNum(task.planned_at) || task.planned_at < from || task.planned_at > to) continue
    bucket(dayKeyOf(task.planned_at)).tasks.push({
      id: task.id,
      ref: task.ref ?? null,
      title: task.title,
      status: task.status,
      groupId: task.group_id ?? null,
      plannedAt: task.planned_at,
      artifactCount: Array.isArray(task.artifacts) ? task.artifacts.length : 0,
    })
  }
  for (const row of automations) {
    if (!isNum(row.nextFireAt) || row.nextFireAt < from || row.nextFireAt > to) continue
    bucket(dayKeyOf(row.nextFireAt)).automations.push({
      id: row.id,
      title: row.title,
      kind: row.kind,
      refId: row.ref_id ?? null,
      timingText: timingText(row.timing),
      nextFireAt: row.nextFireAt,
      active: row.active === true,
    })
  }
  const sorted = [...days.values()].sort((left, right) => left.date.localeCompare(right.date))
  for (const day of sorted) {
    day.tasks.sort((left, right) => left.plannedAt - right.plannedAt)
    day.automations.sort((left, right) => left.nextFireAt - right.nextFireAt)
  }
  return { from, to, days: sorted }
}

/** 下一个要做的排期（组卡/总览/排期右栏共用同一口径）。 */
export function nextPlanned(tasks: readonly Task[] = [], now = Date.now()): Task | null {
  let best: Task | null = null
  for (const task of tasks) {
    if (!isNum(task.planned_at) || task.planned_at < now) continue
    if (best === null || (isNum(best.planned_at) && task.planned_at < best.planned_at)) best = task
  }
  return best
}

/** 未分组任务在组排行里的固定键（不落库，与组页的「未分组」虚拟卡同口径）。 */
const UNGROUPED_KEY = '__ungrouped__'

/** 失败归因：取 `tasks.error` 首行（截 60 字）；没有错误信息时回落状态名，不猜原因。 */
export function failureReasonOf(task: { error?: unknown; status?: unknown } | null | undefined): string {
  // split 至少返回一个片段。
  const line = (String(task?.error ?? '').split('\n')[0] ?? '').trim()
  if (line !== '') return line.slice(0, 60)
  return task?.status === 'orphaned' ? '会话丢失（没有错误信息）' : '失败（没有错误信息）'
}

/** 产物类型：只按路径扩展名归类，**不读文件内容**。 */
export function artifactKindOf(path: unknown): string {
  const name = String(path ?? '').split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return '无扩展名'
  const ext = name.slice(dot + 1).toLowerCase()
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : '其他'
}

/** 复盘页的失败归因一行。 */
export interface ReviewFailure {
  reason: string
  count: number
}

/** 复盘页的产物类型一行。 */
export interface ReviewArtifactKind {
  ext: string
  count: number
}

/** 复盘页的组排行一行。 */
export interface ReviewGroupRow {
  id: string
  name: string
  delivered: number
  failed: number
  total: number
}

/** 复盘页统计（面板只画数字卡 + 条 + 排行表）。 */
export interface ReviewStats {
  ok: true
  at: number
  days: number
  from: number
  to: number
  delivered: number
  accepted: number
  avgDeliverMs: number | null
  failed: number
  messages: number
  failures: ReviewFailure[]
  artifacts: ReviewArtifactKind[]
  groups: ReviewGroupRow[]
}

/** reviewStats 的输入。 */
export interface ReviewStatsInput {
  tasks?: readonly Task[]
  groups?: readonly GroupMeta[]
  messages?: unknown
  days?: unknown
  now?: number
}

/**
 * 复盘页的纯投影（设计稿 §3.6）：**只用台账既有时间戳**（created_at / delivered_at / accepted_at /
 * updated_at）、`tasks.error` 首行、产物路径与 messages 条数。不新增埋点、不读产物文件内容。
 * 口径：交付/确认 = 落在窗口内的 delivered_at / accepted_at；平均时长只统计窗口内交付且有 created_at 的行；
 * 失败 = 窗口内 updated_at 且状态 failed/orphaned；组排行 = 窗口内有创建/交付/失败的任务。
 */
export function reviewStats({
  tasks = [],
  groups = [],
  messages = 0,
  days = 7,
  now = Date.now(),
}: ReviewStatsInput = {}): ReviewStats {
  const windowDays = Math.min(WORKBENCH_LIMITS.reviewWindowDays, Math.max(1, Math.trunc(Number(days)) || 7))
  const to = now
  const from = to - windowDays * DAY_MS
  const inWindow = (ms: unknown): ms is number => isNum(ms) && ms >= from && ms <= to
  const delivered = tasks.filter(task => inWindow(task.delivered_at))
  const accepted = tasks.filter(task => inWindow(task.accepted_at)).length
  const spans = delivered
    .map(task => (isNum(task.delivered_at) && isNum(task.created_at) ? task.delivered_at - task.created_at : null))
    .filter((ms): ms is number => isNum(ms) && ms >= 0)
  const avgDeliverMs = spans.length === 0 ? null : Math.round(spans.reduce((sum, ms) => sum + ms, 0) / spans.length)
  const failed = tasks.filter(task => (task.status === 'failed' || task.status === 'orphaned') && inWindow(task.updated_at))
  const failedIds = new Set(failed.map(task => task.id))
  const reasons = new Map<string, number>()
  for (const task of failed) {
    const reason = failureReasonOf(task)
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  }
  const failures: ReviewFailure[] = [...reasons.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason))
    .slice(0, WORKBENCH_LIMITS.reviewReasons)
  // 产物：窗口内「创建或交付」的任务的产物，按扩展名计数，同一路径只算一次（不读文件内容）。
  const kinds = new Map<string, number>()
  const paths = new Set<string>()
  for (const task of tasks) {
    if (!inWindow(task.created_at) && !inWindow(task.delivered_at)) continue
    for (const artifact of Array.isArray(task.artifacts) ? task.artifacts : []) {
      const path = text(artifact?.path)
      if (path === '' || paths.has(path)) continue
      paths.add(path)
      const kind = artifactKindOf(path)
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    }
  }
  const artifacts: ReviewArtifactKind[] = [...kinds.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((left, right) => right.count - left.count || left.ext.localeCompare(right.ext))
    .slice(0, WORKBENCH_LIMITS.reviewArtifacts)
  const names = new Map(groups.map(row => [row.id, row.name]))
  const rank = new Map<string, ReviewGroupRow>()
  const bump = (key: string, field: 'delivered' | 'failed' | 'total'): void => {
    if (!rank.has(key)) {
      rank.set(key, {
        id: key === UNGROUPED_KEY ? '' : key,
        name: key === UNGROUPED_KEY ? '未分组' : (text(names.get(key)) || key),
        delivered: 0, failed: 0, total: 0,
      })
    }
    const row = rank.get(key)
    if (row !== undefined) row[field] += 1
  }
  for (const task of tasks) {
    const active = inWindow(task.created_at) || inWindow(task.delivered_at) || failedIds.has(task.id)
    if (!active) continue
    const key = text(task.group_id) === '' ? UNGROUPED_KEY : text(task.group_id)
    bump(key, 'total')
    if (inWindow(task.delivered_at)) bump(key, 'delivered')
    if (failedIds.has(task.id)) bump(key, 'failed')
  }
  const rows: ReviewGroupRow[] = [...rank.entries()]
    .sort((left, right) => right[1].delivered - left[1].delivered
      || right[1].failed - left[1].failed
      || right[1].total - left[1].total
      || left[1].name.localeCompare(right[1].name))
    .slice(0, WORKBENCH_LIMITS.reviewGroups)
    .map(([, row]) => row)
  return {
    ok: true,
    at: to,
    days: windowDays,
    from,
    to,
    delivered: delivered.length,
    accepted,
    avgDeliverMs,
    failed: failed.length,
    messages: isNum(messages) ? messages : 0,
    failures,
    artifacts,
    groups: rows,
  }
}

/** 关系图里的一层组外前置节点。 */
export interface GraphExternalDep {
  id: string
  ref: string | null
  title: string
  status: Task['status']
  groupId: string | null
  groupName: string
}

/** 关系图的辅助数据。 */
export interface GraphProjection {
  external: GraphExternalDep[]
  truncated: boolean
}

/**
 * 关系图（未发布）的只读辅助数据：本组任务依赖里**不在本组**的 id，解析成一层组外前置节点。
 *
 * 为什么在服务端补：客户端合并 2s 快照会受全局历史窗口（host-route `limit=200`）截断，组内早已完成
 * 的老节点会被挤出窗口、链直接断；组投影是「本组最多 300 条」的同源视图，与看板同频（15s）。
 * 只展开一层（组外前置自己的 depends_on 不再展开）；条数硬上限见 `WORKBENCH_LIMITS.graphExternalDeps`。
 */
export const graphOf = (db: DatabaseSync, tasks: readonly Task[]): GraphProjection => {
  const rows = tasks.slice(0, WORKBENCH_LIMITS.groupTasks)
  const memberIds = new Set(rows.map(task => task.id))
  const external = new Map<string, GraphExternalDep>()
  for (const task of rows) {
    for (const id of Array.isArray(task.depends_on) ? task.depends_on : []) {
      if (memberIds.has(id) || external.has(id)) continue
      const dep = getTask(db, id)
      if (dep === undefined) continue
      const groupId = dep.group_id ?? null
      external.set(id, {
        id: dep.id,
        ref: dep.ref ?? null,
        title: dep.title,
        status: dep.status,
        groupId,
        groupName: groupId === null || groupId === '' ? '未分组' : (getGroupMeta(db, groupId)?.name ?? groupId),
      })
    }
  }
  const limit = WORKBENCH_LIMITS.graphExternalDeps
  return {
    external: [...external.values()].slice(0, limit),
    truncated: tasks.length > rows.length || external.size > limit,
  }
}

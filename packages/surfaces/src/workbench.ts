// 工作台 v1（P11）的服务端实现：组一等的只读投影 + 三个窄写口 + 原生自动化的桥。
//
// 边界（设计稿 §5，实施时不得放宽）：
// - 只读投影 `groups` / `group` / `calendar` / `stats` / `automations` 不写台账、不 spawn、不改任务状态
//   （唯一例外是 `automations()` 的镜像同步：只写 active / updatedAt，宿主为准）；
// - 写动作只有 `saveGroup` / `archiveGroup` / `setPlan` / `automation-*`，全部 owner-only + clientRequestId
//   幂等（路由层做）+ confirm（危险动作）+ 审计日志；
// - **不提供** task-create / plan-approve / message / close-all / patch-task（设计稿 §5.3 反例清单）：
//   派发必须过协调者，计划批准与交付确认必须过既有闸门；
// - 自动化的真身是宿主 `ctx.schedule`（create/view/edit + timing kind：daily/weekly/cron/rrule 白名单）。
//   本模块只做镜像、授权审计与降级。
import type { DatabaseSync } from 'node:sqlite'
import type { Automation, GroupMeta, GroupStatusCounts, Task } from '../../runtime/src/ledger.ts'
import {
  countMessagesBetween, getAutomation, getGroupMeta, getMainSessionId, getTask, groupStatusCounts, insertAutomation,
  listAutomations, listGroupKeys, listGroupMeta, listTasks, setGroupArchived, setTaskPlannedAt, updateAutomationRow,
  upsertGroupMeta,
} from '../../runtime/src/ledger.ts'
import { panelFailure } from '../../kernel/src/action-errors.ts'
import type { PanelFailure } from '../../kernel/src/action-errors.ts'
import { statusesWith } from '../../kernel/src/status-facts.ts'
import { statusLabel } from '../../kernel/src/state.ts'
import { taskLabel, taskLabelWithRef } from '../../kernel/src/task/label.ts'
import { taskRefTokenOfAny } from '../../kernel/src/task/ref.ts'
import { pad, text } from '../../kernel/src/util.ts'
import { dayKeyOf } from '../../kernel/src/workbench/date.ts'
import { automationGate, groupArchiveGate, groupSaveGate, planSetGate } from './panel-gates.ts'
import type { AutomationGateResult } from './panel-gates.ts'

export { dayKeyOf }

export const WORKBENCH_LIMITS = Object.freeze({
  groups: 200,
  groupTasks: 300,
  groupArtifacts: 200,
  calendarWindowDays: 62,
  calendarNext: 5,
  reviewWindowDays: 62,
  reviewGroups: 10,
  reviewReasons: 5,
  reviewArtifacts: 8,
  graphExternalDeps: 60,
})
const AUTOMATION_TITLE_MAX = 120
const AUTOMATION_PROMPT_MAX = 2000
const DAY_MS = 24 * 60 * 60 * 1000
const PLAN_WINDOW_MS = 366 * DAY_MS * 2

/** 台账 `active` 能力对应的状态（组卡用它算「进行中」，再减掉待确认）。 */
const ACTIVE_FOR_GROUP = statusesWith('active')

const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const bump = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

// ── 时间选择器 ───────────────────────────────────────────────────────────────

/** 宿主 `ScheduleTiming` 的白名单形状（只允许每天/每周/cron，rrule 直通）。 */
export type ScheduleTiming =
  | { kind: 'daily'; daily: { time: string; time_zone: string } }
  | { kind: 'weekly'; weekly: { time: string; time_zone: string; weekdays: number[] } }
  | { kind: 'cron'; cron: { expression: string; time_zone: string } }
  | { kind: 'rrule'; rrule: string }

/** 归一结果：成功给宿主 timing，失败给可读原因。 */
export type TimingResult = { ok: true; timing: ScheduleTiming } | { ok: false; reason: string }

/** 本地时区名（宿主没有 zone 服务；与日报 `digest.ts` 同口径，取系统时区）。 */
export function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** `HH:MM` / `HH:MM:SS` → 宿主要求的 `HH:MM:SS.SSS`；非法返回 null。 */
function normalizeTime(value: unknown): string | null {
  const match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text(value))
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] === undefined ? 0 : Number(match[3])
  return hour <= 23 && minute <= 59 && second <= 59 ? `${pad(hour)}:${pad(minute)}:${pad(second)}.000` : null
}

const CRON_FIELD = /^[0-9*/,LW#-]+$/i

/** 把面板发来的时间选择器归一成宿主 `ScheduleTiming`（**只允许**白名单三种 + rrule 直通）。 */
export function normalizeTiming(input: unknown, { zone }: { zone?: unknown } = {}): TimingResult {
  const raw = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {}
  const timeZone = text(raw.time_zone) || text(zone) || localZone()
  const kind = text(raw.kind)
  const time = normalizeTime(raw.time)
  if (kind === 'daily') {
    if (time === null) return { ok: false, reason: '每天触发需要一个 HH:MM 时间' }
    return { ok: true, timing: { kind: 'daily', daily: { time, time_zone: timeZone } } }
  }
  if (kind === 'weekly') {
    if (time === null) return { ok: false, reason: '每周触发需要一个 HH:MM 时间' }
    const weekdaysRaw: unknown[] = Array.isArray(raw.weekdays) ? raw.weekdays : []
    const weekdays = [...new Set(weekdaysRaw.map(Number))]
      .filter(day => Number.isSafeInteger(day) && day >= 1 && day <= 7).sort((a, b) => a - b)
    if (weekdays.length === 0) return { ok: false, reason: '每周触发至少要选一天（周一到周日）' }
    return { ok: true, timing: { kind: 'weekly', weekly: { time, time_zone: timeZone, weekdays } } }
  }
  if (kind === 'cron') {
    const expression = text(raw.expression).split(/\s+/).filter(Boolean)
    if (expression.length !== 5 || expression.some(field => !CRON_FIELD.test(field))) {
      return { ok: false, reason: 'cron 需要 5 段（分 时 日 月 周），例如 0 9 * * 1-5' }
    }
    return { ok: true, timing: { kind: 'cron', cron: { expression: expression.join(' '), time_zone: timeZone } } }
  }
  if (kind === 'rrule') {
    const rrule = text(raw.rrule).replace(/\s+/g, ' ')
    if (!/^FREQ=/i.test(rrule)) return { ok: false, reason: 'rrule 需要以 FREQ= 开头，例如 FREQ=DAILY' }
    return { ok: true, timing: { kind: 'rrule', rrule } }
  }
  return { ok: false, reason: '支持的触发方式：每天 / 每周 / cron / rrule' }
}

const WEEKDAY_TEXT = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** 人类可读的触发规则（面板与工具返回共用；不从宿主读，避免两处文案漂移）。 */
export function timingText(timing: unknown): string {
  if (timing === null || typeof timing !== 'object') return '（未知节奏）'
  const record = timing as Record<string, unknown>
  const daily = record.daily as { time?: unknown } | null | undefined
  const weekly = record.weekly as { time?: unknown; weekdays?: unknown } | null | undefined
  const cron = record.cron as { expression?: unknown } | null | undefined
  const kind = record.kind
  if (kind === 'daily' && daily) return `每天 ${String(daily.time ?? '').slice(0, 5) || '--:--'}`
  if (kind === 'weekly' && weekly) {
    const days = Array.isArray(weekly.weekdays)
      ? weekly.weekdays.map(day => WEEKDAY_TEXT[Number(day) - 1] ?? `周${day}`).join('、')
      : ''
    return `每${days} ${String(weekly.time ?? '').slice(0, 5) || '--:--'}`
  }
  if (kind === 'cron' && cron) return `cron ${String(cron.expression ?? '')}`
  if (kind === 'rrule') return `rrule ${String(record.rrule ?? '')}`
  return '（未知节奏）'
}

/** 到期发给协调者的话术：只描述意图（交给协调者自己 task_list 核对后 task_create）。 */
export function defaultPrompt({ kind, refId, what = '' }: { kind?: unknown; refId?: unknown; what?: unknown } = {}): string {
  const ask = text(what) === '' ? '推进这里还没完成的事' : text(what)
  if (kind === 'group') {
    const group = text(refId).replace(/[\r\n]+/g, ' ')
    return [
      `到点了：请处理任务组「${group}」——${ask}。`,
      `先 task_list({ group: '${group}' }) 看组内现状，只补需要推进的任务（task_create({ group: '${group}', ... })），已存在或已完成的不重复派；没有要做的就只回一句「无需派单」。`,
    ].join('\n')
  }
  if (kind === 'task') {
    return `到点了：请跟进任务 ${text(refId)}——${ask}。先 task_status 看进展，需要续派用 task_message，不要新建重复任务；不需要动作就只回一句「无需派单」。`
  }
  return `到点了：${ask}。先 task_list({ view: 'inbox' }) 与 task_list 看现状，只补需要推进的任务（task_create），已存在的不重复派；没有要做的就只回一句「无需派单」。`
}

/** 宿主时间戳字符串 → 毫秒；空值/非法值返回 null。 */
const parseStamp = (value: unknown): number | null => {
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

// ── 只读投影（纯函数） ───────────────────────────────────────────────────────

/** 组卡投影：组键并集 + 元数据 + 状态计数 + 任务 + 自动化 → 面板要的行；未归档在前、最近活跃在前。 */
export function groupRollups({
  keys = [], meta = [], counts = new Map(), tasks = [], automations = [], now = Date.now(),
}: {
  keys?: readonly string[]
  meta?: readonly GroupMeta[]
  counts?: ReadonlyMap<string, GroupStatusCounts>
  tasks?: readonly Task[]
  automations?: readonly Automation[]
  now?: number
} = {}) {
  const metaById = new Map(meta.map(row => [row.id, row]))
  const taskByGroup = new Map<string, Task[]>()
  for (const task of tasks) {
    const id = task.group_id
    if (id === null || id === '') continue
    const list = taskByGroup.get(id)
    if (list === undefined) taskByGroup.set(id, [task])
    else list.push(task)
  }
  const automationByGroup = new Map<string, Automation[]>()
  for (const row of automations) {
    if (row.kind !== 'group' || row.deleted_at !== null) continue
    const key = row.ref_id ?? ''
    const list = automationByGroup.get(key)
    if (list === undefined) automationByGroup.set(key, [row])
    else list.push(row)
  }
  const rows = keys.map(id => {
    const row = metaById.get(id) ?? null
    const stat = counts.get(id) ?? { total: 0 }
    // 台账 `active` 含 delivered（待确认也算活跃）；组卡把「待确认」单列，所以这里减掉它。
    const active = ACTIVE_FOR_GROUP.reduce((sum, status) => sum + (stat[status] ?? 0), 0) - (stat.delivered ?? 0)
    let artifactCount = 0
    let lastEventAt = 0
    let nextPlannedAt: number | null = null
    for (const task of taskByGroup.get(id) ?? []) {
      artifactCount += task.artifacts.length
      if (isNum(task.last_event_at)) lastEventAt = Math.max(lastEventAt, task.last_event_at)
      if (isNum(task.planned_at) && task.planned_at > now) {
        nextPlannedAt = nextPlannedAt === null ? task.planned_at : Math.min(nextPlannedAt, task.planned_at)
      }
    }
    const groupAutomations = automationByGroup.get(id) ?? []
    return {
      id,
      name: row === null ? id : row.name,
      goal: row === null ? null : row.goal,
      color: row === null ? null : row.color,
      archived: row === null ? false : row.archived === true,
      virtual: row === null,
      updatedAt: row === null ? null : row.updated_at,
      counts: {
        total: stat.total ?? 0,
        active,
        delivered: stat.delivered ?? 0,
        done: stat.done ?? 0,
        failed: (stat.failed ?? 0) + (stat.orphaned ?? 0),
      },
      artifactCount,
      lastEventAt: lastEventAt === 0 ? null : lastEventAt,
      nextPlannedAt,
      automationCount: groupAutomations.length,
      automationActiveCount: groupAutomations.filter(item => item.active === true).length,
      canRename: row === null ? true : row.archived !== true,
      canArchive: true,
    }
  })
  rows.sort((left, right) => {
    if (left.archived !== right.archived) return left.archived ? 1 : -1
    const leftAt = left.lastEventAt ?? 0
    const rightAt = right.lastEventAt ?? 0
    if (leftAt !== rightAt) return rightAt - leftAt
    return left.id.localeCompare(right.id)
  })
  return rows
}

/** 日历投影的自动化输入（镜像行 + 进程内缓存的下次触发时间）。 */
export type CalendarAutomationInput = Automation & { nextFireAt?: number | null }

/** 日历投影：只取 [from, to] 窗口内「有排期任务」或「有自动化触发」的日子。 */
export function calendarWindow({
  tasks = [], automations = [], from, to,
}: {
  tasks?: readonly Task[]
  automations?: readonly CalendarAutomationInput[]
  from: number
  to: number
}) {
  const days = new Map<string, { date: string; tasks: Array<Record<string, unknown>>; automations: Array<Record<string, unknown>> }>()
  const bucket = (date: string) => {
    const found = days.get(date) ?? { date, tasks: [], automations: [] }
    days.set(date, found)
    return found
  }
  for (const task of tasks) {
    if (!isNum(task.planned_at) || task.planned_at < from || task.planned_at > to) continue
    bucket(dayKeyOf(task.planned_at)).tasks.push({
      id: task.id, ref: task.ref ?? null, title: task.title, status: task.status,
      groupId: task.group_id ?? null, plannedAt: task.planned_at, artifactCount: task.artifacts.length,
    })
  }
  for (const row of automations) {
    if (!isNum(row.nextFireAt) || row.nextFireAt < from || row.nextFireAt > to) continue
    bucket(dayKeyOf(row.nextFireAt)).automations.push({
      id: row.id, title: row.title, kind: row.kind, refId: row.ref_id ?? null,
      timingText: timingText(row.timing), nextFireAt: row.nextFireAt, active: row.active === true,
    })
  }
  const sorted = [...days.values()].sort((left, right) => left.date.localeCompare(right.date))
  for (const day of sorted) {
    day.tasks.sort((left, right) => Number(left.plannedAt) - Number(right.plannedAt))
    day.automations.sort((left, right) => Number(left.nextFireAt) - Number(right.nextFireAt))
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

/**
 * 复盘页的纯投影（设计稿 §3.6）：只用台账既有时间戳（created_at / delivered_at / accepted_at /
 * updated_at）、`tasks.error` 首行、产物路径与 messages 条数。不新增埋点、不读产物文件内容。
 */
export function reviewStats({
  tasks = [], groups = [], messages = 0, days = 7, now = Date.now(),
}: {
  tasks?: readonly Task[]
  groups?: readonly GroupMeta[]
  messages?: unknown
  days?: unknown
  now?: number
} = {}) {
  const windowDays = Math.min(WORKBENCH_LIMITS.reviewWindowDays, Math.max(1, Math.trunc(Number(days)) || 7))
  const from = now - windowDays * DAY_MS
  const inWindow = (ms: unknown): ms is number => isNum(ms) && ms >= from && ms <= now
  const delivered = tasks.filter(task => inWindow(task.delivered_at))
  const spans = delivered
    .map(task => (isNum(task.delivered_at) && isNum(task.created_at) ? task.delivered_at - task.created_at : null))
    .filter((ms): ms is number => isNum(ms) && ms >= 0)
  const failed = tasks.filter(task => (task.status === 'failed' || task.status === 'orphaned') && inWindow(task.updated_at))
  const failedIds = new Set(failed.map(task => task.id))
  const reasons = new Map<string, number>()
  for (const task of failed) bump(reasons, failureReasonOf(task))
  const failures = [...reasons.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason))
    .slice(0, WORKBENCH_LIMITS.reviewReasons)
  // 产物：窗口内「创建或交付」的任务的产物，按扩展名计数，同一路径只算一次（不读文件内容）。
  const kinds = new Map<string, number>()
  const paths = new Set<string>()
  for (const task of tasks) {
    if (!inWindow(task.created_at) && !inWindow(task.delivered_at)) continue
    for (const artifact of task.artifacts) {
      const path = text(artifact.path)
      if (path === '' || paths.has(path)) continue
      paths.add(path)
      bump(kinds, artifactKindOf(path))
    }
  }
  const artifacts = [...kinds.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((left, right) => right.count - left.count || left.ext.localeCompare(right.ext))
    .slice(0, WORKBENCH_LIMITS.reviewArtifacts)
  const names = new Map(groups.map(row => [row.id, row.name]))
  const rank = new Map<string, { id: string; name: string; delivered: number; failed: number; total: number }>()
  const rankOf = (key: string) => {
    const found = rank.get(key)
    if (found !== undefined) return found
    const row = {
      id: key === UNGROUPED_KEY ? '' : key,
      name: key === UNGROUPED_KEY ? '未分组' : (text(names.get(key)) || key),
      delivered: 0, failed: 0, total: 0,
    }
    rank.set(key, row)
    return row
  }
  for (const task of tasks) {
    const active = inWindow(task.created_at) || inWindow(task.delivered_at) || failedIds.has(task.id)
    if (!active) continue
    const key = text(task.group_id) === '' ? UNGROUPED_KEY : text(task.group_id)
    rankOf(key).total += 1
    if (inWindow(task.delivered_at)) rankOf(key).delivered += 1
    if (failedIds.has(task.id)) rankOf(key).failed += 1
  }
  const rows = [...rank.values()]
    .sort((left, right) => right.delivered - left.delivered
      || right.failed - left.failed
      || right.total - left.total
      || left.name.localeCompare(right.name))
    .slice(0, WORKBENCH_LIMITS.reviewGroups)
  return {
    ok: true as const,
    at: now,
    days: windowDays,
    from,
    to: now,
    delivered: delivered.length,
    accepted: tasks.filter(task => inWindow(task.accepted_at)).length,
    avgDeliverMs: spans.length === 0 ? null : Math.round(spans.reduce((sum, ms) => sum + ms, 0) / spans.length),
    failed: failed.length,
    messages: isNum(messages) ? messages : 0,
    failures,
    artifacts,
    groups: rows,
  }
}

/**
 * 关系图（未发布）的只读辅助数据：本组任务依赖里**不在本组**的 id，解析成一层组外前置节点。
 * 只展开一层（组外前置自己的 depends_on 不再展开）；条数硬上限见 `graphExternalDeps`。
 */
const graphOf = (db: DatabaseSync, tasks: readonly Task[]) => {
  const rows = tasks.slice(0, WORKBENCH_LIMITS.groupTasks)
  const memberIds = new Set(rows.map(task => task.id))
  const external = new Map<string, {
    id: string; ref: string | null; title: string; status: Task['status']; groupId: string | null; groupName: string
  }>()
  for (const task of rows) {
    for (const id of task.depends_on) {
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

// ── 对外形状 ─────────────────────────────────────────────────────────────────

/** 宿主一条 schedule 的只读视图（缺字段按「读不到」处理）。 */
export interface HostScheduleView {
  id?: unknown
  missing?: unknown
  code?: unknown
  status?: unknown
  scheduledAt?: unknown
  updatedAt?: unknown
  lastDelivery?: { deliveredAt?: unknown } | null
  [key: string]: unknown
}

/** 宿主 `ctx.schedule` 的最小结构面（`isAvailable()` 先验证三个方法都在）。 */
export interface ScheduleHost {
  create: (input: Record<string, unknown>) => Promise<HostScheduleView | null | undefined> | HostScheduleView | null | undefined
  view: (input: { id: string }) => unknown
  edit: (input: Record<string, unknown>) => Promise<HostScheduleView | null | undefined> | HostScheduleView | null | undefined
}

/** 自动化目标解析结果（名单外 → 稳定错误码）。 */
type AutomationTarget = { ok: true; id: string } | { ok: false; code: 'AUTOMATION_TARGET_INVALID' }

/** 面板上的一条自动化（镜像行 + 宿主状态 + 进程内缓存的下次触发）。 */
export interface AutomationRowView {
  id: string
  kind: string
  refId: string | null
  refLabel: string | null
  ref: string | null
  title: string
  prompt: string
  timing: Record<string, unknown> | null
  timingText: string
  active: boolean
  scheduleId: string | null
  targetSession: string | null
  targetMissing: boolean
  authorizedAt: number | null
  lastFiredAt: number | null
  lastResult: string | null
  nextFireAt: number | null
  hostStatus: string | null
  hostMissing: boolean
  lastDeliveryAt: number | null
  updatedAt: number
}

/** 只读投影与写动作共享的上下文（由 createWorkbench 装配）。 */
interface WorkbenchContext {
  db: DatabaseSync
  now: () => number
  log: (event: string, fields?: Record<string, unknown>) => void
  allTasks: () => Task[]
  groupExists: (id: string) => boolean
  cachedFireAt: Map<string | null, number>
  scheduleService: () => ScheduleHost | undefined
  mainIdOf: () => string | undefined
  coordinatorList: () => string[]
  isCoordinatorSession: (id: unknown) => boolean
  targetIdOf: (requested: unknown) => AutomationTarget
  isAvailable: () => boolean
  hostView: (id: unknown) => Promise<HostScheduleView | null>
  automationRow: (row: Automation, host: HostScheduleView | null | undefined) => AutomationRowView
}

/** createWorkbench 的装配依赖。 */
export interface WorkbenchDeps {
  db: DatabaseSync
  schedule?: ScheduleHost | (() => ScheduleHost | undefined)
  mainSessionId?: string | (() => string | undefined)
  coordinatorIds?: string[] | (() => string[])
  log?: (event: string, fields?: Record<string, unknown>) => void
  now?: () => number
}

/** 工作台门面：只读投影 + 窄写口。 */
export type Workbench = ReturnType<typeof createWorkbench>

/** 面板动作的原始入参（JSON body 的字段按 unknown 收窄）。 */
type ActionBody = Record<string, unknown>

const KIND_NAMES = ['group', 'task', 'global'] as const
type AutoKind = typeof KIND_NAMES[number]
const kindOf = (value: unknown): AutoKind => (KIND_NAMES.includes(value as AutoKind) ? value as AutoKind : 'global')

/** 错误转可读原因（不带 code 前缀；与面板文案口径一致）。 */
const errorReason = (error: unknown): string => {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return typeof message === 'string' ? message : String(error)
}

/** 宿主 edit/create 回执里的 code（非对象按「无 code」处理）。 */
const resultCode = (result: unknown): unknown =>
  result !== null && typeof result === 'object' ? (result as { code?: unknown }).code : undefined

/** 自动化门控的失败回执（三个写动作共用同一套 code 映射）。 */
const gateFailureOf = (gate: AutomationGateResult, id: unknown): PanelFailure | undefined => {
  if (gate.ok) return undefined
  if (gate.reason === 'unavailable') return panelFailure('AUTOMATION_UNAVAILABLE')
  if (gate.reason === 'not_found') return panelFailure('AUTOMATION_NOT_FOUND', { id })
  return panelFailure('AUTOMATION_NOT_CONFIRMED')
}

/** 乐观并发用的 expectedUpdatedAt 补丁：空值不带，保持旧请求形状。 */
const expectedOf = (row: Automation): { expectedUpdatedAt?: string } =>
  typeof row.expected_updated_at === 'string' && row.expected_updated_at !== '' ? { expectedUpdatedAt: row.expected_updated_at } : {}

// ── 只读投影工厂 ─────────────────────────────────────────────────────────────

function readGroupList(ctx: WorkbenchContext) {
  const { db, now, allTasks } = ctx
  return {
    /** 只读：组清单 + 每组滚动统计。 */
    groups() {
      const at = now()
      const tasks = allTasks()
      const keys = new Set(listGroupKeys(db))
      for (const row of listGroupMeta(db)) keys.add(row.id)
      const rows = groupRollups({
        keys: [...keys].slice(0, WORKBENCH_LIMITS.groups),
        meta: listGroupMeta(db),
        counts: groupStatusCounts(db),
        tasks,
        automations: listAutomations(db),
        now: at,
      })
      const ungrouped = tasks.filter(task => typeof task.group_id !== 'string' || task.group_id === '')
      return {
        ok: true as const,
        at,
        total: rows.length,
        groups: rows,
        // 未分组不是一个组：单独给计数，面板用一张固定的虚拟卡承载（不落库、不可改名）。
        ungrouped: {
          total: ungrouped.length,
          active: ungrouped.filter(task => ACTIVE_FOR_GROUP.includes(task.status) && task.status !== 'delivered').length,
          delivered: ungrouped.filter(task => task.status === 'delivered').length,
          failed: ungrouped.filter(task => task.status === 'failed' || task.status === 'orphaned').length,
        },
      }
    },
  }
}

function readGroupDetail(ctx: WorkbenchContext) {
  const { db, now, allTasks, groupExists } = ctx
  return {
    /** 只读：单组详情（任务行取精简字段，完整卡片仍以 snapshot 为准，避免两份投影漂移）。 */
    group(groupId: unknown) {
      const id = text(groupId)
      if (id === '' || !groupExists(id)) return panelFailure('GROUP_NOT_FOUND', { groupId: id === '' ? groupId : id })
      const at = now()
      const tasks = allTasks().filter(task => task.group_id === id)
      const meta = getGroupMeta(db, id)
      // keys 恰有一个 id，groupRollups 对每个 key 必产出一行。
      const rollup = groupRollups({
        keys: [id],
        meta: meta === undefined ? [] : [meta],
        counts: groupStatusCounts(db),
        tasks,
        automations: listAutomations(db),
        now: at,
      })[0]!
      const artifacts: Array<{ taskId: string; taskTitle: string; path: string; label: string | null }> = []
      for (const task of tasks) {
        for (const artifact of task.artifacts) {
          if (artifacts.length >= WORKBENCH_LIMITS.groupArtifacts) break
          artifacts.push({ taskId: task.id, taskTitle: task.title, path: artifact.path, label: artifact.label ?? null })
        }
      }
      return {
        ok: true as const,
        at,
        group: rollup,
        tasks: tasks.slice(0, WORKBENCH_LIMITS.groupTasks).map(task => ({
          id: task.id,
          ref: task.ref ?? null,
          title: task.title,
          status: task.status,
          statusLabel: statusLabel(task.status),
          priority: task.priority,
          plannedAt: task.planned_at,
          deliveredAt: task.delivered_at,
          updatedAt: task.updated_at,
          artifactCount: task.artifacts.length,
          dependencies: task.depends_on.length,
          // 关系图（未发布）：只读下发依赖 id（台账 id，界面不渲染），建图用。
          dependsOn: task.depends_on.slice(0, 20),
          // G5 卡片字段：createdAt 是毫秒时间戳（「耗时」起点）；progressCount 是进度回报次数。
          createdAt: Number.isFinite(task.created_at) ? task.created_at : null,
          progressCount: Number.isFinite(task.progress_count) ? task.progress_count : 0,
          question: task.question,
          options: task.options,
          canPlan: planSetGate(task).ok,
        })),
        graph: graphOf(db, tasks),
        artifacts,
        automations: listAutomations(db)
          .filter(row => row.kind === 'group' && row.ref_id === id && row.deleted_at === null)
          .map(row => ({
            id: row.id, title: row.title, timingText: timingText(row.timing),
            active: row.active === true, scheduleId: row.schedule_id,
          })),
        planned: { next: rollup.nextPlannedAt, count: tasks.filter(task => Number.isFinite(task.planned_at)).length },
        canRename: rollup.canRename,
        canArchive: rollup.canArchive,
      }
    },
  }
}

function readProjections(ctx: WorkbenchContext) {
  const { db, now, allTasks, cachedFireAt, isAvailable, hostView, automationRow, mainIdOf, coordinatorList } = ctx
  return {
    /** 只读：排期窗口（超过 62 天自动收窄，读端点不做错误路径）。 */
    calendar({ from, to }: { from?: unknown; to?: unknown } = {}) {
      const at = now()
      let start = Number.isFinite(Number(from)) ? Number(from) : (at - 7 * DAY_MS)
      let end = Number.isFinite(Number(to)) ? Number(to) : (at + 30 * DAY_MS)
      if (Number.isFinite(Date.parse(String(from)))) start = Date.parse(String(from))
      if (Number.isFinite(Date.parse(String(to)))) end = Date.parse(String(to))
      if (!(end > start)) end = start + DAY_MS
      const span = WORKBENCH_LIMITS.calendarWindowDays * DAY_MS
      if (end - start > span) end = start + span
      const tasks = allTasks()
      const automationRows: CalendarAutomationInput[] = []
      for (const row of listAutomations(db)) {
        if (row.deleted_at !== null) continue
        automationRows.push({ ...row, nextFireAt: cachedFireAt.get(row.schedule_id) ?? null })
      }
      const window = calendarWindow({ tasks, automations: automationRows, from: start, to: end })
      const upcoming = tasks
        .filter(task => task.planned_at !== null && Number.isFinite(task.planned_at) && task.planned_at >= at)
        .sort((left, right) => Number(left.planned_at) - Number(right.planned_at))
        .slice(0, WORKBENCH_LIMITS.calendarNext)
        .map(task => ({ id: task.id, title: task.title, plannedAt: task.planned_at, groupId: task.group_id ?? null }))
      return { ok: true as const, at, from: start, to: end, days: window.days, upcoming }
    },

    /** 只读：复盘页统计（窗口内交付/确认/平均创建→交付时长/失败归因/产物类型/组排行/消息数）。 */
    stats({ days }: { days?: unknown } = {}) {
      const at = now()
      const requested = Math.trunc(Number(days))
      const windowDays = Number.isFinite(requested) && requested > 0 ? requested : 7
      return reviewStats({
        tasks: allTasks(),
        groups: listGroupMeta(db),
        messages: countMessagesBetween(db, { from: at - Math.min(windowDays, WORKBENCH_LIMITS.reviewWindowDays) * DAY_MS, to: at }),
        days: windowDays,
        now: at,
      })
    },

    /** 只读：自动化清单（宿主不可用时 available=false，整页降级为只读镜像）。 */
    async automations() {
      const available = isAvailable()
      const rows = []
      for (const row of listAutomations(db)) {
        if (row.deleted_at !== null) continue
        const host = available ? await hostView(row.schedule_id) : null
        if (host !== null && !host.missing && typeof host.scheduledAt === 'string') {
          const fireAt = parseStamp(host.scheduledAt)
          if (fireAt !== null && row.schedule_id !== null) cachedFireAt.set(row.schedule_id, fireAt)
          // 宿主侧真实状态与镜像漂移时以宿主为准同步镜像（只写 active 与 updatedAt，不改授权信息）。
          const hostActive = host.status === 'active'
          if (typeof host.status === 'string' && hostActive !== (row.active === true)) {
            updateAutomationRow(db, row.id, { active: hostActive, expectedUpdatedAt: typeof host.updatedAt === 'string' ? host.updatedAt : undefined })
          }
        }
        rows.push(automationRow(row, host))
      }
      return {
        ok: true as const,
        at: now(),
        available,
        target: mainIdOf() ?? null,
        // 0.36.0：名单与「本页默认目标」一起下发——客户端据此决定要不要把这个会话作为创建目标。
        coordinatorIds: coordinatorList(),
        rows,
        canCreate: available && (mainIdOf() ?? '') !== '',
      }
    },
  }
}

// ── 窄写口工厂 ───────────────────────────────────────────────────────────────

function groupWrites(ctx: WorkbenchContext) {
  const { db, now, log, groupExists } = ctx
  return {
    /** 写：组元数据 upsert（改名 / 目标 / 颜色）。组键不可变。 */
    async saveGroup(body: ActionBody = {}) {
      const id = text(body.id)
      if (id === '' || !groupExists(id)) return panelFailure('GROUP_NOT_FOUND', { groupId: id })
      const existing = getGroupMeta(db, id)
      const name = text(body.name)
      const gate = groupSaveGate(existing, { name, exists: true })
      if (!gate.ok) {
        if (gate.reason === 'archived') return panelFailure('GROUP_ARCHIVED', { groupId: id })
        return panelFailure('GROUP_NAME_INVALID', { reason: '需要 1–40 个字' })
      }
      const expected = Number(body.expectedUpdatedAt)
      if (existing !== undefined && Number.isFinite(expected) && expected > 0 && existing.updated_at !== expected) {
        return panelFailure('GROUP_CONFLICT')
      }
      const taken = listGroupMeta(db).find(row => row.id !== id && row.name.trim().toLowerCase() === name.toLowerCase())
      if (taken !== undefined) return panelFailure('GROUP_NAME_TAKEN', { name })
      const goal = body.goal === null || body.goal === undefined ? null : String(body.goal).trim().slice(0, 400)
      const color = body.color === null || body.color === undefined ? null : String(body.color).trim().slice(0, 20)
      const same = existing !== undefined && existing.name === name
        && (existing.goal ?? null) === goal && (existing.color ?? null) === color
      if (same) return { ok: true, already: true, group: existing }
      const saved = upsertGroupMeta(db, { id, name, goal, color, now: now() })
      log('ui.group.saved', { detail: { groupId: id, renamed: existing === undefined ? true : existing.name !== name } })
      return { ok: true, group: saved }
    },

    /** 写：归档 / 取消归档（软删；任务与产物一律不动）。 */
    async archiveGroup(body: ActionBody = {}) {
      const id = text(body.id)
      const archived = body.archived === true
      const existing = getGroupMeta(db, id)
      const group = existing ?? (groupExists(id) ? { id, name: id, archived: false } : undefined)
      const gate = groupArchiveGate(group, { confirm: archived ? body.confirm === true : true })
      if (!gate.ok) {
        if (gate.reason === 'not_found') return panelFailure('GROUP_NOT_FOUND', { groupId: id })
        return panelFailure('GROUP_NOT_CONFIRMED')
      }
      // 归档虚拟组时先补一行元数据（否则归档状态无处安放）。
      if (existing === undefined) upsertGroupMeta(db, { id, name: id, now: now() })
      const current = getGroupMeta(db, id)
      if (current !== undefined && current.archived === archived) return { ok: true, already: true, group: current }
      const saved = setGroupArchived(db, id, archived, now())
      log('ui.group.archived', { detail: { groupId: id, archived } })
      return { ok: true, group: saved }
    },
  }
}

function planWrite(ctx: WorkbenchContext) {
  const { db, now, log } = ctx
  return {
    /** 写：L1 排期日（只写 planned_at；不动状态、不入队、不创建自动化）。 */
    async setPlan(body: ActionBody = {}) {
      const taskId = text(body.taskId)
      const task = taskId === '' ? undefined : getTask(db, taskId)
      let plannedAt: number | null = null
      if (body.plannedAt !== null && body.plannedAt !== undefined) {
        const stamp = typeof body.plannedAt === 'number' ? body.plannedAt : Date.parse(String(body.plannedAt))
        if (!Number.isFinite(stamp)) return panelFailure('PLAN_TIME_INVALID', { reason: '时间无法解析' })
        plannedAt = Math.trunc(stamp)
      }
      const gate = planSetGate(task, { plannedAt })
      if (!gate.ok) {
        if (gate.reason === 'not_found') return panelFailure('PLAN_TASK_NOT_FOUND', { taskId })
        if (gate.reason === 'ended') {
          if (task === undefined) return panelFailure('PLAN_TASK_NOT_FOUND', { taskId })
          return panelFailure('PLAN_TASK_ENDED', { label: taskLabel(task), statusLabel: statusLabel(task.status) })
        }
        return panelFailure('PLAN_TIME_INVALID')
      }
      if (task === undefined) return panelFailure('PLAN_TASK_NOT_FOUND', { taskId })
      const at = now()
      if (plannedAt !== null && Math.abs(plannedAt - at) > PLAN_WINDOW_MS) {
        return panelFailure('PLAN_TIME_INVALID', { reason: '只能排在前后两年内' })
      }
      if ((task.planned_at ?? null) === plannedAt) return { ok: true, already: true, taskId: task.id, plannedAt }
      const saved = setTaskPlannedAt(db, task.id, plannedAt ?? 0, at)
      log('ui.plan.set', { detail: { taskId: task.id, plannedAt } })
      return { ok: true, taskId: task.id, plannedAt: saved?.planned_at ?? null }
    },
  }
}

function saveAutomationWrite(ctx: WorkbenchContext) {
  const { db, now, log, groupExists, scheduleService, targetIdOf, isAvailable, automationRow } = ctx
  return {
    /** 写：创建/编辑自动化（宿主 schedule + 镜像 + 授权审计）。 */
    async saveAutomation(body: ActionBody = {}) {
      const available = isAvailable()
      const confirmed = body.confirm === true
      const editing = typeof body.id === 'string' && body.id !== ''
      const existing = editing ? getAutomation(db, body.id) : undefined
      if (editing && existing === undefined) return panelFailure('AUTOMATION_NOT_FOUND', { id: body.id })
      const denied = gateFailureOf(automationGate({ available, confirmed, exists: !editing || existing !== undefined }), body.id)
      if (denied !== undefined) return denied
      const target = targetIdOf(body.sessionId)
      if (target.ok !== true) return panelFailure('AUTOMATION_TARGET_INVALID')
      const mainId = target.id
      const kind = kindOf(body.kind)
      const refId = kind === 'global' ? null : text(body.refId)
      if (kind === 'group') {
        const groupRef = refId ?? ''
        if (groupRef === '' || !groupExists(groupRef)) return panelFailure('GROUP_NOT_FOUND', { groupId: groupRef })
        const meta = getGroupMeta(db, groupRef)
        if (meta !== undefined && meta.archived === true) return panelFailure('GROUP_ARCHIVED', { groupId: groupRef })
      }
      if (kind === 'task') {
        const taskRef = refId ?? ''
        if (taskRef === '' || getTask(db, taskRef) === undefined) return panelFailure('PLAN_TASK_NOT_FOUND', { taskId: taskRef })
      }
      const normalized = normalizeTiming(body.timing ?? {}, {})
      if (!normalized.ok) return panelFailure('AUTOMATION_TIMING_INVALID', { reason: normalized.reason })
      const defaults: Record<AutoKind, string> = {
        group: refId ? `组「${refId}」自动派单` : '自动派单',
        task: refId ? `任务 ${refId} 跟进` : '跟进',
        global: '任务台自动巡检',
      }
      const title = (text(body.title) || defaults[kind]).slice(0, AUTOMATION_TITLE_MAX)
      const prompt = (text(body.prompt) || defaultPrompt({ kind, refId, what: body.what })).slice(0, AUTOMATION_PROMPT_MAX)
      const service = scheduleService()
      if (service === undefined) return panelFailure('AUTOMATION_UNAVAILABLE')
      if (editing && existing !== undefined) {
        try {
          const result = await service.edit({
            id: existing.schedule_id, action: 'update',
            patch: { title, prompt, timing: normalized.timing },
            ...expectedOf(existing),
          })
          if (resultCode(result) === 'schedule_conflict') return panelFailure('AUTOMATION_CONFLICT')
          // 宿主侧已不存在：允许用新 id 重建（不静默假装成功）。
          if (resultCode(result) === 'schedule_not_found') return panelFailure('AUTOMATION_FAILED', { reason: '宿主侧已找不到这条自动化，请删除后重建' })
          const saved = updateAutomationRow(db, existing.id, {
            title,
            prompt,
            timing: normalized.timing,
            expectedUpdatedAt: typeof result?.updatedAt === 'string' ? result.updatedAt : undefined,
          })
          if (saved === undefined) return panelFailure('AUTOMATION_NOT_FOUND', { id: existing.id })
          log('ui.automation.saved', { detail: { id: saved.id, edited: true, kind, refId } })
          return { ok: true, automation: automationRow(saved, result) }
        } catch (error) {
          return panelFailure('AUTOMATION_FAILED', { reason: errorReason(error) })
        }
      }
      try {
        const created = await service.create({
          title,
          prompt,
          timing: normalized.timing,
          // 硬约束：只投递唯一主会话（this_session 语义），不做 new / new_once。
          target: { kind: 'session', sessionId: mainId },
        })
        const row = insertAutomation(db, {
          id: `a-${Math.random().toString(36).slice(2, 10)}`,
          kind,
          refId,
          title,
          prompt,
          timing: normalized.timing,
          scheduleId: typeof created?.id === 'string' ? created.id : null,
          targetSession: mainId,
          authorizedBy: 'user',
          expectedUpdatedAt: typeof created?.updatedAt === 'string' ? created.updatedAt : null,
          now: now(),
        })
        if (row === undefined) return panelFailure('AUTOMATION_FAILED', { reason: '写入自动化镜像失败' })
        log('ui.automation.created', { detail: { id: row.id, kind, refId, scheduleId: row.schedule_id } })
        return { ok: true, automation: automationRow(row, created) }
      } catch (error) {
        return panelFailure('AUTOMATION_FAILED', { reason: errorReason(error) })
      }
    },
  }
}

function automationWrites(ctx: WorkbenchContext) {
  const { db, now, log, scheduleService, isAvailable, automationRow } = ctx

  /** toggle/delete 共用的前置：宿主可用 + 用户 confirm + 镜像行存在。 */
  const automationPre = (body: ActionBody): { denied: PanelFailure } | { row: Automation } => {
    const row = getAutomation(db, body.id)
    const denied = gateFailureOf(automationGate({ available: isAvailable(), confirmed: body.confirm === true, exists: row !== undefined }), body.id)
    if (denied !== undefined) return { denied }
    return row === undefined ? { denied: panelFailure('AUTOMATION_NOT_FOUND', { id: body.id }) } : { row }
  }

  return {
    /** 写：暂停 / 恢复（改宿主 active，再同步镜像）。 */
    async toggleAutomation(body: ActionBody = {}) {
      const pre = automationPre(body)
      if ('denied' in pre) return pre.denied
      const row = pre.row
      const active = body.active === true
      if (row.active === active) return { ok: true, already: true, id: row.id, active }
      const service = scheduleService()
      if (service === undefined) return panelFailure('AUTOMATION_UNAVAILABLE')
      try {
        const result = await service.edit({
          id: row.schedule_id, action: 'update', patch: { active }, ...expectedOf(row),
        })
        if (resultCode(result) === 'schedule_conflict') return panelFailure('AUTOMATION_CONFLICT')
        const saved = updateAutomationRow(db, row.id, {
          active,
          expectedUpdatedAt: typeof result?.updatedAt === 'string' ? result.updatedAt : undefined,
        })
        if (saved === undefined) return panelFailure('AUTOMATION_NOT_FOUND', { id: row.id })
        log('ui.automation.toggled', { detail: { id: row.id, active } })
        return { ok: true, automation: automationRow(saved, result) }
      } catch (error) {
        return panelFailure('AUTOMATION_FAILED', { reason: errorReason(error) })
      }
    },

    /** 写：删除（宿主侧删 + 镜像标记；**不撤回已排队消息**，如实写进返回）。 */
    async deleteAutomation(body: ActionBody = {}) {
      const pre = automationPre(body)
      if ('denied' in pre) return pre.denied
      const row = pre.row
      if (row.deleted_at !== null) return { ok: true, already: true, id: row.id }
      const service = scheduleService()
      if (service === undefined) return panelFailure('AUTOMATION_UNAVAILABLE')
      try {
        if (typeof row.schedule_id === 'string' && row.schedule_id !== '') {
          const result = await service.edit({ id: row.schedule_id, action: 'delete', ...expectedOf(row) })
          if (resultCode(result) === 'schedule_conflict') return panelFailure('AUTOMATION_CONFLICT')
        }
      } catch (error) {
        return panelFailure('AUTOMATION_FAILED', { reason: errorReason(error) })
      }
      updateAutomationRow(db, row.id, { deletedAt: now(), active: false })
      log('ui.automation.deleted', { detail: { id: row.id } })
      return {
        ok: true,
        id: row.id,
        deleted: true,
        note: '已在宿主侧删除；已排队的投递不会被撤回（平台不承诺 exactly-once）。',
      }
    },
  }
}

/** 工作台动作/投影工厂。 */
export function createWorkbench({
  db, schedule, mainSessionId, coordinatorIds, log = () => {}, now = Date.now,
}: WorkbenchDeps) {
  // `schedule` 的 nextFireAt 进程内缓存（`schedule_id -> ms`）：`calendar` 是同步投影，不 await 宿主；
  // 由 `automations()` 每次读宿主时刷新。
  const cachedFireAt = new Map<string | null, number>()
  // 服务既可以直接传对象，也可以传 getter（index 惰性取，等 cordis 就绪）；getter 抛错 = 没装配。
  const resolve = <T extends object>(source: T | (() => T | undefined) | undefined): T | undefined => {
    try {
      return typeof source === 'function' ? source() : source
    } catch {
      return undefined
    }
  }
  const scheduleService = (): ScheduleHost | undefined => {
    const service = resolve(schedule)
    return service !== null && typeof service === 'object' ? service : undefined
  }
  const mainIdOf = (): string | undefined => {
    let value: unknown
    try { value = typeof mainSessionId === 'function' ? mainSessionId() : mainSessionId } catch { value = undefined }
    return typeof value === 'string' && value !== '' ? value : (getMainSessionId(db) ?? undefined)
  }
  // 0.36.0：自动化绑**创建它的协调者**；名单为空时整页不可创建，名单外的 sessionId → 可读错误码，
  // 没传（旧客户端）→ 回落主协调者。
  const coordinatorList = (): string[] => {
    const value = resolve(coordinatorIds)
    if (Array.isArray(value)) return value.filter(id => typeof id === 'string' && id !== '')
    const single = mainIdOf()
    return typeof single === 'string' && single !== '' ? [single] : []
  }
  const isCoordinatorSession = (id: unknown): boolean =>
    typeof id === 'string' && id !== '' && coordinatorList().includes(id)
  const targetIdOf = (requested: unknown): AutomationTarget => {
    const wanted = typeof requested === 'string' ? requested.trim() : ''
    if (wanted !== '') return isCoordinatorSession(wanted) ? { ok: true, id: wanted } : { ok: false, code: 'AUTOMATION_TARGET_INVALID' }
    const primary = mainIdOf()
    return typeof primary === 'string' && primary !== '' ? { ok: true, id: primary } : { ok: false, code: 'AUTOMATION_TARGET_INVALID' }
  }
  const isAvailable = (): boolean => {
    const service = scheduleService()
    return service !== undefined
      && typeof service.create === 'function'
      && typeof service.view === 'function'
      && typeof service.edit === 'function'
  }

  /** 宿主侧读一条 schedule（失败/缺失都当「读不到」，不 500）。 */
  const hostView = async (id: unknown): Promise<HostScheduleView | null> => {
    if (!isAvailable() || typeof id !== 'string' || id === '') return null
    try {
      const result = await scheduleService()?.view({ id })
      if (result === null || typeof result !== 'object') return null
      const record = result as Record<string, unknown>
      if (typeof record.code === 'string') return { missing: true, code: record.code }
      return record as HostScheduleView
    } catch {
      return null
    }
  }

  const automationRow = (row: Automation, host: HostScheduleView | null | undefined): AutomationRowView => {
    const nextFireAt = host !== null && host !== undefined && !host.missing && typeof host.scheduledAt === 'string'
      ? parseStamp(host.scheduledAt)
      : null
    // R1：绑定单条任务的自动化显示**任务名 + 引用**；任务已删除时回落到它的墓碑引用。
    const boundTask = row.kind === 'task' && typeof row.ref_id === 'string' && row.ref_id !== ''
      ? getTask(db, row.ref_id)
      : undefined
    const boundRef = boundTask !== undefined
      ? (boundTask.ref ?? null)
      : (typeof row.ref_id === 'string' && row.ref_id !== '' ? taskRefTokenOfAny(db, row.ref_id) : null)
    return {
      id: row.id,
      kind: row.kind,
      refId: row.ref_id,
      refLabel: boundTask !== undefined ? taskLabelWithRef(boundTask) : (boundRef ?? row.ref_id),
      ref: boundRef,
      title: row.title,
      prompt: row.prompt,
      timing: row.timing,
      timingText: timingText(row.timing),
      active: row.active === true,
      scheduleId: row.schedule_id,
      targetSession: row.target_session,
      // 目标会话已不在协调者名单 → 到点没人能接（面板给可读提示，不自动改授权）。
      targetMissing: typeof row.target_session === 'string' && row.target_session !== '' && !isCoordinatorSession(row.target_session),
      authorizedAt: row.authorized_at,
      lastFiredAt: row.last_fired_at,
      lastResult: row.last_result,
      nextFireAt,
      hostStatus: host !== null && host !== undefined && !host.missing && typeof host.status === 'string' ? host.status : null,
      hostMissing: host !== null && host !== undefined && host.missing === true,
      lastDeliveryAt: host !== null && host !== undefined && typeof host.lastDelivery?.deliveredAt === 'string'
        ? parseStamp(host.lastDelivery.deliveredAt)
        : null,
      updatedAt: row.updated_at,
    }
  }

  const groupExists = (id: string): boolean =>
    getGroupMeta(db, id) !== undefined || listGroupKeys(db).includes(id)
  const allTasks = (): Task[] => listTasks(db, { active: false })

  const ctx: WorkbenchContext = {
    db, now, log, allTasks, groupExists, cachedFireAt, scheduleService, mainIdOf, coordinatorList,
    isCoordinatorSession, targetIdOf, isAvailable, hostView, automationRow,
  }
  return {
    ...readGroupList(ctx),
    ...readGroupDetail(ctx),
    ...readProjections(ctx),
    ...groupWrites(ctx),
    ...planWrite(ctx),
    ...saveAutomationWrite(ctx),
    ...automationWrites(ctx),
  }
}

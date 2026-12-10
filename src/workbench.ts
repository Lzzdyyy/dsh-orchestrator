// 工作台 v1（P11）的服务端实现：组一等的只读投影 + 三个窄写口 + 原生自动化的桥。
//
// 边界（设计稿 §5，实施时不得放宽）：
// - 只读投影 `groups` / `group` / `calendar` / `automations` 不写台账、不 spawn、不改任务状态；
// - 写动作只有 `group-save` / `group-archive` / `plan-set` / `automation-*`，全部 owner-only + clientRequestId
//   幂等（路由层做）+ confirm（危险动作）+ 审计日志；
// - **不提供** task-create / plan-approve / message / close-all / patch-task（设计稿 §5.3 反例清单）：
//   派发必须过协调者，计划批准与交付确认必须过既有闸门。
// - 自动化的真身是宿主 `ctx.schedule`（服务层形状：create/list/view/edit + timing kind：
//   after/at/every/daily/weekly/cron/rrule，证据见本次探针）。本模块只做镜像、授权审计与降级。
import type { DatabaseSync } from 'node:sqlite'
import type { Automation, Task } from './ledger.ts'
import { getGroupMeta, getMainSessionId, getTask, listGroupKeys, listTasks } from './ledger.ts'
import { taskLabelWithRef } from './task/label.ts'
import { taskRefTokenOfAny } from './task/ref.ts'
import { parseStamp, timingText } from './workbench/timing.ts'
import { createWorkbenchReads } from './workbench/readonly.ts'
import { createWorkbenchActions } from './workbench/actions.ts'

// 投影与时间工具按职责拆在 src/workbench/*.ts；本文件保留对外门面与动作工厂，调用方 import 路径不变。
export { AUTOMATION_PROMPT_MAX, AUTOMATION_TITLE_MAX, WORKBENCH_LIMITS } from './workbench/limits.ts'
export { dayKeyOf } from './workbench/date.ts'
export {
  defaultPrompt, localZone, normalizeTime, normalizeTiming, timingText,
} from './workbench/timing.ts'
export {
  artifactKindOf, calendarWindow, failureReasonOf, groupRollups, nextPlanned, reviewStats, UNGROUPED_KEY,
} from './workbench/projection.ts'

/** 宿主 schedule 的结果（create / edit 共用；`code` 是稳定错误码）。 */
export interface ScheduleResult {
  id?: unknown
  updatedAt?: unknown
  code?: unknown
  [key: string]: unknown
}

/** 宿主一条 schedule 的只读视图（`view` / `create` / `edit` 的返回；缺字段按「读不到」处理）。 */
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
export type AutomationTarget =
  | { ok: true; id: string }
  | { ok: false; code: 'AUTOMATION_TARGET_INVALID' }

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
export interface WorkbenchContext {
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
export type Workbench = ReturnType<typeof createWorkbenchReads> & ReturnType<typeof createWorkbenchActions>

/**
 * 工作台动作/投影工厂。
 */
export function createWorkbench({
  db,
  schedule,
  mainSessionId,
  coordinatorIds,
  log = () => {},
  now = Date.now,
}: WorkbenchDeps): Workbench {
  // 自动化下次触发时间的进程内缓存（`schedule_id -> ms`）：`calendar` 是同步投影，不 await 宿主；
  // 由 `automations()` 每次读宿主时刷新（打开自动化页或排期页时各拉一次）。
  const cachedFireAt = new Map<string | null, number>()
  const scheduleService = (): ScheduleHost | undefined => {
    try {
      const service = typeof schedule === 'function' ? schedule() : schedule
      return service !== null && typeof service === 'object' ? service as ScheduleHost : undefined
    } catch {
      return undefined
    }
  }
  const mainIdOf = (): string | undefined => {
    try {
      const value = typeof mainSessionId === 'function' ? mainSessionId() : mainSessionId
      if (typeof value === 'string' && value !== '') return value
      return getMainSessionId(db) ?? undefined
    } catch {
      return getMainSessionId(db) ?? undefined
    }
  }
  // 0.36.0（用户拍板决策 4）：自动化绑**创建它的协调者**，不再是固定主协调者。
  //   - 名单里没成员时整页不可创建（旧行为）；
  //   - `body.sessionId` 给了但已不在名单 → AUTOMATION_TARGET_INVALID（可读）；
  //   - 没给（旧客户端）→ 回落主协调者。
  const coordinatorList = (): string[] => {
    try {
      const value = typeof coordinatorIds === 'function' ? coordinatorIds() : coordinatorIds
      if (Array.isArray(value)) return value.filter(id => typeof id === 'string' && id !== '')
    } catch { /* 读不到按空名单 */ }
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
    // R1：绑定「单条任务」的自动化，绑的其实是台账编号（`ref_id`）。面板显示一律用**任务名 + 引用**
    // （`taskLabelWithRef`），不再把 `t-xxxx` 当标签贴出来；任务已删除时才回落到它的墓碑引用。
    const boundTask = row.kind === 'task' && typeof row.ref_id === 'string' && row.ref_id !== ''
      ? getTask(db, row.ref_id)
      : undefined
    const boundRef = boundTask === undefined
      ? (typeof row.ref_id === 'string' && row.ref_id !== '' ? taskRefTokenOfAny(db, row.ref_id) : null)
      : (boundTask.ref ?? null)
    return {
      id: row.id,
      kind: row.kind,
      refId: row.ref_id,
      // refLabel = 面板上那一句「任务 X（tk-xxxxxx）」；ref 单独给引用，前端做 chip 用。
      refLabel: boundTask !== undefined
        ? taskLabelWithRef(boundTask)
        : (boundRef ?? row.ref_id),
      ref: boundRef,
      title: row.title,
      prompt: row.prompt,
      timing: row.timing,
      timingText: timingText(row.timing),
      active: row.active === true,
      scheduleId: row.schedule_id,
      targetSession: row.target_session,
      // 0.36.0（多协调者）：目标会话已不在协调者名单 → 到点没人能接（面板给可读提示，不自动改授权）。
      targetMissing: typeof row.target_session === 'string' && row.target_session !== '' && !isCoordinatorSession(row.target_session),
      authorizedAt: row.authorized_at,
      lastFiredAt: row.last_fired_at,
      lastResult: row.last_result,
      nextFireAt,
      hostStatus: host !== null && host !== undefined && !host.missing && typeof host.status === 'string' ? host.status : null,
      hostMissing: host !== null && host !== undefined && host.missing === true,
      lastDeliveryAt: host !== null && host !== undefined && host.lastDelivery !== undefined && typeof host.lastDelivery?.deliveredAt === 'string'
        ? parseStamp(host.lastDelivery.deliveredAt)
        : null,
      updatedAt: row.updated_at,
    }
  }

  const groupExists = (id: string): boolean => {
    if (getGroupMeta(db, id) !== undefined) return true
    return listGroupKeys(db).includes(id)
  }

  const allTasks = (): Task[] => listTasks(db, { active: false })

  // 只读投影与写动作各自成文件（readonly.ts / actions.ts），共享同一份上下文与宿主 schedule 桥。
  const ctx: WorkbenchContext = {
    db,
    now,
    log,
    allTasks,
    groupExists,
    cachedFireAt,
    scheduleService,
    mainIdOf,
    coordinatorList,
    isCoordinatorSession,
    targetIdOf,
    isAvailable,
    hostView,
    automationRow,
  }
  return { ...createWorkbenchReads(ctx), ...createWorkbenchActions(ctx) }
}

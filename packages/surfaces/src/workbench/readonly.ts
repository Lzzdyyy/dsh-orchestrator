// 工作台只读投影（groups / group / calendar / stats / automations）：**不写台账、不 spawn、不改任务状态**。
// 唯一例外是 `automations()` 的镜像同步（只写 active / updatedAt，宿主为准），见方法内注释。
import {
  countMessagesBetween, getGroupMeta, groupStatusCounts, listAutomations, listGroupKeys, listGroupMeta,
  updateAutomationRow,
} from '../../../runtime/src/ledger.ts'
import { panelFailure } from '../../../kernel/src/action-errors.ts'
import { planSetGate } from '../panel-gates.ts'
import { statusLabel } from '../../../kernel/src/state.ts'
import { text } from '../../../kernel/src/util.ts'
import { DAY_MS, WORKBENCH_LIMITS } from './limits.ts'
import { parseStamp, timingText } from './timing.ts'
import { ACTIVE_FOR_GROUP, calendarWindow, graphOf, groupRollups, reviewStats } from './projection.ts'
import type { CalendarAutomationInput } from './projection.ts'
import type { WorkbenchContext } from '../workbench.ts'

/** 组详情里的一条产物。 */
export interface GroupArtifactRow {
  taskId: string
  taskTitle: string
  path: string
  label: string | null
}

/** 日历/排期读入口的查询参数（字段按 unknown 收窄）。 */
export interface CalendarQuery {
  from?: unknown
  to?: unknown
}

/** 复盘页入口的查询参数。 */
export interface StatsQuery {
  days?: unknown
}

/**
 * 工作台只读投影工厂。
 * @param ctx createWorkbench 装配好的共享上下文（db / now / 台账小工具 / 宿主 schedule 桥）
 */
export function createWorkbenchReads(ctx: WorkbenchContext) {
  const {
    db, now, allTasks, groupExists, cachedFireAt, isAvailable, hostView, automationRow, mainIdOf, coordinatorList,
  } = ctx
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
        ok: true,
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

    /** 只读：单组详情（任务行取精简字段，完整卡片仍以 snapshot 为准，避免两份投影漂移）。 */
    group(groupId: unknown) {
      const id = text(groupId)
      if (id === '') return panelFailure('GROUP_NOT_FOUND', { groupId })
      if (!groupExists(id)) return panelFailure('GROUP_NOT_FOUND', { groupId: id })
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
      const artifacts: GroupArtifactRow[] = []
      for (const task of tasks) {
        for (const artifact of Array.isArray(task.artifacts) ? task.artifacts : []) {
          if (artifacts.length >= WORKBENCH_LIMITS.groupArtifacts) break
          artifacts.push({
            taskId: task.id,
            taskTitle: task.title,
            path: artifact.path,
            label: artifact.label ?? null,
          })
        }
      }
      return {
        ok: true,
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
          artifactCount: Array.isArray(task.artifacts) ? task.artifacts.length : 0,
          dependencies: Array.isArray(task.depends_on) ? task.depends_on.length : 0,
          // 关系图（未发布）：只读下发依赖 id（台账 id，界面不渲染），建图用。
          dependsOn: Array.isArray(task.depends_on) ? task.depends_on.slice(0, 20) : [],
          // 关系图卡片第三层（G5）：两个只读字段，口径与其它时间戳一致。
          // - createdAt：台账 `tasks.created_at`，**毫秒**时间戳（与 updatedAt/plannedAt 同口径），「耗时」的起点；
          //   终态（done/failed/…）的终点取 updated_at，其余取当下（进行中是墙钟耗时，不是累计运行时长）。
          // - progressCount：台账 `tasks.progress_count`，**进度回报次数**（`recordProgress` 每收一条
          //   `task_report progress` 加一，见 src/ledger.ts），卡片上写「N 步」；不是消息总数、不是回合数。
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
            id: row.id,
            title: row.title,
            timingText: timingText(row.timing),
            active: row.active === true,
            scheduleId: row.schedule_id,
          })),
        planned: {
          next: rollup.nextPlannedAt,
          count: tasks.filter(task => Number.isFinite(task.planned_at)).length,
        },
        canRename: rollup.canRename,
        canArchive: rollup.canArchive,
      }
    },

    /** 只读：排期窗口（超过 62 天自动收窄，读端点不做错误路径）。 */
    calendar({ from, to }: CalendarQuery = {}) {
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
        .filter(task => typeof task.planned_at === 'number' && Number.isFinite(task.planned_at) && task.planned_at >= at)
        .sort((left, right) => Number(left.planned_at) - Number(right.planned_at))
        .slice(0, WORKBENCH_LIMITS.calendarNext)
        .map(task => ({ id: task.id, title: task.title, plannedAt: task.planned_at, groupId: task.group_id ?? null }))
      return { ok: true, at, from: start, to: end, days: window.days, upcoming }
    },

    /** 只读：复盘页统计（窗口内交付/确认/平均创建→交付时长/失败归因/产物类型/组排行/消息数）。 */
    stats({ days }: StatsQuery = {}) {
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
        ok: true,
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

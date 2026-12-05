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
import {
  getTask, listTasks, listAutomations, getAutomation, insertAutomation, updateAutomationRow,
  listGroupMeta, getGroupMeta, listGroupKeys, groupStatusCounts, upsertGroupMeta, setGroupArchived,
  setTaskPlannedAt, getMainSessionId, countMessagesBetween,
} from './ledger.js'
import { panelFailure } from './action-errors.js'
import {
  planSetGate, groupSaveGate, groupArchiveGate, automationGate,
} from './panel-gates.js'
import { statusLabel } from './state.js'
import { taskLabel, taskLabelWithRef } from './task/label.js'
import { text } from './util.js'
import { taskRefTokenOfAny } from './task/ref.js'
import {
  AUTOMATION_PROMPT_MAX, AUTOMATION_TITLE_MAX, DAY_MS, PLAN_WINDOW_MS, WORKBENCH_LIMITS,
} from './workbench/limits.js'
import { defaultPrompt, normalizeTiming, parseStamp, timingText } from './workbench/timing.js'
import {
  ACTIVE_FOR_GROUP, calendarWindow, graphOf, groupRollups, reviewStats,
} from './workbench/projection.js'

// 投影与时间工具按职责拆在 src/workbench/*.js；本文件保留对外门面与动作工厂，调用方 import 路径不变。
export { AUTOMATION_PROMPT_MAX, AUTOMATION_TITLE_MAX, WORKBENCH_LIMITS } from './workbench/limits.js'
export { dayKeyOf } from './workbench/date.js'
export {
  defaultPrompt, localZone, normalizeTime, normalizeTiming, timingText,
} from './workbench/timing.js'
export {
  artifactKindOf, calendarWindow, failureReasonOf, groupRollups, nextPlanned, reviewStats, UNGROUPED_KEY,
} from './workbench/projection.js'


/**
 * 工作台动作/投影工厂。
 * @param {object} deps
 * @param {object} deps.db 台账
 * @param {() => object|undefined} [deps.schedule] 宿主 ctx.schedule 服务（没有时自动化整页降级）
 * @param {() => string|undefined} [deps.mainSessionId] 唯一主会话 id（自动化强制投递目标）
 * @param {(event: string, fields?: object) => void} [deps.log] 审计日志（只记 id 与结果，不记话术全文）
 * @param {() => number} [deps.now]
 */
export function createWorkbench({ db, schedule, mainSessionId, coordinatorIds, log = () => {}, now = Date.now } = {}) {
  // 自动化下次触发时间的进程内缓存（`schedule_id -> ms`）：`calendar` 是同步投影，不 await 宿主；
  // 由 `automations()` 每次读宿主时刷新（打开自动化页或排期页时各拉一次）。
  const cachedFireAt = new Map()
  const scheduleService = () => {
    try {
      const service = typeof schedule === 'function' ? schedule() : schedule
      return service !== null && typeof service === 'object' ? service : undefined
    } catch {
      return undefined
    }
  }
  const mainIdOf = () => {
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
  const coordinatorList = () => {
    try {
      const value = typeof coordinatorIds === 'function' ? coordinatorIds() : coordinatorIds
      if (Array.isArray(value)) return value.filter(id => typeof id === 'string' && id !== '')
    } catch { /* 读不到按空名单 */ }
    const single = mainIdOf()
    return typeof single === 'string' && single !== '' ? [single] : []
  }
  const isCoordinatorSession = id => typeof id === 'string' && id !== '' && coordinatorList().includes(id)
  const targetIdOf = requested => {
    const wanted = typeof requested === 'string' ? requested.trim() : ''
    if (wanted !== '') return isCoordinatorSession(wanted) ? { ok: true, id: wanted } : { ok: false, code: 'AUTOMATION_TARGET_INVALID' }
    const primary = mainIdOf()
    return typeof primary === 'string' && primary !== '' ? { ok: true, id: primary } : { ok: false, code: 'AUTOMATION_TARGET_INVALID' }
  }
  const isAvailable = () => {
    const service = scheduleService()
    return service !== undefined
      && typeof service.create === 'function'
      && typeof service.view === 'function'
      && typeof service.edit === 'function'
  }

  /** 宿主侧读一条 schedule（失败/缺失都当「读不到」，不 500）。 */
  const hostView = async id => {
    if (!isAvailable() || typeof id !== 'string' || id === '') return null
    try {
      const result = await scheduleService().view({ id })
      if (result === null || typeof result !== 'object') return null
      if (typeof result.code === 'string') return { missing: true, code: result.code }
      return result
    } catch {
      return null
    }
  }

  const automationRow = (row, host) => {
    const nextFireAt = host !== null && !host.missing && typeof host.scheduledAt === 'string'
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
      hostStatus: host !== null && !host.missing && typeof host.status === 'string' ? host.status : null,
      hostMissing: host !== null && host.missing === true,
      lastDeliveryAt: host !== null && host.lastDelivery !== undefined && typeof host.lastDelivery?.deliveredAt === 'string'
        ? parseStamp(host.lastDelivery.deliveredAt)
        : null,
      updatedAt: row.updated_at,
    }
  }

  const groupExists = id => {
    if (getGroupMeta(db, id) !== undefined) return true
    return listGroupKeys(db).includes(id)
  }

  const allTasks = () => listTasks(db, { active: false })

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
    group(groupId) {
      const id = text(groupId)
      if (id === '') return panelFailure('GROUP_NOT_FOUND', { groupId })
      if (!groupExists(id)) return panelFailure('GROUP_NOT_FOUND', { groupId: id })
      const at = now()
      const tasks = allTasks().filter(task => task.group_id === id)
      const meta = getGroupMeta(db, id)
      const rollup = groupRollups({
        keys: [id],
        meta: meta === undefined ? [] : [meta],
        counts: groupStatusCounts(db),
        tasks,
        automations: listAutomations(db),
        now: at,
      })[0]
      const artifacts = []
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
          //   终态（done/failed/…) 的终点取 updated_at，其余取当下（进行中是墙钟耗时，不是累计运行时长）。
          // - progressCount：台账 `tasks.progress_count`，**进度回报次数**（`recordProgress` 每收一条
          //   `task_report progress` 加一，见 src/ledger.js），卡片上写「N 步」；不是消息总数、不是回合数。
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
    calendar({ from, to } = {}) {
      const at = now()
      let start = Number.isFinite(Number(from)) ? Number(from) : (at - 7 * DAY_MS)
      let end = Number.isFinite(Number(to)) ? Number(to) : (at + 30 * DAY_MS)
      if (Number.isFinite(Date.parse(String(from)))) start = Date.parse(String(from))
      if (Number.isFinite(Date.parse(String(to)))) end = Date.parse(String(to))
      if (!(end > start)) end = start + DAY_MS
      const span = WORKBENCH_LIMITS.calendarWindowDays * DAY_MS
      if (end - start > span) end = start + span
      const tasks = allTasks()
      const automationRows = []
      for (const row of listAutomations(db)) {
        if (row.deleted_at !== null) continue
        automationRows.push({ ...row, nextFireAt: cachedFireAt.get(row.schedule_id) ?? null })
      }
      const window = calendarWindow({ tasks, automations: automationRows, from: start, to: end })
      const upcoming = tasks
        .filter(task => Number.isFinite(task.planned_at) && task.planned_at >= at)
        .sort((left, right) => left.planned_at - right.planned_at)
        .slice(0, WORKBENCH_LIMITS.calendarNext)
        .map(task => ({ id: task.id, title: task.title, plannedAt: task.planned_at, groupId: task.group_id ?? null }))
      return { ok: true, at, from: start, to: end, days: window.days, upcoming }
    },

    /** 只读：复盘页统计（窗口内交付/确认/平均创建→交付时长/失败归因/产物类型/组排行/消息数）。 */
    stats({ days } = {}) {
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
          if (fireAt !== null) cachedFireAt.set(row.schedule_id, fireAt)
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

    /** 写：组元数据 upsert（改名 / 目标 / 颜色）。组键不可变。 */
    async saveGroup(body = {}) {
      const id = text(body.id) ?? ''
      if (id === '') return panelFailure('GROUP_NOT_FOUND', { groupId: id })
      if (!groupExists(id)) return panelFailure('GROUP_NOT_FOUND', { groupId: id })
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
    async archiveGroup(body = {}) {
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
      if (current !== undefined && current.archived === archived) {
        return { ok: true, already: true, group: current }
      }
      const saved = setGroupArchived(db, id, archived, now())
      log('ui.group.archived', { detail: { groupId: id, archived } })
      return { ok: true, group: saved }
    },

    /** 写：L1 排期日（只写 planned_at；不动状态、不入队、不创建自动化）。 */
    async setPlan(body = {}) {
      const taskId = text(body.taskId)
      const task = taskId === '' ? undefined : getTask(db, taskId)
      let plannedAt = null
      if (body.plannedAt !== null && body.plannedAt !== undefined) {
        const stamp = typeof body.plannedAt === 'number' ? body.plannedAt : Date.parse(String(body.plannedAt))
        if (!Number.isFinite(stamp)) return panelFailure('PLAN_TIME_INVALID', { reason: '时间无法解析' })
        plannedAt = Math.trunc(stamp)
      }
      const gate = planSetGate(task, { plannedAt })
      if (!gate.ok) {
        if (gate.reason === 'not_found') return panelFailure('PLAN_TASK_NOT_FOUND', { taskId })
        if (gate.reason === 'ended') {
          return panelFailure('PLAN_TASK_ENDED', { label: taskLabel(task), statusLabel: statusLabel(task.status) })
        }
        return panelFailure('PLAN_TIME_INVALID')
      }
      const at = now()
      if (plannedAt !== null && Math.abs(plannedAt - at) > PLAN_WINDOW_MS) {
        return panelFailure('PLAN_TIME_INVALID', { reason: '只能排在前后两年内' })
      }
      if ((task.planned_at ?? null) === plannedAt) {
        return { ok: true, already: true, taskId: task.id, plannedAt }
      }
      const saved = setTaskPlannedAt(db, task.id, plannedAt, at)
      log('ui.plan.set', { detail: { taskId: task.id, plannedAt } })
      return { ok: true, taskId: task.id, plannedAt: saved.planned_at }
    },

    /** 写：创建/编辑自动化（宿主 schedule + 镜像 + 授权审计）。 */
    async saveAutomation(body = {}) {
      const available = isAvailable()
      const confirmed = body.confirm === true
      const editing = typeof body.id === 'string' && body.id !== ''
      const existing = editing ? getAutomation(db, body.id) : undefined
      if (editing && existing === undefined) return panelFailure('AUTOMATION_NOT_FOUND', { id: body.id })
      const gate = automationGate({ available, confirmed, exists: !editing || existing !== undefined })
      if (!gate.ok) {
        if (gate.reason === 'unavailable') return panelFailure('AUTOMATION_UNAVAILABLE')
        if (gate.reason === 'not_found') return panelFailure('AUTOMATION_NOT_FOUND', { id: body.id })
        return panelFailure('AUTOMATION_NOT_CONFIRMED')
      }
      const target = targetIdOf(body.sessionId)
      if (target.ok !== true) return panelFailure('AUTOMATION_TARGET_INVALID')
      const mainId = target.id
      const kind = ['group', 'task', 'global'].includes(body.kind) ? body.kind : 'global'
      const refId = kind === 'global' ? null : text(body.refId)
      if (kind === 'group') {
        if (refId === '' || !groupExists(refId)) return panelFailure('GROUP_NOT_FOUND', { groupId: refId ?? '' })
        const meta = getGroupMeta(db, refId)
        if (meta !== undefined && meta.archived === true) return panelFailure('GROUP_ARCHIVED', { groupId: refId })
      }
      if (kind === 'task') {
        const task = refId === '' ? undefined : getTask(db, refId)
        if (task === undefined) return panelFailure('PLAN_TASK_NOT_FOUND', { taskId: refId ?? '' })
      }
      const normalized = normalizeTiming(body.timing ?? {}, {})
      if (!normalized.ok) return panelFailure('AUTOMATION_TIMING_INVALID', { reason: normalized.reason })
      const defaults = {
        group: refId ? `组「${refId}」自动派单` : '自动派单',
        task: refId ? `任务 ${refId} 跟进` : '跟进',
        global: '任务台自动巡检',
      }
      const title = (text(body.title) || defaults[kind]).slice(0, AUTOMATION_TITLE_MAX)
      const prompt = (text(body.prompt) || defaultPrompt({ kind, refId, what: body.what })).slice(0, AUTOMATION_PROMPT_MAX)
      const service = scheduleService()
      if (editing && existing !== undefined) {
        const patch = { title, prompt, timing: normalized.timing }
        try {
          const result = await service.edit({
            id: existing.schedule_id,
            action: 'update',
            patch,
            ...(typeof existing.expected_updated_at === 'string' && existing.expected_updated_at !== ''
              ? { expectedUpdatedAt: existing.expected_updated_at }
              : {}),
          })
          if (result !== null && typeof result === 'object' && result.code === 'schedule_conflict') {
            return panelFailure('AUTOMATION_CONFLICT')
          }
          if (result !== null && typeof result === 'object' && result.code === 'schedule_not_found') {
            // 宿主侧已不存在：允许用新 id 重建（不静默假装成功）。
            return panelFailure('AUTOMATION_FAILED', { reason: '宿主侧已找不到这条自动化，请删除后重建' })
          }
          const saved = updateAutomationRow(db, existing.id, {
            title,
            prompt,
            timing: normalized.timing,
            expectedUpdatedAt: typeof result?.updatedAt === 'string' ? result.updatedAt : undefined,
            now: now(),
          })
          log('ui.automation.saved', { detail: { id: saved.id, edited: true, kind, refId } })
          return { ok: true, automation: automationRow(saved, result) }
        } catch (error) {
          return panelFailure('AUTOMATION_FAILED', { reason: error?.message ?? String(error) })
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
        const id = `a-${Math.random().toString(36).slice(2, 10)}`
        const row = insertAutomation(db, {
          id,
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
        log('ui.automation.created', { detail: { id: row.id, kind, refId, scheduleId: row.schedule_id } })
        return { ok: true, automation: automationRow(row, created) }
      } catch (error) {
        return panelFailure('AUTOMATION_FAILED', { reason: error?.message ?? String(error) })
      }
    },

    /** 写：暂停 / 恢复（改宿主 active，再同步镜像）。 */
    async toggleAutomation(body = {}) {
      const available = isAvailable()
      const row = getAutomation(db, body.id)
      const gate = automationGate({ available, confirmed: body.confirm === true, exists: row !== undefined })
      if (!gate.ok) {
        if (gate.reason === 'unavailable') return panelFailure('AUTOMATION_UNAVAILABLE')
        if (gate.reason === 'not_found') return panelFailure('AUTOMATION_NOT_FOUND', { id: body.id })
        return panelFailure('AUTOMATION_NOT_CONFIRMED')
      }
      const active = body.active === true
      if (row.active === active) return { ok: true, already: true, id: row.id, active }
      try {
        const result = await scheduleService().edit({
          id: row.schedule_id,
          action: 'update',
          patch: { active },
          ...(typeof row.expected_updated_at === 'string' && row.expected_updated_at !== ''
            ? { expectedUpdatedAt: row.expected_updated_at }
            : {}),
        })
        if (result !== null && typeof result === 'object' && result.code === 'schedule_conflict') {
          return panelFailure('AUTOMATION_CONFLICT')
        }
        const saved = updateAutomationRow(db, row.id, {
          active,
          expectedUpdatedAt: typeof result?.updatedAt === 'string' ? result.updatedAt : undefined,
          now: now(),
        })
        log('ui.automation.toggled', { detail: { id: row.id, active } })
        return { ok: true, automation: automationRow(saved, result) }
      } catch (error) {
        return panelFailure('AUTOMATION_FAILED', { reason: error?.message ?? String(error) })
      }
    },

    /** 写：删除（宿主侧删 + 镜像标记；**不撤回已排队消息**，如实写进返回）。 */
    async deleteAutomation(body = {}) {
      const available = isAvailable()
      const row = getAutomation(db, body.id)
      const gate = automationGate({ available, confirmed: body.confirm === true, exists: row !== undefined })
      if (!gate.ok) {
        if (gate.reason === 'unavailable') return panelFailure('AUTOMATION_UNAVAILABLE')
        if (gate.reason === 'not_found') return panelFailure('AUTOMATION_NOT_FOUND', { id: body.id })
        return panelFailure('AUTOMATION_NOT_CONFIRMED')
      }
      if (row.deleted_at !== null) return { ok: true, already: true, id: row.id }
      try {
        if (typeof row.schedule_id === 'string' && row.schedule_id !== '') {
          const result = await scheduleService().edit({
            id: row.schedule_id,
            action: 'delete',
            ...(typeof row.expected_updated_at === 'string' && row.expected_updated_at !== ''
              ? { expectedUpdatedAt: row.expected_updated_at }
              : {}),
          })
          if (result !== null && typeof result === 'object' && result.code === 'schedule_conflict') {
            return panelFailure('AUTOMATION_CONFLICT')
          }
        }
      } catch (error) {
        return panelFailure('AUTOMATION_FAILED', { reason: error?.message ?? String(error) })
      }
      updateAutomationRow(db, row.id, { deletedAt: now(), active: false, now: now() })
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

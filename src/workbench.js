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
import { getGroupMeta, getMainSessionId, getTask, listGroupKeys, listTasks } from './ledger.js'
import { taskLabelWithRef } from './task/label.js'
import { taskRefTokenOfAny } from './task/ref.js'
import { parseStamp, timingText } from './workbench/timing.js'
import { createWorkbenchReads } from './workbench/readonly.js'
import { createWorkbenchActions } from './workbench/actions.js'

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

  // 只读投影与写动作各自成文件（readonly.js / actions.js），共享同一份上下文与宿主 schedule 桥。
  const ctx = {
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

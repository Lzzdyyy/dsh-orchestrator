// 工作台窄写口（group-save / group-archive / plan-set / automation-*）：全部 owner-only + 审计日志。
// 危险动作的 confirm 与 clientRequestId 幂等在路由层做（见 src/host-route.js）；这里只做门控与落库。
import {
  getAutomation, getGroupMeta, getTask, insertAutomation, listGroupMeta, setGroupArchived, setTaskPlannedAt,
  updateAutomationRow, upsertGroupMeta,
} from '../ledger.js'
import { panelFailure } from '../action-errors.js'
import { automationGate, groupArchiveGate, groupSaveGate, planSetGate } from '../panel-gates.js'
import { statusLabel } from '../state.js'
import { taskLabel } from '../task/label.js'
import { text } from '../util.js'
import { AUTOMATION_PROMPT_MAX, AUTOMATION_TITLE_MAX, PLAN_WINDOW_MS } from './limits.js'
import { defaultPrompt, normalizeTiming } from './timing.js'

/**
 * @param {object} ctx createWorkbench 装配好的共享上下文（db / now / log / 台账小工具 / 宿主 schedule 桥）
 */
export function createWorkbenchActions(ctx) {
  const {
    db, now, log, groupExists, scheduleService, targetIdOf, isAvailable, automationRow,
  } = ctx
  return {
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

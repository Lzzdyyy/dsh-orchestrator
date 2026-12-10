// 每日日报：配置 digestAt（HH:MM）后，在协调者主会话上挂一个 schedule，
// 到点由平台投递一条用户消息，提示协调者用 task_list({ view: 'inbox' }) / task_list 汇总。
// 没有 schedule 服务或没配置时间时完全静默，不影响插件加载。
import type { DatabaseSync } from 'node:sqlite'
import { getSetting, setSetting } from './ledger.ts'

export const DIGEST_SCHEDULE_KEY = 'digest_schedule_id'
export const DIGEST_SPEC_KEY = 'digest_schedule_spec'

const DIGEST_PROMPT = '请调用 task_list({ view: \'inbox\' }) 和 task_list({ active: false })，汇总当前任务：今日完成、待确认、在跑、待你决定、失败与产物，用简洁中文发给我。'

/** 日报配置里用到的两列（外部配置对象按 unknown 收宽）。 */
export interface DigestConfig {
  digestAt?: unknown
  digestTimeZone?: unknown
}

/** 平台 schedule 服务的最小形状：方法缺失按「没有该能力」处理（调用点仍有 try/catch）。 */
export interface DigestSchedule {
  create?: (input: Record<string, unknown>, sessionId?: string) => Promise<unknown> | unknown
  view?: (input: { id: string }) => Promise<unknown> | unknown
  edit?: (input: { id: string; action: string }) => Promise<unknown> | unknown
}

/** 一次确保日报的结果。 */
export type DigestResult =
  | { ok: true, id: string, created: boolean }
  | { ok: false, reason: string }

/** 日志回调（事件名 + 结构化明细）。 */
export type DigestLog = (event: string, fields?: Record<string, unknown>) => void

const errorMessage = (error: unknown): string => {
  if (error !== null && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error)
}

const specOf = (mainSessionId: string, config: DigestConfig): string => {
  const zone = config.digestTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  return `${mainSessionId}|${config.digestAt}|${zone}`
}

async function removeExisting(schedule: DigestSchedule, db: DatabaseSync, id: unknown): Promise<void> {
  if (typeof id !== 'string' || id === '') return
  const edit = schedule.edit
  if (typeof edit === 'function') {
    try { await edit({ id, action: 'delete' }) } catch { /* 已不存在也继续 */ }
  }
  try {
    setSetting(db, DIGEST_SCHEDULE_KEY, '')
    setSetting(db, DIGEST_SPEC_KEY, '')
  } catch { /* 清理失败不回滚 */ }
}

/**
 * 确保主会话上只有一条当前配置对应的日报 schedule。
 * @returns {{ok: true, id: string, created: boolean} | {ok: false, reason: string}}
 */
export async function ensureDigest({ schedule, db, mainSessionId, config, log = () => {} }: {
  schedule?: DigestSchedule | null
  db: DatabaseSync
  mainSessionId?: unknown
  config?: DigestConfig
  log?: DigestLog
}): Promise<DigestResult> {
  if (typeof mainSessionId !== 'string' || mainSessionId === '') {
    return { ok: false, reason: 'no-main-session' }
  }
  if (schedule === undefined || schedule === null || typeof schedule.create !== 'function') {
    return { ok: false, reason: 'no-schedule-service' }
  }
  const existingId = getSetting(db, DIGEST_SCHEDULE_KEY)
  const at = config?.digestAt
  if (typeof at !== 'string' || at === '') {
    await removeExisting(schedule, db, existingId)
    return { ok: false, reason: 'disabled' }
  }

  const spec = specOf(mainSessionId, config ?? {})
  if (existingId !== undefined && existingId !== '' && getSetting(db, DIGEST_SPEC_KEY) === spec) {
    const view = schedule.view
    if (typeof view === 'function') {
      try {
        const current = await view({ id: existingId }) as { status?: unknown, target?: { sessionId?: unknown } } | null | undefined
        if (current?.status === 'active' && current?.target?.sessionId === mainSessionId) {
          return { ok: true, id: existingId, created: false }
        }
      } catch { /* 查不到就重建 */ }
    }
  }

  await removeExisting(schedule, db, existingId)
  const timeZone = config?.digestTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  try {
    const created = await schedule.create({
      title: '任务日报',
      prompt: DIGEST_PROMPT,
      timing: { kind: 'daily', daily: { time: at, time_zone: timeZone } },
      target: { kind: 'session', sessionId: mainSessionId },
    }, mainSessionId)
    const id = (created as { id?: unknown } | null | undefined)?.id
    if (typeof id !== 'string' || id === '') return { ok: false, reason: 'no-schedule-id' }
    setSetting(db, DIGEST_SCHEDULE_KEY, id)
    setSetting(db, DIGEST_SPEC_KEY, spec)
    log('digest.created', { detail: { scheduleId: id, at, timeZone } })
    return { ok: true, id, created: true }
  } catch (error) {
    log('digest.create-failed', { detail: { error: errorMessage(error), at, timeZone } })
    return { ok: false, reason: errorMessage(error) }
  }
}

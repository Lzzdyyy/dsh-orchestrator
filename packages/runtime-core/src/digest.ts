// 每日日报：配置 digestAt（HH:MM）后，在协调者主会话上挂一个 schedule，
// 到点由平台投递一条用户消息，提示协调者用 task_query({ view: 'inbox' }) / task_query({ view: 'list' }) 汇总。
// 没有 schedule 服务或没配置时间时完全静默，不影响插件加载。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { getSetting, setSetting } from './ledger.ts'
import { errorMessage } from '../../kernel/src/util.ts'

export const DIGEST_SCHEDULE_KEY = 'digest_schedule_id'
export const DIGEST_SPEC_KEY = 'digest_schedule_spec'

const DIGEST_PROMPT = '请调用 task_query({ view: \'inbox\' }) 和 task_query({ view: \'list\', active: false })，汇总当前任务：今日完成、待确认、在跑、待你决定、失败与产物，用简洁中文发给我。'

/** 日报配置里用到的两列（外部配置对象在边界按 schema 收窄）。 */
const digestConfigSchema = z.object({ digestAt: z.string().min(1).optional().catch(undefined), digestTimeZone: z.string().min(1).optional().catch(undefined) })
export type DigestConfig = z.input<typeof digestConfigSchema>

/** 平台 schedule 服务的最小形状：方法缺失按「没有该能力」处理（调用点仍有 try/catch）。 */
const digestScheduleSchema = z.object({
  create: z.custom<(input: Record<string, unknown>, sessionId?: string) => Promise<unknown> | unknown>().optional(),
  view: z.custom<(input: { id: string }) => Promise<unknown> | unknown>().optional(),
  edit: z.custom<(input: { id: string; action: string }) => Promise<unknown> | unknown>().optional(),
})
export type DigestSchedule = z.infer<typeof digestScheduleSchema>

/** 一次确保日报的结果。 */
export type DigestResult =
  | { ok: true, id: string, created: boolean }
  | { ok: false, reason: string }

/** 日志回调（事件名 + 结构化明细）。 */
export type DigestLog = (event: string, fields?: Record<string, unknown>) => void

/** `ensureDigest` 的入参（可选参数缺省由 schema 给）。 */
const ensureDigestSchema = z.object({
  schedule: digestScheduleSchema.nullish(), db: z.custom<DatabaseSync>(), mainSessionId: z.unknown().optional(),
  config: z.unknown().optional(), log: z.custom<DigestLog>().default(() => () => {}),
})

/** 日报 schedule 的判据串：主会话 + 时间 + 时区（三者任一变化都要重建）。 */
const specOf = (mainSessionId: string, at: string, zone: string): string => `${mainSessionId}|${at}|${zone}`

/** schedule 视图（`view` 返回）：状态与目标会话。 */
const viewStateSchema = z.looseObject({
  status: z.unknown().optional(),
  target: z.looseObject({ sessionId: z.unknown().optional() }).optional(),
}).nullish()

/** 新建 schedule 的返回值：只认 `id`。 */
const createdSchema = z.looseObject({ id: z.unknown().optional() }).nullish()

async function removeExisting(schedule: DigestSchedule, db: DatabaseSync, id: unknown): Promise<void> {
  if (typeof id !== 'string' || id === '') return
  try { await schedule.edit?.({ id, action: 'delete' }) } catch { /* 已不存在也继续 */ }
  try {
    setSetting(db, DIGEST_SCHEDULE_KEY, '')
    setSetting(db, DIGEST_SPEC_KEY, '')
  } catch { /* 清理失败不回滚 */ }
}

/**
 * 确保主会话上只有一条当前配置对应的日报 schedule。
 * @returns {{ok: true, id: string, created: boolean} | {ok: false, reason: string}}
 */
export async function ensureDigest(options: z.input<typeof ensureDigestSchema>): Promise<DigestResult> {
  const { schedule, db, mainSessionId, config: rawConfig, log } = ensureDigestSchema.parse(options)
  if (typeof mainSessionId !== 'string' || mainSessionId === '') return { ok: false, reason: 'no-main-session' }
  if (typeof schedule?.create !== 'function') return { ok: false, reason: 'no-schedule-service' }
  const existingId = getSetting(db, DIGEST_SCHEDULE_KEY)
  const config = digestConfigSchema.catch({}).parse(rawConfig)
  const at = config.digestAt
  if (at === undefined) {
    await removeExisting(schedule, db, existingId)
    return { ok: false, reason: 'disabled' }
  }
  const timeZone = config.digestTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC'
  const spec = specOf(mainSessionId, at, timeZone)
  if (existingId !== undefined && existingId !== '' && getSetting(db, DIGEST_SPEC_KEY) === spec && typeof schedule.view === 'function') {
    try {
      const current = viewStateSchema.parse(await schedule.view({ id: existingId }))
      if (current?.status === 'active' && current.target?.sessionId === mainSessionId) return { ok: true, id: existingId, created: false }
    } catch { /* 查不到就重建 */ }
  }
  await removeExisting(schedule, db, existingId)
  try {
    const created = createdSchema.parse(await schedule.create({
      title: '任务日报',
      prompt: DIGEST_PROMPT,
      timing: { kind: 'daily', daily: { time: at, time_zone: timeZone } },
      target: { kind: 'session', sessionId: mainSessionId },
    }, mainSessionId))
    const id = created?.id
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

// 工作台 v1（P11）的自动化镜像表（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
//
// 真身是宿主 `ctx.schedule`；本表只存镜像 + 授权审计，读不到宿主时如实降级。
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { column, flag, insertRow, nullableNumber, nullableText, optionStamp, patchColumns, text, updateRow } from './sql.ts'
import { parseJsonObjectColumn } from './messages.ts'
import { nonEmptyString } from '../../../kernel/src/util.ts'

/** 自动化镜像行（真身在宿主 schedule；这里只有镜像 + 授权审计）。 */
const automationRowShape = z.object({
  id: text, kind: text, ref_id: nullableText, title: text, prompt: text, timing_json: nullableText,
  schedule_id: nullableText, target_session: nullableText, active: flag,
  authorized_by: column(value => nonEmptyString(value) ?? 'user'),
  authorized_at: nullableNumber, expected_updated_at: nullableText, last_fired_at: nullableNumber,
  last_result: nullableText, deleted_at: nullableNumber,
  created_at: column(value => typeof value === 'number' ? value : 0),
  updated_at: column(value => typeof value === 'number' ? value : 0),
}).transform(({ timing_json: timingJson, ...row }) => ({ ...row, timing: parseJsonObjectColumn(timingJson) }))
export type Automation = z.infer<typeof automationRowShape>

/** 镜像更新只允许这些白名单字段。 */
const automationPatchShape = z.object({
  title: z.string().optional(), prompt: z.string().optional(), timing: z.unknown().optional(),
  scheduleId: z.string().nullable().optional(), targetSession: z.string().nullable().optional(),
  active: z.boolean().optional(), expectedUpdatedAt: z.string().nullable().optional(),
  lastFiredAt: z.number().nullable().optional(), lastResult: z.string().nullable().optional(),
  deletedAt: z.number().nullable().optional(),
})
export type AutomationPatch = z.infer<typeof automationPatchShape>

/** `insertAutomation` 的入参：id/kind/title/prompt 按 String 归一，其余有缺省。 */
const insertAutomationShape = z.object({
  id: z.unknown().transform(value => String(value)), kind: z.unknown().transform(value => String(value)),
  refId: z.string().nullable().default(null), title: z.unknown().transform(value => String(value)),
  prompt: z.unknown().transform(value => String(value)), timing: z.unknown(),
  scheduleId: z.string().nullable().default(null), targetSession: z.string().nullable().default(null),
  authorizedBy: z.string().default('user'), expectedUpdatedAt: z.string().nullable().default(null), now: optionStamp(),
})
export type InsertAutomationOptions = z.input<typeof insertAutomationShape>

const automationOf = (row: Record<string, SQLOutputValue> | undefined): Automation | undefined =>
  row === undefined ? undefined : automationRowShape.parse(row)

export function listAutomations(db: DatabaseSync, options: { includeDeleted?: boolean } = {}): Automation[] {
  const { includeDeleted } = z.object({ includeDeleted: z.boolean().default(false) }).parse(options)
  const sql = includeDeleted
    ? 'SELECT * FROM automations ORDER BY created_at DESC, id DESC'
    : 'SELECT * FROM automations WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC'
  return db.prepare(sql).all().map(row => automationRowShape.parse(row))
}

export function getAutomation(db: DatabaseSync, id: unknown): Automation | undefined {
  return automationOf(db.prepare('SELECT * FROM automations WHERE id = ?').get(String(id)))
}

export function insertAutomation(db: DatabaseSync, options: InsertAutomationOptions): Automation | undefined {
  const { id, kind, refId, title, prompt, timing, scheduleId, targetSession, authorizedBy, expectedUpdatedAt, now } = insertAutomationShape.parse(options)
  insertRow(db, 'automations', {
    id, kind, ref_id: refId, title, prompt, timing_json: JSON.stringify(timing ?? null), schedule_id: scheduleId,
    target_session: targetSession, active: 1, authorized_by: authorizedBy, authorized_at: now,
    expected_updated_at: expectedUpdatedAt, created_at: now, updated_at: now,
  })
  return getAutomation(db, id)
}

// 镜像列 → 入参字段名（只允许这几个键，避免调用方拼错列名）。
const AUTOMATION_FIELDS = {
  title: 'title', prompt: 'prompt', timing: 'timing_json', scheduleId: 'schedule_id', targetSession: 'target_session',
  active: 'active', expectedUpdatedAt: 'expected_updated_at', lastFiredAt: 'last_fired_at', lastResult: 'last_result', deletedAt: 'deleted_at',
} as const

/** 镜像更新：只允许白名单字段（真身的暂停/删除由宿主 schedule 负责）。 */
export function updateAutomationRow(db: DatabaseSync, id: unknown, patch: AutomationPatch = {}, now = Date.now()): Automation | undefined {
  // 显式 undefined 视为「不动这一列」（与旧的 `!== undefined` 口径一致），其余键 null 即清空。
  const given = automationPatchShape.parse(patch)
  const columns = patchColumns(given, AUTOMATION_FIELDS)
  // 两列需要写入编码（与读侧解码同源）：timing 落 JSON 文本，active 落 0/1。
  if (given.timing !== undefined) columns.timing_json = JSON.stringify(given.timing)
  if (given.active !== undefined) columns.active = given.active === true ? 1 : 0
  if (Object.keys(columns).length === 0) return getAutomation(db, id)
  columns.updated_at = now
  updateRow(db, 'automations', String(id), columns)
  return getAutomation(db, id)
}

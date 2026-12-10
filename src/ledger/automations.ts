// 工作台 v1（P11）的自动化镜像表（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
//
// 真身是宿主 `ctx.schedule`；本表只存镜像 + 授权审计，读不到宿主时如实降级。
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'

/** 自动化镜像行（真身在宿主 schedule；这里只有镜像 + 授权审计）。 */
export interface Automation {
  id: string
  kind: string
  ref_id: string | null
  title: string
  prompt: string
  timing: Record<string, unknown> | null
  schedule_id: string | null
  target_session: string | null
  active: boolean
  authorized_by: string
  authorized_at: number | null
  expected_updated_at: string | null
  last_fired_at: number | null
  last_result: string | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

/** 镜像更新只允许这些白名单字段。 */
export interface AutomationPatch {
  title?: string
  prompt?: string
  timing?: unknown
  scheduleId?: string | null
  targetSession?: string | null
  active?: boolean
  expectedUpdatedAt?: string | null
  lastFiredAt?: number | null
  lastResult?: string | null
  deletedAt?: number | null
}

export interface InsertAutomationOptions {
  id: unknown
  kind: unknown
  refId?: string | null
  title: unknown
  prompt: unknown
  timing: unknown
  scheduleId?: string | null
  targetSession?: string | null
  authorizedBy?: string
  expectedUpdatedAt?: string | null
  now?: number
}

const parseTiming = (value: SQLOutputValue | undefined): Record<string, unknown> | null => {
  if (value === null || value === undefined) return null
  try {
    const parsed = JSON.parse(String(value))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const automationOf = (row: Record<string, SQLOutputValue> | undefined): Automation | undefined => row === undefined ? undefined : ({
  id: typeof row.id === 'string' ? row.id : String(row.id ?? ''),
  kind: typeof row.kind === 'string' ? row.kind : String(row.kind ?? ''),
  ref_id: typeof row.ref_id === 'string' ? row.ref_id : null,
  title: typeof row.title === 'string' ? row.title : String(row.title ?? ''),
  prompt: typeof row.prompt === 'string' ? row.prompt : String(row.prompt ?? ''),
  timing: parseTiming(row.timing_json),
  schedule_id: typeof row.schedule_id === 'string' ? row.schedule_id : null,
  target_session: typeof row.target_session === 'string' ? row.target_session : null,
  active: row.active === 1 || (typeof row.active === 'boolean' && row.active),
  authorized_by: typeof row.authorized_by === 'string' && row.authorized_by !== '' ? row.authorized_by : 'user',
  authorized_at: typeof row.authorized_at === 'number' && Number.isFinite(row.authorized_at) ? row.authorized_at : null,
  expected_updated_at: typeof row.expected_updated_at === 'string' ? row.expected_updated_at : null,
  last_fired_at: typeof row.last_fired_at === 'number' && Number.isFinite(row.last_fired_at) ? row.last_fired_at : null,
  last_result: typeof row.last_result === 'string' ? row.last_result : null,
  deleted_at: typeof row.deleted_at === 'number' && Number.isFinite(row.deleted_at) ? row.deleted_at : null,
  created_at: typeof row.created_at === 'number' ? row.created_at : 0,
  updated_at: typeof row.updated_at === 'number' ? row.updated_at : 0,
})

export function listAutomations(db: DatabaseSync, { includeDeleted = false }: { includeDeleted?: boolean } = {}): Automation[] {
  const sql = includeDeleted
    ? 'SELECT * FROM automations ORDER BY created_at DESC, id DESC'
    : 'SELECT * FROM automations WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC'
  return db.prepare(sql).all()
    .map(row => automationOf(row))
    .flatMap(automation => automation === undefined ? [] : [automation])
}

export function getAutomation(db: DatabaseSync, id: unknown): Automation | undefined {
  return automationOf(db.prepare('SELECT * FROM automations WHERE id = ?').get(String(id)))
}

export function insertAutomation(db: DatabaseSync, {
  id, kind, refId = null, title, prompt, timing, scheduleId = null, targetSession = null,
  authorizedBy = 'user', expectedUpdatedAt = null, now = Date.now(),
}: InsertAutomationOptions): Automation | undefined {
  db.prepare(`INSERT INTO automations
    (id, kind, ref_id, title, prompt, timing_json, schedule_id, target_session, active,
     authorized_by, authorized_at, expected_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
    .run(String(id), String(kind), refId ?? null, String(title), String(prompt), JSON.stringify(timing ?? null),
      scheduleId ?? null, targetSession ?? null, String(authorizedBy), now, expectedUpdatedAt ?? null, now, now)
  return getAutomation(db, id)
}

/** 镜像更新：只允许白名单字段（真身的暂停/删除由宿主 schedule 负责）。 */
export function updateAutomationRow(db: DatabaseSync, id: unknown, patch: AutomationPatch = {}, now = Date.now()): Automation | undefined {
  const sets: string[] = []
  const values: SQLInputValue[] = []
  const push = (column: string, value: SQLInputValue): void => { sets.push(`${column} = ?`); values.push(value) }
  if (typeof patch.title === 'string') push('title', patch.title)
  if (typeof patch.prompt === 'string') push('prompt', patch.prompt)
  if (patch.timing !== undefined) push('timing_json', JSON.stringify(patch.timing))
  if (patch.scheduleId !== undefined) push('schedule_id', patch.scheduleId ?? null)
  if (patch.targetSession !== undefined) push('target_session', patch.targetSession ?? null)
  if (patch.active !== undefined) push('active', patch.active === true ? 1 : 0)
  if (patch.expectedUpdatedAt !== undefined) push('expected_updated_at', patch.expectedUpdatedAt ?? null)
  if (patch.lastFiredAt !== undefined) push('last_fired_at', patch.lastFiredAt ?? null)
  if (patch.lastResult !== undefined) push('last_result', patch.lastResult ?? null)
  if (patch.deletedAt !== undefined) push('deleted_at', patch.deletedAt ?? null)
  if (sets.length === 0) return getAutomation(db, id)
  push('updated_at', now)
  values.push(String(id))
  db.prepare(`UPDATE automations SET ${sets.join(', ')} WHERE id = ?`).run(...values)
  return getAutomation(db, id)
}

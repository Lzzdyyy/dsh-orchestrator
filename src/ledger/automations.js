// 工作台 v1（P11）的自动化镜像表（从 src/ledger.js 按域拆出，src/ledger.js 仍原样再导出）。
//
// 真身是宿主 `ctx.schedule`；本表只存镜像 + 授权审计，读不到宿主时如实降级。

const parseTiming = value => {
  if (value === null || value === undefined) return null
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const automationOf = row => row === undefined ? undefined : ({
  id: row.id,
  kind: row.kind,
  ref_id: row.ref_id ?? null,
  title: row.title,
  prompt: row.prompt,
  timing: parseTiming(row.timing_json),
  schedule_id: row.schedule_id ?? null,
  target_session: row.target_session ?? null,
  active: row.active === 1 || row.active === true,
  authorized_by: typeof row.authorized_by === 'string' && row.authorized_by !== '' ? row.authorized_by : 'user',
  authorized_at: Number.isFinite(row.authorized_at) ? row.authorized_at : null,
  expected_updated_at: row.expected_updated_at ?? null,
  last_fired_at: Number.isFinite(row.last_fired_at) ? row.last_fired_at : null,
  last_result: row.last_result ?? null,
  deleted_at: Number.isFinite(row.deleted_at) ? row.deleted_at : null,
  created_at: row.created_at,
  updated_at: row.updated_at,
})

export function listAutomations(db, { includeDeleted = false } = {}) {
  const sql = includeDeleted
    ? 'SELECT * FROM automations ORDER BY created_at DESC, id DESC'
    : 'SELECT * FROM automations WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC'
  return db.prepare(sql).all().map(automationOf)
}

export function getAutomation(db, id) {
  return automationOf(db.prepare('SELECT * FROM automations WHERE id = ?').get(String(id)))
}

export function insertAutomation(db, {
  id, kind, refId = null, title, prompt, timing, scheduleId = null, targetSession = null,
  authorizedBy = 'user', expectedUpdatedAt = null, now = Date.now(),
} = {}) {
  db.prepare(`INSERT INTO automations
    (id, kind, ref_id, title, prompt, timing_json, schedule_id, target_session, active,
     authorized_by, authorized_at, expected_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
    .run(String(id), String(kind), refId ?? null, String(title), String(prompt), JSON.stringify(timing ?? null),
      scheduleId ?? null, targetSession ?? null, String(authorizedBy), now, expectedUpdatedAt ?? null, now, now)
  return getAutomation(db, id)
}

/** 镜像更新：只允许白名单字段（真身的暂停/删除由宿主 schedule 负责）。 */
export function updateAutomationRow(db, id, patch = {}, now = Date.now()) {
  const sets = []
  const values = []
  const push = (column, value) => { sets.push(`${column} = ?`); values.push(value) }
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

// 记忆生命周期：启动整理、存量 TTL 回填、手工遗忘、旧 kind 迁移、显式写入入口。
import type { DatabaseSync } from 'node:sqlite'

import { isNearDuplicate, overlapOfTokenSets, topicTokens } from '../fact-text.ts'
import { addMemory, invalidateRow, memoryRowOf, memoryRowOrUndefined } from './store.ts'
import {
  DEFAULT_STATE_TTL_DAYS, FACT_KIND_SQL, GLOBAL_PROJECT, MAX_FACT_CHARS, MEMORY_FACT_KINDS, MEMORY_LIVE_SQL,
  MEMORY_STATUS_ACTIVE, MEMORY_STATUS_ARCHIVED, MEMORY_STATUS_SUPERSEDED, STATE_SUPERSEDE_SHARED, TASK_LOG_KIND,
  isStateFact, memoryHash, normalizeStateTtlDays, stateExpiryAt, supersedeRule,
} from './text.ts'
import type { MemoryRow } from './text.ts'
import type { AddMemoryOptions, MemoryWriteResult } from './store.ts'

/** 启动整理的回执（与日志 detail 同形）。 */
export interface MaintenanceCounts {
  supersededState: number
  supersededMarker: number
  mergedDup: number
  supersededTotal: number
  expired: number
  durationMs: number
}

type MaintenanceLog = (event: string, fields?: { detail?: Record<string, unknown> }) => void

/** 存量回填 / TTL 重算的回执。 */
export interface ReconcileResult {
  ttlDays: number
  scanned: number
  backfilled: number
  changed: number
  expired: number
  truncated: number
}

/** `forgetMemory` 的入参 / 回执。 */
export interface ForgetMemoryOptions {
  id?: unknown
  reason?: unknown
  hard?: unknown
  confirm?: unknown
}

export type ForgetMemoryResult =
  | { outcome: 'forgotten'; row: MemoryRow; already: boolean }
  | { outcome: 'deleted'; row: MemoryRow; changes: number }
  | { outcome: 'missing'; code: 'invalid-id' | 'not-found'; row?: MemoryRow }
  | { outcome: 'refused'; code: 'confirm-required'; row: MemoryRow }
  | { outcome: 'failed'; code: 'unavailable' | 'delete-failed'; row?: MemoryRow }

const messageOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return typeof message === 'string' ? message : String(error)
}

// ---- 启动整理（无定时器、无 LLM） --------------------------------------------

/** 项目的 live 事实（排除已过期状态事实）：整理只用 id/kind/文本/时间。 */
function activeFactsOfProject(db: DatabaseSync, projectKey: string, now: number = Date.now()): MemoryRow[] {
  return db.prepare(`SELECT id, kind, text, created_at FROM memories
    WHERE project_key = ? AND ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})
    ORDER BY created_at DESC, rowid DESC`)
    .all(projectKey, now, ...MEMORY_FACT_KINDS)
    .map(memoryRowOf)
}

function activeFactProjects(db: DatabaseSync, now: number = Date.now()): string[] {
  return db.prepare(`SELECT DISTINCT project_key FROM memories
    WHERE ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})`)
    .all(now, ...MEMORY_FACT_KINDS)
    .map(memoryRowOf)
    .map(row => row.project_key)
}

/**
 * 启动时一轮确定性整理（只在 index.js 启动时跑，无定时器、无 LLM）：
 *   - 状态取代 / 更正取代 / 近似重复（与写时对账共用 supersedeRule 与数字守卫）；
 *   - 过期只计数（读侧判定，不写 status）；
 * 幂等：只处理 live 行，第二轮写步必须为 0；只软失效、不删行、不碰经验文件。
 * @returns {{ supersededState:number, supersededMarker:number, mergedDup:number, supersededTotal:number,
 *   expired:number, durationMs:number }}
 */
export function maintainMemories(db: DatabaseSync | undefined | null, { now = Date.now(), log = () => {}, onWarn = () => {} }: { now?: number; log?: MaintenanceLog; onWarn?: (message: string) => void } = {}): MaintenanceCounts {
  const startedAt = Date.now()
  const counts = { supersededState: 0, supersededMarker: 0, mergedDup: 0, supersededTotal: 0, expired: 0 }
  if (db === undefined || db === null) return { ...counts, durationMs: 0 }

  try {
    for (const projectKey of activeFactProjects(db, now)) {
      const rows = activeFactsOfProject(db, projectKey, now)
      if (rows.length === 0) continue
      const tokensOf = new Map(rows.map(row => [row.id, new Set(topicTokens(row.text))]))
      const stateOf = new Map(rows.map(row => [row.id, isStateFact(row.text)]))
      const superseded = new Set<string>()
      for (let index = 0; index < rows.length; index += 1) {
        // index/olderIndex 都受 rows.length 约束，下标必然存在。
        const newer = rows[index]!
        if (superseded.has(newer.id)) continue
        for (let olderIndex = index + 1; olderIndex < rows.length; olderIndex += 1) {
          const older = rows[olderIndex]!
          if (superseded.has(older.id)) continue
          const overlap = overlapOfTokenSets(tokensOf.get(newer.id), tokensOf.get(older.id))
          if (overlap.shared < STATE_SUPERSEDE_SHARED) continue
          const rule = supersedeRule(
            { kind: newer.kind, text: newer.text, state: stateOf.get(newer.id) },
            { kind: older.kind, text: older.text, state: stateOf.get(older.id) },
            overlap,
          )
          const nearDup = rule === undefined
            && older.kind === newer.kind
            && isNearDuplicate(newer.text, older.text, { leftTokens: tokensOf.get(newer.id), rightTokens: tokensOf.get(older.id) })
          if (rule === undefined && !nearDup) continue
          const changed = invalidateRow(db, older.id, {
            status: MEMORY_STATUS_SUPERSEDED,
            reason: nearDup && rule === undefined ? 'merged-dup' : 'superseded',
            supersededBy: newer.id,
          })
          if (changed !== true) continue
          superseded.add(older.id)
          counts.supersededTotal += 1
          if (rule === 'state') counts.supersededState += 1
          else if (rule === 'marker') counts.supersededMarker += 1
          else counts.mergedDup += 1
        }
      }
    }
  } catch (error) {
    onWarn(`dsh-orchestrator: 记忆整理（取代）失败：${messageOf(error)}`)
  }

  try {
    counts.expired = Number(db.prepare(`SELECT count(*) AS n FROM memories
      WHERE status = ? AND expires_at IS NOT NULL AND expires_at <= ? AND kind IN (${FACT_KIND_SQL})`)
      .get(MEMORY_STATUS_ACTIVE, now, ...MEMORY_FACT_KINDS)?.n ?? 0)
  } catch (error) {
    onWarn(`dsh-orchestrator: 记忆整理（过期统计）失败：${messageOf(error)}`)
  }

  const durationMs = Date.now() - startedAt
  try {
    log('memory.maintenance', { detail: { ...counts, durationMs } })
  } catch { /* 日志失败不影响整理结果 */ }
  return { ...counts, durationMs }
}

/**
 * 存量回填 + 按当前配置重算（启动一次、可重复执行；v2 把两步合成一遍扫描）：
 *   1) 给缺最后确认时间的旧行补 `last_confirmed_at = created_at`；
 *   2) 按 `isStateFact(text)` 与当前 TTL 重算 active 行的 `expires_at`（同值不写 → 幂等；
 *      TTL 7→30 延长、→0 清空），基线取 `COALESCE(last_confirmed_at, created_at)`；
 *   3) 按文本长度近似回填 `truncated`（旧行写入时已被裁到 160 但没标记）。
 * 不删行、不改 text/created_at/use_count/hash，不碰 superseded/archived 行。
 * @returns {{ ttlDays:number, scanned:number, backfilled:number, changed:number, expired:number,
 *   truncated:number }}
 */
export function reconcileStateExpiry(db: DatabaseSync, { ttlDays = DEFAULT_STATE_TTL_DAYS, now = Date.now(), log = () => {} }: { ttlDays?: number; now?: number; log?: MaintenanceLog } = {}): ReconcileResult {
  const days = normalizeStateTtlDays(ttlDays)
  const result: ReconcileResult = { ttlDays: days, scanned: 0, backfilled: 0, changed: 0, expired: 0, truncated: 0 }
  // 1) 回填写入/续期基线：没有它，改配置只能从 created_at 重算，会把「续期过」的行打回原形。
  try {
    result.backfilled = Math.max(0, Number(db.prepare(
      'UPDATE memories SET last_confirmed_at = created_at WHERE last_confirmed_at IS NULL',
    ).run().changes) || 0)
  } catch { /* 单步失败不影响其余步骤 */ }
  // 2) 按当前配置重算 active **事实层**行的 expires_at（同值不写，保证幂等）；
  //    日志层（task-log 等）永不参与 TTL：历史/异常写入留下的 expires_at 一律清掉。
  try {
    db.prepare(`UPDATE memories SET expires_at = NULL
      WHERE expires_at IS NOT NULL AND kind NOT IN (${FACT_KIND_SQL})`).run(...MEMORY_FACT_KINDS)
    const rows = db.prepare(`SELECT id, text, expires_at, COALESCE(last_confirmed_at, created_at) AS confirmed_at
      FROM memories WHERE status = ? AND kind IN (${FACT_KIND_SQL})`)
      .all(MEMORY_STATUS_ACTIVE, ...MEMORY_FACT_KINDS)
      .map(row => ({ ...memoryRowOf(row), confirmed_at: Number(row.confirmed_at) }))
    const update = db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?')
    result.scanned = rows.length
    for (const row of rows) {
      const expiresAt = stateExpiryAt(row.confirmed_at, isStateFact(row.text), days)
      const current = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at)
      if (current !== expiresAt) {
        update.run(expiresAt, row.id)
        result.changed += 1
      }
      if (expiresAt !== null && expiresAt <= now) result.expired += 1
    }
  } catch { /* 单步失败不影响其余步骤 */ }
  // 3) 截断标记近似回填：旧行写入时已被裁到上限但没标记，事后无法从文本判断。
  try {
    result.truncated = Math.max(0, Number(db.prepare(
      'UPDATE memories SET truncated = 1 WHERE truncated = 0 AND length(text) >= ?',
    ).run(MAX_FACT_CHARS).changes) || 0)
  } catch { /* 单步失败不影响其余步骤 */ }
  try {
    log('memory.lifecycle.reconciled', { detail: { ...result } })
  } catch { /* 日志失败不影响结果 */ }
  return result
}

/**
 * 手工遗忘（`memory_note({ action: 'forget' })`）：默认**软删**
 * （status=archived + invalid_reason=forgot，可审计可恢复）；物理删除必须 `hard:true` 且 `confirm:true`。
 * 找不到 / 非法 id 不写库。
 * 回执按 `outcome` 分叉：`forgotten`（软删，already 表示本来就失效）/ `deleted`（物理删）/
 * `missing`（invalid-id|not-found）/ `refused`（confirm-required）/ `failed`（unavailable|delete-failed）。
 */
export function forgetMemory(db: DatabaseSync, { id, hard = false, confirm = false }: ForgetMemoryOptions = {}): ForgetMemoryResult {
  const target = typeof id === 'string' ? id.trim() : ''
  if (!/^m-[0-9a-z]{1,32}$/i.test(target)) return { outcome: 'missing', code: 'invalid-id' }
  let row: MemoryRow | undefined
  try {
    row = memoryRowOrUndefined(db.prepare('SELECT * FROM memories WHERE id = ?').get(target))
  } catch {
    return { outcome: 'failed', code: 'unavailable' }
  }
  if (row === undefined) return { outcome: 'missing', code: 'not-found' }
  if (hard === true) {
    if (confirm !== true) return { outcome: 'refused', code: 'confirm-required', row }
    try {
      const changes = Number(db.prepare('DELETE FROM memories WHERE id = ?').run(target).changes)
      if (changes > 0) return { outcome: 'deleted', row, changes }
      // 选中后被别的动作删掉（竞态）：与「查不到」同口径，不假装删成功。
      return { outcome: 'missing', code: 'not-found', row }
    } catch {
      return { outcome: 'failed', code: 'delete-failed', row }
    }
  }
  const changed = invalidateRow(db, target, { status: MEMORY_STATUS_ARCHIVED, reason: 'forgot' })
  if (changed === null) return { outcome: 'failed', code: 'unavailable', row }
  return { outcome: 'forgotten', row, already: changed === false }
}

/**
 * 迁移：早期版本把 done 摘要写成 kind='task-done'（属于日志层）。
 * 迁到 TASK_LOG_KIND 并按新公式重算 hash（hash 含 kind）；内容重复时删掉旧行，保证幂等。
 * @returns {number} 迁移条数
 */
export function migrateLegacyTaskDone(db: DatabaseSync): number {
  const legacy = db.prepare("SELECT id, project_key, text FROM memories WHERE kind = 'task-done'").all().map(memoryRowOf)
  let migrated = 0
  for (const row of legacy) {
    try {
      db.prepare('UPDATE memories SET kind = ?, hash = ? WHERE id = ?')
        .run(TASK_LOG_KIND, memoryHash(row.project_key, TASK_LOG_KIND, row.text), row.id)
      migrated += 1
    } catch {
      // hash 冲突说明已有同内容 task-log：旧行是重复，直接删。
      try { db.prepare('DELETE FROM memories WHERE id = ?').run(row.id) } catch { /* 删不掉就保留旧行 */ }
    }
  }
  return migrated
}

/** 显式记一条（memory_note 工具）；kind 只做自由字符串截断；source 记写入方（worker / null）。 */
export function remember(db: DatabaseSync, {
  text, projectKey = GLOBAL_PROJECT, kind = 'note',
  sourceTaskId = null, sourceSessionId = null, source = null,
  stateTtlDays = DEFAULT_STATE_TTL_DAYS, now = Date.now(),
}: AddMemoryOptions = {}): MemoryWriteResult | undefined {
  return addMemory(db, { text, projectKey, kind, sourceTaskId, sourceSessionId, source, stateTtlDays, now })
}

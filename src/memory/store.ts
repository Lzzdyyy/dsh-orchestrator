// 记忆的读写：写入（同文复用/复活/续期 + 写时对账 + 日志层淘汰）、检索（质量门槛 + 分层配额）、计数。
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'

import { isNearDuplicate, overlapOfTokenSets, topicTokens } from '../fact-text.ts'
import {
  DECISIONISH_KINDS, DECISIONISH_QUOTA, DEFAULT_STATE_TTL_DAYS, FACT_KIND_SQL, GLOBAL_PROJECT, LESSON_KIND,
  MAX_FACT_CHARS, MAX_LOG_CHARS, MAX_TASK_LOG_PER_PROJECT, MEMORY_FACT_KINDS, MEMORY_LAYERS, MEMORY_LIVE_SQL,
  MEMORY_SOURCE_WORKER, MEMORY_STATUS_ACTIVE, MEMORY_STATUS_ARCHIVED, MEMORY_STATUS_SUPERSEDED,
  MIN_QUERY_HITS, STATE_SUPERSEDE_SHARED, SUPERSEDE_WINDOW, cleanFactText, clip, clipAtBoundary, countOf,
  escapeLike, isStateFact, memoryHash, memoryLayerOf, memoryRowState, memoryTokens, normalizeKey,
  optionalTimestamp, stateExpiryAt, supersedeRule,
} from './text.ts'
import type {
  MemoryCandidate, MemoryEntry, MemoryRow, MemoryStatus,
} from './text.ts'

// ── 写入 / 检索入口的显式形状 ─────────────────────────────────────────────────

/** `addMemory` / `remember` 的入参。 */
export interface AddMemoryOptions {
  projectKey?: string
  kind?: string
  text?: unknown
  sourceTaskId?: string | null
  sourceSessionId?: string | null
  source?: string | null
  stateTtlDays?: number
  now?: number
}

/**
 * 写入回执里「确实落到某一行」时共有的字段。
 * `empty` / `unknown` 没有行，因此不在这一层。
 */
export interface MemoryWriteRow {
  id: string
  projectKey: string
  kind: string
  text: string
  createdAt: number
  confirmedAt: number
  state: boolean
  expiresAt: number | null
  truncated: boolean
}

/**
 * 写入回执：判别字段 `outcome` 直接说明结局，消费方穷尽匹配；
 * 取代结果只出现在真的可能产生取代的三个分支上。
 */
export type MemoryWriteResult =
  | (MemoryWriteRow & { outcome: 'written'; superseded: string[] })
  | (MemoryWriteRow & { outcome: 'revived'; superseded: string[] })
  | (MemoryWriteRow & { outcome: 'renewed'; superseded: string[] })
  | (MemoryWriteRow & { outcome: 'duplicate' })
  | (MemoryWriteRow & { outcome: 'superseded'; supersededBy: string | null })
  | { outcome: 'empty' }
  | { outcome: 'unknown' }

/** `searchMemories` 的入参。 */
export interface MemorySearchOptions {
  projectKey?: string
  projectKeys?: string[] | string | null
  query?: string
  limit?: number
  kinds?: readonly string[]
  includeInvalid?: boolean
  invalidOnly?: boolean
}

/** `memoryHiddenCounts` 的入参 / 回执。 */
export interface MemoryHiddenOptions {
  projectKeys?: string[] | string | null
  now?: number
}

export interface MemoryHiddenCounts {
  superseded: number
  archived: number
  expired: number
  total: number
}

/** 写时对账的入参。 */
interface ReconcileInput {
  id: string
  projectKey: string
  kind: string
  text: string
  state: boolean
  createdAt: number
}

// ── 行解析 ───────────────────────────────────────────────────────────────────

/** SQLite 文本列（schema 保证）：按 string 收窄，不改运行时值。 */
const textOf = (value: SQLOutputValue | undefined): string => value as string
const nullableText = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' ? value : null
const nullableNumber = (value: SQLOutputValue | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const numberOf = (value: SQLOutputValue | undefined): number => value as number
const flagOf = (value: SQLOutputValue | undefined): boolean =>
  value === 1 || (typeof value === 'boolean' && value)

/** 原始行（SELECT 子集里没取的列按 schema 收窄；只有读取方实际用到的列才有意义）。 */
export const memoryRowOf = (row: Record<string, SQLOutputValue>): MemoryRow => ({
  id: textOf(row.id),
  project_key: textOf(row.project_key),
  kind: textOf(row.kind),
  text: textOf(row.text),
  status: nullableText(row.status),
  created_at: numberOf(row.created_at),
  last_confirmed_at: nullableNumber(row.last_confirmed_at),
  expires_at: nullableNumber(row.expires_at),
  superseded_by: nullableText(row.superseded_by),
  invalid_reason: nullableText(row.invalid_reason),
  use_count: numberOf(row.use_count),
  source_task_id: nullableText(row.source_task_id),
  source_session_id: nullableText(row.source_session_id),
  source: nullableText(row.source),
  truncated: flagOf(row.truncated),
})

export const memoryRowOrUndefined = (row: Record<string, SQLOutputValue> | undefined): MemoryRow | undefined =>
  row === undefined ? undefined : memoryRowOf(row)

/** 统一软失效写入：只改 status/superseded_by/invalid_reason，不删行；对账、整理、遗忘共用。 */
export function invalidateRow(
  db: DatabaseSync,
  id: string,
  { status, reason, supersededBy = null }: { status: string; reason: string; supersededBy?: string | null },
): boolean | null {
  try {
    return Number(db.prepare(`UPDATE memories SET status = ?, superseded_by = ?, invalid_reason = ?
        WHERE id = ? AND status = ?`)
      .run(status, supersededBy, reason, id, MEMORY_STATUS_ACTIVE).changes) > 0
  } catch {
    return null
  }
}

/** 行字段的原始入参：库里的 0/1 与调用方的布尔值在构造时统一。 */
interface MemoryWriteRowInput {
  id: string
  projectKey: string
  kind: string
  text: string
  createdAt: number
  confirmedAt?: number
  state: boolean
  expiresAt?: number | null
  truncated?: boolean | number
}

/** 统一行字段：普通写入、复活、续期、重复/被取代共用，分支只需补自己的判别信息。 */
const writeRowOf = ({
  id, projectKey, kind, text, createdAt, confirmedAt, state, expiresAt, truncated,
}: MemoryWriteRowInput): MemoryWriteRow => ({
  id,
  projectKey,
  kind,
  text,
  createdAt,
  confirmedAt: Number(confirmedAt ?? createdAt),
  state: state === true,
  expiresAt: expiresAt ?? null,
  truncated: truncated === true || truncated === 1,
})

/**
 * hash 已存在时的复用策略（同文重写）：
 *   - archived → 复活原行（遗忘是软删，重新声明同一句 = 恢复）；
 *   - active 且已过期 → 按当前 TTL 续期原行（不新增、不改 created_at）；
 *   - active 未过期 → duplicate；
 *   - superseded → 保持失效并回执 superseded（不静默回滚已被取代的结论）。
 * 复活/续期**不改** source/source_task_id：worker 名额仍按原来的任务计（v2 计划 §9 的已知偏差）。
 */
function reuseMemoryOnConflict(db: DatabaseSync, {
  hash, projectKey, kind, text, layer, state, expiresAt, stateTtlDays, now, truncated,
}: {
  hash: string
  projectKey: string
  kind: string
  text: string
  layer: string
  state: boolean
  expiresAt: number | null
  stateTtlDays: number
  now: number
  truncated: boolean
}): MemoryWriteResult | undefined {
  try {
    const existing = memoryRowOrUndefined(db.prepare(`SELECT id, project_key, kind, text, status, created_at, expires_at,
        last_confirmed_at, superseded_by FROM memories WHERE hash = ?`).get(hash))
    if (existing === undefined) return undefined
    const base = {
      id: existing.id,
      projectKey: existing.project_key,
      kind: existing.kind,
      text: existing.text,
      createdAt: existing.created_at,
      state,
      truncated,
    }
    if (existing.status === MEMORY_STATUS_ARCHIVED) {
      db.prepare(`UPDATE memories SET status = ?, invalid_reason = NULL, superseded_by = NULL,
          expires_at = ?, truncated = ?, last_confirmed_at = ? WHERE id = ?`)
        .run(MEMORY_STATUS_ACTIVE, expiresAt, truncated ? 1 : 0, now, existing.id)
      let superseded: string[] = []
      if (layer === MEMORY_LAYERS.fact) {
        try {
          superseded = reconcileOnWrite(db, { id: existing.id, projectKey, kind, text, state, createdAt: now })
        } catch { /* 复活成功但没对账也比失败好 */ }
      }
      return {
        outcome: 'revived',
        ...writeRowOf({ ...base, confirmedAt: now, expiresAt }),
        superseded,
      }
    }
    if (existing.status === MEMORY_STATUS_ACTIVE
      && existing.expires_at !== null && Number(existing.expires_at) <= now) {
      const renewedExpiresAt = stateExpiryAt(now, state, stateTtlDays)
      db.prepare(`UPDATE memories SET expires_at = ?, truncated = ?, last_confirmed_at = ?
          WHERE id = ? AND status = ?`)
        .run(renewedExpiresAt, truncated ? 1 : 0, now, existing.id, MEMORY_STATUS_ACTIVE)
      let superseded: string[] = []
      if (layer === MEMORY_LAYERS.fact) {
        try {
          superseded = reconcileOnWrite(db, { id: existing.id, projectKey, kind, text, state, createdAt: now })
        } catch { /* 续期成功但没对账也比失败好 */ }
      }
      return {
        outcome: 'renewed',
        ...writeRowOf({ ...base, confirmedAt: now, expiresAt: renewedExpiresAt }),
        superseded,
      }
    }
    if (existing.status === MEMORY_STATUS_ACTIVE) {
      return {
        outcome: 'duplicate',
        ...writeRowOf({ ...base, confirmedAt: existing.last_confirmed_at ?? existing.created_at }),
      }
    }
    if (existing.status === MEMORY_STATUS_SUPERSEDED) {
      return {
        outcome: 'superseded',
        ...writeRowOf({ ...base, confirmedAt: existing.last_confirmed_at ?? existing.created_at }),
        supersededBy: existing.superseded_by ?? null,
      }
    }
    return { outcome: 'unknown' }
  } catch {
    return { outcome: 'unknown' }
  }
}

/**
 * 写一条记忆；同 project+kind+text 的 hash 幂等。
 * `source` 记写入方（worker / null=协调者），与 sourceTaskId/sourceSessionId 一起构成审计字段。
 * `stateTtlDays` 来自配置（默认 7，0 = 关闭状态事实过期）；只对状态事实生效。
 * 事实层写入成功后立刻做一次**写时对账**（取代更旧的同主题状态事实 / 带更正标记的旧事实），
 * 只改 status 相关列、不删行；返回 `superseded` 供 memory_note 回执与日志。
 * @returns {MemoryWriteResult | undefined} 判别联合：`written` / `revived` / `renewed` /
 *   `duplicate` / `superseded` / `empty` / `unknown`；台账不可用或竞争失败时可能为 undefined。
 * @param {{ text?: unknown, projectKey?: string, kind?: string, sourceTaskId?: string | null, sourceSessionId?: string | null, source?: string | null, stateTtlDays?: number, now?: number }} [options]
 */
export function addMemory(db: DatabaseSync, {
  projectKey = GLOBAL_PROJECT,
  kind = 'note',
  text,
  sourceTaskId = null,
  sourceSessionId = null,
  source = null,
  stateTtlDays = DEFAULT_STATE_TTL_DAYS,
  now = Date.now(),
}: AddMemoryOptions = {}): MemoryWriteResult | undefined {
  const key = normalizeKey(projectKey)
  const normalizedKind = clip(kind, 40) || 'note'
  // 写入即蒸馏：按层给上限——日志层一行记录，事实层一条原子事实；两者都不收长日志/verbatim。
  const layer = memoryLayerOf(normalizedKind)
  const cap = layer === MEMORY_LAYERS.log ? MAX_LOG_CHARS : MAX_FACT_CHARS
  // 先清洗完整文本、再做状态/更正判定：截断后再判定会把 160 字之后的版本锚点/更正标记丢掉。
  const cleaned = cleanFactText(text)
  const clipped = clipAtBoundary(cleaned, cap)
  if (clipped === '') return { outcome: 'empty' }
  const truncated = cleaned.length > cap
  const id = `m-${randomUUID().slice(0, 8)}`
  const hash = memoryHash(key, normalizedKind, clipped)
  // 状态/快照类事实给短 TTL；日志层与非状态事实永不设 expires_at。
  const state = layer === MEMORY_LAYERS.fact && isStateFact(cleaned)
  const expiresAt = stateExpiryAt(now, state, stateTtlDays)
  const result = db.prepare(`INSERT INTO memories
    (id, project_key, kind, text, source_task_id, source_session_id, source, hash, created_at,
     status, expires_at, truncated, last_confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hash) DO NOTHING`)
    .run(id, key, normalizedKind, clipped, sourceTaskId ?? null, sourceSessionId ?? null, source ?? null, hash, now,
      MEMORY_STATUS_ACTIVE, expiresAt, truncated ? 1 : 0, now)
  if (Number(result.changes) === 0) {
    return reuseMemoryOnConflict(db, {
      hash, projectKey: key, kind: normalizedKind, text: clipped, layer, state, expiresAt,
      stateTtlDays, now, truncated,
    })
  }
  // 写时对账：事实层才参与（日志层是档案，不做取代）。
  let superseded: string[] = []
  if (layer === MEMORY_LAYERS.fact) {
    try {
      superseded = reconcileOnWrite(db, { id, projectKey: key, kind: normalizedKind, text: clipped, state, createdAt: now })
    } catch { /* 对账失败不能回滚已写入的事实：宁可留着两条，也不能丢新写入 */ }
  }
  // 淘汰分层：只有日志层（task-log / 旧 task-done / 未知 kind）参与淘汰，单项目留最新的 200 条；
  // 事实层一条都不删——手记的 decision/note 比自动日志珍贵，不能因为写日志多就被挤掉。
  if (layer === MEMORY_LAYERS.log) {
    try {
      db.prepare(`DELETE FROM memories WHERE id IN (
        SELECT id FROM memories WHERE project_key = ?
          AND kind NOT IN (${FACT_KIND_SQL})
        ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )`).run(key, ...MEMORY_FACT_KINDS, MAX_TASK_LOG_PER_PROJECT)
    } catch { /* 清理失败不影响写入 */ }
  }
  return {
    outcome: 'written',
    ...writeRowOf({
      id, projectKey: key, kind: normalizedKind, text: clipped,
      createdAt: now, confirmedAt: now, state, expiresAt, truncated,
    }),
    superseded,
  }
}

/**
 * 写时对账：把同项目里被新事实取代的旧行标成 superseded。
 * 规则（顺序即优先级）：
 *   1) 状态取代：双方都是状态事实 + 共享词 ≥4 且 Jaccard ≥0.20 → 新状态快照取代更旧的同主题状态快照；
 *   2) 更正取代：新条带 FACT_CORRECTION_MARKER + 同 kind + 共享词 ≥4 且 Jaccard ≥0.25；
 *   3) 近似重复：同 kind + 数字 token 完全一致 + Jaccard ≥0.90（口径单源：`src/fact-text.js` 的
 *      `isNearDuplicate`；否则 0.35.1/0.35.2 会被并掉）。
 * 只取代 `created_at` 不晚于新行的 live 行；命中多个就都取代（一次状态写入可以清掉整条发布链）。
 * @returns {string[]} 被取代的行 id
 */
function reconcileOnWrite(db: DatabaseSync, { id, projectKey, kind, text, state, createdAt }: ReconcileInput): string[] {
  const candidates = db.prepare(`SELECT id, kind, text, created_at FROM memories
    WHERE project_key = ? AND ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})
    ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(projectKey, createdAt, ...MEMORY_FACT_KINDS, SUPERSEDE_WINDOW)
    .map(memoryRowOf)
    .filter(row => row.id !== id)
  if (candidates.length === 0) return []
  const tokens = new Set(topicTokens(text))
  const newer: MemoryCandidate = { kind, text, state }
  const decisions: Array<{ id: string; reason: string }> = []
  for (const row of candidates) {
    if (Number(row.created_at) > createdAt) continue
    const rowTokens = new Set(topicTokens(row.text))
    const { shared, jaccard } = overlapOfTokenSets(tokens, rowTokens)
    // 三组规则共用同一道共享词闸门（与计划 §3.2 一致）。
    if (shared < STATE_SUPERSEDE_SHARED) continue
    const reason = supersedeRule(newer, row, { shared, jaccard }) !== undefined
      ? 'superseded'
      : (row.kind === kind && isNearDuplicate(text, row.text, { leftTokens: tokens, rightTokens: rowTokens }) ? 'merged-dup' : undefined)
    if (reason !== undefined) decisions.push({ id: row.id, reason })
  }
  if (decisions.length === 0) return []
  const applied: string[] = []
  for (const decision of decisions) {
    if (invalidateRow(db, decision.id, {
      status: MEMORY_STATUS_SUPERSEDED, reason: decision.reason, supersededBy: id,
    }) === true) applied.push(decision.id)
  }
  return applied
}

/**
 * 项目键归一（P0-b）：`'all'`（或数组里含 'all'）→ `null`，表示「不按项目过滤」；
 * 字符串/数组 → 去重后的键列表（自动补 `global`，与旧行为一致：项目检索总能召回跨项目记忆）。
 */
export function normalizeProjectKeys(value: unknown): string[] | null {
  const raw = Array.isArray(value) ? value : [value]
  const keys: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '') continue
    if (text.toLowerCase() === 'all') return null
    const key = normalizeKey(text)
    if (!keys.includes(key)) keys.push(key)
  }
  if (keys.length === 0) return [GLOBAL_PROJECT]
  if (!keys.includes(GLOBAL_PROJECT)) keys.push(GLOBAL_PROJECT)
  return keys
}

/** 检索打分中的一行（原始行 + 本轮分数）。 */
interface MemoryScoredRow {
  row: MemoryRow
  score: number
}

/**
 * 分层配额：decision/preference 优先占满 `decisionQuota` 个槽位，其余槽位按分数留给 lesson/note。
 * 所有候选都是 decision/preference 时按分数补回（不为多样性少返回结果）。
 */
function pickLayered(
  scored: MemoryScoredRow[],
  cap: number,
  { decisionQuota = DECISIONISH_QUOTA }: { decisionQuota?: number } = {},
): MemoryScoredRow[] {
  const picked: MemoryScoredRow[] = []
  const deferred: MemoryScoredRow[] = []
  let decisionish = 0
  for (const item of scored) {
    if (picked.length >= cap) break
    if (DECISIONISH_KINDS.has(item.row.kind)) {
      if (decisionish >= decisionQuota) {
        deferred.push(item)
        continue
      }
      decisionish += 1
    }
    picked.push(item)
  }
  for (const item of deferred) {
    if (picked.length >= cap) break
    picked.push(item)
  }
  return picked
}

/**
 * 按项目 + 关键词检索；无关键词时返回最近记忆。
 * kinds 可限定分层（brief 注入只取事实层）；不传则各层都查（context 检索要能翻日志）。
 * projectKey / projectKeys 支持单键、多键数组与 `'all'`（P0-b：多键合并后统一按分数截 limit）。
 * 结果过质量门槛（最低命中 / 停用词）与分层配额后，按分数、时间排序，并更新 last_used/use_count。
 *
 * 记忆生命周期：默认只返回 `status='active'` 且未过期（MEMORY_LIVE_SQL）的行。
 * 审计视图用两个**独立**查询（各自窗口，互不占位）：
 *   - `invalidOnly:true`：只查已失效/已过期行（`context` 的【已失效/过期记忆】块）；
 *   - `includeInvalid:true`：两种都返回（active 在前），给需要「一次看全」的调用方。
 */
/**
 * @param {{
 *   projectKey?: string, projectKeys?: string[] | string | null, query?: string, limit?: number,
 *   kinds?: string[], includeInvalid?: boolean, invalidOnly?: boolean,
 * }} [options]
 */
export function searchMemories(db: DatabaseSync, {
  projectKey = GLOBAL_PROJECT, projectKeys, query = '', limit = 5, kinds,
  includeInvalid = false, invalidOnly = false,
}: MemorySearchOptions = {}): MemoryEntry[] {
  // 注意别用 `projectKeys ?? projectKey`：`'all'` 归一成 null（不过滤），null 会被 ?? 吃掉又变回单键。
  const keys = projectKeys === undefined ? normalizeProjectKeys(projectKey) : normalizeProjectKeys(projectKeys)
  const cap = Number.isFinite(limit) ? Math.min(10, Math.max(1, Math.floor(limit))) : 5
  const terms = memoryTokens(query)
  const kindList = Array.isArray(kinds) ? kinds.filter((item): item is string => typeof item === 'string' && item !== '') : []
  const kindSql = kindList.length > 0 ? ` AND kind IN (${kindList.map(() => '?').join(', ')})` : ''
  const kindArgs = kindList
  // keys === null（'all'）时不加项目过滤：跨项目检索，用来回答「哪个项目记过这件事」。
  const keySql = keys === null ? '' : ` AND project_key IN (${keys.map(() => '?').join(', ')})`
  const keyArgs = keys ?? []
  const now = Date.now()
  const invalidSql = " AND (status != 'active' OR (expires_at IS NOT NULL AND expires_at <= ?))"
  const liveSql = invalidOnly === true
    ? invalidSql
    : (includeInvalid === true ? '' : ` AND ${MEMORY_LIVE_SQL}`)
  const liveArgs = liveSql === '' ? [] : [now]
  // 多键合并时行数会成倍增加：取回窗口按键数放大，避免「按时间截断」把某个键的命中整个切掉。
  // 审计视图要多取一些失效行，否则「被隐藏的旧说法」永远排在窗口外。
  const window = includeInvalid === true || invalidOnly === true ? cap * 10 : cap * 6
  let rows: MemoryRow[]
  if (terms.length === 0) {
    rows = db.prepare(`SELECT * FROM memories
      WHERE 1 = 1${keySql}${liveSql}${kindSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...keyArgs, ...liveArgs, ...kindArgs, window)
      .map(memoryRowOf)
  } else {
    const where = terms.map(() => "lower(text) LIKE ? ESCAPE '\\'").join(' OR ')
    rows = db.prepare(`SELECT * FROM memories
      WHERE 1 = 1${keySql}${liveSql} AND (${where})${kindSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...keyArgs, ...liveArgs, ...terms.map(term => `%${escapeLike(term)}%`), ...kindArgs, window)
      .map(memoryRowOf)
  }
  const scored: MemoryScoredRow[] = []
  for (const row of rows) {
    const text = row.text.toLowerCase()
    let score = 0
    let hits = 0
    for (const term of terms) {
      const count = countOf(text, term)
      if (count > 0) hits += 1
      score += count
    }
    if (row.kind === 'decision') score += 2
    if (row.kind === 'preference' || row.kind === LESSON_KIND) score += 1
    // 质量门槛：多词查询要命中 ≥2 个词（或分数 ≥2）；单词查询命中即算（min = 1）。
    if (terms.length > 0 && hits < Math.min(MIN_QUERY_HITS, terms.length) && score < 2) continue
    scored.push({ row, score })
  }
  scored.sort((left, right) => right.score - left.score || right.row.created_at - left.row.created_at)
  // 审计视图（invalidOnly）**不参与 pickLayered 的分层配额**（v2 §4.2 的 F1 要求）：
  // 失效块是「历史证据」，decision/preference 配额会把它压到 2 条，正好丢掉要复核的旧结论。
  // 这里按 created_at DESC 的稳定顺序直接截窗口；active 结果仍走配额（行为不变）。
  const picked = invalidOnly === true
    ? [...scored]
      .sort((left, right) => right.row.created_at - left.row.created_at)
      .slice(0, cap)
      .map(item => item.row)
    : pickLayered(scored, cap).map(item => item.row)
  // 审计视图：active 排前面（失效的是「历史证据」，不该抢 active 的位置）。
  if (includeInvalid === true) {
    picked.sort((left, right) => (memoryRowState(left, now) === MEMORY_STATUS_ACTIVE ? 0 : 1)
      - (memoryRowState(right, now) === MEMORY_STATUS_ACTIVE ? 0 : 1))
  }
  const bump = db.prepare('UPDATE memories SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
  for (const row of picked) {
    if (memoryRowState(row, now) !== MEMORY_STATUS_ACTIVE) continue
    try { bump.run(now, row.id) } catch { /* 检索不能因统计失败而失败 */ }
  }
  return picked.map((row): MemoryEntry => ({
    id: row.id,
    projectKey: row.project_key,
    kind: row.kind,
    text: row.text,
    sourceTaskId: row.source_task_id,
    sourceSessionId: row.source_session_id,
    source: row.source ?? null,
    createdAt: row.created_at,
    confirmedAt: optionalTimestamp(row.last_confirmed_at),
    useCount: row.use_count,
    // schema 只允许三种状态；旧库/手改值原样保留（只收窄类型，不做运行时归一）。
    status: (row.status ?? MEMORY_STATUS_ACTIVE) as MemoryStatus,
    expiresAt: optionalTimestamp(row.expires_at),
    supersededBy: row.superseded_by ?? null,
    invalidReason: row.invalid_reason ?? null,
    truncated: row.truncated,
  }))
}

/**
 * 失效/过期记忆计数（`context({mode:'history'})` 的「隐藏了几条」）：
 * 按项目范围统计，不按 query 过滤——否则同一个关键词的计数会随查询漂移。
 * 过期只数**仍 active** 的行（已取代/已归档的行单独计数，避免重复）。
 * @param {{ projectKeys?: string[] | string | null, now?: number }} [options]
 * @returns {{ superseded:number, archived:number, expired:number, total:number }}
 */
export function memoryHiddenCounts(db: DatabaseSync, { projectKeys, now = Date.now() }: MemoryHiddenOptions = {}): MemoryHiddenCounts {
  const empty: MemoryHiddenCounts = { superseded: 0, archived: 0, expired: 0, total: 0 }
  try {
    const keys = projectKeys === undefined ? normalizeProjectKeys(GLOBAL_PROJECT) : normalizeProjectKeys(projectKeys)
    const keySql = keys === null ? '' : ` AND project_key IN (${keys.map(() => '?').join(', ')})`
    const keyArgs = keys ?? []
    const rows = db.prepare(`SELECT status,
        CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END AS expired,
        count(*) AS n
      FROM memories WHERE 1 = 1${keySql}
        AND (status != 'active' OR (expires_at IS NOT NULL AND expires_at <= ?))
      GROUP BY status, expired`).all(now, ...keyArgs, now)
    const counts = { ...empty }
    for (const row of rows) {
      const n = Number(row.n) || 0
      if (row.status === MEMORY_STATUS_SUPERSEDED) counts.superseded += n
      else if (row.status === MEMORY_STATUS_ARCHIVED) counts.archived += n
      else if (Number(row.expired) === 1) counts.expired += n
    }
    counts.total = counts.superseded + counts.archived + counts.expired
    return counts
  } catch {
    return empty
  }
}

/**
 * 单任务 worker 写入条数（护栏用）：按 `source='worker'` + `source_task_id` 统计。
 * 不用 hash 去重口径：重复写入本来就不落库，这里数的是「这个任务已经沉淀了几条」。
 */
export function countWorkerMemories(db: DatabaseSync, taskId: unknown): number {
  const id = typeof taskId === 'string' ? taskId.trim() : ''
  if (id === '') return 0
  try {
    // 过期/失效的 worker 记忆不再占本任务 3 条名额：隐藏事实不该阻止新的有效沉淀。
    const row = db.prepare(`SELECT count(*) AS n FROM memories
      WHERE source = ? AND source_task_id = ? AND ${MEMORY_LIVE_SQL}`)
      .get(MEMORY_SOURCE_WORKER, id, Date.now())
    return Number(row?.n ?? 0)
  } catch {
    // 旧库还没补 source 列时按 0 处理：护栏不能把写入整个打死。
    return 0
  }
}

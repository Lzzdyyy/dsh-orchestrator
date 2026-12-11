// 记忆生命周期与经验文件（原 maintenance.ts + lessons.ts）：启动整理、TTL 回填、遗忘、旧 kind 迁移、
// 显式写入，以及 brief 用的经验文件渲染/写入（完整经验落 lessons/，brief 只给短摘要 + 指针）。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

import { topicTokens } from '../../../kernel/src/fact-text.ts'
import { injectableRows, MEMORY_AGE_HINT, dayOf, memoryAgeLabel, memoryBlockFromRows, memoryLineLabel, shortDayOf, truncationSuffix } from './render.ts'
import { addMemory, invalidateRow, memoryRowOrUndefined } from './store.ts'
import {
  DEFAULT_STATE_TTL_DAYS, FACT_KIND_SQL, GLOBAL_PROJECT, LESSONS_DIRNAME, MAX_FACT_CHARS, MAX_LESSON_SUMMARY_CHARS,
  MAX_MEMORY_BLOCK, MEMORY_FACT_KINDS, MEMORY_LIVE_SQL,
  MEMORY_STATUS_ACTIVE, MEMORY_STATUS_ARCHIVED, MEMORY_STATUS_SUPERSEDED, TASK_LOG_KIND,
  clip, hashOf, isStateFact, memoryHash, memoryRowOf, normalizeKey, normalizeStateTtlDays, stateExpiryAt, supersedeReason,
} from './text.ts'
import type { MemoryEntry, MemoryRow } from './text.ts'
import { errorMessage } from '../../../kernel/src/util.ts'

/** 启动整理的回执（与日志 detail 同形）。 */
const maintenanceCountsShape = z.object({
  supersededState: z.number(), supersededMarker: z.number(), mergedDup: z.number(),
  supersededTotal: z.number(), expired: z.number(), durationMs: z.number(),
})
export type MaintenanceCounts = z.infer<typeof maintenanceCountsShape>

type MaintenanceLog = (event: string, fields?: { detail?: Record<string, unknown> }) => void

/** 存量回填 / TTL 重算的回执。 */
const reconcileResultShape = z.object({
  ttlDays: z.number(), scanned: z.number(), backfilled: z.number(),
  changed: z.number(), expired: z.number(), truncated: z.number(),
})
export type ReconcileResult = z.infer<typeof reconcileResultShape>

/** `forgetMemory` 的入参：id 只认非空字符串（trim 后按 `m-xxxx` 校验），hard/confirm 只认 true。 */
const forgetOptionsShape = z.object({
  id: z.unknown().transform(value => typeof value === 'string' ? value.trim() : '').default(''),
  reason: z.unknown().optional(),
  hard: z.unknown().transform(value => value === true).default(false),
  confirm: z.unknown().transform(value => value === true).default(false),
})
export type ForgetMemoryOptions = z.input<typeof forgetOptionsShape>

const memoryIdShape = z.string().regex(/^m-[0-9a-z]{1,32}$/i)

const forgetResultShape = z.union([
  z.object({ outcome: z.literal('forgotten'), row: z.custom<MemoryRow>(), already: z.boolean() }),
  z.object({ outcome: z.literal('deleted'), row: z.custom<MemoryRow>(), changes: z.number() }),
  z.object({ outcome: z.literal('missing'), code: z.enum(['invalid-id', 'not-found']), row: z.custom<MemoryRow>().optional() }),
  z.object({ outcome: z.literal('refused'), code: z.literal('confirm-required'), row: z.custom<MemoryRow>() }),
  z.object({ outcome: z.literal('failed'), code: z.enum(['unavailable', 'delete-failed']), row: z.custom<MemoryRow>().optional() }),
])
export type ForgetMemoryResult = z.infer<typeof forgetResultShape>

// ---- 启动整理（无定时器、无 LLM） --------------------------------------------

/**
 * 启动时一轮确定性整理（只在 index.ts 启动时跑，无定时器、无 LLM）：
 *   - 状态取代 / 更正取代 / 近似重复（与写时对账共用 `supersedeReason` 与数字守卫）；
 *   - 过期只计数（读侧判定，不写 status）；
 * 幂等：只处理 live 行，第二轮写步必须为 0；只软失效、不删行、不碰经验文件。
 */
export function maintainMemories(
  db: DatabaseSync | undefined | null,
  { now = Date.now(), log = () => {}, onWarn = () => {} }: { now?: number; log?: MaintenanceLog; onWarn?: (message: string) => void } = {},
): MaintenanceCounts {
  const startedAt = Date.now()
  const counts = { supersededState: 0, supersededMarker: 0, mergedDup: 0, supersededTotal: 0, expired: 0 }
  if (db === undefined || db === null) return { ...counts, durationMs: 0 }

  try {
    // 一次读出全部 live 事实再按项目分组（原先「项目列表」与「每项目事实」各查一遍，同一份 WHERE 写两处）。
    const byProject = new Map<string, MemoryRow[]>()
    const facts = db.prepare(`SELECT id, project_key, kind, text, created_at FROM memories
      WHERE ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})
      ORDER BY created_at DESC, rowid DESC`).all(now, ...MEMORY_FACT_KINDS).map(memoryRowOf)
    for (const row of facts) {
      const rows = byProject.get(row.project_key)
      if (rows === undefined) byProject.set(row.project_key, [row])
      else rows.push(row)
    }
    for (const rows of byProject.values()) {
      const tokensOf = new Map(rows.map(row => [row.id, new Set(topicTokens(row.text))]))
      const stateOf = new Map(rows.map(row => [row.id, isStateFact(row.text)]))
      const superseded = new Set<string>()
      // index/olderIndex 都受 rows.length 约束，下标与 token 集合必然存在。
      for (let index = 0; index < rows.length; index += 1) {
        const newer = rows[index]!
        if (superseded.has(newer.id)) continue
        for (let olderIndex = index + 1; olderIndex < rows.length; olderIndex += 1) {
          const older = rows[olderIndex]!
          if (superseded.has(older.id)) continue
          const reason = supersedeReason(
            { kind: newer.kind, text: newer.text, state: stateOf.get(newer.id) },
            { kind: older.kind, text: older.text, state: stateOf.get(older.id) },
            tokensOf.get(newer.id)!, tokensOf.get(older.id)!,
          )
          if (reason === undefined) continue
          if (invalidateRow(db, older.id, { status: MEMORY_STATUS_SUPERSEDED, reason: reason === 'merged-dup' ? 'merged-dup' : 'superseded', supersededBy: newer.id }) !== true) continue
          superseded.add(older.id)
          counts.supersededTotal += 1
          counts[reason === 'state' ? 'supersededState' : reason === 'marker' ? 'supersededMarker' : 'mergedDup'] += 1
        }
      }
    }
  } catch (error) {
    onWarn(`dsh-orchestrator: 记忆整理（取代）失败：${errorMessage(error)}`)
  }

  try {
    counts.expired = Number(db.prepare(`SELECT count(*) AS n FROM memories
      WHERE status = ? AND expires_at IS NOT NULL AND expires_at <= ? AND kind IN (${FACT_KIND_SQL})`)
      .get(MEMORY_STATUS_ACTIVE, now, ...MEMORY_FACT_KINDS)?.n ?? 0)
  } catch (error) {
    onWarn(`dsh-orchestrator: 记忆整理（过期统计）失败：${errorMessage(error)}`)
  }

  const durationMs = Date.now() - startedAt
  try { log('memory.maintenance', { detail: { ...counts, durationMs } }) } catch { /* 日志失败不影响整理结果 */ }
  return { ...counts, durationMs }
}

/**
 * 存量回填 + 按当前配置重算（启动一次、可重复执行；v2 把两步合成一遍扫描）：
 *   1) 给缺最后确认时间的旧行补 `last_confirmed_at = created_at`；
 *   2) 按 `isStateFact(text)` 与当前 TTL 重算 active 行的 `expires_at`（同值不写 → 幂等；
 *      TTL 7→30 延长、→0 清空），基线取 `COALESCE(last_confirmed_at, created_at)`；
 *   3) 按文本长度近似回填 `truncated`（旧行写入时已被裁到 160 但没标记）。
 * 不删行、不改 text/created_at/use_count/hash，不碰 superseded/archived 行。
 */
export function reconcileStateExpiry(
  db: DatabaseSync,
  { ttlDays = DEFAULT_STATE_TTL_DAYS, now = Date.now(), log = () => {} }: { ttlDays?: number; now?: number; log?: MaintenanceLog } = {},
): ReconcileResult {
  const days = normalizeStateTtlDays(ttlDays)
  const result: ReconcileResult = { ttlDays: days, scanned: 0, backfilled: 0, changed: 0, expired: 0, truncated: 0 }
  // 1) 回填写入/续期基线：没有它，改配置只能从 created_at 重算，会把「续期过」的行打回原形。
  try {
    result.backfilled = Math.max(0, Number(db.prepare('UPDATE memories SET last_confirmed_at = created_at WHERE last_confirmed_at IS NULL').run().changes) || 0)
  } catch { /* 单步失败不影响其余步骤 */ }
  // 2) 按当前配置重算 active **事实层**行的 expires_at（同值不写，保证幂等）；
  //    日志层（task-log 等）永不参与 TTL：历史/异常写入留下的 expires_at 一律清掉。
  try {
    db.prepare(`UPDATE memories SET expires_at = NULL WHERE expires_at IS NOT NULL AND kind NOT IN (${FACT_KIND_SQL})`).run(...MEMORY_FACT_KINDS)
    const rows = db.prepare(`SELECT id, text, expires_at, COALESCE(last_confirmed_at, created_at) AS confirmed_at
      FROM memories WHERE status = ? AND kind IN (${FACT_KIND_SQL})`)
      .all(MEMORY_STATUS_ACTIVE, ...MEMORY_FACT_KINDS)
      .map(row => ({ ...memoryRowOf(row), confirmed_at: Number(row.confirmed_at) }))
    const update = db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?')
    result.scanned = rows.length
    for (const row of rows) {
      const expiresAt = stateExpiryAt(row.confirmed_at, isStateFact(row.text), days)
      const current = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at)
      if (current !== expiresAt) { update.run(expiresAt, row.id); result.changed += 1 }
      if (expiresAt !== null && expiresAt <= now) result.expired += 1
    }
  } catch { /* 单步失败不影响其余步骤 */ }
  // 3) 截断标记近似回填：旧行写入时已被裁到上限但没标记，事后无法从文本判断。
  try {
    result.truncated = Math.max(0, Number(db.prepare('UPDATE memories SET truncated = 1 WHERE truncated = 0 AND length(text) >= ?').run(MAX_FACT_CHARS).changes) || 0)
  } catch { /* 单步失败不影响其余步骤 */ }
  try { log('memory.lifecycle.reconciled', { detail: { ...result } }) } catch { /* 日志失败不影响结果 */ }
  return result
}

/**
 * 手工遗忘（`memory_note({ action: 'forget' })`）：默认**软删**
 * （status=archived + invalid_reason=forgot，可审计可恢复）；物理删除必须 `hard:true` 且 `confirm:true`。
 * 找不到 / 非法 id 不写库。
 * 回执按 `outcome` 分叉：`forgotten`（软删，already 表示本来就失效）/ `deleted`（物理删）/
 * `missing`（invalid-id|not-found）/ `refused`（confirm-required）/ `failed`（unavailable|delete-failed）。
 */
export function forgetMemory(db: DatabaseSync, options: ForgetMemoryOptions = {}): ForgetMemoryResult {
  const { id, hard, confirm } = forgetOptionsShape.parse(options)
  if (!memoryIdShape.safeParse(id).success) return { outcome: 'missing', code: 'invalid-id' }
  let row: MemoryRow | undefined
  try { row = memoryRowOrUndefined(db.prepare('SELECT * FROM memories WHERE id = ?').get(id)) } catch { return { outcome: 'failed', code: 'unavailable' } }
  if (row === undefined) return { outcome: 'missing', code: 'not-found' }
  if (hard) {
    if (!confirm) return { outcome: 'refused', code: 'confirm-required', row }
    try {
      const changes = Number(db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes)
      if (changes > 0) return { outcome: 'deleted', row, changes }
      // 选中后被别的动作删掉（竞态）：与「查不到」同口径，不假装删成功。
      return { outcome: 'missing', code: 'not-found', row }
    } catch { return { outcome: 'failed', code: 'delete-failed', row } }
  }
  const changed = invalidateRow(db, id, { status: MEMORY_STATUS_ARCHIVED, reason: 'forgot' })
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
      db.prepare('UPDATE memories SET kind = ?, hash = ? WHERE id = ?').run(TASK_LOG_KIND, memoryHash(row.project_key, TASK_LOG_KIND, row.text), row.id)
      migrated += 1
    } catch {
      // hash 冲突说明已有同内容 task-log：旧行是重复，直接删。
      try { db.prepare('DELETE FROM memories WHERE id = ?').run(row.id) } catch { /* 删不掉就保留旧行 */ }
    }
  }
  return migrated
}

/** 显式记一条（memory_note 工具）：与 `addMemory` 同一入口（kind 只做自由字符串截断；source 记写入方）。 */
export const remember = addMemory


// ---- 经验文件（L1 brief 精简） -------------------------------------------------
// brief 里只放「短摘要 + 文件指针」，完整经验写进 $DSH_HOME/state/orchestrator/lessons/，
// 子会话用 worker 预设自带的 read 就能读全文，brief 不再背整块记忆。

/** 项目目录名（可读）+ 项目键短 hash（唯一），例如 dsh-orchestrator-1a2b3c4d.md。 */
const projectSlug = (projectKey: unknown): string => {
  const key = normalizeKey(projectKey)
  if (key === GLOBAL_PROJECT) return 'global'
  const base = key.split(/[\\/]+/).filter(Boolean).pop() ?? ''
  const ascii = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return ascii === '' ? 'project' : ascii.slice(0, 32)
}

/** 记忆文件路径：同一项目始终落到同一个文件（每次派发覆盖为最新快照）。 */
export function lessonFilePath(stateDir: unknown, projectKey: string = GLOBAL_PROJECT): string {
  const key = normalizeKey(projectKey)
  return join(resolve(String(stateDir)), LESSONS_DIRNAME, `${projectSlug(key)}-${hashOf(key).slice(0, 8)}.md`)
}

/** 记忆文件正文：markdown，含完整事实文本与来源，便于子会话直接 read。 */
export function renderLessonFile({ projectKey = GLOBAL_PROJECT, rows = [], now = Date.now() }: { projectKey?: string; rows?: readonly MemoryEntry[]; now?: number } = {}): string {
  const key = normalizeKey(projectKey), generated = new Date(now)
  const stamp = Number.isNaN(generated.getTime()) ? '' : generated.toISOString()
  const head = [
    `# 项目经验：${key === GLOBAL_PROJECT ? '全局（跨项目）' : key}`, '',
    '> 由 dsh-orchestrator 自动生成（台账 memories 事实层）。brief 里只给摘要和本文件路径，',
    '> 这里才是完整内容；要改记忆请用 memory_note / context({ mode: \'history\' })，手改会在下次派发时被覆盖。',
    ...(stamp === '' ? [] : [`> 生成时间：${stamp}`]), '',
  ]
  const body = rows.map((row, index) => {
    const meta = [
      `id：${row.id ?? '-'}`,
      row.sourceTaskId === null || row.sourceTaskId === undefined ? '' : `来源任务：${row.sourceTaskId}`,
      row.sourceSessionId === null || row.sourceSessionId === undefined ? '' : `来源会话：${row.sourceSessionId}`,
    ].filter(Boolean).join('｜')
    const day = dayOf(row.createdAt).trim()
    return [`## ${index + 1}. [${memoryLineLabel(row)}]${day === '' ? '' : ` ${day}`}`, '',
      `${String(row.text ?? '')}${truncationSuffix(row)}`, '', `- ${meta}`, ''].join('\n')
  })
  return [...head, ...body].join('\n')
}

/** 写记忆文件；stateDir 缺失或写失败返回 undefined（调用方退回内联块）。 */
export function writeLessonFile({ stateDir, projectKey = GLOBAL_PROJECT, rows = [], now = Date.now() }: { stateDir?: unknown; projectKey?: string; rows?: readonly MemoryEntry[]; now?: number } = {}): string | undefined {
  if (typeof stateDir !== 'string' || stateDir.trim() === '' || rows.length === 0) return undefined
  try {
    mkdirSync(resolve(String(stateDir), LESSONS_DIRNAME), { recursive: true })
    const path = lessonFilePath(stateDir, projectKey)
    writeFileSync(path, renderLessonFile({ projectKey, rows, now }), 'utf8')
    return path
  } catch { return undefined }
}

/** brief 里的指针块：条数 + 每条一句短摘要 + 文件路径。路径行永不截断。 */
export function lessonPointerBlock(rows: readonly MemoryEntry[], path: unknown, { maxChars = MAX_MEMORY_BLOCK, now = Date.now() }: { maxChars?: number; now?: number } = {}): string {
  if (rows.length === 0 || typeof path !== 'string' || path.trim() === '') return ''
  const header = `【历史经验】${rows.length} 条｜完整内容见经验文件（可 read 全文）`
  const pathLine = `完整经验：${path.trim()}`
  let lines = rows.map(row => {
    const age = memoryAgeLabel(row.createdAt, now)
    return `- ${shortDayOf(row.createdAt)}${age === '' ? '' : `（${age}）`}[${memoryLineLabel(row)}] ${clip(row.text, MAX_LESSON_SUMMARY_CHARS)}`
  })
  const render = () => [header, ...lines, pathLine, MEMORY_AGE_HINT].join('\n')
  let block = render()
  // 超上限先丢摘要行，路径保留：拿不到摘要还能去文件里看，丢了路径就什么都看不到了。
  while (block.length > maxChars && lines.length > 0) { lines = lines.slice(0, -1); block = render() }
  return block
}

/** `buildLessonBlock` 的返回形状：指针式或降级内联。 */
const lessonBlockResultShape = z.object({ block: z.string(), path: z.string().optional(), count: z.number(), mode: z.enum(['pointer', 'inline']) })
export type LessonBlockResult = z.infer<typeof lessonBlockResultShape>

/**
 * brief 用的记忆块（L1）：完整经验写记忆文件，brief 只给短摘要 + 指针。
 * 降级（mode='inline'）：stateDir 缺失 / 写文件失败 / 无命中时退回旧的内联块或无块。
 */
export function buildLessonBlock(db: DatabaseSync, { stateDir, projectKey = GLOBAL_PROJECT, query = '', limit = 3, maxChars = MAX_MEMORY_BLOCK, kinds = MEMORY_FACT_KINDS, now = Date.now() }: { stateDir?: unknown; projectKey?: string; query?: string; limit?: number; maxChars?: number; kinds?: readonly string[]; now?: number } = {}): LessonBlockResult {
  const rows = injectableRows(db, projectKey, query, limit, kinds)
  if (rows.length === 0) return { block: '', count: 0, mode: 'inline' }
  const path = writeLessonFile({ stateDir, projectKey, rows, now })
  if (path === undefined) return { block: memoryBlockFromRows(rows, { maxChars, now }), count: rows.length, mode: 'inline' }
  return { block: lessonPointerBlock(rows, path, { maxChars, now }), path, count: rows.length, mode: 'pointer' }
}

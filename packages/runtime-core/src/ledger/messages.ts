// 任务台账的消息域：messages / notifications 两张表的读写（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
// 本模块只依赖 kernel 的 JSON 收窄工具与 ./sql.ts：任务行/迁移都不在这里，读侧要任务行时由调用方从 ./tasks.ts 取。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { isObject, parseJsonValue } from '../../../kernel/src/util.ts'
import { column, counter, insertRow, nullableText } from './sql.ts'

/** 台账 JSON 对象列：坏 JSON / 非对象一律 null（读取方按「没有」处理）。 */
export const parseJsonObjectColumn = (value: unknown): Record<string, unknown> | null => {
  const parsed = parseJsonValue(value)
  return isObject(parsed) ? parsed : null
}

/** 单行 `count(*) AS n` 读法：数量列按有限数字收窄，其余一律 0。 */
const countOf = (row: { n?: unknown } | undefined): number => typeof row?.n === 'number' && Number.isFinite(row.n) ? row.n : 0

/** 消息的 meta 镜像：坏 JSON 当没有（读取方按「没有 meta」处理）。 */
const messageMetaShape = z.record(z.string(), z.unknown())
export type MessageMeta = z.infer<typeof messageMetaShape>

/** 投递状态：followup 写入时 pending，发送成功 delivered，失败 failed。 */
const deliveryShape = z.enum(['pending', 'delivered', 'failed'])
export type MessageDelivery = z.infer<typeof deliveryShape>

/** 一条台账消息（`recentMessages` 的返回元素）：列由 schema 归一，meta 镜像坏 JSON 当没有。 */
const recentMessageShape = z.object({
  seq: counter, kind: column(value => typeof value === 'string' ? value : ''), rendered: column(value => typeof value === 'string' ? value : ''),
  at: counter, meta_json: nullableText,
}).transform(({ meta_json: metaJson, ...row }) => ({ ...row, meta: parseJsonObjectColumn(metaJson) }))
export type RecentMessage = z.infer<typeof recentMessageShape>

/** 计数行的形状（`count(*) AS n`）。 */

/**
 * 旧行的简报正文（派发时的兜底读法）。
 *
 * P1（0.30.1）起不再作为派发来源：台账 messages 里的 brief 只有借条（摘要），
 * 派发一律用 `renderBriefForTask(task)` 现渲染（确定性输出）。此函数只为读**旧库**里
 * 仍有全文的 brief 行 / 历史导出保留。
 */
export function briefText(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT rendered FROM messages WHERE task_id = ? AND kind = 'brief' ORDER BY seq ASC LIMIT 1").get(id)
  return typeof row?.rendered === 'string' ? row.rendered : undefined
}

/** 追问次数（交接契约 `rounds.followups`）：台账里 kind='followup' 的消息条数。
 *  一次追问一条（投递失败会另写 kind='delivery_failed'，不重复计数同一行的续发）。 */
export function countFollowups(db: DatabaseSync, taskId: unknown): number {
  return countOf(db.prepare("SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = 'followup'").get(String(taskId)))
}

/** 窗口内的消息条数（工作台复盘页用：只数台账既有 messages，不新增埋点、不加索引以外的 schema）。
 *  时间口径取 `messages.at`（写入时间），窗口由调用方按 [from, to] 闭区间给。 */
export function countMessagesBetween(db: DatabaseSync, options: { from?: number; to?: number } = {}): number {
  const { from, to } = z.object({
    from: z.number().catch(0).default(0), to: z.number().catch(Number.MAX_SAFE_INTEGER).default(Number.MAX_SAFE_INTEGER),
  }).parse(options)
  return countOf(db.prepare('SELECT count(*) AS n FROM messages WHERE at >= ? AND at <= ?').get(from, to))
}

/** 任务的消息条数（brief / report / settle / followup / resume 全算）：resume 的历史长度阈值用。 */
export function countTaskMessages(db: DatabaseSync, taskId: unknown): number {
  return countOf(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(String(taskId)))
}

/** 写入一条消息的入参：正文按 String 归一，meta 缺省即没有镜像。 */
const messageShape = z.object({ kind: z.string(), rendered: z.unknown().transform(value => String(value)), meta: z.unknown().default(null) })

export function addMessage(db: DatabaseSync, taskId: string, options: z.input<typeof messageShape>): number {
  const { kind, rendered, meta } = messageShape.parse(options)
  const next = counter.parse(db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE task_id = ?').get(taskId)?.seq) || 1
  insertRow(db, 'messages', { task_id: taskId, seq: next, kind, rendered, meta_json: meta === null ? null : JSON.stringify(meta), at: Date.now() })
  return next
}

/** 消息投递状态：followup 写入时是 pending（待发），投递成功后 delivered，失败后 failed。
 *  只改 meta_json，不新增消息行，也不动 seq/at。 */
export function setMessageDelivery(db: DatabaseSync, taskId: string, seq: number, delivery: MessageDelivery, extra: MessageMeta = {}): boolean {
  // 类型层只收三种状态；越界值（JS 调用方）沿用既有错误文案（契约面不变）。
  if (!deliveryShape.safeParse(delivery).success) throw new Error(`未知投递状态：${delivery}`)
  const row = db.prepare('SELECT meta_json FROM messages WHERE task_id = ? AND seq = ?').get(taskId, seq)
  if (row === undefined) return false
  db.prepare('UPDATE messages SET meta_json = ? WHERE task_id = ? AND seq = ?')
    .run(JSON.stringify({ ...(parseJsonObjectColumn(row.meta_json) ?? {}), ...extra, delivery }), taskId, seq)
  return true
}

export function recentMessages(db: DatabaseSync, taskId: string, limit = 3): RecentMessage[] {
  return db.prepare('SELECT seq, kind, rendered, meta_json, at FROM messages WHERE task_id = ? ORDER BY seq DESC LIMIT ?')
    .all(taskId, z.number().int().nonnegative().catch(3).parse(limit)).map(row => recentMessageShape.parse(row))
}

/** 窗口内是否存在「已成功投递」的同文 followup（面板 message 幂等去重）。
 *  之后的 delivery_failed 行说明这次没送到，不算成功，允许立刻重发。 */
export function findRecentDeliveredFollowup(db: DatabaseSync, taskId: string, rendered: string, since: number): { seq: number; at: number } | undefined {
  const row = db.prepare(`SELECT f.seq, f.at FROM messages f
    WHERE f.task_id = ? AND f.kind = 'followup' AND f.rendered = ? AND f.at >= ?
      AND NOT EXISTS (
        SELECT 1 FROM messages d
        WHERE d.task_id = f.task_id AND d.kind = 'delivery_failed' AND d.seq > f.seq
      )
    ORDER BY f.seq DESC LIMIT 1`).get(taskId, String(rendered), since)
  return row === undefined ? undefined : z.object({ seq: counter, at: counter }).parse(row)
}

/** 最近若干条消息里第一条 followup 的 `meta.messageId`（跨重启的投递幂等链：approve retry grant / 重放用）。 */
export function lastSentMessageId(db: DatabaseSync, taskId: string): string | null {
  for (const row of recentMessages(db, taskId, 10)) {
    if (row.kind !== 'followup') continue
    const messageId = row.meta?.messageId
    if (typeof messageId === 'string') return messageId
  }
  return null
}

/** `addNotification` 的入参：投递状态/合并目标/原因都有缺省，taskId 与 level 按 String 归一。
 *  `deliveredAt` 的契约类型是 number，但运行时可能是 null（skipped/coalesced 行不写交付时间）。 */
const notificationShape = z.object({
  taskId: z.unknown().transform(value => String(value)), level: z.unknown().transform(value => String(value)),
  status: z.unknown().transform(value => String(value)).default('delivered'),
  deliveredAt: z.union([z.number(), z.null()]).catch(null).default(() => Date.now()),
  mergedInto: z.number().nullable().default(null), reason: z.string().nullable().default(null),
})

export function addNotification(db: DatabaseSync, options: z.input<typeof notificationShape>): number {
  const { taskId, level, status, deliveredAt, mergedInto, reason } = notificationShape.parse(options)
  const result = db.prepare('INSERT INTO notifications (task_id, level, status, created_at, delivered_at, merged_into, reason) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(taskId, level, status, Date.now(), deliveredAt, mergedInto, reason)
  return Number(result.lastInsertRowid)
}

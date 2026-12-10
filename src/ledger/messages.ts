// 任务台账的消息域：messages / notifications 两张表的读写（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
// 本模块不 import 任何东西：任务行/迁移都不在这里，读侧要任务行时由调用方从 ./tasks.ts 取。
import type { DatabaseSync } from 'node:sqlite'

/** 消息的 meta 镜像：坏 JSON 当没有（读取方按「没有 meta」处理）。 */
export interface MessageMeta {
  [key: string]: unknown
}

/** 投递状态：followup 写入时 pending，发送成功 delivered，失败 failed。 */
export type MessageDelivery = 'pending' | 'delivered' | 'failed'

/** 一条台账消息（`recentMessages` 的返回元素）。 */
export interface RecentMessage {
  seq: number
  kind: string
  rendered: string
  at: number
  meta: MessageMeta | null
}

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
  const row = db.prepare("SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = 'followup'").get(String(taskId))
  return typeof row?.n === 'number' && Number.isFinite(row.n) ? row.n : 0
}

/** 窗口内的消息条数（工作台复盘页用：只数台账既有 messages，不新增埋点、不加索引以外的 schema）。
 *  时间口径取 `messages.at`（写入时间），窗口由调用方按 [from, to] 闭区间给。 */
export function countMessagesBetween(
  db: DatabaseSync,
  { from = 0, to = Number.MAX_SAFE_INTEGER }: { from?: number; to?: number } = {},
): number {
  const start = Number.isFinite(from) ? from : 0
  const end = Number.isFinite(to) ? to : Number.MAX_SAFE_INTEGER
  const row = db.prepare('SELECT count(*) AS n FROM messages WHERE at >= ? AND at <= ?').get(start, end)
  return typeof row?.n === 'number' && Number.isFinite(row.n) ? row.n : 0
}

/** 任务的消息条数（brief / report / settle / followup / resume 全算）：resume 的历史长度阈值用。 */
export function countTaskMessages(db: DatabaseSync, taskId: unknown): number {
  const row = db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(String(taskId))
  return typeof row?.n === 'number' && Number.isFinite(row.n) ? row.n : 0
}

export function addMessage(
  db: DatabaseSync,
  taskId: string,
  { kind, rendered, meta = null }: { kind: string; rendered: string; meta?: unknown },
): number {
  const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE task_id = ?').get(taskId)
  const next = typeof seqRow?.seq === 'number' ? seqRow.seq : 1
  db.prepare('INSERT INTO messages (task_id, seq, kind, rendered, meta_json, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(taskId, next, kind, String(rendered), meta === null ? null : JSON.stringify(meta), Date.now())
  return next
}

const parseMessageMeta = (value: unknown): MessageMeta | null => {
  if (value === null || value === undefined) return null
  try {
    const parsed = JSON.parse(String(value))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as MessageMeta) : null
  } catch {
    return null
  }
}

/** 消息投递状态：followup 写入时是 pending（待发），投递成功后 delivered，失败后 failed。
 *  只改 meta_json，不新增消息行，也不动 seq/at。 */
const MESSAGE_DELIVERIES = new Set<string>(['pending', 'delivered', 'failed'])

export function setMessageDelivery(
  db: DatabaseSync,
  taskId: string,
  seq: number,
  delivery: MessageDelivery,
  extra: MessageMeta = {},
): boolean {
  if (!MESSAGE_DELIVERIES.has(delivery)) throw new Error(`未知投递状态：${delivery}`)
  const row = db.prepare('SELECT meta_json FROM messages WHERE task_id = ? AND seq = ?').get(taskId, seq)
  if (row === undefined) return false
  const meta = { ...(parseMessageMeta(row.meta_json) ?? {}), ...extra, delivery }
  db.prepare('UPDATE messages SET meta_json = ? WHERE task_id = ? AND seq = ?')
    .run(JSON.stringify(meta), taskId, seq)
  return true
}

export function recentMessages(db: DatabaseSync, taskId: string, limit = 3): RecentMessage[] {
  return db.prepare('SELECT seq, kind, rendered, meta_json, at FROM messages WHERE task_id = ? ORDER BY seq DESC LIMIT ?')
    .all(taskId, limit)
    .map(row => ({
      seq: typeof row.seq === 'number' ? row.seq : 0,
      kind: typeof row.kind === 'string' ? row.kind : '',
      rendered: typeof row.rendered === 'string' ? row.rendered : '',
      at: typeof row.at === 'number' ? row.at : 0,
      meta: parseMessageMeta(row.meta_json),
    }))
}

/** 窗口内是否存在「已成功投递」的同文 followup（面板 message 幂等去重）。
 *  之后的 delivery_failed 行说明这次没送到，不算成功，允许立刻重发。 */
export function findRecentDeliveredFollowup(
  db: DatabaseSync,
  taskId: string,
  rendered: string,
  since: number,
): { seq: number; at: number } | undefined {
  const row = db.prepare(`SELECT f.seq, f.at FROM messages f
    WHERE f.task_id = ? AND f.kind = 'followup' AND f.rendered = ? AND f.at >= ?
      AND NOT EXISTS (
        SELECT 1 FROM messages d
        WHERE d.task_id = f.task_id AND d.kind = 'delivery_failed' AND d.seq > f.seq
      )
    ORDER BY f.seq DESC LIMIT 1`).get(taskId, String(rendered), since)
  return row === undefined
    ? undefined
    : { seq: typeof row.seq === 'number' ? row.seq : 0, at: typeof row.at === 'number' ? row.at : 0 }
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

export function addNotification(
  db: DatabaseSync,
  { taskId, level, status = 'delivered', deliveredAt = Date.now(), mergedInto = null, reason = null }: {
    taskId: unknown
    level: unknown
    status?: string
    deliveredAt?: number
    mergedInto?: number | null
    reason?: string | null
  },
): number {
  const result = db.prepare('INSERT INTO notifications (task_id, level, status, created_at, delivered_at, merged_into, reason) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(String(taskId), String(level), String(status), Date.now(), deliveredAt, mergedInto, reason)
  return Number(result.lastInsertRowid)
}

// 子会话「最新返回消息」（结算时的完整 lastAssistantMessage）。
// 目的：子会话结束后，主会话还能看到它最后说了什么（report 正文、被中断前的残值），
// 不必去翻子会话历史或日志。
//
// P1 去重（0.30.1，见 docs/ARCHITECTURE.md「台账正文去重」）：
//   台账里**不再存正文**，只存 `{at, stopReason, source, bytes, chars, digest, summary, stored:'host'}`。
//   正文真源是宿主会话日志（同一条 assistant/message），读的时候由 session-body.ts 冷读：
//     - 读得到 → `{text, source:'host'}`
//     - 读不到 → `{text: 摘要, source:'summary', unavailable:'host-log-missing'}`（不抛错、不伪造）
//   旧行（`text` / `path` 还在）照常可读：`source:'inline'` / `'file'`，不需要任何迁移。
//
// 为什么不写 reports 文件了：落盘文件曾是「台账塞不下大文本」的旁路，但正文宿主已经有了，
// 再写一份就是第二份副本（且清理策略要自己维护）。超过 MAX_INLINE_BYTES 的旧记录仍能读。
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { errorMessage } from '../../kernel/src/util.ts'
import { BODY_SUMMARY_CHARS, HOST_LOG_MISSING, bodyDigest, bodySummary, contentText, hostOrSummary } from './session-body.ts'

/** 历史常量：旧行曾经按这个阈值决定「内联 / 落 reports 文件」，现在只用于读旧行与文档口径。 */
export const MAX_INLINE_BYTES = 64 * 1024
export const SUMMARY_CHARS = BODY_SUMMARY_CHARS
// task_status 默认展示的预览长度：再长的正文要用户显式 include=full 才给。
export const PREVIEW_CHARS = 1200

/** 台账 `last_message_json` 的读取形状（新行只有借条；旧行可能还带 text/path）。 */
const lastMessageSchema = z.looseObject({
  text: z.string().optional().catch(undefined),
  path: z.string().min(1).optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
})
export type LastMessageRecord = z.input<typeof lastMessageSchema>

/** `captureLastMessage` 的产物：正文住在宿主会话日志里，台账只留这张借条。 */
const capturedSchema = z.looseObject({
  at: z.number(),
  stopReason: z.string().nullable(),
  source: z.string(),
  bytes: z.number(),
  chars: z.number(),
  digest: z.string(),
  summary: z.string(),
  stored: z.literal('host'),
  path: z.string().optional(),
})
export type CapturedLastMessage = z.infer<typeof capturedSchema>

/** 解析后的正文（读侧统一形状）。 */
export interface ResolvedLastMessage {
  text: string
  source: 'inline' | 'file' | 'host' | 'summary'
  unavailable?: string
}

/** 正文冷读端口（`createBodySource` 的子集）。 */
export interface LastMessageBodyPort {
  lastAssistant?: (sessionId: string) => Promise<string | undefined>
}

/** ContentBlock[] / 裸文本 → 完整可读文本（不截断；多个 text 块用换行分隔）。 */
export const messageText = contentText

/** 单行摘要：压空白 + 截断（台账/通知/预览共用同一口径）。 */
export const summarizeText = bodySummary

/** 人类可读体积（KB/MB），只用于展示。 */
export function formatBytes(bytes: unknown): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/** `captureLastMessage` 的入参（可选参数缺省由 schema 的 default 给）。 */
const captureOptionsSchema = z.looseObject({
  text: z.unknown().optional(),
  stopReason: z.string().nullish().default(null),
  source: z.string().default('unknown'),
  now: z.custom<() => number>().default(() => Date.now),
})

/**
 * 把一次结算的返回消息压成台账记录（纯函数，不写盘）。
 *
 * 空消息返回 null（不回写台账，避免把上一次的返回覆盖成空）。
 */
export function captureLastMessage(options: z.input<typeof captureOptionsSchema> = {}): CapturedLastMessage | null {
  const { text, stopReason, source, now } = captureOptionsSchema.parse(options)
  const body = messageText(text)
  if (body === '') return null
  return {
    at: now(),
    stopReason,
    source,
    bytes: Buffer.byteLength(body, 'utf8'),
    chars: body.length,
    digest: bodyDigest(body),
    summary: summarizeText(body),
    // 正文住在宿主会话日志里（P1）：台账只留这张借条。
    stored: 'host',
  }
}

/**
 * 旧行自带的正文（inline / reports 文件）；新行（只有借条）返回 null。
 * 读文件失败降级为摘要，`failure` 是给同步读侧追加的说明（`resolveLastMessage` 不带它）。
 */
function legacyBody(
  record: LastMessageRecord | null | undefined,
): { body: ResolvedLastMessage, failure?: string } | null {
  const parsed = lastMessageSchema.safeParse(record)
  if (!parsed.success) return null
  const row = parsed.data
  if (row.text !== undefined) return { body: { text: row.text, source: 'inline' } }
  if (row.path === undefined) return null
  try {
    return { body: { text: readFileSync(row.path, 'utf8'), source: 'file' } }
  } catch (error) {
    return {
      body: { text: row.summary ?? '', source: 'summary', unavailable: HOST_LOG_MISSING },
      failure: `（全文读取失败：${row.path}：${errorMessage(error)}）`,
    }
  }
}

/**
 * 同步读旧行（inline / file）：只给「记录里自己带正文」的历史行用。
 * 新行的 `stored === 'host'` 没有正文可读，这里退回摘要——需要全文请用 `resolveLastMessage`。
 */
export function readLastMessage(record: LastMessageRecord | null | undefined): string {
  const legacy = legacyBody(record)
  if (legacy === null) return record?.summary ?? ''
  return legacy.failure === undefined ? legacy.body.text : `${legacy.body.text}\n${legacy.failure}`
}

/**
 * 解析「最近返回」的正文（P1 读侧）：自带正文的老行直接给，新行去宿主会话日志冷读。
 *
 * 读不到就给摘要 + `unavailable`，绝不抛错。
 */
export async function resolveLastMessage(
  record: LastMessageRecord | null | undefined,
  options: { body?: LastMessageBodyPort, sessionId?: string } = {},
): Promise<ResolvedLastMessage | null> {
  const { body, sessionId } = z.object({
    body: z.custom<LastMessageBodyPort>().optional(),
    sessionId: z.string().optional(),
  }).parse(options)
  const legacy = legacyBody(record)
  // 空的 inline 文本不算自带正文，继续走冷读；文件行（哪怕是空文件）按原样返回。
  if (legacy !== null && (legacy.body.source !== 'inline' || legacy.body.text !== '')) return legacy.body
  if (record === null || record === undefined) return null
  const id = sessionId?.trim() ?? ''
  const read = id !== '' && typeof body?.lastAssistant === 'function' ? () => body?.lastAssistant?.(id) : undefined
  return hostOrSummary(read, record.summary ?? '')
}

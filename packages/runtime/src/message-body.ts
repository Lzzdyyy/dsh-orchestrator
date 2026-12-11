// 台账消息正文的去重口径（P1）：正文类消息（brief / followup / resume / report）只在台账里留
// 「借条」（`{body:'host', chars, digest, summary}`），正文真源是子会话在宿主里的会话日志。
//
// 为什么需要它单独一个模块：写侧（tools / panel-actions / settlement）与读侧（task_status /
// 面板 detail）必须用**同一个** digest 与摘要口径（都取自 session-body），否则按 digest 回查会对不上。
// 旧行（没有 `meta.body`）一律按「自带正文」处理，不迁移、不丢数据。
// 入参（台账列 / 借条 JSON）在边界上按 schema 收窄，形状与取值域不在函数体里逐字段判断。
import { z } from 'zod'
import { recordOf, text } from '../../kernel/src/util.ts'
import { renderBriefForTask } from './brief.ts'
import { HOST_BODY_NO_MATCH, HOST_LOG_MISSING, bodyDigest, bodySummary, hostOrSummary } from './session-body.ts'

/** 正文类消息：只有这几类做了「只存借条」。 */
const bodyKindSchema = z.enum(['brief', 'followup', 'resume', 'report'])
type BodyKind = z.infer<typeof bodyKindSchema>

/** 正文为空时 `rendered` 的兜底占位（列是 NOT NULL，也不能是空串：面板会显示成空白行）。 */
const EMPTY_RENDERED: Readonly<Record<BodyKind, string>> = {
  brief: '（简报正文见子会话）',
  followup: '（追加消息正文见子会话）',
  resume: '（续跑指令正文见子会话）',
  report: '（回报正文见子会话）',
}

/** 正文类消息的「借条」：正文真源在宿主会话日志里。 */
const hostMetaSchema = z.object({ body: z.literal('host'), chars: z.number(), digest: z.string(), summary: z.string() })
export type HostBodyMeta = z.infer<typeof hostMetaSchema>

/** 正文 → 台账行的结果（`meta=null` 表示这一列就是全文）。 */
const compactedSchema = z.object({ rendered: z.string(), meta: hostMetaSchema.nullable() })
export type CompactedMessage = z.infer<typeof compactedSchema>

/**
 * 正文 → 台账行（写侧唯一入口）。
 *
 * `kind` 只对 brief / followup / resume / report 生效；其他类型原样返回全文。
 * `rendered` 是要落库的那一列（正文类只有摘要，空正文用占位符）。
 */
export function compactMessage(kind: string, text_: unknown): CompactedMessage {
  const full = String(text_ ?? '')
  const parsed = bodyKindSchema.safeParse(kind)
  if (!parsed.success) return { rendered: full, meta: null }
  const summary = bodySummary(full)
  return {
    rendered: summary === '' ? EMPTY_RENDERED[parsed.data] : summary,
    meta: { body: 'host', chars: full.length, digest: bodyDigest(full), summary },
  }
}

/**
 * 一行台账消息（读取侧只消费 `kind` / `rendered` / 借条三字段）。
 * 借条 JSON 是落库列：坏值按「没有借条 / 没有这一项」处理，不在调用点各自兜底。
 */
const messageRowSchema = z.looseObject({
  kind: z.string().optional().catch(undefined),
  rendered: z.string().catch(''),
  meta: z.unknown().optional().transform(value => {
    const meta = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
    if (meta === undefined) return undefined
    return {
      host: meta.body === 'host',
      digest: text(meta.digest),
      summary: typeof meta.summary === 'string' ? meta.summary : undefined,
    }
  }),
})
const sessionIdOf = (task: unknown): string =>
  z.looseObject({ session_id: z.unknown().optional().transform(text) }).safeParse(task).data?.session_id ?? ''

/** 正文读取器：由调用方注入（缺省时降级为摘要）。 */
export interface BodyReaders {
  userTextByDigest?: (sessionId: string, digest: string) => unknown
  reportByDigest?: (sessionId: string, digest: string) => unknown
  lastAssistant?: (sessionId: string) => unknown
}

/** 一行消息解析出的完整正文。 */
export interface ResolvedMessageBody {
  text: string
  source: 'inline' | 'derived' | 'host' | 'summary'
  unavailable?: string
}

/**
 * 一行台账消息 → 完整正文（读侧唯一入口）：自带正文的旧行原样给，新行按 digest 去宿主日志找。
 */
export async function resolveMessageBody(
  task: unknown,
  message: unknown,
  body?: BodyReaders,
): Promise<ResolvedMessageBody> {
  const row = messageRowSchema.safeParse(message ?? {}).data ?? { kind: undefined, rendered: '', meta: undefined }
  // 旧行（`meta.body` 不是 host）就是全文，原样返回——这正是「旧行仍可读」的保证。
  if (row.meta?.host !== true) return { text: row.rendered, source: 'inline' }
  // 简报是插件自己渲染的确定性文本：重渲染比冷读更快、也不依赖子会话还活着。
  if (row.kind === 'brief') return { text: renderBriefForTask(recordOf(task) ?? {}), source: 'derived' }
  const sessionId = sessionIdOf(task)
  const read = row.kind === 'report' ? body?.reportByDigest : body?.userTextByDigest
  return hostOrSummary(
    sessionId !== '' && typeof read === 'function' ? () => read.call(body, sessionId, row.meta?.digest ?? '') : undefined,
    row.meta?.summary ?? bodySummary(row.rendered),
    sessionId === '' ? HOST_BODY_NO_MATCH : HOST_LOG_MISSING,
  )
}

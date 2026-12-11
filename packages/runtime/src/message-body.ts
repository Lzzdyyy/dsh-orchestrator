// 台账消息正文的去重口径（P1）：正文类消息（brief / followup / resume / report）只在台账里留
// 「借条」（`{body:'host', chars, digest, summary}`），正文真源是子会话在宿主里的会话日志。
//
// 为什么需要它单独一个模块：写侧（tools / panel-actions / settlement）与读侧（task_status /
// 面板 detail）必须用**同一个** digest 与摘要口径，否则按 digest 回查会对不上。
// 旧行（没有 `meta.body`）一律按「自带正文」处理，不迁移、不丢数据。
import { renderBriefForTask, type BriefTask } from './brief.ts'
import { HOST_BODY_NO_MATCH, HOST_LOG_MISSING, bodyDigest, bodySummary } from './session-body.ts'

/** 正文类消息：只有这几类做了「只存借条」。其余（settle / acceptance / close / delivery_failed）保持原样。 */
const BODY_KINDS = Object.freeze(['brief', 'followup', 'resume', 'report'] as const)

const BODY_KIND_SET: ReadonlySet<string> = new Set(BODY_KINDS)

/** 是否正文类消息（决定写入侧要不要瘦身）。 */
const isBodyKind = (kind: string): boolean => BODY_KIND_SET.has(kind)

/** 正文为空时 `rendered` 的兜底占位（列是 NOT NULL，也不能是空串：面板会显示成空白行）。 */
const EMPTY_RENDERED: Readonly<Record<string, string>> = Object.freeze({
  brief: '（简报正文见子会话）',
  followup: '（追加消息正文见子会话）',
  resume: '（续跑指令正文见子会话）',
  report: '（回报正文见子会话）',
})

/** 正文类消息的「借条」：正文真源在宿主会话日志里。 */
export interface HostBodyMeta {
  body: 'host'
  chars: number
  digest: string
  summary: string
}

/** 正文 → 台账行的结果（`meta=null` 表示这一列就是全文）。 */
export interface CompactedMessage {
  rendered: string
  meta: HostBodyMeta | null
}

/**
 * 正文 → 台账行（写侧唯一入口）。
 *
 * @param kind 消息类型（只对 `isBodyKind` 生效；其他类型原样返回全文）
 * @param text 完整正文
 * @returns `rendered` 是要落库的那一列（正文类只有摘要）
 */
export function compactMessage(kind: string, text: unknown): CompactedMessage {
  const full = String(text ?? '')
  if (!isBodyKind(kind)) return { rendered: full, meta: null }
  const summary = bodySummary(full)
  return {
    rendered: summary === '' ? (EMPTY_RENDERED[kind] ?? '（正文见子会话）') : summary,
    meta: {
      body: 'host',
      chars: full.length,
      digest: bodyDigest(full),
      summary,
    },
  }
}

/** 消息行的 meta 镜像（坏 JSON 时读取方按「没有 meta」处理）。 */
export interface MessageMeta {
  body?: unknown
  chars?: unknown
  digest?: unknown
  summary?: unknown
}

/** 一行台账消息（读取侧只消费这几列）。 */
export interface MessageRow {
  seq?: number
  kind?: string
  rendered?: unknown
  meta?: MessageMeta | null
}

/** 任务行的最小形状（简报重渲染只读 `ref` / `title` / `access`，回查还要 `session_id`）。 */
export interface MessageTask extends BriefTask {
  session_id?: unknown
}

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
 *
 * @param task 台账任务行（`session_id`）
 * @param message 消息行
 * @param body 正文读取器
 */
export async function resolveMessageBody(
  task: MessageTask | null | undefined,
  message: MessageRow | null | undefined,
  body?: BodyReaders,
): Promise<ResolvedMessageBody> {
  const row: MessageRow = message ?? {}
  const rendered = typeof row.rendered === 'string' ? row.rendered : ''
  const summary = typeof row.meta?.summary === 'string' ? row.meta.summary : bodySummary(rendered)
  // 旧行（`meta.body` 不是 host）就是全文，原样返回——这正是「旧行仍可读」的保证。
  if (row.meta?.body !== 'host') return { text: rendered, source: 'inline' }
  const sessionId = typeof task?.session_id === 'string' ? task.session_id : ''
  const digest = typeof row.meta?.digest === 'string' ? row.meta.digest : ''
  if (row.kind === 'brief') {
    // 简报是插件自己渲染的确定性文本：重渲染比冷读更快、也不依赖子会话还活着。
    return { text: renderBriefForTask(task ?? {}), source: 'derived' }
  }
  const read = row.kind === 'report'
    ? body?.reportByDigest
    : body?.userTextByDigest
  if (sessionId !== '' && typeof read === 'function') {
    try {
      const text = await read.call(body, sessionId, digest)
      if (typeof text === 'string' && text.trim() !== '') return { text: text.trim(), source: 'host' }
    } catch {
      // 读正文失败只能降级，不能让 task_status / 面板 detail 报错。
    }
  }
  return {
    text: summary,
    source: 'summary',
    unavailable: sessionId === '' ? HOST_BODY_NO_MATCH : HOST_LOG_MISSING,
  }
}

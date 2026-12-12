// 子会话消息面（原 brief.ts + message-body.ts + last-message.ts + failure-record.ts）。
//
// 为什么合成一个模块：简报（派发写的确定性文本）、正文借条（台账只存摘要，正文在宿主日志）、
// 最后一条返回消息、结构化失败快照——四者共用同一份「正文 → 摘要/digest」口径与同一批读取端口；
// 拆开时同一个 digest 要在四个文件里解释一遍。原路径保留 re-export shim，调用点 import 不变。
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import {
  ACCESS_FULL, BLOCKED_HINT, CONFIRM_HINT, SUMMARY_FIELDS, WORKTREE_INSTALL_HINT,
} from '../../kernel/src/copy.ts'
import { errorMessage, parseJsonValue, recordOf, text } from '../../kernel/src/util.ts'
import { BODY_SUMMARY_CHARS, HOST_BODY_NO_MATCH, HOST_LOG_MISSING, bodyDigest, bodySummary, contentText, hostOrSummary } from './session-body.ts'
import { TOOL_FAILURE_HEAD_MAX, redactHomePath } from './child-tool-failure.ts'

// ── brief（派发时的一次性参数） ──────────────────────────────────────────────

// 兼容出口：这些常量曾经分别住在 brief.ts / prompt-layers.ts，外部按旧路径 import 仍然可用。
export { BLOCKED_HINT, CONFIRM_HINT, SUMMARY_FIELDS, WORKTREE_INSTALL_HINT }

/** 单行化 / 列表化：brief 与 task_detail 的文案组装共用（同口径，别各写一份）。 */
export const single = (value: unknown): string => text(value).replace(/[\r\n]+/g, ' ')
export const list = (value: unknown): string[] => Array.isArray(value) ? value.map(text).filter(Boolean) : []

/** brief 的输入接口（外部 JSON 边界）：字段按 unknown 收窄，取值域由下面的 schema 判。 */
const briefInputSchema = z.object({ title: z.unknown().optional(), goal: z.unknown().optional(), acceptance: z.unknown().optional() })
export type BriefInput = z.infer<typeof briefInputSchema>

/** 校验用的 brief 快照：issue 文案就是既有拒绝文案。 */
const briefSchema = z.object({
  title: z.string({ error: 'title 必填' }).trim().min(1, 'title 必填'),
  goal: z.string({ error: 'goal 必填' }).trim().min(1, 'goal 必填'),
  acceptance: z.array(z.unknown(), { error: 'acceptance 至少一条' }).transform(list)
    .refine(items => items.length > 0, { error: 'acceptance 至少一条' }),
})

/** 台账任务行的最小形状（只读 `ref` / `title` / `access`）。 */
const briefTaskSchema = z.object({ ref: z.unknown().optional(), title: z.unknown().optional(), access: z.unknown().optional() })
export type BriefTask = z.infer<typeof briefTaskSchema>

// 一行指针：任务引用就是 task_detail 的 task_id（一次性的派发参数），其余字段清单在 W1。
export const DETAIL_POINTER_TEXT = '先调 task_query（view: \'detail\'，task_id 就是上面的任务引用）读完整详情。'

/** 返回错误列表；空数组表示合法（issue 文案就是既有拒绝文案）。 */
export function validateBrief(brief: BriefInput = {}): string[] {
  const parsed = briefSchema.safeParse(brief)
  return parsed.success ? [] : parsed.error.issues.map(issue => issue.message)
}

const targetDirSchema = z.unknown().transform(text).pipe(
  z.string().refine(value => value === '' || isAbsolute(value), { error: 'target 必须是绝对路径' }),
)

/** 目标目录：可选；给了就必须是存在的绝对目录。返回可读错误或 undefined。 */
export function validateTargetDir(
  target: unknown,
  { isDirectory = value => statSync(value).isDirectory() }: { isDirectory?: (value: string) => boolean } = {},
): string | undefined {
  const parsed = targetDirSchema.safeParse(target)
  if (!parsed.success) return parsed.error.issues[0]?.message
  if (parsed.data === '') return undefined
  const exists = z.string().refine(value => {
    try {
      return isDirectory(value)
    } catch {
      return false
    }
  }, { error: 'target 目录不存在或不是目录' }).safeParse(parsed.data)
  return exists.success ? undefined : exists.error.issues[0]?.message
}

/** 渲染派发给子会话的 brief（只留一次性参数：任务引用 + 任务名 + 访问级别 + 详情指针）。 */
export function renderBrief({ taskRef, taskName, access }: { taskRef?: unknown, taskName?: unknown, access?: unknown } = {}): string {
  const ref = single(taskRef)
  const name = single(taskName)
  const lines: string[] = []
  if (ref !== '') lines.push(`【任务引用】${ref}`)
  if (name !== '') lines.push(`【任务名】${name}`)
  if (access === 'full') lines.push(ACCESS_FULL.briefLine)
  lines.push(`【任务详情】${DETAIL_POINTER_TEXT}`)
  return lines.join('\n')
}

/** 台账任务行 → 它自己的 brief（task_create / 重派 / 面板 retry / 队列兜底四个调用点共用）。 */
export function renderBriefForTask(task: BriefTask = {}): string {
  return renderBrief({
    taskRef: task?.ref,
    taskName: task?.title,
    access: task?.access === 'full' ? 'full' : undefined,
  })
}

// ── 台账消息正文借条（原 message-body.ts） ───────────────────────────────────

/** 正文类消息：只有这几类做了「只存借条」。 */
const bodyKindSchema = z.enum(['brief', 'followup', 'resume', 'report'])
type BodyKind = z.infer<typeof bodyKindSchema>

/** 正文为空时 `rendered` 的兜底占位（列是 NOT NULL，也不能是空串：面板会显示成空白行）。 */
const EMPTY_RENDERED: Readonly<Record<BodyKind, string>> = {
  brief: '（简报正文见子会话）', followup: '（追加消息正文见子会话）', resume: '（续跑指令正文见子会话）', report: '（回报正文见子会话）',
}

/** 正文类消息的「借条」：正文真源在宿主会话日志里。 */
const hostMetaSchema = z.object({ body: z.literal('host'), chars: z.number(), digest: z.string(), summary: z.string() })
export type HostBodyMeta = z.infer<typeof hostMetaSchema>

/** 正文 → 台账行的结果（`meta=null` 表示这一列就是全文）。 */
const compactedSchema = z.object({ rendered: z.string(), meta: hostMetaSchema.nullable() })
export type CompactedMessage = z.infer<typeof compactedSchema>

/** 正文 → 台账行（写侧唯一入口）：正文类只留摘要，空正文用占位符。 */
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

/** 一行台账消息（读取侧只消费 `kind` / `rendered` / 借条三字段）：坏值按「没有借条」处理。 */
const messageRowSchema = z.looseObject({
  kind: z.string().optional().catch(undefined),
  rendered: z.string().catch(''),
  meta: z.unknown().optional().transform(value => {
    const meta = value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
    if (meta === undefined) return undefined
    return { host: meta.body === 'host', digest: text(meta.digest), summary: typeof meta.summary === 'string' ? meta.summary : undefined }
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
export interface ResolvedMessageBody { text: string; source: 'inline' | 'derived' | 'host' | 'summary'; unavailable?: string }

/** 一行台账消息 → 完整正文（读侧唯一入口）：自带正文的旧行原样给，新行按 digest 去宿主日志找。 */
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

// ── 最新返回消息（原 last-message.ts） ───────────────────────────────────────

/** 历史常量：旧行曾经按这个阈值决定「内联 / 落 reports 文件」，现在只用于读旧行与文档口径。 */
export const MAX_INLINE_BYTES = 64 * 1024
export const SUMMARY_CHARS = BODY_SUMMARY_CHARS
// task_status 默认展示的预览长度：再长的正文要用户显式 include=full 才给。
export const PREVIEW_CHARS = 1200

/** 台账 `last_message_json` 的读取形状（新行只有借条；旧行可能还带 text/path）。 */
const lastMessageSchema = z.looseObject({
  text: z.string().optional().catch(undefined), path: z.string().min(1).optional().catch(undefined), summary: z.string().optional().catch(undefined),
})
export type LastMessageRecord = z.input<typeof lastMessageSchema>

/** `captureLastMessage` 的产物：正文住在宿主会话日志里，台账只留这张借条。 */
const capturedSchema = z.looseObject({
  at: z.number(), stopReason: z.string().nullable(), source: z.string(), bytes: z.number(), chars: z.number(),
  digest: z.string(), summary: z.string(), stored: z.literal('host'), path: z.string().optional(),
})
export type CapturedLastMessage = z.infer<typeof capturedSchema>
/** 解析后的正文（读侧统一形状）。 */
export interface ResolvedLastMessage { text: string; source: 'inline' | 'file' | 'host' | 'summary'; unavailable?: string }
/** 正文冷读端口（`createBodySource` 的子集）。 */
export interface LastMessageBodyPort { lastAssistant?: (sessionId: string) => Promise<string | undefined> }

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
  text: z.unknown().optional(), stopReason: z.string().nullish().default(null), source: z.string().default('unknown'), now: z.custom<() => number>().default(() => Date.now),
})

/** 把一次结算的返回消息压成台账记录（纯函数，不写盘）；空消息返回 null。 */
export function captureLastMessage(options: z.input<typeof captureOptionsSchema> = {}): CapturedLastMessage | null {
  const { text: raw, stopReason, source, now } = captureOptionsSchema.parse(options)
  const body = messageText(raw)
  if (body === '') return null
  return {
    at: now(), stopReason, source, bytes: Buffer.byteLength(body, 'utf8'), chars: body.length,
    digest: bodyDigest(body), summary: summarizeText(body),
    // 正文住在宿主会话日志里（P1）：台账只留这张借条。
    stored: 'host',
  }
}

/** 旧行自带的正文（inline / reports 文件）；新行（只有借条）返回 null。 */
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

/** 同步读旧行（inline / file）：新行的 `stored === 'host'` 没有正文可读，这里退回摘要。 */
export function readLastMessage(record: LastMessageRecord | null | undefined): string {
  const legacy = legacyBody(record)
  if (legacy === null) return record?.summary ?? ''
  return legacy.failure === undefined ? legacy.body.text : `${legacy.body.text}\n${legacy.failure}`
}

/** 解析「最近返回」的正文（P1 读侧）：自带正文的老行直接给，新行去宿主会话日志冷读。 */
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

// ── 结构化失败记录（原 failure-record.ts） ───────────────────────────────────

const FAILURE_RECORD_VERSION = 1
const FAILURE_KINDS = ['denied', 'env', 'reported'] as const
const FAILURE_ACTIONS = ['escalate_sandbox', 'request_approval', 'inspect_acl_or_sandbox', 'wait_for_git_writer', 'fix_environment', 'report_only'] as const
const CATEGORY = /^[a-z][a-z0-9_]{0,63}$/

/** 记录来源：watcher 判定为 denied/env，子会话在 task_report.failure 里自报为 reported。 */
export type FailureKind = (typeof FAILURE_KINDS)[number]
/** 建议动作的取值域（与 child-tool-failure 的 FAILURE_ACTIONS 同集合）。 */
export type FailureAction = (typeof FAILURE_ACTIONS)[number]

const ACTION_TEXT: Readonly<Record<string, string>> = {
  escalate_sandbox: '升级沙箱后重试', request_approval: '请求审批', inspect_acl_or_sandbox: '检查 ACL/沙箱',
  wait_for_git_writer: '等 git 写者结束', fix_environment: '修环境', report_only: '仅上报',
}

/** 标识类字段：去空白与控制符、截断；空串按「没给」。 */
const textField = (max = 64) => z.unknown().transform(value => {
  const raw = text(value).replace(/[\u0000-\u001f\u007f\s]+/g, '').slice(0, max)
  return raw === '' ? undefined : raw
})

/**
 * 失败记录的 schema（唯一真源）：输出就是落库形状。
 * 越界取值按「没给」处理；至少一个有效信号才算一次失败。
 */
const failureSchema = z.object({
  version: z.literal(FAILURE_RECORD_VERSION).catch(FAILURE_RECORD_VERSION),
  kind: z.enum(FAILURE_KINDS).catch('reported'),
  tool: textField(64).optional(), code: textField(80).optional(),
  category: textField(64).pipe(z.string().regex(CATEGORY).optional()).catch(undefined),
  retryable: z.boolean().optional().catch(undefined),
  action: z.enum(FAILURE_ACTIONS).optional().catch(undefined),
  head: z.unknown().transform(value => {
    const raw = text(value).slice(0, TOOL_FAILURE_HEAD_MAX)
    return raw === '' ? undefined : raw
  }).optional(),
  observed_at: z.number().finite().optional().catch(undefined).transform(value => value !== undefined && value > 0 ? value : undefined),
  exit_code: z.number().finite().transform(value => Math.trunc(value)).optional().catch(undefined),
  sandbox_mode: textField(48).optional(),
}).refine(record => record.tool !== undefined || record.code !== undefined || record.category !== undefined
  || record.action !== undefined || record.head !== undefined || record.exit_code !== undefined, { error: 'no-signal' })

/** 归一化后的失败记录（`tasks.last_failure_json` 的稳定字段）。 */
export type FailureRecord = z.infer<typeof failureSchema>

const firstFinite = (...values: unknown[]): number | undefined =>
  values.find((value): value is number => typeof value === 'number' && Number.isFinite(value))
const firstText = (...values: unknown[]): string => values.map(text).find(raw => raw !== '') ?? ''

/** 归一化一条失败记录：至少有一个有效信号才返回记录，否则 null（调用方按「不能落库」处理）。 */
export function normalizeFailureRecord(input: unknown, { now = Date.now(), kind, observedAt }: {
  now?: number | null
  kind?: unknown
  observedAt?: unknown
} = {}): FailureRecord | null {
  const source = recordOf(input) ?? {}
  const parsed = failureSchema.safeParse({
    ...source,
    kind: text(kind) || text(source.kind),
    head: redactHomePath(firstText(source.head, source.message, source.evidence).replace(/\s+/g, ' ').trim()),
    observed_at: firstFinite(observedAt, source.observed_at, source.observedAt, Number.isFinite(now) ? now : undefined),
    exit_code: source.exit_code ?? source.exitCode,
    sandbox_mode: source.sandbox_mode ?? source.sandboxMode,
  })
  return parsed.success ? parsed.data : null
}

/** 从台账列读回：坏 JSON / 空对象 / 不可用结构一律 null，读取方不必各自兜底。 */
export function parseFailureRecord(value: unknown): FailureRecord | null {
  return normalizeFailureRecord(parseJsonValue(value), { now: null })
}

/** 给 task_status / task_detail 的只读文本（一行结论 + 一行证据）。 */
export function failureRecordLines(record: unknown, { prefix }: { prefix?: unknown } = {}): string[] {
  const source = recordOf(record)
  if (source === undefined) return []
  const tool = text(source.tool)
  const category = text(source.category)
  const code = text(source.code)
  const action = text(source.action)
  const label = category !== '' && code !== '' && code !== category ? `${category}（${code}）` : (category || code || 'unknown')
  const parts: string[] = []
  if (tool !== '') parts.push(tool)
  parts.push(label)
  if (typeof source.retryable === 'boolean') parts.push(source.retryable ? '可重试' : '不可重试')
  if (action !== '') parts.push(ACTION_TEXT[action] ?? action)
  const title = text(prefix) || (source.kind === 'env' ? '上次环境失败' : '上次工具失败')
  const lines = [`${title}：${parts.join('｜')}`]
  const head = text(source.head)
  if (head !== '') lines.push(`证据：${head}`)
  return lines
}

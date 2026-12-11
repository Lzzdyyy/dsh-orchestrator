// 结构化失败记录：把 watcher 的判定与子会话自报的失败归一成同一份只读快照。
//
// 为什么不直接存 classifyToolFailure 的 hit：`exitCode` / `sandboxMode` 是 watcher 的内部形态，
// 落库与工具回执需要稳定、可版本化的字段；也不接受模型随手编的自由对象（只认明确信号）。
// 入参（task_report.failure）与台账列（last_failure_json）都是边界：形状与取值域由下面的 schema 收窄。
import { z } from 'zod'
import { TOOL_FAILURE_HEAD_MAX, redactHomePath } from './child-tool-failure.ts'
import { parseJsonValue, recordOf, text } from '../../kernel/src/util.ts'

const FAILURE_RECORD_VERSION = 1
const FAILURE_KINDS = ['denied', 'env', 'reported'] as const
const FAILURE_ACTIONS = ['escalate_sandbox', 'request_approval', 'inspect_acl_or_sandbox', 'wait_for_git_writer', 'fix_environment', 'report_only'] as const
const CATEGORY = /^[a-z][a-z0-9_]{0,63}$/

/** 记录来源：watcher 判定为 denied/env，子会话在 task_report.failure 里自报为 reported。 */
export type FailureKind = (typeof FAILURE_KINDS)[number]

/** 建议动作的取值域（与 child-tool-failure 的 FAILURE_ACTIONS 同集合，这里只收已知值）。 */
export type FailureAction = (typeof FAILURE_ACTIONS)[number]

const ACTION_TEXT: Readonly<Record<string, string>> = {
  escalate_sandbox: '升级沙箱后重试',
  request_approval: '请求审批',
  inspect_acl_or_sandbox: '检查 ACL/沙箱',
  wait_for_git_writer: '等 git 写者结束',
  fix_environment: '修环境',
  report_only: '仅上报',
}

/** 标识类字段：去空白与控制符、截断；空串按「没给」。 */
const textField = (max = 64) => z.unknown().transform(value => {
  const raw = text(value).replace(/[\u0000-\u001f\u007f\s]+/g, '').slice(0, max)
  return raw === '' ? undefined : raw
})

/**
 * 失败记录的 schema（唯一真源）：输出就是落库形状。
 *
 * 越界取值（未知 kind/action、不合语法的 category、非有限数字、非布尔 retryable）按「没给」处理；
 * 至少一个有效信号（工具 / code / category / 动作 / 证据 / 退出码）才算一次失败。
 */
const failureSchema = z.object({
  version: z.literal(FAILURE_RECORD_VERSION).catch(FAILURE_RECORD_VERSION),
  kind: z.enum(FAILURE_KINDS).catch('reported'),
  tool: textField(64).optional(),
  code: textField(80).optional(),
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

/**
 * 归一化一条失败记录：至少有一个有效信号才返回记录，否则 null（调用方按「不能落库」处理）。
 */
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

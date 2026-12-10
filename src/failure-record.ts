// 结构化失败记录：把 watcher 的判定与子会话自报的失败归一成同一份只读快照。
//
// 为什么不直接存 classifyToolFailure 的 hit：`exitCode` / `sandboxMode` 是 watcher 的内部形态，
// 落库与工具回执需要稳定、可版本化的字段；也不接受模型随手编的自由对象（只认明确信号）。
import { TOOL_FAILURE_HEAD_MAX, redactHomePath } from './child-tool-failure.ts'
import { text } from './util.ts'

const FAILURE_RECORD_VERSION = 1

/** 记录来源：watcher 判定为 denied/env，子会话在 task_report.failure 里自报为 reported。 */
export type FailureKind = 'denied' | 'env' | 'reported'
const FAILURE_KINDS: readonly FailureKind[] = Object.freeze(['denied', 'env', 'reported'])

/** 建议动作的取值域（与 child-tool-failure 的 FAILURE_ACTIONS 同集合，这里只收已知值）。 */
export type FailureAction =
  | 'escalate_sandbox'
  | 'request_approval'
  | 'inspect_acl_or_sandbox'
  | 'wait_for_git_writer'
  | 'fix_environment'
  | 'report_only'

const FAILURE_ACTIONS = new Set<FailureAction>([
  'escalate_sandbox',
  'request_approval',
  'inspect_acl_or_sandbox',
  'wait_for_git_writer',
  'fix_environment',
  'report_only',
])

const ACTION_TEXT: Readonly<Record<FailureAction, string>> = Object.freeze({
  escalate_sandbox: '升级沙箱后重试',
  request_approval: '请求审批',
  inspect_acl_or_sandbox: '检查 ACL/沙箱',
  wait_for_git_writer: '等 git 写者结束',
  fix_environment: '修环境',
  report_only: '仅上报',
})

const CATEGORY = /^[a-z][a-z0-9_]{0,63}$/

/** 归一化后的失败记录（落 `tasks.last_failure_json` 的稳定字段）。 */
export interface FailureRecord {
  version: number
  kind: FailureKind
  tool?: string
  code?: string
  category?: string
  retryable?: boolean
  action?: FailureAction
  head?: string
  observed_at?: number
  exit_code?: number
  sandbox_mode?: string
  [key: string]: unknown
}

export interface NormalizeFailureOptions {
  now?: number | null
  kind?: unknown
  observedAt?: unknown
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const identifier = (value: unknown, max = 64): string => {
  const raw = text(value)
  return raw === '' ? '' : raw.replace(/[\u0000-\u001f\u007f\s]+/g, '').slice(0, max)
}

const firstFinite = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

const firstText = (...values: unknown[]): string => {
  for (const value of values) {
    const raw = text(value)
    if (raw !== '') return raw
  }
  return ''
}

/**
 * 归一化一条失败记录。
 *
 * 至少有一个有效信号才返回记录；否则 null（调用方按「不能落库」处理）。
 */
export function normalizeFailureRecord(input: unknown, { now = Date.now(), kind, observedAt }: NormalizeFailureOptions = {}): FailureRecord | null {
  const source = recordOf(input)
  if (source === undefined) return null

  const rawKind = text(kind) || text(source.kind)
  const resolvedKind: FailureKind = (FAILURE_KINDS as readonly string[]).includes(rawKind)
    ? rawKind as FailureKind
    : 'reported'
  const tool = identifier(source.tool, 64)
  const code = identifier(source.code, 80)
  const rawCategory = identifier(source.category, 64)
  const category = CATEGORY.test(rawCategory) ? rawCategory : ''
  const rawAction = text(source.action)
  const action = FAILURE_ACTIONS.has(rawAction as FailureAction) ? rawAction as FailureAction : ''
  const rawExit = source.exit_code ?? source.exitCode
  const exitCode = typeof rawExit === 'number' && Number.isFinite(rawExit) ? Math.trunc(rawExit) : undefined
  const retryable = typeof source.retryable === 'boolean' ? source.retryable : undefined
  const head = redactHomePath(firstText(source.head, source.message, source.evidence).replace(/\s+/g, ' ').trim())
    .slice(0, TOOL_FAILURE_HEAD_MAX)
  const at = firstFinite(observedAt, source.observed_at, source.observedAt, Number.isFinite(now) ? now : undefined)
  const sandboxMode = identifier(source.sandbox_mode ?? source.sandboxMode, 48)

  // 只有 retryable / version 之类的元数据不算「一次失败」：至少要有工具、code、category、证据或退出码。
  if (tool === '' && code === '' && category === '' && action === '' && head === '' && exitCode === undefined) {
    return null
  }

  const record: FailureRecord = { version: FAILURE_RECORD_VERSION, kind: resolvedKind }
  if (tool !== '') record.tool = tool
  if (code !== '') record.code = code
  if (category !== '') record.category = category
  if (retryable !== undefined) record.retryable = retryable
  if (action !== '') record.action = action
  if (head !== '') record.head = head
  if (at !== undefined && at > 0) record.observed_at = at
  if (exitCode !== undefined) record.exit_code = exitCode
  if (sandboxMode !== '') record.sandbox_mode = sandboxMode
  return record
}

/** 从台账列读回：坏 JSON / 空对象 / 不可用结构一律 null，读取方不必各自兜底。 */
export function parseFailureRecord(value: unknown): FailureRecord | null {
  if (value === null || value === undefined) return null
  try {
    const parsed: unknown = JSON.parse(String(value))
    const source = recordOf(parsed)
    return normalizeFailureRecord(parsed, {
      kind: source?.kind,
      observedAt: source?.observed_at,
      now: null,
    })
  } catch {
    return null
  }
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
  if (action !== '') parts.push(ACTION_TEXT[action as FailureAction] ?? action)

  const title = text(prefix) || (source.kind === 'env' ? '上次环境失败' : '上次工具失败')
  const lines = [`${title}：${parts.join('｜')}`]
  const head = text(source.head)
  if (head !== '') lines.push(`证据：${head}`)
  return lines
}

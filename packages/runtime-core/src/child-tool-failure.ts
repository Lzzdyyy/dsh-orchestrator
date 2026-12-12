// 子会话工具失败监听：观察宿主 `tools/result`，挑出「权限 / 沙箱 / 审批」与「环境」类失败，
// 按任务归属写日志，并把 denied 类按 10 分钟窗口去重后合并成一条通知给协调者。
//
// 为什么是 `tools/result`（而不是 session/event 或 tools/post-execute）：
//   - `session/event` 只有渲染后的正文（`[stderr]` 段混在 content 里），拿不到 `sandbox.denied` / `exitCode`；
//   - `tools/post-execute` 是 waterfall，可以改写/阻断结果——我们只想观察，不该介入子会话的自我纠错；
//   - `tools/result` 是 emit（监听器异常被吞并 warn，`dsh-tools/src/pipeline.ts:406-426`），给到 `exec.name` /
//     `exec.arguments` / `exec.agent.id` 与物化后的 `result.value`（pwsh：`exitCode` / `stderr.text` / `sandbox`）。
//   - 作用域：`scopeTarget` 只拦「打了别的 scope 标签」的监听器，未打标签一律放行
//     （`dsh-scope/src/index.ts:170-185`），本插件是根平面插件，所以能收到全部子会话的调用。
//
// 判定顺序（**不许**要求 `exitCode !== 0`：真实样本 `git add` 的 `.git/index.lock: Permission denied`
// 退出码就是 0——pwsh 渲染器只在 signal 非空或 exitCode !== 0 时才追加标记，
// 见 `dsh-tool-pwsh/src/render.ts:77-81`）：
//   1. `result.isError === true`：结构化 `error.info.code` 优先（`CODE_TABLE`：denied → env；中断与
//      工具自身失败丢弃）；没有 `error.info`（预设 guard 以字符串拒绝，`dsh-tools/src/index.ts:393-400`）才用正文兜底。
//   2. 成功形状：中断先行（timedOut / aborted / stopped / signal）→ `value.sandbox.denied` →
//      `value.sandbox.runnerFailed` → 仅 pwsh/bash 读 `value.stderr.text`，命中权限词即 denied。
//   3. 其余（包括「非零退出但没有任何权限/环境语义」：grep 无匹配、测试红）一律不算失败。
//
// 归属：`exec.agent.id` 就是子会话 id（`dsh-agent/src/types.ts:16-18`），交给 index 注入的
// `workerTaskOf`（派发映射 + 台账 session_id 兜底）归到任务；协调者自己的调用、包会话/普通 root 会话一律丢弃。
//
// 三档告警（与计划一致）：① 日志总是写（env 类只到这一档）；② 只有 denied 且任务还在 `followup` 状态集合
// 才走 notifier（10 分钟 `(taskId, tool, category)` 去重，被压住的留 `suppressed` 审计行）；
// ③ 台账只落「最近一次结构化快照」（denied/env 都写，不迁状态、不改活跃时间）。
// 盲区：外部子会话（codex/claude code/ACP/DSH SDK）的工具事件不在本进程，见 docs/LIMITATIONS.md。
//
// 结构：纯判定（`classifyToolFailure`：单源 code 表 + 文本证据 → 命中或 undefined）+ 薄壳
// （`createChildToolFailureWatcher`：归属、审计日志、去重表、通知与落库）。
// 宿主 `tools/result` 的 exec / result / value 三层是小结构，字段投影用 zod 收窄（只读本模块关心的字段）。
import { z } from 'zod'
import { isStatus, statusSet, type TaskStatus } from '../../kernel/src/status-facts.ts'
import { toolFailureNotice } from '../../kernel/src/copy.ts'
import { envMsOf, noticeIdentity } from './notify.ts'
import { asArray, errorMessage, recordOf, safeLogOf } from '../../kernel/src/util.ts'

/** 去重窗口（固定常量，不进配置面：它是降噪阈值，不是需要现场调参的策略）。 */
export const TOOL_FAILURE_DEDUPE_MS = 10 * 60_000

/** 去重窗口的生效值：生产恒为 {@link TOOL_FAILURE_DEDUPE_MS}，只有测试环境变量旁路（只调窗口、不改语义）。 */
export const toolFailureDedupeMs = (env: Record<string, string | undefined> = process.env): number => envMsOf(env.DSH_ORCH_TOOL_FAILURE_MS, TOOL_FAILURE_DEDUPE_MS)

/** 误报证据链要短：head 只留 240 字（日志与通知共用）。 */
export const TOOL_FAILURE_HEAD_MAX = 240

/** 文本通道只扫前 2000 字：命令失败的 stderr 前缀足够定位，再往后是堆栈噪声。 */
const TOOL_FAILURE_TEXT_SCAN_MAX = 2000

/** 去重表的软上限：超过就顺手清过期项，避免长跑进程无界增长。 */
const TOOL_FAILURE_SEEN_MAX = 500

/** 建议动作（zod 真源）：不是自动重试器，只表达下一步该怎么查。 */
export const FailureActionSchema = z.enum([
  'escalate_sandbox', 'request_approval', 'inspect_acl_or_sandbox', 'wait_for_git_writer', 'fix_environment', 'report_only',
])
export type FailureAction = z.infer<typeof FailureActionSchema>

export const FAILURE_ACTIONS = Object.freeze({
  ESCALATE_SANDBOX: 'escalate_sandbox', REQUEST_APPROVAL: 'request_approval', INSPECT_ACL: 'inspect_acl_or_sandbox',
  WAIT_FOR_GIT_WRITER: 'wait_for_git_writer', FIX_ENVIRONMENT: 'fix_environment', REPORT_ONLY: 'report_only',
} satisfies Record<string, FailureAction>)

/** code → 档位 / 类别 / 建议动作（zod 真源）：宿主结构化 code 与插件自造的 `SANDBOX_DENIED` 都在这里。 */
const CodeMetaSchema = z.object({
  /** denied = 通知档；env = 只写日志；interrupt = 中断，既不告警也不算失败。 */
  kind: z.enum(['denied', 'env', 'interrupt']), category: z.string(), action: FailureActionSchema,
  /** 插件自造的 code（不是宿主 `error.info.code`）：不进导出的 code 清单，结构化通道也不认它。 */
  host: z.literal(false).optional(),
})
type CodeMeta = z.infer<typeof CodeMetaSchema>

const CODE_TABLE: Readonly<Record<string, CodeMeta>> = {
  FS_SANDBOX_DENIED: { kind: 'denied', category: 'sandbox_denied', action: FAILURE_ACTIONS.ESCALATE_SANDBOX }, // fs 写/改被沙箱拒（dsh-fs-sandbox/src/index.ts:161、:175）
  APPROVAL_REJECTED: { kind: 'denied', category: 'approval_rejected', action: FAILURE_ACTIONS.REQUEST_APPROVAL }, // 用户拒绝审批（dsh-tools/src/error-codes.ts:12）
  APPROVAL_UNAVAILABLE: { kind: 'denied', category: 'approval_unavailable', action: FAILURE_ACTIONS.REQUEST_APPROVAL }, // 无人可审批（同上 :18）
  SANDBOX_ESCALATION_REJECTED: { kind: 'denied', category: 'escalation_rejected', action: FAILURE_ACTIONS.REPORT_ONLY }, // 沙箱升级被拒（dsh-sandbox/src/escalation.ts:250）
  SANDBOX_ESCALATION_UNAVAILABLE: { kind: 'denied', category: 'escalation_unavailable', action: FAILURE_ACTIONS.REPORT_ONLY }, // 沙箱升级没有审批通道（同上 :259）
  SANDBOX_DENIED: { kind: 'denied', category: 'sandbox_denied', action: FAILURE_ACTIONS.ESCALATE_SANDBOX, host: false }, // `value.sandbox.denied === true`
  // 环境类：命令根本没跑起来（沙箱后端/宿主准备失败、工具缺上下文）——只写日志，不打扰协调者。
  SANDBOX_UNAVAILABLE: { kind: 'env', category: 'environment', action: FAILURE_ACTIONS.FIX_ENVIRONMENT }, // 没有可用沙箱后端（dsh-sandbox/src/index.ts:141-158）
  SANDBOX_PREPARATION_FAILED: { kind: 'env', category: 'environment', action: FAILURE_ACTIONS.FIX_ENVIRONMENT }, // 宿主准备失败（同上 :170）
  SANDBOX_INVALID_TEMP_ROOT: { kind: 'env', category: 'environment', action: FAILURE_ACTIONS.FIX_ENVIRONMENT }, // 临时目录落在工作区内（同上 :170）
  SANDBOX_INVALID_ROOT: { kind: 'env', category: 'environment', action: FAILURE_ACTIONS.FIX_ENVIRONMENT }, // 根路径非法（dsh-sandbox/src/roots.ts:30）
  TOOL_CONTEXT_UNAVAILABLE: { kind: 'env', category: 'environment', action: FAILURE_ACTIONS.FIX_ENVIRONMENT }, // 工具缺上下文（dsh-tools/src/error-codes.ts:24）
  // 中断不是权限拒绝：调用被取消/中止时既不该告警、也不该算失败（dedupe 键里也不出现）。
  APPROVAL_CANCELLED: { kind: 'interrupt', category: 'interrupt', action: FAILURE_ACTIONS.REPORT_ONLY },
  SANDBOX_ESCALATION_CANCELLED: { kind: 'interrupt', category: 'interrupt', action: FAILURE_ACTIONS.REPORT_ONLY },
  ABORTED: { kind: 'interrupt', category: 'interrupt', action: FAILURE_ACTIONS.REPORT_ONLY },
}

// 导出的三张 code 清单都从单源表派生（只含宿主结构化 code，互不重叠）。
const hostCodesOf = (kind: CodeMeta['kind']): string[] =>
  Object.keys(CODE_TABLE).filter(code => CODE_TABLE[code]?.kind === kind && CODE_TABLE[code]?.host !== false)

// 权限 / 审批被拒：结构化 code 命中即 denied（通知档）。
export const DENIED_CODES = new Set<string>(hostCodesOf('denied'))
// 环境类：命令根本没跑起来——只写日志。
export const ENV_CODES = new Set<string>(hostCodesOf('env'))
// 中断不是权限拒绝。
export const INTERRUPT_CODES = new Set<string>(hostCodesOf('interrupt'))

/** 只有命令行工具才有「渲染正文里的 stderr」；文本通道限定在它们上面，避免 read/grep 的正文误命中。 */
const SHELL_TOOLS = new Set<string>(['pwsh', 'bash'])

/** 权限词只收强特征；`index.lock` 由下面的专用分类先判，避免把 ACL 与并发锁混成一种。 */
const PERMISSION_TEXT = /permission denied|access is denied|operation not permitted|\bEACCES\b|\bEPERM\b|拒绝访问|无权限|权限不足/i

/** 环境词：命令/依赖/路径不存在（中文 Windows 的「找不到路径」也在此列）。 */
const ENV_TEXT = /command not found|is not recognized as an internal or external command|\bENOENT\b|no such file or directory|找不到路径|无法识别/i

/** git index 锁相关证据：并发锁、共享冲突、ACL/受限令牌拒绝分开判断。 */
const GIT_INDEX_TEXT = /index\.lock/i
const GIT_LOCK_EXISTS_TEXT = /index\.lock[^\n]*(?:file exists|already exists)|(?:file exists|already exists)[^\n]*index\.lock/i
const GIT_LOCK_BUSY_TEXT = /index\.lock[^\n]*(?:being used by another process|sharing violation|\bEBUSY\b)|(?:being used by another process|sharing violation|\bEBUSY\b)[^\n]*index\.lock/i

/** 「index.lock + 并发锁证据」：File exists / 共享冲突是可等待的锁，不是 ACL 拒绝。 */
const gitLockText = (text: string): boolean =>
  GIT_INDEX_TEXT.test(text) && (GIT_LOCK_EXISTS_TEXT.test(text) || GIT_LOCK_BUSY_TEXT.test(text))

/** 一条工具失败判定（zod 真源；denied / env 两档）。 */
const ToolFailureHitSchema = z.object({
  kind: z.enum(['denied', 'env']), code: z.string(), category: z.string(), retryable: z.boolean(), action: FailureActionSchema,
  tool: z.string(),
  exitCode: z.number().optional(),
  sandboxMode: z.string().optional(),
  head: z.string(),
})
export type ToolFailureHit = z.infer<typeof ToolFailureHitSchema>

/** 失败归类结果（zod 真源；category 决定去重键与文案）。 */
const FailureMetaSchema = z.object({
  code: z.string().optional(),
  category: z.string(),
  retryable: z.boolean(),
  action: FailureActionSchema,
})
export type FailureMeta = z.infer<typeof FailureMetaSchema>

/** 家目录脱敏：`C:\Users\<名>` / `C:/Users/<名>` / `/Users/<名>` / `/home/<名>` → `~`（通知会进协调者上下文）。 */
const HOME_PATH = /(?:[A-Za-z]:[\\/]Users[\\/]|\/Users\/|\/home\/)[^\\/\s"'`]+/gi

export function redactHomePath(text: unknown): string {
  return typeof text === 'string' ? text.replace(HOME_PATH, '~') : ''
}

const textBlocksOf = (content: unknown): string => asArray(content).flatMap(block => {
  const record = recordOf(block)
  return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : []
}).join('\n')

/** 第一行匹配 `pattern`（缺省 = 任意非空行）的行；没有就空串。 */
const firstLine = (text: unknown, pattern?: RegExp): string =>
  String(text ?? '').split(/\r?\n/).map(line => line.trim())
    .find(line => line !== '' && (pattern === undefined || pattern.test(line))) ?? ''

/** 证据一行：折叠空白、脱敏 home、截 {@link TOOL_FAILURE_HEAD_MAX}（落库与展示同一口径）。 */
export const sanitizeHead = (value: unknown): string =>
  redactHomePath(String(value ?? '').replace(/\s+/g, ' ').trim()).slice(0, TOOL_FAILURE_HEAD_MAX)

/** 证据首行：命中正则的那一行 → 否则首个非空行。 */
export function failureHead(text: unknown, pattern: RegExp): string {
  return sanitizeHead(firstLine(text, pattern) || firstLine(text))
}

/**
 * 文本证据 → denied 子类（同构元数据表，按顺序命中；最后一条兜底）。
 *
 * 关键区分：`index.lock` 出现 `File exists`/共享冲突是并发锁（可等待/确认后清理）；
 * 同一路径出现 `Permission denied` 更常见于 ACL / 受限令牌，盲目重试或删锁都不解决问题。
 */
const DENIED_TEXT_RULES: ReadonlyArray<{ test: (text: string) => boolean, code?: string, category: string, retryable: boolean, action: FailureAction }> = [
  { test: gitLockText, code: 'GIT_INDEX_LOCKED', category: 'git_index_locked', retryable: true, action: FAILURE_ACTIONS.WAIT_FOR_GIT_WRITER },
  { test: text => GIT_INDEX_TEXT.test(text) && PERMISSION_TEXT.test(text), category: 'git_index_write_denied', retryable: false, action: FAILURE_ACTIONS.INSPECT_ACL },
  { test: text => PERMISSION_TEXT.test(text), category: 'filesystem_permission_denied', retryable: false, action: FAILURE_ACTIONS.INSPECT_ACL },
]
const UNKNOWN_DENIED: FailureMeta = { category: 'unknown_denied', retryable: false, action: FAILURE_ACTIONS.REPORT_ONLY }

function deniedMeta(code: string | undefined, text: string): FailureMeta {
  const known = code === undefined ? undefined : CODE_TABLE[code]
  if (known !== undefined) return { category: known.category, retryable: false, action: known.action }
  return DENIED_TEXT_RULES.find(rule => rule.test(text)) ?? UNKNOWN_DENIED
}

const hitOf = (kind: 'denied' | 'env', { code, tool, text, exitCode, sandboxMode }: {
  code?: string, tool: string, text: string, exitCode?: number, sandboxMode?: string
}): ToolFailureHit => {
  const meta: FailureMeta = kind === 'env'
    ? { category: 'environment', retryable: false, action: FAILURE_ACTIONS.FIX_ENVIRONMENT }
    : deniedMeta(code, text)
  const pattern = kind === 'env' ? ENV_TEXT : meta.category.startsWith('git_index_') ? GIT_INDEX_TEXT : PERMISSION_TEXT
  return ToolFailureHitSchema.parse({
    kind, code: meta.code ?? code ?? '', category: meta.category, retryable: meta.retryable, action: meta.action, tool,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(sandboxMode === undefined ? {} : { sandboxMode }),
    head: failureHead(text, pattern),
  })
}

// 宿主 `tools/result` 的三层投影（zod 真源）：只读本模块关心的字段，缺/脏值按「没有」处理。
const TrueFlag = z.literal(true).optional().catch(undefined)
const ExecSchema = z.looseObject({
  name: z.unknown().optional(),
  agent: z.looseObject({ id: z.unknown().optional() }).optional().catch(undefined),
})
const ValueSchema = z.looseObject({
  timedOut: TrueFlag,
  aborted: TrueFlag,
  stopped: z.unknown().optional(),
  signal: z.unknown().optional(),
  stderr: z.looseObject({ text: z.unknown().optional() }).optional().catch(undefined),
  sandbox: z.looseObject({ denied: TrueFlag, runnerFailed: TrueFlag, mode: z.string().optional().catch(undefined) })
    .optional().catch(undefined),
  exitCode: z.number().optional().catch(undefined),
})
const ResultSchema = z.looseObject({
  isError: TrueFlag,
  error: z.looseObject({ info: z.looseObject({ code: z.unknown().optional() }).optional().catch(undefined) })
    .optional().catch(undefined),
  content: z.unknown().optional(),
  value: z.unknown().optional(),
})
const TextField = z.string().catch('')

/**
 * 判定一次工具调用是否属于「权限 / 环境」失败。
 *
 * 返回命中形状，或 undefined（不是本功能范围）。
 */
export function classifyToolFailure(exec: unknown, result: unknown): ToolFailureHit | undefined {
  const tool = TextField.parse(ExecSchema.catch({}).parse(exec).name)
  if (tool === '') return undefined
  const row = ResultSchema.catch({}).parse(result)
  const contentText = (): string => textBlocksOf(row.content).slice(0, TOOL_FAILURE_TEXT_SCAN_MAX)

  if (row.isError === true) {
    const code = z.string().safeParse(recordOf(recordOf(row.error)?.info)?.code)
    if (code.success) {
      // 结构化身份优先：denied / env 命中；中断与工具自身失败（FS_NOT_FOUND / SEARCH_FAILED / WEB_* …）丢弃。
      const known = CODE_TABLE[code.data]
      return known === undefined || known.host === false || known.kind === 'interrupt' ? undefined : hitOf(known.kind, { code: code.data, tool, text: contentText() })
    }
    // 没有结构化身份（guard 以字符串拒绝等）：只能看正文。
    const text = contentText()
    if (PERMISSION_TEXT.test(text) || gitLockText(text)) return hitOf('denied', { code: 'GUARD_TEXT_DENIED', tool, text })
    return ENV_TEXT.test(text) ? hitOf('env', { code: 'TOOL_TEXT_ENV', tool, text }) : undefined
  }
  // 成功形状（isError 假值）：命令跑了、可能非零退出——样本 A / B 都在这里。
  const value = ValueSchema.catch({}).parse(row.value)
  if (recordOf(row.value) === undefined) return undefined
  // 被取消 / 超时 / 被外部停止：Windows 强杀也落 exit 1（dsh-tool-pwsh/src/index.ts:130），不算失败。
  if (value.timedOut === true || value.aborted === true || value.stopped !== undefined) return undefined
  if (value.signal !== null && value.signal !== undefined) return undefined
  const text = TextField.parse(recordOf(value.stderr)?.text).slice(0, TOOL_FAILURE_TEXT_SCAN_MAX)
  const shell = { tool, text, exitCode: value.exitCode, sandboxMode: value.sandbox?.mode }
  // 宿主自己认账的 denied（样本 A）——比文本更可信；runner 起不来 = 命令没跑，是沙箱问题（env 档，只写日志）。
  if (value.sandbox?.denied === true) return hitOf('denied', { ...shell, code: 'SANDBOX_DENIED' })
  if (value.sandbox?.runnerFailed === true) return hitOf('env', { ...shell, code: 'SANDBOX_RUNNER_FAILED' })
  // 文本兜底（样本 B：无沙箱标记、退出码 0，只有 stderr 认得出来）。**不看退出码。**
  if (!SHELL_TOOLS.has(tool) || text === '') return undefined
  if (PERMISSION_TEXT.test(text) || gitLockText(text)) return hitOf('denied', { ...shell, code: 'COMMAND_PERMISSION_DENIED' })
  return ENV_TEXT.test(text) ? hitOf('env', { ...shell, code: 'COMMAND_ENV_FAILED' }) : undefined
}

/** 只有这些状态的任务才值得打断协调者（终态任务的迟到事件只写日志）。 */
const FOLLOWUP_STATUSES: Set<TaskStatus> = statusSet('followup')

/** 通知器端口（用 `summary` 合并上报，与看门狗同一调用形状）。 */
export interface SummaryNotifier {
  summary?: (items: Record<string, unknown>[], text: string, target?: string) => unknown
  push?: (item: Record<string, unknown>) => unknown
}

/** 日志端口。 */
export interface WatcherLogger {
  log?: (event: string, fields?: Record<string, unknown>) => void
}

export interface ChildToolFailureWatcherOptions {
  logger?: WatcherLogger
  notifier?: SummaryNotifier
  taskOfAgent?: (agentId: string) => unknown
  coordinatorId?: () => string | undefined
  coordinatorIds?: () => string[]
  labelFor?: (task: unknown) => string
  recordFailure?: (task: unknown, hit: ToolFailureHit) => unknown
  now?: () => number
  dedupeMs?: number
  maxSeen?: number
  onWarn?: (message: string) => void
}

/** 子会话工具失败监听器。 */
export interface ChildToolFailureWatcher {
  handle: (exec: unknown, result: unknown) => ToolFailureHit | undefined
  size: () => number
  reset: () => void
  settings: { dedupeMs: number; maxSeen: number }
}

export function createChildToolFailureWatcher({
  logger, notifier, taskOfAgent, coordinatorId, coordinatorIds, labelFor, recordFailure,
  now = Date.now, dedupeMs = toolFailureDedupeMs(), maxSeen = TOOL_FAILURE_SEEN_MAX, onWarn = () => {},
}: ChildToolFailureWatcherOptions = {}): ChildToolFailureWatcher {
  const log = safeLogOf(logger)
  // 去重表：`taskId\0tool\0category` → { at, suppressed }。只在内存（进程重启后允许再报一次，与看门狗同口径）。
  const seen = new Map<string, { at: number; suppressed: number }>()

  // 协调者名单（任一口径给到都算）：名单里的会话是**协调者**，它们自己的工具失败不进编排面。
  const coordinatorSet = (): Set<string> => {
    const out = new Set<string>()
    const add = (id: unknown): void => { if (typeof id === 'string' && id !== '') out.add(id) }
    try { for (const id of coordinatorIds?.() ?? []) add(id) } catch { /* 读不到按空名单 */ }
    try { add(coordinatorId?.()) } catch { /* 同上 */ }
    return out
  }

  const notify = (task: unknown, hit: ToolFailureHit): void => {
    if (typeof notifier?.summary !== 'function') return
    const taskRecord = recordOf(task) ?? {}
    const label = typeof labelFor === 'function' ? labelFor(task) : String(taskRecord.title ?? '任务')
    const text = toolFailureNotice({
      label, ref: typeof taskRecord.ref === 'string' ? taskRecord.ref : '', tool: hit.tool, code: hit.code,
      mode: hit.sandboxMode, head: hit.head, category: hit.category, retryable: hit.retryable, action: hit.action,
    })
    try {
      // system:true 让 index 的 send 接受「没有子会话 sender」的系统通知（与看门狗/启动对账一致）。
      const outcome = notifier.summary([{ ...noticeIdentity(task, label), status: 'failed', system: true }], text)
      const report = (value: unknown): void => {
        if (recordOf(value)?.delivered === true) return
        log('subagent.tool.failure.notify.skipped', { taskId: taskRecord.id, detail: { tool: hit.tool, code: hit.code, reason: recordOf(value)?.reason ?? null } })
      }
      void Promise.resolve(outcome).then(report, error => report({ delivered: false, reason: errorMessage(error) }))
    } catch (error) { onWarn(`dsh-orchestrator: 子会话工具失败通知失败：${errorMessage(error)}`) }
  }

  // 持久化失败只留日志：观察者绝不能因为台账写不进去就吞掉判定/通知。
  const persist = (task: unknown, hit: ToolFailureHit): void => {
    if (typeof recordFailure !== 'function') return
    try { recordFailure(task, hit) } catch (error) {
      log('subagent.tool.failure.persist.failed', { taskId: recordOf(task)?.id, detail: { tool: hit.tool, code: hit.code, reason: errorMessage(error) } })
      try { onWarn(`dsh-orchestrator: 子会话工具失败落库失败（已跳过）：${errorMessage(error)}`) } catch { /* 告警失败也不外溢 */ }
    }
  }

  /**
   * 处理一条 `tools/result`。返回判定结果（空 = 不在范围内），供测试与排障用。
   * 任何内部异常都只 warn 一次并吞掉：观察者绝不能反过来打断工具链路。
   */
  const handle = (exec: unknown, result: unknown): ToolFailureHit | undefined => {
    try {
      const agentId = TextField.parse(ExecSchema.catch({}).parse(exec).agent?.id)
      if (agentId === '' || coordinatorSet().has(agentId)) return undefined
      const task = typeof taskOfAgent === 'function' ? taskOfAgent(agentId) : undefined
      const taskRecord = recordOf(task)
      if (taskRecord === undefined) return undefined
      const hit = classifyToolFailure(exec, result)
      if (hit === undefined) return undefined

      log('subagent.tool.failure', {
        taskId: taskRecord.id, sessionId: agentId,
        detail: {
          tool: hit.tool, kind: hit.kind, code: hit.code, category: hit.category, retryable: hit.retryable, action: hit.action,
          exitCode: hit.exitCode ?? null, sandboxMode: hit.sandboxMode ?? null, taskStatus: taskRecord.status ?? null, head: hit.head,
        },
      })
      // denied 与 env 都落最近一次快照；与通知/去重解耦。
      persist(task, hit)
      // 档 2 只给 denied，且只给还在等人/还在跑的任务：env 类与终态迟到事件都停在档 1。
      if (hit.kind !== 'denied' || !isStatus(taskRecord.status) || !FOLLOWUP_STATUSES.has(taskRecord.status)) return hit
      const at = now()
      const key = `${String(taskRecord.id)}\u0000${hit.tool}\u0000${hit.category}`
      const previous = seen.get(key)
      if (previous !== undefined && at - previous.at < dedupeMs) {
        previous.suppressed += 1
        log('subagent.tool.failure.suppressed', {
          taskId: taskRecord.id, sessionId: agentId,
          detail: { tool: hit.tool, code: hit.code, category: hit.category, repeat: previous.suppressed },
        })
        return hit
      }
      seen.set(key, { at, suppressed: 0 })
      // 超过软上限就顺手清过期项，避免长跑进程无界增长。
      if (seen.size > maxSeen) for (const [entryKey, entry] of seen) if (at - entry.at >= dedupeMs) seen.delete(entryKey)
      notify(task, hit)
      return hit
    } catch (error) {
      try { onWarn(`dsh-orchestrator: 子会话工具失败判定出错（已跳过）：${errorMessage(error)}`) } catch { /* 告警失败也不能外溢 */ }
      return undefined
    }
  }

  return {
    handle,
    /** 去重表大小（测试/排障用）。 */
    size: () => seen.size,
    reset: () => seen.clear(),
    settings: { dedupeMs, maxSeen },
  }
}

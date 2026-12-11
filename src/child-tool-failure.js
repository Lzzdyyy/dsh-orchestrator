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
//   1. `result.isError === true`：结构化 `error.info.code` 优先（denied → env → 中断/无关丢弃）；
//      没有 `error.info`（预设 guard 以字符串拒绝，`dsh-tools/src/index.ts:393-400`）才用 content 文本兜底。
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
import { statusSet } from './status-facts.js'
import { toolFailureNotice } from './copy.js'
import { noticeIdentity } from './notify.js'

/** 去重窗口（固定常量，不进配置面：它是降噪阈值，不是需要现场调参的策略）。 */
export const TOOL_FAILURE_DEDUPE_MS = 10 * 60_000

/** 去重窗口的生效值：生产恒为 {@link TOOL_FAILURE_DEDUPE_MS}，只有测试环境变量旁路（只调窗口、不改语义）。 */
export function toolFailureDedupeMs(env = process.env) {
  const raw = Number(env?.DSH_ORCH_TOOL_FAILURE_MS)
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : TOOL_FAILURE_DEDUPE_MS
}

/** 误报证据链要短：head 只留 240 字（日志与通知共用）。 */
export const TOOL_FAILURE_HEAD_MAX = 240

/** 文本通道只扫前 2000 字：命令失败的 stderr 前缀足够定位，再往后是堆栈噪声。 */
const TOOL_FAILURE_TEXT_SCAN_MAX = 2000

/** 去重表的软上限：超过就顺手清过期项，避免长跑进程无界增长。 */
const TOOL_FAILURE_SEEN_MAX = 500
const SANDBOX_PREPARATION_FAILED = 'SANDBOX_PREPARATION_FAILED'

// 权限 / 审批被拒：结构化 code 命中即 denied（通知档）。
export const DENIED_CODES = new Set([
  'FS_SANDBOX_DENIED',          // fs 写/改被沙箱拒（dsh-fs-sandbox/src/index.ts:161、:175）
  'APPROVAL_REJECTED',          // 用户拒绝审批（dsh-tools/src/error-codes.ts:12）
  'APPROVAL_UNAVAILABLE',       // 无人可审批（同上 :18）
  'SANDBOX_ESCALATION_REJECTED',   // 沙箱升级被拒（dsh-sandbox/src/escalation.ts:250）
  'SANDBOX_ESCALATION_UNAVAILABLE', // 沙箱升级没有审批通道（同上 :259）
])

// 环境类：命令根本没跑起来（沙箱后端/宿主准备失败、工具缺上下文）——只写日志，不打扰协调者。
export const ENV_CODES = new Set([
  'SANDBOX_UNAVAILABLE',            // 没有可用沙箱后端，拒绝无隔离执行（dsh-sandbox/src/index.ts:141-158）
  SANDBOX_PREPARATION_FAILED,       // 宿主准备失败（同上 :170）
  'SANDBOX_INVALID_TEMP_ROOT',      // 临时目录落在工作区内（同上 :170）
  'SANDBOX_INVALID_ROOT',           // 根路径非法（dsh-sandbox/src/roots.ts:30）
  'TOOL_CONTEXT_UNAVAILABLE',       // 工具缺上下文（agent/session/服务）（dsh-tools/src/error-codes.ts:24）
])

// 中断不是权限拒绝：调用被取消/中止时既不该告警、也不该算失败（dedupe 键里也不出现）。
export const INTERRUPT_CODES = new Set(['APPROVAL_CANCELLED', 'SANDBOX_ESCALATION_CANCELLED', 'ABORTED'])

/** 只有命令行工具才有「渲染正文里的 stderr」；文本通道限定在它们上面，避免 read/grep 的正文误命中。 */
const SHELL_TOOLS = new Set(['pwsh', 'bash'])

/** 权限词只收强特征；`index.lock` 由下面的专用分类先判，避免把 ACL 与并发锁混成一种。 */
const PERMISSION_TEXT = /permission denied|access is denied|operation not permitted|\bEACCES\b|\bEPERM\b|拒绝访问|无权限|权限不足/i

/** 环境词：命令/依赖/路径不存在（中文 Windows 的「找不到路径」也在此列）。 */
const ENV_TEXT = /command not found|is not recognized as an internal or external command|\bENOENT\b|no such file or directory|找不到路径|无法识别/i
const WORKSPACE_ACL_GRANT_FAILED = 'WORKSPACE_ACL_GRANT_FAILED'
const WORKSPACE_ACL_TEXT = /(SetNamedSecurityInfoW failed \(Win32 \d+\): grantWrite\([^\r\n]+\)\. The command did not run)[.;]/i
const TEMP_ACL_STEP = /sandbox-local: windows-acl temp grant materialization failed(?: and its cleanup also failed)?:/i

/** git index 锁相关证据：并发锁、共享冲突、ACL/受限令牌拒绝分开判断。 */
const GIT_INDEX_TEXT = /index\.lock/i
const GIT_LOCK_EXISTS_TEXT = /index\.lock[^\n]*(?:file exists|already exists)|(?:file exists|already exists)[^\n]*index\.lock/i
const GIT_LOCK_BUSY_TEXT = /index\.lock[^\n]*(?:being used by another process|sharing violation|\bEBUSY\b)|(?:being used by another process|sharing violation|\bEBUSY\b)[^\n]*index\.lock/i

/** 给协调者/日志用的建议动作；不是自动重试器，只表达下一步该怎么查。 */
export const FAILURE_ACTIONS = Object.freeze({
  ESCALATE_SANDBOX: 'escalate_sandbox',
  REQUEST_APPROVAL: 'request_approval',
  INSPECT_ACL: 'inspect_acl_or_sandbox',
  WAIT_FOR_GIT_WRITER: 'wait_for_git_writer',
  FIX_ENVIRONMENT: 'fix_environment',
  REPORT_ONLY: 'report_only',
})

/** 家目录脱敏：`C:\Users\<名>` / `C:/Users/<名>` / `/Users/<名>` / `/home/<名>` → `~`（通知会进协调者上下文）。 */
const HOME_PATH = /(?:[A-Za-z]:[\\/]Users[\\/]|\/Users\/|\/home\/)[^\\/\s"'`]+/gi

export function redactHomePath(text) {
  return typeof text === 'string' ? text.replace(HOME_PATH, '~') : ''
}

const textBlocksOf = content => {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

const firstMatchingLine = (text, pattern) => {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '' && pattern.test(trimmed)) return trimmed
  }
  return undefined
}

const firstNonEmptyLine = text => {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/** 证据首行：命中正则的那一行 → 否则首个非空行；折叠空白、脱敏、截 {@link TOOL_FAILURE_HEAD_MAX}。 */
export function failureHead(text, pattern) {
  const line = firstMatchingLine(text, pattern) ?? firstNonEmptyLine(text)
  return redactHomePath(line.replace(/\s+/g, ' ').trim()).slice(0, TOOL_FAILURE_HEAD_MAX)
}

/** 外层准备失败与底层工作区授权失败是同一宿主结果，不是两个命令。 */
export function workspaceAclFailure(code, tool, text) {
  const match = WORKSPACE_ACL_TEXT.exec(text)
  if (TEMP_ACL_STEP.test(text)) return undefined
  if (code !== WORKSPACE_ACL_GRANT_FAILED
    && !(SHELL_TOOLS.has(tool) && (code == null || code === '' || code === SANDBOX_PREPARATION_FAILED)
      && match !== null)) return undefined
  return {
    code: WORKSPACE_ACL_GRANT_FAILED,
    ...(code === SANDBOX_PREPARATION_FAILED ? { hostCode: code } : {}),
    category: 'environment',
    retryable: false,
    action: FAILURE_ACTIONS.INSPECT_ACL,
    processStarted: false,
    head: match === null ? failureHead(text, WORKSPACE_ACL_TEXT) : failureHead(`${match[1]}.`, WORKSPACE_ACL_TEXT),
  }
}

export function failureCallId(value) {
  return typeof value === 'string' && value.length <= 256 && /^[^\s\u0000-\u001f\u007f]+$/.test(value) ? value : undefined
}

const exitCodeOf = value => (typeof value?.exitCode === 'number' ? value.exitCode : undefined)
const sandboxModeOf = value => (typeof value?.sandbox?.mode === 'string' ? value.sandbox.mode : undefined)

/**
 * 把一次 denied/env 命中细化为可编排的类别。
 *
 * 关键区分：`index.lock` 出现 `File exists`/共享冲突是并发锁（可等待/确认后清理）；
 * 同一路径出现 `Permission denied` 更常见于 ACL / 受限令牌，盲目重试或删锁都不解决问题。
 */
function failureMeta({ code, text }) {
  if (code === 'FS_SANDBOX_DENIED' || code === 'SANDBOX_DENIED') {
    return { category: 'sandbox_denied', retryable: false, action: FAILURE_ACTIONS.ESCALATE_SANDBOX }
  }
  if (code === 'APPROVAL_REJECTED' || code === 'APPROVAL_UNAVAILABLE') {
    return { category: code === 'APPROVAL_REJECTED' ? 'approval_rejected' : 'approval_unavailable', retryable: false, action: FAILURE_ACTIONS.REQUEST_APPROVAL }
  }
  if (code === 'SANDBOX_ESCALATION_REJECTED' || code === 'SANDBOX_ESCALATION_UNAVAILABLE') {
    return {
      category: code === 'SANDBOX_ESCALATION_REJECTED' ? 'escalation_rejected' : 'escalation_unavailable',
      retryable: false,
      action: FAILURE_ACTIONS.REPORT_ONLY,
    }
  }
  if (code === 'TOOL_TEXT_ENV' || code === 'COMMAND_ENV_FAILED' || ENV_CODES.has(code) || code === 'SANDBOX_RUNNER_FAILED') {
    return { category: 'environment', retryable: false, action: FAILURE_ACTIONS.FIX_ENVIRONMENT }
  }
  if (GIT_INDEX_TEXT.test(text)) {
    if (GIT_LOCK_EXISTS_TEXT.test(text) || GIT_LOCK_BUSY_TEXT.test(text)) {
      return {
        code: 'GIT_INDEX_LOCKED',
        category: 'git_index_locked',
        retryable: true,
        action: FAILURE_ACTIONS.WAIT_FOR_GIT_WRITER,
      }
    }
    if (PERMISSION_TEXT.test(text)) {
      return { category: 'git_index_write_denied', retryable: false, action: FAILURE_ACTIONS.INSPECT_ACL }
    }
  }
  if (PERMISSION_TEXT.test(text)) {
    return { category: 'filesystem_permission_denied', retryable: false, action: FAILURE_ACTIONS.INSPECT_ACL }
  }
  return { category: 'unknown_denied', retryable: false, action: FAILURE_ACTIONS.REPORT_ONLY }
}

const deniedHit = ({ code, tool, text, exitCode, sandboxMode }) => {
  const meta = failureMeta({ code, text })
  const pattern = meta.category.startsWith('git_index_') ? GIT_INDEX_TEXT : PERMISSION_TEXT
  return {
    kind: 'denied',
    code: meta.code ?? code,
    category: meta.category,
    retryable: meta.retryable,
    action: meta.action,
    tool,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(sandboxMode === undefined ? {} : { sandboxMode }),
    head: failureHead(text, pattern),
  }
}

const envHit = ({ code, tool, text, exitCode, sandboxMode }) => ({
  kind: 'env',
  code,
  category: 'environment',
  retryable: false,
  action: FAILURE_ACTIONS.FIX_ENVIRONMENT,
  tool,
  ...(exitCode === undefined ? {} : { exitCode }),
  ...(sandboxMode === undefined ? {} : { sandboxMode }),
  head: code === SANDBOX_PREPARATION_FAILED && TEMP_ACL_STEP.test(text)
    ? failureHead(text.split(/(?<=The command did not run);/i, 1)[0], TEMP_ACL_STEP)
    : failureHead(text, ENV_TEXT),
})

/**
 * 判定一次工具调用是否属于「权限 / 环境」失败。
 *
 * @returns `{ kind:'denied'|'env', code, category, retryable, action, tool, exitCode?, sandboxMode?, head, processStarted?, hostCode?, callId? }`，或 `undefined`
 */
export function classifyToolFailure(exec, result) {
  const tool = typeof exec?.name === 'string' ? exec.name : ''
  if (tool === '') return undefined

  if (result?.isError === true) {
    const code = typeof result?.error?.info?.code === 'string' ? result.error.info.code : undefined
    const content = textBlocksOf(result.content).slice(0, TOOL_FAILURE_TEXT_SCAN_MAX)
    const message = typeof result.error?.message === 'string' ? result.error.message.slice(0, TOOL_FAILURE_TEXT_SCAN_MAX) : ''
    const acl = workspaceAclFailure(code, tool, [message, content].filter(Boolean).join('\n'))
    if (acl !== undefined) {
      const callId = failureCallId(exec.callId)
      return { kind: 'env', tool, ...acl, ...(callId === undefined ? {} : { callId }) }
    }
    if (code !== undefined) {
      if (INTERRUPT_CODES.has(code)) return undefined
      if (DENIED_CODES.has(code)) {
        return deniedHit({ code, tool, text: content })
      }
      if (ENV_CODES.has(code)) {
        return envHit({ code, tool, text: content || message })
      }
      // FS_NOT_FOUND / SEARCH_FAILED / FS_NOT_TEXT / WEB_* …：工具自身失败，不是权限/环境问题。
      return undefined
    }
    // 没有结构化身份（guard 以字符串拒绝等）：只能看正文。
    const text = content
    if (PERMISSION_TEXT.test(text) || (GIT_INDEX_TEXT.test(text) && (GIT_LOCK_EXISTS_TEXT.test(text) || GIT_LOCK_BUSY_TEXT.test(text)))) {
      return deniedHit({ code: 'GUARD_TEXT_DENIED', tool, text })
    }
    if (ENV_TEXT.test(text)) return envHit({ code: 'TOOL_TEXT_ENV', tool, text })
    return undefined
  }

  // 成功形状（isError 假值）：命令跑了、可能非零退出——样本 A / B 都在这里。
  const value = result?.value
  if (value === null || typeof value !== 'object') return undefined
  // 被取消 / 超时 / 被外部停止：Windows 强杀也落 exit 1（dsh-tool-pwsh/src/index.ts:130），不算失败。
  if (value.timedOut === true || value.aborted === true) return undefined
  if (value.stopped !== undefined) return undefined
  if (value.signal !== null && value.signal !== undefined) return undefined

  const stderr = typeof value?.stderr?.text === 'string' ? value.stderr.text.slice(0, TOOL_FAILURE_TEXT_SCAN_MAX) : ''

  // 宿主自己认账的 denied（样本 A）——比文本更可信。
  if (value.sandbox?.denied === true) {
    return deniedHit({
      code: 'SANDBOX_DENIED',
      tool,
      text: stderr,
      exitCode: exitCodeOf(value),
      sandboxMode: sandboxModeOf(value),
    })
  }
  // runner 起不来 = 命令没跑，是沙箱问题（env 档，只写日志）。
  if (value.sandbox?.runnerFailed === true) {
    return envHit({
      code: 'SANDBOX_RUNNER_FAILED',
      tool,
      text: stderr,
      exitCode: exitCodeOf(value),
      sandboxMode: sandboxModeOf(value),
    })
  }
  if (!SHELL_TOOLS.has(tool) || stderr === '') return undefined
  // 文本兜底（样本 B：无沙箱标记、退出码 0，只有 stderr 认得出来）。**不看退出码。**
  if (PERMISSION_TEXT.test(stderr) || (GIT_INDEX_TEXT.test(stderr) && (GIT_LOCK_EXISTS_TEXT.test(stderr) || GIT_LOCK_BUSY_TEXT.test(stderr)))) {
    return deniedHit({
      code: 'COMMAND_PERMISSION_DENIED',
      tool,
      text: stderr,
      exitCode: exitCodeOf(value),
      sandboxMode: sandboxModeOf(value),
    })
  }
  if (ENV_TEXT.test(stderr)) {
    return envHit({
      code: 'COMMAND_ENV_FAILED',
      tool,
      text: stderr,
      exitCode: exitCodeOf(value),
      sandboxMode: sandboxModeOf(value),
    })
  }
  return undefined
}

const isThenable = value => value !== null && typeof value?.then === 'function'

/** 只有这些状态的任务才值得打断协调者（终态任务的迟到事件只写日志）。 */
const FOLLOWUP_STATUSES = statusSet('followup')

/**
 * @param {object} options
 * @param {object} [options.logger] 结构化日志（`src/log.js`）
 * @param {object} [options.notifier] 通知器（用 `summary` 合并上报，与看门狗同一调用形状）
 * @param {(agentId:string)=>object|undefined} [options.taskOfAgent] 子会话 id → 任务（index 注入 `workerTaskOf`）
 * @param {()=>string|undefined} [options.coordinatorId] 兼容旧装配：单个协调者会话 id（排除它自身的调用）
 * @param {()=>string[]} [options.coordinatorIds] 0.36.0 多协调者：协调者名单（排除其中**每个**成员的调用）
 * @param {(task:object)=>string} [options.labelFor] 任务显示名
 * @param {(task:object, hit:object)=>void} [options.recordFailure] 持久化最近一次失败（index 注入台账 setter）
 * @param {()=>number} [options.now] 时钟（测试注入）
 * @param {number} [options.dedupeMs] 去重窗口（默认 {@link toolFailureDedupeMs}）
 * @param {number} [options.maxSeen] 去重表软上限
 * @param {(message:string)=>void} [options.onWarn] 告警出口
 */
export function createChildToolFailureWatcher({
  logger,
  notifier,
  taskOfAgent,
  coordinatorId,
  coordinatorIds,
  labelFor,
  recordFailure,
  now = Date.now,
  dedupeMs = toolFailureDedupeMs(),
  maxSeen = TOOL_FAILURE_SEEN_MAX,
  onWarn = () => {},
} = {}) {
  // 协调者名单（任一口径给到都算）：名单里的会话是**协调者**，它们自己的工具失败不进编排面。
  const coordinatorSet = () => {
    const out = new Set()
    if (typeof coordinatorIds === 'function') {
      try {
        for (const id of coordinatorIds() ?? []) if (typeof id === 'string' && id !== '') out.add(id)
      } catch { /* 读不到按空名单 */ }
    }
    if (typeof coordinatorId === 'function') {
      try {
        const single = coordinatorId()
        if (typeof single === 'string' && single !== '') out.add(single)
      } catch { /* 同上 */ }
    }
    return out
  }
  // 去重表：`taskId\0tool\0category` → { at, suppressed }。只在内存（进程重启后允许再报一次，与看门狗同口径）。
  const seen = new Map()
  const aclCalls = new Set()

  const log = (event, fields) => {
    try { logger?.log?.(event, fields) } catch { /* 日志失败不影响监听 */ }
  }

  const prune = at => {
    if (seen.size <= maxSeen) return
    for (const [key, entry] of seen) {
      if (at - entry.at >= dedupeMs) seen.delete(key)
    }
  }

  const notify = (task, hit) => {
    if (notifier === undefined || typeof notifier.summary !== 'function') return
    const label = typeof labelFor === 'function' ? labelFor(task) : String(task.title ?? '任务')
    const text = toolFailureNotice({
      label,
      ref: typeof task.ref === 'string' ? task.ref : '',
      tool: hit.tool,
      code: hit.code,
      mode: hit.sandboxMode,
      head: hit.head,
      category: hit.category,
      retryable: hit.retryable,
      action: hit.action,
    })
    // system:true 让 index 的 send 接受「没有子会话 sender」的系统通知（与看门狗/启动对账一致）。
    const item = {
      ...noticeIdentity(task, label),
      status: 'failed',
      system: true,
    }
    try {
      const outcome = notifier.summary([item], text)
      const report = value => {
        if (value?.delivered === true) return
        log('subagent.tool.failure.notify.skipped', {
          taskId: task.id,
          detail: { tool: hit.tool, code: hit.code, reason: value?.reason ?? null },
        })
      }
      if (isThenable(outcome)) {
        void outcome.then(report, error => report({ delivered: false, reason: error?.message ?? String(error) }))
      } else {
        report(outcome)
      }
    } catch (error) {
      onWarn(`dsh-orchestrator: 子会话工具失败通知失败：${error?.message ?? error}`)
    }
  }

  // 持久化失败只留日志：观察者绝不能因为台账写不进去就吞掉判定/通知。
  const persist = (task, hit) => {
    if (typeof recordFailure !== 'function') return
    try {
      recordFailure(task, hit)
    } catch (error) {
      log('subagent.tool.failure.persist.failed', {
        taskId: task.id,
        detail: { tool: hit.tool, code: hit.code, reason: error?.message ?? String(error) },
      })
      try { onWarn(`dsh-orchestrator: 子会话工具失败落库失败（已跳过）：${error?.message ?? error}`) } catch { /* 告警失败也不外溢 */ }
    }
  }

  /**
   * 处理一条 `tools/result`。返回判定结果（空 = 不在范围内），供测试与排障用。
   * 任何内部异常都只 warn 一次并吞掉：观察者绝不能反过来打断工具链路。
   */
  const handle = (exec, result) => {
    try {
      const agentId = exec?.agent?.id
      if (typeof agentId !== 'string' || agentId === '') return undefined
      if (coordinatorSet().has(agentId)) return undefined
      const task = typeof taskOfAgent === 'function' ? taskOfAgent(agentId) : undefined
      if (task === undefined || task === null) return undefined
      const hit = classifyToolFailure(exec, result)
      if (hit === undefined) return undefined
      if (hit.callId !== undefined) {
        const call = JSON.stringify([task.id, agentId, hit.callId])
        if (aclCalls.has(call)) return hit
        aclCalls.add(call)
        if (aclCalls.size > maxSeen) aclCalls.delete(aclCalls.values().next().value)
      }

      log('subagent.tool.failure', {
        taskId: task.id,
        sessionId: agentId,
        detail: {
          tool: hit.tool,
          kind: hit.kind,
          code: hit.code,
          category: hit.category,
          retryable: hit.retryable,
          action: hit.action,
          ...(hit.processStarted === false ? { processStarted: false } : { exitCode: hit.exitCode ?? null }),
          ...(hit.hostCode === undefined ? {} : { hostCode: hit.hostCode }),
          ...(hit.callId === undefined ? {} : { callId: hit.callId }),
          sandboxMode: hit.sandboxMode ?? null,
          taskStatus: task.status ?? null,
          head: hit.head,
        },
      })
      // denied 与 env 都落最近一次快照；与通知/去重解耦。
      persist(task, hit)
      // 档 2 只给 denied，且只给还在等人/还在跑的任务：env 类与终态迟到事件都停在档 1。
      if (hit.kind !== 'denied') return hit
      if (!FOLLOWUP_STATUSES.has(task.status)) return hit
      const at = now()
      const key = `${task.id}\u0000${hit.tool}\u0000${hit.category ?? hit.code}`
      const previous = seen.get(key)
      if (previous !== undefined && at - previous.at < dedupeMs) {
        previous.suppressed += 1
        log('subagent.tool.failure.suppressed', {
          taskId: task.id,
          sessionId: agentId,
          detail: { tool: hit.tool, code: hit.code, category: hit.category, repeat: previous.suppressed },
        })
        return hit
      }
      seen.set(key, { at, suppressed: 0 })
      prune(at)
      notify(task, hit)
      return hit
    } catch (error) {
      try { onWarn(`dsh-orchestrator: 子会话工具失败判定出错（已跳过）：${error?.message ?? error}`) } catch { /* 告警失败也不能外溢 */ }
      return undefined
    }
  }

  return {
    handle,
    /** 去重表大小（测试/排障用）。 */
    size: () => seen.size,
    reset: () => {
      seen.clear()
      aclCalls.clear()
    },
    settings: { dedupeMs, maxSeen },
  }
}

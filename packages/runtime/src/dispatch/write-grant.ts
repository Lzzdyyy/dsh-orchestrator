// 可写根授权：写域判定出口、可写根登记/释放、已批准计划任务的授予与写入意图台账。
// 这里的授予是所有派发路径的唯一 chokepoint；失败只返回结果，不向调用方抛。
import { join } from 'node:path'
import { WRITE_DOMAIN_DENIED } from '../../../kernel/src/action-errors.ts'
import { errorText } from '../../../kernel/src/util.ts'
import type { SandboxPolicyLike, SessionLike } from './parent.ts'

/** 任务引用（台账 taskId 或面板/派发传入的 null/undefined，判定层只认非空字符串）。 */
type TaskRef = string | null | undefined

/** 注入的写域判定结论（gate.decideDispatchGrant 的同源形状）。 */
export interface WriteDomainVerdict {
  ok: boolean
  code?: string
  text?: string
}

/** 注入的写域判定闭包。 */
export interface WritableRootJudge {
  (input: { taskId?: TaskRef, directory?: string }): WriteDomainVerdict | undefined | null
}

/** 注入的产物存储保护判定（`{ok:false, reason}` 表示拒绝）。 */
export interface ArtifactProtection {
  ok: boolean
  reason?: string
}

/** 注入的产物存储保护判定闭包。 */
export interface ArtifactProtectionJudge {
  (input: { taskId?: TaskRef, session?: SessionLike | null, target?: string, access?: string }): ArtifactProtection | undefined
}

/** 授予成功。 */
export interface GrantSuccess {
  ok: true
  skipped?: string
  sandbox?: string
}

/** 授予失败（`denied` 标记「判定拒绝」，与「能力缺失/registration 失败」区分）。 */
export interface GrantFailure {
  ok: false
  code: string
  text?: string
  skipped?: string
  denied?: boolean
}

/** 可写根授予 / 沙箱切换的结果（判别联合：`ok` 是唯一分叉点）。 */
export type GrantResult = GrantSuccess | GrantFailure

/** 计划写入意图的状态。 */
export type PlanWriteState = 'switching' | 'granted'

/** 计划写入意图的只读快照（`task_detail` / 诊断用）。 */
export interface PlanWriteInfo {
  state: PlanWriteState | 'unknown'
  reason?: string | null
  messageId?: string | null
  targetDir?: string | null
  taskId?: string | null
  updatedAt?: number | null
}

/** `applyPendingGrant` / `applyApprovedGrant` / `tryGrant` 的选项。 */
export interface ApplyGrantOptions {
  compensateOnFailure?: boolean
}

/** `ensureWritableRoot` 的选项。 */
export interface EnsureWritableRootOptions {
  wait?: boolean
  warnOnMiss?: boolean
  taskId?: string
  phase?: string
}

/** `beginApproval` 的入参。 */
export interface BeginApprovalInput {
  targetDir?: string
  taskId?: string
}

/** `retryPlanGrant` 的入参。 */
export interface RetryPlanGrantInput {
  taskId?: string
  targetDir?: string
  messageId?: string | null
}

/** `replayGrant` 的入参（投递幂等重放时的运行期事实）。 */
export interface ReplayGrantInput {
  taskId?: TaskRef
  targetDir?: string
  readOnly?: boolean
  messageId?: string
}

/** `createWriteGrant` 的入参。 */
export interface WriteGrantOptions {
  childSessionOf: (childId: string) => SessionLike | undefined
  resolveChildSession: (childId: string) => Promise<SessionLike | undefined>
  ensureSandboxMode: (childId: string, mode: string, sessionHint?: SessionLike) => boolean
  sandboxPolicyOf: () => SandboxPolicyLike | undefined
  artifactProtectionJudge?: ArtifactProtectionJudge
  artifactDirectoryOf?: (taskId: TaskRef) => string | undefined | null
  writableRootJudge?: WritableRootJudge
  sameDirectory: (left: unknown, right: unknown) => boolean
  safeEvent: (event: string, fields: Record<string, unknown>) => void
  onWarn: (message: string) => void
}

/** 计划写入意图的台账行。 */
interface PlanWriteEntry {
  targetDir: string
  taskId: TaskRef
  state: PlanWriteState
  reason: string | null
  messageId: string | null
  updatedAt: number
}

/** 写域授予的对外接口。 */
export interface WriteGrant {
  release(targetId: string): void
  deniedChild(taskId: TaskRef, directory: string | undefined, sessionId?: string): Error | undefined
  writeDomainError(text: unknown): Error & { code: string }
  ensureWritableRoot(childId: string, target: string | undefined, options?: EnsureWritableRootOptions): Promise<GrantResult>
  grantArtifactRoot(childId: string, taskId: TaskRef): void
  replayGrant(target: string, input: ReplayGrantInput): Promise<void>
  retryPlanGrant(target: string, input?: RetryPlanGrantInput): PlanWriteInfo
  planWriteInfo(target: string): PlanWriteInfo
  releaseApproval(target: string): void
  beginApproval(target: string, input: BeginApprovalInput): void
  hasApproval(target: string): boolean
  setApprovalMessageId(target: string, messageId?: string | null): void
  applyPendingGrant(target: string, session: SessionLike | undefined, options?: ApplyGrantOptions): GrantResult
  applyApprovedGrant(target: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, options?: ApplyGrantOptions): GrantResult
  markApprovalSwitching(targetId: string, reason?: string): void
}

export function createWriteGrant({
  childSessionOf,
  resolveChildSession,
  ensureSandboxMode,
  sandboxPolicyOf,
  artifactProtectionJudge,
  artifactDirectoryOf,
  writableRootJudge,
  sameDirectory,
  safeEvent,
  onWarn,
}: WriteGrantOptions): WriteGrant {
  // 可写根授权按 targetId → (Session 对象 → (目录 → disposer)) 记：同一会话 resume 前后可能有多个会话对象，
  // 注册只追加不替换；终态/stop 按 targetId 全量释放，旧对象不残留、新对象也不会没人管。
  // 幂等 key 仍是 (Session 对象, 目录)：sandboxPolicy 内部按对象身份查 WeakMap，换对象就得重新注册。
  const writableRootGrants = new Map<string, Map<SessionLike, Map<string, () => void>>>()
  // 已批准计划任务的「写入意图」：targetId → { targetDir, taskId, state:'switching'|'granted', reason, messageId, updatedAt }。
  // 批准只记账（台账事实），真正的可写根授予发生在**续派投递的 post-send**；hook 只是「尽力提前」。
  // 这张表不随 activation 结算清理（冷恢复要按同一个 target 重试授予），只在 stop/终态/重批重置时删。
  const planWrite = new Map<string, PlanWriteEntry>()
  const PLAN_WRITE_LIMIT = 500

  const grantSessions = (targetId: string): Map<SessionLike, Map<string, () => void>> => {
    let sessions = writableRootGrants.get(targetId)
    if (sessions === undefined) {
      sessions = new Map()
      writableRootGrants.set(targetId, sessions)
    }
    return sessions
  }
  const grantDirs = (targetId: string, session: SessionLike): Map<string, () => void> => {
    const sessions = grantSessions(targetId)
    let dirs = sessions.get(session)
    if (dirs === undefined) {
      dirs = new Map()
      sessions.set(session, dirs)
    }
    return dirs
  }

  const trimPlanWrite = (): void => {
    if (planWrite.size <= PLAN_WRITE_LIMIT) return
    const entries = [...planWrite.entries()].sort((left, right) => (left[1]?.updatedAt ?? 0) - (right[1]?.updatedAt ?? 0))
    for (const [key] of entries.slice(0, planWrite.size - PLAN_WRITE_LIMIT)) planWrite.delete(key)
  }

  /** 释放某个 targetId 名下**所有** Session 对象的全部可写根（含 resume 前后的多个对象）。 */
  const release = (targetId: string): void => {
    const sessions = writableRootGrants.get(targetId)
    if (sessions === undefined) return
    writableRootGrants.delete(targetId)
    for (const dirs of sessions.values()) {
      for (const disposer of dirs.values()) {
        try {
          disposer()
        } catch (error) {
          onWarn(`dsh-orchestrator: 释放 target 可写根失败：${errorText(error)}`)
        }
      }
    }
  }

  // —— 写域判定（由 index.js 注入，走 write/gate 的同源判定）——
  const judgeWritableRoot = (taskId: TaskRef, directory: string | undefined): WriteDomainVerdict | undefined => {
    if (typeof writableRootJudge !== 'function') return undefined
    try {
      const verdict = writableRootJudge({ taskId, directory })
      if (verdict === undefined || verdict === null) return undefined
      return verdict
    } catch (error) {
      // 判定自身抛错只降级为 warn：不能因为护栏坏了就停掉全部派发。
      onWarn(`dsh-orchestrator: 写域判定失败（按放行处理）：${errorText(error)}`)
      return undefined
    }
  }
  const reportWriteDenied = (taskId: TaskRef, sessionId: string | undefined, directory: string | undefined, verdict: WriteDomainVerdict): void => {
    safeEvent('subagent.writable-root.denied', {
      taskId,
      sessionId: sessionId ?? null,
      detail: { directory: directory ?? null, code: verdict?.code ?? WRITE_DOMAIN_DENIED, reason: verdict?.text ?? null },
    })
  }
  const writeDomainError = (text: unknown): Error & { code: string } => Object.assign(
    new Error(typeof text === 'string' && text.trim() !== '' ? text : '写域被其他任务占用：稍后重试，或先关闭占用任务'),
    { code: WRITE_DOMAIN_DENIED },
  )
  /** 判定被拒（spawn 前置 / send preflight）→ 返回错误对象；放行/无判定返回 undefined。 */
  const deniedChild = (taskId: TaskRef, directory: string | undefined, sessionId?: string): Error | undefined => {
    const verdict = judgeWritableRoot(taskId, directory)
    if (verdict === undefined || verdict.ok === true) return undefined
    reportWriteDenied(taskId, sessionId, directory, verdict)
    return writeDomainError(verdict.text)
  }

  /**
   * 可写根授予的**唯一** chokepoint（S1：`registerWritableRoot` 全仓只在这里调用）。
   *
   * - 幂等 key = (childId 的登记表, Session 对象, 目录)：resume 换 Session 对象要重新注册，同一对象重复授予跳过；
   * - disposer 记进 `grantDirs`，stop/终态按 targetId 全量释放；
   * - 只返回结果、不抛：失败由调用方翻译成 switching / 文案。
   */
  const grantWritableRoot = (childId: string, session: SessionLike | undefined, target: string, taskId: TaskRef): GrantResult => {
    const protection = artifactProtectionJudge?.({ taskId, session, target })
    if (protection?.ok === false) return { ok: false, code: 'ARTIFACT_STORE_UNPROTECTED', text: protection.reason }
    const policy = sandboxPolicyOf()
    if (policy === undefined || typeof policy.registerWritableRoot !== 'function') return { ok: true, skipped: 'no-policy' }
    if (session === undefined || session === null) return { ok: false, code: 'WRITE_ROOT_NO_SESSION' }
    const dirs = grantDirs(childId, session)
    if (dirs.has(target)) return { ok: true, skipped: 'already-granted' }
    try {
      const disposer = policy.registerWritableRoot(session, target)
      if (typeof disposer === 'function') dirs.set(target, disposer)
      // 审计/对表用：sessionId + directory 都带上，能直接和 task_message 投递时间对齐。
      safeEvent('subagent.writable-root', { sessionId: childId, taskId, detail: { directory: target } })
      return { ok: true }
    } catch (error) {
      onWarn(`dsh-orchestrator: 登记 target 可写根失败：${errorText(error)}`)
      return { ok: false, code: 'WRITE_ROOT_FAILED', text: errorText(error) }
    }
  }
  const grantArtifactRoot = (childId: string, taskId: TaskRef): void => {
    const directory = artifactDirectoryOf?.(taskId)
    if (!directory) return
    const session = childSessionOf(childId)
    if (session) grantWritableRoot(childId, session, join(directory, 'staging'), taskId)
  }

  /**
   * 已批准计划任务的授予（judge → append workspace-write → grant）。
   *
   * 原子化顺序：判定被拒时**不 append、不注册**；沙箱 append 成功但注册失败时，post-send 才做 read-only 补偿
   * （`compensateOnFailure:true`）；hook 内传 `false`——在 agent/created 的 serial 监听器里 append read-only
   * 会在投递前生效，等于把刚批的计划又锁回只读。
   *
   * 只返回结果、不抛；调用方（hook / post-send / retryPlanGrant）再决定状态。
   */
  const grantApprovedWrite = (childId: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, { compensateOnFailure = false }: ApplyGrantOptions = {}): GrantResult => {
    if (session === undefined || session === null) return { ok: false, code: 'WRITE_ROOT_NO_SESSION' }
    const actual = typeof targetDir === 'string' && targetDir.trim() !== '' ? targetDir : session.header?.cwd
    const protection = artifactProtectionJudge?.({ taskId, session, target: actual })
    if (protection?.ok === false) return { ok: false, code: 'ARTIFACT_STORE_UNPROTECTED', text: protection.reason }
    if (typeof actual !== 'string' || actual.trim() === '') return { ok: true, skipped: 'no-target' }
    const denied = judgeWritableRoot(taskId, actual)
    if (denied !== undefined && denied.ok !== true) {
      reportWriteDenied(taskId, childId, actual, denied)
      return { ok: false, code: denied.code ?? WRITE_DOMAIN_DENIED, text: denied.text }
    }
    const policy = sandboxPolicyOf()
    const alreadyWritable = policy?.overrideOf?.(session) === 'workspace-write'
    // P0-1（审计 2026-11-23）：平台根 == target 只说明「不需要注册可写根」，**不等于**沙箱已经可写。
    // 计划阶段的沙箱从派发起就是 workspace-write（$TMPDIR 可写、仓库不可写），所以 `alreadyWritable` 通常
    // 为 true、这段 append 只是**兜底**：升级前就在计划阶段的老会话（日志里最后一条仍是 read-only）、
    // 或计划阶段模式注入失败的任务，靠它在这里补切可写。因此 append 必须在这条捷径**之前**做——
    // 否则「批准了却写不了」（无 target 的批准任务会继承父 cwd，正是这条路径）。下面平台根分支只跳过注册。
    if (!alreadyWritable) {
      if (typeof session.append !== 'function') return { ok: false, code: 'WRITE_SANDBOX_APPEND_FAILED', text: '会话没有 append' }
      try {
        session.append('sandbox/mode', { mode: 'workspace-write' })
        safeEvent('subagent.sandbox.resumed', { sessionId: childId, detail: { mode: 'workspace-write' } })
      } catch (error) {
        return { ok: false, code: 'WRITE_SANDBOX_APPEND_FAILED', text: errorText(error) }
      }
    }
    // 平台根已经是 target：沙箱已切好，但没有额外根要注册（注册同一个 cwd 是多余的，且某些实现会拒绝）。
    if (sameDirectory(actual, session.header?.cwd)) return { ok: true, sandbox: 'workspace-write', skipped: 'platform-root' }
    const granted = grantWritableRoot(childId, session, actual, taskId)
    if (granted.ok !== true) {
      if (compensateOnFailure) {
        // 尽力补偿：把沙箱退回只读，避免「判为切换失败但实际能写」的半吊子状态。
        ensureSandboxMode(childId, 'read-only', session)
      }
      safeEvent('subagent.plan-write.partial', {
        taskId,
        sessionId: childId,
        detail: { directory: actual, reason: granted.code ?? 'WRITE_ROOT_FAILED', compensated: compensateOnFailure === true },
      })
      return { ok: false, code: granted.code ?? 'WRITE_ROOT_FAILED', text: granted.text }
    }
    return { ok: true, sandbox: 'workspace-write' }
  }
  /** 授予包一层 catch：任何异常都翻成结果，绝不外抛（hook/post-send 都不许被它打断）。 */
  const tryGrant = (childId: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, options?: ApplyGrantOptions): GrantResult => {
    try {
      return grantApprovedWrite(childId, session, targetDir, taskId, options)
    } catch (error) {
      return { ok: false, code: 'WRITE_GRANT_THROWN', text: errorText(error) }
    }
  }

  // rc.3 平台缺陷：子会话 header.cwd 取父会话目录（childSessionMeta），spec.cwd 只记一条 working-directory 事件，
  // 而 sandboxPolicy 的 workspaceRoot 只读 session.header.cwd → workspace-write 下子会话写不进 target。
  // 兜法：给子会话登记 target 为可写根（幂等）。注意 Windows 上只对 harness 文件工具生效，pwsh 进程写仍会被拒。
  // wait=true 只用于派发（子 Session 可能晚几毫秒进表）；续派走非等待解析，避免冷恢复时干等超时。
  //
  // P0-2 chokepoint：授予之前再判一次写域（判定由 index.js 注入 `{taskId, directory} => {ok, code, text}`）；
  // 拒绝时**不注册**并记 `subagent.writable-root.denied`，把结果交回调用动作（spawn/send/pump）。
  //
  // phase（X12）：`spawn` 的 wait 允许 no-session（skipped，会话可能晚入表）；`post-send` 时 session 必已 resolve，
  // 拿不到就是**诚实失败**（事件 + 结果 ok:false），不再当成功。
  const ensureWritableRoot = async (childId: string, target: string | undefined, { wait = false, warnOnMiss = true, taskId, phase }: EnsureWritableRootOptions = {}): Promise<GrantResult> => {
    if (typeof target !== 'string' || target === '') return { ok: true, skipped: 'no-target' }
    const policy = sandboxPolicyOf()
    if (policy === undefined || typeof policy.registerWritableRoot !== 'function') return { ok: true, skipped: 'no-policy' }
    const session = wait ? await resolveChildSession(childId) : childSessionOf(childId)
    if (session === undefined) {
      if (phase === 'post-send') {
        onWarn(`dsh-orchestrator: 续派已投递，但未拿到子会话 ${childId}，未登记 target 可写根（首回合可能是只读）`)
        safeEvent('subagent.writable-root.no-session', { taskId, sessionId: childId, phase: 'post-send' })
        return { ok: false, skipped: 'no-session', code: 'WRITE_ROOT_NO_SESSION' }
      }
      if (warnOnMiss) onWarn(`dsh-orchestrator: 未拿到子会话 ${childId}，未登记 target 可写根`)
      return { ok: true, skipped: 'no-session' }
    }
    // 平台根已经是 target 时不用授权；同一个 (session 对象, 目录) 只注册一次。
    if (sameDirectory(target, session.header?.cwd)) return { ok: true, skipped: 'platform-root' }
    const dirs = grantDirs(childId, session)
    if (dirs.has(target)) return { ok: true, skipped: 'already-granted' }
    const verdict = judgeWritableRoot(taskId, target)
    if (verdict !== undefined && verdict.ok !== true) {
      reportWriteDenied(taskId, childId, target, verdict)
      return { ok: false, denied: true, code: verdict.code ?? WRITE_DOMAIN_DENIED, text: verdict.text }
    }
    return grantWritableRoot(childId, session, target, taskId)
  }

  const markApprovalSwitching = (targetId: string, reason?: string): void => {
    const pending = planWrite.get(targetId)
    if (pending === undefined) return
    pending.state = 'switching'
    pending.reason = reason ?? 'unknown'
    pending.updatedAt = Date.now()
  }
  const recordApprovalResult = (target: string, result: GrantResult): void => {
    const pending = planWrite.get(target)
    if (pending === undefined) return
    pending.state = result.ok === true ? 'granted' : 'switching'
    pending.reason = result.ok === true ? (result.skipped ?? null) : (result.code ?? 'grant-failed')
    pending.updatedAt = Date.now()
  }
  /** 已批准计划任务开始续派：先登记 switching 写入意图，等 post-send 授予。 */
  const beginApproval = (target: string, { targetDir, taskId }: BeginApprovalInput): void => {
    planWrite.set(target, {
      targetDir: targetDir ?? '',
      taskId,
      state: 'switching',
      reason: 'pending',
      messageId: null,
      updatedAt: Date.now(),
    })
    trimPlanWrite()
  }
  const hasApproval = (target: string): boolean => planWrite.has(target)
  const setApprovalMessageId = (target: string, messageId?: string | null): void => {
    const pending = planWrite.get(target)
    if (pending !== undefined) pending.messageId = messageId ?? null
  }
  /** 按登记的目标重试授予（agent/created hook）；更新写入意图状态并返回结果。 */
  const applyPendingGrant = (target: string, session: SessionLike | undefined, { compensateOnFailure = false }: ApplyGrantOptions = {}): GrantResult => {
    const pending = planWrite.get(target)
    if (pending === undefined) return { ok: false, code: 'WRITE_PLAN_NO_PENDING' }
    const result = tryGrant(target, session, pending.targetDir, pending.taskId, { compensateOnFailure })
    recordApprovalResult(target, result)
    return result
  }
  /** 按调用方给的本次投递事实授予（post-send）；目标为空时沿用 Session 的 cwd。 */
  const applyApprovedGrant = (target: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, { compensateOnFailure = false }: ApplyGrantOptions = {}): GrantResult => {
    const result = tryGrant(target, session, targetDir, taskId, { compensateOnFailure })
    recordApprovalResult(target, result)
    return result
  }

  /**
   * 已批准计划任务的「重试授予」入口（X6/G10）：不投递、不写台账，只按当前 live Session 重试切可写。
   *
   * - 每次调用都先把 `planWrite` 重置成 `switching`：旧 `granted` 可能属于已被中止/换对象的 activation；
   * - 没有 live Session → 停在 `switching`（reason `retry-no-session`），返回 info（可再试）；
   * - 有 live Session → `tryGrant(compensate:true)`：成功 `granted`，失败 `switching` + 原因。
   */
  const retryPlanGrant = (target: string, { taskId, targetDir, messageId }: RetryPlanGrantInput = {}): PlanWriteInfo => {
    const existing = planWrite.get(target)
    const pending: PlanWriteEntry = {
      targetDir: targetDir ?? existing?.targetDir ?? '',
      taskId: taskId ?? existing?.taskId ?? null,
      state: 'switching',
      reason: 'retry',
      messageId: messageId ?? existing?.messageId ?? null,
      updatedAt: Date.now(),
    }
    planWrite.set(target, pending)
    trimPlanWrite()
    let session: SessionLike | undefined
    try {
      session = childSessionOf(target)
    } catch {
      // 宿主代理读服务抛错只按「没有 live 会话」降级：重试授予是尽力而为，绝不能把批准/续派弄失败。
      session = undefined
    }
    if (session === undefined) {
      pending.reason = 'retry-no-session'
      return planWriteInfo(target)
    }
    const result = tryGrant(target, session, pending.targetDir, pending.taskId, { compensateOnFailure: true })
    recordApprovalResult(target, result)
    return planWriteInfo(target)
  }

  /** 计划写入意图的只读快照（task_detail/诊断用）；读失败按 unknown，绝不抛。 */
  const planWriteInfo = (target: string): PlanWriteInfo => {
    try {
      const entry = planWrite.get(target)
      if (entry === undefined) return { state: 'unknown' }
      return {
        state: entry.state,
        reason: entry.reason ?? null,
        messageId: entry.messageId ?? null,
        targetDir: entry.targetDir ?? null,
        taskId: entry.taskId ?? null,
        updatedAt: entry.updatedAt ?? null,
      }
    } catch {
      return { state: 'unknown' }
    }
  }
  /** 任务终态/stop：清掉写入意图（别留下永远 switching 的幽灵行）。 */
  const releaseApproval = (target: string): void => {
    planWrite.delete(target)
  }

  /**
   * 投递幂等重放时的「授予」（P0-3，审计 2026-11-23）。
   *
   * 旧行为：`messageId` / `attemptKey` 命中就无条件 `retryPlanGrant`，而它内部会 append `workspace-write`——
   * 只读任务 / 计划未批准的任务被重放一次就偷偷拿到可写沙箱，绕过了「批准前不切可写」。
   *
   * 现在的口径（只按调用方给的运行期事实分流，不新增持久化字段）：
   * - `readOnly === true`（只读任务，或计划任务未批准——调用方按 `plan-mode.dispatchReadOnly` 算）→ 什么都不做；
   *   计划阶段也走这条（模式已是 workspace-write、但没注册可写根），重放同样不许补出授权；
   * - 已登记过写入意图（即已批准计划任务的 planWrite 行）→ `retryPlanGrant`（切可写 + 注册）；
   * - 其余（普通可写任务）→ 只幂等补注册可写根，**不 append 沙箱**（沙箱从派发起就是 workspace-write）。
   */
  const replayGrant = async (target: string, { taskId, targetDir, readOnly, messageId }: ReplayGrantInput): Promise<void> => {
    if (readOnly === true) return
    try {
      if (planWrite.has(target)) {
        retryPlanGrant(target, { taskId: taskId ?? undefined, targetDir, messageId })
        return
      }
      const granted = await ensureWritableRoot(target, targetDir, { taskId: taskId ?? undefined, phase: 'post-send' })
      if (granted.ok !== true) {
        safeEvent('subagent.writable-root.post-send-failed', {
          taskId,
          sessionId: target,
          detail: { reason: granted.code ?? granted.skipped ?? null, text: granted.text ?? null, replay: true },
        })
      }
    } catch (error) {
      // 重放只补授予：补不上也不改「已投递」这个事实（调用方已按 attemptKey 幂等返回缓存 messageId）。
      onWarn(`dsh-orchestrator: 投递重放补授予失败（不影响已投递）：${errorText(error)}`)
    }
  }

  return {
    release,
    deniedChild,
    writeDomainError,
    ensureWritableRoot,
    grantArtifactRoot,
    replayGrant,
    retryPlanGrant,
    planWriteInfo,
    releaseApproval,
    beginApproval,
    hasApproval,
    setApprovalMessageId,
    applyPendingGrant,
    applyApprovedGrant,
    markApprovalSwitching,
  }
}

// 可写根授权：写域判定出口、可写根登记/释放、已批准计划任务的授予与写入意图台账。
// 这里的授予是所有派发路径的唯一 chokepoint；失败只返回结果，不向调用方抛。
import { join } from 'node:path'
import { z } from 'zod'
import { WRITE_DOMAIN_DENIED } from '../../../kernel/src/action-errors.ts'
import { errorText } from '../../../kernel/src/util.ts'
import { LooseText, loose } from '../write/boundary.ts'
import type { SandboxPolicyLike, SessionLike } from './parent.ts'

type TaskRef = string | null | undefined
const isFn = (value: unknown): boolean => typeof value === 'function'
const fn = <F>() => z.custom<F>(isFn)

const WriteDomainVerdictSchema = z.object({ ok: z.boolean(), code: z.string().optional(), text: z.string().optional() })
type WriteDomainVerdict = z.infer<typeof WriteDomainVerdictSchema>
/** 注入的写域判定闭包（gate.decideDispatchGrant 的同源形状）。 */
const WritableRootJudgeSchema = fn<(input: { taskId?: TaskRef, directory?: string }) => WriteDomainVerdict | undefined | null>()
export type WritableRootJudge = z.infer<typeof WritableRootJudgeSchema>
const ArtifactProtectionSchema = z.object({ ok: z.boolean(), reason: z.string().optional() })
/** 注入的产物存储保护判定（`{ok:false, reason}` 表示拒绝）。 */
const ArtifactProtectionJudgeSchema = fn<(input: { taskId?: TaskRef, session?: SessionLike | null, target?: string, access?: string }) => z.infer<typeof ArtifactProtectionSchema> | undefined>()
export type ArtifactProtectionJudge = z.infer<typeof ArtifactProtectionJudgeSchema>

/** 可写根授予 / 沙箱切换的结果（判别联合：`ok` 是唯一分叉点；`denied` 标记「判定拒绝」）。 */
const GrantResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), skipped: z.string().optional() }),
  z.object({ ok: z.literal(false), code: z.string(), text: z.string().optional(), skipped: z.string().optional(), denied: z.boolean().optional() }),
])
type GrantResult = z.infer<typeof GrantResultSchema>

export type PlanWriteState = 'switching' | 'granted'
/** 计划写入意图的只读快照（`task_detail` / 诊断用）。 */
const PlanWriteInfoSchema = z.object({
  state: z.enum(['unknown', 'switching', 'granted']), reason: z.string().nullish(), messageId: z.string().nullish(),
  targetDir: z.string().nullish(), taskId: z.string().nullish(), updatedAt: z.number().nullish(),
})
export type PlanWriteInfo = z.infer<typeof PlanWriteInfoSchema>

const ApplyGrantSchema = z.object({ compensateOnFailure: loose(z.boolean(), false) })
type ApplyGrantOptions = z.input<typeof ApplyGrantSchema>
const EnsureWritableRootSchema = z.object({ wait: loose(z.boolean(), false), taskId: loose(z.string(), ''), phase: loose(z.string(), '') })
type EnsureWritableRootOptions = z.input<typeof EnsureWritableRootSchema>
const BeginApprovalSchema = z.object({ targetDir: z.string().optional(), taskId: z.string().optional() })
type BeginApprovalInput = z.input<typeof BeginApprovalSchema>
const RetryPlanGrantSchema = z.object({ taskId: z.string().optional(), targetDir: z.string().optional(), messageId: z.string().nullable().optional() })
export type RetryPlanGrantInput = z.input<typeof RetryPlanGrantSchema>
const ReplayGrantSchema = z.object({ taskId: z.string().nullish(), targetDir: z.string().optional(), readOnly: z.boolean().optional(), messageId: z.string().optional() })
type ReplayGrantInput = z.input<typeof ReplayGrantSchema>

const WriteGrantOptionsSchema = z.object({
  childSessionOf: fn<(childId: string) => SessionLike | undefined>(), resolveChildSession: fn<(childId: string) => Promise<SessionLike | undefined>>(),
  ensureSandboxMode: fn<(childId: string, mode: string, sessionHint?: SessionLike) => boolean>(),
  sandboxPolicyOf: fn<() => SandboxPolicyLike | undefined>(), artifactProtectionJudge: ArtifactProtectionJudgeSchema.optional(),
  artifactDirectoryOf: fn<(taskId: TaskRef) => string | undefined | null>().optional(), writableRootJudge: WritableRootJudgeSchema.optional(),
  sameDirectory: fn<(left: unknown, right: unknown) => boolean>(), safeEvent: fn<(event: string, fields: Record<string, unknown>) => void>(),
  onWarn: fn<(message: string) => void>(),
})
export type WriteGrantOptions = z.input<typeof WriteGrantOptionsSchema>

/**
 * 写入意图台账行（判别联合：`state` 是唯一分叉点）+ 纯转移 `settle`。
 * 批准只记账，真正的可写根授予发生在续派投递的 post-send；hook 只是「尽力提前」。
 */
type PlanWriteEntry = ({ state: 'switching', reason: string } | { state: 'granted', reason: string | null })
  & { targetDir: string, taskId: TaskRef, messageId: string | null, updatedAt: number }
type PlanWriteEvent = { kind: 'pending', reason: string } | { kind: 'result', result: GrantResult }

const settle = (entry: PlanWriteEntry, event: PlanWriteEvent): PlanWriteEntry => {
  if (event.kind === 'pending') return { ...entry, state: 'switching', reason: event.reason, updatedAt: Date.now() }
  if (event.result.ok === true) return { ...entry, state: 'granted', reason: event.result.skipped ?? null, updatedAt: Date.now() }
  return { ...entry, state: 'switching', reason: event.result.code ?? 'grant-failed', updatedAt: Date.now() }
}

export function createWriteGrant(options: WriteGrantOptions) {
  const {
    childSessionOf, resolveChildSession, ensureSandboxMode, sandboxPolicyOf, artifactProtectionJudge, artifactDirectoryOf,
    writableRootJudge, sameDirectory, safeEvent, onWarn,
  } = WriteGrantOptionsSchema.parse(options)
  // 可写根按 targetId → (Session 对象 → (目录 → disposer)) 记：同一会话 resume 前后可能有多个会话对象，
  // 注册只追加不替换；终态/stop 按 targetId 全量释放。幂等 key 是 (Session 对象, 目录)。
  const writableRootGrants = new Map<string, Map<SessionLike, Map<string, () => void>>>()
  // 这张表不随 activation 结算清理（冷恢复要按同一个 target 重试授予），只在 stop/终态/重批重置时删。
  const planWrite = new Map<string, PlanWriteEntry>()
  const PLAN_WRITE_LIMIT = 500

  const put = (target: string, entry: PlanWriteEntry): PlanWriteEntry => {
    planWrite.set(target, entry)
    if (planWrite.size > PLAN_WRITE_LIMIT) {
      const oldest = [...planWrite.entries()].sort((left, right) => left[1].updatedAt - right[1].updatedAt).slice(0, planWrite.size - PLAN_WRITE_LIMIT)
      for (const [key] of oldest) planWrite.delete(key)
    }
    return entry
  }

  /** 释放某个 targetId 名下所有 Session 对象的全部可写根（含 resume 前后的多个对象）。 */
  const release = (targetId: string): void => {
    const sessions = writableRootGrants.get(targetId)
    if (sessions === undefined) return
    writableRootGrants.delete(targetId)
    for (const dirs of sessions.values()) for (const disposer of dirs.values()) {
      try { disposer() } catch (error) { onWarn(`dsh-orchestrator: 释放 target 可写根失败：${errorText(error)}`) }
    }
  }

  const reportWriteDenied = (taskId: TaskRef, sessionId: string | undefined, directory: string | undefined, verdict: WriteDomainVerdict): void => {
    safeEvent('subagent.writable-root.denied', {
      taskId, sessionId: sessionId ?? null,
      detail: { directory: directory ?? null, code: verdict.code ?? WRITE_DOMAIN_DENIED, reason: verdict.text ?? null },
    })
  }
  // 判定自身抛错只降级为 warn：不能因为护栏坏了就停掉全部派发。
  const judge = (taskId: TaskRef, directory: string | undefined): WriteDomainVerdict | undefined => {
    if (writableRootJudge === undefined) return undefined
    try { return writableRootJudge({ taskId, directory }) ?? undefined } catch (error) {
      onWarn(`dsh-orchestrator: 写域判定失败（按放行处理）：${errorText(error)}`)
      return undefined
    }
  }
  const writeDomainError = (text: unknown): Error & { code: string } => {
    const message = LooseText.parse(text)
    return Object.assign(new Error(message !== '' ? message : '写域被其他任务占用：稍后重试，或先关闭占用任务'), { code: WRITE_DOMAIN_DENIED })
  }
  /** 判定被拒（spawn 前置 / send preflight）→ 返回错误对象；放行/无判定返回 undefined。 */
  const deniedChild = (taskId: TaskRef, directory: string | undefined, sessionId?: string): Error | undefined => {
    const verdict = judge(taskId, directory)
    if (verdict === undefined || verdict.ok === true) return undefined
    reportWriteDenied(taskId, sessionId, directory, verdict)
    return writeDomainError(verdict.text)
  }

  /** `registerWritableRoot` 全仓唯一的调用点；只返回结果、不抛。 */
  const register = (childId: string, session: SessionLike, directory: string, taskId: TaskRef): GrantResult => {
    const policy = sandboxPolicyOf()
    if (policy === undefined || typeof policy.registerWritableRoot !== 'function') return { ok: true, skipped: 'no-policy' }
    let dirs = writableRootGrants.get(childId)?.get(session)
    if (dirs === undefined) {
      dirs = new Map()
      const sessions = writableRootGrants.get(childId) ?? new Map<SessionLike, Map<string, () => void>>()
      sessions.set(session, dirs)
      writableRootGrants.set(childId, sessions)
    }
    if (dirs.has(directory)) return { ok: true, skipped: 'already-granted' }
    try {
      const disposer = policy.registerWritableRoot(session, directory)
      if (typeof disposer === 'function') dirs.set(directory, disposer)
      safeEvent('subagent.writable-root', { sessionId: childId, taskId, detail: { directory } })
      return { ok: true }
    } catch (error) {
      onWarn(`dsh-orchestrator: 登记 target 可写根失败：${errorText(error)}`)
      return { ok: false, code: 'WRITE_ROOT_FAILED', text: errorText(error) }
    }
  }
  /**
   * 授予的唯一出口：会话 → 产物保护 → 写域判定 → （已批准：切 workspace-write）→ 平台根 → 登记可写根。
   * 原子化顺序：判定被拒时不 append、不注册；append 成功但注册失败时，`compensate` 才做 read-only 补偿
   * （hook 内不做：在 agent/created 的 serial 监听器里 append read-only 会在投递前把刚批的计划锁回只读）。
   */
  const grant = (childId: string, session: SessionLike | undefined, directory: string, taskId: TaskRef, approved: boolean, compensate: boolean): GrantResult => {    if (session === undefined || session === null) return { ok: false, code: 'WRITE_ROOT_NO_SESSION' }
    const protection = artifactProtectionJudge?.({ taskId, session, target: directory })
    if (protection?.ok === false) return { ok: false, code: 'ARTIFACT_STORE_UNPROTECTED', text: protection.reason }
    if (directory.trim() === '') return { ok: true, skipped: 'no-target' }
    const verdict = judge(taskId, directory)
    if (verdict !== undefined && verdict.ok !== true) {
      reportWriteDenied(taskId, childId, directory, verdict)
      return { ok: false, ...(approved ? {} : { denied: true }), code: verdict.code ?? WRITE_DOMAIN_DENIED, text: verdict.text }
    }
    // 平台根 == target 只说明「不需要注册可写根」，不等于沙箱已经可写，所以 append 必须在平台根捷径之前。
    if (approved && sandboxPolicyOf()?.overrideOf?.(session) !== 'workspace-write') {
      if (typeof session.append !== 'function') return { ok: false, code: 'WRITE_SANDBOX_APPEND_FAILED', text: '会话没有 append' }
      try {
        session.append('sandbox/mode', { mode: 'workspace-write' })
        safeEvent('subagent.sandbox.resumed', { sessionId: childId, detail: { mode: 'workspace-write' } })
      } catch (error) {
        return { ok: false, code: 'WRITE_SANDBOX_APPEND_FAILED', text: errorText(error) }
      }
    }
    if (sameDirectory(directory, session.header?.cwd)) return { ok: true, skipped: 'platform-root' }
    const result = register(childId, session, directory, taskId)
    if (result.ok === true) return approved ? { ok: true } : GrantResultSchema.parse(result)
    if (!approved) return GrantResultSchema.parse(result)
    if (compensate) ensureSandboxMode(childId, 'read-only', session)
    safeEvent('subagent.plan-write.partial', { taskId, sessionId: childId, detail: { directory, reason: result.code, compensated: compensate } })
    return GrantResultSchema.parse(result)
  }
  /** 已批准路径包一层 catch：任何异常都翻成结果，绝不外抛（hook/post-send 都不许被它打断）。 */
  const tryGrant = (childId: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, compensate: boolean): GrantResult => {
    try {
      const actual = typeof targetDir === 'string' && targetDir.trim() !== '' ? targetDir : session?.header?.cwd
      return grant(childId, session, typeof actual === 'string' ? actual : '', taskId, true, compensate)
    } catch (error) {
      return { ok: false, code: 'WRITE_GRANT_THROWN', text: errorText(error) }
    }
  }

  const grantArtifactRoot = (childId: string, taskId: TaskRef): void => {
    const directory = artifactDirectoryOf?.(taskId)
    const session = directory ? childSessionOf(childId) : undefined
    if (directory && session) {
      const protection = artifactProtectionJudge?.({ taskId, session, target: join(directory, 'staging') })
      if (protection?.ok !== false) register(childId, session, join(directory, 'staging'), taskId)
    }
  }

  /**
   * 派发/续派登记 target 为可写根（幂等）：平台只读 session.header.cwd，子会话写不进 target。
   * wait=true 只用于派发（子 Session 可能晚几毫秒进表）；续派走非等待解析，避免冷恢复时干等超时。
   * phase='post-send' 时 session 必已 resolve，拿不到就是诚实失败（不再当成功）。
   */
  const ensureWritableRoot = async (childId: string, target: string | undefined, options: EnsureWritableRootOptions = {}): Promise<GrantResult> => {
    const { wait, taskId, phase } = EnsureWritableRootSchema.parse(options)
    const directory = LooseText.parse(target)
    if (directory === '') return { ok: true, skipped: 'no-target' }
    const policy = sandboxPolicyOf()
    if (policy === undefined || typeof policy.registerWritableRoot !== 'function') return { ok: true, skipped: 'no-policy' }
    const session = wait ? await resolveChildSession(childId) : childSessionOf(childId)
    if (session !== undefined) return grant(childId, session, directory, taskId, false, false)
    if (phase !== 'post-send') {
      onWarn(`dsh-orchestrator: 未拿到子会话 ${childId}，未登记 target 可写根`)
      return { ok: true, skipped: 'no-session' }
    }
    onWarn(`dsh-orchestrator: 续派已投递，但未拿到子会话 ${childId}，未登记 target 可写根（首回合可能是只读）`)
    safeEvent('subagent.writable-root.no-session', { taskId, sessionId: childId, phase: 'post-send' })
    return { ok: false, skipped: 'no-session', code: 'WRITE_ROOT_NO_SESSION' }
  }

  const planWriteInfo = (target: string): PlanWriteInfo => {
    const entry = planWrite.get(target)
    return entry === undefined ? { state: 'unknown' } : { ...entry, taskId: entry.taskId ?? null }
  }
  /** 已批准计划任务开始续派：先登记 switching 写入意图，等 post-send 授予。 */
  const beginApproval = (target: string, input: BeginApprovalInput = {}): void => {
    const { targetDir = '', taskId } = BeginApprovalSchema.parse(input)
    put(target, { targetDir, taskId, state: 'switching', reason: 'pending', messageId: null, updatedAt: Date.now() })
  }
  const setApprovalMessageId = (target: string, messageId?: string | null): void => {
    const pending = planWrite.get(target)
    if (pending !== undefined) put(target, { ...pending, messageId: messageId ?? null })
  }
  const markApprovalSwitching = (targetId: string, reason?: string): void => {
    const pending = planWrite.get(targetId)
    if (pending !== undefined) put(targetId, settle(pending, { kind: 'pending', reason: reason ?? 'unknown' }))
  }
  /** 授予并把结果记回写入意图；`compensate` 控制注册失败时是否把沙箱退回只读。 */
  const approve = (target: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, compensate: boolean): GrantResult => {
    const result = tryGrant(target, session, targetDir, taskId, compensate)
    const pending = planWrite.get(target)
    if (pending !== undefined) put(target, settle(pending, { kind: 'result', result }))
    return result
  }
  /** 按登记的目标重试授予（agent/created hook）。 */
  const applyPendingGrant = (target: string, session: SessionLike | undefined, options: ApplyGrantOptions = {}): GrantResult => {
    const pending = planWrite.get(target)
    if (pending === undefined) return { ok: false, code: 'WRITE_PLAN_NO_PENDING' }
    return approve(target, session, pending.targetDir, pending.taskId, ApplyGrantSchema.parse(options).compensateOnFailure)
  }
  /** 按调用方给的本次投递事实授予（post-send）；目标为空时沿用 Session 的 cwd。 */
  const applyApprovedGrant = (target: string, session: SessionLike | undefined, targetDir: string | undefined, taskId: TaskRef, options: ApplyGrantOptions = {}): GrantResult =>
    approve(target, session, targetDir, taskId, ApplyGrantSchema.parse(options).compensateOnFailure)

  /**
   * 已批准计划任务的「重试授予」入口：不投递、不写台账，只按当前 live Session 重试切可写。
   * 每次都先重置成 switching（旧 granted 可能属于已被中止/换对象的 activation）；没有 live Session 停在 retry-no-session。
   */
  const retryPlanGrant = (target: string, input: RetryPlanGrantInput = {}): PlanWriteInfo => {
    const { taskId, targetDir, messageId } = RetryPlanGrantSchema.parse(input)
    const existing = planWrite.get(target)
    const pending = put(target, {
      targetDir: targetDir ?? existing?.targetDir ?? '', taskId: taskId ?? existing?.taskId ?? null,
      state: 'switching', reason: 'retry', messageId: messageId ?? existing?.messageId ?? null, updatedAt: Date.now(),
    })
    let session: SessionLike | undefined
    // 宿主代理读服务抛错只按「没有 live 会话」降级：重试授予是尽力而为，绝不能把批准/续派弄失败。
    try { session = childSessionOf(target) } catch { session = undefined }
    if (session === undefined) put(target, { ...pending, reason: 'retry-no-session' })
    else approve(target, session, pending.targetDir, pending.taskId, true)
    return planWriteInfo(target)
  }

  /**
   * 投递幂等重放时的授予：只按调用方给的运行期事实分流。
   * readOnly（只读任务，或计划任务未批准）→ 什么都不做，重放不许偷偷切可写；
   * 已登记过写入意图 → retryPlanGrant；其余 → 只幂等补注册可写根，不 append 沙箱。
   */
  const replayGrant = async (target: string, input: ReplayGrantInput): Promise<void> => {
    const { taskId, targetDir, readOnly, messageId } = ReplayGrantSchema.parse(input)
    if (readOnly === true) return
    try {
      if (planWrite.has(target)) {
        retryPlanGrant(target, { taskId: taskId ?? undefined, targetDir, messageId })
        return
      }
      const granted = await ensureWritableRoot(target, targetDir, { taskId: taskId ?? undefined, phase: 'post-send' })
      if (granted.ok !== true) {
        safeEvent('subagent.writable-root.post-send-failed', {
          taskId, sessionId: target, detail: { reason: granted.code ?? granted.skipped ?? null, text: granted.text ?? null, replay: true },
        })
      }
    } catch (error) {
      // 重放只补授予：补不上也不改「已投递」这个事实。
      onWarn(`dsh-orchestrator: 投递重放补授予失败（不影响已投递）：${errorText(error)}`)
    }
  }

  return {
    release, deniedChild, writeDomainError, ensureWritableRoot, grantArtifactRoot, replayGrant, retryPlanGrant, planWriteInfo,
    /** 任务终态/stop：清掉写入意图（别留下永远 switching 的幽灵行）。 */
    releaseApproval: (target: string): void => { planWrite.delete(target) },
    beginApproval, hasApproval: (target: string): boolean => planWrite.has(target), setApprovalMessageId,
    applyPendingGrant, applyApprovedGrant, markApprovalSwitching,
  }
}

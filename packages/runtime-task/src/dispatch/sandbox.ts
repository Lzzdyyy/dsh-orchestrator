// 子会话服务读取 + 沙箱模式注入（read-only / workspace-write / danger-full-access）与会话晚到时的补设。
// 「模式」与「授权」正交：这里只管模式，可写根登记在 dispatch/write-grant.ts。
import { z } from 'zod'
import { errorText } from '../../../kernel/src/util.ts'
import { loose } from '../../../runtime-core/src/write/boundary.ts'
import { AgentEventSchema } from '../../../runtime-core/src/dispatch/events.ts'
import type { ChildRegistry } from './children.ts'
import type { AgentLike, AgentsService, SandboxPolicyLike, ServiceSource, SessionLike, SessionsService } from './parent.ts'

/** 三档沙箱模式（与平台 `sandbox/mode` 的 mode 取值同集合）。 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
/** spawn 的权限/隔离档位（判别键）：只读 > 计划 > 完整访问 > 普通，与 task_create 的互斥一致。 */
export type SpawnMode = 'read-only' | 'plan' | 'full-access' | 'default'

/** 档位 → 沙箱模式。计划阶段给可写模式（$TMPDIR/scratch 天然可写）但**不注册 target 可写根** ⇒ 仓库物理不可写。 */
export const SPAWN_SANDBOX: Readonly<Record<SpawnMode, SandboxMode>> = Object.freeze({
  'read-only': 'read-only', plan: 'workspace-write', 'full-access': 'danger-full-access', default: 'workspace-write',
})
const SANDBOX_INFO: Readonly<Record<string, { label: string, event: string }>> = {
  'read-only': { label: '只读', event: 'subagent.read-only' },
  'workspace-write': { label: '可写', event: 'subagent.workspace-write' },
  'danger-full-access': { label: '完整访问', event: 'subagent.full-access' },
}

const SandboxControlSchema = z.object({
  registry: z.custom<ChildRegistry>(), agents: z.custom<ServiceSource<AgentsService>>(), sessions: z.custom<ServiceSource<SessionsService>>(),
  sandboxPolicy: z.custom<ServiceSource<SandboxPolicyLike>>(),
  onSessionCreated: z.custom<(listener: (event: SessionLike) => void) => (() => void) | void>().optional(),
  sessionWaitMs: loose(z.number().nonnegative(), 5000),
  onWarn: z.custom<(message: string) => void>(), onEvent: z.custom<(event: string, fields: Record<string, unknown>) => void>(),
})

export function createSandboxControl(options: z.input<typeof SandboxControlSchema>) {
  const { registry, agents, sessions, sandboxPolicy, onSessionCreated, sessionWaitMs, onWarn, onEvent } = SandboxControlSchema.parse(options)
  // 服务按调用时惰性取：插件加载顺序不保证 agents/sessions/sandboxPolicy 已就绪。
  const serviceOf = <T>(value: ServiceSource<T>): T | undefined => (typeof value === 'function' ? (value as () => T | undefined)() : value)
  const childSessionOf = (childId: string): SessionLike | undefined => {
    const session = serviceOf(agents)?.get?.(childId)?.session
    return session !== undefined ? (session ?? undefined) : serviceOf(sessions)?.get?.(childId)
  }
  /**
   * 沙箱模式注入：平台唯一写入口是 session.append('sandbox/mode', { mode })，只写目标 child session。
   * 投影已有同一模式时跳过；完整访问与可写带 source:'delegation'（与平台把父会话覆盖种进子会话的事件同形）。
   */
  const ensureSandboxMode = (childId: string, mode: SandboxMode | string, sessionHint?: SessionLike): boolean => {
    try {
      const session = sessionHint ?? childSessionOf(childId)
      if (session === undefined || typeof session.append !== 'function') return false
      if (serviceOf(sandboxPolicy)?.overrideOf?.(session) === mode) return false
      session.append('sandbox/mode', mode === 'read-only' ? { mode } : { mode, source: 'delegation' })
      onEvent(SANDBOX_INFO[mode]?.event ?? 'subagent.sandbox', AgentEventSchema.parse({ sessionId: childId, detail: { sessionId: session.id ?? childId, mode } }))
      return true
    } catch (error) {
      onWarn(`dsh-orchestrator: 设置${SANDBOX_INFO[mode]?.label ?? mode}沙箱失败：${errorText(error)}`)
      return false
    }
  }
  /** 该 childId 应注入的沙箱模式；未登记返回 undefined = 什么都不动。 */
  const sandboxModeFor = (childId: string): SandboxMode | undefined => {
    const mode = registry.modes.get(childId)
    return mode === undefined ? undefined : SPAWN_SANDBOX[mode]
  }
  const childAgentOf = (childId: string, hint?: AgentLike): AgentLike | undefined => hint ?? serviceOf(agents)?.get?.(childId)
  /** 激活返回时子 Session 可能还没进会话表：挂一次 session/created 等同一个 childId（判同只看 id）；超时只 warn、不阻塞派发。 */
  const resolveChildSession = (childId: string): Promise<SessionLike | undefined> => {
    const found = childSessionOf(childId)
    if (found !== undefined || onSessionCreated === undefined) return Promise.resolve(found)
    return new Promise(resolveChild => {
      let done = false
      let unsubscribe: (() => void) | undefined
      const finish = (session: SessionLike | undefined): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        try { unsubscribe?.() } catch { /* 取消订阅失败不影响结果 */ }
        resolveChild(session)
      }
      const timer = setTimeout(() => finish(undefined), sessionWaitMs)
      try {
        unsubscribe = onSessionCreated(event => {
          if (event?.id === childId) finish(childSessionOf(childId) ?? event)
        }) ?? undefined
      } catch {
        finish(undefined)
      }
    })
  }
  /** 激活返回时子 Session 可能还没进表：等一次 session/created 再设模式，不阻塞派发。 */
  const ensureModeReady = (childId: string, mode: SandboxMode | string): void => {
    const label = SANDBOX_INFO[mode]?.label ?? mode
    const known = childSessionOf(childId)
    // 子会话已在表里（或没有 session/created 可等）：同步补设，不多绕一个 microtask。
    if (known !== undefined || onSessionCreated === undefined) {
      ensureSandboxMode(childId, mode, known)
      return
    }
    void resolveChildSession(childId)
      .then(session => (session === undefined
        ? onWarn(`dsh-orchestrator: 未拿到子会话 ${childId}，${label}沙箱未设置`)
        : ensureSandboxMode(childId, mode, session)))
      .catch(error => onWarn(`dsh-orchestrator: 设置${label}沙箱失败：${errorText(error)}`))
  }
  return {
    childSessionOf, childAgentOf, sandboxPolicyOf: (): SandboxPolicyLike | undefined => serviceOf(sandboxPolicy),
    ensureSandboxMode, sandboxModeFor, resolveChildSession, ensureModeReady,
  }
}

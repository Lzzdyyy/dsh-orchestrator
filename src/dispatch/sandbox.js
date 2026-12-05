// 子会话服务读取 + 沙箱模式注入（read-only / workspace-write / danger-full-access）与会话晚到时的补设。
// 「模式」与「授权」正交：这里只管模式，可写根登记在 dispatch/write-grant.js。
import { errorText } from '../util.js'

/**
 * @param {object} options
 * @param {object} options.registry `createChildRegistry()` 的返回值（只读四个档位集合）
 * @param {object | (() => object)} [options.agents]
 * @param {object | (() => object)} [options.sessions]
 * @param {object | (() => object)} [options.sandboxPolicy]
 * @param {(listener: (event: object) => void) => (() => void) | void} [options.onSessionCreated]
 * @param {number} [options.sessionWaitMs]
 * @param {(message: string) => void} options.onWarn
 * @param {(event: string, fields: object) => void} options.onEvent
 */
export function createSandboxControl({ registry, agents, sessions, sandboxPolicy, onSessionCreated, sessionWaitMs = 5000, onWarn, onEvent }) {
  const { readOnlyChildren, planChildren, fullAccessChildren, defaultChildren } = registry
  // 服务按调用时惰性取：插件加载顺序不保证 agents/sessions/sandboxPolicy 已就绪。
  const serviceOf = value => typeof value === 'function' ? value() : value
  const childSessionOf = childId => {
    const childAgent = serviceOf(agents)?.get?.(childId)
    if (childAgent?.session !== undefined) return childAgent.session
    return serviceOf(sessions)?.get?.(childId)
  }
  // 沙箱模式注入：平台唯一写入口就是 session.append('sandbox/mode', { mode })
  // （导出的 setSandboxMode 只是它的薄包装）。只写目标 child session，不动全局默认与父会话。
  // 投影已有同一模式时跳过：续派/重启 replay 都会保留，不需要重复 append。
  // 完整访问带 source:'delegation'（与平台把父会话覆盖种进子会话时的事件形状一致，见
  // @deepseek-ai/dsh-subagent 的 appendDelegatedPolicyOverrides），计划阶段的 workspace-write 同形状
  // （与普通任务一致），只有 read-only 保持历史形状不变。
  const SANDBOX_LABEL = { 'read-only': '只读', 'workspace-write': '可写', 'danger-full-access': '完整访问' }
  const SANDBOX_EVENT = {
    'read-only': 'subagent.read-only',
    'workspace-write': 'subagent.workspace-write',
    'danger-full-access': 'subagent.full-access',
  }
  const ensureSandboxMode = (childId, mode, sessionHint) => {
    try {
      const session = sessionHint ?? childSessionOf(childId)
      if (session === undefined) return false
      const policy = serviceOf(sandboxPolicy)
      if (policy?.overrideOf?.(session) === mode) return false
      if (typeof session.append !== 'function') return false
      const payload = mode === 'read-only' ? { mode } : { mode, source: 'delegation' }
      session.append('sandbox/mode', payload)
      onEvent(SANDBOX_EVENT[mode] ?? 'subagent.sandbox', {
        sessionId: childId,
        detail: { sessionId: session.id ?? childId, mode },
      })
      return true
    } catch (error) {
      onWarn(`dsh-orchestrator: 设置${SANDBOX_LABEL[mode] ?? mode}沙箱失败：${errorText(error)}`)
      return false
    }
  }
  const ensureReadOnly = (childId, sessionHint) => ensureSandboxMode(childId, 'read-only', sessionHint)
  // 该 childId 应注入的沙箱模式（只读优先；计划阶段给可写模式但仓库不可写；完整访问其次；普通任务钉
  // workspace-write；未登记返回 undefined = 什么都不动）。
  const sandboxModeFor = childId => {
    if (readOnlyChildren.has(childId)) return 'read-only'
    // P8 计划阶段（批准前）：**模式**给 workspace-write —— 宿主的可写面固定是
    // workspaceRoot + 登记的可写根 + /tmp + os.tmpdir()，所以 $TMPDIR/scratch 天然可写；
    // **授权**仍然为零（target 不注册可写根）⇒ 仓库物理不可写。两件事正交，别再合并回一个布尔。
    if (planChildren.has(childId)) return 'workspace-write'
    if (fullAccessChildren.has(childId)) return 'danger-full-access'
    if (defaultChildren.has(childId)) return 'workspace-write'
    return undefined
  }
  // P8：取子 agent。
  const childAgentOf = (childId, hint) => hint ?? serviceOf(agents)?.get?.(childId)
  // 激活返回时子 Session 可能还没进会话表：挂一次 session/created 等同一个 childId；
  // 超时只 warn、不重试，也不阻塞派发。判同只看 id，不看 header.cwd（那正是坏的字段）。
  const resolveChildSession = childId => {
    const found = childSessionOf(childId)
    if (found !== undefined) return Promise.resolve(found)
    if (typeof onSessionCreated !== 'function') return Promise.resolve(undefined)
    return new Promise(resolveChild => {
      let done = false
      let unsubscribe
      let timer
      const finish = session => {
        if (done) return
        done = true
        clearTimeout(timer)
        try { unsubscribe?.() } catch { /* 取消订阅失败不影响结果 */ }
        resolveChild(session)
      }
      timer = setTimeout(() => finish(undefined), sessionWaitMs)
      try {
        unsubscribe = onSessionCreated(event => {
          if (event?.id !== childId) return
          finish(childSessionOf(childId) ?? event)
        })
      } catch {
        finish(undefined)
      }
    })
  }
  // 激活返回时子 Session 可能还没进表：等一次 session/created 再设只读，不阻塞派发。
  const ensureModeReady = (childId, mode) => {
    const apply = session => ensureSandboxMode(childId, mode, session)
    if (childSessionOf(childId) !== undefined || typeof onSessionCreated !== 'function') {
      apply(childSessionOf(childId))
      return
    }
    const label = SANDBOX_LABEL[mode] ?? mode
    void resolveChildSession(childId).then(session => {
      if (session === undefined) {
        onWarn(`dsh-orchestrator: 未拿到子会话 ${childId}，${label}沙箱未设置`)
        return
      }
      apply(session)
    }).catch(error => onWarn(`dsh-orchestrator: 设置${label}沙箱失败：${errorText(error)}`))
  }
  const ensureReadOnlyReady = childId => ensureModeReady(childId, 'read-only')
  // 计划阶段（批准前）用同一入口、模式换成 workspace-write：只放行 $TMPDIR/scratch，
  // 仓库可写与否仍由「有没有注册 target 可写根」决定（本阶段一行都不注册）。
  const ensurePlanReady = childId => ensureModeReady(childId, 'workspace-write')
  return {
    childSessionOf,
    childAgentOf,
    sandboxPolicyOf: () => serviceOf(sandboxPolicy),
    ensureSandboxMode,
    ensureReadOnly,
    sandboxModeFor,
    resolveChildSession,
    ensureModeReady,
    ensureReadOnlyReady,
    ensurePlanReady,
  }
}

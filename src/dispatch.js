// 派发层：把「建子会话 / 投递 / 停止」收成一个窄接口。
// 后端：subagent（唯一实现，直连 ctx.subagents）。旧的 team 后端与 `backend` 配置键已删除
// （P0-1 删实现，P1-A 删键与占位派发器）。
//
// 子模块（各自一个工厂，状态与判定不外泄）：
//   parent.js      协调者（parent）解析：按任务自己的 coordinator_session 取
//   worker.js      worker 钉的形状/路由校验
//   children.js    子会话登记簿：沙箱档位 / live activation / 投递幂等缓存
//   sandbox.js     子会话服务读取 + 沙箱模式注入
//   activation.js  activation 结算跟踪（settled / failed 事件）
//   plan-mode.js   计划模式控制（软引导）
//   write-grant.js 可写根授权（唯一 chokepoint）
import { randomUUID } from 'node:crypto'
import { relative, isAbsolute, resolve as resolvePath } from 'node:path'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createActivationTracker } from './dispatch/activation.js'
import { createChildRegistry } from './dispatch/children.js'
import { createParentResolver } from './dispatch/parent.js'
import { createPlanModeControl } from './dispatch/plan-mode.js'
import { createSandboxControl } from './dispatch/sandbox.js'
import { createWorkerGuard, workerError } from './dispatch/worker.js'
import { createWriteGrant } from './dispatch/write-grant.js'
import { WRITE_DOMAIN_DENIED } from './action-errors.js'
import { errorText } from './util.js'

/**
 * slug 工厂：序号**按派发器实例**计数（不再进程级共享）——两个实例互不影响，
 * 各自第一次调用都从 1 开始；同一实例内连续调用照旧递增不重名。
 */
const createSlugify = () => {
  let counter = 0
  return title => {
    const ascii = String(title ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    counter += 1
    return ascii === '' ? `task-${Date.now()}-${counter}` : `${ascii.slice(0, 32)}-${counter}`
  }
}

const sleep = ms => ms <= 0 ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, ms))
const noop = () => {}

/** 宿主预设错误（`agent-preset/not-found` / `agent-preset/invalid` …）：派发层必须原样上抛，不包成 WORKER_START_FAILED。 */
const isAgentPresetError = error => {
  const code = error?.code
  if (typeof code === 'string' && code.startsWith('agent-preset/')) return true
  return typeof error?.message === 'string' && error.message.includes('agent-preset/')
}

/**
 * `sendMessage` 返回值归一（X4）：`{messageId}` / `{id}` / 裸字符串都收成 `string | undefined`。
 * 归一后的 string 才进计划写入意图的 `messageId` / `sentCache` / followup 行 `meta.messageId`（幂等链的同一口径）。
 */
export const normalizeMessageId = raw => {
  if (typeof raw === 'string') return raw === '' ? undefined : raw
  const value = raw?.messageId ?? raw?.id
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 两个目录是否同一个：Windows 大小写不敏感；解析失败就按原串比较。 */
export function sameDirectory(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  try {
    const a = resolvePath(left)
    const b = resolvePath(right)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    return left === right
  }
}

export const PLAN_PROTECTION_UNAVAILABLE = 'PLAN_PROTECTION_UNAVAILABLE'
export const planProtectionError = (reason = '宿主没有可验证的计划保护通道') => Object.assign(new Error(reason), { code: PLAN_PROTECTION_UNAVAILABLE })
const overlaps = (a, b) => [relative(a, b), relative(b, a)].some(rel => rel === '' || (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)))

export function createSubagentDispatcher({ subagents, agent, getAgent, agentById, provider = 'spawn', workerPreset, workerStartPrompt = '', llm, retryDelaysMs = [1000, 2000, 4000], onWarn = noop, onEvent = noop, agents, sessions, sandboxPolicy, onSessionCreated, onAgentCreated, sessionWaitMs = 5000, goalBridge, writableRootJudge, artifactDirectoryOf, artifactProtectionJudge, rolePresetOf, verifiedPlanStartup, taskForSession }) {
  // slug 序号本实例私有（spawn 的默认 label 与对外 slug() 共用同一份计数）。
  const slugify = createSlugify()
  // 协调者解析（parent.js）与 worker 钉校验（worker.js）：判定都在子模块里，这里只装配。
  const { requireAgent, parentSessionId, listChildren } = createParentResolver({ agent, getAgent, agentById, agents, subagents })
  const { validateWorker } = createWorkerGuard({ subagents, provider, llm })
  // 子会话登记簿（children.js）：沙箱档位 / live activation / 投递幂等缓存。
  const registry = createChildRegistry()
  const {
    live, readOnlyChildren, fullAccessChildren, planChildren, defaultChildren,
    sentCache, clearSentCacheFor, trimSentCache, forgetChild,
  } = registry
  /** 审计事件出口：任何阶段都不能让事件消费方把投递/授予带崩。 */
  const safeEvent = (event, fields) => {
    try {
      onEvent(event, fields)
    } catch { /* 审计事件失败不能外溢 */ }
  }

  // 子会话服务读取 + 沙箱模式注入（sandbox.js）；计划模式控制（plan-mode.js）。
  const {
    childSessionOf, childAgentOf, sandboxPolicyOf, ensureSandboxMode, ensureReadOnly, sandboxModeFor,
    resolveChildSession, ensureModeReady, ensureReadOnlyReady, ensurePlanReady,
  } = createSandboxControl({ registry, agents, sessions, sandboxPolicy, onSessionCreated, sessionWaitMs, onWarn, onEvent })
  const planMode = createPlanModeControl({ childAgentOf, onWarn })
  const reservations = new Map()
  let creationListener = false
  const protectPlan = (created, repository) => {
    if (!created.session || created.session.id !== created.id || !planMode.installGuard(created.id, created)) return false
    const policy = sandboxPolicyOf()
    const getPolicy = () => policy?.resolve?.({ session: created.session })
    const effective = getPolicy()
    const repo = realpathSync(repository)
    const roots = effective?.additionalWritableRoots ?? []
    if (typeof effective?.workspaceRoot !== 'string' || !Array.isArray(roots)) return false
    const intersects = [effective.workspaceRoot, ...roots, tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])]
      .map(root => realpathSync(root)).some(root => overlaps(root, repo))
    const mode = intersects ? 'read-only' : 'workspace-write'
    ensureSandboxMode(created.id, mode, created.session)
    if (getPolicy()?.mode !== mode) return false
    planMode.apply(created.id, true, created)
    return true
  }

  /** 任务终态/停止：guard + 计划登记一起收口（不再在后续 agent/created 里重新进入计划模式）。 */
  const releasePlan = childId => {
    planChildren.delete(childId)
    planMode.release(childId)
    // S11：终态/stop 连「已批准待授予」的写入意图与幂等缓存一起删（别留下永远 switching 的幽灵行）。
    writeGrant.releaseApproval(childId)
    clearSentCacheFor(childId)
  }
  const writeGrant = createWriteGrant({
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
  })
  const writeDomainError = text => writeGrant.writeDomainError(text)
  /** 判定被拒（spawn 前置 / send preflight）→ 返回错误对象；放行/无判定返回 undefined。 */
  const deniedChild = (taskId, directory, sessionId) => writeGrant.deniedChild(taskId, directory, sessionId)

  const grantArtifactRoot = (childId, taskId) => writeGrant.grantArtifactRoot(childId, taskId)

  // 可写根授予、写域判定与计划写入意图统一收口在 dispatch/write-grant。
  const ensureWritableRoot = (childId, target, options) => writeGrant.ensureWritableRoot(childId, target, options)

  const retryPlanGrant = (target, input) => writeGrant.retryPlanGrant(target, input)
  const planWriteInfo = target => writeGrant.planWriteInfo(target)
  const replayGrant = (target, facts) => writeGrant.replayGrant(target, facts)

  // agent/created 早于首个模型请求，能压掉「首回合还没设只读/可写」的窗口。
  //
  // 监听器在 grant chokepoint 定义之后注册：approved 分支要先于 `sandboxModeFor` / `mode===undefined`
  // 的提前 return 生效，且整段 try/catch、绝不抛错、返回恒 undefined。
  //
  // 宿主事实（H1）：`agent/created` 是 cordis serial —— 逐条 await、不吞错；任一监听器 throw 都会让
  // `announce` reject → `submitMaterialized` 不执行 → **投递不发生**。所以我们的监听器：
  //   1) 整段 try/catch，绝不抛错；2) 所有分支返回 undefined（返回非 undefined 即 bail）；
  //   3) 绝不 append read-only（补偿只在 post-send 做）；4) 绝不删写入意图（只改 state/reason）。
  // approved 分支必须放在 `sandboxModeFor` 与 `mode===undefined` 的提前 return **之前**：计划任务批准后
  // `planChildren` 已被 releasePlan 清掉，按沙箱表查就是 undefined，提前 return 会让 hook 永远不授予。
  if (typeof onAgentCreated === 'function') {
    try {
      onAgentCreated(created => {
        const reservation = reservations.get(created?.id)
        if (reservation) {
          try {
            reservation.ready = protectPlan(created, reservation.repository)
          } catch { reservation.ready = false }
          if (!reservation.ready) {
            reservation.error = planProtectionError('首次计划激活未能验证实际沙箱或退出计划守卫')
            reservation.abort.abort(reservation.error)
          }
          return undefined
        }
        let approval = false
        try {
          if (created?.id === undefined) return undefined
          approval = writeGrant.hasApproval(created.id)
          if (approval && created.session !== undefined) {
            // 即使上一次已 granted 也对**当前 Session 对象**重做一次幂等授予：
            // 被其它 listener 抛错中止的 activation、或冷恢复换了 Session 后，旧 disposer 不再生效。
            writeGrant.applyPendingGrant(created.id, created.session, { compensateOnFailure: false })
          }
          // An existing plan session must not fall through to the ordinary mode injector.
          if (planChildren.has(created.id) || taskForSession?.(created.id)?.plan_first) return undefined
          const mode = sandboxModeFor(created.id)
          if (mode === undefined) return undefined
          ensureSandboxMode(created.id, mode, created.session)
        } catch (error) {
          // 只记录：外抛会 reject announce → 投递不发生。
          if (approval) writeGrant.markApprovalSwitching(created.id, 'hook-error')
          onWarn(`dsh-orchestrator: approved 写权限提前授予失败（已降级 switching）：${errorText(error)}`)
        }
        return undefined
      })
      creationListener = true
    } catch (error) {
      onWarn(`dsh-orchestrator: 订阅 agent/created 失败：${errorText(error)}`)
    }
  }

  // activation 结算跟踪（activation.js）：settled / failed 事件与登记簿清理都在那里。
  const { track } = createActivationTracker({ registry, planMode, onEvent })
  // 当前宿主未声明计划启动保护契约；仅有监听器不构成能力证明。
  const canProtectPlanStartup = () => {
    try { return creationListener && verifiedPlanStartup?.(provider) === true } catch { return false }
  }

  return {
    canProtectPlanStartup,
    slug(title) {
      return slugify(title)
    },
    async spawn({ name, label, prompt, signal, taskId, cwd, readOnly, planFirst, access, goal, coordinatorSession, worker, canStart, agentPreset: presetOverride }) {
      if (planFirst === true && !canProtectPlanStartup()) throw planProtectionError()
      // 0.36.0：parent = 派这条任务的协调者（创建者）；它没打开 → 直接可读失败（不回落主协调者）。
      const parent = requireAgent(coordinatorSession)
      // agent 已创建但 session 还没挂上时，平台 startActivation 会在 parent.session 上取 .id 抛 TypeError；
      // 这里先给可读错误，并由 queue 当成可重试（等会话就绪）。
      if (parent?.session === undefined || parent.session === null) {
        throw new Error('协调者会话尚未就绪（agent.session 为空），稍后重试')
      }
      if (parent.id === undefined) throw new Error('协调者会话缺少 id，稍后重试')
      const agentOptions = worker === undefined ? undefined : await validateWorker(worker, signal, parent)
      if (worker !== undefined) {
        signal?.throwIfAborted()
        if (canStart?.() === false || requireAgent(coordinatorSession) !== parent) throw workerError('WORKER_START_CANCELLED')
      }
      const childId = randomUUID()
      // 只读任务：在开始创建前记下 childId，agent/created 时立刻设沙箱；激活返回后再补一次幂等设置。
      if (readOnly === true) readOnlyChildren.add(childId)
      // 完整访问（access:'full'）：同一条注入路径换成 danger-full-access。只认显式 'full'。
      const fullAccess = access === 'full' && readOnly !== true && planFirst !== true
      if (fullAccess) fullAccessChildren.add(childId)
      // P8 计划任务：同一机制（只读沙箱是硬拦），另外在 agent 作用域置 plan mode + 装 exit guard。
      if (planFirst === true) planChildren.add(childId)
      // 普通任务：显式钉 workspace-write（主会话可能被钉成 read-only，宿主会把父会话覆盖种进来）。
      if (readOnly !== true && planFirst !== true && !fullAccess) defaultChildren.add(childId)
      // 目标目录优先；没给就沿用父会话 cwd（保持旧行为）。
      const baseCwd = cwd ?? parent.session?.header?.cwd
      const reservation = planFirst === true ? { abort: new AbortController(), repository: baseCwd } : undefined
      const activationPrompt = [{ type: 'text', text: workerStartPrompt + String(prompt ?? '') }]
      // 子会话显式用 worker 预设，绕开 composeFrom 继承协调者的 preset restrict（探针 §1）。
      // 角色预设通道（阶段 1）：per-call `agentPreset` 优先（queue 按任务角色给），没给才用 worker 预设。
      // 只有 spawn provider 支持 agentPreset；fork 没有该能力，带上去会被平台拒绝（UNSUPPORTED_CAPABILITY）。
      const agentPreset = provider === 'spawn' ? { agentPreset: presetOverride ?? workerPreset ?? 'dsh-orchestrator-worker' } : {}
      const location = baseCwd === undefined ? {} : { cwd: baseCwd }
      const base = {
        provider,
        label: label ?? name ?? slugify(String(prompt ?? '').slice(0, 20)),
        delivery: 'caller',
        signal: reservation ? AbortSignal.any([reservation.abort.signal, ...(signal ? [signal] : [])]) : signal ?? new AbortController().signal,
        childId,
      }
      // DSH 0.2.2-rc.3（当前桌面）的 startActivation 是扁平 spec：spec.parent/spec.prompt/…
      const spec = { ...base, parent, prompt: activationPrompt, ...(agentOptions === undefined ? {} : { agentOptions }), ...agentPreset, ...location }
      // rc.1 及更早：旧平台读 spec.request.*，扁平字段会被忽略。
      const legacySpec = {
        ...base,
        request: { parent, prompt: activationPrompt, ...agentPreset, ...location },
      }
      const shapeError = error => /reading '(parent|request)'|spec\.(parent|request)|request\.parent/.test(error?.message ?? '')
      let activation
      // 写域 chokepoint：起子会话之前最后判一次（动作层 guard 是快速失败，这里才是唯一授予点）。
      // 拒绝 → 一个子会话都不起，直接把可读拒绝抛给 queue（走既有非可重试分支标 failed + 通知）。
      if (readOnly !== true && planFirst !== true) {
        const protection = artifactProtectionJudge?.({ taskId, session: parent.session, target: cwd, access })
        if (protection?.ok === false) throw writeDomainError(protection.reason)
        const denied = deniedChild(taskId, cwd)
        if (denied !== undefined) throw denied
      }
      onEvent('subagent.spawn.requested', { taskId, detail: { childId, label: spec.label, provider } })
      if (reservation) reservations.set(childId, reservation)
      try {
        try {
          activation = await subagents.startActivation(spec)
          if (reservation && (!reservation.ready || activation.childId !== childId)) throw planProtectionError()
        } catch (error) {
          if (reservation) throw reservation.error ?? error
          // agent-preset/*（角色预设没注册 / 预设 broken）必须原样上抛：包成 WORKER_START_FAILED 会吞掉真实原因，
          // 队列只看到「启动失败」，排障时无从下手。
          if (isAgentPresetError(error)) throw error
          if (worker !== undefined) {
            if (error?.code === 'ACTIVATION_LIMIT_REACHED') throw workerError('ACTIVATION_LIMIT_REACHED')
            throw workerError('WORKER_START_FAILED')
          }
          if (!shapeError(error)) throw error
          // 升级前的旧安装：扁平 spec 读不到 request.parent，回退一次旧包装。
          onEvent('subagent.spawn.legacy-spec', { taskId, detail: { childId, error: error?.message ?? String(error) } })
          activation = await subagents.startActivation(legacySpec)
        }
      } catch (error) {
        // 两次都失败：清掉只读/计划/完整访问/普通登记，别攒废弃 UUID。
        readOnlyChildren.delete(childId)
        fullAccessChildren.delete(childId)
        planChildren.delete(childId)
        defaultChildren.delete(childId)
        if (reservation) planMode.release(childId)
        throw error
      } finally { reservations.delete(childId) }
      onEvent('subagent.spawn.accepted', {
        taskId,
        sessionId: activation.childId,
        detail: { childId: activation.childId, messageId: activation.messageId ?? null, provider },
      })
      // 结算事件带上 taskId：台账按任务精确回写，不依赖 session_id 反查。
      activation.taskId = taskId
      track(activation)
      if (readOnly === true) ensureReadOnlyReady(activation.childId)
      // 完整访问：同一入口（ensureModeReady），只读/计划优先，互斥由 tools 层在创建期就拦住。
      if (fullAccess) ensureModeReady(activation.childId, 'danger-full-access')
      // 普通任务：激活返回后再幂等补一次（agent/created 可能早于会话入表；已有同模式会跳过）。
      if (defaultChildren.has(activation.childId)) ensureModeReady(activation.childId, 'workspace-write')
      // P8：计划阶段走 workspace-write（$TMPDIR/scratch 可写），但 target 可写根**批准前不注册**（见下方
      // ensureWritableRoot 的条件）——仓库因此物理不可写。plan mode 与 guard 尽量在激活返回时就装上，
      // agent 还没进表时由 agent/created 那条路补（不阻塞派发）。
      if (planFirst === true && !reservation) {
        ensurePlanReady(activation.childId)
        planMode.installGuard(activation.childId)
        const applied = planMode.apply(activation.childId, true)
        onEvent('subagent.plan-mode.entered', {
          sessionId: activation.childId,
          detail: { planMode: applied.outcome ?? null, reason: applied.ok === true ? null : (applied.reason ?? null) },
        })
      }
      // 目标目录才需要补可写根；只读任务绝不能注册可写根（否则「只读」有后门）。
      // 计划任务同理：批准前不注册，批准后的续派由 send() 按 readOnly=false 补。
      // 完整访问任务照旧注册（danger-full-access 下它用不上，只当注入失败时的兜底可写面）。
      if (readOnly !== true && planFirst !== true && typeof cwd === 'string' && cwd !== '') {
        const granted = await ensureWritableRoot(activation.childId, cwd, { wait: true, taskId, phase: 'spawn' })
        // 竞态兜底：判定在授予前又变了 → 尽力收掉刚起的子会话，再抛同一 code（不留白占并发位的孤儿）。
        if (granted.ok !== true && granted.denied === true) {
          try {
            await activation.dispose?.()
          } catch (error) {
            onWarn(`dsh-orchestrator: 写域被拒后收子会话失败：${errorText(error)}`)
          }
          forgetChild(activation.childId)
          throw writeDomainError(granted.text)
        }
        if (granted.ok !== true) onWarn(`dsh-orchestrator: 登记 target 可写根失败：${granted.text}`)
      }
      if (readOnly !== true && planFirst !== true) grantArtifactRoot(activation.childId, taskId)
      // G1：子会话起来后声明式建 goal（create + disarm，不驱动续轮）。
      // 不 await：goal 服务不可用/子 agent 晚出现都不能拖慢派发；桥内部吞错。
      if (goalBridge !== undefined && typeof goalBridge.attach === 'function' && typeof goal === 'string' && goal.trim() !== '') {
        void Promise.resolve(goalBridge.attach(taskId, activation.childId, goal)).catch(error => {
          onWarn(`dsh-orchestrator: 创建子会话目标失败：${errorText(error)}`)
        })
      }
      return { id: activation.childId, name: spec.label, sessionId: activation.childId, target: activation.childId }
    },
    // access 是尾部可选参数（新参数只追加不改位置：老调用方按位置传 readOnly/objective 不受影响）。
    // options（第 9 参，X5）：`{ planApproved?, planPhase?, messageId?, attemptKey?, coordinatorSession? }`
    //   - planApproved：已批准计划任务的续派 → 先关 plan mode，再在 post-send 授予可写根；
    //   - planPhase（'workspace-write' | 'read-only'，由 `plan-mode.planPhaseMode` 算）：计划阶段续派用，
    //     只在 `readOnly===true` 时生效 —— 把沙箱补成 workspace-write（scratch 可写），**仍不注册可写根**；
    //     漏传/传 'read-only' 就退回只读（安全方向的降级）；
    //   - messageId / attemptKey：同一逻辑投递的重放（跨重启靠 followup 行 meta.messageId）→ 只重试授予，不再投递；
    //   - coordinatorSession（0.36.0）：任务台账里的 coordinator_session —— parent/默认 cwd 按它取，
    //     创建者没打开时给可读失败（不静默用主协调者顶替）。
    async send(target, message, signal, targetDir, taskId, readOnly, objective, access, options = {}) {
      const opts = options ?? {}
      const facts = taskForSession?.(target)
      if (planChildren.has(target) || facts?.plan_first || opts.planApproved === true || opts.planPhase === 'workspace-write') throw planProtectionError()
      const coordinatorSession = typeof opts.coordinatorSession === 'string' && opts.coordinatorSession !== ''
        ? opts.coordinatorSession
        : undefined
      const replayId = typeof opts.messageId === 'string' && opts.messageId !== '' ? opts.messageId
        : typeof opts.attemptKey === 'string' && opts.attemptKey !== '' ? sentCache.get(opts.attemptKey) : undefined
      // 新投递先查原协调者；回执重放保留原有的保护检查和会话回退。
      const parent = replayId === undefined ? requireAgent(coordinatorSession) : undefined
      if (readOnly !== true) {
        const protection = artifactProtectionJudge?.({ taskId, session: childSessionOf(target) ?? (parent ?? requireAgent(coordinatorSession)).session, target: targetDir, access })
        if (protection?.ok === false) throw writeDomainError(protection.reason)
      }
      // 0) 幂等：已有一条「同一次投递」的记录 → 只按运行期事实补授予并返回原 messageId，绝不二次 sendMessage。
      //    只读/计划未批准的任务在这里**不授予**（P0-3）：否则重放一次就能绕过「批准前不切可写」。
      if (replayId !== undefined) {
        if (facts?.id === taskId && facts.plan_first === false && !facts.read_only) await replayGrant(target, { taskId, targetDir, readOnly, messageId: replayId })
        return replayId
      }
      // 1) 投递前 preflight：写域判定被拒 → 消息**不外发**（投递之后注册失败只能 warn，无法回滚）。
      // 无 target 的任务按「父会话 cwd」归一：否则两条无 target 的任务会同时从同一个 cwd 写。
      if (readOnly !== true) {
        const denied = deniedChild(taskId, targetDir ?? parent.session?.header?.cwd, target)
        if (denied !== undefined) throw denied
      }
      const planApproved = opts.planApproved === true && readOnly !== true
      // 2) 已批准计划任务：先关 plan mode / 释放 guard，再把「写入意图」登记成 switching（等 post-send 授予）。
      //    顺序写死（v7）：必须在 planChildren 被删之前取 wasPlan，否则 planEvents 里永远没有 set(false)。
      //    失败只记事件/日志，**不阻断投递**（plan mode 是软引导；只读由 grant 决定）。
      if (planApproved) {
        try {
          const wasPlan = planChildren.has(target) || planMode.isApplied(target)
          if (wasPlan) {
            const applied = planMode.apply(target, false)
            releasePlan(target) // 清 planChildren/planMode/guard（也会清旧的写入意图）
            safeEvent('subagent.plan-mode.approved', {
              sessionId: target,
              detail: { planMode: applied.outcome ?? null, reason: applied.ok === true ? null : (applied.reason ?? null) },
            })
          }
          planChildren.delete(target) // 防御性（releasePlan 已清）
          writeGrant.beginApproval(target, {
            targetDir: targetDir ?? parent.session?.header?.cwd ?? '',
            taskId,
          })
        } catch (error) {
          onWarn(`dsh-orchestrator: 续派前关 plan mode 失败（不影响投递）：${errorText(error)}`)
        }
      }
      if (opts.permit && !opts.permit()) throw Object.assign(new Error('议题已变化'), { code: 'QUESTION_STALE' })
      // 3) 只有 sendMessage 失败才算「未投递」。
      const raw = await subagents.sendMessage(parent, target, [{ type: 'text', text: message }], {
        signal: signal ?? new AbortController().signal,
      })
      const messageId = normalizeMessageId(raw)
      // 4) post-send：消息已是事实。**从这里到 return 整段 try/catch，任何异常只 warn，绝不外抛**（option ①）。
      //    否则 action 层会把「已投递」当「失败」、sendReliable 还可能重发同一条消息。
      try {
        // 投递已经是事实：第一件事是把「已投递」告诉调用方（sendReliable 的已投递标记），
        // 之后任何记账/授予异常都不许让它变成「重发一次」。
        if (typeof opts.onDelivered === 'function') {
          try { opts.onDelivered(messageId) } catch { /* 标记回调失败不影响已投递 */ }
        }
        // 投递成功先记事件（代码顺序：投递 → 注册），日志时间序可自证「注册在投递之后」。
        safeEvent('task.message.sent', { taskId, sessionId: target, detail: { targetDir: targetDir ?? null } })
        if (typeof opts.attemptKey === 'string' && opts.attemptKey !== '' && messageId !== undefined) {
          sentCache.set(opts.attemptKey, messageId)
          trimSentCache()
        }
        if (planApproved) writeGrant.setApprovalMessageId(target, messageId)
        // 只读任务续派：resume 后按同一会话日志仍应保留 read-only；这里幂等补一次（已有则跳过）。
        // 计划阶段（opts.planPhase==='workspace-write'）：同样「不注册可写根」，但模式补成 workspace-write
        // （$TMPDIR/scratch 可写）。漏传 planPhase 就回落到 read-only —— 安全方向的降级，不会变成仓库可写。
        if (readOnly === true) {
          if (opts.planPhase === 'workspace-write') ensurePlanReady(target)
          else ensureReadOnly(target)
        }
        // 完整访问续派同理（resume 出的新 Session 对象投影可能还没读回模式；已有则跳过）。
        if (access === 'full' && readOnly !== true) ensureModeReady(target, 'danger-full-access')
        if (readOnly !== true && !planApproved && access !== 'full') ensureModeReady(target, 'workspace-write')
        // 冷恢复/续派时子会话在发送前还取不到，sendMessage 之后才 resolve 出**新的 Session 对象**；
        // 权威授予在这里（hook 只是尽力提前）：投递前的 preflight 已判过，这里失败只改 switching。
        if (readOnly !== true) {
          if (planApproved) {
            const session = childSessionOf(target)
            if (session === undefined) {
              writeGrant.markApprovalSwitching(target, 'post-send-no-session')
              safeEvent('subagent.writable-root.no-session', { taskId, sessionId: target, phase: 'post-send' })
            } else {
              const granted = writeGrant.applyApprovedGrant(target, session, targetDir, taskId, { compensateOnFailure: true })
              if (granted.ok === true) grantArtifactRoot(target, taskId)
            }
          } else {
            const granted = await ensureWritableRoot(target, targetDir, { taskId, phase: 'post-send' })
            if (granted.ok === true) grantArtifactRoot(target, taskId)
            if (granted.ok !== true) {
              safeEvent('subagent.writable-root.post-send-failed', {
                taskId,
                sessionId: target,
                detail: { reason: granted.code ?? granted.skipped ?? null, text: granted.text ?? null },
              })
            }
          }
        }
        // G1：续派后目标文本可能变化 → edit（桥内部比较文本；agent 冷恢复晚出现时等一会儿）。
        if (goalBridge !== undefined && typeof goalBridge.update === 'function' && typeof objective === 'string' && objective.trim() !== '') {
          void Promise.resolve(goalBridge.update(taskId, target, objective)).catch(error => {
            onWarn(`dsh-orchestrator: 更新子会话目标失败：${errorText(error)}`)
          })
        }
      } catch (error) {
        onWarn(`dsh-orchestrator: 投递后记账/授予失败（不影响已投递）：${errorText(error)}`)
      }
      return messageId ?? raw
    },
    async sendReliable(target, message, signal, targetDir, taskId, readOnly, objective, access, options = {}) {
      let lastError
      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
        // 已投递标记：由 send 在 `sendMessage` 成功的那一刻回调置位（投递是事实，之后任何异常都不许重发）。
        // 之前这里是「await send 之后才置位」，catch 里永远读到 false，等于没有保护。
        let delivered = false
        const attemptOptions = { ...(options ?? {}), onDelivered: () => { delivered = true } }
        try {
          const sent = await this.send(target, message, signal, targetDir, taskId, readOnly, objective, access, attemptOptions)
          delivered = true
          return sent
        } catch (error) {
          if (delivered) throw error
          lastError = error
          // 写域被拒是「等别人收尾」的确定结果，重试 3 次只会把拒绝文案糊成「投递失败」。
          if (options?.permit || error?.code === WRITE_DOMAIN_DENIED || error?.code === 'PLAN_PROTECTION_UNAVAILABLE') throw error
          if (attempt < retryDelaysMs.length) {
            onWarn(`续派第 ${attempt + 1} 次投递失败：${error?.message ?? error}`)
            await sleep(retryDelaysMs[attempt])
          }
        }
      }
      const failure = new Error(`投递失败：${lastError?.message ?? lastError}`)
      if (typeof lastError?.code === 'string') failure.code = lastError.code
      throw failure
    },
    /**
     * 已批准计划任务的「重试授予」入口（`task_message({action:'approve'})` 在已 approved 时走这里）。
     * 不投递、不重写审计；底层按当前 live Session 重新判写域 + 切 workspace-write + 注册可写根。
     * 返回 `planWriteInfo`：`{state:'granted'|'switching', reason, messageId, ...}`。
     */
    retryPlanGrant() {
      return { state: 'switching', reason: 'PLAN_PROTECTION_UNAVAILABLE' }
    },
    isReadOnly(target) {
      try {
        const session = childSessionOf(target)
        return session?.id === target && sandboxPolicyOf()?.resolve?.({ session })?.mode === 'read-only'
      } catch { return false }
    },
    freezeWork(target) {
      const session = childSessionOf(target)
      if (!session || typeof session.append !== 'function') return { ok: false }
      writeGrant.release(target)
      try {
        session.append('sandbox/mode', { mode: 'read-only' })
        return { ok: true }
      } catch { return { ok: false } }
    },
    /** 计划写入意图的只读快照（task_detail/诊断）：`{state, reason, messageId, targetDir, taskId, updatedAt}`。 */
    planWriteInfo(target) {
      return planWriteInfo(target)
    },
    /** 有本地 activation 直接 dispose（提前取消）；没有（重启后）走 interrupt。两种都释放可写根。 */
    async stop(target, taskId, coordinatorSession) {
      try {
        const activation = live.get(target)
        if (activation !== undefined) {
          await activation.dispose()
          live.delete(target)
          return
        }
        // rc.3：interrupt(targetSessionId, authority)，authority 只认 { kind: 'ancestor' | 'user' }。
        // 工具层 stop（task_message action:stop）是用户动作，按平台 interruptByUser 的写法传 { kind: 'user' }；裸 agent 不在契约里。
        // rc.1：interruptByParent(childId, parentSessionId, mode)。
        if (typeof subagents.interrupt === 'function') return subagents.interrupt(target, { kind: 'user' })
        // 停止是清理动作：创建者没打开时**不能因此失败**（子会话照样要被中断），退回当前主协调者作 parent。
        let parentId
        try {
          parentId = parentSessionId(coordinatorSession)
        } catch {
          parentId = parentSessionId()
        }
        return subagents.interruptByParent(target, parentId, 'continuable')
      } finally {
        writeGrant.release(target)
        releasePlan(target)
        // 幂等缓存按 taskId 段清（stop 拿得到 taskId；releaseWritableRoots 只有 session，靠容量上限兜底）。
        clearSentCacheFor(taskId)
        // G1：停止 = 放弃该目标，清掉平台 goal（不留下「active」误导后续续派/面板）。
        if (goalBridge !== undefined && typeof goalBridge.clear === 'function') {
          void Promise.resolve(goalBridge.clear(taskId, target)).catch(error => {
            onWarn(`dsh-orchestrator: 清除子会话目标失败：${errorText(error)}`)
          })
        }
      }
    },
    /** 任务进入终态（done/cancelled/orphaned/failed）时由上层调用，释放该会话的可写根。 */
    releaseWritableRoots(target) {
      writeGrant.release(target)
      releasePlan(target)
    },
    members(coordinatorSessionId) {
      return listChildren(parentSessionId(coordinatorSessionId)).catch(error => {
        onWarn(`子会话目录读取失败：${errorText(error)}`)
        return []
      })
    },
    /** 子会话目录：0.36.0 起可按协调者会话取（对账要按名单并集，见 src/reconcile.js）。 */
    catalog(coordinatorSessionId) {
      return listChildren(parentSessionId(coordinatorSessionId))
    },
    has(target) {
      return live.has(target)
    },
    /** 角色预设通道：把注入的解析器透给队列（没注入就是 undefined，队列不传 agentPreset）。 */
    rolePresetOf(task) {
      return typeof rolePresetOf === 'function' ? rolePresetOf(task) : undefined
    },
  }
}

// 派发后端只剩 subagent：`backend` 键已随 P1-A 删除（P0-1 已删 team 实现），这里不再有分派。
export function createDispatcher(options) {
  return createSubagentDispatcher(options)
}

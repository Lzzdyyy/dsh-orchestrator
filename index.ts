// dsh-orchestrator：协调者会话 + 子任务。唯一写入是 $DSH_HOME/state/orchestrator。
import { join } from 'node:path'
import { loadConfig, parseRoles, DEFAULT_WORKER_PRESET } from './packages/surfaces/src/config.ts'
// 内置六角色（模板 + 可覆盖）：生效表 = 内置 + 自定义；落盘只存自定义与改动过的内置覆盖。
import { completeRoleTable } from './packages/runtime/src/builtin-roles.ts'
import { createHostCapabilities } from './packages/kernel/src/host-capabilities.ts'
import { Config, unwrapVolatile } from './packages/kernel/src/config-schema.ts'
import {
  openLedger, failStalePending, findTaskBySession,
  getTask, listTasks,
} from './packages/runtime/src/ledger.ts'
import { artifactProtection } from './packages/runtime/src/artifact/protection.ts'
// P1 去重：正文（简报/回报/最后一条消息）只在宿主会话日志里存一份，台账留借条。
import { createBodySource } from './packages/runtime/src/session-body.ts'
import { createMainSession } from './packages/surfaces/src/main-session.ts'
import { createOnboarding } from './packages/surfaces/src/onboarding.ts'
import { createDispatcher } from './packages/runtime/src/dispatch.ts'
// 角色预设（阶段 1 最小切片）：worker 预设模板 + 角色差异（职责写 persona）+ 窄注册封装。
import { createRolePresetRegistry } from './packages/runtime/src/role-preset.ts'
// P0-2 写域 chokepoint：派发层（spawn/send/queue preflight）注入同一个判定闭包（唯一判定在 write/gate）。
import { decideDispatchGrant } from './packages/runtime/src/write/gate.ts'
// 写域瞬时占位：cleanup/终态要强清占位；合并/并列视图日志走同一个 logger。
import { setWriteHoldLogger } from './packages/runtime/src/write/hold.ts'
import { createTools } from './packages/surfaces/src/tools.ts'
import { createContextObserver } from './packages/surfaces/src/main-context.ts'
import { createMainNav, coordinatorToNavInput, planCoordinatorNav } from './packages/surfaces/src/main-nav.ts'
// 2026-11-23：子会话工具失败监听（只观察 tools/result，不改结果、不拦子会话自我纠错）。
import { createChildToolFailureWatcher } from './packages/runtime/src/child-tool-failure.ts'
import { createGoalBridge } from './packages/runtime/src/goal.ts'
import { createLogger } from './packages/kernel/src/log.ts'
import { startSnapshotLoop } from './packages/runtime/src/snapshot.ts'
import { errorMessage, isObject } from './packages/kernel/src/util.ts'
import { ensureDigest } from './packages/runtime/src/digest.ts'
// 装配分段（apply() 按顺序调用，块内细节见各文件头）：启动自愈 / 交接 / worktree / Team 板 / 能力包 / 通知 / 角色库。
import { runStartupMaintenance } from './packages/surfaces/src/wiring/startup.ts'
import { wireHandoff } from './packages/surfaces/src/wiring/handoff.ts'
import { wireWorktree } from './packages/surfaces/src/wiring/worktree.ts'
import { wireTeamBoard } from './packages/surfaces/src/wiring/team-board.ts'
import { createPackWiring, registerBuiltinPacks } from './packages/surfaces/src/wiring/packs.ts'
import { wireNotifier } from './packages/surfaces/src/wiring/notifier.ts'
import { wireRoles } from './packages/surfaces/src/wiring/roles.ts'
import { createLifecycle } from './packages/surfaces/src/wiring/lifecycle.ts'
import { wirePanel } from './packages/surfaces/src/wiring/panel.ts'
// policy 面已拆到 surfaces/coordinator-policy；入口继续 re-export，既有 import 路径（测试/外部）不变。
export {
  COORDINATOR_DENY, COORDINATOR_POLICY, renderCoordinatorPolicy, renderInteractionPolicy,
  renderWorktreePolicy, renderWriteGuardPolicy, resetPolicyDropWarnings,
} from './packages/surfaces/src/coordinator-policy.ts'
// 入口装配的模块化拆分：上下文类型 / 协调者视图 / 工具面 / 提示词 / 失败监听 / 启动恢复 / 能力快照。
import { createCoordinatorView } from './entry/coordinator-view.ts'
import { createCoordinatorSurface } from './entry/coordinator-surface.ts'
import { wirePrompts } from './entry/prompts.ts'
import { wireToolFailureWatcher } from './entry/tool-failure.ts'
import { recoverStartup } from './entry/startup-settle.ts'
import { logHostCapabilities } from './entry/host-report.ts'
import type {
  AgentPresetsPresetService, CoordinatorAgent, HostLlmRegistry, OrchestratorPluginContext, SessionEventView,
} from './entry/context.ts'
export type { OrchestratorPluginContext, PluginToolsService } from './entry/context.ts'
import type { RoleRow } from './packages/runtime/src/builtin-roles.ts'
import type { Task } from './packages/runtime/src/ledger/tasks.ts'
import type {
  MainSession, MainSessionAgentsService, MainSessionController, MainSessionPersistenceService,
  MainSessionPermissionPresetsService, MainSessionSessionsService, MainSessionWorkspacesService,
} from './packages/surfaces/src/main-session.ts'
import type {
  AgentPresetsLike, PersistenceLike, SessionQueryLike, TokenMeter,
} from './packages/surfaces/src/main-context/facts.ts'
import type { SessionsStore, UserQuestionsService } from './packages/surfaces/src/main-context/observer.ts'
import type { RolePresetHost } from './packages/runtime/src/role-preset.ts'
import type { DigestSchedule } from './packages/runtime/src/digest.ts'
import type { SandboxPolicyLike, SessionLike, SessionsService as DispatchSessionsService, SubagentsService } from './packages/runtime/src/dispatch/parent.ts'
import type { ProtectionPolicy } from './packages/runtime/src/artifact/protection.ts'
import type {
  GoalBridgeLike, SessionQueryService, SessionsService as ToolsSessionsService,
  WorkspaceService,
} from './packages/surfaces/src/tools/deps.ts'
import type { QueueHandle } from './packages/runtime/src/queue.ts'
import type { StartupReconciler } from './packages/runtime/src/reconcile.ts'
import type { ArtifactDeliveryInput } from './packages/runtime/src/artifact/delivery.ts'
import type { PacksServiceAccessor } from './packages/surfaces/src/wiring/packs.ts'
import type { LifecycleServiceAccessor } from './packages/surfaces/src/wiring/lifecycle.ts'

export const name = 'dsh-orchestrator'
export const inject = ['tools', 'agents', 'systemPrompt', 'subagents']

// 配置 schema：Cordis 从插件模块的 `Config` 导出读取，决定插件页上能看到/能改哪些字段。
// 字段规格的单一事实源在 src/config-fields.js；这里只做投影，不参与运行时归一化。
export { Config }

// 上下文类型见 entry/context.ts（入口原样再导出；apply 按需收窄）。


export async function apply(ctx: OrchestratorPluginContext, rawConfig: Record<string, unknown> = {}): Promise<void> {
  const warnings = (message: string): void => { ctx.logger?.warn?.(message) }
  // Cordis 会把 `Config` 里标了 volatile 的字段包成带 `.get()` 的对象传进来（见 src/config-schema.js
  // 文件头第 3 条）。不解包的话 loadConfig 的类型判断会全部失效、用户的配置被无声丢弃。
  const flatConfig = unwrapVolatile(rawConfig)
  // 角色库运行时视图：保留 volatile 引用、每次读 `.get()`——`configEditor.edit` 写入后 Loader 原地更新
  // 引用，所以同一进程的下一次 list / task_create / L1 渲染就能看到新角色（无需重启、无需重载插件）。
  const rolesRef: unknown = rawConfig.roles
  const rolesText = (): string => {
    const getter = isObject(rolesRef) && typeof rolesRef.get === 'function' ? rolesRef.get as () => unknown : undefined
    const value = getter === undefined ? rolesRef : getter.call(rolesRef)
    return typeof value === 'string' ? value.trim() : ''
  }
  // 生效表 = 内置六角色 + 配置里的自定义/覆盖行（`completeRoleTable`）：L1 目录、role_manage、面板、
  // task_create 查表看到的都是这一份；配置串只存「自定义角色 + 改动过的内置覆盖」。
  const currentRoles = (): RoleRow[] => completeRoleTable(parseRoles(rolesText()))
  // 已删除的配置键（P1-A 41 → 35）在加载时各 warn 一次：旧 profile 不用改也能跑，但用户能看见哪个键失效了。
  const config = loadConfig(flatConfig, { onWarn: warnings })
  // P0-2b：宿主耦合统一走访问层（10 类）。首片接线「日志路径 + 版本自检」，P2-4 接线 `agentTeams`
  // （官方 Team 板只读互通）；其余访问器已就绪、消费点分批迁移（剩余清单见 docs/compat.md）。这里不改变任何既有行为。
  const host = createHostCapabilities(ctx, { onWarn: warnings })
  const dir = host.stateDir()
  const db = await openLedger(dir)
  /** 宿主服务访问口（未注册/未就绪返回 undefined；服务形状由各装配模块各自声明）。 */
  const service = (name: string): unknown => host.service(name)
  /** 按调用方声明的接口取宿主服务（与既有装配模块同口径：宿主契约由调用方保证）。 */
  const serviceAs = <T>(name: string): T | undefined => {
    const value = service(name)
    return value === undefined || value === null ? undefined : value as T
  }
  // 能力包 / 生命周期两个装配模块把服务访问口声明成重载形状；运行时就是同一个 host.service。
  const packsService = service as PacksServiceAccessor
  const lifecycleService = service as LifecycleServiceAccessor
  /** 宿主 `agents` 注册表（只读 get；非对象按「没有服务」降级）。 */
  const agentsRegistry = (): { get?: (id: string) => CoordinatorAgent | undefined } | undefined => {
    const value = host.agents()
    return value !== null && typeof value === 'object' ? value as { get?: (id: string) => CoordinatorAgent | undefined } : undefined
  }
  /** 宿主 agent 对象按只读面原样收窄（不改写对象本身）。 */
  const coordinatorAgent = (value: unknown): CoordinatorAgent | undefined =>
    value !== null && typeof value === 'object' ? value as CoordinatorAgent : undefined
  /** 字符串字段（其余类型按缺省处理）。 */
  const stringOf = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

  // workerPreset 写错（大写/空格/不合法字符）会被归一化回落：明确告诉用户实际用的是哪个。
  // 注意用解包后的值：原始 rawConfig 里的 workerPreset 可能是 Volatile 包装，JSON.stringify 会得到 `{}`。
  const rawWorkerPreset = flatConfig.workerPreset
  if (rawWorkerPreset !== undefined && config.workerPreset === DEFAULT_WORKER_PRESET && rawWorkerPreset !== DEFAULT_WORKER_PRESET) {
    warnings(`dsh-orchestrator: workerPreset=${JSON.stringify(rawWorkerPreset)} 不是合法预设 id（小写字母/数字/连字符），已回落到 ${DEFAULT_WORKER_PRESET}`)
  }
  const logger = createLogger({ stateDir: dir, onWarn: warnings })
  // 启动期自愈与迁移（轮换残留 / 协调者名单 / 旧偏好 / 记忆生命周期 / 宿主版本自检）：src/wiring/startup.js。
  runStartupMaintenance({ db, config, logger, warnings, host })

  // 能力包（0.32.0，P2）：内置包运行时注册 + 包仓库/预设注册器：src/wiring/packs.js。
  const { packStore, presetRegistry, capabilityPacksDesktop, builtinPackState } =
    await registerBuiltinPacks({ config, dir, logger, host: { service: packsService }, warnings })

  // 状态迁移审计 + 交接契约 v1 的两个进程级入口：src/wiring/handoff.js。
  const { disposeHandoffSink } = wireHandoff({ db, dir, logger, warnings })
  // worktree 服务 + 终态清理 wrapper（唯一登记判据处）：src/wiring/worktree.js。
  const { worktreeService, cleanupWorktree } = wireWorktree({ db, config, logger, warnings })
  // 平台 goal 接入（G1）：能力缺失时桥不可用，所有钩子静默 no-op；不阻塞派发/续派/结算。
  const goalBridge = createGoalBridge({
    db,
    goals: () => host.goals(),
    agents: () => host.agents(),
    onAgentCreated: handler => ctx.on?.('agent/created', ({ agent } = {}) => handler(agent)),
    onWarn: warnings,
    onEvent: (event, fields) => logger.log(event, fields),
  })
  /** 派发/工具层的 goal 桥入参允许任务 id 缺省；goal 桥实现只接受字符串（派发路径总是有 id）。 */
  const goalBridgePort: GoalBridgeLike = {
    attach: (taskId, sessionId, objective) => typeof taskId === 'string' ? goalBridge.attach(taskId, sessionId, objective) : undefined,
    update: (taskId, sessionId, objective) => typeof taskId === 'string' ? goalBridge.update(taskId, sessionId, objective) : undefined,
    clear: (taskId, sessionId) => typeof taskId === 'string' && typeof sessionId === 'string' ? goalBridge.clear(taskId, sessionId) : undefined,
  }
  if (ctx.tools === undefined) warnings('dsh-orchestrator: 缺少 tools 服务，工具注册/白名单/guard 不可用')
  else if (typeof ctx.tools.guard !== 'function') warnings('dsh-orchestrator: tools.guard 缺失，wait_agent 执行期拦截不可用')
  if (ctx.systemPrompt === undefined) warnings('dsh-orchestrator: 缺少 systemPrompt 服务，协调者等待禁令只剩执行期 guard')
  const cleanup = failStalePending(db, { staleMinutes: config.staleMinutes })
  if (cleanup.count > 0) logger.log('cleanup.pending', { detail: { count: cleanup.count, taskIds: cleanup.ids } })
  // 每天一份台账快照（VACUUM INTO），保留 N 天；失败只 warn，不影响插件加载。
  const stopSnapshots = startSnapshotLoop(db, dir, {
    retentionDays: config.snapshotRetentionDays,
    onCreated: result => logger.log('snapshot.created', { detail: { path: result.path } }),
    onError: error => warnings(`dsh-orchestrator: 台账快照失败：${errorMessage(error)}`),
  })
  // 协调者名单的运行时视图（台账名单 + 宿主 agents 在线状态）：entry/coordinator-view.ts。
  const { resolvedCoordinatorIds, resolvedCoordinatorId, isChildLive, resolveCoordinator, coordinatorAgentOf, coordinatorStatus } =
    createCoordinatorView({ db, config, agents: agentsRegistry })

  // 官方 Team 板只读视图 + 确认反写 sink：src/wiring/team-board.js。
  const { teamBoard, disposeTeamBoardSink } = wireTeamBoard({ host, logger, warnings, resolveCoordinator })

  // 协调者工具面（白名单 restrict + 执行层 guard + 自动化能力诊断）：entry/coordinator-surface.ts。
  const { checkScheduleCapability, scheduleRestriction, flushPendingRestriction, restrictionDisposers, guardDisposer } = createCoordinatorSurface({
    tools: ctx.tools,
    schedule: () => host.schedule(),
    coordinatorIds: resolvedCoordinatorIds,
    warn: warnings,
  })

  // 主会话：固定入口创建/打开唯一协调者会话；不再由 task_create 自动绑定。
  // 服务用 getter 惰性取：cordis 并发加载条目，apply 时服务可能还没就绪（同上 connection）。
  // P1 正文去重（0.30.1）：台账只存借条，正文按需从宿主会话日志冷读。
  // 这里是**唯一**装配点（tools / 面板 detail 共用同一个读取器与缓存），读不到一律降级为摘要。
  const bodySource = createBodySource({
    sessions: () => service('sessions'),
    sessionPersistence: () => service('sessionPersistence'),
    logger: { warn: warnings },
  })
  // 0.25.0：上下文观测 + 压力提醒（**只读 + 只提问**：不调 compactNow、不自动换会话）。
  // 观测在「打开主会话」后异步跑一次；压力到 `contextPressureThreshold` 时用宿主 userQuestions 弹问题卡。
  // 用户选「新建协调者会话」才代建（requestNewCoordinator → mainSession.createCoordinatorSession）。
  // t-a79e12d8：代建/切指针后的「跳到新会话」只能客户端做（宿主 uiWorkspace.openSession 在浏览器里），
  // 所以这里只记一条进程内待办（main-nav 端点轮询），服务端不假装能导航。
  // 赋值在下面的 createMainSession()；超前定义的闭包（压力代建）只在打开后才会被调用。
  let mainSession!: MainSession
  const mainNav = createMainNav({ log: (event, fields) => logger.log(event, fields) })
  const contextObserver = createContextObserver({
    db,
    config,
    tokenMeter: () => serviceAs<TokenMeter>('tokenMeter'),
    persistence: () => serviceAs<PersistenceLike>('sessionPersistence'),
    sessionQuery: () => serviceAs<SessionQueryLike>('sessionQuery'),
    agentPresets: () => serviceAs<AgentPresetsLike>('agentPresets'),
    sessions: () => serviceAs<SessionsStore>('sessions'),
    userQuestions: () => serviceAs<UserQuestionsService>('userQuestions'),
    // 有非终态任务时延后提醒（不弹卡、不写 asked、不占 band）：在跑任务的回报还投给旧协调者会话。
    activeTasks: () => listTasks(db, { active: true }),
    requestNewCoordinator: async () => {
      const result = await mainSession?.createCoordinatorSession?.({ source: 'pressure-reminder' })
      // 成功 → 一条「跳到新会话」待办；失败 → 一条可读提示（旧主会话保持不动，指针没切）。
      const pending = planCoordinatorNav(coordinatorToNavInput(result))
      if (pending !== null) mainNav.publish(pending)
      if (result?.ok === true) {
        contextObserver.clearAlert({ reason: 'created' })
        try { await ensureDigestFor(result.sessionId) } catch (error) {
          warnings(`dsh-orchestrator: 新协调者会话的日报重建失败：${errorMessage(error)}`)
        }
      }
      return result
    },
    log: (event, fields) => logger.log(event, fields),
    onWarn: warnings,
  })
  mainSession = createMainSession({
    db,
    config,
    agents: () => serviceAs<MainSessionAgentsService>('agents'),
    sessionController: () => serviceAs<MainSessionController>('sessionController'),
    workspaces: () => serviceAs<MainSessionWorkspacesService>('workspaceRegistry'),
    sessions: () => serviceAs<MainSessionSessionsService>('sessions'),
    // 打开主会话时回答「台账首位那条会话还在不在存储里」：宿主重启后它没被加载（sessions.get 拿不到），
    // 但会话本身还在——不能据此重建，否则一次重启就把主协调者换成新建的空会话。
    persistence: () => serviceAs<MainSessionPersistenceService>('sessionPersistence'),
    // C：主会话权限徽标一致性——协调者会话的 permission preset 钉成宿主出厂预设 read-only
    // （沙箱只读 + 审批 ask）。普通任务子会话由 dispatch 显式钉 workspace-write，不受影响。
    permissionPresets: () => serviceAs<MainSessionPermissionPresetsService>('permissionPresets'),
    presetFor: agent => serviceAs<AgentPresetsPresetService>('agentPresets')?.presetForSession?.(agent?.session),
    selectPreset: (agent, presetId) => {
      const presets = serviceAs<AgentPresetsPresetService>('agentPresets')
      if (typeof presets?.select !== 'function') throw new Error('缺少 agentPresets.select 服务')
      return presets.select(agent, presetId)
    },
    workspacePath: join(dir, 'workspace'),
    workspaceName: '指挥舱',
    // 打开成功后旁路观测（异步、不阻塞打开）；压力到阈值时才弹问题卡。
    onOpened: ({ result, agent }) => {
      if (result?.ok !== true) return undefined
      const sessionId = typeof result.sessionId === 'string' ? result.sessionId : undefined
      if (sessionId === undefined) return undefined
      const live = coordinatorAgent(agent) ?? (() => { try { return agentsRegistry()?.get?.(sessionId) } catch { return undefined } })()
      return contextObserver.observeAndRemind({ mainSessionId: sessionId, liveAgent: live, source: 'open' })
    },
    log: (event, detail) => logger.log(event, { detail }),
  })

  const onboarding = createOnboarding({
    db, resolveAgent: id => agentsRegistry()?.get?.(id),
    ensurePreset: agent => mainSession.guardPreset(coordinatorAgent(agent)), warn: warnings,
  })
  const current = resolveCoordinator()
  const ensureDigestFor = async (sessionId: string | undefined) => {
    const schedule = serviceAs<DigestSchedule>('schedule')
    const result = await ensureDigest({
      schedule,
      db,
      mainSessionId: sessionId,
      config,
      log: (event, detail) => logger.log(event, { detail }),
    })
    if (result.ok === false && result.reason !== 'disabled' && result.reason !== 'no-schedule-service') {
      warnings(`dsh-orchestrator: 日报 schedule 不可用：${result.reason}`)
    }
    return result
  }
  if (current === undefined) {
    warnings(config.coordinatorSession !== undefined
      ? `dsh-orchestrator: 配置的 coordinatorSession ${config.coordinatorSession} 当前未加载`
      : 'dsh-orchestrator: 尚未打开主会话，首次 task_create 会提示先从面板打开')
  } else {
    scheduleRestriction(current)
    void ensureDigestFor(current.id).catch(error => warnings(`dsh-orchestrator: 日报 schedule 初始化失败：${errorMessage(error)}`))
  }
  ctx.on?.('agent/created', ({ agent }) => {
    const ids = resolvedCoordinatorIds()
    const coordinator = coordinatorAgent(agent)
    if (coordinator !== undefined && typeof coordinator.id === 'string' && ids.includes(coordinator.id)) {
      scheduleRestriction(coordinator)
      // UI 可能 rebind default；待欢迎会话由onboarding先等待预设恢复再启动。
      void onboarding.start(coordinator.id)
        .then(result => { if (result.ok === false) warnings(`dsh-orchestrator: ${result.error}`) })
        .catch(error => warnings(`dsh-orchestrator: 首次介绍启动失败：${errorMessage(error)}`))
      void mainSession.guardPreset?.(coordinator).catch(error => warnings(`dsh-orchestrator: 主会话预设守护失败：${errorMessage(error)}`))
      // C：协调者权限预设钉只读（新建/代建时已钉；这里兜住重启恢复、adopt 前晚加载、以及升级前
      // 建的旧主会话——徽标与协调者实际工具面保持一致）。0.36.0：名单里**每个**成员都补钉。
      // 服务缺失/失败只记日志，不影响加载。
      try { mainSession.pinPermission?.(coordinator.id, coordinator.session) } catch (error) {
        warnings(`dsh-orchestrator: 主会话权限钉只读失败：${errorMessage(error)}`)
      }
      // 日报只跟**主协调者**：副协调者加载时不重建日报（避免每个都挂一条）。
      if (coordinator.id === ids[0]) {
        void ensureDigestFor(coordinator.id).catch(error => warnings(`dsh-orchestrator: 日报 schedule 初始化失败：${errorMessage(error)}`))
      }
      // 协调者可能比插件晚加载：队列在等它，加载后立刻补跑，并对一次子会话目录。
      queue?.pump()
      // 协调者晚加载：再对一次账（按整份名单并集），并补发启动时没送出去的孤儿汇总。
      reconciler?.reconcile({ coordinatorIds: ids })
        .then(() => queue?.pump())
        .catch(error => warnings(`dsh-orchestrator: 重启对账失败：${errorMessage(error)}`))
    }
  })
  ctx.on?.('agent/status', ({ agent, status }) => {
    const coordinator = coordinatorAgent(agent)
    if (coordinator === undefined || typeof coordinator.id !== 'string' || status !== 'idle' || !resolvedCoordinatorIds().includes(coordinator.id)) return
    checkScheduleCapability(coordinator)
    flushPendingRestriction(coordinator)
  })

  // 白名单去不掉 agent scope 注册的 wait_agent，所以在执行层再拦一道（guard 见 entry/coordinator-surface.ts）。

  // W1（t-4f7ce108）：任务子会话的 per-turn policy。子会话 id → 任务 id 的快照在派发被接受时记下，
  // 台账 `tasks.session_id` 是**唯一真相**，映射只是「首回合台账还没写 session_id」的兜底
  // （`transition(db, id, 'running', { sessionId })` 在 spawn 返回后立刻写）。
  const workerTasks = new Map<string, string>()
  const workerTaskOf = (agentId: string): Task | undefined => {
    if (typeof agentId !== 'string' || agentId === '') return undefined
    const mapped = workerTasks.get(agentId)
    if (mapped !== undefined) {
      const task = getTask(db, mapped)
      if (task !== undefined) return task
      workerTasks.delete(agentId)
    }
    return findTaskBySession(db, agentId)
  }

  // 系统提示：协调者 L1 + 任务子会话 W1（两条 context 各自按 agent id 判定）：entry/prompts.ts。
  const { promptDisposer, workerPromptDisposer } = wirePrompts({
    systemPrompt: ctx.systemPrompt,
    db,
    config,
    coordinatorIds: resolvedCoordinatorIds,
    agentOf: coordinatorAgent,
    checkCapability: checkScheduleCapability,
    roles: () => effectiveRoles(),
    taskOf: workerTaskOf,
  })

  let queue!: QueueHandle
  // 启动对账器（S2）：标记「台账在跑、实际没人在跑」的孤儿并汇总上报。
  // 在 notifier 之后创建；agent/created 可能先于赋值触发，所以按可选调用。
  let reconciler!: StartupReconciler
  // 结算上报器：子会话结束/中断时把台账从 running 推到终态（S1）。
  // 队列/派发器后面才创建，这里用惰性引用；事件可能早于赋值，所以都走可选调用。
  // P0-2：写域判定闭包（唯一判定在 write/gate；这里只补 db + 配置档位）。
  // 任务不在台账（非编排会话）→ 放行；只读 / 显式 allowConcurrent → 放行。
  // `directory` 透传（v6 Z5）：非 isolated / 无 target 的 fallback 判定要用「本次真正派发的目录」。
  const writableRootJudge = ({ taskId, directory }: { taskId?: string | null; directory?: string } = {}) =>
    decideDispatchGrant({ db, taskId: typeof taskId === 'string' ? taskId : undefined, directory, mode: config.sameDirGuard })
  // 写域占位的合并/并列视图只留日志（判定本身不依赖日志；失败也不影响占位）。
  setWriteHoldLogger((event: string, fields?: Record<string, unknown>) => logger.log(event, fields))
  // 角色预设通道（阶段 1）：只有本进程**已注册**的角色才给预设 id；其余任务照旧用 worker 预设。
  const rolePresets = createRolePresetRegistry({
    agentPresets: () => serviceAs<RolePresetHost>('agentPresets'),
    onWarn: warnings,
    log: (event, fields) => logger.log(event, fields),
  })
  // 角色预设通道：把生效角色表整表注册成宿主 agent 预设（缺服务 / 坏行只 warn，不阻断加载）。
  await rolePresets.sync(currentRoles())
  /** 宿主 llm 注册表（服务晚于插件加载才就绪，所以惰性取）。 */
  const llmService = (): HostLlmRegistry | undefined => {
    const value = ctx.get?.('llm')
    return value !== null && typeof value === 'object' ? value as HostLlmRegistry : undefined
  }
  const dispatcher = createDispatcher({
    subagents: host.subagents() as SubagentsService,
    getAgent: resolveCoordinator,
    // 0.36.0：派发/投递的 parent 按**任务的协调者**取（名单成员各自派各自的任务）。
    agentById: coordinatorAgentOf,
    provider: config.spawnProvider,
    llm: llmService,
    // 子会话预设（dispatch 里落到启动 spec 的 agentPreset）：默认 worker，调试时可指 orch-debug。
    workerPreset: config.workerPreset,
    // 角色预设（阶段 1）：任务 brief 里的角色在本进程注册过 → 用角色预设；否则 undefined（worker 预设）。
    rolePresetOf: task => {
      const brief = isObject(task) ? task.brief : undefined
      const role = isObject(brief) ? brief.role : undefined
      return rolePresets.presetIdOf(isObject(role) ? role.id : undefined)
    },
    onWarn: warnings,
    // rc.3 子会话沙箱根取父会话 header.cwd：派发后给子会话补注册 target 可写根。
    // 服务惰性取，加载顺序不保证；agents 在 inject 里，sessions/sandboxPolicy 用 ctx.get。
    agents: () => agentsRegistry(),
    sessions: () => serviceAs<DispatchSessionsService>('sessions'),
    sandboxPolicy: () => serviceAs<SandboxPolicyLike>('sandboxPolicy'),
    onSessionCreated: handler => ctx.on?.('session/created', handler),
    // 只读子任务：agent/created 一到就设沙箱，压掉首回合窗口。
    onAgentCreated: handler => ctx.on?.('agent/created', ({ agent } = {}) => handler(agent)),
    goalBridge: goalBridgePort,
    writableRootJudge,
    artifactDirectoryOf: taskId => typeof taskId === 'string' ? getTask(db, taskId)?.artifact_dir : undefined,
    artifactProtectionJudge: ({ taskId, session, target, access }) => {
      let policy: ProtectionPolicy | undefined
      const full = access === 'full' || (typeof taskId === 'string' && getTask(db, taskId)?.access === 'full')
      const sandbox = serviceAs<{ resolve?: (input: { session: unknown; mode: string }) => ProtectionPolicy | undefined }>('sandboxPolicy')
      try { policy = sandbox?.resolve?.({ session, mode: full ? 'danger-full-access' : 'workspace-write' }) } catch { /* fail closed */ }
      return artifactProtection({ store: join(dir, 'artifact-store'), policy, target })
    },
    onEvent: (event: string, fields: Record<string, unknown>) => {
      logger.log(event, fields)
      // W1：派发被接受时先记下「子会话 id → 任务 id」，首回合就能拿到 agent policy（不等台账回写）。
      if (event === 'subagent.spawn.accepted') {
        const sessionId = typeof fields.sessionId === 'string' ? fields.sessionId : ''
        const taskId = typeof fields.taskId === 'string' ? fields.taskId : ''
        if (sessionId !== '' && taskId !== '') workerTasks.set(sessionId, taskId)
      }
      const detail = isObject(fields.detail) ? fields.detail : {}
      if (event === 'subagent.settled') {
        reportSettle({
          taskId: stringOf(fields.taskId),
          sessionId: stringOf(fields.sessionId),
          stopReason: detail.stopReason,
          output: typeof detail.output === 'string' && detail.output !== ''
            ? [{ type: 'text', text: detail.output }]
            : [],
          // B1：派发侧已抽出完整文本（detail.output 只有 240 字摘要，只能给日志）。
          lastMessage: typeof fields.lastMessage === 'string' ? fields.lastMessage : undefined,
          source: 'dispatcher',
        })
      } else if (event === 'subagent.failed') {
        void reportSettle({ taskId: stringOf(fields.taskId), sessionId: stringOf(fields.sessionId), stopReason: 'error', error: detail.error, source: 'dispatcher' })
      }
      // 子会话结算 = 并发槽位释放，唤醒队列补位。
      // 收集完成后由结算器唤醒队列。
    },
  })
  // 通知器（合并窗口 + 多协调者投递路由）：src/wiring/notifier.js。
  const notifier = wireNotifier({
    db, logger, warnings, resolvedCoordinatorIds, resolvedCoordinatorId, coordinatorAgentOf,
  })

  // 子会话工具失败监听（tools/result 观察者）：entry/tool-failure.ts。
  const toolFailureDisposer = wireToolFailureWatcher({
    ctx, db, warnings, logger, notifier,
    taskOfAgent: workerTaskOf,
    coordinatorIds: resolvedCoordinatorIds,
  })

  // 生命周期六件套（队列 / 自动续跑 / 启动对账 / 结算 / 交付超时巡检 / 空闲看门狗）+ 产物交付：src/wiring/lifecycle.js。
  const lifecycle = createLifecycle({
    db, config, logger, warnings, dispatcher, notifier,
    worktreeService, cleanupWorktree, writableRootJudge, goalBridge,
    isChildLive, service: lifecycleService, dir,
  })
  queue = lifecycle.queue
  reconciler = lifecycle.reconciler
  const { deliveredSweeper, watchdog, artifactDelivery, pluginWorkspaceDir } = lifecycle
  function reportSettle(input: ArtifactDeliveryInput) {
    return artifactDelivery.report(input)
  }

  // 平台生命周期事件：续派/冷恢复起的新 activation 不走 dispatch 的 track，只有 subagent/end 能看到。
  // 和派发侧事件重叠到达时，第二次由状态机跳过；自动续跑那条路**不离开 running**，所以同一次续跑的
  // 重复事件（含重复对账）由 auto-resumer 的「在途」判定挡住（不重投、不动状态，见 src/auto-resume.js）。
  const settleDisposer = typeof ctx.on === 'function'
    ? ctx.on('subagent/end', info => {
      if (info?.local !== true || info?.id === undefined) return
      return reportSettle({
        sessionId: String(info.id),
        stopReason: info.stopReason,
        output: info.lastAssistantMessage,
        source: 'lifecycle',
      })
    })
    : undefined

  // 启动恢复：资源收敛 + 对账 + 崩溃窗口补收集 + 看门狗/巡检/队列启动：entry/startup-settle.ts。
  await recoverStartup({
    db, config, lifecycle, reconciler, queue,
    coordinatorIds: resolvedCoordinatorIds,
    isChildLive,
    settle: reportSettle,
  })

  // 能力包 service + 面板投影（工具 / 面板路由共用）：src/wiring/packs.js。
  const { packService, packPanel } = createPackWiring({
    packStore, presetRegistry, builtinPackState, capabilityPacksDesktop,
    config, dir, logger, warnings, service: packsService, resolveCoordinator, ctx,
  })

  // 相对产物/项目上下文默认跟主会话目录；主会话重建后 getter 自动取到新目录。
  const coordinatorCwd = (): string => resolveCoordinator()?.session?.header?.cwd ?? join(dir, 'workspace')
  // 角色库写入口 + 写闸门 + 面板/工具读口：src/wiring/roles.js。
  const { persistRoles, roleGuard, effectiveRoles, readRoles, readRolesCatalog, writeRoles } = wireRoles({
    ctx, currentRoles, resolveCoordinator, coordinatorAgentOf, resolvedCoordinatorIds, llmService,
    onRolesSaved: () => rolePresets.sync(effectiveRoles()),
  })
  const toolDisposers = createTools({
    db, dispatcher, queue, notifier, config, coordinatorStatus, logger,
    workspaces: () => serviceAs<WorkspaceService>('workspaceRegistry'),
    defaultCwd: coordinatorCwd,
    // 产物根 / 受控读根固定在插件工作区（不跟协调者 cwd 漂移）：协调者在用户仓库里时，
    // 派任务的 artifacts 与 plan_save/artifact_save 的文档都还落这里，不往用户仓库写。
    artifactCwd: pluginWorkspaceDir,
    sessionQuery: () => serviceAs<SessionQueryService>('sessionQuery'),
    sessions: () => serviceAs<ToolsSessionsService>('sessions'),
    // P1：正文读取器（task_status include=full 冷读宿主会话日志）。
    bodySource,
    workspaceChanges: () => service('workspaceChanges'),
    goalBridge: goalBridgePort,
    // L1：经验文件落在插件唯一写入根下的 lessons/，子会话可 read。
    stateDir: dir,
    // 子会话写项目记忆（2026-11-21）：memory_note 要按「子会话 → 任务」判归属；复用 W1 的同一份解析
    // （spawn 映射 + 台账 session_id），首回合台账还没回写 session_id 时也能认出来。
    taskOfAgent: workerTaskOf,
    // P2-4（D6）：官方 Team 板只读关联（task_create.teamTaskId 的校验与记录）。
    teamBoard,
    // P9：worktree 能力共享同一份服务（recentDays 取配置），终态清理由 index 统一注入。
    worktree: worktreeService,
    cleanupWorktree,
    // 0.32.0：能力包工厂工具（capability_pack）。
    capabilityPacks: packService,
    llm: llmService,
    // 角色库管理（role_manage）+ task_create 查表：都读生效表（待重载时 = 已写入配置的新表，不拿旧表派活）。
    roles: effectiveRoles,
    persistRoles,
    roleGuard,
  }).map(tool => ctx.tools.register(tool))

  // task_report done 所在回合的 workspace/changes 事件在 turn stopping 时才追加：
  // 摘要服务在 append 返回后才登记，推迟到微任务再读取，完成待交付请求。
  const collectArtifactsAfterTurn = (session: SessionLike | null | undefined, event: SessionEventView): void => {
    queueMicrotask(() => {
      const sessionId = session?.id
      const task = findTaskBySession(db, sessionId)
      const seq = typeof event.seq === 'number' ? event.seq : undefined
      const pendingSeq = typeof task?.delivery_pending?.eventSeq === 'number' ? task.delivery_pending.eventSeq : 0
      if (sessionId !== undefined && task?.delivery_pending && seq !== undefined && seq > pendingSeq) {
        void reportSettle({ taskId: task.id, sessionId, eventSeq: seq, stopReason: 'completed', source: 'workspace-changes' })
      }
    })
  }
  const artifactDisposer = ctx.on?.('session/event', (session, event) => {
    if (event?.type === 'workspace/changes') collectArtifactsAfterTurn(session, event)
  })

  // 面板动作 / 工作台 / 客户端路由注册：src/wiring/panel.js。
  const { routeDisposer } = wirePanel({
    ctx, host, db, config, logger, warnings,
    dispatcher, queue, coordinatorStatus, goalBridge, cleanupWorktree,
    teamBoard, bodySource, service,
    resolveCoordinator, resolvedCoordinatorId, resolvedCoordinatorIds,
    dir, pluginWorkspaceDir,
    packPanel, readRoles, writeRoles, readRolesCatalog,
    contextObserver, mainNav, mainSession, ensureDigestFor, onboarding,
    checkScheduleCapability: (agent: unknown) => checkScheduleCapability(coordinatorAgent(agent)),
  })

  // 宿主能力快照（装配完成后记一次；诊断只读）：entry/host-report.ts。
  logHostCapabilities({ host, logger, coordinator: resolveCoordinator, serviceAs })

  ctx.effect?.(() => async () => {
    // 看门狗先停：定时器巡检会在 db.close() 之后继续读台账（卸载期不允许）。
    try { watchdog.stop() } catch { /* 看门狗清理失败不阻断卸载 */ }
    try { deliveredSweeper.stop() } catch { /* 超时巡检清理失败不阻断卸载 */ }
    try { disposeHandoffSink() } catch { /* 交接事件 sink 解绑失败不阻断卸载 */ }
    try { disposeTeamBoardSink() } catch { /* 官方板反写 sink 解绑失败不阻断卸载 */ }
    queue.stop()
    try { stopSnapshots() } catch { /* 快照定时器清理失败不阻断卸载 */ }
    for (const dispose of [...restrictionDisposers, ...toolDisposers, promptDisposer, workerPromptDisposer, guardDisposer, artifactDisposer, settleDisposer, toolFailureDisposer, routeDisposer].reverse()) {
      try { dispose?.() } catch { /* 卸载期单个失败不应阻断其余清理 */ }
    }
    // 卸载期间的收尾也不能变成未处理拒绝（宿主会判 fatal load failure）。
    try { await notifier.flushNow() } catch { /* 通知收尾失败不影响卸载 */ }
    // 能力包预设：热替换/卸载时撤掉本进程注册的行（已开会话按平台语义保旧 revision）。
    for (const pack of builtinPackState) {
      try { await presetRegistry.unregister(pack.definition.id) } catch { /* 卸载期撤销失败不阻断 */ }
    }
    try { await rolePresets.unregisterAll() } catch { /* 卸载期撤销失败不阻断 */ }
    try { db.close() } catch { /* 关闭失败不影响已完成的写入 */ }
  })
}

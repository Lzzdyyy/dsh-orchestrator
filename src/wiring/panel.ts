// 面板装配：面板动作 / 工作台 / 客户端路由（鉴权由 connection 服务统一负责）。
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { createPanelActions } from '../panel-actions.ts'
import type { PanelActions, PanelDispatcher, PanelGoalBridge, PanelLogger } from '../panel-actions.ts'
import { createWorkbench } from '../workbench.ts'
import type { ScheduleHost, Workbench } from '../workbench.ts'
import { createHostRoute, HOST_ROUTE, HOST_ROUTE_OPTIONS } from '../host-route.ts'
import type { CoordinatorStatus } from '../coordinator-set.ts'
import type { HostRouteContextSnapshot, HostRouteOpenMainResult } from '../host-route.ts'
import type { QueueHandle } from '../queue.ts'
import type { ConfigShape } from '../config.ts'
import type { LastMessageBodyPort } from '../last-message.ts'
import type { MainNavHandle } from '../main-nav.ts'
import type { MainSession } from '../main-session.ts'
import type { OnboardingStartResult } from '../onboarding.ts'
import type { TeamBoardWiring } from './team-board.ts'
import type { RolesWiring } from './roles.ts'
import type { createPackPanel } from '../pack/panel.ts'

/** 装配用到的协调者 agent 只读面（取 cwd / 状态）。 */
export interface PanelWiringAgent {
  session?: { header?: { cwd?: unknown } }
  status?: string
}

/** 宿主 connection 的注册面（fetch.register / inject 的 scope）。 */
export interface PanelConnection {
  fetch?: { register?: (options: PanelRouteOptions) => (() => void) | undefined }
}

/** cordis scope / connection 服务（两种形状兼容）。 */
export interface PanelConnectionScope {
  connection?: PanelConnection
  fetch?: { register?: (options: PanelRouteOptions) => (() => void) | undefined }
  effect?: (register: () => () => void) => unknown
}

/** 路由注册选项（HOST_ROUTE_OPTIONS + fetch）。 */
export interface PanelRouteOptions {
  path: string
  methods: string[]
  requestBody: string
  fetch: (request: Request) => Promise<Response>
}

/** 装配用的插件根上下文子集。 */
export interface PanelWiringContext {
  logger?: { info?: (message: string) => unknown }
  inject?: (names: string[], register: (scope: unknown) => unknown) => (() => void) | undefined
}

/** `wirePanel` 的装配依赖。 */
export interface PanelWiringDeps {
  ctx: PanelWiringContext
  host: { connection: () => unknown }
  db: DatabaseSync
  config: ConfigShape
  logger: PanelLogger
  warnings: (message: string) => void
  dispatcher: PanelDispatcher
  queue: Pick<QueueHandle, 'remove' | 'pump' | 'enqueueAndPump'>
  coordinatorStatus: () => CoordinatorStatus
  goalBridge?: PanelGoalBridge
  cleanupWorktree?: (task?: unknown) => unknown
  teamBoard: TeamBoardWiring['teamBoard']
  bodySource?: LastMessageBodyPort
  service: (name: string) => unknown
  resolveCoordinator: () => PanelWiringAgent | undefined
  resolvedCoordinatorId: () => string | undefined
  resolvedCoordinatorIds: () => string[]
  dir: string
  pluginWorkspaceDir?: string
  packPanel: ReturnType<typeof createPackPanel>
  readRoles: RolesWiring['readRoles']
  writeRoles: RolesWiring['writeRoles']
  readRolesCatalog: RolesWiring['readRolesCatalog']
  contextObserver: { snapshot: () => HostRouteContextSnapshot | null | undefined }
  mainNav: MainNavHandle
  mainSession: MainSession
  ensureDigestFor: (sessionId: string | undefined) => Promise<unknown>
  onboarding: { start: (id: string) => Promise<OnboardingStartResult> }
  checkScheduleCapability: (agent: unknown) => unknown
}

/** `wirePanel` 的装配产物。 */
export interface PanelWiring {
  panel: PanelActions
  workbench: Workbench
  routeDisposer: (() => void) | undefined
}

/** 错误的可读文本（与原 `${error?.message ?? error}` 等价）。 */
const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return message === undefined ? String(error) : String(message)
}

/**
 * 建面板动作、工作台与客户端路由，并把路由注册到 connection。
 */
export function wirePanel({
  ctx, host, db, config, logger, warnings,
  dispatcher, queue, coordinatorStatus, goalBridge, cleanupWorktree,
  teamBoard, bodySource, service,
  resolveCoordinator, resolvedCoordinatorId, resolvedCoordinatorIds,
  dir, pluginWorkspaceDir,
  packPanel, readRoles, writeRoles, readRolesCatalog,
  contextObserver, mainNav, mainSession, ensureDigestFor, onboarding, checkScheduleCapability,
}: PanelWiringDeps): PanelWiring {
  const panel = createPanelActions({
    db,
    dispatcher,
    queue,
    config,
    coordinatorStatus,
    logger,
    goalBridge,
    cleanupWorktree,
    // P2-4（D6）：抽屉里的「官方 Team 任务」关联视图（只读）。
    teamBoard: task => teamBoard.linkView(task),
    // P1：抽屉的「最新回复」正文按需从宿主会话日志冷读（读不到降级为摘要 + unavailable）。
    bodySource,
    // F：面板 message/retry 的「无 target 归一目录」与工具层 defaultCwd 同源。
    defaultCwd: () => resolveCoordinator()?.session?.header?.cwd ?? join(dir, 'workspace'),
    // 面板「重派/追问」的产物根与工具层同源（固定插件工作区，不落用户仓库）。
    artifactCwd: pluginWorkspaceDir,
  })

  // 工作台 v1（P11）：组 / 排期（L1）/ 自动化（L2，宿主 ctx.schedule 的桥）。
  // 0.36.0（用户拍板决策 4）：自动化**绑创建它的协调者**——面板传 sessionId（必须仍是名单成员），
  // 未传时回落主协调者（兼容旧客户端）。日报仍只维护一条、跟主协调者（见 ensureDigestFor）。
  // 宿主 `schedule` 服务按结构面收窄（createWorkbench 内部本来就这么判）。
  const scheduleHost = (): ScheduleHost | undefined => {
    const value = service('schedule')
    return value !== null && typeof value === 'object' ? value as ScheduleHost : undefined
  }
  const workbench = createWorkbench({
    db,
    schedule: scheduleHost,
    mainSessionId: () => resolvedCoordinatorId(),
    coordinatorIds: () => resolvedCoordinatorIds(),
    log: (event, fields) => { logger.log?.(event, fields) },
  })

  // 客户端面板路由：鉴权由 connection 服务统一负责；snapshot 只查台账；
  // detail/artifacts/preview 只读，stop/retry/message/delete 是面板动作（owner-only）。
  const routeOptions: PanelRouteOptions = {
    ...HOST_ROUTE_OPTIONS,
    fetch: createHostRoute({
      db,
      coordinatorStatus,
      panel,
      workbench,
      // 0.32.0：能力包面板（只读快照 + 窄写口；confirm/planHash 在 service 层再判）。
      packs: packPanel,
      // 侧栏「专家角色」面板（只读投影 + 整表写口）：写入口仍是 src/roles.js#saveRoles。
      rolesRead: readRoles,
      rolesSave: writeRoles,
      rolesCatalog: readRolesCatalog,
      // P2-4（D6）：官方 Team 板只读快照（服务缺失/未开启/读失败都在 handler 里降级）。
      teamBoard: () => teamBoard.read(resolveCoordinator()),
      // 0.25.0：上下文观测缓存（只读诊断；面板不常驻渲染压力）。
      contextSnapshot: () => contextObserver.snapshot(),
      // t-a79e12d8：客户端轮询「跳到新主会话 / 一条可读提示」的进程内待办（读 + ack，不碰台账）。
      mainNav,
      // 0.36.0：会话头「设为协调者」= 加入协调者名单（旧协调者留在名单里，仍可派活/收回报）。
      // 2026-12-06：**不提升为主** → 主协调者没变就不清压力提醒、不重建日报；
      // 只有名单原本为空、它成为首位时才补一次日报。
      adoptSession: async ({ sessionId }) => {
        const result = await mainSession.adoptSession({ sessionId, source: 'panel' })
        if (result.ok === true && result.change !== 'unchanged' && result.primary === result.sessionId) {
          try { await ensureDigestFor(result.sessionId) } catch (error) {
            warnings(`dsh-orchestrator: 新协调者会话的日报重建失败：${errorTextOf(error)}`)
          }
        }
        return result
      },
      // 0.36.0：面板「本会话退出协调者」→ 只改名单；删首位则下一位升主，日报随之重建。
      dropCoordinator: async ({ sessionId }) => {
        const result = await mainSession.dropSession({ sessionId, source: 'panel' })
        if (result.ok === true && result.change === 'dropped' && result.primaryChanged === true && typeof result.primary === 'string') {
          try { await ensureDigestFor(result.primary) } catch (error) {
            warnings(`dsh-orchestrator: 新主协调者的日报重建失败：${errorTextOf(error)}`)
          }
        }
        return result
      },
      openMain: async () => {
        const result = await mainSession.open()
        if (result?.ok === true && typeof result.sessionId === 'string') {
          const agent = resolveCoordinator()
          if (agent !== undefined && agent.status !== 'running') checkScheduleCapability(agent)
          const welcome = await onboarding.start(result.sessionId)
          if (welcome.ok === false) result.onboardingError = welcome.error
          try { await ensureDigestFor(result.sessionId) } catch (error) {
            warnings(`dsh-orchestrator: 日报 schedule 初始化失败：${errorTextOf(error)}`)
          }
        }
        // Q11：panel 线 = MainSessionOpenResult 的透传，alias 兼容性在此显式证明。
        return result satisfies HostRouteOpenMainResult
      },
      staleMinutes: config.staleMinutes,
    }),
  }
  const installRoute = (scope: unknown): (() => void) | undefined => {
    const record = scope !== null && typeof scope === 'object' ? scope as PanelConnectionScope : undefined
    const connection = record?.connection ?? record
    if (typeof connection?.fetch?.register !== 'function') return undefined
    try {
      const dispose = connection.fetch.register(routeOptions)
      ctx.logger?.info?.(`dsh-orchestrator: 面板路由已注册 ${HOST_ROUTE}`)
      return dispose
    } catch (error) {
      warnings(`dsh-orchestrator: 面板路由注册失败：${errorTextOf(error)}`)
      return undefined
    }
  }
  let routeDisposer: (() => void) | undefined
  if (typeof ctx.inject === 'function') {
    routeDisposer = ctx.inject(['connection'], scope => {
      const dispose = installRoute(scope)
      const effect = scope !== null && typeof scope === 'object' ? (scope as PanelConnectionScope).effect : undefined
      if (typeof effect === 'function') effect(() => () => { try { dispose?.() } catch { /* 卸载期失败不阻断 */ } })
    })
  } else {
    // connection 不在 inject 里（首选用 ctx.inject(['connection']) 拿 scope）：读 `ctx.connection` 属性必抛，
    // 旧写法 `host.connection() ?? ctx.connection` 会把「缺 connection」变成装配期异常，所以只走 host.connection()。
    routeDisposer = installRoute(host.connection())
    if (routeDisposer === undefined) {
      warnings('dsh-orchestrator: 缺少 connection 服务，/api/orchestrator 面板路由不可用')
    }
  }
  return { panel, workbench, routeDisposer }
}

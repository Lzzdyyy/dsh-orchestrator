// 面板装配：面板动作 / 工作台 / 客户端路由（鉴权由 connection 服务统一负责）。
import { join } from 'node:path'
import { createPanelActions } from '../panel-actions.js'
import { createWorkbench } from '../workbench.js'
import { createHostRoute, HOST_ROUTE, HOST_ROUTE_OPTIONS } from '../host-route.js'
import { injectNotification } from '../inject.js'

/**
 * 建面板动作、工作台与客户端路由，并把路由注册到 connection。
 *
 * @returns {{ panel: object, workbench: object, routeDisposer: (() => void) | undefined }}
 */
export function wirePanel({
  ctx, host, db, config, logger, warnings,
  dispatcher, queue, coordinatorStatus, goalBridge, cleanupWorktree,
  teamBoard, bodySource, service,
  resolveCoordinator, resolvedCoordinatorId, resolvedCoordinatorIds,
  dir, pluginWorkspaceDir,
  packPanel, readRoles, writeRoles, readRolesCatalog,
  contextObserver, mainNav, mainSession, ensureDigestFor, onboarding, checkScheduleCapability,
}) {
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
    ownerAgent: id => resolvedCoordinatorIds().includes(id) ? host.agents()?.get?.(id) : undefined,
    async askOwner(task, agent, signal) {
      const questions = service('userQuestions')
      if (typeof questions?.ask !== 'function') throw Object.assign(new Error('未装配普通问答服务'), { code: 'NO_PROVIDER' })
      const id = `${task.ref}:${task.question_version}`
      const result = await questions.ask({ agent, signal, questions: [{ id, header: task.title,
        question: task.question, options: task.options.map(label => ({ label })) }] })
      const answer = result?.answers?.find(item => item.id === id)
      return answer?.custom?.trim() || answer?.selected?.[0]
    },
    delegateOwner(task, agent, _signal, { canForward }) {
      injectNotification(agent, { senderId: agent.id, text: `任务 ${task.ref} 请求代答：${task.question}\n选项：${task.options.join('、') || '无'}\n先核实这是普通问题；误报的执行求助请核实并由协调者处理，不要原样转问。授权、审批或不可逆动作不要用普通问答；确需新授权，向有权者另行说明具体操作和范围并走正式审批。\n仅在确知普通问题的答案时，用 task_message action:"answer"（task_id: ${task.ref}, questionVersion: ${task.question_version}，自选唯一 requestId）；${canForward ? '仅当确实需要用户做普通决定时，才用 action:"forward"。' : '否则保留原题，不转问用户。'}` })
    },
  })

  // 工作台 v1（P11）：组 / 排期（L1）/ 自动化（L2，宿主 ctx.schedule 的桥）。
  // 0.36.0（用户拍板决策 4）：自动化**绑创建它的协调者**——面板传 sessionId（必须仍是名单成员），
  // 未传时回落主协调者（兼容旧客户端）。日报仍只维护一条、跟主协调者（见 ensureDigestFor）。
  const workbench = createWorkbench({
    db,
    schedule: () => service('schedule'),
    mainSessionId: () => resolvedCoordinatorId(),
    coordinatorIds: () => resolvedCoordinatorIds(),
    log: (event, fields) => logger.log(event, fields),
  })

  // 客户端面板路由：鉴权由 connection 服务统一负责；snapshot 只查台账；
  // detail/artifacts/preview 只读，stop/retry/message/delete 是面板动作（owner-only）。
  const routeOptions = {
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
        if (result?.ok === true && result.unchanged !== true && result.primary === result.sessionId) {
          try { await ensureDigestFor(result.sessionId) } catch (error) {
            warnings(`dsh-orchestrator: 新协调者会话的日报重建失败：${error?.message ?? error}`)
          }
        }
        return result
      },
      // 0.36.0：面板「本会话退出协调者」→ 只改名单；删首位则下一位升主，日报随之重建。
      dropCoordinator: async ({ sessionId }) => {
        const result = await mainSession.dropSession({ sessionId, source: 'panel' })
        if (result?.ok === true && result.primaryChanged === true && typeof result.primary === 'string') {
          try { await ensureDigestFor(result.primary) } catch (error) {
            warnings(`dsh-orchestrator: 新主协调者的日报重建失败：${error?.message ?? error}`)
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
            warnings(`dsh-orchestrator: 日报 schedule 初始化失败：${error?.message ?? error}`)
          }
        }
        return result
      },
      staleMinutes: config.staleMinutes,
    }),
  }
  const installRoute = scope => {
    const connection = scope?.connection ?? scope
    if (typeof connection?.fetch?.register !== 'function') return undefined
    try {
      const dispose = connection.fetch.register(routeOptions)
      ctx.logger?.info?.(`dsh-orchestrator: 面板路由已注册 ${HOST_ROUTE}`)
      return dispose
    } catch (error) {
      warnings(`dsh-orchestrator: 面板路由注册失败：${error?.message ?? error}`)
      return undefined
    }
  }
  let routeDisposer
  if (typeof ctx.inject === 'function') {
    routeDisposer = ctx.inject(['connection'], scope => {
      const dispose = installRoute(scope)
      scope.effect?.(() => () => { try { dispose?.() } catch { /* 卸载期失败不阻断 */ } })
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

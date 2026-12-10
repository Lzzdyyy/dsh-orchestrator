// 任务生命周期装配：队列 / 自动续跑 / 启动对账 / 结算上报 / 交付超时巡检 / 空闲看门狗 / 产物交付。
import { join } from 'node:path'
import { createQueue } from '../queue.js'
import { createAutoResumer } from '../auto-resume.js'
import { createStartupReconciler } from '../reconcile.js'
import { createSettlementReporter } from '../settlement.js'
import { createDeliveredSweeper, releaseTaskSession } from '../delivered.js'
import { createIdleWatchdog } from '../watchdog.js'
import { createArtifactDelivery } from '../artifact/delivery.js'
import { listTasks, titleCountsOf } from '../ledger.js'
import { taskLabel } from '../task/label.js'
import { convergeReleaseResources } from '../task/commit.js'
import { releaseWriteHold } from '../write/hold.js'

/**
 * 建生命周期相关的六个服务（彼此共享同一个自动续跑实例与同一个队列引用）。
 *
 * 只建不启：启动对账、看门狗与超时巡检的 start() 由 apply() 在对账之后按顺序调，避免
 * 「同一任务既报丢失又报卡住」。
 *
 * @returns {{ queue, autoResumer, reconciler, settlement, deliveredSweeper, watchdog, artifactDelivery,
 *   pluginWorkspaceDir: string, convergeResources: () => Array }}
 */
export function createLifecycle({
  db, config, logger, warnings, dispatcher, notifier,
  worktreeService, cleanupWorktree, writableRootJudge, goalBridge,
  isChildLive, service, dir,
}) {
  const labelFor = task => taskLabel(task, { counts: titleCountsOf(db) })
  const queue = createQueue({ db, dispatcher, config, logger, notifier, worktree: worktreeService, cleanupWorktree, writableRootJudge })
  // S10'：终态允许无 token 强清该任务的写域占位（在途投递已随会话收口）。
  const releaseHold = taskId => { try { releaseWriteHold(taskId) } catch { /* 占位释放失败只影响 TTL */ } }
  // G1：终态收敛平台 goal：done → complete；其余终态（cancelled/failed/orphaned）→ clear。
  const completeGoal = task => { void goalBridge.complete(task.id, task.session_id) }
  const clearGoal = (task, status) => {
    void (status === 'done' ? goalBridge.complete(task.id, task.session_id) : goalBridge.clear(task.id, task.session_id))
  }

  // 自动续跑（B）：结算器与重启对账共用同一个实例——判定/记账/投递只写一份（见 src/auto-resume.js）。
  const autoResumer = createAutoResumer({
    db,
    dispatcher,
    config,
    logger,
    notifier,
    labelFor,
  })

  const reconciler = createStartupReconciler({
    db,
    dispatcher,
    isLive: isChildLive,
    logger,
    onWarn: warnings,
    notifier,
    labelFor,
    // G1：对账标 orphaned 时同步收口平台 goal（agent 已不 live，桥只写台账镜像）。
    onOrphaned: task => { void goalBridge.clear(task.id, task.session_id) },
    // 孤儿是终态：写占位与检出也要一起收口（以前只剩「释放可写根」，检出会留在磁盘上）。
    releaseWriteHold: releaseHold,
    cleanupWorktree,
    // B：重启对账发现的孤儿先自动续跑一次（与结算共用同一个实例）；用尽落 waiting_user，下游不连坐。
    autoResume: input => autoResumer.autoResume(input),
  })

  const settlement = createSettlementReporter({
    db,
    notifier,
    logger,
    senderOf: id => service('agents')?.get?.(id),
    labelFor,
    // B1：超 64KB 的返回消息写这里（按需创建，启动时不建目录）。
    reportsDir: join(dir, 'reports'),
    releaseSession: target => releaseTaskSession(target, id => dispatcher.releaseWritableRoots?.(id)),
    pump: () => queue?.pump(),
    // 记忆生命周期：自动沉淀（done → lesson）与 memory_note 共用同一个状态事实 TTL 口径。
    stateTtlDays: config.memoryStateTtlDays,
    // B：会话异常结束（stopReason=error）→ 自动续跑同一会话（1 次）；用尽落 waiting_user。
    autoResume: input => autoResumer.autoResume(input),
    // 统一资源释放端口：结算只决定「迁到哪个状态」，具体放什么由 task/resources 的策略表决定。
    completeGoal,
    clearGoal,
    releaseWriteHold: releaseHold,
    cleanupWorktree,
  })

  // 续跑（P2-2）：不再有自建 keep-alive 注入器——goalRounds > 0 的任务由 goalBridge 在 create 时
  // 带 maxGoalRounds 并保持 armed，轮次由宿主 dsh-goal-round-driver 驱动；0（默认）仍 create 后立刻 disarm。

  // 两段式终态（D1）的确认兜底：delivered 超过 deliveredTimeoutMinutes 自动收成 done。
  // 与工具 task_message action:close / 面板「确认交付」共用 closeDelivered，副作用顺序完全一致。
  const deliveredSweeper = createDeliveredSweeper({
    db,
    config,
    logger,
    releaseSession: target => releaseTaskSession(target, id => dispatcher.releaseWritableRoots?.(id)),
    completeGoal: task => { void goalBridge.complete(task.id, task.session_id) },
    releaseWriteHold: releaseHold,
    cleanupWorktree,
    pump: () => queue?.pump(),
    onWarn: warnings,
  })

  // 空闲看门狗（W1）：running 却长时间没有心跳/消息/状态变化时告警一次。
  // 只告警：不改状态、不 kill、不重派；去重按任务（同一段空闲只报一次，活动后重置）。
  const watchdog = createIdleWatchdog({
    db,
    notifier,
    logger,
    onWarn: warnings,
    labelFor,
    idleMinutes: config.watchdogIdleMinutes,
    intervalMinutes: config.watchdogIntervalMinutes,
    enabled: config.idleWatchdog,
  })

  // 两个生命周期来源共用同一个 promise；只有保存完成后结算器才能释放工作占用。
  // 插件工作区（指挥舱）：产物根 / 受控读根的唯一来源，**不跟协调者 cwd 漂移**（协调者可以在任一工作区）。
  const pluginWorkspaceDir = join(dir, 'workspace')
  const artifactDelivery = createArtifactDelivery({
    db, settlement,
    sessionOf: id => service('agents')?.get?.(id)?.session ?? service('sessions')?.get?.(id),
    workspaceChanges: () => service('workspaceChanges'),
    // 产物根固定在插件工作区（任务创建时已落该根；这里只兜底老任务没有 artifact_dir 的情况）。
    mainDir: () => pluginWorkspaceDir,
    log: (event, fields) => logger.log(event, fields),
  })

  // 启动收敛（崩溃窗口）：状态已落库、资源还没放的终态任务，重启后把持久资源补齐。
  // 只碰平台 goal 与磁盘检出；队列 / 写占位 / 可写根都是进程内状态，重启已经空了。
  const convergeResources = () => {
    const reports = convergeReleaseResources({
      tasks: listTasks(db),
      allowedKinds(task) {
        if (task.status !== 'done') return undefined
        const receipt = db.prepare(`SELECT digest FROM decision_requests WHERE task_id = ? AND version = ?
          AND action = 'release' AND phase = 'received'`).get(task.id, task.question_version)
        if (!receipt) return undefined
        try {
          const kinds = JSON.parse(receipt.digest)
          return Array.isArray(kinds) && kinds.includes('goal') ? ['goal'] : []
        } catch { return [] }
      },
      ports: {
        goal: op => {
          if (op.action === 'complete') completeGoal(op.task)
          else clearGoal(op.task, op.status)
        },
        checkout: op => cleanupWorktree(op.task),
      },
      onError: (error, op) => warnings(`dsh-orchestrator: 启动资源收敛失败（${op.kind} / ${op.taskId ?? '?'}）：${error?.message ?? error}`),
    })
    if (reports.length > 0) {
      try { logger.log('task.resources.converged', { detail: { tasks: reports.map(report => report.taskId) } }) } catch { /* 日志失败不影响启动 */ }
    }
    return reports
  }

  return { queue, autoResumer, reconciler, settlement, deliveredSweeper, watchdog, artifactDelivery, pluginWorkspaceDir, convergeResources }
}

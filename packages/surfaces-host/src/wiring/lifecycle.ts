// 任务生命周期装配：队列 / 自动续跑 / 启动对账 / 结算上报 / 交付超时巡检 / 空闲看门狗 / 产物交付。
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ConfigShape } from '../config.ts'
import type { GoalBridge } from '../../../runtime-agents/src/goal.ts'
import type { WorktreeService } from '../../../runtime-task/src/worktree.ts'
import type { QueueDispatcher, QueueHandle, WriteDomainJudgeInput, WriteDomainVerdict } from '../../../runtime-flow/src/queue.ts'
import type { AutoResumeDispatcher, AutoResumer } from '../../../runtime-flow/src/auto-resume.ts'
import type { ReconcileDispatcher, StartupReconciler } from '../../../runtime-flow/src/reconcile.ts'
import type { SettlementReporter } from '../../../runtime-flow/src/settlement.ts'
import type { DeliveredSweeper } from '../../../runtime-flow/src/delivered.ts'
import type { IdleWatchdog } from '../../../runtime-agents/src/watchdog.ts'
import type { WorkspaceChangesService } from '../../../runtime-flow/src/artifact/collect.ts'
import type { LabelTask } from '../../../kernel/src/task/label.ts'
import type { ResourceTask } from '../../../runtime-task/src/task/resources.ts'
import type { ConvergeReport } from '../../../runtime-task/src/task/commit.ts'
import { createQueue } from '../../../runtime-flow/src/queue.ts'
import { createAutoResumer } from '../../../runtime-flow/src/auto-resume.ts'
import { createStartupReconciler } from '../../../runtime-flow/src/reconcile.ts'
import { createSettlementReporter } from '../../../runtime-flow/src/settlement.ts'
import { createDeliveredSweeper, releaseTaskSession } from '../../../runtime-flow/src/delivered.ts'
import { createIdleWatchdog } from '../../../runtime-agents/src/watchdog.ts'
import { createArtifactDelivery } from '../../../runtime-flow/src/artifact/delivery.ts'
import { listTasks, titleCountsOf } from '../../../runtime-core/src/ledger.ts'
import { taskLabel } from '../../../kernel/src/task/label.ts'
import { convergeReleaseResources } from '../../../runtime-task/src/task/commit.ts'
import { releaseWriteHold } from '../../../runtime-task/src/write/hold.ts'
import { errorMessage } from '../../../kernel/src/util.ts'

/** 日志口（装配层传入的 `logger` 一定有 `log`）。 */
export interface LifecycleLogger {
  log: (event: string, fields?: Record<string, unknown>) => unknown
}

/** 通知口：push（逐条）与 summary（合并）都是选配；实际宿主服务两者都提供。 */
export interface LifecycleNotifier {
  push?: (item: Record<string, unknown>) => unknown
  summary?: (items: Array<Record<string, unknown>>, text: string | null, target?: string) => unknown
}

/** 派发层：队列 / 自动续跑 / 重启对账三个工厂各自用到的方法并集。 */
export type LifecycleDispatcher = QueueDispatcher & ReconcileDispatcher & AutoResumeDispatcher

/** 访问层里 lifecycle 实际消费的服务形状（宿主 get 的入参/返回按 unknown 收窄）。 */
export interface LifecycleAgentRecord {
  session?: unknown
}

export interface LifecycleAgentsRegistry {
  get?: (id: unknown) => LifecycleAgentRecord | undefined
}

export interface LifecycleSessionsRegistry {
  get?: (id: unknown) => unknown
}

/** 宿主服务访问口：只声明本文件真正读取的三个服务（其余名字不参与类型）。 */
export interface LifecycleServiceAccessor {
  (name: 'agents'): LifecycleAgentsRegistry | undefined
  (name: 'sessions'): LifecycleSessionsRegistry | undefined
  (name: 'workspaceChanges'): WorkspaceChangesService | undefined
  (name: string): unknown
}

/** `createLifecycle` 的装配依赖（与 index.js 的传参一一对应）。 */
export interface LifecycleDeps {
  db: DatabaseSync
  config: ConfigShape
  logger: LifecycleLogger
  warnings: (message: string) => void
  dispatcher: LifecycleDispatcher
  notifier: LifecycleNotifier
  worktreeService: WorktreeService
  cleanupWorktree: (task?: unknown) => unknown
  writableRootJudge: (input: WriteDomainJudgeInput) => WriteDomainVerdict | undefined
  goalBridge: GoalBridge
  isChildLive: (sessionId: string) => boolean
  service: LifecycleServiceAccessor
  dir: string
}

/** `createLifecycle` 的返回值（只建不启；start() 由 apply() 按顺序调）。 */
export interface LifecycleWiring {
  queue: QueueHandle
  autoResumer: AutoResumer
  reconciler: StartupReconciler
  settlement: SettlementReporter
  deliveredSweeper: DeliveredSweeper
  watchdog: IdleWatchdog
  artifactDelivery: ReturnType<typeof createArtifactDelivery>
  pluginWorkspaceDir: string
  convergeResources: () => ConvergeReport[]
}

/**
 * 建生命周期相关的六个服务（彼此共享同一个自动续跑实例与同一个队列引用）。
 *
 * 只建不启：启动对账、看门狗与超时巡检的 start() 由 apply() 在对账之后按顺序调，避免
 * 「同一任务既报丢失又报卡住」。
 */
export function createLifecycle({
  db, config, logger, warnings, dispatcher, notifier,
  worktreeService, cleanupWorktree, writableRootJudge, goalBridge,
  isChildLive, service, dir,
}: LifecycleDeps): LifecycleWiring {
  const labelFor = (task: unknown): string => {
    const row = task !== null && typeof task === 'object' ? task as LabelTask : {}
    return taskLabel(row, { counts: titleCountsOf(db) })
  }
  const queue = createQueue({ db, dispatcher, config, logger, notifier, worktree: worktreeService, cleanupWorktree, writableRootJudge })
  // S10'：终态允许无 token 强清该任务的写域占位（在途投递已随会话收口）。
  const releaseHold = (taskId: string | null): void => { try { releaseWriteHold(taskId) } catch { /* 占位释放失败只影响 TTL */ } }
  // G1：终态收敛平台 goal：done → complete；其余终态（cancelled/failed/orphaned）→ clear。
  // 台账行缺 id 时原实现只会落到 markTerminal(undefined)（无副作用）；这里直接跳过，观察结果一致。
  const goalFinish = (task: ResourceTask, kind: 'complete' | 'clear'): void => {
    const taskId = typeof task.id === 'string' ? task.id : ''
    if (taskId === '') return
    // 空串与 null 在 goal 桥里的 agent 查找结果一致（都找不到 live agent），但保留 markTerminal。
    const sessionId = typeof task.session_id === 'string' ? task.session_id : ''
    void (kind === 'complete' ? goalBridge.complete(taskId, sessionId) : goalBridge.clear(taskId, sessionId))
  }
  const completeGoal = (task: ResourceTask): void => goalFinish(task, 'complete')
  const clearGoal = (task: ResourceTask, status: string): void => goalFinish(task, status === 'done' ? 'complete' : 'clear')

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
    onOrphaned: task => { clearGoal(task, 'orphaned') },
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
    // 结算入参把 stopReason 收成 unknown；只有字符串才继续透传（非字符串时沿用 autoResume 的默认判定）。
    autoResume: input => autoResumer.autoResume({
      task: input.task,
      ...(typeof input.stopReason === 'string' ? { stopReason: input.stopReason } : {}),
      ...(typeof input.trigger === 'string' ? { trigger: input.trigger } : {}),
      ...(typeof input.situation === 'string' ? { situation: input.situation } : {}),
    }),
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
    completeGoal,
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
  const convergeResources = (): ConvergeReport[] => {
    const reports = convergeReleaseResources({
      tasks: listTasks(db),
      ports: {
        goal: op => {
          if (op.action === 'complete') completeGoal(op.task)
          else clearGoal(op.task, op.status)
        },
        checkout: op => { cleanupWorktree(op.task) },
      },
      onError: (error, op) => warnings(`dsh-orchestrator: 启动资源收敛失败（${op.kind} / ${op.taskId ?? '?'}）：${errorMessage(error)}`),
    })
    if (reports.length > 0) {
      try { logger.log('task.resources.converged', { detail: { tasks: reports.map(report => report.taskId) } }) } catch { /* 日志失败不影响启动 */ }
    }
    return reports
  }

  return { queue, autoResumer, reconciler, settlement, deliveredSweeper, watchdog, artifactDelivery, pluginWorkspaceDir, convergeResources }
}

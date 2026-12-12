// 状态迁移观察者 + 交接事件 sink：apply() 里「挂一次就覆盖全部迁移调用点」的那段装配。
import type { DatabaseSync } from 'node:sqlite'
import { getTask, setTransitionObserver } from '../../../runtime-core/src/ledger.ts'
import { createHandoffLog, emitHandoffDelivered, setHandoffSink } from '../../../runtime-agents/src/handoff.ts'

/** 装配依赖：日志口一定有 `log`（index.js 的 createLogger 产物）。 */
export interface HandoffWiringDeps {
  db: DatabaseSync
  dir: string
  logger: { log: (event: string, fields?: Record<string, unknown>) => unknown }
  warnings: (message: string) => void
}

/** 装配产物：卸载期解绑 sink 的 disposer。 */
export interface HandoffWiring {
  disposeHandoffSink: () => void
}

/**
 * 装上迁移审计与交接契约 v1 的两个进程级入口。
 */
export function wireHandoff({ db, dir, logger, warnings }: HandoffWiringDeps): HandoffWiring {
  // 状态迁移的审计日志（审计 §4.5）：`transition` 是唯一入口，在这里挂一次观察者就覆盖全部 19 个调用点，
  // 从此「这个任务为什么从 running 变 orphaned」能直接从日志还原，不必靠 settle 消息反推。  // P2-3 交接契约 v1：进入 delivered 的**唯一**入口也在这里 → `task.handoff.delivered` 只写一次
  // （task_report done 与结算 completed 两条路都过 transition，不会漏也不会重）。
  const handoffLog = createHandoffLog({ db, stateDir: dir, onWarn: warnings })
  setTransitionObserver(({ taskId, from, to, sessionId, reason, closeReason }) => {
    logger.log('task.transition', {
      taskId,
      sessionId: sessionId ?? undefined,
      detail: { from, to, reason: reason ?? null, closeReason: closeReason ?? null },
    })
    if (to === 'delivered') {
      try { emitHandoffDelivered(getTask(db, taskId)) } catch { /* 事件失败是旁路，不影响迁移 */ }
    }
  }, { db })
  // 确认侧（四条路径共用 closeDelivered，含链式自动放行）走同一个进程级 sink：交付事件也从这里出，
  // 少一处「忘接就不发事件」的可能（与上面观察者是同一套做法）。
  const disposeHandoffSink = setHandoffSink(handoffLog)
  return { disposeHandoffSink }
}

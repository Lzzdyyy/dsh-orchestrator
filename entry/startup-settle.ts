// 启动恢复（S2 对账 + 崩溃窗口收敛 + 补收集 + 看门狗/巡检/队列启动）。
// 顺序有语义：资源收敛在对账之前（避免同一任务的 goal / 检出被重复清两遍）；
// 看门狗在对账之后（先标 orphaned，剩下的 running 才交给空闲判定）。
import type { DatabaseSync } from 'node:sqlite'
import { listTasks } from '../packages/runtime-core/src/ledger.ts'
import type { ConfigShape } from '../packages/surfaces-host/src/config.ts'
import type { createLifecycle } from '../packages/surfaces-host/src/wiring/lifecycle.ts'
import type { QueueHandle } from '../packages/runtime-flow/src/queue.ts'
import type { StartupReconciler } from '../packages/runtime-flow/src/reconcile.ts'
import type { ArtifactDeliveryInput } from '../packages/runtime-flow/src/artifact/delivery.ts'

export interface StartupSettleInput {
  db: DatabaseSync
  config: ConfigShape
  lifecycle: ReturnType<typeof createLifecycle>
  reconciler: StartupReconciler
  queue: QueueHandle
  coordinatorIds: () => string[]
  isChildLive: (sessionId: string | null | undefined) => boolean
  settle: (input: ArtifactDeliveryInput) => Promise<unknown>
}

export async function recoverStartup({
  db, config, lifecycle, reconciler, queue, coordinatorIds, isChildLive, settle,
}: StartupSettleInput): Promise<void> {
  // 崩溃窗口收敛：状态已落库、但进程在释放持久资源（goal / 检出）之前退出 → 启动时补齐。
  lifecycle.convergeResources()
  // 启动对账（S2）：running 无活跃子会话 / catalog 查不到 → orphaned，并汇总上报一次；
  // 此时协调者可能还没加载，汇总会保留到 agent/created 再补发。
  await reconciler.reconcile({ coordinatorIds: coordinatorIds() })
  // 崩溃窗口补收集：子会话已 task_report done（交付自述落库）但回合末收集/结算没跑完 → 现在补上。
  // 按 `completed` 结算：交付已被子会话声明完成，落「已交付待确认」并把 `pending.summary` 带进台账与通知
  // （按 `error` 结算会落 failed，交付语义整段丢掉）。对账已跳过 `delivery_pending`，不会抢先标 orphaned。
  for (const task of listTasks(db)) {
    if (task.delivery_pending && !isChildLive(task.session_id)) {
      await settle({ taskId: task.id, sessionId: task.session_id, stopReason: 'completed', source: 'startup-recovery' })
    }
  }
  // 看门狗放在启动对账之后：先让 S2 把「进程重启后没人在跑」的 running 标 orphaned。
  lifecycle.watchdog.start()
  // 交付确认超时巡检：启动即扫一次，覆盖进程重启期间已经过期的 delivered。
  lifecycle.deliveredSweeper.start()
  // 启动恢复：pending 且没有子会话的任务重新入队；超时的（非排队）已在上面标 failed。
  queue.load()
  if (config.autoResumeQueue) queue.pump()
}

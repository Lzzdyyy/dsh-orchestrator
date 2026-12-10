// 回合结束 → 最终阶段保存 → 既有结算器。两个事件来源与启动恢复共用，不另造任务状态机。
import type { DatabaseSync } from 'node:sqlite'
import { getTask, findTaskBySession, setTaskArtifactStage, setTaskDeliveryPending } from '../ledger.ts'
import type { Task } from '../ledger/tasks.ts'
import type { SettlementReporter, SettlementReportInput, SettlementReportResult } from '../settlement.ts'
import { collectArtifactStage } from './stage.ts'
import { changedEventsOf, type WorkspaceChangesService } from './collect.ts'

/** 交付上报的入参：结算字段 + 本轮事件序号。 */
export interface ArtifactDeliveryInput extends SettlementReportInput {
  eventSeq?: number | null
}

/** `createArtifactDelivery` 的装配参数。 */
export interface ArtifactDeliveryOptions {
  db: DatabaseSync
  settlement: SettlementReporter
  sessionOf: (id: string | null | undefined) => unknown
  workspaceChanges: () => WorkspaceChangesService | null | undefined
  mainDir: () => string
  log?: (event: string, fields?: Record<string, unknown>) => void
  collect?: typeof collectArtifactStage
}

const errorCodeOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined

export function createArtifactDelivery({ db, settlement, sessionOf, workspaceChanges, mainDir, log = () => {}, collect = collectArtifactStage }: ArtifactDeliveryOptions) {
  const inflight = new Map<string, Promise<SettlementReportResult>>()
  const report = (input: ArtifactDeliveryInput): Promise<SettlementReportResult> => {
    const task: Task | undefined = input.taskId ? getTask(db, input.taskId) : findTaskBySession(db, input.sessionId)
    if (!task) return Promise.resolve(settlement.report(input))
    const running = inflight.get(task.id)
    if (running !== undefined) return running
    const promise = (async (): Promise<SettlementReportResult> => {
      if (task.status === 'running' || task.delivery_pending) {
        try {
          const session = sessionOf(task.session_id)
          const seq = input.eventSeq ?? changedEventsOf(session).at(-1)?.seq
          const pending = task.delivery_pending
          const pendingSeq = pending?.eventSeq as number | undefined
          await collect({
            db, task, cwd: task.target_dir ?? task.brief?.inheritedTarget ?? mainDir(),
            mainDir: mainDir(), session, workspaceChanges: workspaceChanges(),
            changedFiles: (pending?.changedFiles ?? []) as unknown[], artifacts: (pending?.artifacts ?? []) as unknown[],
            artifactsOmitted: (pending?.artifactsOmitted ?? 0) as number,
            eventSeq: pending && !(seq as number > (pendingSeq as number))
              ? (pendingSeq as number) + 1 : seq,
            key: `final:${task.attempts ?? 0}`, interrupted: input.stopReason !== 'completed' || pending?.frozen === false,
          })
        } catch (error) {
          const rawCode = errorCodeOf(error)
          const code = typeof rawCode === 'string' ? rawCode : 'save-failed'
          setTaskArtifactStage(db, task.id, { mode: 'unknown', complete: false, reason: code })
          log('task.artifacts.failed', { taskId: task.id, detail: { code } })
        }
      }
      // 用户可能在收集期间停止，结算器据当前状态决定，不让取消任务重新成交付。
      const result = settlement.report(input)
      if (getTask(db, task.id)?.delivery_pending) setTaskDeliveryPending(db, task.id, null)
      return result
    })().finally(() => inflight.delete(task.id))
    inflight.set(task.id, promise)
    return promise
  }
  return { report }
}

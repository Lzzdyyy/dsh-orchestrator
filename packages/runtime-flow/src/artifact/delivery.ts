// 回合结束 → 产物收集 → 最终阶段保存 → 既有结算器（原 artifact/delivery.ts + collect.ts）。
//
// 为什么合成一个模块：收集（collect）只被交付链与阶段快照调用，两者共享同一份
// workspaceChanges 摘要读取口径；拆开时同一个 seq 的摘要要跨文件再解释一遍。原路径保留 shim。
import type { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { getTask, findTaskBySession, setTaskArtifactStage, setTaskDeliveryPending } from '../../../runtime-core/src/ledger.ts'
import type { Task } from '../../../runtime-core/src/ledger/tasks.ts'
import type { SettlementReporter, SettlementReportInput, SettlementReportResult } from '../settlement.ts'
import { collectArtifactStage } from './stage.ts'
import { errorCodeOf } from '../../../kernel/src/cause.ts'
import { idOf } from '../../../kernel/src/util.ts'
import { sessionEventsOf } from '../../../kernel/src/session-events.ts'

// ── 从 workspaceChanges 摘要收集改动文件（原 collect.ts） ─────────────────────

/** 产物库单任务上限（与 ledger.MAX_TASK_ARTIFACTS 对齐；本模块不反向依赖 ledger）。 */
const MAX_AUTO_ARTIFACTS = 50

/** 子会话 `workspace/changes` 事件（宿主事件边界：只认这个 type 与有限数字 seq）。 */
const changedEventSchema = z.looseObject({ type: z.literal('workspace/changes'), seq: z.number().finite() })

/** 摘要的一回合与其中一条文件（宿主摘要边界：形状不符的字段按「没有」处理，不让整回合失败）。 */
const fileSchema = z.looseObject({
  path: z.string().trim().min(1).optional(),
  binary: z.unknown().optional().transform(value => value === true ? true : undefined),
  oversized: z.unknown().optional().transform(value => value === true ? true : undefined),
  added: z.number().finite().catch(0), deleted: z.number().finite().catch(0),
}).catch({ path: undefined, binary: undefined, oversized: undefined, added: 0, deleted: 0 })

const turnSchema = z.looseObject({ cwd: z.string().optional(), files: z.array(fileSchema).catch([]).default([]) }).catch({ files: [] })

/** workspaceChanges 摘要服务（外部能力，方法可选）。 */
const workspaceChangesSchema = z.object({
  summary: z.custom<(sessionId: string | undefined, seq: number) => unknown>().optional(),
})

/** `collectWorkspaceArtifacts` 的入参（schema 真源；`max` 越界/类型不符都回落默认上限）。 */
const collectOptionsSchema = z.object({
  session: z.unknown().optional(), workspaceChanges: workspaceChangesSchema.nullish(), fallbackCwd: z.unknown().optional(),
  max: z.number().finite().transform(value => Math.max(1, Math.floor(value))).catch(MAX_AUTO_ARTIFACTS).default(MAX_AUTO_ARTIFACTS),
  events: z.array(changedEventSchema).optional(), summaryFor: z.custom<(seq: number) => unknown>().optional(),
})

export type ChangedEvent = z.infer<typeof changedEventSchema>
export type WorkspaceChangesService = z.infer<typeof workspaceChangesSchema>
export type CollectArtifactsOptions = z.input<typeof collectOptionsSchema>

/** 收集到的一条产物。 */
export interface CollectedArtifact { path: string, label: string, exists: boolean }
/** 一次收集的结果。 */
export interface CollectArtifactsResult { artifacts: CollectedArtifact[], turns: number, omitted: number }

const labelOf = (file: z.infer<typeof turnSchema>['files'][number]): string => {
  if (file.binary !== undefined) return '二进制文件'
  if (file.oversized !== undefined) return '大文件'
  return file.added === 0 && file.deleted === 0 ? '有改动' : `+${file.added}/-${file.deleted}`
}

/** 子会话自己的 `workspace/changes` 事件；读通道不可用等同于「没有事件」。 */
export function changedEventsOf(session: unknown): ChangedEvent[] {
  return (sessionEventsOf(session) ?? []).flatMap(event => {
    const parsed = changedEventSchema.safeParse(event)
    return parsed.success ? [parsed.data] : []
  })
}

/**
 * 汇总一个子会话所有回合的改动文件。
 * - `path` 用摘要里的 cwd 解析成绝对路径；同一文件按路径去重，保留最后一次的计数标签；
 * - 服务缺失、会话不存在、摘要已随会话释放都只返回空结果，不让回报失败；
 * - `events` / `summaryFor` 可选：调用方已取好事件数组与摘要取值时传入，避免重复遍历/重复问。
 */
export function collectWorkspaceArtifacts(options: CollectArtifactsOptions = {}): CollectArtifactsResult {
  const { session, workspaceChanges, fallbackCwd, max, events, summaryFor } = collectOptionsSchema.parse(options)
  const sessionId = idOf(session)
  // 注入 `summaryFor` 时由调用方负责「可读性」判定；否则保持原判据（服务缺席/会话不存在都返回空）。
  if (typeof summaryFor !== 'function' && typeof workspaceChanges?.summary !== 'function') return { artifacts: [], turns: 0, omitted: 0 }
  if (sessionId === undefined) return { artifacts: [], turns: 0, omitted: 0 }
  const readSummary = summaryFor ?? ((seq: number): unknown => {
    try {
      return workspaceChanges?.summary?.(sessionId, seq)
    } catch {
      return undefined
    }
  })
  const byPath = new Map<string, CollectedArtifact>()
  let turns = 0
  for (const event of events ?? changedEventsOf(session)) {
    const summary = readSummary(event.seq)
    if (summary === null || summary === undefined) continue
    turns += 1
    const turn = turnSchema.parse(summary)
    const cwd = turn.cwd !== undefined && turn.cwd !== '' ? turn.cwd : fallbackCwd
    for (const file of turn.files) {
      if (file.path === undefined) continue
      const absolute = isAbsolute(file.path) ? file.path : typeof cwd === 'string' && cwd !== '' ? resolve(cwd, file.path) : undefined
      if (absolute !== undefined) byPath.set(absolute, { path: absolute, label: labelOf(file), exists: existsSync(absolute) })
    }
  }
  const all = [...byPath.values()]
  return { artifacts: all.slice(0, max), turns, omitted: Math.max(0, all.length - max) }
}

// ── 交付上报（原 delivery.ts） ───────────────────────────────────────────────

/** 交付上报的入参：结算字段 + 本轮事件序号。 */
export interface ArtifactDeliveryInput extends SettlementReportInput {
  eventSeq?: number | null
}

/** `createArtifactDelivery` 的装配参数（可选回调缺省由 schema 给；方法端口本身不校验）。 */
const deliveryOptionsSchema = z.object({
  db: z.custom<DatabaseSync>(),
  settlement: z.custom<SettlementReporter>(),
  sessionOf: z.custom<(id: string | null | undefined) => unknown>(),
  workspaceChanges: z.custom<() => WorkspaceChangesService | null | undefined>(),
  mainDir: z.custom<() => string>(),
  log: z.custom<(event: string, fields?: Record<string, unknown>) => void>().default(() => () => {}),
  collect: z.custom<typeof collectArtifactStage>().default(() => collectArtifactStage),
})
export type ArtifactDeliveryOptions = z.input<typeof deliveryOptionsSchema>

/** 事件序号：缺失/非有限数字按「没有」处理。 */
const seqSchema = z.number().finite().optional().catch(undefined)

export function createArtifactDelivery(options: ArtifactDeliveryOptions) {
  const { db, settlement, sessionOf, workspaceChanges, mainDir, log, collect } = deliveryOptionsSchema.parse(options)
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
          const seq = seqSchema.parse(input.eventSeq) ?? changedEventsOf(session).at(-1)?.seq
          const pending = task.delivery_pending
          const pendingSeq = z.number().finite().catch(0).parse(pending?.eventSeq)
          await collect({
            db, task, cwd: task.target_dir ?? task.brief?.inheritedTarget ?? mainDir(),
            mainDir: mainDir(), session, workspaceChanges: workspaceChanges(),
            changedFiles: (pending?.changedFiles ?? []) as unknown[], artifacts: (pending?.artifacts ?? []) as unknown[],
            artifactsOmitted: (pending?.artifactsOmitted ?? 0) as number,
            eventSeq: pending && !(seq !== undefined && seq > pendingSeq) ? pendingSeq + 1 : seq,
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

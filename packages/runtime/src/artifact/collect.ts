// 从 DSH 的 workspaceChanges 摘要里收集任务改动文件（artifact/collect）。
//
// 平台在每回合 stopping 时追加一条 `workspace/changes` 事件，摘要服务
// `workspaceChanges.summary(sessionId, seq)` 只对仍然存活的会话可读。这里不猜
// 文件名：遍历子会话自己的事件，逐条取摘要，按绝对路径去重合并。
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { idOf } from '../../../kernel/src/util.ts'
import { sessionEventsOf } from '../../../kernel/src/session-events.ts'

/** 产物库单任务上限（与 ledger.MAX_TASK_ARTIFACTS 对齐；本模块不反向依赖 ledger）。 */
const MAX_AUTO_ARTIFACTS = 50

/** 子会话 `workspace/changes` 事件（宿主事件边界：只认这个 type 与有限数字 seq）。 */
const changedEventSchema = z.looseObject({ type: z.literal('workspace/changes'), seq: z.number().finite() })

/** 摘要的一回合与其中一条文件（宿主摘要边界：形状不符的字段按「没有」处理，不让整回合失败）。 */
const fileSchema = z.looseObject({
  path: z.string().trim().min(1).optional(),
  binary: z.unknown().optional().transform(value => value === true ? true : undefined),
  oversized: z.unknown().optional().transform(value => value === true ? true : undefined),
  added: z.number().finite().catch(0),
  deleted: z.number().finite().catch(0),
}).catch({ path: undefined, binary: undefined, oversized: undefined, added: 0, deleted: 0 })

const turnSchema = z.looseObject({
  cwd: z.string().optional(),
  files: z.array(fileSchema).catch([]).default([]),
}).catch({ files: [] })

/** workspaceChanges 摘要服务（外部能力，方法可选）。 */
const workspaceChangesSchema = z.object({
  summary: z.custom<(sessionId: string | undefined, seq: number) => unknown>().optional(),
})

/** `collectWorkspaceArtifacts` 的入参（schema 真源；`max` 越界/类型不符都回落默认上限）。 */
const collectOptionsSchema = z.object({
  session: z.unknown().optional(),
  workspaceChanges: workspaceChangesSchema.nullish(),
  fallbackCwd: z.unknown().optional(),
  max: z.number().finite().transform(value => Math.max(1, Math.floor(value))).catch(MAX_AUTO_ARTIFACTS).default(MAX_AUTO_ARTIFACTS),
  events: z.array(changedEventSchema).optional(),
  summaryFor: z.custom<(seq: number) => unknown>().optional(),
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
 *
 * - `path` 用摘要里的 cwd 解析成绝对路径（摘要在 cwd 内给相对路径，cwd 外给绝对路径）；
 * - 同一文件在多个回合出现时按路径去重，保留最后一次的计数标签；
 * - 服务缺失、会话不存在、摘要已随会话释放都只返回空结果，不让回报失败。
 * - `events` / `summaryFor` 可选：调用方已取好事件数组、且要复用同一份摘要取值时传入，
 *   避免同一个会话被重复遍历、同一个 seq 被重复问一次（否则按原判据自行取）。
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

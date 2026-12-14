// 纯选择逻辑：只读宿主会话快照，不订阅、不发请求、不推演宿主动作。
import {
  ASSISTANT_AGENT_PRESET,
  COORDINATOR_AGENT_PRESET,
  DAY_MS,
  HOUR_MS,
  MAX_VISIBLE_COORDINATORS,
  MINUTE_MS,
  STATUS_FAILED,
  STATUS_IDLE,
  STATUS_RUNNING,
  STATUS_UNREAD,
  STATUS_WAITING,
  UNKNOWN_RELATIVE_TIME,
  UNTITLED_COORDINATOR,
} from './constants.ts'
import { failedChildCount, runningChildCount } from './session-running.ts'
import type { StatusPresentation } from './constants.ts'

export interface SessionListMetadataLike {
  readonly lastPromptAt?: number | null
}

export interface ProjectionValuesLike {
  readonly title?: string | null
  readonly agentPreset?: string | null
  readonly sessionListMetadata?: SessionListMetadataLike | null
  readonly subagentCatalog?: readonly { readonly id?: string }[]
}

export interface SessionProjectionSnapshotLike {
  readonly values?: ProjectionValuesLike
}

export interface SessionRowLike {
  readonly title?: string | null
  readonly parentId?: string
  readonly parentSessionId?: string
  readonly origin?: string
  readonly updatedAt?: number
  readonly running?: boolean
  readonly projectionValues?: ProjectionValuesLike
}

export interface SessionStatusLike {
  readonly running?: boolean
  readonly pendingInteraction?: unknown
  readonly completionUnread?: boolean
  readonly completionFailed?: boolean
}

export interface CoordinatorSources {
  readonly ids?: readonly string[]
  readonly byId?: Readonly<Record<string, SessionRowLike | undefined>>
  readonly projectionsBySession?: Readonly<Record<string, SessionProjectionSnapshotLike | undefined>>
  readonly statuses?: ReadonlyMap<string, SessionStatusLike> | undefined
}

export interface CoordinatorChip {
  readonly id: string
  readonly title: string
  readonly statusLabel: string
  readonly statusDetail: string
  readonly tone: StatusPresentation['tone']
  readonly runningSubagentCount: number
  readonly failedSubagentCount: number
  readonly lastActivity: number | undefined
  readonly relative: string
}

export interface CoordinatorChips {
  readonly total: number
  readonly visible: readonly CoordinatorChip[]
  readonly overflow: number
}

export interface ChatTimelineLike {
  readonly turnOrder?: readonly number[]
}

export interface ChatSnapshotLike {
  readonly timeline?: ChatTimelineLike
}

export interface TurnLocationLike {
  readonly turn?: number
}

const nonEmpty = (value: string | null | undefined): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined

const finiteNumber = (value: number | null | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const presetOf = (sources: CoordinatorSources, id: string): string | null | undefined => {
  const projected = sources.projectionsBySession?.[id]?.values?.agentPreset
  if (projected !== undefined) return projected
  return sources.byId?.[id]?.projectionValues?.agentPreset
}

const isSubagent = (row: SessionRowLike | undefined): boolean =>
  row?.parentId !== undefined || row?.parentSessionId !== undefined || row?.origin === 'subagent'

const mainSessionOf = (sources: CoordinatorSources, currentSessionId: string): boolean => {
  const preset = presetOf(sources, currentSessionId)
  if (preset === ASSISTANT_AGENT_PRESET) return true
  // 宿主漂移/冷会话没有 agentPreset 时退化为「root 会话」；子会话仍不当作主会话。
  if (preset === undefined) {
    const row = sources.byId?.[currentSessionId]
    return row !== undefined && !isSubagent(row)
  }
  return false
}

const titleOf = (sources: CoordinatorSources, id: string): string => {
  const projected = sources.projectionsBySession?.[id]?.values?.title
  return nonEmpty(projected) ?? nonEmpty(sources.byId?.[id]?.title) ?? UNTITLED_COORDINATOR
}

const lastActivityOf = (sources: CoordinatorSources, id: string): number | undefined => {
  const projected = sources.projectionsBySession?.[id]?.values?.sessionListMetadata?.lastPromptAt
  const summarized = sources.byId?.[id]?.projectionValues?.sessionListMetadata?.lastPromptAt
  return finiteNumber(projected) ?? finiteNumber(summarized) ?? finiteNumber(sources.byId?.[id]?.updatedAt)
}

const presentationOf = (
  status: SessionStatusLike | undefined,
  rowRunning: boolean | undefined,
  runningSubagents: number,
): StatusPresentation => {
  // running 优先：主会话在跑、宿主行标了 running、或任一子会话在跑，都算运行中。
  if (status?.running === true || rowRunning === true || runningSubagents > 0) return STATUS_RUNNING
  // 失败/等待/未读只认主会话状态；子会话失败单独计数，不把整体翻成失败。
  if (status?.completionFailed === true) return STATUS_FAILED
  if (status?.pendingInteraction !== undefined && status.pendingInteraction !== null) return STATUS_WAITING
  if (status?.completionUnread === true) return STATUS_UNREAD
  return STATUS_IDLE
}

const statusDetailOf = (
  presentation: StatusPresentation,
  runningSubagents: number,
  failedSubagents: number,
): string => [
  presentation.label,
  ...(runningSubagents > 0 ? [`（${runningSubagents} 个子任务在跑）`] : []),
  ...(failedSubagents > 0 ? [`（${failedSubagents} 个子任务失败）`] : []),
].join('')

const compareChips = (left: CoordinatorChip, right: CoordinatorChip): number => {
  if (left.lastActivity === undefined && right.lastActivity === undefined) return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  if (left.lastActivity === undefined) return 1
  if (right.lastActivity === undefined) return -1
  if (left.lastActivity !== right.lastActivity) return right.lastActivity - left.lastActivity
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * 选出助理主会话当前可见的协调者会话。
 *
 * 状态优先级固定为 `running（含运行中子会话）> completionFailed > pendingInteraction > completionUnread > 空闲`；
 * 子会话的失败只计数不冒泡：父会话失败才整体失败；
 * 协调者识别只认宿主投影里的 `agentPreset`，缺失字段一律降级而不是抛错。
 */
export function selectCoordinatorChips(
  sources: CoordinatorSources,
  currentSessionId: string,
  now: number,
): CoordinatorChips {
  if (currentSessionId === '' || !mainSessionOf(sources, currentSessionId)) {
    return { total: 0, visible: [], overflow: 0 }
  }
  const ids = sources.ids ?? []
  const coordinators = ids
    .filter(id => id !== currentSessionId)
    .filter(id => !isSubagent(sources.byId?.[id]))
    .filter(id => presetOf(sources, id) === COORDINATOR_AGENT_PRESET)
  const chips = coordinators.map((id): CoordinatorChip => {
    const runningSubagentCount = runningChildCount(sources, id, sources.statuses)
    const failedSubagentCount = failedChildCount(sources, id, sources.statuses)
    const status = presentationOf(sources.statuses?.get(id), sources.byId?.[id]?.running, runningSubagentCount)
    const lastActivity = lastActivityOf(sources, id)
    return {
      id,
      title: titleOf(sources, id),
      statusLabel: status.label,
      statusDetail: statusDetailOf(status, runningSubagentCount, failedSubagentCount),
      tone: status.tone,
      runningSubagentCount,
      failedSubagentCount,
      lastActivity,
      relative: formatRelativeTime(now, lastActivity),
    }
  }).sort(compareChips)
  const visible = chips.slice(0, MAX_VISIBLE_COORDINATORS)
  return { total: chips.length, visible, overflow: chips.length - visible.length }
}

/** 「N 分钟前」只取决于本地时间；缺失/非法时间戳显示「—」。 */
export function formatRelativeTime(now: number, timestamp: number | null | undefined): string {
  const at = finiteNumber(timestamp)
  if (at === undefined || !Number.isFinite(now)) return UNKNOWN_RELATIVE_TIME
  const elapsed = Math.max(0, now - at)
  if (elapsed < MINUTE_MS) return '刚刚'
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)} 分钟前`
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)} 小时前`
  return `${Math.floor(elapsed / DAY_MS)} 天前`
}

/**
 * `turnTail` 的 owner.turn 是 TurnLocation（`{ turn, start, end, ... }`）；比较它的数字轮次。
 * 兼容裸数字只是防御历史宿主形状，不参与正常路径。
 */
export function isLatestTurn(
  turn: TurnLocationLike | number | null | undefined,
  timeline: ChatTimelineLike | null | undefined,
): boolean {
  const number = typeof turn === 'number' ? turn : turn?.turn
  const order = timeline?.turnOrder
  if (typeof number !== 'number' || !Array.isArray(order) || order.length === 0) return false
  return order[order.length - 1] === number
}

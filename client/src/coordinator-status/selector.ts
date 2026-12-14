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
import type { StatusPresentation } from './constants.ts'

export interface SessionListMetadataLike {
  readonly lastPromptAt?: number | null
}

export interface ProjectionValuesLike {
  readonly title?: string | null
  readonly agentPreset?: string | null
  readonly sessionListMetadata?: SessionListMetadataLike | null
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
  readonly tone: StatusPresentation['tone']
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

const presentationOf = (status: SessionStatusLike | undefined): StatusPresentation => {
  if (status?.completionFailed === true) return STATUS_FAILED
  if (status?.pendingInteraction !== undefined && status.pendingInteraction !== null) return STATUS_WAITING
  if (status?.running === true) return STATUS_RUNNING
  if (status?.completionUnread === true) return STATUS_UNREAD
  return STATUS_IDLE
}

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
 * 状态优先级固定为 `completionFailed > pendingInteraction > running > completionUnread > 空闲`；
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
    const status = presentationOf(sources.statuses?.get(id))
    const lastActivity = lastActivityOf(sources, id)
    return {
      id,
      title: titleOf(sources, id),
      statusLabel: status.label,
      tone: status.tone,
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

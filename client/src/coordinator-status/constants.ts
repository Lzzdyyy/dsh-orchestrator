// 协调者状态 chip 的常量化契约：preset id 以 cordis.patch.yml 的静态 Preset 为准。
// 协调者: cordis.patch.yml:96-99（id: orch-coordinator-preset / id: orch-coordinator）。
// 助理:   cordis.patch.yml:49-52（id: orch-assistant-preset / id: orch-assistant）。
export const COORDINATOR_AGENT_PRESET = 'orch-coordinator'
export const ASSISTANT_AGENT_PRESET = 'orch-assistant'

export const MAX_VISIBLE_COORDINATORS = 2
export const RELATIVE_TIME_REFRESH_MS = 30_000

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

export const UNTITLED_COORDINATOR = '—'
export const UNKNOWN_RELATIVE_TIME = '—'

export type StatusTone = 'running' | 'waiting' | 'failed' | 'unread' | 'idle'

export interface StatusPresentation {
  readonly label: string
  readonly tone: StatusTone
}

export const STATUS_RUNNING: StatusPresentation = { label: '运行中', tone: 'running' }
export const STATUS_WAITING: StatusPresentation = { label: '等待交互', tone: 'waiting' }
export const STATUS_FAILED: StatusPresentation = { label: '失败', tone: 'failed' }
export const STATUS_UNREAD: StatusPresentation = { label: '完成未读', tone: 'unread' }
export const STATUS_IDLE: StatusPresentation = { label: '空闲', tone: 'idle' }

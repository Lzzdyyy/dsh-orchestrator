/**
 * 客户端与宿主 / 插件服务端的线上数据形状（wire shapes）。
 *
 * 这些对象由 `src/host-route.ts` 的只读投影（snapshot / group / pack / roles…）下发，服务端把它们
 * 当 `unknown` JSON 处理，没有可 `import type` 的单一接口；这里按**实际消费的字段**声明最小结构，
 * 字段一律尽量宽（服务端会做兜底归一化），组件只读不求改。
 *
 * 状态枚举与服务端同源：`TaskStatus` 直接取自 `src/status-facts.ts`（不复制方言）。
 */
import type { TaskStatus } from '../../packages/kernel/src/status-facts.ts'

/** 一条验收检查的声明（task_create.checks）。 */
export interface CheckSpec { name?: string; command?: unknown; [key: string]: unknown }

/** 一条验收检查的执行结果（task_report done 前写入）。 */
export interface CheckResult {
  name?: string
  ok?: boolean
  skipped?: boolean
  timedOut?: boolean
  exitCode?: number | null
  durationMs?: number
  error?: string | null
  truncated?: boolean
  outputTail?: string
  [key: string]: unknown
}

/** 交付前机器验收摘要（snapshot 列表小标 / 抽屉）。 */
export interface TaskAcceptance {
  ok: boolean
  total: number
  passed: number
  skipped: number
  failed: number
  ranAt: number | null
  cwd?: string | null
  spec?: CheckSpec[]
  results?: CheckResult[]
}

/** 任务产物行（snapshot / group / detail 共用）。 */
export interface TaskArtifact {
  path: string
  label?: string | null
  exists?: boolean
}

/** 产物落盘阶段（`mode` + 是否完整 + git 未归档提示）。 */
export interface ArtifactStage {
  mode: string
  complete?: boolean
  git?: { unarchived?: boolean } | null
}

/** 平台 goal 只读状态（snapshot 只下发生命周期字段）。 */
export interface GoalStateView {
  objective?: string | null
  phase: string | null
  maxGoalRounds?: number | null
  activation: string | null
  revision: number | null
  roundsStarted?: number
  updatedAt?: number | null
}

/** 交接契约 v1 的精简投影（谁/何时确认 + 轮次 + 验收证据）。 */
export interface TaskHandoff {
  contract?: number | string
  acceptedByLabel?: string | null
  deliveredAt?: number | null
  acceptedAt?: number | null
  acceptedBy?: string | null
  rounds?: { turns?: number; followups?: number }
  evidence?: { acceptance?: { passed?: number; total?: number } | null; artifacts?: unknown[] | null } | null
}

/** 官方 Team 板关联（创建时的 CAS 基线 + 只读行）。 */
export interface TeamTaskRef {
  id: string
  revision?: number | null
  row?: { statusLabel?: string } | null
  degraded?: { code?: string; message?: string } | null
}

/** 面板快照里的一行任务（`src/host-route.ts` 的 snapshot.tasks[]）。 */
export interface PanelTask {
  id: string
  ref: string | null
  title: string
  status: TaskStatus | string
  label?: string
  tone?: string
  childSessionId: string | null
  coordinatorSession: string | null
  targetDir: string | null
  artifactDir?: string | null
  artifactStoreDir?: string | null
  artifactStage?: ArtifactStage | null
  deliveryPending?: boolean
  readOnly?: boolean
  planFirst?: boolean
  planState?: string
  worktreeState?: string
  worktreeBranch?: string | null
  worktreePath?: string | null
  worktreeBase?: string | null
  worktreeSource?: string
  retryOf?: string | null
  groupId: string | null
  plannedAt: number | null
  canPlan?: boolean
  dependsOn: string[]
  writeScopes?: string[]
  priority: number
  question: string | null
  options: string[]
  artifacts: TaskArtifact[]
  deliveredAt: number | null
  closeReason?: string | null
  handoff: TaskHandoff | null
  teamTask: TeamTaskRef | null
  acceptance: TaskAcceptance | null
  canFollowup?: boolean
  canClose?: boolean
  canDelete?: boolean
  queued?: boolean
  stale?: boolean
  updatedAt: number
  lastEventAt: number
  error: string | null
  goalState: GoalStateView | null
  /** 组投影新增的只读字段（台账 `tasks.created_at`），老投影 / 组外前置可能没有。 */
  createdAt?: number
  /** 组投影的展示字段（状态文案 / 产物数 / 前置数 / 进度步数）。 */
  statusLabel?: string
  artifactCount?: number
  dependencies?: number
  progressCount?: number
  /** 组页给节点补的展示字段（快照本身不返回）。 */
  groupName?: string
  /** 组外前置幽灵节点。 */
  external?: boolean
}

/** 快照里的主会话 / 协调者名单。 */
export interface SnapshotMainSession {
  id: string | null
  ids?: string[]
  live?: boolean
  anyLive?: boolean
  coordinators?: { id: string; primary?: boolean; live?: boolean | null }[]
  context?: unknown
}

/** 官方 Team 板只读行（snapshot.teamBoard.rows[]）。 */
export interface TeamBoardRow {
  id: string
  subject?: string
  status?: string
  statusLabel?: string
  owner?: string
  blockedBy?: string[]
  revision?: number | null
}

/** 官方 Team 板只读分区（`enabled !== true` 时面板整区隐藏）。 */
export interface TeamBoardView {
  enabled?: boolean
  rows?: TeamBoardRow[]
  degraded?: { code?: string; message?: string } | null
}

/** 面板快照（`GET endpoint: 'snapshot'`）。 */
export interface PanelSnapshot {
  ok?: boolean
  at?: number
  mainSession?: SnapshotMainSession | null
  inboxCount?: number
  tasks?: PanelTask[]
  teamBoard?: TeamBoardView | null
}

/** 组卡 / 组头（`groups` 列表与 `group` 详情的投影）。 */
export interface GroupCounts {
  total?: number
  done?: number
  delivered?: number
  active?: number
  failed?: number
}

export interface GroupSummary {
  id: string
  name: string
  goal?: string | null
  archived?: boolean
  color?: string | null
  automationCount?: number
  automationActiveCount?: number
  counts?: GroupCounts
  nextPlannedAt?: number | null
  artifactCount?: number
  canRename?: boolean
  canArchive?: boolean
  virtual?: boolean
}

/** 组详情（`endpoint: 'group'`）：看板任务 + 产物 + 关系图组外前置。 */
export interface GroupArtifact extends TaskArtifact { taskId: string; taskTitle?: string }

export interface GroupDetail {
  group: GroupSummary
  tasks: PanelTask[]
  artifacts: GroupArtifact[]
  graph?: { external?: PanelTask[]; truncated?: boolean } | null
}

/** 依赖图节点（`dependencyGraph` 只读 id / dependsOn）。 */
export interface GraphNode {
  id: string
  dependsOn?: string[]
  groupName?: string
  groupId?: string
  external?: boolean
}

/** 自动化镜像行（`endpoint: 'automations'`）。 */
export interface AutomationRow {
  id: string
  title: string
  active?: boolean
  hostMissing?: boolean
  targetMissing?: boolean
  kind?: string
  refId?: string | null
  refLabel?: string | null
  timingText?: string
  prompt?: string
  targetSession?: string | null
  nextFireAt?: number | null
  lastDeliveryAt?: number | null
}

/** 复盘页统计（`endpoint: 'stats'`）。 */
export interface ReviewStats {
  days: number
  delivered: number
  accepted: number
  failed: number
  avgDeliverMs: number | null
  failures: { reason: string; count: number }[]
  artifacts: { ext: string; count: number }[]
  groups: { id: string | null; name: string; delivered: number; failed: number; total: number }[]
}

/** 产物库一行（`endpoint: 'artifacts'`）。 */
export interface ArtifactItem {
  taskId: string
  title?: string
  status?: string | null
  path: string
  label?: string | null
  at?: number | null
  project?: string | null
  targetDir?: string | null
  exists?: boolean
  childSessionId?: string | null
}

/** 产物预览（`endpoint: 'preview'`）。 */
export interface PreviewData {
  kind?: string
  text?: string
  size?: number
  truncated?: boolean
}

/** 能力包快照行。 */
export interface PackRow {
  id: string
  name?: string
  description?: string
  installed?: boolean
  [key: string]: unknown
}

/** 角色编辑器一行。 */
export interface RoleRow {
  id: string
  label?: string
  provider?: string | null
  model?: string | null
  effort?: string | null
  builtin?: boolean
  [key: string]: unknown
}

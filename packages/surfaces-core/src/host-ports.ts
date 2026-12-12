// 工具层对宿主服务的**窄口类型**（纯类型，无运行期代码）。
// deps.ts 只保留派生 helper 与构造器；工具文件与测试从这里（经 deps.ts 再导出）拿端口类型。
import type { DatabaseSync } from 'node:sqlite'
import type { Task } from '../../runtime-core/src/ledger.ts'
import type { Dispatcher } from '../../runtime-task/src/dispatch.ts'
import type { RoleRow } from '../../runtime-agents/src/builtin-roles.ts'
import type { RolePersistOutcome, RoleWriteGuard } from '../../runtime-agents/src/role-service.ts'
import type { TaskCheck } from '../../runtime-task/src/task/create-args.ts'
import type { PackService } from '../../pack/src/service.ts'
import type { RepoFacts } from '../../runtime-task/src/worktree.ts'
import type { CoordinatorStatus } from '../../kernel/src/coordinator-set.ts'

/** 日志字段包（事件自定，消费方自行收窄）。 */
export type LogFields = Record<string, unknown>

/** 宿主 logger 的最小形状（日志绝不能打断主流程）。 */
export interface LoggerLike {
  log?: (event: string, fields?: LogFields) => void
}

/** 已登记工作区（只读视图；宿主 registry 的项）。 */
export interface WorkspaceInfo {
  id?: string
  title?: string
  path?: string
}

/** 工作区服务（惰性 getter 取到；取不到按「无工作区」降级）。 */
export interface WorkspaceService {
  list?: () => unknown
}

export type WorkspacesSource = (() => WorkspaceService | undefined) | WorkspaceService | undefined

/** 默认工作目录来源（task_report 会带任务行再问一次，历史装配允许忽略参数）。 */
export type DefaultCwdSource = string | ((task?: Task) => string | undefined)

/** `project` 参数推断结果（`resolveProjectHint` 的产物）。 */
export interface ProjectHint {
  key: string
  path?: string
  title?: string
  known: boolean
  exists?: boolean
  ambiguous?: string[]
}

/** `findTaskInput` 的结果：命中给任务行，未命中给可读文案。 */
export type FoundTask = { ok: true; task: Task } | { ok: false; message: string }

/** 队列的对外面（工具只用到这几个）。 */
export interface EnqueueOutcome {
  task?: Task
  position: number
}

export interface ToolQueue {
  pendingCount?: () => number
  position: (taskId: string) => number
  remove: (taskId: string) => unknown
  pump: () => unknown
  enqueueAndPump: (taskId: string) => Promise<EnqueueOutcome>
}

/** 通知出口（工具只 push 一条结构化通知）。 */
export interface NotifierLike {
  push: (notice: Record<string, unknown>) => unknown
}

/** 平台 goal 桥（派发后 attach / 续派 update / 停止 clear / 确认完成 complete；不可用时静默）。 */
export interface GoalBridgeLike {
  attach?: (taskId: string | null | undefined, sessionId: string, objective: string) => unknown
  update?: (taskId: string | null | undefined, sessionId: string, objective: string) => unknown
  clear?: (taskId: string | null | undefined, sessionId: string | null | undefined) => unknown
  complete?: (taskId: string | null | undefined, sessionId: string | null | undefined) => unknown
}

/** 官方 Team 板只读关联。 */
export interface TeamBoardLike {
  link?: (agent: unknown, teamTaskId: string) => unknown
}

/** 会话检索服务（context history 用）。 */
export interface SessionSearchHit {
  header?: { id?: string; cwd?: string }
  sessionId?: string
  bestMatch?: { snippet?: string }
  snippet?: string
}

export interface SessionQueryService {
  searchSessions?: (query: { query: string; limit: number }) => Promise<{ items?: SessionSearchHit[] } | undefined>
}

export type SessionQuerySource = (() => SessionQueryService | undefined) | SessionQueryService | undefined

/** 一条会话事件（只读 seq 用于交付快照的事件水位）。 */
export interface SessionEventLike {
  seq?: number
  [key: string]: unknown
}

/** 宿主会话服务（task_report 收集快照用）。 */
export interface SessionHandle {
  events?: SessionEventLike[]
  [key: string]: unknown
}

export interface SessionsService {
  get?: (id: string) => SessionHandle | undefined
}

/** 宿主会话日志正文读取器（task_status 的 include=full 冷读用）。 */
export interface BodySourceLike {
  lastAssistant?: (sessionId: string) => Promise<string | undefined>
}

export type SessionsSource = (() => SessionsService | undefined) | SessionsService | undefined

/** 宿主 llm 注册表（角色校验用）。 */
export interface LlmRegistryLike {
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
  [key: string]: unknown
}

export type LlmSource = () => LlmRegistryLike | undefined

/** 角色表读取器（index 注入运行时视图；也接受直接给的数组）。 */
export type RoleSource = (() => readonly RoleRow[]) | readonly RoleRow[]

export type PersistRoles = (nextRoles: RoleRow[]) => Promise<RolePersistOutcome | undefined>

/** 交付前验收执行器（生产为 `runChecks`）。 */
export interface AcceptanceResult {
  ok: boolean
  ranAt: number
  cwd: string | null
  total: number
  passed: number
  skipped: number
  failed: number
  results: object[]
}

export type AcceptanceRunner = (input: { checks: TaskCheck[], cwd: string | undefined }) => Promise<AcceptanceResult>

/** 宿主侧 git 能力（worktree 服务；普通任务一次都不会调用）。类型与 worktree/service.ts 的探测结果同一份。 */
export type WorktreeFacts = RepoFacts

export interface WorktreeService {
  probeRepo: (dir: string | undefined) => Promise<WorktreeFacts>
  refExists: (repoRoot: string | undefined, ref: string) => Promise<boolean>
  branchExists: (repoRoot: string | undefined, ref: string) => Promise<boolean>
}

/** 工具面实际读取的配置子集（宿主 `ConfigShape` 结构上可赋值；端口不反向 import surfaces-host）。 */
export interface ToolConfig {
  staleMinutes?: number
  coordinatorSession?: string
  worktreeRecentDays?: number
  memoryStateTtlDays?: number
  maxQueue?: number
  worktreePolicy?: string
  memoryInject?: boolean
  memoryLimit?: number
  sameDirGuard?: string
  deliveredTimeoutMinutes?: number
  stateDir?: string
  roles?: string | readonly RoleRow[]
}

/** `createTools` 收到的装配注入（宿主服务/home 路径/派生读取器）；除 db 外都可以缺省。 */
export interface ToolDepsInput {
  db?: DatabaseSync
  dispatcher?: Dispatcher
  queue?: ToolQueue
  notifier?: NotifierLike
  config?: ToolConfig
  coordinatorStatus?: () => CoordinatorStatus
  logger?: LoggerLike
  workspaces?: WorkspacesSource
  defaultCwd?: DefaultCwdSource
  artifactCwd?: string | (() => string | undefined)
  sessionQuery?: SessionQuerySource
  sessions?: SessionsSource
  bodySource?: BodySourceLike
  workspaceChanges?: unknown
  goalBridge?: GoalBridgeLike
  teamBoard?: TeamBoardLike
  stateDir?: string
  worktree?: WorktreeService
  cleanupWorktree?: (task: Task | undefined) => unknown
  taskOfAgent?: (agentId: string) => Task | undefined
  capabilityPacks?: PackService
  llm?: LlmSource
  roles?: RoleSource
  persistRoles?: PersistRoles
  roleGuard?: RoleWriteGuard
  runAcceptance?: AcceptanceRunner
}

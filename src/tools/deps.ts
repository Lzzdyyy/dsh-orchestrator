// 工具层共享上下文（`deps`）：把 createTools 收到的装配注入收成**一个对象**，14 个工具工厂的签名统一为
// `createXxxTool(deps)`（约定见 src/tools.ts 顶部注释）。
//
// 为什么要有它：以前这些 helper 都是 `createTools` 闭包里的自由变量，拆到每工具一个文件后必须显式注入；
// 由本模块做**一次**构造，工具文件在工厂首行 `const { … } = deps` 解构自己用到的键。
//
// 约定（新增工具/新增依赖时照这个来）：
//   - 纯常量与纯小工具（labelOf / short / 状态集合）走 `./shared.ts`；
//   - 运行期能力（db / dispatcher / queue / notifier / config / logger / 宿主服务 / 路径解析 / 文案查询）只走 deps；
//   - 工具文件**不许**出现第二套取数入口（不传 ctx、不 require、不读 env、不自己 new 服务）；
//   - 工具私有的 helper 留在工具文件里（只此一处用），不要塞回 deps。
//
// deps 键清单与使用方（工具文件里的 `const { … } = deps` 必须与这张表一致）：
//   - 原始注入（原样透传）：db / dispatcher / queue / notifier / config / logger / workspaces / defaultCwd /
//     artifactCwd / sessionQuery / sessions / bodySource / workspaceChanges / goalBridge / teamBoard / stateDir /
//     worktree / cleanupWorktree / taskOfAgent / capabilityPacks / llm / roles / persistRoles / roleGuard / runAcceptance
//   - 派生 helper：log / labelFor / findTaskInput / sanitizeFacing / status / coordinatorIds / invalidHint /
//     unbound / UNBOUND_HINT / MAIN_ONLY_HINT / requireMain / attributorOf / workspaceList / defaultDir /
//     workspaceRoot / workspaceForPath / resolveProjectHint
//   - staleMinutes / coordinatorSession / lessonStateDir / worktreeService（原 createTools 的局部派生）
//
// | 工具文件 | 用到的 deps |
// | --- | --- |
// | task-create.ts | db, config, log, sanitizeFacing, defaultDir, roles, llm, queue, status, coordinatorSession, worktreeService, stateDir, workspaces, lessonStateDir, workspaceList, workspaceRoot, requireMain, invalidHint, teamBoard |
// | task-list.ts | db, staleMinutes, requireMain |
// | task-status.ts | db, config, findTaskInput, requireMain, bodySource |
// | task-detail.ts | db, findTaskInput, log |
// | task-message.ts | db, dispatcher, queue, config, logger, goalBridge, cleanupWorktree, findTaskInput, labelFor, log, workspaceRoot, defaultDir, status, invalidHint, attributorOf, requireMain, unbound, UNBOUND_HINT |
// | read-workspace.ts | db, log, workspaceRoot, requireMain |
// | context.ts | db, defaultDir, workspaceList, workspaceForPath, resolveProjectHint, sessionQuery |
// | memory-note.ts | db, config, log, coordinatorIds, UNBOUND_HINT, resolveProjectHint, taskOfAgent |
// | task-report.ts | db, dispatcher, queue, notifier, config, log, findTaskInput, labelFor, sanitizeFacing, workspaceRoot, workspaceChanges, sessions, runAcceptance, invalidHint, defaultCwd |
// | plan-save.ts | db, log, workspaceRoot, findTaskInput, sanitizeFacing |
// | artifact-save.ts | db, workspaceRoot, findTaskInput |
// | capability-pack.ts | capabilityPacks |
// | model-routes.ts | llm, requireMain |
// | role-manage.ts | roles, persistRoles, llm, roleGuard, requireMain |
//
// 没用到的键不出现（14 个工厂各自解构最小的面）：例如 task_list 只拿 db + staleMinutes + requireMain；
// 只读的 read_workspace 不拿 dispatcher/queue/goalBridge；plan_save/artifact_save 不拿 worktree/teamBoard；
// capability_pack / model_routes / role_manage 三个工具连 db 都不拿。

import { statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getTask, titleCountsOf } from '../ledger.ts'
import type { Task } from '../ledger.ts'
import { GLOBAL_PROJECT, projectKeyOf } from '../memory.ts'
import { taskLabel } from '../task/label.ts'
import { TASK_REF_UNKNOWN, resolveTaskInput, taskRefOf } from '../task/ref.ts'
import { createUserFacingSanitizer } from '../user-facing.ts'
import { inferWorkspaceTarget } from '../workspace-match.ts'
import { createWorktreeService } from '../worktree.ts'
import { runChecks } from '../acceptance.ts'
import type { ConfigShape } from '../config.ts'
import type { Dispatcher } from '../dispatch.ts'
import type { RoleRow } from '../builtin-roles.ts'
import type { RolePersistOutcome, RoleWriteGuard } from '../role-service.ts'
import type { ToolExecContext } from '../tool-kit.ts'
import type { TaskCheck } from '../task/create-args.ts'
import type { PackService } from '../pack/service.ts'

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

/** 协调者名单的只读状态（副协调者在线也算可用）。 */
export interface CoordinatorStatus {
  id?: string
  ids?: string[]
  live?: boolean
  anyLive?: boolean
}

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

/** 宿主 llm 注册表（model_routes / 角色校验用）。 */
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

/** 宿主侧 git 能力（worktree 服务；普通任务一次都不会调用）。 */
export interface WorktreeFacts {
  isRepo?: boolean
  repoRoot?: string
  [key: string]: unknown
}

export interface WorktreeService {
  probeRepo: (dir: string | undefined) => Promise<WorktreeFacts>
  refExists: (repoRoot: string | undefined, ref: string) => Promise<boolean>
  branchExists: (repoRoot: string | undefined, ref: string) => Promise<boolean>
}

/** `createTools` 收到的装配注入（宿主服务/home 路径/派生读取器）。 */
export interface ToolDepsInput {
  db?: DatabaseSync
  dispatcher?: Dispatcher
  queue?: ToolQueue
  notifier?: NotifierLike
  config?: ConfigShape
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

/** 工具工厂拿到的唯一上下文（派生 helper 与原始注入同一对象）。 */
export interface ToolDeps {
  db: DatabaseSync
  // 装配契约：createTools 的生产装配必带 dispatcher / queue（与 db 同口径）；schema-only 调用不会触达它们。
  dispatcher: Dispatcher
  queue: ToolQueue
  notifier: NotifierLike
  config?: ConfigShape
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
  runAcceptance: AcceptanceRunner
  // 派生 helper（原 createTools 闭包里的同一份实现）。
  staleMinutes: number
  coordinatorSession: string
  worktreeService: WorktreeService
  log: (event: string, fields?: LogFields) => void
  labelFor: (task: Task) => string
  findTaskInput: (raw: unknown) => FoundTask
  sanitizeFacing: (text: string) => string
  status: () => CoordinatorStatus
  lessonStateDir?: string
  coordinatorIds: () => string[]
  invalidHint: () => string
  unbound: () => boolean
  UNBOUND_HINT: string
  MAIN_ONLY_HINT: string
  requireMain: (exec?: ToolExecContext) => string | undefined
  attributorOf: (exec?: ToolExecContext) => string
  workspaceList: () => WorkspaceInfo[]
  defaultDir: () => string | undefined
  workspaceRoot: () => string | undefined
  workspaceForPath: (path: unknown) => WorkspaceInfo | undefined
  resolveProjectHint: (hint: unknown) => ProjectHint
}

export function createToolDeps({
  db, dispatcher, queue, notifier, config, coordinatorStatus, logger, workspaces, defaultCwd, artifactCwd,
  sessionQuery, sessions, bodySource, workspaceChanges, goalBridge, teamBoard, stateDir, worktree, cleanupWorktree,
  taskOfAgent, capabilityPacks, llm, roles, persistRoles, roleGuard, runAcceptance = runChecks,
}: ToolDepsInput = {}): ToolDeps {
  // createTools 总会带 db 进来；schema-only 的静态检查（createTools({})）不会调用读库路径。
  const database = db as DatabaseSync

  const staleMinutes = config?.staleMinutes ?? 30
  const coordinatorSession = config?.coordinatorSession ?? 'unknown'
  // P9：宿主侧 git 能力（测试注入 fake；生产用 execFile）。普通任务一次都不会调用它。
  const worktreeService = worktree ?? createWorktreeService({
    recentDays: config?.worktreeRecentDays ?? 7,
    log: (event: string, fields?: object) => { try { logger?.log?.(event, fields as LogFields | undefined) } catch { /* 日志不能打断主流程 */ } },
  })
  const log = (event: string, fields?: LogFields): void => {
    try { logger?.log?.(event, fields) } catch { /* 日志绝不能打断主流程 */ }
  }
  // 对外显示名：重名短后缀要全量任务，统一用台账现查；通知的 displayName 也在这里算好。
  const labelFor = (task: Task): string => taskLabel(task, { counts: titleCountsOf(database) })
  // 版本 B《ID 出口网关》：**五个 task_* 工具的唯一解析入口**（先 t-xxxx，未命中再 tk-xxxxxx）。
  // 空值/未知值/已失效都给可读文案（不含表名/SQL/内部列名/裸编号），不做 session id 别名、不做空参绑定。
  const findTaskInput = (raw: unknown): FoundTask => {
    const resolved = resolveTaskInput(database, raw)
    if (resolved.ok !== true) return { ok: false, message: resolved.message }
    const task = getTask(database, resolved.taskId)
    return task === undefined ? { ok: false, message: TASK_REF_UNKNOWN } : { ok: true, task }
  }
  // 出口清洗（第 ② 层，硬）：标题/摘要/问题/选项/计划正文**写入前**把台账已知编号换成 tk-。
  // 只认台账里存在的编号（不做泛化正则），命中记日志便于排查「模型从哪儿抄到的 id」。
  const sanitizeFacing = createUserFacingSanitizer({
    refOf: (taskId: string) => taskRefOf(database, taskId),
    onHit: (taskId: string, ref: string) => log('task.ref.sanitized', { taskId, detail: { ref } }),
  })
  const status: () => CoordinatorStatus = typeof coordinatorStatus === 'function'
    ? coordinatorStatus
    : () => ({
      id: config?.coordinatorSession,
      ids: config?.coordinatorSession === undefined ? [] : [config.coordinatorSession],
      live: true,
      anyLive: true,
    })
  // 记忆文件目录：插件唯一写入根（$DSH_HOME/state/orchestrator）；没给就退回内联记忆块。
  const configStateDir = (config as Record<string, unknown> | undefined)?.stateDir
  const lessonStateDir = stateDir ?? (typeof configStateDir === 'string' ? configStateDir : undefined)
  const coordinatorIds = (): string[] => {
    const value = status()
    if (Array.isArray(value?.ids)) return value.ids
    return value?.id === undefined ? [] : [value.id]
  }
  // 失效提示：只看「有没有任何一个协调者在线」——副协调者在跑也算可用，不该劝用户重建主会话。
  const invalidHint = (): string => {
    const value = status()
    const anyLive = value?.anyLive ?? value?.live
    return coordinatorIds().length > 0 && anyLive === false
      ? '主会话已失效，请从面板「打开主会话」重建。'
      : ''
  }
  const unbound = (): boolean => coordinatorIds().length === 0
  const UNBOUND_HINT = '尚未打开主会话，请先从面板「打开主会话」。'
  const MAIN_ONLY_HINT = '请从协调者会话操作任务（面板「打开主会话」；协调者名单里的每个会话都可以）。'
  // task_* 只允许协调者名单成员（0.36.0 多协调者：不再要求「唯一主会话」）；task_report 属于子会话，不在这里拦。
  const requireMain = (exec?: ToolExecContext): string | undefined => {
    const ids = coordinatorIds()
    if (ids.length === 0) return UNBOUND_HINT
    const caller = exec?.agent?.id
    if (typeof caller !== 'string' || !ids.includes(caller)) return MAIN_ONLY_HINT
    return undefined
  }
  // 任务归属：写**实际派活的协调者**（exec.agent.id），面板/工具拿不到 caller 时才回落主协调者。
  const attributorOf = (exec?: ToolExecContext): string => {
    const caller = exec?.agent?.id
    if (typeof caller === 'string' && caller !== '') return caller
    return coordinatorIds()[0] ?? coordinatorSession
  }

  // 工作区服务用惰性 getter（index 传入），取不到就按「无工作区」降级，不影响派发。
  const workspaceList = (): WorkspaceInfo[] => {
    try {
      const service = typeof workspaces === 'function' ? workspaces() : workspaces
      const list = service?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  const defaultDir = (): string | undefined => {
    try {
      const value = typeof defaultCwd === 'function' ? defaultCwd() : defaultCwd
      return typeof value === 'string' && value.trim() !== '' ? value : undefined
    } catch {
      return undefined
    }
  }
  // 产物根 / 受控读根：**固定插件的指挥舱目录**（`<state>/workspace`），不跟协调者 cwd 漂移——
  // 协调者搬进用户仓库后，派任务不再往那个仓库里写 `artifacts/`，`read_workspace` 的边界也不跟着放大。
  // 产线装配见 index.js（`artifactCwd: join(dir,'workspace')`）；没给就按 stateDir 推；
  // 两者都没有的老装配（单测只注入 defaultCwd）仍沿用原来的根，行为不变。
  const workspaceRoot = (): string | undefined => {
    try {
      const value = typeof artifactCwd === 'function' ? artifactCwd() : artifactCwd
      if (typeof value === 'string' && value.trim() !== '') return value
    } catch { /* 取不到就走下面的回落 */ }
    return lessonStateDir === undefined ? defaultDir() : join(lessonStateDir, 'workspace')
  }
  const workspaceForPath = (path: unknown): WorkspaceInfo | undefined => {
    if (typeof path !== 'string' || path === '') return undefined
    const key = projectKeyOf(path)
    return workspaceList().find(item => typeof item?.path === 'string' && projectKeyOf(item.path) === key)
  }
  // project 参数可以是绝对目录，也可以是工作区显示名；工作区名走现有推断，不猜。
  // `known` 供 context history 用：未知名项目要报警告（P0-b），不能静默回落 global。
  const resolveProjectHint = (hint: unknown): ProjectHint => {
    const text = typeof hint === 'string' ? hint.trim() : ''
    if (text === '') return { key: GLOBAL_PROJECT, path: undefined, title: undefined, known: false }
    if (text.toLowerCase() === 'global') return { key: GLOBAL_PROJECT, path: undefined, title: 'global', known: true }
    if (isAbsolute(text)) {
      let exists = false
      try { exists = statSync(text).isDirectory() } catch { exists = false }
      const path = resolve(text)
      return {
        key: projectKeyOf(path),
        path: exists ? path : undefined,
        title: exists ? (workspaceForPath(path)?.title ?? basename(path)) : basename(path),
        exists,
        known: true,
      }
    }
    const match = inferWorkspaceTarget({ title: text, goal: text }, workspaceList())
    if (match.ok !== false && match.workspace !== undefined) {
      return {
        key: projectKeyOf(match.workspace.path),
        path: match.workspace.path,
        title: match.workspace.title,
        exists: true,
        known: true,
      }
    }
    // 匹配到多个工作区：不是「未知名」，要给「请传哪个绝对目录」的可执行提示。
    return {
      key: GLOBAL_PROJECT,
      path: undefined,
      title: text,
      known: false,
      ambiguous: match.ok === false
        ? (Array.isArray(match.candidates) ? match.candidates : []).map(item => `${item.title} → ${item.path}`)
        : undefined,
    }
  }

  return {
    // 原始注入（按需透传给工具；工具文件只解构自己要的键）。
    // db / dispatcher / queue 与运行期契约一致：生产装配必带，schema-only 调用不会触达取值路径。
    db: database, dispatcher: dispatcher as Dispatcher, queue: queue as ToolQueue, notifier: notifier as NotifierLike,
    config, logger, workspaces, defaultCwd, artifactCwd, sessionQuery,
    sessions, bodySource, workspaceChanges, goalBridge, teamBoard, stateDir, worktree, cleanupWorktree,
    taskOfAgent, capabilityPacks, llm, roles, persistRoles, roleGuard, runAcceptance,
    // 派生 helper（原 createTools 闭包里的同一份实现）。
    staleMinutes, coordinatorSession, worktreeService, log, labelFor, findTaskInput, sanitizeFacing,
    status, lessonStateDir, coordinatorIds, invalidHint, unbound, UNBOUND_HINT, MAIN_ONLY_HINT, requireMain,
    attributorOf, workspaceList, defaultDir, workspaceRoot, workspaceForPath, resolveProjectHint,
  }
}

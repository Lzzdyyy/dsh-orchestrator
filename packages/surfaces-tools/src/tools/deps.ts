// 工具层共享上下文（deps）：把 createTools 的装配注入收成**一个对象**，10 个工具工厂统一为 `createXxxTool(deps)`。
// 端口类型在 ./host-ports.ts（这里原样再导出）；本文件只做构造与派生 helper。
//
// 约定：纯常量/纯小工具走 ./shared.ts；运行期能力只走 deps；工具文件不许出现第二套取数入口
// （不传 ctx、不 require、不读 env、不自己 new 服务）；工具私有的 helper 留在工具文件里。
import { statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getTask, titleCountsOf } from '../../../runtime-core/src/ledger.ts'
import type { Task } from '../../../runtime-core/src/ledger.ts'
import { GLOBAL_PROJECT, projectKeyOf } from '../../../runtime-core/src/memory.ts'
import { taskLabel } from '../../../kernel/src/task/label.ts'
import { TASK_REF_UNKNOWN, resolveTaskInput, taskRefOf } from '../../../kernel/src/task/ref.ts'
import { createUserFacingSanitizer } from '../../../kernel/src/user-facing.ts'
import { inferWorkspaceTarget } from '../../../kernel/src/workspace-match.ts'
import { createWorktreeService } from '../../../runtime-task/src/worktree.ts'
import { runChecks } from '../../../runtime-core/src/acceptance.ts'
import type { Dispatcher } from '../../../runtime-task/src/dispatch.ts'
import type { ToolExecContext } from '../../../kernel/src/tool-kit.ts'
import { coordinatorIdsOf, type CoordinatorStatus } from '../../../kernel/src/coordinator-set.ts'
import type {
  AcceptanceRunner, FoundTask, LogFields, NotifierLike, ProjectHint, ToolDepsInput, ToolQueue,
  WorkspaceInfo, WorktreeService,
} from '../../../surfaces-core/src/host-ports.ts'

/** 端口类型统一从 deps.ts 再导出（工具文件/测试只认这一个入口）。 */
export type * from '../../../surfaces-core/src/host-ports.ts'

/** 工具工厂拿到的唯一上下文：原始注入 + 派生 helper 同一对象（装配必带的四个键在下面收紧为非可选）。 */
export interface ToolDeps extends Omit<ToolDepsInput, 'db' | 'dispatcher' | 'queue' | 'notifier' | 'runAcceptance'> {
  db: DatabaseSync
  // 装配契约：createTools 的生产装配必带 dispatcher / queue（与 db 同口径）；schema-only 调用不会触达它们。
  dispatcher: Dispatcher
  queue: ToolQueue
  notifier: NotifierLike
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

/**
 * 高阶切面：协调者专用工具的「统一前置」。
 *
 * 所有只对协调者开放的工具都必须经过这里，而不是各自手写 `requireMain`——
 * 漏写前置在结构上不可能发生。载荷类型 `Q` 原样透传，不做 any 收窄。
 */
export const mainOnly = <Q, R>(
  deps: Pick<ToolDeps, 'requireMain'>,
  run: (query: Q, exec: ToolExecContext) => R | Promise<R>,
): (query: Q, exec: ToolExecContext) => Promise<R | string> =>
  async (query, exec) => {
    const denied = deps.requireMain(exec)
    return denied === undefined ? run(query, exec) : denied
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
    // 未装配状态源（老装配）：按旧口径视为可用，名单取配置里的单值（可能为空）。
    : () => ({
      id: config?.coordinatorSession,
      ids: config?.coordinatorSession === undefined ? [] : [config.coordinatorSession],
      live: true,
      anyLive: true,
    })
  // 记忆文件目录：插件唯一写入根（$DSH_HOME/state/orchestrator）；没给就退回内联记忆块。
  const configStateDir = (config as Record<string, unknown> | undefined)?.stateDir
  const lessonStateDir = stateDir ?? (typeof configStateDir === 'string' ? configStateDir : undefined)
  const coordinatorIds = (): string[] => coordinatorIdsOf(status())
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

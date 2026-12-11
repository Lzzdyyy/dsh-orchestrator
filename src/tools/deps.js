// 工具层共享上下文（`deps`）：把 createTools 收到的装配注入收成**一个对象**，14 个工具工厂的签名统一为
// `createXxxTool(deps)`（约定见 src/tools.js 顶部注释）。
//
// 为什么要有它：以前这些 helper 都是 `createTools` 闭包里的自由变量，拆到每工具一个文件后必须显式注入；
// 由本模块做**一次**构造，工具文件在工厂首行 `const { … } = deps` 解构自己用到的键。
//
// 约定（新增工具/新增依赖时照这个来）：
//   - 纯常量与纯小工具（labelOf / short / 状态集合）走 `./shared.js`；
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
// | task-create.js | db, config, log, sanitizeFacing, defaultDir, roles, llm, dispatcher, queue, status, coordinatorSession, worktreeService, stateDir, workspaces, lessonStateDir, workspaceList, workspaceRoot, requireMain, invalidHint, teamBoard |
// | task-list.js | db, staleMinutes, requireMain |
// | task-status.js | db, config, findTaskInput, requireMain, bodySource |
// | task-detail.js | db, findTaskInput, log |
// | task-message.js | db, dispatcher, queue, config, logger, goalBridge, cleanupWorktree, findTaskInput, labelFor, log, workspaceRoot, defaultDir, status, invalidHint, attributorOf, requireMain, unbound, UNBOUND_HINT |
// | read-workspace.js | db, log, workspaceRoot, requireMain |
// | context.js | db, defaultDir, workspaceList, workspaceForPath, resolveProjectHint, sessionQuery |
// | memory-note.js | db, config, log, coordinatorIds, UNBOUND_HINT, resolveProjectHint, taskOfAgent |
// | task-report.js | db, dispatcher, queue, notifier, config, log, findTaskInput, labelFor, sanitizeFacing, workspaceRoot, workspaceChanges, sessions, runAcceptance, invalidHint, defaultCwd |
// | plan-save.js | db, log, workspaceRoot, findTaskInput, sanitizeFacing |
// | artifact-save.js | db, workspaceRoot, findTaskInput |
// | capability-pack.js | capabilityPacks |
// | model-routes.js | llm, requireMain |
// | role-manage.js | roles, persistRoles, llm, roleGuard, requireMain |
//
// 没用到的键不出现（14 个工厂各自解构最小的面）：例如 task_list 只拿 db + staleMinutes + requireMain；
// 只读的 read_workspace 不拿 dispatcher/queue/goalBridge；plan_save/artifact_save 不拿 worktree/teamBoard；
// capability_pack / model_routes / role_manage 三个工具连 db 都不拿。

import { statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { getTask, titleCountsOf } from '../ledger.js'
import { GLOBAL_PROJECT, projectKeyOf } from '../memory.js'
import { taskLabel } from '../task/label.js'
import { TASK_REF_UNKNOWN, resolveTaskInput, taskRefOf } from '../task/ref.js'
import { createUserFacingSanitizer } from '../user-facing.js'
import { inferWorkspaceTarget } from '../workspace-match.js'
import { createWorktreeService } from '../worktree.js'
import { runChecks } from '../acceptance.js'

export function createToolDeps({
  db, dispatcher, queue, notifier, config, coordinatorStatus, logger, workspaces, defaultCwd, artifactCwd,
  sessionQuery, sessions, bodySource, workspaceChanges, goalBridge, teamBoard, stateDir, worktree, cleanupWorktree,
  taskOfAgent, capabilityPacks, llm, roles, persistRoles, roleGuard, runDecision, runAcceptance = runChecks,
} = {}) {

  const staleMinutes = config?.staleMinutes ?? 30
  const coordinatorSession = config?.coordinatorSession ?? 'unknown'
  // P9：宿主侧 git 能力（测试注入 fake；生产用 execFile）。普通任务一次都不会调用它。
  const worktreeService = worktree ?? createWorktreeService({
    recentDays: config?.worktreeRecentDays ?? 7,
    log: (event, fields) => { try { logger?.log?.(event, fields) } catch { /* 日志不能打断主流程 */ } },
  })
  const log = (event, fields) => {
    try { logger?.log?.(event, fields) } catch { /* 日志绝不能打断主流程 */ }
  }
  // 对外显示名：重名短后缀要全量任务，统一用台账现查；通知的 displayName 也在这里算好。
  const labelFor = task => taskLabel(task, { counts: titleCountsOf(db) })
  // 版本 B《ID 出口网关》：**五个 task_* 工具的唯一解析入口**（先 t-xxxx，未命中再 tk-xxxxxx）。
  // 空值/未知值/已失效都给可读文案（不含表名/SQL/内部列名/裸编号），不做 session id 别名、不做空参绑定。
  const findTaskInput = raw => {
    const resolved = resolveTaskInput(db, raw)
    if (resolved.ok !== true) return { ok: false, message: resolved.message }
    const task = getTask(db, resolved.taskId)
    return task === undefined ? { ok: false, message: TASK_REF_UNKNOWN } : { ok: true, task }
  }
  // 出口清洗（第 ② 层，硬）：标题/摘要/问题/选项/计划正文**写入前**把台账已知编号换成 tk-。
  // 只认台账里存在的编号（不做泛化正则），命中记日志便于排查「模型从哪儿抄到的 id」。
  const sanitizeFacing = createUserFacingSanitizer({
    refOf: taskId => taskRefOf(db, taskId),
    onHit: (taskId, ref) => log('task.ref.sanitized', { taskId, detail: { ref } }),
  })
  const status = typeof coordinatorStatus === 'function'
    ? coordinatorStatus
    : () => ({
      id: config?.coordinatorSession,
      ids: config?.coordinatorSession === undefined ? [] : [config.coordinatorSession],
      live: true,
      anyLive: true,
    })
  // 记忆文件目录：插件唯一写入根（$DSH_HOME/state/orchestrator）；没给就退回内联记忆块。
  const lessonStateDir = stateDir ?? config?.stateDir
  const coordinatorIds = () => {
    const value = status()
    if (Array.isArray(value?.ids)) return value.ids
    return value?.id === undefined ? [] : [value.id]
  }
  // 失效提示：只看「有没有任何一个协调者在线」——副协调者在跑也算可用，不该劝用户重建主会话。
  const invalidHint = () => {
    const value = status()
    const anyLive = value?.anyLive ?? value?.live
    return coordinatorIds().length > 0 && anyLive === false
      ? '主会话已失效，请从面板「打开主会话」重建。'
      : ''
  }
  const unbound = () => coordinatorIds().length === 0
  const UNBOUND_HINT = '尚未打开主会话，请先从面板「打开主会话」。'
  const MAIN_ONLY_HINT = '请从协调者会话操作任务（面板「打开主会话」；协调者名单里的每个会话都可以）。'
  // task_* 只允许协调者名单成员（0.36.0 多协调者：不再要求「唯一主会话」）；task_report 属于子会话，不在这里拦。
  const requireMain = exec => {
    const ids = coordinatorIds()
    if (ids.length === 0) return UNBOUND_HINT
    const caller = exec?.agent?.id
    if (typeof caller !== 'string' || !ids.includes(caller)) return MAIN_ONLY_HINT
    return undefined
  }
  // 任务归属：写**实际派活的协调者**（exec.agent.id），面板/工具拿不到 caller 时才回落主协调者。
  const attributorOf = exec => {
    const caller = exec?.agent?.id
    if (typeof caller === 'string' && caller !== '') return caller
    return coordinatorIds()[0] ?? coordinatorSession
  }

  // 工作区服务用惰性 getter（index 传入），取不到就按「无工作区」降级，不影响派发。
  const workspaceList = () => {
    try {
      const service = typeof workspaces === 'function' ? workspaces() : workspaces
      const list = service?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  const defaultDir = () => {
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
  const workspaceRoot = () => {
    try {
      const value = typeof artifactCwd === 'function' ? artifactCwd() : artifactCwd
      if (typeof value === 'string' && value.trim() !== '') return value
    } catch { /* 取不到就走下面的回落 */ }
    return lessonStateDir === undefined ? defaultDir() : join(lessonStateDir, 'workspace')
  }
  const workspaceForPath = path => {
    if (typeof path !== 'string' || path === '') return undefined
    const key = projectKeyOf(path)
    return workspaceList().find(item => typeof item?.path === 'string' && projectKeyOf(item.path) === key)
  }
  // project 参数可以是绝对目录，也可以是工作区显示名；工作区名走现有推断，不猜。
  // `known` 供 context history 用：未知名项目要报警告（P0-b），不能静默回落 global。
  const resolveProjectHint = hint => {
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
    db, dispatcher, queue, notifier, config, logger, workspaces, defaultCwd, artifactCwd, sessionQuery,
    sessions, bodySource, workspaceChanges, goalBridge, teamBoard, stateDir, worktree, cleanupWorktree,
    taskOfAgent, capabilityPacks, llm, roles, persistRoles, roleGuard, runDecision, runAcceptance,
    // 派生 helper（原 createTools 闭包里的同一份实现）。
    staleMinutes, coordinatorSession, worktreeService, log, labelFor, findTaskInput, sanitizeFacing,
    status, lessonStateDir, coordinatorIds, invalidHint, unbound, UNBOUND_HINT, MAIN_ONLY_HINT, requireMain,
    attributorOf, workspaceList, defaultDir, workspaceRoot, workspaceForPath, resolveProjectHint,
  }
}

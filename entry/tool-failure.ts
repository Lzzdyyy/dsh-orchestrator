// 子会话工具失败监听（`tools/result` 观察者）：子会话的权限/沙箱拒绝原本在编排面上不可见，
// 这里把它变成一条日志 + 一条去重通知。只观察、不改结果；判定顺序与误报边界见 child-tool-failure.ts 文件头。
import type { DatabaseSync } from 'node:sqlite'
import { listTasks, setTaskLastFailure } from '../packages/runtime-core/src/ledger.ts'
import { createChildToolFailureWatcher, type ToolFailureHit } from '../packages/runtime-core/src/child-tool-failure.ts'
import { taskLabel } from '../packages/kernel/src/task/label.ts'
import { isObject } from '../packages/kernel/src/util.ts'
import type { OrchestratorPluginContext } from './context.ts'

type WatcherOptions = NonNullable<Parameters<typeof createChildToolFailureWatcher>[0]>

export interface ToolFailureWiringInput {
  ctx: OrchestratorPluginContext
  db: DatabaseSync
  warnings: (message: string) => void
  logger: WatcherOptions['logger']
  notifier: WatcherOptions['notifier']
  /** 派发接受时的「子会话 id → 任务」+ 台账 session_id 兜底（index 的 workerTaskOf）。 */
  taskOfAgent: (agentId: string) => unknown
  coordinatorIds: () => string[]
}

export function wireToolFailureWatcher(input: ToolFailureWiringInput): (() => void) | undefined {
  const { ctx, db, warnings, logger, notifier, taskOfAgent, coordinatorIds } = input
  /** `child-tool-failure` 的 `labelFor` 声明为 `(task: unknown) => string`：按台账字段收窄成显示名输入。 */
  const watcherLabelOf = (value: unknown): string => {
    if (!isObject(value)) return taskLabel({})
    const field = (name: string): string | null => {
      const text = value[name]
      return typeof text === 'string' ? text : null
    }
    return taskLabel({ id: field('id'), title: field('title'), ref: field('ref') }, { all: listTasks(db) })
  }
  const toolFailure = createChildToolFailureWatcher({
    logger,
    notifier,
    taskOfAgent,
    // 协调者自己的工具调用（例如 read_workspace 被边界拒绝）不进编排面：与 guard、W1 注入同一条判据。
    // 0.36.0：名单里**每个**成员都要排除（副协调者也是协调者）。
    coordinatorIds,
    labelFor: watcherLabelOf,
    // 结构化失败只落任务行（最近一次），不改状态/活跃时间；写入异常由 watcher 自己 warn 吞掉。
    recordFailure: (task, hit: ToolFailureHit) => {
      const id = isObject(task) && typeof task.id === 'string' ? task.id : undefined
      if (id !== undefined) setTaskLastFailure(db, id, hit)
    },
    onWarn: warnings,
  })
  return typeof ctx.on === 'function'
    ? ctx.on('tools/result', (exec, result) => toolFailure.handle(exec, result))
    : undefined
}

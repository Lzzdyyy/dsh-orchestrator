// 副作用外壳的共用件：通知条目与「旁路失败不阻断主流程」的统一口径。
import type { Task } from '../ledger/tasks.ts'
import { noticeIdentity } from '../notify.ts'
import { notifyWorktreeOf } from '../worktree/request.ts'
import { errorMessage } from '../../../kernel/src/util.ts'

export type LogFn = (event: string, fields?: Record<string, unknown>) => void

/** 结算 / 自动续跑共用的通知条目：身份段 + 引用 + 产物 + 检出 + system，差异字段由调用点补。 */
export const noticeOf = (task: Task, label: unknown, item: Record<string, unknown>): Record<string, unknown> => ({
  ...noticeIdentity(task, label),
  ref: task.ref,
  artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
  worktree: notifyWorktreeOf(task),
  system: true,
  ...item,
})

/** 跑一步副作用：抛错只记日志——已经落库的状态迁移不能被旁路（通知 / 审计消息 / 释放）回滚。 */
export const guard = (log: LogFn, event: string, taskId: string | null | undefined, run: () => void): void => {
  try { run() } catch (error) { log(event, { taskId, detail: { error: errorMessage(error) } }) }
}

/** 不记日志的同一口径（队列补位、交接事件、官方板反写、记忆沉淀这类纯旁路）。 */
export const quiet = (run: () => void): void => { try { run() } catch { /* 旁路失败不阻断主流程 */ } }

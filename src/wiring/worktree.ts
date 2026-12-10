// worktree 服务 + 终态清理 wrapper：apply() 里唯一登记清理判据的地方。
import type { DatabaseSync } from 'node:sqlite'
import type { ConfigShape } from '../config.ts'
import { cleanupTaskWorktree, createWorktreeService } from '../worktree.ts'
import type { WorktreeService, WorktreeTaskRow } from '../worktree.ts'
import { getTask, listTasks } from '../ledger.ts'
import { listWaitingDependents } from '../deps.ts'
import { normalizePath } from '../write/guard.ts'

/** 装配依赖（index.js 传入的 logger 一定有 `log`）。 */
export interface WorktreeWiringDeps {
  db: DatabaseSync
  config: ConfigShape
  logger: { log: (event: string, fields?: Record<string, unknown>) => unknown }
  warnings: (message: string) => void
}

/** 装配产物：worktree 服务 + 终态清理 wrapper（接受任意任务行，内部按台账行读取）。 */
export interface WorktreeWiring {
  worktreeService: WorktreeService
  cleanupWorktree: (task?: unknown) => void
}

/** 错误的可读文本（与原 `${error?.message ?? error}` 等价）。 */
const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return String(message ?? error)
}

/**
 * 建 worktree 服务与终态清理 wrapper（默认 off）。
 */
export function wireWorktree({ db, config, logger, warnings }: WorktreeWiringDeps): WorktreeWiring {
  // P9：宿主侧 git 能力（只在 worktree 任务上被调用；普通任务零 git 调用）。
  const worktreeLog = (event: string, fields?: Record<string, unknown>): unknown => logger.log(event, fields)
  const worktreeService = createWorktreeService({
    recentDays: config.worktreeRecentDays,
    log: worktreeLog,
  })
  // 终态清理（默认 off）：只清台账里有记录的那份检出，失败只记日志、不影响任务终态。
  //
  // **唯一 wrapper + 只登记**（v5 §5.1 / v6 Z4）：所有调用点（settlement onTerminal / closeDelivered /
  // 面板 stop / 派发失败 / chain-auto；tool stop 也走这里）都只调它，判据集中在这一处：
  // - 有 `waiting_dep` 下游在等 → 不删（下游很可能 `worktreeMode:'continue'` 复用这份检出）；
  // - 检出被另一条活跃任务共享 → 不删（删了另一个任务就写丢了）；
  // - 命中只写 `task.worktree.cleanup.registered`（进程内同任务去重），不动磁盘；
  // - 未命中才按 `brief.worktreeCleanup` 档位清（默认 off = 保留）。
  //
  // 登记项必须有**消费点**：被 `waiting_dep` 下游挡住的那一半，下游完成/失败/取消后走的是它自己的清理，
  // 不会回头看前置任务那份检出。所以每次终态清理都顺带重试登记项——判据消失就真清，否则本进程内再没机会。
  const registeredCleanups = new Map<string, WorktreeTaskRow>()
  const cleanupDeferReason = (task: WorktreeTaskRow): string | null => {
    const path = typeof task.worktree_path === 'string' ? task.worktree_path.trim() : ''
    // 没有检出就没有「延后清理」这回事（清理本体自己会 skip）。
    if (path === '') return null
    try {
      if (listWaitingDependents(db, task.id).length > 0) return 'waiting-dependent'
    } catch { /* 判据读失败按「没下游」处理，清理本体仍按档位 */ }
    try {
      const wanted = normalizePath(path)
      const shared = listTasks(db, { active: true })
        .some(other => other.id !== task.id && normalizePath(other.worktree_path ?? '') === wanted)
      if (shared) return 'shared-checkout'
    } catch { /* 同上 */ }
    return null
  }
  const runCleanup = (task: WorktreeTaskRow): void => {
    void cleanupTaskWorktree({ db, task, service: worktreeService, log: worktreeLog })
      .catch(error => warnings(`dsh-orchestrator: worktree 清理失败：${errorTextOf(error)}`))
  }
  /** 消费登记的延后清理：判据（下游在等 / 被共享）已消失就真清。当前任务由调用点自己处理。 */
  const flushRegistered = (exceptId: string): void => {
    for (const [id, registered] of registeredCleanups) {
      if (id === exceptId) continue
      const task = getTask(db, id) ?? registered
      if (cleanupDeferReason(task) !== null) continue
      registeredCleanups.delete(id)
      runCleanup(task)
    }
  }
  const cleanupWorktree = (task?: unknown): void => {
    if (task === undefined || task === null) return
    // 台账任务行（Task）结构上满足 WorktreeTaskRow；调用点只传任务行（与原实现一致）。
    const row = task as WorktreeTaskRow
    flushRegistered(row.id)
    const reason = cleanupDeferReason(row)
    if (reason !== null) {
      if (registeredCleanups.has(row.id)) return
      registeredCleanups.set(row.id, row)
      try {
        logger.log('task.worktree.cleanup.registered', {
          taskId: row.id,
          detail: { path: row.worktree_path ?? null, reason },
        })
      } catch { /* 日志失败不影响清理判定 */ }
      return
    }
    runCleanup(row)
  }
  return { worktreeService, cleanupWorktree }
}

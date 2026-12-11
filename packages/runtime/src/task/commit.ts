// 释放计划的解释器：把 task/resources.ts 的纯计划落到具体端口上。
//
// 端口按资源种类命名（queue / writeHold / writeRoots / goal / checkout），没注入的端口 = 明确跳过。
// 失败语义：单个端口抛错只记在该项结果里并继续执行后面的项——「状态已经落库」之后，
// 能放多少放多少，比第一项失败就整段中止更接近用户预期（漏放的可写根会让同目录新任务被误拦）。
import { hasCap } from '../../../kernel/src/status-facts.ts'
import type { Task } from '../ledger/tasks.ts'
import { heldResources, planRelease, type ReleaseOp, type ResourceTask } from './resources.ts'

/** 一个释放端口：收到一步 op。 */
export type ReleasePort = (op: ReleaseOp) => unknown

/** 端口的执行结果（附在原 op 上，便于调用方记日志）。 */
export interface ReleaseOutcome extends ReleaseOp { outcome: 'applied' | 'skipped' | 'failed'; error?: unknown }

export interface ApplyReleaseOptions { onError?: (error: unknown, op: ReleaseOp) => void }

/**
 * 执行释放计划。
 * @returns 每项的执行结果（`outcome: applied | skipped | failed`），便于调用方记日志
 */
export function applyReleasePlan(
  plan: readonly ReleaseOp[],
  ports: Readonly<Record<string, ReleasePort>> = {},
  { onError }: ApplyReleaseOptions = {},
): ReleaseOutcome[] {
  const results: ReleaseOutcome[] = []
  for (const op of Array.isArray(plan) ? plan : []) {
    const port = ports[op.kind]
    if (typeof port !== 'function') {
      results.push({ ...op, outcome: 'skipped' })
      continue
    }
    try {
      port(op)
      results.push({ ...op, outcome: 'applied' })
    } catch (error) {
      results.push({ ...op, outcome: 'failed', error })
      try { onError?.(error, op) } catch { /* 出错回调本身不能再阻断后续释放 */ }
    }
  }
  return results
}

/** 结算 / 确认交付 / 孤儿收口注入的端口（按资源种类；goal 的 complete / clear 分两个函数给）。 */
export interface ReleasePortOptions<T extends ResourceTask = ResourceTask> {
  releaseSession?: (id: string | null) => unknown
  completeGoal?: (task: T, status: string) => unknown
  clearGoal?: (task: T, status: string) => unknown
  releaseWriteHold?: (taskId: string | null) => unknown
  cleanupWorktree?: (task: T) => unknown
}

/** 把端口选项装成 `applyReleasePlan` 的端口表：没给的种类不进表（= 明确跳过，不猜、不抛）。 */
export function releasePortsOf<T extends ResourceTask = ResourceTask>({
  releaseSession, completeGoal, clearGoal, releaseWriteHold, cleanupWorktree,
}: ReleasePortOptions<T> = {}): Record<string, ReleasePort> {
  const ports: Record<string, ReleasePort | undefined> = {
    writeHold: releaseWriteHold === undefined ? undefined : op => releaseWriteHold(op.taskId),
    writeRoots: releaseSession === undefined ? undefined : op => releaseSession(op.sessionId),
    goal: completeGoal === undefined && clearGoal === undefined
      ? undefined
      : op => { (op.action === 'complete' ? completeGoal : clearGoal)?.(op.task as T, op.status) },
    checkout: cleanupWorktree === undefined ? undefined : op => cleanupWorktree(op.task as T),
  }
  return Object.fromEntries(Object.entries(ports).filter((entry): entry is [string, ReleasePort] => typeof entry[1] === 'function'))
}

/** 收敛报告的一项。 */
export interface ConvergeReport { taskId: string; status: string; ops: ReleaseOutcome[] }

/**
 * 启动收敛：进程在「状态已落库、资源还没放」的窗口里崩掉时，重启后把持久资源补齐。
 *
 * 只收敛**持久**资源（平台 goal 镜像 / 磁盘上的检出）；队列、写占位、可写根、幂等缓存都是进程内
 * 状态，重启即空。只处理 `releases` 状态，且只对台账仍显示「占着」的任务生成计划。
 * 装配上要排在启动对账**之前**：对账新标出的 orphaned 会自己收口一次。
 */
export function convergeReleaseResources({
  tasks = [],
  ports = {},
  onError,
}: {
  tasks?: readonly Task[]
  ports?: Readonly<Record<string, ReleasePort>>
  onError?: (error: unknown, op: ReleaseOp) => void
} = {}): ConvergeReport[] {
  const reports: ConvergeReport[] = []
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task?.id === undefined || task?.id === null || !hasCap(task.status, 'releases')) continue
    const held = heldResources(task)
    // 只有「台账里有持久证据」的资源才收敛：goal 镜像存在且未收口 / 检出仍是 liveCheckout。
    // 镜像为 null 的旧任务没有可对齐的持久状态，不去猜平台侧是否还有 goal。
    const pending = { goal: task.goal_state !== null && task.goal_state !== undefined && held.goal, checkout: held.checkout }
    const plan = planRelease(task, task.status).filter(op => op.kind !== 'goal' && op.kind !== 'checkout' ? false : pending[op.kind])
    if (plan.length > 0) reports.push({ taskId: task.id, status: task.status, ops: applyReleasePlan(plan, ports, { onError }) })
  }
  return reports
}

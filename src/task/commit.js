// 释放计划的解释器：把 task/resources.js 的纯计划落到具体端口上。
//
// 端口按资源种类命名（queue / writeHold / writeRoots / goal / checkout），每个端口收到一个 op：
//   { kind, action, status, taskId, sessionId, task }
// 没注入的端口 = 明确跳过（例如确认交付路径没有内存队列可动），不猜、不抛。
//
// 失败语义：单个端口抛错只记在该项结果里并继续执行后面的项——「状态已经落库」之后，
// 能放多少放多少，比第一项失败就整段中止更接近用户预期（漏放的可写根会让同目录新任务被误拦）。
import { hasCap } from '../status-facts.js'
import { heldResources, planRelease } from './resources.js'

/**
 * 执行释放计划。
 * @param {Array} plan `planRelease` 的返回值
 * @param {Record<string, (op: object) => unknown>} ports 按资源种类注入的端口
 * @param {{onError?: (error: Error, op: object) => void}} [options]
 * @returns {Array<object>} 每项的执行结果（`outcome: applied | skipped | failed`），便于调用方记日志
 */
export function applyReleasePlan(plan, ports = {}, { onError } = {}) {
  const results = []
  for (const op of Array.isArray(plan) ? plan : []) {
    const port = ports?.[op.kind]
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

/**
 * 启动收敛：进程在「状态已落库、资源还没放」的窗口里崩掉时，重启后把持久资源补齐。
 *
 * 只收敛**持久**资源（平台 goal 镜像 / 磁盘上的检出）；队列、写占位、可写根、幂等缓存都是进程内
 * 状态，重启即空，不需要也无法收敛。只处理 `releases` 状态，且只对台账仍显示「占着」的任务生成计划，
 * 正常收尾过的任务（goal phase=cleared/complete、worktree cleaned）不会被重复打扰。
 *
 * 装配上要排在启动对账（`src/reconcile.js`）**之前**：对账新标出的 orphaned 会自己收口一次，
 * 收敛若跑在后面必然看到的还是同一批「台账仍显示占着」，同一任务就被清两遍。
 *
 * @param {object} options
 * @param {Array} [options.tasks] 台账任务行（调用方用 listTasks 取全量）
 * @param {Record<string, Function>} [options.ports] 同 applyReleasePlan（通常只有 goal / checkout）
 * @param {(error: Error, op: object) => void} [options.onError]
 * @returns {Array<{taskId:string, status:string, ops:Array}>} 实际收敛的任务
 */
export function convergeReleaseResources({ tasks, ports = {}, onError, allowedKinds } = {}) {
  const reports = []
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task?.id === undefined || task?.id === null) continue
    if (!hasCap(task.status, 'releases')) continue
    const held = heldResources(task)
    // 只有「台账里有持久证据」的资源才收敛：goal 镜像存在且未收口 / 检出仍是 liveCheckout。
    // 镜像为 null 的旧任务没有可对齐的持久状态，不去猜平台侧是否还有 goal。
    const goalPending = task.goal_state !== null && task.goal_state !== undefined && held.goal === true
    const checkoutPending = held.checkout === true
    if (!goalPending && !checkoutPending) continue
    const allowed = allowedKinds?.(task)
    const plan = planRelease(task, task.status)
      .filter(op => allowed === undefined || allowed.includes(op.kind))
      .filter(op => (op.kind === 'goal' && goalPending) || (op.kind === 'checkout' && checkoutPending))
    if (plan.length === 0) continue
    reports.push({ taskId: task.id, status: task.status, ops: applyReleasePlan(plan, ports, { onError }) })
  }
  return reports
}

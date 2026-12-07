// 任务资源事实源（纯函数）：状态机之外，任务还会占着「队列位 / 写占位 / 可写根 / 平台 goal / 检出」。
//
// 为什么单独一层：这些资源的释放原先散在 8 条路径里（确认交付 / 结算 / 工具 stop / 面板 stop /
// 队列失败 / 启动对账 / 追问失败 / 自动续跑），每条路径各拼一遍副作用，漏一条就是「状态落了、资源没放」。
// 这里把「哪个状态该对哪类资源做什么」收成一张策略表，调用方只提供端口（见 task/commit.js）：
//
//   策略只读 `status-facts` 的能力位，不再抄一份状态名单：
//   - `releases`（done / failed / cancelled / orphaned）→ 释放写占位与可写根、收口 goal、清检出；
//   - `delivered`（releases:false）是唯一的半收尾：只放可写根，会话 / goal / 检出留给追问与确认；
//   - 其余状态（waiting_dep / pending / running / waiting_*）一律 keep。
//
// **不要**把这张表并回 `STATUS_CAPS.releases`：`releases` 是「要不要释放」的粗粒度能力位，
// 这里回答的是「释放哪几样、goal 是 complete 还是 clear」——delivered 与 failed 就是两个反例
// （delivered 不 releases 但要放写根；failed releases 但不是流程终态）。
import { hasCap } from '../status-facts.js'
import { worktreeHasCap } from '../worktree/facts.js'

/** 资源种类（也是释放的规范顺序：先松内存占位，再收外部资源）。 */
export const RESOURCE_KINDS = Object.freeze([
  'queue', 'writeHold', 'writeRoots', 'goal', 'checkout',
])

/**
 * A8b：唯一的「释放哪个子会话」推导。字符串原样；任务行取 `session_id ?? target`。
 * 放在这里而不是 delivered.js：resources 是叶子层，delivered / dispatch / 队列都从这里取，避免成环。
 */
export const sessionIdOf = target =>
  (typeof target === 'string' ? target : (target?.session_id ?? target?.target))

/**
 * 任务此刻**可能**占着的资源（纯读台账字段，不探外部服务）。
 *
 * - queue：只有「活跃且还没有子会话」的任务会留在内存队列里；有会话的任务在派发成功时就出队了。
 * - writeHold：内存占位按 taskId 记，台账看不出有没有，但有 id 就可能有（释放是幂等的）。
 * - writeRoots：可写根 / 计划写意图 / 投递幂等缓存都按子会话语义挂，没有会话就没有可放的。
 * - goal：有会话（派发后桥会 attach）或台账里有 goal 镜像，就认为平台 goal 可能在。
 * - checkout：只有 liveCheckout（created / reused）算真的占着磁盘；cleaned 只剩路径历史。
 */
export function heldResources(task) {
  const status = task?.status
  const sessionId = sessionIdOf(task)
  const hasSession = sessionId !== null && sessionId !== undefined && sessionId !== ''
  const goalPhase = task?.goal_state?.phase
  // 已收口的镜像（complete / cleared）不再算占着；phase 缺失（旧行/镜像没写全）按「可能还在」处理。
  const goalHeld = goalPhase !== 'complete' && goalPhase !== 'cleared'
  return {
    queue: task?.id !== undefined && task?.id !== null && hasCap(status, 'active') && !hasSession,
    writeHold: task?.id !== undefined && task?.id !== null,
    writeRoots: hasSession,
    goal: (hasSession || (task?.goal_state !== null && task?.goal_state !== undefined)) && goalHeld,
    checkout: worktreeHasCap(task?.worktree_state, 'liveCheckout'),
  }
}

/**
 * 目标状态对某类资源的动作：
 * - keep（不动）/ release（放手）/ complete（goal 达成）/ clear（goal 放弃）/ cleanup（清检出）。
 *
 * 只对 `delivered` 做单点判断（它不 releases 但要放写根）；其余全部从能力位派生，
 * 新增状态时只改 `status-facts.js`，这里不用动。
 */
export function resourceAction(kind, status) {
  if (status === 'delivered') return kind === 'writeRoots' ? 'release' : 'keep'
  if (!hasCap(status, 'releases')) return 'keep'
  if (kind === 'goal') return status === 'done' ? 'complete' : 'clear'
  if (kind === 'checkout') return 'cleanup'
  return 'release'
}

/**
 * 按目标状态生成释放计划（纯函数，不执行）。
 *
 * 计划只包含「该状态需要动」且「台账显示可能占着」的资源；检出是例外：终态一律给出 cleanup
 * 一步（由端口按 worktreeCleanup 档位自行 skip），保持「终态即收尾」这条既有外部行为。
 *
 * @param {object} task 台账任务行（迁移前/后的行都行，只要 id / session_id / worktree 字段在）
 * @param {string} to 目标状态
 * @returns {Array<{kind:string, action:string, status:string, taskId:string, sessionId:string|null, task:object}>}
 */
export function planRelease(task, to) {
  if (task === null || task === undefined || typeof task !== 'object') return []
  const held = heldResources(task)
  const sessionId = sessionIdOf(task) ?? null
  return RESOURCE_KINDS.flatMap(kind => {
    const action = resourceAction(kind, to)
    if (action === 'keep') return []
    // 只释放台账能证明「可能占着」的资源；检出例外（见上，端口自己按档位判）。
    if (kind === 'queue' && held.queue !== true) return []
    if (kind === 'writeRoots' && held.writeRoots !== true) return []
    if (kind === 'goal' && held.goal !== true) return []
    return [{ kind, action, status: to, taskId: task.id ?? null, sessionId, task }]
  })
}

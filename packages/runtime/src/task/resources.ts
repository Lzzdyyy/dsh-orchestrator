// 任务资源事实源（纯函数）：状态机之外，任务还会占着「写占位 / 可写根 / 平台 goal / 检出」。
//
// 这些资源的释放原先散在 7 条路径里，每条各拼一遍副作用，漏一条就是「状态落了、资源没放」。
// 这里把「哪个状态该对哪类资源做什么」收成一张策略表，调用方只提供端口（见 task/commit.ts）。
// 内存队列位**不在**这张表里：队列只在进程内按活跃任务存在，重启即空，放进计划只会得到永远不可达的一步。
import { hasCap } from '../../../kernel/src/status-facts.ts'
import { worktreeHasCap } from '../../../kernel/src/worktree/facts.ts'

/** 资源种类（也是释放的规范顺序：先松内存占位，再收外部资源）。 */
const RESOURCE_KINDS = Object.freeze(['writeHold', 'writeRoots', 'goal', 'checkout'] as const)

export type ResourceKind = (typeof RESOURCE_KINDS)[number]

/** 目标状态对某类资源的动作。 */
export type ResourceAction = 'keep' | 'release' | 'complete' | 'clear' | 'cleanup'

/** 资源判定只依赖任务行的这几个字段（台账任务行 / 测试夹具都能传）。 */
export interface ResourceTask {
  id?: string | null
  session_id?: string | null
  target?: string | null
  goal_state?: { phase?: string } | null
  worktree_state?: string | null
}

/** 任务此刻可能占着哪些资源。 */
export interface HeldResources { writeHold: boolean; writeRoots: boolean; goal: boolean; checkout: boolean }

/** 释放计划的一步。 */
export interface ReleaseOp {
  kind: ResourceKind
  action: ResourceAction
  status: string
  taskId: string | null
  sessionId: string | null
  task: ResourceTask
}

/**
 * A8b：唯一的「释放哪个子会话」推导。字符串原样；任务行取 `session_id ?? target`。
 * 放在这里而不是 delivered.ts：resources 是叶子层，delivered / dispatch / 队列都从这里取，避免成环。
 */
export const sessionIdOf = (target: string | ResourceTask | null | undefined): string | null | undefined =>
  typeof target === 'string' ? target : (target?.session_id ?? target?.target)

/**
 * 任务此刻**可能**占着的资源（纯读台账字段，不探外部服务）。
 * - writeHold：内存占位按 taskId 记，台账看不出有没有，但有 id 就可能有（释放是幂等的）。
 * - writeRoots：可写根 / 计划写意图 / 投递幂等缓存都按子会话语义挂，没有会话就没有可放的。
 * - goal：有会话（派发后桥会 attach）或台账里有 goal 镜像，就认为平台 goal 可能在；
 *   已收口的镜像（complete / cleared）不再算占着，phase 缺失按「可能还在」处理。
 * - checkout：只有 liveCheckout（created / reused）算真的占着磁盘；cleaned 只剩路径历史。
 */
export function heldResources(task: ResourceTask | null | undefined): HeldResources {
  const sessionId = sessionIdOf(task)
  const hasSession = sessionId !== null && sessionId !== undefined && sessionId !== ''
  const phase = task?.goal_state?.phase
  return {
    writeHold: task?.id !== undefined && task?.id !== null,
    writeRoots: hasSession,
    goal: (hasSession || (task?.goal_state !== null && task?.goal_state !== undefined)) && phase !== 'complete' && phase !== 'cleared',
    checkout: worktreeHasCap(task?.worktree_state, 'liveCheckout'),
  }
}

/**
 * 目标状态对某类资源的动作。只对 `delivered` 做单点判断（它不 releases 但要放写根）；
 * 其余全部从能力位派生，新增状态时只改 `status-facts.ts`。
 */
export function resourceAction(kind: ResourceKind, status: string): ResourceAction {
  if (status === 'delivered') return kind === 'writeRoots' ? 'release' : 'keep'
  if (!hasCap(status, 'releases')) return 'keep'
  if (kind === 'goal') return status === 'done' ? 'complete' : 'clear'
  return kind === 'checkout' ? 'cleanup' : 'release'
}

/**
 * 按目标状态生成释放计划（纯函数，不执行）。
 *
 * 计划只包含「该状态需要动」且「台账显示可能占着」的资源；检出与写占位是例外：终态一律给出
 * （由端口按 worktreeCleanup 档位自行 skip / 幂等强清），保持「终态即收尾」这条既有外部行为。
 */
export function planRelease(task: ResourceTask | null | undefined, to: string): ReleaseOp[] {
  if (task === null || task === undefined || typeof task !== 'object') return []
  const held = heldResources(task)
  const sessionId = sessionIdOf(task) ?? null
  return RESOURCE_KINDS.flatMap(kind => {
    const action = resourceAction(kind, to)
    if (action === 'keep' || ((kind === 'writeRoots' || kind === 'goal') && held[kind] !== true)) return []
    return [{ kind, action, status: to, taskId: task.id ?? null, sessionId, task }]
  })
}

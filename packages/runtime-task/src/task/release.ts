// 任务资源收尾（原 task/resources.ts + task/commit.ts + task/effects.ts）：
// 纯策略（该状态该放哪些资源）→ 端口解释器（真正执行）→ 副作用外壳（通知条目 / 旁路失败统一口径）。
//
// 为什么合成一个模块：三者只有 `ReleaseOp` 一条共享形状，拆开时每个调用点都要从三个文件各 import
// 一部分，策略与解释器的字段改动会同时改三处 import。原路径保留 re-export shim，调用点不动。
import { hasCap } from '../../../kernel/src/status-facts.ts'
import { worktreeHasCap } from '../../../kernel/src/worktree/facts.ts'
import { errorMessage } from '../../../kernel/src/util.ts'
import type { Task } from '../../../runtime-core/src/ledger/tasks.ts'
import { noticeIdentity } from '../../../runtime-core/src/notify.ts'
import { notifyWorktreeOf } from '../worktree/request.ts'

// ── 资源事实源（纯函数） ─────────────────────────────────────────────────────
// 状态机之外，任务还会占着「写占位 / 可写根 / 平台 goal / 检出」。
// 内存队列位**不在**这张表里：队列只在进程内按活跃任务存在，重启即空，放进计划只会得到永远不可达的一步。

/** 资源种类（也是释放的规范顺序：先松内存占位，再收外部资源）。 */
const RESOURCE_KINDS = Object.freeze(['writeHold', 'writeRoots', 'goal', 'checkout'] as const)
export type ResourceKind = (typeof RESOURCE_KINDS)[number]
/** 目标状态对某类资源的动作。 */
export type ResourceAction = 'keep' | 'release' | 'complete' | 'clear' | 'cleanup'
/** 资源判定只依赖任务行的这几个字段（台账任务行 / 测试夹具都能传）。 */
export interface ResourceTask {
  id?: string | null; session_id?: string | null; target?: string | null
  goal_state?: { phase?: string } | null; worktree_state?: string | null
}
/** 任务此刻可能占着哪些资源。 */
export interface HeldResources { writeHold: boolean; writeRoots: boolean; goal: boolean; checkout: boolean }
/** 释放计划的一步。 */
export interface ReleaseOp {
  kind: ResourceKind; action: ResourceAction; status: string
  taskId: string | null; sessionId: string | null; task: ResourceTask
}

/** A8b：唯一的「释放哪个子会话」推导。字符串原样；任务行取 `session_id ?? target`。 */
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

// ── 端口解释器 ───────────────────────────────────────────────────────────────

/** 一个释放端口：收到一步 op。 */
export type ReleasePort = (op: ReleaseOp) => unknown
/** 端口的执行结果（附在原 op 上，便于调用方记日志）。 */
export interface ReleaseOutcome extends ReleaseOp { outcome: 'applied' | 'skipped' | 'failed'; error?: unknown }
export interface ApplyReleaseOptions { onError?: (error: unknown, op: ReleaseOp) => void }

/**
 * 执行释放计划。单个端口抛错只记在该项结果里并继续执行后面的项：
 * 「状态已经落库」之后能放多少放多少，比第一项失败就整段中止更接近用户预期。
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
    if (typeof port !== 'function') { results.push({ ...op, outcome: 'skipped' }); continue }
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
  releaseSession?: (id: string | null) => unknown; completeGoal?: (task: T, status: string) => unknown
  clearGoal?: (task: T, status: string) => unknown; releaseWriteHold?: (taskId: string | null) => unknown; cleanupWorktree?: (task: T) => unknown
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
 * 只收敛**持久**资源（平台 goal 镜像 / 磁盘上的检出）；队列、写占位、可写根、幂等缓存都是进程内状态。
 * 装配上要排在启动对账**之前**：对账新标出的 orphaned 会自己收口一次。
 */
export function convergeReleaseResources({
  tasks = [], ports = {}, onError,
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
    const pending = { goal: task.goal_state !== null && task.goal_state !== undefined && held.goal, checkout: held.checkout }
    const plan = planRelease(task, task.status).filter(op => op.kind !== 'goal' && op.kind !== 'checkout' ? false : pending[op.kind])
    if (plan.length > 0) reports.push({ taskId: task.id, status: task.status, ops: applyReleasePlan(plan, ports, { onError }) })
  }
  return reports
}

// ── 副作用外壳 ───────────────────────────────────────────────────────────────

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

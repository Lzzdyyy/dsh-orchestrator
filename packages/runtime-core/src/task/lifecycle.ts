// 任务生命周期的纯内核：一个状态判别联合 + 一个 reduce(state, event)。
//
// 结算 / 确认交付 / 重启对账 / 自动续跑原先各抄一份「当前状态 + 事件 → 下一步」的判定（哪几个状态
// 算在跑、delivered 还能不能再结算、预算用尽落哪里……）。这里只留一份：外壳（settlement / delivered /
// reconcile / auto-resume）只做台账、通知与队列补位，判定一律问 reduce。
// 幂等也在同一个地方：状态不对就回 none，重复事件与并发确认都不会二次迁移。
import type { TaskStatus } from '../../../kernel/src/status-facts.ts'

/** 自动续跑预算：1 次（常量，不加配置键；用尽落 `waiting_user`，不判 failed）。 */
export const AUTO_RESUME_LIMIT = 1

/** 回合结束但只上报过 progress：算「没人接着干」，落 orphaned（可续派/重派），不假报完成。 */
const PAUSED_REASON = '子会话回合已结束，但只上报过 progress 没报终态（可重派）'

const REASON_DEAD = '进程重启后子会话没有在运行的回合（可重建）'
const REASON_GONE = '子会话在目录里查不到（可能已被删除）'

/** stopReason → 台账状态与死因（completed 只在「没有只报过 progress」时算交付）。 */
const SETTLE_MAP: Readonly<Record<string, { to: TaskStatus; reason: string | null }>> = {
  completed: { to: 'delivered', reason: null },
  aborted: { to: 'cancelled', reason: '子会话被中断（stopReason=aborted）' },
  error: { to: 'failed', reason: '子会话异常结束（stopReason=error）' },
  'max-tokens': { to: 'failed', reason: '子会话输出达到长度上限被截断（stopReason=max-tokens），可重派' },
  refusal: { to: 'failed', reason: '子会话被策略拒绝（stopReason=refusal），可重派' },
}

/** 台账任务行里判定要读的字段（台账 Task 与测试夹具都满足）。 */
export interface LifecycleTask {
  status?: unknown
  session_id?: unknown
  target?: unknown
  delivery_pending?: unknown
  resume_count?: unknown
  worktree_state?: unknown
}

/** 任务状态（唯一判别联合）：台账 status 归一后的五个阶段。 */
export type TaskState =
  | { phase: 'queued' }
  | { phase: 'running'; session: string | null; target: string | null; delivering: boolean; resumes: number; cleaned: boolean }
  | { phase: 'delivered' }
  | { phase: 'parked'; session: string | null }
  | { phase: 'closed'; done: boolean }

/** 生命周期事件（唯一事件联合）：外壳把外部事实收窄成这四种。 */
export type LifecycleEvent =
  | { type: 'settle'; stopReason: unknown; progress: number; blocked?: string }
  | { type: 'confirm' }
  | { type: 'reconcile'; live?: boolean; known?: boolean }
  | { type: 'resume'; stopReason: unknown }

/** 不适用 / 幂等的原因（机器可读，外壳据此决定是补最后一条消息还是直接返回）。 */
export type LifecycleSkip =
  | 'not-running' | 'already' | 'not-delivered' | 'not-checkable' | 'live' | 'unknown'
  | 'not-error' | 'state' | 'delivery-pending' | 'no-session' | 'checkout-cleaned'

/** 一次判定的结论：不动 / 迁到某状态 / 落 waiting_user 等人 / 发起续跑。 */
export type LifecycleDecision =
  | { effect: 'none'; reason: LifecycleSkip }
  | { effect: 'move'; to: TaskStatus; reason: string | null }
  | { effect: 'ask'; reason: 'exhausted' }
  | { effect: 'resume' }

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null)

export const stateOf = (task: LifecycleTask | null | undefined): TaskState => {
  const status = task?.status
  const session = str(task?.session_id)
  if (status === 'running') {
    return {
      phase: 'running',
      session,
      target: str(task?.target),
      delivering: task?.delivery_pending !== null && task?.delivery_pending !== undefined,
      resumes: Number(task?.resume_count ?? 0),
      cleaned: task?.worktree_state === 'cleaned',
    }
  }
  if (status === 'delivered') return { phase: 'delivered' }
  if (status === 'pending' || status === 'waiting_dep') return { phase: 'queued' }
  if (status === 'waiting_user') return { phase: 'parked', session }
  if (status === 'waiting_auth') return { phase: 'parked', session }
  return { phase: 'closed', done: status === 'done' }
}

const none = (reason: LifecycleSkip): LifecycleDecision => ({ effect: 'none', reason })
const move = (to: TaskStatus, reason: string | null): LifecycleDecision => ({ effect: 'move', to, reason })

/**
 * 纯判定：给定状态与事件，回答下一步。`settle.blocked` 是交付被拦下的原因（索引没存全 / 本轮验收缺口）；
 * `reconcile.live` 只在有活跃性可查时给，`known` 是「任务自己那份子会话目录里查得到吗」（undefined = 判不了）。
 */
export function reduce(state: TaskState, event: LifecycleEvent): LifecycleDecision {
  switch (event.type) {
    case 'settle': {
      if (state.phase !== 'running') return none('not-running')
      if (event.blocked !== undefined) return move('failed', event.blocked)
      const known = typeof event.stopReason === 'string' && Object.hasOwn(SETTLE_MAP, event.stopReason) ? SETTLE_MAP[event.stopReason] : undefined
      if (known === undefined) return move('orphaned', `结算原因未知（stopReason=${event.stopReason ?? 'null'}），按会话丢失处理`)
      if (known.to === 'delivered') {
        if (event.progress > 0) return move('orphaned', PAUSED_REASON)
        return move('delivered', null)
      }
      return move(known.to, known.reason)
    }
    case 'confirm':
      if (state.phase === 'delivered') return move('done', null)
      return state.phase === 'closed' && state.done ? none('already') : none('not-delivered')
    case 'reconcile': {
      // 只有「有子会话、且没在等回合末收集」的任务才对账；delivered 刻意不参与（成果已落库，等确认/超时）。
      const session = state.phase === 'running' || state.phase === 'parked' ? state.session : null
      if (session === null || (state.phase === 'running' && state.delivering)) return none('not-checkable')
      // live 的 running 只信活跃性：目录滞后 / 没进目录都不该再判一次（会误标 orphaned 或假续跑）。
      if (state.phase === 'running' && event.live !== undefined) return event.live ? none('live') : move('orphaned', REASON_DEAD)
      return event.known === false ? move('orphaned', REASON_GONE) : none('unknown')
    }
    case 'resume':
      if (event.stopReason !== 'error') return none('not-error')
      if (state.phase !== 'running') return none('state')
      // 「已交付待收集」的任务续跑会重做已完成的工作：保持现状（按失败结算）。
      if (state.delivering) return none('delivery-pending')
      if (state.resumes >= AUTO_RESUME_LIMIT) return { effect: 'ask', reason: 'exhausted' }
      if (state.target === null || state.target === '') return none('no-session')
      return state.cleaned ? none('checkout-cleaned') : { effect: 'resume' }
  }
}

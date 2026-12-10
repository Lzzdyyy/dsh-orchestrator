// activation 结算跟踪：把平台的 result / reject 收成 `subagent.settled` / `subagent.failed` 事件。
import { messageText } from '../last-message.ts'
import { errorText } from '../util.ts'
import type { ChildRegistry } from './children.ts'

/** 平台 activation 的结算结果（只读用到的两字段，其余原样忽略）。 */
export interface ActivationResult {
  stopReason?: string | null
  output?: unknown
}

/** 一次子会话激活：登记簿按 childId 存的就是它；`taskId` 由派发层回填。 */
export interface ActivationHandle {
  childId: string
  messageId?: string
  result: Promise<ActivationResult>
  dispose: () => unknown
  taskId?: string
  [key: string]: unknown
}

/** `createActivationTracker` 的入参。 */
export interface ActivationTrackerOptions {
  /** `createChildRegistry()` 的返回值（live + 三个档位集合）。 */
  registry: ChildRegistry
  planMode: { releaseGuard: (childId: string) => void }
  onEvent: (event: string, fields: Record<string, unknown>) => void
}

// 结算事件带一段可读输出（与平台 SubagentResult.output 同形），供台账记「死因」用。
const settleOutput = (output: unknown, max = 240): string => {
  const blocks = Array.isArray(output) ? output : []
  const text = blocks
    .filter(block => block !== null && typeof block === 'object'
      && (block as Record<string, unknown>).type === 'text'
      && typeof (block as Record<string, unknown>).text === 'string')
    .map(block => (block as { text: string }).text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text === '' ? '' : (text.length > max ? `${text.slice(0, max)}…` : text)
}

export function createActivationTracker({ registry, planMode, onEvent }: ActivationTrackerOptions) {
  const { live, readOnlyChildren, fullAccessChildren, defaultChildren } = registry
  // delivery: 'caller' 时没人 await 会变成未处理拒绝，这里必须挂上；同时把 settle 抛给上层驱动队列。
  // 回调里的异常（日志/事件消费方抛错）也不能变成宿主层面的未处理拒绝。
  // 注意：settle 只是这一轮结束（continuable 会话还会续派），**不释放**可写根；释放留给 stop/终态清理。
  const track = (activation: ActivationHandle): ActivationHandle => {
    live.set(activation.childId, activation)
    activation.result.then(
      result => {
        try {
          live.delete(activation.childId)
          readOnlyChildren.delete(activation.childId)
          fullAccessChildren.delete(activation.childId)
          defaultChildren.delete(activation.childId)
          planMode.releaseGuard(activation.childId)
          onEvent('subagent.settled', {
            taskId: activation.taskId,
            sessionId: activation.childId,
            detail: { stopReason: result?.stopReason ?? null, output: settleOutput(result?.output) },
            // 非日志字段（logger 只取 detail）：完整返回消息交给结算上报器持久化（B1），
            // 超 64KB 由结算侧写 reports 文件，日志里仍只留 240 字摘要。
            lastMessage: messageText(result?.output),
          })
        } catch { /* 结算事件失败不能外溢 */ }
      },
      error => {
        try {
          live.delete(activation.childId)
          readOnlyChildren.delete(activation.childId)
          fullAccessChildren.delete(activation.childId)
          defaultChildren.delete(activation.childId)
          planMode.releaseGuard(activation.childId)
          onEvent('subagent.failed', {
            taskId: activation.taskId,
            sessionId: activation.childId,
            detail: { error: errorText(error) },
          })
        } catch { /* 结算事件失败不能外溢 */ }
      },
    ).catch(() => {})
    return activation
  }
  return { track }
}

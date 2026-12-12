// activation 结算跟踪：把平台的 result / reject 收成 `subagent.settled` / `subagent.failed` 事件。
import { z } from 'zod'
import { messageText } from '../../../runtime-core/src/last-message.ts'
import { errorText } from '../../../kernel/src/util.ts'
import { AgentEventSchema } from '../../../runtime-core/src/dispatch/events.ts'
import type { ChildRegistry } from './children.ts'

/** 平台 activation 的结算结果（只读用到的两字段，其余原样忽略）。 */
const ActivationResultSchema = z.looseObject({ stopReason: z.string().nullish(), output: z.unknown().optional() })
export type ActivationResult = z.infer<typeof ActivationResultSchema>

/** 一次子会话激活：登记簿按 childId 存的就是它；`taskId` 由派发层回填。 */
const ActivationHandleSchema = z.looseObject({
  childId: z.string(),
  messageId: z.string().optional(),
  result: z.custom<Promise<ActivationResult>>(),
  dispose: z.custom<() => unknown>(),
  taskId: z.string().optional(),
})
export type ActivationHandle = z.infer<typeof ActivationHandleSchema>

const ActivationTrackerSchema = z.object({
  registry: z.custom<ChildRegistry>(), planMode: z.custom<{ releaseGuard: (childId: string) => void }>(),
  onEvent: z.custom<(event: string, fields: Record<string, unknown>) => void>(),
})

// 结算事件带一段可读输出（与平台 SubagentResult.output 同形），供台账记「死因」用。
const settleOutput = (output: unknown, max = 240): string => {
  const text = (Array.isArray(output) ? output : [])
    .map(block => (typeof block === 'object' && block !== null && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string' ? block.text : ''))
    .filter(block => block !== '').join(' ').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function createActivationTracker(options: z.input<typeof ActivationTrackerSchema>) {
  const { registry, planMode, onEvent } = ActivationTrackerSchema.parse(options)
  // delivery: 'caller' 时没人 await 会变成未处理拒绝，这里必须挂上；同时把 settle 抛给上层驱动队列。
  // settle 只是这一轮结束（continuable 会话还会续派），**不释放**可写根，也不清计划档位；释放留给 stop/终态清理。
  // 成功/失败两条路的登记簿清理逐字相同，只有事件名与 detail 不同。
  const settle = (activation: ActivationHandle, event: string, fieldsOf: () => Record<string, unknown>): void => {
    try {
      if (registry.modes.get(activation.childId) !== 'plan') registry.modes.delete(activation.childId)
      registry.live.delete(activation.childId)
      planMode.releaseGuard(activation.childId)
      onEvent(event, AgentEventSchema.parse({ taskId: activation.taskId, sessionId: activation.childId, ...fieldsOf() }))
    } catch { /* 结算事件失败不能外溢 */ }
  }
  const track = (activation: ActivationHandle): ActivationHandle => {
    registry.live.set(activation.childId, activation)
    activation.result.then(
      result => settle(activation, 'subagent.settled', () => ({
        detail: { stopReason: result?.stopReason ?? null, output: settleOutput(result?.output) },
        // 非日志字段（logger 只取 detail）：完整返回消息交给结算上报器持久化，日志里仍只留 240 字摘要。
        lastMessage: messageText(result?.output),
      })),
      error => settle(activation, 'subagent.failed', () => ({ detail: { error: errorText(error) } })),
    ).catch(() => {})
    return activation
  }
  return { track }
}

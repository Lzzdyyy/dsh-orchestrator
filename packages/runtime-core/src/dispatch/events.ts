import { z } from 'zod'

/** 派发层审计事件的载荷（唯一真源）：taskId/sessionId 之外都收在 detail 里；发出前 parse，形状错了当场拦住。 */
export const AgentEventSchema = z.object({
  taskId: z.string().nullish(),
  sessionId: z.string().nullish(),
  phase: z.string().optional(),
  lastMessage: z.string().optional(),
  detail: z.record(z.string(), z.unknown()),
})
export type AgentEvent = z.infer<typeof AgentEventSchema>

// 通知注入：直接驱动协调者会话，不经过 Team roster 的发送方校验。
// 与 TeamService 给 lead 投递时内部做的 root.steer(createUserMessage(...)) 同构。
import { randomUUID } from 'node:crypto'

/** 注入到会话里的 user 消息（宿主 `steer` 接受的最小形状）。 */
export interface InjectedMessage {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: string; form?: string; senderSessionId?: string }
}

/** 能接收 steer 的会话对象（宿主 agent / session 的最小结构面）。 */
export interface SteerableAgent {
  steer: (message: InjectedMessage) => unknown
}

/** 注入参数：正文 + 可选的来源会话 id（缺省为编排器自身）。 */
export interface InjectNotificationOptions {
  text: string
  senderId?: string | number
}

/** 宿主 steer 方法（unknown 守卫用）。 */
const steerOf = (agent: unknown): SteerableAgent['steer'] | undefined => {
  if (typeof agent !== 'object' || agent === null) return undefined
  const steer = (agent as { steer?: unknown }).steer
  return typeof steer === 'function' ? steer as SteerableAgent['steer'] : undefined
}

export function injectNotification(agent: unknown, { text, senderId }: InjectNotificationOptions): InjectedMessage {
  const steer = steerOf(agent)
  if (steer === undefined) {
    throw new Error('协调者会话不可用：缺少 steer 方法')
  }
  const message: InjectedMessage = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: senderId === undefined
      ? { kind: 'orchestrator-notification' }
      : { kind: 'agent-message', form: 'relay', senderSessionId: String(senderId) },
  }
  steer.call(agent, message)
  return message
}

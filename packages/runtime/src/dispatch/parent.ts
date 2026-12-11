// 协调者（parent）解析：派发/投递/停止要用的 parent agent 按任务自己的 coordinator_session 取。
// 0.36.0（多协调者）：创建者协调者没打开就**直接失败**，不回落主协调者。
//
// 本模块同时收口派发层共用的宿主服务形状（agent / session / subagents / 沙箱策略）：
// 子模块之间只共享类型，不共享运行时状态。这些是宿主的既有协议（method 语法、索引签名、bivariance），
// 不做 zod 校验：它们描述的是宿主对象，不是本层收的输入。
import { z } from 'zod'
import type { ActivationHandle } from './activation.ts'

/** 会话 header（平台给的最小形状；其它字段原样保留但不参与判定）。 */
export interface SessionHeader { cwd?: string, [key: string]: unknown }
/** 宿主 Session 的最小结构（只读判定 + 沙箱注入 + 可写根登记用到的成员）。 */
export interface SessionLike {
  id?: string
  header?: SessionHeader | null
  append?(event: string, payload: unknown): void
  /** 最新请求 header（worker 授权判定读父路由用）。 */
  requestHeader?(): { config?: { provider?: string, model?: string } } | undefined
  [key: string]: unknown
}
/** 宿主 agent 的最小结构（协调者与子会话 agent 共用）。 */
export interface AgentLike {
  id?: string
  session?: SessionLike | null
  /** agent creation options 的父路由（worker 授权判定兜底用）。 */
  options?: { provider?: string, model?: string }
  ctx?: ContextLike | null
  [key: string]: unknown
}
/** cordis ctx 的读取面（实际是 Proxy，读不到的服务属性会抛；调用方自行 try）。 */
export interface ContextLike { get?(name: string): unknown, planMode?: unknown, tools?: unknown, [key: string]: unknown }
/** agents 服务（按 id 取 agent）。 */
export interface AgentsService { get?(id: string): AgentLike | undefined, [key: string]: unknown }
/** sessions 服务（按 id 取 session）。 */
export interface SessionsService { get?(id: string): SessionLike | undefined, [key: string]: unknown }
/** 沙箱策略服务（读当前模式 / 登记可写根）。 */
export interface SandboxPolicyLike {
  overrideOf?(session: SessionLike): string | undefined
  registerWritableRoot?(session: SessionLike, directory: string): (() => void) | undefined
  [key: string]: unknown
}
/** 惰性取服务：宿主加载顺序不保证，调用时再取。 */
export type ServiceSource<T> = T | (() => T | undefined) | undefined
/** subagents 后端（provider 能力读取用）。 */
export interface ProviderBackend { capabilities?: { agentOptions?: unknown, [key: string]: unknown }, [key: string]: unknown }
/** 平台 subagents 服务（派发层用到的全部成员）。 */
export interface SubagentsService {
  startActivation(spec: unknown): Promise<ActivationHandle>
  sendMessage(parent: AgentLike, target: string, content: unknown, options?: { signal?: AbortSignal }): Promise<unknown>
  interrupt?(target: string, authority: unknown): Promise<unknown> | unknown
  interruptByParent(target: string, parentId: string | undefined, mode: string): Promise<unknown> | unknown
  listDescendants?(parentId: string | undefined, signal?: AbortSignal): Promise<unknown[]>
  listChildren(parentId: string | undefined, signal?: AbortSignal): Promise<unknown[]>
  getProvider?(provider: string): ProviderBackend | undefined
  [key: string]: unknown
}

const ParentResolverSchema = z.object({
  /** 兜底的当前协调者 agent（`getAgent` 未给时用）。 */
  agent: z.custom<AgentLike>().optional(), getAgent: z.custom<() => AgentLike | undefined>().optional(),
  agentById: z.custom<(id: string) => AgentLike | undefined>().optional(),
  agents: z.custom<ServiceSource<AgentsService>>().optional(), subagents: z.custom<SubagentsService>(),
})
export type ParentResolverOptions = z.input<typeof ParentResolverSchema>

export function createParentResolver(options: ParentResolverOptions) {
  const { agent, getAgent, agentById, agents, subagents } = ParentResolverSchema.parse(options)
  const currentAgent = (): AgentLike | undefined => (getAgent === undefined ? agent : getAgent())
  // 0.36.0（多协调者）：派发的 parent 必须是**任务自己的协调者**（task.coordinator_session）；取不到就是「创建者没打开」。
  const agentOf = (id: string | undefined): AgentLike | undefined => {
    if (typeof id !== 'string' || id === '') return undefined
    try {
      const found = typeof agentById === 'function' ? agentById(id) : undefined
      if (found !== undefined) return found
    } catch { /* 取不到按离线处理 */ }
    try { return (typeof agents === 'function' ? agents() : agents)?.get?.(id) } catch { return undefined }
  }
  /** 创建者协调者会话没打开：直接失败（用户拍板：不回落主协调者派发），文案给可读出路。 */
  const coordinatorOffline = (id: string): Error & { code: string } => Object.assign(
    new Error(`创建这条任务的协调者会话（${id}）当前没打开：请先在左侧会话列表打开它，或把任务重派给当前协调者。`),
    { code: 'COORDINATOR_OFFLINE' },
  )
  /** 取派发/投递/停止要用的 parent agent；缺省回落当前主协调者（兼容旧调用方）。 */
  const requireAgent = (coordinatorSessionId?: string): AgentLike => {
    const wanted = typeof coordinatorSessionId === 'string' && coordinatorSessionId !== '' ? coordinatorSessionId : undefined
    if (wanted !== undefined) {
      const found = agentOf(wanted)
      if (found === undefined) throw coordinatorOffline(wanted)
      return found
    }
    const current = currentAgent()
    if (current === undefined) throw new Error('未找到协调者会话：请配置 coordinatorSession（协调者会话 id），并确保该会话已加载')
    return current
  }
  // rc.3 改名 listDescendants ; rc.1 是 listChildren。按服务方法探测，不按版本号猜。
  const listChildren = (parentId: string | undefined, signal?: AbortSignal): Promise<unknown[]> => typeof subagents.listDescendants === 'function'
    ? subagents.listDescendants(parentId, signal)
    : subagents.listChildren(parentId, signal)
  const parentSessionId = (coordinatorSessionId?: string): string | undefined => {
    const current = requireAgent(coordinatorSessionId)
    return current.session?.id ?? current.id
  }
  return { requireAgent, parentSessionId, listChildren }
}

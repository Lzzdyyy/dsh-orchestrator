// 计划模式控制：planMode 服务解析、进入/退出、exit_plan_mode guard 与降级告警。
// 只负责「软引导」；仓库是否可写仍由 dispatch 的可写根授予决定。
import { z } from 'zod'
import { EXIT_PLAN_MODE_DENIAL } from '../plan-mode.ts'
import { errorText } from '../../../kernel/src/util.ts'
import type { AgentLike } from './parent.ts'

const PlanModeControlSchema = z.object({
  childAgentOf: z.custom<(childId: string, hint?: AgentLike) => AgentLike | undefined>(),
  onWarn: z.custom<(message: string) => void>(),
})

/** 置/关 plan mode 的结果（失败只降级，不抛）。 */
const PlanModeApplySchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('applied'), outcome: z.unknown() }),
  z.object({ result: z.literal('skipped'), outcome: z.literal('noop') }),
  z.object({ result: z.literal('degraded'), code: z.enum(['agent-missing', 'service-lookup-failed', 'service-missing']) }),
  z.object({ result: z.literal('failed'), code: z.literal('set-failed'), reason: z.string() }),
])
export type PlanModeApplyResult = z.infer<typeof PlanModeApplySchema>

/** 平台的 planMode 服务（只用到 `set`）。 */
interface PlanModeService { set(agent: AgentLike, active: boolean): unknown }

const recordOf = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && (typeof value === 'object' || typeof value === 'function') ? value as Record<string, unknown> : undefined
)
const isPlanModeService = (value: unknown): value is PlanModeService => typeof recordOf(value)?.set === 'function'

export function createPlanModeControl(options: z.input<typeof PlanModeControlSchema>) {
  const { childAgentOf, onWarn } = PlanModeControlSchema.parse(options)
  // 子会话 agent 作用域 guard 的 disposer；按 childId 收口（任务终态/停止时释放，不留悬挂监听）。
  const guards = new Map<string, () => void>()
  // planMode 服务缺失只 warn 一次/子会话（rc 包/预设没挂时每个任务都 warn 会刷日志）。
  const warned = new Set<string>()
  // 已经成功置过 plan mode 的子会话：agent/created 与激活返回两条路都会调一次，靠它去重。
  const applied = new Set<string>()

  /**
   * 读子会话的 planMode 服务。plan-mode 通常装在 agent 预设的隔离域里（`agentPresets.serviceFor(agent, name)`），
   * `ctx.get('planMode')` 只在服务落在外层非隔离作用域时才看得到，另有旧平台把服务直接挂成 ctx 属性。
   * cordis 的 ctx 是 Proxy，读「当前 fiber 链上拿不到、又没声明 inject」的服务属性会**直接抛**，
   * 所以每条读法都包 try，全部失败按「服务缺失」降级。
   */
  const serviceOf = (agent: AgentLike): unknown => {
    const ctx = agent.ctx
    if (ctx === undefined || ctx === null) return undefined
    const lookups: Array<() => unknown> = [
      () => {
        const serviceFor = recordOf(typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined)?.serviceFor
        return typeof serviceFor === 'function' ? (serviceFor as (agent: AgentLike, name: string) => unknown)(agent, 'planMode') : undefined
      },
      () => (typeof ctx.get === 'function' ? ctx.get('planMode') : undefined),
      () => ctx.planMode,
    ]
    for (const lookup of lookups) {
      try {
        const service = lookup()
        if (service !== undefined && service !== null) return service
      } catch { /* 换下一条读法 */ }
    }
    return undefined
  }
  /** 置/关 plan mode；服务缺失、agent 还没出现、调用失败都只降级（只读沙箱仍在）。 */
  const apply = (childId: string, active: boolean, agentHint?: AgentLike): PlanModeApplyResult => {
    if (active === true && applied.has(childId)) return { result: 'skipped', outcome: 'noop' }
    const degrade = (code: 'agent-missing' | 'service-lookup-failed' | 'service-missing', message?: string): PlanModeApplyResult => {
      if (message !== undefined && !warned.has(childId)) {
        warned.add(childId)
        onWarn(message)
      }
      return { result: 'degraded', code }
    }
    let childAgent: AgentLike | undefined
    let service: unknown
    try {
      childAgent = childAgentOf(childId, agentHint)
      if (childAgent === undefined) return degrade('agent-missing')
      service = serviceOf(childAgent)
    } catch (error) {
      // 读取服务本身失败（宿主代理抛错等）同样按降级处理：软引导读不到，绝不能让整次派发/批准失败。
      return degrade('service-lookup-failed', `dsh-orchestrator: 读取 planMode 服务失败，已降级为只有只读沙箱：${errorText(error)}`)
    }
    if (!isPlanModeService(service)) return degrade('service-missing', 'dsh-orchestrator: planMode 服务不可用（平台未挂载或子会话预设作用域看不到），已降级为只有只读沙箱')
    try {
      const outcome = service.set(childAgent, active === true)
      if (active === true) applied.add(childId)
      else applied.delete(childId)
      return { result: 'applied', outcome }
    } catch (error) {
      onWarn(`dsh-orchestrator: 设置 plan mode 失败：${errorText(error)}`)
      return { result: 'failed', code: 'set-failed', reason: errorText(error) }
    }
  }

  /**
   * 子会话的 exit_plan_mode 一律拒绝，并指向 task_report blocked 出口。
   * 必须注册在 agent 作用域（agent.ctx.tools.guard）：插件根的 ctx.tools.guard 是全局的，会误伤协调者。
   */
  const installGuard = (childId: string, agentHint?: AgentLike): boolean => {
    if (guards.has(childId)) return true
    let tools: Record<string, unknown> | undefined
    try {
      tools = recordOf(childAgentOf(childId, agentHint)?.ctx?.tools)
    } catch (error) {
      onWarn(`dsh-orchestrator: 读取子会话 tools 服务失败，未安装 exit_plan_mode guard：${errorText(error)}`)
      return false
    }
    // ctx 是 cordis 代理，读不到的服务属性会抛；guard 装不上只降级（task_report 出口仍在文案里）。
    if (tools === undefined || typeof tools.guard !== 'function') return false
    try {
      const dispose = (tools.guard as (predicate: (exec: unknown) => unknown) => unknown)(exec => {
        const record = recordOf(exec)
        if (record?.name !== 'exit_plan_mode') return undefined
        // agent 作用域本身已经限定；这里再挡一道，防止同一 ctx 被复用时的串扰。
        const agent = recordOf(record.agent)
        const caller = agent?.id ?? recordOf(agent?.session)?.id
        return caller !== undefined && caller !== childId ? undefined : EXIT_PLAN_MODE_DENIAL
      })
      if (typeof dispose === 'function') guards.set(childId, dispose as () => void)
      return true
    } catch (error) {
      onWarn(`dsh-orchestrator: 安装 exit_plan_mode guard 失败：${errorText(error)}`)
      return false
    }
  }

  /** 计划期的 guard 收口：一段 activation 结束就释放，续派/冷恢复按 agent/created 重新装。 */
  const releaseGuard = (childId: string): void => {
    const dispose = guards.get(childId)
    if (dispose === undefined) return
    guards.delete(childId)
    try { dispose() } catch (error) { onWarn(`dsh-orchestrator: 释放 exit_plan_mode guard 失败：${errorText(error)}`) }
  }

  /** 任务终态/停止：计划控制状态一起收口（不再在后续 agent/created 里重新进入计划模式）。 */
  const release = (childId: string): void => {
    warned.delete(childId)
    applied.delete(childId)
    releaseGuard(childId)
  }

  return { apply, installGuard, releaseGuard, release, isApplied: (childId: string): boolean => applied.has(childId) }
}

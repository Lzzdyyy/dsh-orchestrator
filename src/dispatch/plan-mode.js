// 计划模式控制：planMode 服务解析、进入/退出、exit_plan_mode guard 与降级告警。
// 只负责「软引导」；仓库是否可写仍由 dispatch 的可写根授予决定。
import { EXIT_PLAN_MODE_DENIAL } from '../plan-mode.js'

const errorText = error => `${error?.code === undefined ? '' : `[${error.code}] `}${error?.message ?? error}`

/**
 * @param {object} options
 * @param {(childId: string, hint?: object) => object | undefined} options.childAgentOf
 * @param {(message: string) => void} options.onWarn
 */
export function createPlanModeControl({ childAgentOf, onWarn }) {
  // 子会话 agent 作用域 guard 的 disposer；按 childId 收口（任务终态/停止时释放，不留悬挂监听）。
  const guards = new Map()
  // planMode 服务缺失只 warn 一次/子会话（rc 包/预设没挂时每个任务都 warn 会刷日志）。
  const warned = new Set()
  // 已经成功置过 plan mode 的子会话：agent/created 与激活返回两条路都会调一次，靠它去重。
  const applied = new Set()

  /**
   * 读子会话的 planMode 服务。
   *
   * 平台现状（DSH 0.2.2-rc.3 桌面 profile）：
   * - 宿主 base bundle 的 `plan-mode` 行被 web-app 的 patch `disabled: true` 关掉了；
   * - plan-mode 由各 agent 预设自己在 `isolate: { planMode: true }` 的组里提供
   *   （见 @deepseek-ai/dsh-web-app/presets/standard.patch.yml），即**预设隔离域**服务；
   * - 宿主为这种服务提供的读法是 `agentPresets.serviceFor(agent, name)`
   *   （见 @deepseek-ai/dsh-agent-preset-registry 的 serviceFor 文档），
   *   `agent.ctx.get('planMode')` 只在服务落在外层非隔离作用域时才看得到。
   *
   * 关键约束：cordis 的 ctx 是 Proxy，读一个「当前 fiber 链上拿不到、又没声明 inject」的服务属性会
   * **直接抛** `cannot get property "x" without inject`（cordis src/reflect.ts 的 get trap），
   * 所以这里绝不能让属性读成为裸调用：每条更易抛的读法都包 try，全部失败按「服务缺失」降级。
   */
  const serviceOf = childAgent => {
    const ctx = childAgent?.ctx
    if (ctx === undefined || ctx === null) return undefined
    const lookups = [
      // 首选：宿主公开 API —— 读 agent 预设隔离域里的服务（plan-mode 通常装在这里）。
      () => {
        const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
        return typeof presets?.serviceFor === 'function' ? presets.serviceFor(childAgent, 'planMode') : undefined
      },
      // 次选：服务落在 agent ctx 可达的非隔离作用域（自定义预设直接挂 plan-mode 的旧形态）。
      () => typeof ctx.get === 'function' ? ctx.get('planMode') : undefined,
      // 兜底：旧平台/测试替身把服务直接挂成 ctx 属性；cordis 代理可能抛，靠上面的 try 兜住。
      () => ctx.planMode,
    ]
    for (const lookup of lookups) {
      let service
      try {
        service = lookup()
      } catch {
        continue
      }
      if (service !== undefined && service !== null) return service
    }
    return undefined
  }

  /** 置/关 plan mode；服务缺失、agent 还没出现、调用失败都只降级（只读沙箱仍在）。 */
  const apply = (childId, active, agentHint) => {
    if (active === true && applied.has(childId)) return { ok: true, outcome: 'noop', skipped: true }
    let childAgent
    let service
    try {
      childAgent = childAgentOf(childId, agentHint)
      if (childAgent === undefined) return { ok: false, reason: 'agent-missing' }
      service = serviceOf(childAgent)
    } catch (error) {
      // 读取服务本身失败（宿主代理抛错等）同样按降级处理：只读沙箱是硬拦，plan mode 只是软引导，
      // 绝不能因为读不到软引导而把整次派发/批准弄失败。
      if (!warned.has(childId)) {
        warned.add(childId)
        onWarn(`dsh-orchestrator: 读取 planMode 服务失败，已降级为只有只读沙箱：${errorText(error)}`)
      }
      return { ok: false, reason: 'service-lookup-failed' }
    }
    if (service === undefined || typeof service.set !== 'function') {
      if (!warned.has(childId)) {
        warned.add(childId)
        onWarn('dsh-orchestrator: planMode 服务不可用（平台未挂载或子会话预设作用域看不到），已降级为只有只读沙箱')
      }
      return { ok: false, reason: 'service-missing' }
    }
    try {
      const outcome = service.set(childAgent, active === true)
      if (active === true) applied.add(childId)
      else applied.delete(childId)
      return { ok: true, outcome }
    } catch (error) {
      onWarn(`dsh-orchestrator: 设置 plan mode 失败：${errorText(error)}`)
      return { ok: false, reason: errorText(error) }
    }
  }

  /**
   * 子会话的 exit_plan_mode 一律拒绝，并指向 task_report blocked 出口。
   * 必须注册在 agent 作用域（agent.ctx.tools.guard）：插件根的 ctx.tools.guard 是全局的，会误伤协调者。
   */
  const installGuard = (childId, agentHint) => {
    if (guards.has(childId)) return true
    let tools
    try {
      // 同上：ctx 是 cordis 代理，读不到的服务属性会抛；guard 装不上只降级（task_report 出口仍在文案里）。
      tools = childAgentOf(childId, agentHint)?.ctx?.tools
    } catch (error) {
      onWarn(`dsh-orchestrator: 读取子会话 tools 服务失败，未安装 exit_plan_mode guard：${errorText(error)}`)
      return false
    }
    if (tools === undefined || typeof tools.guard !== 'function') return false
    try {
      const dispose = tools.guard(exec => {
        if (exec?.name !== 'exit_plan_mode') return undefined
        // agent 作用域本身已经限定；这里再挡一道，防止同一 ctx 被复用时的串扰。
        const caller = exec?.agent?.id ?? exec?.agent?.session?.id
        if (caller !== undefined && caller !== childId) return undefined
        return EXIT_PLAN_MODE_DENIAL
      })
      if (typeof dispose === 'function') guards.set(childId, dispose)
      return true
    } catch (error) {
      onWarn(`dsh-orchestrator: 安装 exit_plan_mode guard 失败：${errorText(error)}`)
      return false
    }
  }

  /** 计划期的 guard 收口：一段 activation 结束就释放，续派/冷恢复按 agent/created 重新装。 */
  const releaseGuard = childId => {
    const dispose = guards.get(childId)
    if (dispose === undefined) return
    guards.delete(childId)
    try {
      dispose()
    } catch (error) {
      onWarn(`dsh-orchestrator: 释放 exit_plan_mode guard 失败：${errorText(error)}`)
    }
  }

  /** 任务终态/停止：计划控制状态一起收口（不再在后续 agent/created 里重新进入计划模式）。 */
  const release = childId => {
    warned.delete(childId)
    applied.delete(childId)
    releaseGuard(childId)
  }

  return {
    apply,
    installGuard,
    releaseGuard,
    release,
    isApplied: childId => applied.has(childId),
  }
}

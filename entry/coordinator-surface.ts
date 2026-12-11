// 协调者工具面：名单成员的工具白名单（运行期 restrict）+ 执行层硬闸（guard）+ 自动化能力诊断。
// 白名单去不掉 agent scope 注册的 wait_agent，所以执行层再拦一道；名单只覆盖「编排正确性」。
import { COORDINATOR_DENY } from '../packages/surfaces/src/coordinator-policy.ts'
import { legacyToolHint } from '../packages/kernel/src/tool-migrations.ts'
import { errorMessage } from '../packages/kernel/src/util.ts'
import type { CoordinatorAgent, PluginToolsService } from './context.ts'

export const WAIT_AGENT_DENIAL = '协调者禁止阻塞等待：不要调用 wait_agent；查看进度用 task_list / task_status，本回合没有别的事就立即结束回合。'

const SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']

const denyHint = (toolName: string): string => `${toolName} 是协调者禁止的工具：协调者只做协调（派活走 task_create，查进度 task_list / task_status），不派队友、不操作团队任务板、不直接调用 subagent_codex / subagent_claude_code 这类直连子代理（只允许子会话用）、不管理插件或密钥、不发 IM。读产物用 read_workspace，需要读文件或检索就派只读子任务，交付用 present。`

export interface CoordinatorSurfaceInput {
  /** 根 ctx 上的 tools（宿主未提供时 undefined）。 */
  tools: PluginToolsService | undefined
  /** `host.schedule()`（不可用时 undefined）。 */
  schedule: () => unknown
  coordinatorIds: () => string[]
  warn: (message: string) => void
}

export function createCoordinatorSurface({ tools: rootTools, schedule, coordinatorIds, warn }: CoordinatorSurfaceInput) {
  const restrictionDisposers: Array<(() => void) | undefined> = []
  const restrictedAgents = new WeakSet<CoordinatorAgent>()
  const pendingRestrictions = new WeakSet<CoordinatorAgent>()
  // 只检查定义/服务，不执行自动化；回合边界重查，晚加载或恢复后不永久缓存 unavailable。
  const scheduleCapability = new WeakMap<CoordinatorAgent, string>()
  const checkScheduleCapability = (agent: CoordinatorAgent | undefined): string => {
    if (agent === undefined || typeof agent.id !== 'string' || !coordinatorIds().includes(agent.id)) return ''
    const missing: string[] = []
    try {
      // schedule 不在 inject 里：读 `ctx.schedule` 属性必抛 cordis 的 inject 错，
      // 只走 host.schedule()（内部 = 带 try/catch 的 ctx.get，服务不存在/抛错都返回 undefined）。
      if (schedule() === undefined) missing.push('schedule 服务')
      // tools 在 index.js 的 inject 里（根 ctx 属性读安全），不是可选服务；agent.ctx 是宿主给的
      // agent 作用域，取不到就由外层 try 兜底为「能力检查失败」，不换成 service()（会拿到全局工具表）。
      const tools = agent.ctx?.tools ?? rootTools
      for (const name of SCHEDULE_TOOLS) {
        if (typeof tools?.get !== 'function' || tools.get(name, agent) === undefined) missing.push(name)
      }
    } catch {
      missing.push('能力检查失败')
    }
    const hint = missing.length === 0 ? '' : `当前缺失自动化能力：${missing.join('、')}。不能模拟成功或绕过；检查宿主支持版本、预设挂载与 Loader broken 诊断，配置修正后彻底重启 DSH。现有任务编排仍可使用。`
    if (hint !== '' && scheduleCapability.get(agent) !== hint) warn(`dsh-orchestrator: ${hint}`)
    scheduleCapability.set(agent, hint)
    return hint
  }

  const restrictCoordinator = (agent: CoordinatorAgent | undefined): boolean => {
    if (agent === undefined || restrictedAgents.has(agent)) return agent !== undefined
    const tools = agent?.ctx?.tools
    if (tools === undefined || tools === null || typeof tools.restrict !== 'function' || typeof tools.view !== 'function') return false
    let known: ReadonlySet<string> | undefined
    try {
      const view = tools.view(agent)
      // restrict() 只接受全局工具名；view(agent) 收的是 agent 作用域对象（不是 session id）。
      known = view?.restrictableNames ?? view?.knownNames
    } catch {
      return false
    }
    if (!(known instanceof Set)) return false
    const deny = COORDINATOR_DENY.filter(toolName => known.has(toolName))
    if (deny.length === 0) return false
    try {
      const dispose = tools.restrict({ deny })
      if (typeof dispose === 'function') restrictionDisposers.push(dispose)
      restrictedAgents.add(agent)
      return true
    } catch (error) {
      warn(`dsh-orchestrator: 协调者工具白名单安装失败：${errorMessage(error)}`)
      return false
    }
  }

  // 运行期收窄只在回合边界生效：回合中改工具集会跟当前请求的工具表错位，
  // 模型会调用已被遮罩的工具（Unknown tool）。所以 running 时挂起，idle 后装。
  const scheduleRestriction = (agent: CoordinatorAgent | undefined): boolean => {
    if (agent === undefined) return false
    if (agent.status === 'running') {
      pendingRestrictions.add(agent)
      return false
    }
    checkScheduleCapability(agent)
    return restrictCoordinator(agent)
  }

  // running 时挂起的收窄：回合边界（idle）再装。
  const flushPendingRestriction = (agent: CoordinatorAgent | undefined): boolean => {
    if (agent === undefined || !pendingRestrictions.has(agent)) return false
    pendingRestrictions.delete(agent)
    return restrictCoordinator(agent)
  }

  // guard 在绑定后对后续调用立即生效，连 task_create 当回合的 wait_agent 也能拒绝。
  const guardDisposer = rootTools?.guard?.(exec => {
    const toolName = exec?.name
    if (typeof toolName !== 'string') return undefined
    // P1-B：旧工具名已从工具表删除，但**不静默**——模型照旧 AGENTS.md / 旧提示词调 task_stop 之类时，
    // 执行层直接把「改成什么调用」返回给它（映射表单源 src/tool-migrations.ts，CHANGELOG/README 同一份）。
    // 不限 agent：子会话拿到同样的提示也不坏事（它本来就没有这些工具）。
    const migration = legacyToolHint(toolName)
    if (migration !== undefined) return migration
    if (!COORDINATOR_DENY.includes(toolName)) return undefined
    if (exec?.agent?.id === undefined || !coordinatorIds().includes(exec.agent.id)) return undefined
    return toolName === 'wait_agent' ? WAIT_AGENT_DENIAL : denyHint(toolName)
  })

  return { checkScheduleCapability, scheduleRestriction, flushPendingRestriction, restrictionDisposers, guardDisposer }
}

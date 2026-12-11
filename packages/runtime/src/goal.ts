// 平台 goal 接入（G1 / P2-2）：插件是子任务 goal 的唯一写方，续跑交给宿主 goal 轮次驱动。
//
// 插件只做 create / edit / complete / clear（+ 只读 get 做镜像与降级）。`task_create.goalRounds`（默认 0）
// >0 时 create 带 `maxGoalRounds` 并保持 armed，由宿主 dsh-goal-round-driver 续轮；=0 时 create 后立刻 disarm
// （与 P2-2 之前完全一致）。轮次真源是平台 goal，台账只存只读镜像；能力缺失时所有钩子静默 no-op。
//
// 形状真源：平台 goal 视图与台账镜像用 zod schema（`GoalViewSchema` / `GoalMirrorSchema`），字段一律按
// unknown 收窄（平台对象允许缺字段）；轮次预算、事件载荷同样由 schema 归一。函数端口（goal 服务 / agent
// 注册表）用 `z.custom` 只判「对象且方法确实是函数」，保持原引用（方法可能依赖 this）。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { getTask, setTaskGoalState } from './ledger.ts'
import { errorCodeOf } from '../../kernel/src/cause.ts'
import { messageFieldOf, recordOf } from '../../kernel/src/util.ts'

// 需要的 GoalService 方法；缺任何一个都按「平台没有 goal 能力」处理（旧版/裁剪 profile）。
export const GOAL_CAPABILITY_METHODS = ['get', 'create', 'disarm', 'edit', 'complete', 'clear']

/** 轮次预算：默认 0（不续跑），上限 50（与 task_create.goalRounds 的 schema 一致）。 */
const GOAL_ROUNDS_DEFAULT = 0
const GOAL_ROUNDS_MAX = 50

const noop = () => {}
const MAX_OBJECTIVE_CHARS = 2000

/** goal 服务的最小形状：方法按名字动态取（能力缺失时静默降级）。 */
export type GoalService = Record<string, unknown>

const ServiceSchema = z.custom<GoalService>(value => value !== null && typeof value === 'object')
const ThunkSchema = z.custom<() => unknown>(value => typeof value === 'function')
const GoalMethodSchema = z.custom<(agent: unknown, ...args: unknown[]) => unknown>(value => typeof value === 'function')
/** 平台 goal 视图（zod 真源；字段按 unknown 收窄，平台对象允许缺字段）。 */
const GoalViewSchema = z.looseObject({
  id: z.unknown().optional(),
  revision: z.unknown().optional(),
  objective: z.unknown().optional(),
  phase: z.unknown().optional(),
  activation: z.unknown().optional(),
  roundsStarted: z.unknown().optional(),
  maxGoalRounds: z.unknown().optional(),
  updatedAt: z.unknown().optional(),
})
export type GoalView = z.infer<typeof GoalViewSchema>

/** 台账镜像（zod 真源；面板/台账读这些字段，其余原样保留）。 */
const GoalMirrorSchema = z.looseObject({
  id: z.unknown(),
  revision: z.unknown(),
  objective: z.unknown(),
  phase: z.unknown(),
  activation: z.unknown(),
  roundsStarted: z.unknown(),
  maxGoalRounds: z.unknown(),
  updatedAt: z.unknown(),
})
export type GoalMirror = z.infer<typeof GoalMirrorSchema>

/** 一条 goal 引用的最小形状（edit/complete/clear 的入参）。 */
const GoalRefSchema = z.object({ id: z.unknown().optional(), revision: z.unknown().optional() })
export type GoalRef = z.infer<typeof GoalRefSchema>

/** 一个已登记的 live agent（只读 `id`）。 */
const AgentLikeSchema = z.looseObject({ id: z.unknown().optional() })
export type AgentLike = z.infer<typeof AgentLikeSchema>

/** goal 事件载荷（zod 真源）。 */
const GoalEventSchema = z.object({
  taskId: z.string().nullable().optional(),
  sessionId: z.unknown().optional(),
  detail: z.record(z.string(), z.unknown()),
})

/** `createGoalBridge` 的装配参数。 */
export interface GoalBridgeOptions {
  db?: DatabaseSync
  goals?: unknown
  agents?: unknown
  onAgentCreated?: (listener: (agent: unknown) => void) => unknown
  onWarn?: (message: string) => void
  onEvent?: (event: string, payload: Record<string, unknown>) => void
  waitMs?: number
  now?: () => number
}

/** 轮次预算的取值域：只认 0–50 的整数（越界/小数/非数一律 undefined）。 */
const GoalRoundsSchema = z.number().int().min(0).max(GOAL_ROUNDS_MAX)

/** 归一化轮次预算：缺省 → 0；只认 0–50 的整数；其余返回 undefined，由调用方明确报错（不静默降级成 0）。 */
export function normalizeGoalRounds(value: unknown): number | undefined {
  if (value === undefined || value === null) return GOAL_ROUNDS_DEFAULT
  const parsed = GoalRoundsSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** 列出一个 goals 服务缺哪些方法；服务本身缺失时返回全部。 */
export function missingGoalMethods(goals: unknown): string[] {
  const source = z.record(z.string(), z.unknown()).catch({}).parse(goals)
  return GOAL_CAPABILITY_METHODS.filter(name => typeof source[name] !== 'function')
}

/** 续派消息也是「最新指示」：并进目标文本；同一条消息重复投递时文本不变，不会重复 edit。 */
export function objectiveForMessage(base: unknown, message: unknown, max = MAX_OBJECTIVE_CHARS): string {
  const goal = String(base ?? '').trim()
  const instruction = String(message ?? '').trim()
  if (instruction === '') return goal
  const text = goal === '' ? instruction : `${goal}\n\n最新指示：${instruction}`
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 只保留面板/台账需要的字段，避免把平台对象或大段内部结构写进 SQLite。 */
export function goalStateOf(view: unknown, extra: Record<string, unknown> = {}): GoalMirror | null {
  if (view === undefined || view === null) return null
  const current = GoalViewSchema.catch({}).parse(view)
  return GoalMirrorSchema.parse({
    id: current.id ?? null,
    revision: current.revision ?? null,
    objective: current.objective ?? '',
    phase: current.phase ?? null,
    activation: current.activation ?? null,
    roundsStarted: current.roundsStarted ?? 0,
    maxGoalRounds: current.maxGoalRounds ?? null,
    updatedAt: current.updatedAt ?? null,
    ...extra,
  })
}

/** goal 桥对外的能力面（装配层与工具层按此调用）。 */
export interface GoalBridge {
  available: () => boolean
  missing: () => string[]
  resolveAgent: (sessionId: string) => Promise<unknown>
  objectiveForMessage: typeof objectiveForMessage
  attach: (taskId: string, sessionId: string, objective: unknown) => Promise<GoalMirror | null | undefined>
  update: (taskId: string, sessionId: string, objective: unknown) => Promise<GoalMirror | null | undefined>
  complete: (taskId: string, sessionId: string) => Promise<Record<string, unknown> | null | undefined>
  clear: (taskId: string, sessionId: string) => Promise<Record<string, unknown> | null | undefined>
  stateOf: (taskId: string | null | undefined, sessionId: unknown) => Record<string, unknown> | GoalMirror | null
}

/**
 * 子会话 goal 桥：attach（派发后）/ update（续派后）/ complete / clear / stateOf（只读镜像）。
 * 所有平台调用都吞错并只 warn 一次同类错误；能力缺失时完全静默。
 */
export function createGoalBridge({
  db, goals, agents, onAgentCreated, onWarn = noop, onEvent = noop, waitMs = 3000, now = Date.now,
}: GoalBridgeOptions = {}): GoalBridge {
  const warned = new Set<string>()
  const waiters = new Map<string, Set<(agent: unknown) => void>>()
  // 服务按名字动态取方法（能力缺失由 available 判定）；保留宿主给的同一个对象，方法可能依赖 this。
  const service = (): GoalService | undefined => {
    try {
      const read = ThunkSchema.safeParse(goals)
      const parsed = ServiceSchema.safeParse(read.success ? read.data() : goals)
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }
  const available = (): boolean => missingGoalMethods(service()).length === 0
  const method = (name: string): ((agent: unknown, ...args: unknown[]) => unknown) => {
    const current = service()
    const fn = GoalMethodSchema.safeParse(current?.[name])
    return fn.success ? fn.data.bind(current) : () => undefined
  }
  const agentOf = (sessionId: unknown): unknown => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    try {
      const read = ThunkSchema.safeParse(agents)
      const registry = ServiceSchema.safeParse(read.success ? read.data() : agents)
      if (!registry.success) return undefined
      // 注册表可能是类实例（get 在原型上）：call 回原对象，别让 this 变成副本。
      const get = GoalMethodSchema.safeParse(recordOf(registry.data)?.get)
      return get.success ? get.data.call(registry.data, sessionId) : undefined
    } catch {
      return undefined
    }
  }
  const warnOnce = (key: string, error: unknown, extra = ''): void => {
    if (warned.has(key)) return
    warned.add(key)
    const code = errorCodeOf(error)
    const suffix = code === undefined ? '' : `[${String(code)}] `
    try { onWarn(`dsh-orchestrator: goal ${extra}${suffix}${String(messageFieldOf(error) ?? error)}`) } catch { /* 日志失败不打断主流程 */ }
  }
  // goal 服务要求「注册表里的同一个 live agent 实例」；刚 spawn 或冷恢复时 agent 可能晚几毫秒出现。
  const resolveAgent = (sessionId: string): Promise<unknown> => {
    const found = agentOf(sessionId)
    if (found !== undefined) return Promise.resolve(found)
    if (typeof onAgentCreated !== 'function') return Promise.resolve(undefined)
    return new Promise<unknown>(resolve => {
      let done = false
      let timer: ReturnType<typeof setTimeout>
      const finish = (agent: unknown): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        const pending = waiters.get(sessionId)
        pending?.delete(finish)
        if (pending?.size === 0) waiters.delete(sessionId)
        resolve(agent)
      }
      timer = setTimeout(() => finish(undefined), Math.max(0, waitMs))
      timer.unref?.()
      const pending = waiters.get(sessionId) ?? new Set()
      pending.add(finish)
      waiters.set(sessionId, pending)
    })
  }
  if (typeof onAgentCreated === 'function') {
    try {
      onAgentCreated(agent => {
        const parsed = AgentLikeSchema.safeParse(agent)
        if (!parsed.success || typeof parsed.data.id !== 'string') return
        const id = parsed.data.id
        const pending = waiters.get(id)
        if (pending === undefined) return
        waiters.delete(id)
        for (const finish of [...pending]) finish(agent)
      })
    } catch { /* 订阅失败只影响目标同步 */ }
  }

  const refOf = (view: unknown): GoalRef => {
    const current = recordOf(view) ?? {}
    return GoalRefSchema.parse({ id: current.id, revision: current.revision })
  }
  const mirror = (taskId: string | null | undefined, state: unknown): void => {
    if (db === undefined || taskId === undefined || taskId === null) return
    try { setTaskGoalState(db, taskId, state) } catch (error) { warnOnce(`mirror:${taskId}`, error, '写台账镜像失败：') }
  }
  const remember = (taskId: string, view: unknown, extra?: Record<string, unknown>): GoalMirror | null => {
    const state = goalStateOf(view, extra)
    mirror(taskId, state)
    return state
  }
  const emit = (event: string, taskId: string | null | undefined, sessionId: unknown, detail: Record<string, unknown> = {}): void => {
    try { onEvent(event, GoalEventSchema.parse({ taskId, sessionId, detail })) } catch { /* 审计事件失败不能外溢 */ }
  }
  const previousState = (taskId: string | null | undefined): Record<string, unknown> | null => {
    if (db === undefined || taskId === undefined || taskId === null) return null
    try { return getTask(db, taskId)?.goal_state ?? null } catch { return null }
  }
  // 轮次预算的唯一真源是台账（task_create 写入、重派复制）；桥只读它，不持有也不回写。
  const roundsOf = (taskId: string | null | undefined): number => {
    if (db === undefined || taskId === undefined || taskId === null) return GOAL_ROUNDS_DEFAULT
    try { return normalizeGoalRounds(getTask(db, taskId)?.goal_rounds) ?? GOAL_ROUNDS_DEFAULT } catch { return GOAL_ROUNDS_DEFAULT }
  }
  // 终态时 agent 往往已经不在注册表：只把台账镜像收口，面板不显示「还在进行」。
  const markTerminal = (taskId: string, phase: string): Record<string, unknown> | null => {
    const prior = previousState(taskId)
    if (prior === null || prior.phase === phase) return prior
    const state = { ...prior, phase, activation: 'disarmed', updatedAt: now(), [`${phase}At`]: now() }
    mirror(taskId, state)
    return state
  }
  /**
   * 把平台 goal 收敛到「台账说的样子」：没 goal（或已 complete）就 create，有就只改变化的部分。
   * goalRounds=0 → 一定 disarmed（create 会 arm，所以必须紧接 disarm）；>0 → 保持 armed，轮次交宿主 driver。
   */
  const sync = (agent: unknown, text: string, rounds: number): { view: unknown, created: boolean } => {
    const current = recordOf(method('get')(agent))
    if (current === undefined || current.phase === 'complete') {
      const created = rounds > 0
        ? method('create')(agent, { objective: text, maxGoalRounds: rounds })
        : method('create')(agent, { objective: text })
      return { view: rounds > 0 ? created : (method('disarm')(agent) ?? created), created: true }
    }
    const patch: Record<string, unknown> = {}
    if (text !== '' && current.objective !== text) patch.objective = text
    if (rounds > 0 && current.maxGoalRounds !== rounds) patch.maxGoalRounds = rounds
    let view = Object.keys(patch).length > 0 ? method('edit')(agent, refOf(current), patch) : current
    // 0 = 不续跑：外部（宿主 /goal resume）或上一段 activation 留下的 armed 一律压回 disarmed。
    if (rounds === 0 && recordOf(view)?.activation === 'armed') view = method('disarm')(agent) ?? view
    return { view, created: false }
  }
  const converge = async (taskId: string, sessionId: string, objective: unknown, hook: string): Promise<GoalMirror | null | undefined> => {
    const text = String(objective ?? '').trim()
    if (text === '' || !available()) return undefined
    const agent = await resolveAgent(sessionId)
    if (agent === undefined) {
      if (hook === 'attach') emit('goal.skipped', taskId, sessionId, { reason: 'agent-not-live' })
      return undefined
    }
    const rounds = roundsOf(taskId)
    try {
      const { view, created } = sync(agent, text, rounds)
      const state = remember(taskId, view)
      const current = recordOf(view) ?? {}
      emit(created ? 'goal.created' : 'goal.updated', taskId, sessionId, {
        goalId: current.id,
        revision: current.revision,
        activation: current.activation,
        goalRounds: rounds,
        maxGoalRounds: current.maxGoalRounds ?? null,
        ...(hook === 'update' ? { hook } : {}),
      })
      // goalRounds>0 却没 armed：宿主没把 driver 接上（旧宿主/裁剪 profile）。如实记一条，不抛。
      if (rounds > 0 && current.activation !== 'armed') emit('goal.degraded', taskId, sessionId, { reason: 'not-armed', goalRounds: rounds })
      return state
    } catch (error) {
      warnOnce(`${hook}:${String(errorCodeOf(error) ?? messageFieldOf(error))}`, error, hook === 'attach' ? '创建失败：' : '更新失败：')
      emit('goal.failed', taskId, sessionId, { hook, error: errorCodeOf(error) ?? String(messageFieldOf(error) ?? error) })
      return undefined
    }
  }

  // 终态收敛：complete（done）/ clear（stop·retry·orphaned·failed）。没有 live agent（冷恢复/孤儿）时只收口台账镜像。
  const finish = async (taskId: string, sessionId: unknown, kind: 'complete' | 'clear'): Promise<Record<string, unknown> | null | undefined> => {
    const done = kind === 'complete'
    const terminal = done ? 'complete' : 'cleared'
    if (!available()) return undefined
    const agent = agentOf(sessionId)
    if (agent === undefined) return markTerminal(taskId, terminal)
    try {
      const current = recordOf(method('get')(agent))
      if (current === undefined) return markTerminal(taskId, terminal)
      if (done) {
        const view = current.phase === 'complete' ? current : method('complete')(agent, refOf(current))
        const state = remember(taskId, view)
        const currentView = recordOf(view) ?? {}
        emit('goal.completed', taskId, sessionId, { goalId: currentView.id, revision: currentView.revision })
        return state
      }
      const ref = method('clear')(agent, refOf(current))
      const refView = recordOf(ref) ?? {}
      const state = remember(taskId, goalStateOf(current, { phase: 'cleared', activation: 'disarmed', revision: refView.revision, clearedAt: now() }))
      emit('goal.cleared', taskId, sessionId, { goalId: current.id, revision: refView.revision })
      return state
    } catch (error) {
      // GOAL_NOT_FOUND 只在并发 clear 时出现，按已收口处理；其他错误只 warn。
      if (!done && errorCodeOf(error) === 'GOAL_NOT_FOUND') return markTerminal(taskId, 'cleared')
      warnOnce(`${kind}:${String(errorCodeOf(error) ?? messageFieldOf(error))}`, error, done ? '完成失败：' : '清除失败：')
      return undefined
    }
  }

  return {
    available,
    missing: () => missingGoalMethods(service()),
    resolveAgent,
    objectiveForMessage,
    /** 派发后：按 goalRounds 建/收敛目标。return 值为写入台账的只读快照。 */
    attach: (taskId, sessionId, objective) => converge(taskId, sessionId, objective, 'attach'),
    /** 续派后：文本/轮次变了才 edit；goalRounds=0 时确保 disarmed。 */
    update: (taskId, sessionId, objective) => converge(taskId, sessionId, objective, 'update'),
    /** done：complete（幂等）。 */
    complete: (taskId, sessionId) => finish(taskId, sessionId, 'complete'),
    /** stop/retry/orphaned/failed：clear（幂等）。 */
    clear: (taskId, sessionId) => finish(taskId, sessionId, 'clear'),

    /** 面板/台账只读展示：live agent 有 goal 就用最新视图，否则读台账镜像。 */
    stateOf(taskId, sessionId) {
      const agent = available() ? agentOf(sessionId) : undefined
      if (agent === undefined) return previousState(taskId)
      try {
        // 平台没返回视图（undefined）才回落台账镜像；返回 null 表示「没有 goal」，照旧原样传出。
        const view = method('get')(agent)
        return view === undefined ? previousState(taskId) : goalStateOf(view)
      } catch {
        return previousState(taskId)
      }
    },
  }
}

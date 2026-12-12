// 平台 goal 接入（G1 / P2-2）：插件是子任务 goal 的唯一写方，续跑交给宿主 goal 轮次驱动。
//
// 插件只做 create / edit / complete / clear（+ 只读 get 做镜像与降级）。`task_create.goalRounds`（默认 0）
// >0 时 create 带 `maxGoalRounds` 并保持 armed，由宿主 goal round driver 续轮；=0 时 create 后立刻 disarm。
// 轮次真源是平台 goal，台账只存只读镜像；能力缺失时所有钩子静默 no-op。
//
// 结构：命令/操作是判别联合（`GoalCommand` / `GoalOp`），纯 `plan*` 函数算出操作序列，单一 `applyOps`
// reduce 执行并只经 `remember` 写台账镜像。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { getTask, setTaskGoalState } from '../../runtime-core/src/ledger.ts'
import { errorCodeOf } from '../../kernel/src/cause.ts'
import { assertNever } from '../../kernel/src/result.ts'
import { messageFieldOf, recordOf } from '../../kernel/src/util.ts'

export const GOAL_CAPABILITY_METHODS = ['get', 'create', 'disarm', 'edit', 'complete', 'clear']

const GOAL_ROUNDS_DEFAULT = 0
const GOAL_ROUNDS_MAX = 50
const noop = () => {}
const MAX_OBJECTIVE_CHARS = 2000

export type GoalService = Record<string, unknown>

const ServiceSchema = z.custom<GoalService>(value => value !== null && typeof value === 'object')
const GoalMethodSchema = z.custom<(agent: unknown, ...args: unknown[]) => unknown>(value => typeof value === 'function')

/** 平台 goal 视图（字段按 unknown 收窄，平台对象允许缺字段）。 */
const GoalViewSchema = z.looseObject({
  id: z.unknown().optional(), revision: z.unknown().optional(), objective: z.unknown().optional(), phase: z.unknown().optional(),
  activation: z.unknown().optional(), roundsStarted: z.unknown().optional(), maxGoalRounds: z.unknown().optional(), updatedAt: z.unknown().optional(),
})
export type GoalView = z.infer<typeof GoalViewSchema>

const GoalMirrorSchema = z.looseObject({
  id: z.unknown(), revision: z.unknown(), objective: z.unknown(), phase: z.unknown(),
  activation: z.unknown(), roundsStarted: z.unknown(), maxGoalRounds: z.unknown(), updatedAt: z.unknown(),
})
export type GoalMirror = z.infer<typeof GoalMirrorSchema>

const GoalRefSchema = z.object({ id: z.unknown().optional(), revision: z.unknown().optional() })
export type GoalRef = z.infer<typeof GoalRefSchema>
const AgentLikeSchema = z.looseObject({ id: z.unknown().optional() })
export type AgentLike = z.infer<typeof AgentLikeSchema>

const GoalEventSchema = z.object({
  taskId: z.string().nullable().optional(), sessionId: z.unknown().optional(), detail: z.record(z.string(), z.unknown()),
})

export interface GoalBridgeOptions {
  db?: DatabaseSync; goals?: unknown; agents?: unknown; waitMs?: number; now?: () => number
  onAgentCreated?: (listener: (agent: unknown) => void) => unknown
  onWarn?: (message: string) => void; onEvent?: (event: string, payload: Record<string, unknown>) => void
}

const GoalRoundsSchema = z.number().int().min(0).max(GOAL_ROUNDS_MAX)

/** 归一化轮次预算：缺省 → 0；只认 0–50 的整数；其余返回 undefined（调用方明确报错，不静默降级）。 */
export function normalizeGoalRounds(value: unknown): number | undefined {
  if (value === undefined || value === null) return GOAL_ROUNDS_DEFAULT
  const parsed = GoalRoundsSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function missingGoalMethods(goals: unknown): string[] {
  const source = z.record(z.string(), z.unknown()).catch({}).parse(goals)
  return GOAL_CAPABILITY_METHODS.filter(name => typeof source[name] !== 'function')
}

/** 续派消息也是「最新指示」：并进目标文本；同一条消息重复投递时文本不变。 */
export function objectiveForMessage(base: unknown, message: unknown, max = MAX_OBJECTIVE_CHARS): string {
  const goal = String(base ?? '').trim()
  const instruction = String(message ?? '').trim()
  if (instruction === '') return goal
  const text = goal === '' ? instruction : `${goal}\n\n最新指示：${instruction}`
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 只保留面板/台账需要的字段，避免把平台对象写进 SQLite。 */
export function goalStateOf(view: unknown, extra: Record<string, unknown> = {}): GoalMirror | null {
  if (view === undefined || view === null) return null
  const current = GoalViewSchema.catch({}).parse(view)
  return GoalMirrorSchema.parse({
    id: current.id ?? null, revision: current.revision ?? null, objective: current.objective ?? '', phase: current.phase ?? null,
    activation: current.activation ?? null, roundsStarted: current.roundsStarted ?? 0, maxGoalRounds: current.maxGoalRounds ?? null,
    updatedAt: current.updatedAt ?? null, ...extra,
  })
}

export interface GoalBridge {
  available: () => boolean; missing: () => string[]; resolveAgent: (sessionId: string) => Promise<unknown>
  objectiveForMessage: typeof objectiveForMessage
  attach: (taskId: string, sessionId: string, objective: unknown) => Promise<GoalMirror | null | undefined>
  update: (taskId: string, sessionId: string, objective: unknown) => Promise<GoalMirror | null | undefined>
  complete: (taskId: string, sessionId: string) => Promise<Record<string, unknown> | null | undefined>
  clear: (taskId: string, sessionId: string) => Promise<Record<string, unknown> | null | undefined>
  stateOf: (taskId: string | null | undefined, sessionId: unknown) => Record<string, unknown> | GoalMirror | null
}

/** 一次平台 goal 操作（判别联合）：纯 plan 算出序列，单一 apply 执行。 */
type GoalOp =
  | { kind: 'create'; request: { objective: string; maxGoalRounds?: number } }
  | { kind: 'disarm' }
  | { kind: 'edit'; ref: GoalRef; patch: Record<string, unknown> }
  | { kind: 'complete'; ref: GoalRef }
  | { kind: 'clear'; ref: GoalRef }

/** 同步命令：attach（派发后）/ update（续派后）共用同一套 create/edit/disarm 规划。 */
type SyncCommand = { kind: 'sync'; hook: 'attach' | 'update'; objective: string; rounds: number }
type FinishCommand = { kind: 'finish'; terminal: 'complete' | 'cleared' }
const refOf = (view: unknown): GoalRef => GoalRefSchema.parse({ id: recordOf(view)?.id, revision: recordOf(view)?.revision })

/** 纯规划：把平台 goal 收敛到「台账说的样子」。goalRounds=0 一定 disarmed；>0 保持 armed。 */
function planSync(current: Record<string, unknown> | undefined, objective: string, rounds: number): GoalOp[] {
  if (current === undefined || current.phase === 'complete') {
    return rounds > 0
      ? [{ kind: 'create', request: { objective, maxGoalRounds: rounds } }]
      : [{ kind: 'create', request: { objective } }, { kind: 'disarm' }]
  }
  const patch: Record<string, unknown> = {}
  if (objective !== '' && current.objective !== objective) patch.objective = objective
  if (rounds > 0 && current.maxGoalRounds !== rounds) patch.maxGoalRounds = rounds
  const ops: GoalOp[] = Object.keys(patch).length > 0 ? [{ kind: 'edit', ref: refOf(current), patch }] : []
  if (rounds === 0 && current.activation === 'armed') ops.push({ kind: 'disarm' }); return ops
}

const planFinish = (current: Record<string, unknown>, terminal: FinishCommand['terminal']): GoalOp[] => (
  terminal === 'complete'
    ? (current.phase === 'complete' ? [] : [{ kind: 'complete', ref: refOf(current) }])
    : [{ kind: 'clear', ref: refOf(current) }]
)

type GoalPorts = {
  method: (name: string) => (agent: unknown, ...args: unknown[]) => unknown
  now: () => number; mirror: (taskId: string | null | undefined, state: unknown) => void
  remember: (taskId: string, view: unknown, extra?: Record<string, unknown>) => GoalMirror | null
  warnOnce: (key: string, error: unknown, extra?: string) => void
  emit: (event: string, taskId: string | null | undefined, sessionId: unknown, detail?: Record<string, unknown>) => void
}

/** 执行操作序列：每次调用都回落到「未返回视图时保留上一个视图」（与旧 sync 的 `?? view` 同口径）。 */
function applyOps({ method }: GoalPorts, agent: unknown, current: unknown, ops: readonly GoalOp[]): unknown {
  return ops.reduce((view: unknown, op: GoalOp): unknown => {
    switch (op.kind) {
      case 'create': return method('create')(agent, op.request)
      case 'disarm': return method('disarm')(agent) ?? view
      case 'edit': return method('edit')(agent, op.ref, op.patch)
      case 'complete': return method('complete')(agent, op.ref)
      case 'clear': return method('clear')(agent, op.ref)
      default: return assertNever(op)
    }
  }, current)
}

/** 命令执行：读当前视图 → 规划 → 执行 → 镜像 → 事件；错误只 warn，GOAL_NOT_FOUND 按已收口处理。 */
async function runCommand(
  ports: GoalPorts, agent: unknown, taskId: string, sessionId: unknown, command: SyncCommand | FinishCommand,
  onMissing: () => Record<string, unknown> | null,
): Promise<GoalMirror | Record<string, unknown> | null | undefined> {
  try {
    const current = recordOf(ports.method('get')(agent))
    if (command.kind === 'finish') {
      if (current === undefined) return onMissing()
      if (command.terminal === 'complete') {
        const view = applyOps(ports, agent, current, planFinish(current, 'complete'))
        const state = ports.remember(taskId, view); const goal = recordOf(view) ?? {}
        ports.emit('goal.completed', taskId, sessionId, { goalId: goal.id, revision: goal.revision }); return state
      }
      const ref = recordOf(applyOps(ports, agent, current, planFinish(current, 'cleared'))) ?? {}
      const state = ports.remember(taskId, goalStateOf(current, { phase: 'cleared', activation: 'disarmed', revision: ref.revision, clearedAt: ports.now() }))
      ports.emit('goal.cleared', taskId, sessionId, { goalId: current.id, revision: ref.revision }); return state
    }
    const created = current === undefined || current.phase === 'complete'
    const view = applyOps(ports, agent, current, planSync(current, command.objective, command.rounds))
    const state = ports.remember(taskId, view)
    const goal = recordOf(view) ?? {}
    ports.emit(created ? 'goal.created' : 'goal.updated', taskId, sessionId, {
      goalId: goal.id, revision: goal.revision, activation: goal.activation, goalRounds: command.rounds, maxGoalRounds: goal.maxGoalRounds ?? null,
      ...(command.hook === 'update' ? { hook: command.hook } : {}),
    })
    if (command.rounds > 0 && goal.activation !== 'armed') ports.emit('goal.degraded', taskId, sessionId, { reason: 'not-armed', goalRounds: command.rounds })
    return state
  } catch (error) {
    const done = command.kind === 'finish' && command.terminal === 'complete'
    if (command.kind === 'finish' && !done && errorCodeOf(error) === 'GOAL_NOT_FOUND') return onMissing()
    const key = command.kind === 'sync' ? command.hook : command.terminal
    const label = command.kind === 'sync' ? (command.hook === 'attach' ? '创建失败：' : '更新失败：') : (done ? '完成失败：' : '清除失败：')
    ports.warnOnce(`${key}:${String(errorCodeOf(error) ?? messageFieldOf(error))}`, error, label)
    if (command.kind === 'sync') ports.emit('goal.failed', taskId, sessionId, { hook: command.hook, error: errorCodeOf(error) ?? String(messageFieldOf(error) ?? error) })
    return undefined
  }
}

/** 服务与 agent 解析（能力缺失时静默降级）。 */
function createGoalPorts({ db, goals, agents, onAgentCreated, onWarn = noop, onEvent = noop, waitMs = 3000, now = Date.now }: GoalBridgeOptions): GoalPorts & {
  available: () => boolean
  missing: () => string[]
  agentOf: (sessionId: unknown) => unknown
  resolveAgent: (sessionId: string) => Promise<unknown>
} {
  const warned = new Set<string>()
  const waiters = new Map<string, Set<(agent: unknown) => void>>()
  const service = (): GoalService | undefined => {
    try { const parsed = ServiceSchema.safeParse(typeof goals === 'function' ? goals() : goals); return parsed.success ? parsed.data : undefined } catch { return undefined }
  }
  const available = (): boolean => missingGoalMethods(service()).length === 0
  const method = (name: string): ((agent: unknown, ...args: unknown[]) => unknown) => {
    const current = service(); const fn = GoalMethodSchema.safeParse(current?.[name])
    return fn.success ? fn.data.bind(current) : () => undefined
  }
  const agentOf = (sessionId: unknown): unknown => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    try {
      const registry = ServiceSchema.safeParse(typeof agents === 'function' ? agents() : agents)
      if (!registry.success) return undefined
      const get = GoalMethodSchema.safeParse(recordOf(registry.data)?.get)
      return get.success ? get.data.call(registry.data, sessionId) : undefined
    } catch { return undefined }
  }
  const warnOnce = (key: string, error: unknown, extra = ''): void => {
    if (warned.has(key)) return
    warned.add(key)
    const suffix = errorCodeOf(error) === undefined ? '' : `[${String(errorCodeOf(error))}] `
    try { onWarn(`dsh-orchestrator: goal ${extra}${suffix}${String(messageFieldOf(error) ?? error)}`) } catch { return }
  }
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
        waiters.get(sessionId)?.delete(finish)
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
        const pending = waiters.get(parsed.data.id); if (pending === undefined) return
        waiters.delete(parsed.data.id); for (const finish of [...pending]) finish(agent)
      })
    } catch { /* 订阅失败只影响目标同步 */ }
  }
  const mirror = (taskId: string | null | undefined, state: unknown): void => {
    if (db === undefined || taskId === undefined || taskId === null) return
    try { setTaskGoalState(db, taskId, state) } catch (error) { warnOnce(`mirror:${taskId}`, error, '写台账镜像失败：') }
  }
  const remember = (taskId: string, view: unknown, extra?: Record<string, unknown>): GoalMirror | null => {
    const state = goalStateOf(view, extra); mirror(taskId, state); return state
  }
  const emit = (event: string, taskId: string | null | undefined, sessionId: unknown, detail: Record<string, unknown> = {}): void => {
    try { onEvent(event, GoalEventSchema.parse({ taskId, sessionId, detail })) } catch { /* 审计事件失败不能外溢 */ }
  }
  return { method, now, mirror, remember, warnOnce, emit, available, missing: () => missingGoalMethods(service()), agentOf, resolveAgent }
}

/** 子会话 goal 桥：attach / update / complete / clear / stateOf（只读镜像）。 */
export function createGoalBridge(options: GoalBridgeOptions = {}): GoalBridge {
  const { db } = options
  const ports = createGoalPorts(options)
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
    const state = { ...prior, phase, activation: 'disarmed', updatedAt: ports.now(), [`${phase}At`]: ports.now() }
    ports.mirror(taskId, state)
    return state
  }
  const converge = async (command: SyncCommand, taskId: string, sessionId: string): Promise<GoalMirror | null | undefined> => {
    if (command.objective === '' || !ports.available()) return undefined
    const agent = await ports.resolveAgent(sessionId)
    if (agent === undefined) { if (command.hook === 'attach') ports.emit('goal.skipped', taskId, sessionId, { reason: 'agent-not-live' }); return undefined }
    return await runCommand(ports, agent, taskId, sessionId, { ...command, rounds: roundsOf(taskId) }, () => null) as GoalMirror | null | undefined
  }
  const finish = async (command: FinishCommand, taskId: string, sessionId: unknown): Promise<Record<string, unknown> | null | undefined> => {
    if (!ports.available()) return undefined
    const agent = ports.agentOf(sessionId)
    const onMissing = (): Record<string, unknown> | null => markTerminal(taskId, command.terminal)
    if (agent === undefined) return onMissing()
    return runCommand(ports, agent, taskId, sessionId, command, onMissing)
  }
  return {
    available: ports.available,
    missing: ports.missing,
    resolveAgent: ports.resolveAgent,
    objectiveForMessage,
    attach: (taskId, sessionId, objective) => converge({ kind: 'sync', hook: 'attach', objective: String(objective ?? '').trim(), rounds: 0 }, taskId, sessionId),
    update: (taskId, sessionId, objective) => converge({ kind: 'sync', hook: 'update', objective: String(objective ?? '').trim(), rounds: 0 }, taskId, sessionId),
    complete: (taskId, sessionId) => finish({ kind: 'finish', terminal: 'complete' }, taskId, sessionId),
    clear: (taskId, sessionId) => finish({ kind: 'finish', terminal: 'cleared' }, taskId, sessionId),
    stateOf(taskId, sessionId) {
      const agent = ports.available() ? ports.agentOf(sessionId) : undefined
      if (agent === undefined) return previousState(taskId)
      try {
        const view = ports.method('get')(agent)
        return view === undefined ? previousState(taskId) : goalStateOf(view)
      } catch {
        return previousState(taskId)
      }
    },
  }
}

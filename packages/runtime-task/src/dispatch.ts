// 派发层：把「建子会话 / 投递 / 停止」收成一个窄接口。后端只剩 subagent（直连 ctx.subagents）。
//
// 子模块（各自一个工厂，状态与判定不外泄）：
//   parent.ts      协调者解析（按任务自己的 coordinator_session 取，创建者没打开就失败）
//   worker.ts      worker 钉的形状/路由校验
//   children.ts    子会话登记簿：沙箱档位 / live activation / 投递幂等缓存
//   sandbox.ts     子会话服务读取 + 沙箱模式注入
//   activation.ts  activation 结算跟踪（settled / failed 事件）
//   plan-mode.ts   计划模式控制（软引导）
//   write-grant.ts 可写根授权（唯一 chokepoint）
import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import { z } from 'zod'
import { createActivationTracker } from './dispatch/activation.ts'
import { createChildRegistry } from './dispatch/children.ts'
import { AgentEventSchema } from '../../runtime-core/src/dispatch/events.ts'
import { createParentResolver } from './dispatch/parent.ts'
import { createPlanModeControl } from './dispatch/plan-mode.ts'
import { createSandboxControl, SPAWN_SANDBOX } from './dispatch/sandbox.ts'
import { createWorkerGuard, workerError } from './dispatch/worker.ts'
import { createWriteGrant } from './dispatch/write-grant.ts'
import { assertNever } from '../../kernel/src/result.ts'
import { WRITE_DOMAIN_DENIED } from '../../kernel/src/action-errors.ts'
import { errorMessage, errorText, recordOf } from '../../kernel/src/util.ts'
import { errorCodeOf } from '../../kernel/src/cause.ts'
import { loose } from '../../runtime-core/src/write/boundary.ts'
import type { ActivationHandle } from './dispatch/activation.ts'
import type { ChildRegistry } from './dispatch/children.ts'
import type { PlanModeApplyResult } from './dispatch/plan-mode.ts'
import type { SandboxMode, SpawnMode } from './dispatch/sandbox.ts'
import type { AgentLike, AgentsService, ParentResolverOptions, SandboxPolicyLike, ServiceSource, SessionLike, SessionsService, SubagentsService } from './dispatch/parent.ts'
import type { ArtifactProtectionJudge, PlanWriteInfo, RetryPlanGrantInput, WritableRootJudge } from './dispatch/write-grant.ts'
import type { LlmRegistryLike, WorkerPin } from '../../kernel/src/worker-authorizer.ts'

/** 审计/诊断事件出口的字段包（值按事件自定，消费方自行收窄）。 */
export type EventFields = Record<string, unknown>

/** plan mode 结果的日志 detail（成功值与降级原因逐字保留）。 */
const planModeDetail = (result: PlanModeApplyResult): EventFields => {
  switch (result.result) {
    case 'applied':
    case 'skipped': return { planMode: result.outcome ?? null, reason: null }
    case 'degraded': return { planMode: null, reason: result.code }
    case 'failed': return { planMode: null, reason: result.reason }
    default: return assertNever(result)
  }
}

/** 平台 `agent/created` 事件的最小形状。 */
const AgentCreatedEventSchema = z.looseObject({ id: z.string().optional(), session: z.custom<SessionLike>().optional() })
export type AgentCreatedEvent = AgentLike & z.infer<typeof AgentCreatedEventSchema>

/** 平台 goal 桥（派发后 attach / 续派 update / 停止 clear；不可用时静默）。method 语法保留 bivariance。 */
export interface GoalBridge {
  attach?(taskId: string | undefined, sessionId: string, objective: string): unknown
  update?(taskId: string | undefined, sessionId: string, objective: string): unknown
  clear?(taskId: string | undefined, sessionId: string): unknown
}

/** 派发器工厂的入参（宿主服务全部按需注入，子模块各自只取自己用到的成员）。 */
const DispatcherOptionsSchema = z.object({
  subagents: z.custom<SubagentsService>(), agent: z.custom<AgentLike>().optional(), getAgent: z.custom<() => AgentLike | undefined>().optional(),
  agentById: z.custom<(id: string) => AgentLike | undefined>().optional(),
  provider: loose(z.string(), 'spawn'), workerPreset: z.string().optional(), llm: z.custom<() => LlmRegistryLike | undefined>().optional(),
  retryDelaysMs: loose(z.array(z.number().nonnegative()), [1000, 2000, 4000]),
  // zod 的 `.default(fn)` 会把函数当工厂调用：这里要的默认值本身是函数，用 optional+transform。
  onWarn: z.custom<(message: string) => void>().optional().transform(value => value ?? ((): void => {})),
  onEvent: z.custom<(event: string, fields: EventFields) => void>().optional().transform(value => value ?? ((): void => {})),
  agents: z.custom<ServiceSource<AgentsService>>().optional(), sessions: z.custom<ServiceSource<SessionsService>>().optional(),
  sandboxPolicy: z.custom<ServiceSource<SandboxPolicyLike>>().optional(),
  onSessionCreated: z.custom<(listener: (event: SessionLike) => void) => (() => void) | void>().optional(),
  onAgentCreated: z.custom<(listener: (event: AgentCreatedEvent | undefined) => void) => unknown>().optional(),
  sessionWaitMs: loose(z.number().nonnegative(), 5000), goalBridge: z.custom<GoalBridge>().optional(),
  writableRootJudge: z.custom<WritableRootJudge>().optional(),
  artifactDirectoryOf: z.custom<(taskId: string | null | undefined) => string | undefined | null>().optional(),
  artifactProtectionJudge: z.custom<ArtifactProtectionJudge>().optional(), rolePresetOf: z.custom<(task: unknown) => string | undefined>().optional(),
})
export type DispatcherOptions = z.input<typeof DispatcherOptionsSchema>

/** 一条 activation prompt 块 / 启动 spec（平台消息的最小形状；旧平台回退 `request.*`，字段保持 loose）。 */
const ActivationMessageSchema = z.object({ type: z.literal('text'), text: z.string() })
const ActivationRequestSchema = z.object({
  parent: z.custom<AgentLike>(), prompt: z.array(ActivationMessageSchema), agentPreset: z.string().optional(), cwd: z.string().optional(),
})
const ActivationBaseShape = {
  provider: z.string(), label: z.string(), delivery: z.literal('caller'), signal: z.custom<AbortSignal>(), childId: z.string(),
}
const ActivationSpecSchema = z.looseObject({
  ...ActivationBaseShape, parent: z.custom<AgentLike>(), prompt: z.array(ActivationMessageSchema),
  agentOptions: z.custom<WorkerPin>().optional(), agentPreset: z.string().optional(), cwd: z.string().optional(),
  request: ActivationRequestSchema.optional(),
})
export type ActivationSpec = z.input<typeof ActivationSpecSchema>
/** 旧平台包装：扁平字段会被忽略，只读 `request.*`。 */
const ActivationLegacySpecSchema = z.looseObject({ ...ActivationBaseShape, request: ActivationRequestSchema })

/** `send` 的沙箱档位：入参只推导一次，再折成 spawn 档位查 SPAWN_SANDBOX。 */
const SendModeSchema = z.enum(['read-only', 'plan-workspace', 'full-access', 'plan-approved', 'workspace-write'])
type SendMode = z.infer<typeof SendModeSchema>
const SEND_MODE: Readonly<Record<SendMode, SpawnMode>> = Object.freeze({
  'read-only': 'read-only', 'plan-workspace': 'plan', 'full-access': 'full-access', 'plan-approved': 'default', 'workspace-write': 'default',
})

const SpawnOptionsSchema = z.object({
  name: z.string().optional(), label: z.string().optional(), prompt: z.unknown().optional(), signal: z.custom<AbortSignal>().optional(),
  taskId: z.string().optional(), cwd: z.string().optional(), readOnly: z.boolean().optional(), planFirst: z.boolean().optional(),
  access: z.string().optional().catch(''), goal: z.string().optional(), coordinatorSession: z.string().optional(),
  worker: z.unknown().optional(), canStart: z.custom<() => boolean | undefined>().optional(), agentPreset: z.string().optional(),
})
export type SpawnOptions = z.input<typeof SpawnOptionsSchema>
/** `spawn` 的返回（队列按 id 继续投递/停止）。 */
const SpawnResultSchema = z.object({ id: z.string(), name: z.string(), sessionId: z.string(), target: z.string() })
export type SpawnResult = z.infer<typeof SpawnResultSchema>
/** `send` / `sendReliable` 的尾部选项。 */
const SendOptionsSchema = z.object({
  planApproved: z.boolean().optional(), planPhase: z.string().optional(), messageId: z.string().optional(),
  attemptKey: z.string().optional(), coordinatorSession: z.string().optional(),
  onDelivered: z.custom<(messageId: string | undefined) => void>().optional(),
})
export type SendOptions = z.input<typeof SendOptionsSchema>

/** 派发计划（判别联合）：边界解析一次，后续按档位匹配，不再回读原始参数。 */
type SpawnPlan = { kind: 'spawn', mode: SpawnMode, writable: boolean, options: z.output<typeof SpawnOptionsSchema> }
type SendPlan = { kind: 'send', mode: SendMode, writable: boolean, planApproved: boolean, options: z.output<typeof SendOptionsSchema> }
type DispatchPlan = SpawnPlan | SendPlan

const planOfSpawn = (raw: SpawnOptions): SpawnPlan => {
  const options = SpawnOptionsSchema.parse(raw)
  const { readOnly, planFirst, access } = options
  const mode: SpawnMode = readOnly === true ? 'read-only' : planFirst === true ? 'plan' : access === 'full' ? 'full-access' : 'default'
  return { kind: 'spawn', mode, writable: mode === 'default' || mode === 'full-access', options }
}
const planOfSend = (readOnly: boolean | undefined, access: string | undefined, raw: SendOptions): SendPlan => {
  const options = SendOptionsSchema.parse(raw)
  const writable = readOnly !== true
  const planApproved = options.planApproved === true && writable
  const mode: SendMode = !writable
    ? (options.planPhase === 'workspace-write' ? 'plan-workspace' : 'read-only')
    : access === 'full' ? 'full-access' : planApproved ? 'plan-approved' : 'workspace-write'
  return { kind: 'send', mode, writable, planApproved, options }
}
const sandboxOf = (plan: DispatchPlan): SandboxMode => (plan.kind === 'spawn' ? SPAWN_SANDBOX[plan.mode] : SPAWN_SANDBOX[SEND_MODE[plan.mode]])

const sleep = (ms: number): Promise<void> => (ms <= 0 ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, ms)))

/** slug 工厂：序号**按派发器实例**计数——两个实例互不影响，各自第一次调用都从 1 开始；同一实例内照旧递增不重名。 */
const createSlugify = (): ((title: unknown) => string) => {
  let counter = 0
  return title => {
    const ascii = String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    counter += 1
    return ascii === '' ? `task-${Date.now()}-${counter}` : `${ascii.slice(0, 32)}-${counter}`
  }
}

/** 宿主预设错误（`agent-preset/not-found` / `agent-preset/invalid` …）：必须原样上抛，不包成 WORKER_START_FAILED。 */
const isAgentPresetError = (error: unknown): boolean => {
  const record = recordOf(error)
  return (typeof record?.code === 'string' && record.code.startsWith('agent-preset/'))
    || (typeof record?.message === 'string' && record.message.includes('agent-preset/'))
}

/**
 * `sendMessage` 返回值归一：`{messageId}` / `{id}` / 裸字符串都收成 `string | undefined`。
 * 归一后的 string 才进计划写入意图的 `messageId` / `sentCache` / followup 行 `meta.messageId`（幂等链的同一口径）。
 */
export const normalizeMessageId = (raw: unknown): string | undefined => {
  if (typeof raw === 'string') return raw === '' ? undefined : raw
  const value = recordOf(raw)?.messageId ?? recordOf(raw)?.id
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 两个目录是否同一个：Windows 大小写不敏感；解析失败就按原串比较。 */
function sameDirectory(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  try {
    const a = resolvePath(left)
    const b = resolvePath(right)
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch { return left === right }
}

/** 派发器实例的运行期依赖：纯流程函数只从这里取状态，工厂本身只做装配。 */
interface DispatchContext {
  subagents: SubagentsService; provider: string; workerPreset?: string; retryDelaysMs: number[]
  onWarn: (message: string) => void; safeEvent: (event: string, fields: EventFields) => void; goalBridge?: GoalBridge
  artifactProtectionJudge?: ArtifactProtectionJudge; registry: ChildRegistry
  planMode: ReturnType<typeof createPlanModeControl>; writeGrant: ReturnType<typeof createWriteGrant>
  requireAgent: (coordinatorSessionId?: string) => AgentLike; parentSessionId: (coordinatorSessionId?: string) => string | undefined
  listChildren: (parentId: string | undefined, signal?: AbortSignal) => Promise<unknown[]>
  validateWorker: ReturnType<typeof createWorkerGuard>['validateWorker']
  childSessionOf: ReturnType<typeof createSandboxControl>['childSessionOf']; ensureSandboxMode: ReturnType<typeof createSandboxControl>['ensureSandboxMode']
  sandboxModeFor: ReturnType<typeof createSandboxControl>['sandboxModeFor']; ensureModeReady: ReturnType<typeof createSandboxControl>['ensureModeReady']
  track: ReturnType<typeof createActivationTracker>['track']; slugify: (title: unknown) => string
  rolePresetOf?: (task: unknown) => string | undefined
}

const writeDomainError = (ctx: DispatchContext, text: unknown): Error & { code: string } => ctx.writeGrant.writeDomainError(text)
const releasePlan = (ctx: DispatchContext, childId: string): void => {
  ctx.registry.modes.delete(childId)
  ctx.planMode.release(childId)
  ctx.writeGrant.releaseApproval(childId)
}
/** 产物存储保护前置（spawn / send 同一判定；拒绝直接抛可读错误）。`sessionOf` 惰性求值：没注入判定器就不碰宿主服务。 */
const guardArtifactProtection = (ctx: DispatchContext, taskId: string | undefined, sessionOf: () => SessionLike | null | undefined, target: string | undefined, access: string | undefined): void => {
  if (ctx.artifactProtectionJudge === undefined) return
  const protection = ctx.artifactProtectionJudge({ taskId, session: sessionOf(), target, access })
  if (protection?.ok === false) throw writeDomainError(ctx, protection.reason)
}

// agent/created 早于首个模型请求，能压掉「首回合还没设只读/可写」的窗口。
// 宿主事实（H1）：`agent/created` 是 cordis serial —— 逐条 await、不吞错；任一监听器 throw 都会让 announce reject
// → 投递不发生。所以我们的监听器：整段 try/catch、所有分支返回 undefined、绝不 append read-only（补偿只在 post-send）、
// 绝不删写入意图（只改 state/reason）。approved 分支必须在 `sandboxModeFor` 与提前 return **之前**：批准后档位已清，
// 按档位表查就是 undefined，提前 return 会让 hook 永远不授予。
const subscribeAgentCreated = (ctx: DispatchContext, onAgentCreated: NonNullable<z.output<typeof DispatcherOptionsSchema>['onAgentCreated']>): void => {
  try {
    onAgentCreated(created => {
      let approval = false
      let createdId: string | undefined
      try {
        if (created === undefined || created.id === undefined) return undefined
        createdId = created.id
        approval = ctx.writeGrant.hasApproval(createdId)
        // 即使上一次已 granted 也对**当前 Session 对象**重做一次幂等授予：被中止的 activation、或冷恢复换的 Session 后旧 disposer 失效。
        if (approval && created.session !== undefined) ctx.writeGrant.applyPendingGrant(created.id, created.session, { compensateOnFailure: false })
        const plan = ctx.registry.modes.get(created.id) === 'plan'
        const mode = ctx.sandboxModeFor(created.id)
        if (mode === undefined) return undefined
        ctx.ensureSandboxMode(created.id, mode, created.session)
        if (!plan) return undefined
        ctx.planMode.installGuard(created.id, created)
        ctx.safeEvent('subagent.plan-mode.entered', { sessionId: created.id, detail: planModeDetail(ctx.planMode.apply(created.id, true, created)) })
      } catch (error) {
        // 只记录：外抛会 reject announce → 投递不发生。
        if (approval && createdId !== undefined) ctx.writeGrant.markApprovalSwitching(createdId, 'hook-error')
        ctx.onWarn(`dsh-orchestrator: approved 写权限提前授予失败（已降级 switching）：${errorText(error)}`)
      }
      return undefined
    })
  } catch (error) { ctx.onWarn(`dsh-orchestrator: 订阅 agent/created 失败：${errorText(error)}`) }
}

/**
 * post-send 授予（续派可写根 / 计划批准落地）：投递已是事实，失败只改 switching 并记事件。
 * 冷恢复/续派时子会话在发送前还取不到，sendMessage 之后才 resolve 出新的 Session 对象；权威授予在这里。
 */
const applyPostSendGrant = async (ctx: DispatchContext, target: string, targetDir: string | undefined, taskId: string | undefined, planApproved: boolean): Promise<void> => {
  if (planApproved) {
    const session = ctx.childSessionOf(target)
    if (session === undefined) {
      ctx.writeGrant.markApprovalSwitching(target, 'post-send-no-session')
      ctx.safeEvent('subagent.writable-root.no-session', { taskId, sessionId: target, phase: 'post-send' })
      return
    }
    if (ctx.writeGrant.applyApprovedGrant(target, session, targetDir, taskId, { compensateOnFailure: true }).ok === true) ctx.writeGrant.grantArtifactRoot(target, taskId)
    return
  }
  const granted = await ctx.writeGrant.ensureWritableRoot(target, targetDir, { taskId, phase: 'post-send' })
  if (granted.ok === true) ctx.writeGrant.grantArtifactRoot(target, taskId)
  else ctx.safeEvent('subagent.writable-root.post-send-failed', { taskId, sessionId: target, detail: { reason: granted.code ?? granted.skipped ?? null, text: granted.text ?? null } })
}

const spawnChild = async (ctx: DispatchContext, rawOptions: SpawnOptions = {}): Promise<SpawnResult> => {
  const plan = planOfSpawn(rawOptions)
  const { name, label, prompt, signal, taskId, cwd, access, goal, coordinatorSession, worker, canStart, agentPreset: presetOverride } = plan.options
  // 0.36.0：parent = 派这条任务的协调者（创建者）；它没打开 → 直接可读失败（不回落主协调者）。
  const parent = ctx.requireAgent(coordinatorSession)
  // agent 已创建但 session 还没挂上时，平台 startActivation 会在 parent.session 上取 .id 抛 TypeError：先给可读错误。
  if (parent?.session === undefined || parent.session === null) throw new Error('协调者会话尚未就绪（agent.session 为空），稍后重试')
  if (parent.id === undefined) throw new Error('协调者会话缺少 id，稍后重试')
  const agentOptions = worker === undefined ? undefined : await ctx.validateWorker(worker, signal, parent)
  if (worker !== undefined) {
    signal?.throwIfAborted()
    if (canStart?.() === false || ctx.requireAgent(coordinatorSession) !== parent) throw workerError('WORKER_START_CANCELLED')
  }
  const childId = randomUUID()
  // agent/created 可能早于激活返回：先按 childId 登记，激活后再补一次幂等设置。
  ctx.registry.modes.set(childId, plan.mode)
  // 目标目录优先；没给就沿用父会话 cwd（保持旧行为）。
  const baseCwd = cwd ?? parent.session?.header?.cwd
  const promptText = String(prompt ?? '')
  // 子会话显式用 worker 预设，绕开 composeFrom 继承协调者的 preset restrict；per-call `agentPreset` 优先。
  // 只有 spawn provider 支持 agentPreset：fork 带上去会被平台拒绝（UNSUPPORTED_CAPABILITY）。
  const agentPreset = ctx.provider === 'spawn' ? { agentPreset: presetOverride ?? ctx.workerPreset ?? 'dsh-orchestrator-worker' } : {}
  const location = baseCwd === undefined ? {} : { cwd: baseCwd }
  const base = { provider: ctx.provider, label: label ?? name ?? ctx.slugify(promptText.slice(0, 20)), delivery: 'caller' as const, signal: signal ?? new AbortController().signal, childId }
  const promptBlocks = [{ type: 'text' as const, text: promptText }]
  const spec = ActivationSpecSchema.parse({ ...base, parent, prompt: promptBlocks, ...(agentOptions === undefined ? {} : { agentOptions }), ...agentPreset, ...location })
  // rc.1 及更早：旧平台读 spec.request.*，扁平字段会被忽略。
  const legacySpec = ActivationLegacySpecSchema.parse({ ...base, request: { parent, prompt: promptBlocks, ...agentPreset, ...location } })
  // 写域 chokepoint：起子会话之前最后判一次（动作层 guard 是快速失败，这里才是唯一授予点）。
  if (plan.writable) {
    guardArtifactProtection(ctx, taskId, () => parent.session, cwd, access)
    const denied = ctx.writeGrant.deniedChild(taskId, cwd)
    if (denied !== undefined) throw denied
  }
  ctx.safeEvent('subagent.spawn.requested', { taskId, detail: { childId, label: spec.label, provider: ctx.provider } })
  const shapeError = (error: unknown): boolean => /reading '(parent|request)'|spec\.(parent|request)|request\.parent/.test(errorMessage(error))
  let activation: ActivationHandle
  try {
    try {
      activation = await ctx.subagents.startActivation(spec)
    } catch (error) {
      // agent-preset/*（角色预设没注册 / 预设 broken）必须原样上抛：包成 WORKER_START_FAILED 会吞掉真实原因。
      if (isAgentPresetError(error)) throw error
      if (worker !== undefined) throw workerError(recordOf(error)?.code === 'ACTIVATION_LIMIT_REACHED' ? 'ACTIVATION_LIMIT_REACHED' : 'WORKER_START_FAILED')
      if (!shapeError(error)) throw error
      // 升级前的旧安装：扁平 spec 读不到 request.parent，回退一次旧包装（探针路径，不删）。
      ctx.safeEvent('subagent.spawn.legacy-spec', { taskId, detail: { childId, error: errorMessage(error) } })
      activation = await ctx.subagents.startActivation(legacySpec)
    }
  } catch (error) {
    // 两次都失败：清掉档位登记与 live，别攒废弃 UUID。
    ctx.registry.forgetChild(childId)
    throw error
  }
  ctx.safeEvent('subagent.spawn.accepted', { taskId, sessionId: activation.childId, detail: { childId: activation.childId, messageId: activation.messageId ?? null, provider: ctx.provider } })
  // 结算事件带上 taskId：台账按任务精确回写，不依赖 session_id 反查。
  activation.taskId = taskId
  ctx.track(activation)
  // P8：计划阶段走 workspace-write（$TMPDIR/scratch 可写），但 target 可写根批准前不注册——仓库物理不可写。
  if (plan.mode === 'plan') {
    ctx.ensureModeReady(activation.childId, 'workspace-write')
    ctx.planMode.installGuard(activation.childId)
    ctx.safeEvent('subagent.plan-mode.entered', { sessionId: activation.childId, detail: planModeDetail(ctx.planMode.apply(activation.childId, true)) })
  } else {
    ctx.ensureModeReady(activation.childId, sandboxOf(plan))
  }
  // 只读任务绝不能注册可写根（否则「只读」有后门）；计划任务批准前同理，完整访问照旧注册。
  if (plan.writable && typeof cwd === 'string' && cwd !== '') {
    const granted = await ctx.writeGrant.ensureWritableRoot(activation.childId, cwd, { wait: true, taskId, phase: 'spawn' })
    // 竞态兜底：判定在授予前又变了 → 尽力收掉刚起的子会话，再抛同一 code（不留白占并发位的孤儿）。
    if (granted.ok !== true && granted.denied === true) {
      try { await activation.dispose?.() } catch (error) { ctx.onWarn(`dsh-orchestrator: 写域被拒后收子会话失败：${errorText(error)}`) }
      ctx.registry.forgetChild(activation.childId)
      throw writeDomainError(ctx, granted.text)
    }
    if (granted.ok !== true) ctx.onWarn(`dsh-orchestrator: 登记 target 可写根失败：${granted.text}`)
  }
  if (plan.writable) ctx.writeGrant.grantArtifactRoot(activation.childId, taskId)
  // G1：子会话起来后声明式建 goal（create + disarm，不驱动续轮）；不 await，桥内部吞错。
  if (ctx.goalBridge !== undefined && typeof ctx.goalBridge.attach === 'function' && typeof goal === 'string' && goal.trim() !== '') {
    void Promise.resolve(ctx.goalBridge.attach(taskId, activation.childId, goal)).catch(error => ctx.onWarn(`dsh-orchestrator: 创建子会话目标失败：${errorText(error)}`))
  }
  return SpawnResultSchema.parse({ id: activation.childId, name: spec.label, sessionId: activation.childId, target: activation.childId })
}

// access 是尾部可选参数（新参数只追加不改位置：老调用方按位置传 readOnly/objective 不受影响）。
// options（第 9 参）：planApproved；planPhase（'workspace-write' | 'read-only'，只在 readOnly===true 时生效）；
//   messageId / attemptKey（同一逻辑投递的重放 → 只重试授予，不再投递）；coordinatorSession（0.36.0）。
const sendMessageTo = async (ctx: DispatchContext, target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: string | undefined, access: string | undefined, options: SendOptions = {}): Promise<unknown> => {
  const plan = planOfSend(readOnly, access, options)
  const opts = plan.options
  const coordinatorSession = opts.coordinatorSession !== '' && opts.coordinatorSession !== undefined ? opts.coordinatorSession : undefined
  const parentFor = (): AgentLike => ctx.requireAgent(coordinatorSession)
  if (plan.writable) guardArtifactProtection(ctx, taskId, () => ctx.childSessionOf(target) ?? parentFor().session, targetDir, access)
  // 0) 幂等：已有一条「同一次投递」的记录 → 只按运行期事实补授予并返回原 messageId，绝不二次 sendMessage。
  //    只读/计划未批准的任务在这里不授予（P0-3）：否则重放一次就能绕过「批准前不切可写」。
  if (opts.messageId !== undefined && opts.messageId !== '') {
    await ctx.writeGrant.replayGrant(target, { taskId, targetDir, readOnly, messageId: opts.messageId })
    return opts.messageId
  }
  if (opts.attemptKey !== undefined && opts.attemptKey !== '' && ctx.registry.sentCache.has(opts.attemptKey)) {
    const messageId = ctx.registry.sentCache.get(opts.attemptKey)
    await ctx.writeGrant.replayGrant(target, { taskId, targetDir, readOnly, messageId })
    return messageId
  }
  const parent = parentFor()
  // 1) 投递前 preflight：写域判定被拒 → 消息**不外发**（投递之后注册失败只能 warn，无法回滚）。
  if (plan.writable) {
    const denied = ctx.writeGrant.deniedChild(taskId, targetDir ?? parent.session?.header?.cwd, target)
    if (denied !== undefined) throw denied
  }
  // 2) 已批准计划任务：先关 plan mode / 释放 guard，再把「写入意图」登记成 switching（等 post-send 授予）。
  if (plan.planApproved) {
    try {
      if (ctx.registry.modes.get(target) === 'plan' || ctx.planMode.isApplied(target)) {
        const applied = ctx.planMode.apply(target, false)
        releasePlan(ctx, target)
        ctx.safeEvent('subagent.plan-mode.approved', { sessionId: target, detail: planModeDetail(applied) })
      }
      ctx.writeGrant.beginApproval(target, { targetDir: targetDir ?? parent.session?.header?.cwd ?? '', taskId })
    } catch (error) {
      ctx.onWarn(`dsh-orchestrator: 续派前关 plan mode 失败（不影响投递）：${errorText(error)}`)
    }
  }
  // 3) 只有 sendMessage 失败才算「未投递」。
  const raw = await ctx.subagents.sendMessage(parent, target, [{ type: 'text', text: message }], { signal: signal ?? new AbortController().signal })
  const messageId = normalizeMessageId(raw)
  // 4) post-send：消息已是事实。任何异常只 warn，绝不外抛（否则 action 层会把「已投递」当「失败」）。
  try {
    try { opts.onDelivered?.(messageId) } catch { /* 标记回调失败不影响已投递 */ }
    ctx.safeEvent('task.message.sent', { taskId, sessionId: target, detail: { targetDir: targetDir ?? null } })
    if (opts.attemptKey !== undefined && opts.attemptKey !== '' && messageId !== undefined) {
      ctx.registry.sentCache.set(opts.attemptKey, messageId)
      ctx.registry.trimSentCache()
    }
    if (plan.planApproved) ctx.writeGrant.setApprovalMessageId(target, messageId)
    // 续派后幂等补一次沙箱；计划已批准走 post-send 授予，这里不再补模式。
    if (plan.mode !== 'plan-approved') ctx.ensureModeReady(target, sandboxOf(plan))
    if (plan.writable) await applyPostSendGrant(ctx, target, targetDir, taskId, plan.planApproved)
    // G1：续派后目标文本可能变化 → edit（桥内部比较文本；agent 冷恢复晚出现时等一会儿）。
    if (ctx.goalBridge !== undefined && typeof ctx.goalBridge.update === 'function' && typeof objective === 'string' && objective.trim() !== '') {
      void Promise.resolve(ctx.goalBridge.update(taskId, target, objective)).catch(error => ctx.onWarn(`dsh-orchestrator: 更新子会话目标失败：${errorText(error)}`))
    }
  } catch (error) {
    ctx.onWarn(`dsh-orchestrator: 投递后记账/授予失败（不影响已投递）：${errorText(error)}`)
  }
  return messageId ?? raw
}

type SendArgs = [target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: string | undefined, access: string | undefined, options?: SendOptions]
type SendFn = (...args: SendArgs) => Promise<unknown>

const sendReliably = async (ctx: DispatchContext, sendFn: SendFn, ...args: SendArgs): Promise<unknown> => {
  const [target, message, signal, targetDir, taskId, readOnly, objective, access] = args
  let lastError: unknown
  for (let attempt = 0; attempt <= ctx.retryDelaysMs.length; attempt += 1) {
    // 已投递标记：由 send 在 `sendMessage` 成功的那一刻回调置位（投递是事实，之后任何异常都不许重发）。
    let delivered = false
    const attemptOptions = { ...SendOptionsSchema.parse(args[8] ?? {}), onDelivered: (): void => { delivered = true } }
    try {
      const sent = await sendFn(target, message, signal, targetDir, taskId, readOnly, objective, access, attemptOptions)
      delivered = true
      return sent
    } catch (error) {
      if (delivered) throw error
      lastError = error
      // 写域被拒是「等别人收尾」的确定结果，重试只会把拒绝文案糊成「投递失败」。
      if (errorCodeOf(error) === WRITE_DOMAIN_DENIED) throw error
      if (attempt < ctx.retryDelaysMs.length) {
        ctx.onWarn(`续派第 ${attempt + 1} 次投递失败：${errorMessage(error)}`)
        await sleep(ctx.retryDelaysMs[attempt] ?? 0)
      }
    }
  }
  const failure: Error & { code?: string } = new Error(`投递失败：${errorMessage(lastError)}`)
  const lastCode = recordOf(lastError)?.code
  if (typeof lastCode === 'string') failure.code = lastCode
  throw failure
}

/** 有本地 activation 直接 dispose（提前取消）；没有（重启后）走 interrupt。两种都释放可写根。 */
const stopChild = async (ctx: DispatchContext, target: string, taskId?: string, coordinatorSession?: string): Promise<unknown> => {
  try {
    const activation = ctx.registry.live.get(target)
    if (activation !== undefined) {
      await activation.dispose()
      ctx.registry.live.delete(target)
      return undefined
    }
    // rc.3：interrupt(target, authority)，authority 只认 { kind: 'ancestor' | 'user' }；工具层 stop 是用户动作。
    if (typeof ctx.subagents.interrupt === 'function') return ctx.subagents.interrupt(target, { kind: 'user' })
    // rc.1：interruptByParent(childId, parentSessionId, mode)。停止是清理动作：创建者没打开时不能因此失败。
    let parentId: string | undefined
    try { parentId = ctx.parentSessionId(coordinatorSession) } catch { parentId = ctx.parentSessionId() }
    return ctx.subagents.interruptByParent(target, parentId, 'continuable')
  } finally {
    ctx.writeGrant.release(target)
    releasePlan(ctx, target)
    // 幂等缓存按 taskId 段清（stop 拿得到 taskId；releaseWritableRoots 只有 session，靠容量上限兜底）。
    ctx.registry.clearSentCacheFor(taskId)
    // G1：停止 = 放弃该目标，清掉平台 goal（不留下「active」误导后续续派/面板）。
    if (ctx.goalBridge !== undefined && typeof ctx.goalBridge.clear === 'function') {
      void Promise.resolve(ctx.goalBridge.clear(taskId, target)).catch(error => ctx.onWarn(`dsh-orchestrator: 清除子会话目标失败：${errorText(error)}`))
    }
  }
}

const freezeWork = (ctx: DispatchContext, target: string): { ok: boolean } => {
  const session = ctx.childSessionOf(target)
  if (!session || typeof session.append !== 'function') return { ok: false }
  ctx.writeGrant.release(target)
  try {
    session.append('sandbox/mode', { mode: 'read-only' })
    return { ok: true }
  } catch { return { ok: false } }
}

export function createSubagentDispatcher(options: DispatcherOptions) {
  const parsed = DispatcherOptionsSchema.parse(options)
  const {
    subagents, agent, getAgent, agentById, provider, workerPreset, retryDelaysMs, onWarn, onEvent, agents, sessions,
    sandboxPolicy, onSessionCreated, onAgentCreated, sessionWaitMs, goalBridge, writableRootJudge, artifactDirectoryOf,
    artifactProtectionJudge, rolePresetOf,
  } = parsed
  const parentOptions: ParentResolverOptions = { agent, getAgent, agentById, agents, subagents }
  const { requireAgent, parentSessionId, listChildren } = createParentResolver(parentOptions)
  const { validateWorker } = createWorkerGuard({ subagents, provider, llm: parsed.llm })
  const registry = createChildRegistry()
  /** 审计事件出口：任何阶段都不能让事件消费方把投递/授予带崩。 */
  const safeEvent = (event: string, fields: EventFields): void => {
    try { onEvent(event, AgentEventSchema.parse(fields)) } catch { /* 审计事件失败不能外溢 */ }
  }
  const sandbox = createSandboxControl({ registry, agents, sessions, sandboxPolicy, onSessionCreated, sessionWaitMs, onWarn, onEvent })
  const planMode = createPlanModeControl({ childAgentOf: sandbox.childAgentOf, onWarn })
  const writeGrant = createWriteGrant({
    childSessionOf: sandbox.childSessionOf, resolveChildSession: sandbox.resolveChildSession, ensureSandboxMode: sandbox.ensureSandboxMode,
    sandboxPolicyOf: sandbox.sandboxPolicyOf, artifactProtectionJudge, artifactDirectoryOf, writableRootJudge, sameDirectory, safeEvent, onWarn,
  })
  const { track } = createActivationTracker({ registry, planMode, onEvent })
  const ctx: DispatchContext = {
    subagents, provider, workerPreset, retryDelaysMs, onWarn, safeEvent, goalBridge, artifactProtectionJudge, registry, planMode, writeGrant,
    requireAgent, parentSessionId, listChildren, validateWorker, childSessionOf: sandbox.childSessionOf,
    ensureSandboxMode: sandbox.ensureSandboxMode, sandboxModeFor: sandbox.sandboxModeFor, ensureModeReady: sandbox.ensureModeReady,
    track, slugify: createSlugify(), rolePresetOf,
  }
  if (onAgentCreated !== undefined) subscribeAgentCreated(ctx, onAgentCreated)
  const api = {
    slug: (title: unknown): string => ctx.slugify(title),
    spawn: (rawOptions: SpawnOptions = {}): Promise<SpawnResult> => spawnChild(ctx, rawOptions),
    send: (...args: SendArgs): Promise<unknown> => sendMessageTo(ctx, ...args),
    sendReliable: (...args: SendArgs): Promise<unknown> => sendReliably(ctx, api.send, ...args),
    retryPlanGrant: (target: string, input: RetryPlanGrantInput = {}): PlanWriteInfo => writeGrant.retryPlanGrant(target, input),
    freezeWork: (target: string): { ok: boolean } => freezeWork(ctx, target),
    /** 计划写入意图的只读快照（task_detail/诊断）。 */
    planWriteInfo: (target: string): PlanWriteInfo => writeGrant.planWriteInfo(target),
    stop: (target: string, taskId?: string, coordinatorSession?: string): Promise<unknown> => stopChild(ctx, target, taskId, coordinatorSession),
    /** 任务进入终态（done/cancelled/orphaned/failed）时由上层调用，释放该会话的可写根。 */
    releaseWritableRoots(target: string): void { writeGrant.release(target); releasePlan(ctx, target) },
    /** 子会话目录：0.36.0 起可按协调者会话取（对账要按名单并集）。 */
    catalog: async (coordinatorSessionId?: string): Promise<unknown[]> => listChildren(parentSessionId(coordinatorSessionId)),
    has: (target: string): boolean => registry.live.has(target),
    /** 角色预设通道：把注入的解析器透给队列（没注入就是 undefined，队列不传 agentPreset）。 */
    rolePresetOf: (task: unknown): string | undefined => rolePresetOf?.(task),
  }
  return api
}

export type Dispatcher = ReturnType<typeof createSubagentDispatcher>

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  return createSubagentDispatcher(options)
}

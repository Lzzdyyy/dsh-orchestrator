import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, listTasks, recentMessages, transition as transitionUnchecked, setPlanState, setTaskPlanPath, setTaskLastMessage, setTaskWorktree } from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { loadPreferences, renderPreferenceBlock } from '../../src/preferences.ts'
import { GLOBAL_PROJECT, searchMemories, projectKeyOf } from '../../src/memory.ts'
import { createTools } from '../../src/tools.ts'
import type { ToolDepsInput } from '../../src/tools/deps.ts'
import type { ToolDefinition, ToolAgent, ToolExecContext } from '../../src/tool-kit.ts'
import type { Dispatcher } from '../../src/dispatch.ts'
import type { SubagentsService } from '../../src/dispatch/parent.ts'
import { createSettlementReporter } from '../../src/settlement.ts'
import { createNotifier } from '../../src/notify.ts'
import type { NotifyItem } from '../../src/notify.ts'
import { DELIVERED_HINT } from '../../src/copy.ts'
import { CLOSE_REASONS, closeDelivered } from '../../src/delivered.ts'
import { createQueue } from '../../src/queue.ts'
import { createSubagentDispatcher } from '../../src/dispatch.ts'
import type { ActivationSpec } from '../../src/dispatch.ts'
import type { WorkerPin } from '../../src/worker-authorizer.ts'
import { WRITE_DOMAIN_DENIED } from '../../src/action-errors.ts'
import { readAllowedRoutes, workerRouteAllowed } from '../../src/worker-authorizer.ts'
import { completeRoleTable } from '../../src/builtin-roles.ts'
import { captureLastMessage } from '../../src/last-message.ts'
import { resolveMessageBody } from '../../src/message-body.ts'
import { createBodySource } from '../../src/session-body.ts'
import { asConfig, asDispatcher, tempDir, sampleBrief, markDone, canSpawnWithPipes, PIPE_SPAWN_SKIP_REASON, endReportedTurn, settledOf } from '../helpers.ts'

/** 账本写读的测试封装：断言写入成功，避免每处都判 undefined。 */
const createTask = (db: DatabaseSync, options?: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

type Call = [string, ...unknown[]]
interface SpawnOptionsFake {
  name?: string
  prompt?: string
  signal?: AbortSignal
  cwd?: string
  readOnly?: boolean
}
interface FakeDispatcher {
  calls: Call[]
  grantReleases: unknown[]
  readonly spawned: number
  release: (count?: number) => void
  releaseWritableRoots: (target: unknown) => void
  freezeWork: () => { ok: boolean }
  slug: (title: unknown) => string
  spawn: (options?: SpawnOptionsFake) => Promise<{ id: string, name: string, sessionId: string, target: string }>
  send: (target: string, message: string) => Promise<void>
  sendReliable: (target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective?: unknown, access?: unknown, options?: Record<string, unknown>) => Promise<{ messageId: string }>
  stop: (target: string) => Promise<void>
}
interface FakeDispatcherOptions {
  failSpawn?: boolean
  failSend?: boolean
  limit?: number
}

function fakeDispatcher({ failSpawn = false, failSend = false, limit = Infinity }: FakeDispatcherOptions = {}): FakeDispatcher {
  let counter = 0
  let spawned = 0
  const calls: Call[] = []
  const grantReleases: unknown[] = []
  return {
    calls,
    grantReleases,
    get spawned() { return spawned },
    release(count = 1) { spawned = Math.max(0, spawned - count) },
    releaseWritableRoots(target) { grantReleases.push(target) },
    freezeWork() { return { ok: true } },
    slug(title) { counter += 1; return `task-${counter}` },
    async spawn({ name, prompt, signal, cwd, readOnly }: SpawnOptionsFake = {}) {
      calls.push(['spawn', name, prompt, signal, cwd, readOnly])
      if (failSpawn) throw new Error('子会话创建失败')
      if (spawned >= limit) {
        const error: Error & { code?: string } = new Error('subagent limit reached (active child limit)')
        error.code = 'ACTIVATION_LIMIT_REACHED'
        throw error
      }
      spawned += 1
      counter += 1
      return { id: `s-${counter}`, name: name ?? `w-${counter}`, sessionId: `s-${counter}`, target: `s-${counter}` }
    },
    async send(target, message) { calls.push(['send', target, message]) },
    async sendReliable(target, message, signal, targetDir, taskId, readOnly) {
      calls.push(['sendReliable', target, message, signal, targetDir, taskId, readOnly])
      if (failSend) throw new Error('投递超时')
      return { messageId: 'm-1' }
    },
    async stop(target) { calls.push(['stop', target]) },
  }
}

interface PushedItem extends NotifyItem {
  readOnly?: boolean
  answeredFollowup?: boolean
  signal?: string
  taskId?: string
  artifacts?: unknown[]
  [key: string]: unknown
}
interface FakeNotifier {
  pushed: PushedItem[]
  push: (item: PushedItem) => void
}

function fakeNotifier(): FakeNotifier {
  const pushed: PushedItem[] = []
  return { pushed, push(item) { pushed.push(item) } }
}

/** notifier 的最近一条推送（用例通常只关心最后一条）。 */
const lastPushed = (notifier: FakeNotifier): PushedItem => {
  const item = notifier.pushed.at(-1)
  assert.ok(item, 'notifier 应至少有一条推送')
  return item
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

/** `task.artifact_stage.files` 的测试视图（运行时是对象数组，字段按需收窄）。 */
const stageFilesOf = (task: Task): Array<Record<string, unknown>> => {
  const files = recordOf(task.artifact_stage).files
  return Array.isArray(files) ? files.map(file => recordOf(file)) : []
}

/** 派发层只用 startActivation/getProvider 的最小 subagents 服务。 */
const subagentsFake = (
  startActivation: SubagentsService['startActivation'],
  getProvider?: SubagentsService['getProvider'],
): SubagentsService => ({
  startActivation,
  async sendMessage(): Promise<unknown> { return 'msg' },
  async interruptByParent(): Promise<void> {},
  async listChildren(): Promise<unknown[]> { return [] },
  ...(getProvider === undefined ? {} : { getProvider }),
})

/** 工具调用的执行上下文：账本里的 session_id 是 `string | null`，工具面按 `string | undefined` 读。 */
const agentOf = (id: string | null | undefined, extra: { session?: ToolAgent['session'] } = {}): ToolExecContext => ({
  agent: { id: id ?? undefined, ...extra },
})

/** `.find()`/`.at()` 的结果断言存在（测试里「查不到」本身就是失败）。 */
const foundOf = <T>(value: T | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** node:sqlite 的 `.get()` 结果是 `unknown`：测试里按已知列形状读取。 */
const rowOf = <T>(value: unknown): T => value as T

type LogEvent = [string, Record<string, unknown>]
/** logger 的落库形态：只把 detail 当对象读（与 detailOf 同口径）。 */
interface LoggedEvent {
  event: string
  fields: { detail: Record<string, unknown> }
}
const detailOf = (fields: Record<string, unknown> | undefined): Record<string, unknown> => {
  const detail = fields?.detail
  return detail !== null && typeof detail === 'object' ? detail as Record<string, unknown> : {}
}

interface SetupOptions {
  failSpawn?: boolean
  failSend?: boolean
  limit?: number
  dispatcher?: FakeDispatcher | Dispatcher
  config?: Partial<import('../../src/config.ts').ConfigShape>
  coordinatorStatus?: ToolDepsInput['coordinatorStatus']
  workspaces?: ToolDepsInput['workspaces']
  defaultCwd?: ToolDepsInput['defaultCwd']
  sessionQuery?: ToolDepsInput['sessionQuery']
  sessions?: ToolDepsInput['sessions']
  bodySource?: ToolDepsInput['bodySource']
  workspaceChanges?: Parameters<typeof endReportedTurn>[1]['workspaceChanges']
  logger?: ToolDepsInput['logger']
  goalBridge?: ToolDepsInput['goalBridge']
  cleanupWorktree?: ToolDepsInput['cleanupWorktree']
  stateDir?: ToolDepsInput['stateDir']
  teamBoard?: ToolDepsInput['teamBoard']
  roles?: ToolDepsInput['roles']
  llm?: ToolDepsInput['llm']
  runAcceptance?: ToolDepsInput['runAcceptance']
}

type StringTool = Omit<ToolDefinition, 'execute'> & {
  execute: (args?: object, exec?: ToolExecContext) => Promise<string>
}
type ToolsByName = Record<string, StringTool>

async function setup(options: SetupOptions = {}) {
  const db = await openLedger(tempDir())
  const dispatcher = (options.dispatcher ?? fakeDispatcher(options)) as FakeDispatcher
  const notifier = fakeNotifier()
  const config = asConfig({ staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', sameDirGuard: 'off', ...(options.config ?? {}) })
  const queue = createQueue({ db, dispatcher: asDispatcher(dispatcher), config })
  const tools: ToolsByName = Object.fromEntries(createTools({
    db,
    dispatcher: asDispatcher(dispatcher),
    queue,
    notifier,
    config,
    coordinatorStatus: options.coordinatorStatus ?? (() => ({ id: 's-1', live: true })),
    workspaces: options.workspaces,
    defaultCwd: options.defaultCwd ?? tempDir(),
    sessionQuery: options.sessionQuery,
    sessions: options.sessions,
    // P1：正文读取器（include=full 冷读宿主会话日志）；不传 = 一切按摘要降级。
    bodySource: options.bodySource,
    workspaceChanges: options.workspaceChanges,
    logger: options.logger,
    goalBridge: options.goalBridge,
    cleanupWorktree: options.cleanupWorktree,
    stateDir: options.stateDir,
    // P2-4（D6）：官方 Team 板关联（不传 = 未装配，task_create.teamTaskId 会明确拒绝）。
    teamBoard: options.teamBoard,
    // 角色表运行时视图（index.js 传生效表；不传则 task_create 按 config.roles 解析）。
    ...(options.roles === undefined ? {} : { roles: options.roles }),
    ...(options.llm === undefined ? {} : { llm: options.llm }),
    // P0-1 用例注入验收执行器（避免依赖沙箱里的 spawn 能力）。
    ...(options.runAcceptance === undefined ? {} : { runAcceptance: options.runAcceptance }),
  }).map((tool): [string, StringTool] => [tool.name, tool as StringTool]))
  const executeReport = tools.task_report.execute
  tools.task_report.execute = async (args, exec) => {
    const record = recordOf(args)
    const result = await executeReport(args, exec)
    const task = listTasks(db).find(t => t.id === record.task_id || t.ref === record.task_id)
    if (task?.delivery_pending) await endReportedTurn(db, {
      taskId: task.id, notifier, dispatcher, queue,
      workspaceChanges: options.workspaceChanges,
      session: exec?.agent?.session,
      sender: exec?.agent,
      mainDir: typeof options.defaultCwd === 'function' ? options.defaultCwd() : options.defaultCwd,
    })
    return result
  }
  return { db, dispatcher: dispatcher as FakeDispatcher, queue, notifier, tools }
}

// 主会话工具默认以主会话身份调用；task_report 归子会话，保持调用方身份。
const MAIN_TOOLS = new Set([
  'task_create', 'task_list', 'task_status', 'task_message', 'context', 'memory_note', 'read_workspace',
])

const call = (tools: ToolsByName, name: string, args?: object, exec?: ToolExecContext): Promise<string> => {
  const resolved: ToolExecContext | undefined = MAIN_TOOLS.has(name) ? { agent: { id: 's-1' }, ...(exec ?? {}) } : exec
  return tools[name].execute(args, resolved)
}

test('native worker pins survive the ledger, authorize from the session event, and fail closed before activation', async () => {
  const specs: ActivationSpec[] = []
  const backend = { capabilities: { agentOptions: true } }
  // 协调者会话：宿主写下的授权事件 + 父路由（读法与 src/session-events.js 同口径）。
  const policyEvent = {
    type: 'subagent/model-selection-policy',
    data: { allowedModels: [{ provider: 'fixture', model: 'a' }, { provider: 'fixture', model: 'b' }] },
  }
  const parent = {
    id: 's-1',
    options: { provider: 'fixture', model: 'a' },
    session: {
      id: 's-1',
      header: {},
      requestHeader: () => ({ config: { provider: 'fixture', model: 'a' } }),
      ownEvents: () => [policyEvent],
    },
  }
  let loseRoute = false
  let stall: ((pin?: unknown) => Promise<unknown>) | undefined
  const registry = {
    async resolveCallConfig(pin: WorkerPin) {
      if (stall) await stall(pin)
      if (loseRoute || pin.reasoningEffort === 'invalid') throw new Error('private adapter error')
      return pin
    },
  }
  const dispatcher = createSubagentDispatcher({
    agentById: () => parent,
    llm: () => registry,
    subagents: subagentsFake(async (spec: ActivationSpec) => {
      specs.push(spec)
      if (spec.agentOptions?.model === 'b') throw new Error("reading 'request'")
      return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose() {} }
    }, () => backend),
  })
  const { db, tools, queue } = await setup({ dispatcher })
  try {
    const pin = { provider: 'fixture', model: 'a', reasoningEffort: 'low' }
    const create = (title: string, worker?: Record<string, unknown> | null) =>
      tools.task_create.execute(sampleBrief({ title, worker, sandbox: 'readonly' }), { agent: parent })
    await create('unrouted')
    await create('first', pin)
    await create('second', { provider: 'fixture', model: 'b' })
    assert.deepEqual(specs.map(spec => spec.agentOptions), [undefined, pin, { provider: 'fixture', model: 'b' }])
    assert.ok(specs.every(spec => !Object.hasOwn(spec, 'request')))
    const rows = () => listTasks(db)
    assert.deepEqual(foundOf(rows().find(task => task.title === 'first')).brief.worker, pin)
    assert.match(String(foundOf(rows().find(task => task.title === 'second')).error), /WORKER_START_FAILED/)
    // 形状校验只有派发期一处（创建期不再预校验）：未知键 / 空白 model / 缺 model 照常建任务，
    // 派发期拦成 INVALID_WORKER —— 回执仍是同一次 task_create 的失败文本，台账多一条 failed。
    const invalidWorkers: Array<[string, Record<string, unknown>]> = [
      ['unknown option', { ...pin, access: 'full' }],
      ['blank model', { provider: 'fixture', model: ' ' }],
      ['missing model', { provider: 'fixture' }],
    ]
    for (const [title, bad] of invalidWorkers) {
      assert.match(await create(title, bad), /INVALID_WORKER/)
      assert.equal(foundOf(rows().find(task => task.title === title)).status, 'failed')
      assert.match(String(foundOf(rows().find(task => task.title === title)).error), /INVALID_WORKER/)
    }
    // 显式 null 与「没传」不同：照样建任务，派发期 INVALID_WORKER（?? 会把它吞成没传）。
    assert.match(await create('null worker', null), /INVALID_WORKER/)
    assert.equal(foundOf(rows().find(task => task.title === 'null worker')).status, 'failed')
    assert.match(String(foundOf(rows().find(task => task.title === 'null worker')).error), /INVALID_WORKER/)
    // 三次都止步于派发期校验：一个子会话都没起。
    assert.equal(specs.length, 3)
    // 授权与路由留在派发期：创建成功、派发失败。
    await create('unknown effort', { ...pin, reasoningEffort: 'invalid' })
    assert.match(String(foundOf(rows().find(task => task.title === 'unknown effort')).error), /WORKER_ROUTE_UNAVAILABLE/)
    await create('outside allowlist', { provider: 'fixture', model: 'outside' })
    assert.match(String(foundOf(rows().find(task => task.title === 'outside allowlist')).error), /WORKER_NOT_AUTHORIZED/)
    assert.equal(rows().length, 9)

    // 纯函数层：事件读取与授权判定的三条语义（无策略 = 只允许父路由）。
    assert.equal(readAllowedRoutes(parent.session).kind, 'present')
    assert.equal(readAllowedRoutes({ id: 'fresh', ownEvents: () => [] }).kind, 'none')
    assert.equal(readAllowedRoutes({ id: 'broken' }).kind, 'unreadable')
    assert.equal(workerRouteAllowed(undefined, { provider: 'fixture', model: 'a' }, { provider: 'fixture', model: 'a' }), true)
    assert.equal(workerRouteAllowed(undefined, { provider: 'fixture', model: 'a' }, { provider: 'fixture', model: 'b' }), false)
    assert.equal(workerRouteAllowed([{ provider: 'x', model: 'y' }], { provider: 'fixture', model: 'a' }, { provider: 'x', model: 'y' }), true)

    loseRoute = true
    const stale = createTask(db, { brief: sampleBrief({ title: 'stale', worker: pin }), coordinatorSession: parent.id })
    await queue.enqueueAndPump(stale.id)
    assert.match(String(getTask(db, stale.id).error), /WORKER_ROUTE_UNAVAILABLE/)
    assert.equal(specs.length, 3)

    loseRoute = false
    const stopping = createTask(db, { brief: sampleBrief({ title: 'stopping', worker: pin }), coordinatorSession: parent.id })
    let reached: () => void = () => {}
    let release: () => void = () => {}
    const entered = new Promise<void>(resolve => { reached = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    stall = () => { reached(); return pending }
    const pumping = queue.enqueueAndPump(stopping.id)
    await entered
    transition(db, stopping.id, 'cancelled')
    release()
    await pumping
    assert.equal(getTask(db, stopping.id).status, 'cancelled')
    assert.equal(specs.length, 3)
  } finally {
    queue.stop()
    db.close()
  }
})

test('task_create.role：角色快照进 brief（职责 + 默认路由），未知角色拒建不落库', async () => {
  const roles = JSON.stringify([
    { id: 'review', name: '代码审查', responsibility: '只找缺陷', worker: { provider: 'fixture', model: 'a' } },
    { id: 'arch', responsibility: '只做架构' },
  ])
  const { db, tools } = await setup({ config: { roles } })
  // 角色钉了路由 → 创建期就要过本会话授权（早拒，不建注定 failed 的任务）：给一份含 fixture/a 的冻结策略。
  const agent = {
    id: 's-1',
    session: {
      id: 's-1',
      requestHeader: () => ({ config: { provider: 'fixture', model: 'a' } }),
      ownEvents: () => [{
        type: 'subagent/model-selection-policy',
        data: { allowedModels: [{ provider: 'fixture', model: 'a' }, { provider: 'fixture', model: 'b' }] },
      }],
    },
  }
  try {
    await call(tools, 'task_create', sampleBrief({ title: '命中', role: 'review' }), { agent })
    const hit = foundOf(listTasks(db).find(task => task.title === '命中'))
    assert.deepEqual(hit.brief.role, {
      id: 'review', name: '代码审查', responsibility: '只找缺陷', worker: { provider: 'fixture', model: 'a' },
    })
    // role + worker 同给：职责来自角色、路由来自显式 worker。
    await call(tools, 'task_create', sampleBrief({ title: '覆盖', role: 'arch', worker: { provider: 'fixture', model: 'b' } }), { agent })
    const overridden = foundOf(listTasks(db).find(task => task.title === '覆盖'))
    assert.equal(recordOf(recordOf(overridden.brief.worker)).provider, 'fixture')
    assert.equal('worker' in recordOf(overridden.brief.role), false)
    // 未知角色：可读报错 + 候选 id，台账不多一条。
    const before = listTasks(db).length
    const text = await call(tools, 'task_create', sampleBrief({ title: '未知', role: 'nope' }), { agent })
    assert.match(text, /未知专家角色/)
    assert.match(text, /可用：review、arch/)
    assert.equal(listTasks(db).length, before)
  } finally {
    db.close()
  }
})

test('专家角色默认路由：走同一条授权链（越界/不可兑现照旧失败），显式 worker 覆盖', async () => {
  const specs: ActivationSpec[] = []
  const backend = { capabilities: { agentOptions: true } }
  const policyEvent = {
    type: 'subagent/model-selection-policy',
    data: { allowedModels: [{ provider: 'fixture', model: 'a' }, { provider: 'fixture', model: 'b' }] },
  }
  const parent = {
    id: 's-1',
    options: { provider: 'fixture', model: 'a' },
    session: {
      id: 's-1',
      header: {},
      requestHeader: () => ({ config: { provider: 'fixture', model: 'a' } }),
      ownEvents: () => [policyEvent],
    },
  }
  const registry = {
    async resolveCallConfig(pin: WorkerPin) {
      if (pin.reasoningEffort === 'invalid') throw new Error('private adapter error')
      return pin
    },
  }
  const dispatcher = createSubagentDispatcher({
    agentById: () => parent,
    llm: () => registry,
    subagents: subagentsFake(async (spec: ActivationSpec) => {
      specs.push(spec)
      return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose() {} }
    }, () => backend),
  })
  const roles = JSON.stringify([
    { id: 'review', name: '代码审查', responsibility: '只找缺陷', worker: { provider: 'fixture', model: 'a', reasoningEffort: 'low' } },
    { id: 'arch', responsibility: '只做架构', worker: { provider: 'fixture', model: 'b' } },
    { id: 'outside', responsibility: '白名单外', worker: { provider: 'fixture', model: 'outside' } },
    { id: 'bad-effort', responsibility: '不可兑现', worker: { provider: 'fixture', model: 'a', reasoningEffort: 'invalid' } },
  ])
  const { db, tools, queue } = await setup({ dispatcher, config: { roles } })
  try {
    const create = (title: string, args: Record<string, unknown>) => tools.task_create.execute(
      sampleBrief({ title, sandbox: 'readonly', ...args }), { agent: parent },
    )
    await create('plain', {})
    await create('role review', { role: 'review' })
    await create('role arch', { role: 'arch' })
    await create('role + worker', { role: 'review', worker: { provider: 'fixture', model: 'b' } })
    // 不 pin 回归：无 role 无 worker 仍是 undefined（不因角色库退化成 {} 或父路由）。
    assert.deepEqual(specs.map(spec => spec.agentOptions), [
      undefined,
      { provider: 'fixture', model: 'a', reasoningEffort: 'low' },
      { provider: 'fixture', model: 'b' },
      { provider: 'fixture', model: 'b' },
    ])
    // 角色默认路由同样过授权链：白名单外 → **创建期早拒**（不建注定 failed 的任务）；
    // effort 不可兑现（白名单内）→ 仍在派发期失败，不 spawn。
    await create('role outside', { role: 'outside' })
    assert.equal(listTasks(db).some(task => task.title === 'role outside'), false, '白名单外的角色路由不建任务')
    await create('role bad effort', { role: 'bad-effort' })
    assert.match(String(foundOf(listTasks(db).find(task => task.title === 'role bad effort')).error), /WORKER_ROUTE_UNAVAILABLE/)
    assert.equal(specs.length, 4)
  } finally {
    queue.stop()
    db.close()
  }
})

test('内置角色默认路由：动态继承协调者当前 provider/model 与偏好 effort（不是启动时冻结的默认值）', async () => {
  const specs: ActivationSpec[] = []
  const backend = { capabilities: { agentOptions: true } }
  const policyEvent = {
    type: 'subagent/model-selection-policy',
    data: { allowedModels: [{ provider: 'fixture', model: 'a' }, { provider: 'fixture', model: 'b' }] },
  }
  const parent = {
    id: 's-1',
    options: { provider: 'fixture', model: 'a' },
    session: {
      id: 's-1',
      header: {},
      requestHeader: () => ({ config: { provider: 'fixture', model: 'a' } }),
      ownEvents: () => [policyEvent],
    },
  }
  const registry = { async resolveCallConfig(pin: WorkerPin) { return pin } }
  const dispatcher = createSubagentDispatcher({
    agentById: () => parent,
    llm: () => registry,
    subagents: subagentsFake(async (spec: ActivationSpec) => {
      specs.push(spec)
      return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose() {} }
    }, () => backend),
  })
  // 宿主目录：该模型只支持 low / high（内置 plan 的偏好序列 high → max → medium → low 取 high）。
  const llm = { async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } } } }
  const { db, tools, queue } = await setup({
    dispatcher,
    roles: () => completeRoleTable([]),
    llm: () => llm,
  })
  try {
    const create = (title: string, args: Record<string, unknown>) => tools.task_create.execute(sampleBrief({ title, sandbox: 'readonly', ...args }), { agent: parent })
    // 内置 plan 角色自带 gate:"plan" 默认（阶段 2）；这条用例只测默认路由，显式 gate:"none" 保持普通只读任务。
    await create('内置计划', { role: 'plan', gate: 'none' })
    assert.deepEqual(foundOf(specs.at(-1)).agentOptions, { provider: 'fixture', model: 'a', reasoningEffort: 'high' },
      '没钉路由的内置角色继承协调者当前路由 + 偏好 effort')
    const task = foundOf(listTasks(db).find(row => row.title === '内置计划'))
    assert.equal(recordOf(task.brief.role).id, 'plan')
    assert.deepEqual(recordOf(task.brief.role).worker, { provider: 'fixture', model: 'a', reasoningEffort: 'high' },
      '解析出的路由快照进 brief（配置后来改不影响存量任务）')

    // 协调者换路由后同一角色跟着换（不是启动时冻结的默认值）；实现类角色的偏好序列是 medium → high → low → max。
    parent.session.requestHeader = () => ({ config: { provider: 'fixture', model: 'b' } })
    await create('内置实现', { role: 'implement' })
    assert.deepEqual(foundOf(specs.at(-1)).agentOptions, { provider: 'fixture', model: 'b', reasoningEffort: 'high' },
      '继承协调者**当前**路由；implement 的偏好序列（medium → high → low → max）命中 high')
  } finally {
    queue.stop()
    db.close()
  }
})

test('注册 14 个工具（P1-B 15 → 10，0.32.0 +capability_pack，0.52.0 +model_routes，+role_manage，遗忘并入 memory_note），schema 对象根、无 minimum/maximum、有 output.schema/render', async () => {
  const { db, tools } = await setup()
  assert.equal(Object.keys(tools).length, 14)
  assert.deepEqual(Object.keys(tools).sort(),
    ['artifact_save', 'capability_pack', 'context', 'memory_note', 'model_routes', 'plan_save', 'read_workspace', 'role_manage', 'task_create', 'task_detail', 'task_list', 'task_message', 'task_report', 'task_status'])
  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      assert.notEqual(key, 'minimum', `${path}.${key} 不应出现`)
      assert.notEqual(key, 'maximum', `${path}.${key} 不应出现`)
      walk(child, `${path}.${key}`)
    }
  }
  for (const tool of Object.values(tools)) {
    assert.equal(tool.parameters.type, 'object', `${tool.name} 根 schema 必须是 object`)
    assert.equal(typeof tool.output?.schema, 'object')
    assert.equal(typeof tool.output?.render, 'function')
    const rendered = tool.output.render({}, '结果')
    assert.deepEqual(rendered, [{ type: 'text', text: '结果' }])
    walk(tool.parameters, tool.name)
  }
  db.close()
})

test('模型 JSON Schema 不出现 required: true（provider 只认数组，布尔值会 400）', async () => {
  const { db, tools } = await setup()
  const bad: string[] = []
  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (key === 'required' && typeof child === 'boolean') bad.push(`${path}.${key}=${child}`)
      walk(child, `${path}.${key}`)
    }
  }
  for (const tool of Object.values(tools)) {
    walk(tool.parameters, tool.name)
    // 序列化后同样不能出现 "required":true（数组形式 "required":["path"] 允许）
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"required":\s*true/, `${tool.name} 的模型 schema 含布尔 required`)
  }
  assert.deepEqual(bad, [])
  // artifacts 的必填由运行时 normalizeArtifacts 兜底，schema 层不带 required。
  const artifactsSchema = foundOf(tools.task_report.parameters.properties.artifacts)
  const artifactsItems = foundOf(artifactsSchema.items)
  const artifactsProps = foundOf(artifactsItems.properties)
  assert.equal('required' in foundOf(artifactsProps.path), false)
  db.close()
})

test('task_create：正常创建、子会话 spawn、台账 running，prompt 是纯指引 brief', async () => {
  const { db, dispatcher, tools } = await setup()
  const signal = new AbortController().signal
  const text = await call(tools, 'task_create', sampleBrief({ title: 'A', goal: '目标A', user_verbatim: '原话' }), { signal })
  assert.match(text, /已派发/)
  const [task] = listTasks(db, { active: true })
  assert.equal(task.status, 'running')
  assert.equal(task.title, 'A')
  assert.ok(task.session_id)
  assert.ok(task.target)
  const spawn = foundOf(dispatcher.calls.find(call => call[0] === 'spawn'))
  assert.equal(spawn[1], 'task-1')
  // 派发是异步队列，用的是插件自有 signal，不能复用这次工具调用的 signal（回合结束会被 abort）。
  assert.ok(spawn[3] instanceof AbortSignal)
  assert.equal(spawn[3].aborted, false)
  // T1：提示词只有任务引用 + task_detail 指引，目标/验收/原话都不再内联。
  const prompt = String(spawn[2])
  assert.match(prompt, new RegExp(`【任务引用】${task.ref}`))
  assert.match(prompt, /task_detail/)
  assert.equal(prompt.includes('目标A'), false)
  // 指引里会提到「用户原话」这个字段名，但不会带正文（引用块才是内联正文）。
  assert.equal(prompt.includes('> 原话'), false)
  assert.equal(prompt.includes('【用户原话】'), false)
  assert.equal(prompt.includes('【目标】'), false)
  assert.equal(prompt.includes('"title"'), false)
  // 详情确实能从台账读到（子会话按指引现取）。
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task.session_id))
  assert.match(detail, /目标：目标A/)
  assert.match(detail, /【用户原话】\n> 原话/)
  db.close()
})

test('task_create：缺 acceptance 返回可读提示且不建任务、不 spawn', async () => {
  const { db, dispatcher, tools } = await setup()
  const text = await call(tools, 'task_create', sampleBrief({ title: 'A', goal: 'g', acceptance: undefined }))
  assert.match(text, /acceptance/)
  assert.equal(listTasks(db).length, 0)
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

test('task_create：group 必填——缺失/空白/非字符串都返回 group-required（含收到值），不建任务', async () => {
  const { db, dispatcher, tools } = await setup()
  for (const group of [undefined, '   ', 42, null]) {
    const text = await call(tools, 'task_create', sampleBrief({ title: 'A', goal: 'g', group }))
    assert.match(text, /缺少 group/, `group=${JSON.stringify(group)} 应被拒`)
    assert.match(text, /不可省略、不会自动生成/)
    assert.match(text, /收到的是 /)
  }
  assert.equal(listTasks(db).length, 0)
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

function seedTask(db: DatabaseSync, title: string, status: TaskStatus) {
  const task = createTask(db, { brief: sampleBrief({ title }), coordinatorSession: 's-1' })
  if (status !== 'pending') transition(db, task.id, 'running')
  if (status !== 'pending' && status !== 'running') transition(db, task.id, status)
  return task
}

test('额度只算 pending/running：8 个 waiting_user 不阻塞第 9 个 task_create', async () => {
  const { db, dispatcher, tools } = await setup()
  for (let i = 0; i < 8; i += 1) seedTask(db, `等待${i}`, 'waiting_user')
  const text = await call(tools, 'task_create', sampleBrief({ title: '新任务' }))
  assert.match(text, /已派发/)
  assert.equal(listTasks(db).length, 9)
  assert.ok(dispatcher.calls.some(call => call[0] === 'spawn'))
  const listed = await call(tools, 'task_list', {})
  assert.match(listed, /等待0/)
  db.close()
})

test('排队：容量满时任务进队列不报错，结算后自动补位', async () => {
  const { db, dispatcher, queue, tools } = await setup({ limit: 1 })
  const first = await call(tools, 'task_create', sampleBrief({ title: 'A' }))
  assert.match(first, /已派发/)
  const second = await call(tools, 'task_create', sampleBrief({ title: 'B' }))
  assert.match(second, /排队/)
  const tasks = Object.fromEntries(listTasks(db).map(task => [task.title, task]))
  assert.equal(tasks.A.status, 'running')
  assert.equal(tasks.B.status, 'pending')
  assert.notEqual(tasks.B.queued_at, null)

  // A 完成释放并发槽位后，队列补位派发 B
  dispatcher.release()
  markDone(db, tasks.A.id)
  await queue.pump()
  const resumed = getTask(db, tasks.B.id)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.queued_at, null)
  db.close()
})

test('排队：task_stop 移出队列，不再派发', async () => {
  const { db, dispatcher, queue, tools } = await setup({ limit: 1 })
  await call(tools, 'task_create', sampleBrief({ title: 'A' }))
  await call(tools, 'task_create', sampleBrief({ title: 'B' }))
  const queued = foundOf(listTasks(db).find(task => task.title === 'B'))
  const text = await call(tools, 'task_message', { action: 'stop', task_id: queued.id })
  assert.match(text, /排队/)
  assert.equal(getTask(db, queued.id).status, 'cancelled')
  assert.equal(queue.size(), 0)
  db.close()
})

test('排队：task_message 给排队提示，不写 messages、不改状态', async () => {
  const { db, tools } = await setup({ limit: 0 })
  await call(tools, 'task_create', sampleBrief({ title: 'A' }))
  const task = listTasks(db)[0]
  const before = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages').get()).n
  const text = await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  assert.match(text, /排队/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages').get()).n, before)
  assert.equal(getTask(db, task.id).status, 'pending')
  db.close()
})

test('并发 12 个 task_create：全部落库，各 spawn 一次', async () => {
  const { db, dispatcher, tools } = await setup()
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    call(tools, 'task_create', sampleBrief({ title: `并发${i}` }))))
  assert.equal(results.filter(text => /已派发/.test(text)).length, 12)
  assert.equal(listTasks(db).length, 12)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, 12)
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks WHERE session_id IS NULL').get()?.n, 0)
  db.close()
})

test('task_create 去重：活跃与等待态复用，终态可重建，并发同目标只建一条', async () => {
  const { db, dispatcher, tools } = await setup()
  const duplicateBrief = sampleBrief({ title: '甲', goal: '同一个活' })
  await call(tools, 'task_create', duplicateBrief)
  const duplicate = await call(tools, 'task_create', duplicateBrief)
  assert.match(duplicate, /已存在任务「.*（tk-[0-9a-z]{6}）/)
  assert.match(duplicate, /未重复创建/)
  assert.equal(listTasks(db).length, 1)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, 1)

  const task = listTasks(db)[0]
  transition(db, task.id, 'waiting_user')
  const waiting = await call(tools, 'task_create', duplicateBrief)
  assert.match(waiting, /已存在任务/)
  assert.match(waiting, /等你确认/)
  assert.equal(listTasks(db).length, 1)

  markDone(db, task.id)
  const recreated = await call(tools, 'task_create', duplicateBrief)
  assert.match(recreated, /已派发/)
  assert.equal(listTasks(db).length, 2)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, 2)

  const spawnsBefore = dispatcher.calls.filter(call => call[0] === 'spawn').length
  const results = await Promise.all(Array.from({ length: 12 }, () =>
    call(tools, 'task_create', sampleBrief({ title: '并发去重', goal: '并发' }))))
  assert.equal(results.filter(text => /已派发/.test(text)).length, 1)
  assert.equal(results.filter(text => /已存在任务/.test(text)).length, 11)
  assert.equal(listTasks(db).filter(item => item.title === '并发去重').length, 1)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, spawnsBefore + 1)
  db.close()
})

test('maxQueue 满时拒绝创建且不落库', async () => {
  const { db, tools } = await setup({ limit: 0, config: { maxQueue: 2 } })
  await call(tools, 'task_create', sampleBrief({ title: 'A' }))
  await call(tools, 'task_create', sampleBrief({ title: 'B' }))
  const text = await call(tools, 'task_create', sampleBrief({ title: 'C' }))
  assert.match(text, /队列已满/)
  assert.equal(listTasks(db).length, 2)
  db.close()
})

test('spawn 非容量失败标 failed，不留 pending 幽灵', async () => {
  const { db, tools } = await setup({ failSpawn: true })
  const text = await call(tools, 'task_create', sampleBrief({ title: 'A' }))
  assert.match(text, /任务协调失败：子会话创建失败/)
  const [task] = listTasks(db)
  assert.equal(task.status, 'failed')
  assert.match(String(task.error), /子会话创建失败/)
  assert.equal(listTasks(db, { active: true }).length, 0)
  db.close()
})

test('task_list：默认只列活跃、空表文案、全量与行格式', async () => {
  const { db, tools } = await setup()
  assert.equal(await call(tools, 'task_list', {}), '没有活跃任务。')
  assert.equal(await call(tools, 'task_list', { active: false }), '台账里还没有任何任务。')
  await call(tools, 'task_create', sampleBrief({ title: '甲', goal: '做甲' }))
  const b = await call(tools, 'task_create', sampleBrief({ title: '乙', goal: '做乙' }))
  const idB = foundOf(listTasks(db).find(task => task.title === '乙')).id
  await call(tools, 'task_message', { action: 'stop', task_id: idB })
  const activeText = await call(tools, 'task_list', {})
  assert.match(activeText, /甲/)
  assert.equal(activeText.includes('乙'), false)
  const allText = await call(tools, 'task_list', { active: false })
  assert.match(allText, /乙/)
  assert.match(allText, /进行中/)
  assert.match(allText, /已取消/)
  assert.match(allText, /子会话/)
  assert.match(b, /已派发/)
  db.close()
})

test('task_list：31 分钟无动静带 stale 标记，29 分钟不带', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '旧' }))
  const task = foundOf(listTasks(db).find(t => t.title === '旧'))
  const now = Date.now()
  db.prepare('UPDATE tasks SET last_event_at = ? WHERE id = ?').run(now - 31 * 60_000, task.id)
  assert.match(await call(tools, 'task_list', {}), /⚠ 已 31 分钟无动静/)
  db.prepare('UPDATE tasks SET last_event_at = ? WHERE id = ?').run(now - 29 * 60_000, task.id)
  assert.equal((await call(tools, 'task_list', {})).includes('⚠'), false)
  db.close()
})

test('task_status：详情、最近 3 条、不存在提示', async () => {
  const { db, tools } = await setup()
  const missing = await call(tools, 'task_status', { task_id: 't-nope' })
  assert.match(missing, /找不到这个任务引用/)
  assert.doesNotMatch(missing, /t-nope/)
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_status', { task_id: task.id })
  assert.match(text, /任务「.*（tk-[0-9a-z]{6}）/)
  assert.match(text, /进行中/)
  assert.match(text, /最近消息/)
  assert.match(text, /\[brief\]/)
  assert.doesNotMatch(text, /最近返回/, '还没有结算返回消息时不显示该区块')
  db.close()
})

// B1（P1）：结算落下的最新返回消息只有借条；task_status 默认给摘要，include=full 从宿主会话日志冷读。
test('task_status：返回子会话最新返回消息（台账只存借条），include=full 从宿主冷读', async () => {
  // 假宿主会话日志：assistant/message 的正文在 data.message.content（宿主 0.2.2-rc.5 形状）。
  // hostText 可变 + 时钟每次递增，保证读侧不走缓存（测试里每一步都换正文）。
  let hostText = ''
  let clock = 0
  const bodySource = createBodySource({
    sessions: () => ({
      get: (id: string) => (id === 'child-1'
        ? {
          snapshotEvents: () => [{
            seq: 0,
            time: 1,
            type: 'assistant/message',
            data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: hostText }] } },
          }],
        }
        : undefined),
    }),
    now: () => (clock += 10_000),
  })
  const { db, tools } = await setup({ bodySource })
  await call(tools, 'task_create', sampleBrief({ title: '带回执' }))
  const task = listTasks(db)[0]
  db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('child-1', task.id)

  hostText = '改完了：npm test 540/540 全绿。'
  const short = foundOf(captureLastMessage({ text: hostText, taskId: task.id, stopReason: 'completed' }) ?? undefined)
  setTaskLastMessage(db, task.id, short)
  assert.equal(short.stored, 'host')
  const shortText = await call(tools, 'task_status', { task_id: task.id })
  assert.match(shortText, /最近返回（结算 completed｜/)
  assert.match(shortText, /正文在子会话（宿主会话日志）/)
  assert.match(shortText, /改完了：npm test 540\/540 全绿。/)
  // include=full：宿主可读 → 给回全文（不出现降级说明）。
  const shortFull = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.ok(shortFull.includes(hostText))
  assert.ok(!shortFull.includes('正文不可读'))

  // 长正文：默认只给摘要（≤240 字，尾部 …），全文要 include=full。
  hostText = '细'.repeat(2_000)
  setTaskLastMessage(db, task.id, captureLastMessage({ text: hostText, taskId: task.id }))
  const preview = await call(tools, 'task_status', { task_id: task.id })
  assert.match(preview, /正文在子会话/)
  assert.ok(!preview.includes(hostText))
  const full = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.ok(full.includes(hostText))
  assert.ok(!full.includes('正文不可读'))

  // 宿主日志里没有可读正文（会话不在 live 表、也没有 sessionPersistence）→ 摘要 + 降级说明，不抛错。
  hostText = ''
  const missing = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.match(missing, /正文不可读：host-log-missing/)

  // 超 64KB：同样只存借条，宿主日志能读到就给全文。
  hostText = `结尾一行\n${'细'.repeat(25_000)}`
  const record = foundOf(captureLastMessage({ text: hostText, taskId: task.id, stopReason: 'max-tokens' }) ?? undefined)
  setTaskLastMessage(db, task.id, record)
  assert.equal(record.stored, 'host')
  assert.equal(record.path, undefined)
  const fileStatus = await call(tools, 'task_status', { task_id: task.id })
  assert.match(fileStatus, /结算 max-tokens/)
  assert.match(fileStatus, /正文在子会话/)
  assert.ok(!fileStatus.includes('全文存 reports 文件'))
  const fromHost = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.ok(fromHost.includes(hostText))
  assert.ok(!fromHost.includes('正文不可读'))
  db.close()
})

test('task_status include=full：宿主会话日志不可达时降级为摘要 + 读取原因', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '缺文件' }))
  const task = listTasks(db)[0]
  db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('child-gone', task.id)
  const record = foundOf(captureLastMessage({ text: '细'.repeat(25_000), taskId: task.id }) ?? undefined)
  setTaskLastMessage(db, task.id, record)
  const text = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.match(text, /正文不可读：host-log-missing/)
  assert.match(text, /以下只是摘要/)
  db.close()
})

test('task_status include=full：旧行自带正文（inline/file）不受影响', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '旧行' }))
  const task = listTasks(db)[0]
  // P1 之前的行：text / path 直接写在 last_message_json 里，没有 body 标记。
  const dir = tempDir()
  const path = join(dir, 'old.md')
  writeFileSync(path, '旧文件里的全文', 'utf8')
  setTaskLastMessage(db, task.id, { at: 1, stopReason: 'completed', source: 'lifecycle', bytes: 24, chars: 24, digest: 'abcd', summary: '摘要…', stored: 'file', path })
  const text = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.ok(text.includes('旧文件里的全文'))
  setTaskLastMessage(db, task.id, { at: 2, stopReason: 'completed', source: 'lifecycle', bytes: 6, chars: 6, digest: 'efgh', summary: '正文', stored: 'inline', text: '正文' })
  const inline = await call(tools, 'task_status', { task_id: task.id, include: 'full' })
  assert.match(inline, /内联存台账/)
  assert.ok(inline.includes('正文'))
  db.close()
})

// P6 / T6.2：task_status 产物区块 —— 错过通知时的兜底回流路径。口径必须与通知一致（风险 R17）：
// 只列 present 能接住的普通文件，目录 / 符号链接 / 已不存在只计数；带交付指令与条数。
test('task_status 产物区块：列可交付绝对路径 + 条数，目录/不存在只计数', async () => {
  const target = tempDir()
  const report = join(target, 'report.md')
  writeFileSync(report, '# ok', 'utf8')
  mkdirSync(join(target, 'dist'))
  const { db, tools } = await setup()
  await call(tools, 'task_create', { ...sampleBrief({ title: '带产物' }), target })
  const task = listTasks(db)[0]
  await call(tools, 'task_report', {
    task_id: task.id,
    status: 'done',
    summary: '完成',
    artifacts: [{ path: 'report.md', label: '报告' }, { path: 'dist' }, { path: 'missing.txt' }],
  }, agentOf(task.session_id))

  const text = await call(tools, 'task_status', { task_id: task.id })
  assert.match(text, /产物：共 2 条（可交付 2 条）/)
  assert.ok(text.includes('报告'))
  const stage = getTask(db, task.id).artifact_stage
  assert.ok(stage, '台账应有 artifact_stage')
  assert.equal(stage.complete, false)
  const stageFiles = recordOf(stage).files
  assert.ok(Array.isArray(stageFiles), 'artifact_stage.files 应是数组')
  const rejectedFiles = (Array.isArray(stageFiles) ? stageFiles : []).filter((f: unknown) => recordOf(f).status === 'rejected')
  assert.equal(rejectedFiles.length, 2)
  // 交付指令与通知同一句：插件已 stat 校验过，别让模型另找路径。
  assert.match(text, /交付：在你自己的回合里调用 present/)
  assert.match(text, /插件已 stat 校验存在且是普通文件，不要另找路径/)
  // 目录与不存在的路径不进交付清单（混进去会让整次 present 失败）。
  assert.equal(text.includes(`- ${join(target, 'dist')}`), false)
  assert.equal(text.includes(`- ${join(target, 'missing.txt')}`), false)
  db.close()
})

test('task_status 无产物不显示产物区块；产物被删后按现状重新判定', async () => {
  const target = tempDir()
  const report = join(target, 'a.md')
  writeFileSync(report, 'x', 'utf8')
  const { db, tools } = await setup()
  await call(tools, 'task_create', { ...sampleBrief({ title: '产物变化' }), target })
  const task = listTasks(db)[0]
  assert.doesNotMatch(await call(tools, 'task_status', { task_id: task.id }), /产物：/)

  await call(tools, 'task_report', {
    task_id: task.id, status: 'done', summary: '完成', artifacts: [{ path: 'a.md', label: '甲' }],
  }, agentOf(task.session_id))
  assert.match(await call(tools, 'task_status', { task_id: task.id }), /产物：共 2 条（可交付 2 条）/)

  // 台账里记着 exists:true，但交付判据是「现在还在不在」，所以删掉后按不存在计数、不给交付指令。
  unlinkSync(report)
  const after = await call(tools, 'task_status', { task_id: task.id })
  assert.match(after, /产物：共 2 条（可交付 2 条）/)
  assert.match(after, /调用 present/)
  db.close()
})

test('task_message：正常写 followup 并投递，attempts +1', async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const signal = new AbortController().signal
  const text = await call(tools, 'task_message', { task_id: task.id, message: '继续' }, { signal })
  assert.match(text, /已把消息追加/)
  const call2 = foundOf(dispatcher.calls.find(call => call[0] === 'sendReliable'))
  assert.equal(call2[2], '继续')
  assert.equal(call2[3], signal)
  assert.equal(getTask(db, task.id).attempts, 1)
  const kinds = db.prepare('SELECT kind FROM messages WHERE task_id = ? ORDER BY seq').all(task.id).map(row => row.kind)
  assert.deepEqual(kinds, ['brief', 'followup'])
  const metaRow = foundOf(db.prepare("SELECT meta_json FROM messages WHERE task_id = ? AND kind = 'followup'").get(task.id))
  const meta = JSON.parse(String(metaRow.meta_json))
  assert.equal(meta.delivery, 'delivered', '投递成功后 followup 标 delivered（详情抽屉显示已投递）')
  db.close()
})

test('task_message：投递在途时任务被超时巡检收成 done → 记审计事件，不把终态改回 running', async () => {
  const events: LogEvent[] = []
  const { db, dispatcher, tools } = await setup({ logger: { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } } })
  await call(tools, 'task_create', sampleBrief({ title: '竞态', target: tempDir() }))
  const task = listTasks(db)[0]
  // 追问「已交付待确认」的任务：投递在途时超时巡检把它收成 done（hold 之外的那条竞态）。
  transition(db, task.id, 'delivered')
  const deliver = dispatcher.sendReliable.bind(dispatcher)
  // 模拟追问 await 投递的窗口里，交付确认超时巡检把这条任务收成 done。
  dispatcher.sendReliable = async (...args) => {
    closeDelivered({ db, taskId: task.id, reason: CLOSE_REASONS.timeout, by: 'timeout' })
    return deliver(...args)
  }
  const receipt = await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  assert.match(receipt, /已把消息追加/, '投递已是事实，回执照旧')
  assert.equal(getTask(db, task.id).status, 'done', '已关闭的任务不被改回进行中')
  const hits = events.filter(([event]) => event === 'task.followup.closed-before-send')
  assert.equal(hits.length, 1, '台账已 done 时留一条审计事件')
  assert.equal(recordOf(hits[0][1]).taskId, task.id)
  assert.equal(recordOf(recordOf(hits[0][1]).detail).closeReason, 'timeout')
  db.close()
})

test('对外文案：create/list/status 带**任务引用**（tk-），全链路零裸编号；重名后缀也是 tk-', async () => {
  const { db, dispatcher, notifier, tools } = await setup()
  const created = await call(tools, 'task_create', sampleBrief({ title: '同名', goal: '第一个' }))
  const refMatch = created.match(/（(tk-[0-9a-z]{6})）/)
  assert.ok(refMatch, '创建回执应带任务引用')
  const refA = refMatch[1]
  // 创建回执给的是引用（模型要拿它继续续派/停止），不是台账编号。
  assert.match(created, /任务「同名（tk-[0-9a-z]{6}）」已派发/)
  assert.doesNotMatch(created, /t-[0-9a-f]{8}/, '创建回执不裸露编号')
  const idA = foundOf(listTasks(db).find(task => task.ref === refA)).id
  // 同名不同 goal：允许再建，通知显示名要带引用后缀
  await call(tools, 'task_create', sampleBrief({ title: '同名', goal: '第二个' }))
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, 2)
  const list = await call(tools, 'task_list', {})
  assert.match(list, /同名（tk-[0-9a-z]{6}）/)
  assert.doesNotMatch(list, /t-[0-9a-f]{8}/, 'task_list 不裸露编号')
  const status = await call(tools, 'task_status', { task_id: refA })
  assert.match(status, /任务「同名（tk-[0-9a-z]{6}）」/)
  // 白名单只放真实产物路径（分隔符按平台取）；剥掉它们之后正文里不许再剩裸编号。
  assert.doesNotMatch(status.replace(/(?:artifacts|artifact-store)[\\/]t-[0-9a-f]{8}/g, 'artifacts/task'), /t-[0-9a-f]{8}/, '真实路径之外不裸露编号')
  const sent = await call(tools, 'task_message', { task_id: refA, message: '继续' })
  assert.doesNotMatch(sent, /t-[0-9a-f]{8}/, '续派回执不裸露 id')
  const stoppedTask = foundOf(listTasks(db).find(task => task.id !== idA))
  const stopped = await call(tools, 'task_message', { action: 'stop', task_id: stoppedTask.ref })
  assert.doesNotMatch(stopped, /t-[0-9a-f]{8}/, '停止回执不裸露 id')
  // 回报通知：displayName 由 tools 用全量任务算好，带引用后缀
  const report = await call(tools, 'task_report', { task_id: refA, status: 'done', summary: '完成' }, agentOf(foundOf(listTasks(db).find(task => task.id === idA)).session_id))
  assert.doesNotMatch(report, /t-[0-9a-f]{8}/, '回报回执不裸露 id')
  const shown = lastPushed(notifier)
  assert.match(String(shown.displayName), /^同名/)
  // 交付通知的动作指令里，`task_id` 也是引用（协调者照抄就能用）。
  assert.equal(shown.ref, refA)
  db.close()
})

test('task_create 只产生一条 task.create.created 事件（带 readOnly）', async () => {
  const events: LogEvent[] = []
  const logger = { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } }
  const { db, tools } = await setup({ logger })
  await call(tools, 'task_create', sampleBrief({ title: '单条事件' }))
  const created = events.filter(([event]) => event === 'task.create.created')
  assert.equal(created.length, 1)
  assert.equal(recordOf(recordOf(created[0][1]).detail).readOnly, false)
  db.close()
})

test('task_create sandbox:"readonly"：落库并进 brief；非法值显式拒（不静默降级）', async () => {
  const { db, dispatcher, notifier, tools } = await setup()
  const normal = await call(tools, 'task_create', sampleBrief({ title: '普通任务' }))
  assert.match(normal, /已派发/)
  const plain = foundOf(listTasks(db).find(task => task.title === '普通任务'))
  assert.equal(plain.read_only, false)
  assert.equal(plain.brief.sandbox, 'write')

  const readOnly = await call(tools, 'task_create', { ...sampleBrief({ title: '只读任务' }), sandbox: 'readonly' })
  assert.match(readOnly, /已派发/)
  const ro = foundOf(listTasks(db).find(task => task.title === '只读任务'))
  assert.equal(ro.read_only, true)
  assert.equal(ro.brief.sandbox, 'readonly')
  const spawns = dispatcher.calls.filter(item => item[0] === 'spawn')
  assert.equal(spawns.filter(item => item[5] === true).length, 1, '只有只读任务派发时 readOnly:true')
  // 续派：readOnly 也要透传给 sendReliable（让 dispatch 补设只读、不注册可写根）。
  await call(tools, 'task_message', { task_id: ro.id, message: '继续' })
  const sent = foundOf(dispatcher.calls.filter(item => item[0] === 'sendReliable').at(-1))
  assert.equal(sent[6], true, '续派把 readOnly 传给 sendReliable')
  // 通知携带 readOnly 标记，渲染层据此加「（只读）」。
  await call(tools, 'task_report', { task_id: ro.id, status: 'done', summary: '完成' }, agentOf(ro.session_id))
  assert.equal(lastPushed(notifier).readOnly, true)

  const sneaky = await call(tools, 'task_create', { ...sampleBrief({ title: '字符串真值' }), sandbox: 'true' })
  assert.match(sneaky, /sandbox 只接受/)
  assert.equal(listTasks(db).some(task => task.title === '字符串真值'), false)

  const list = await call(tools, 'task_list', { active: false })
  assert.match(list, /只读任务.*只读/)
  assert.doesNotMatch(list, /普通任务.*只读/)
  const status = await call(tools, 'task_status', { task_id: ro.id })
  assert.match(status, /权限：只读/)
  const plainStatus = await call(tools, 'task_status', { task_id: plain.id })
  assert.doesNotMatch(plainStatus, /只读/)
  db.close()
})

test('task_message：续派把 target_dir 传给 sendReliable（续派前补注册可写根用）', async () => {
  const { db, dispatcher, tools } = await setup()
  const target = tempDir()
  await call(tools, 'task_create', sampleBrief({ title: '带目录', target }))
  const task = listTasks(db)[0]
  await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  const call2 = foundOf(dispatcher.calls.find(item => item[0] === 'sendReliable'))
  assert.equal(call2[4], target)
  assert.equal(call2[5], task.id)
  db.close()
})

test('task_message 门控：不存在、无子会话、终态与失败任务都拒绝且不投递', async () => {
  const { db, dispatcher, tools } = await setup()
  const missing = await call(tools, 'task_message', { task_id: 't-nope', message: 'x' })
  assert.match(missing, /找不到这个任务引用/)

  await call(tools, 'task_create', sampleBrief({ title: '无会话' }))
  const detached = foundOf(listTasks(db).find(task => task.title === '无会话'))
  db.prepare('UPDATE tasks SET target = NULL WHERE id = ?').run(detached.id)
  const noSession = await call(tools, 'task_message', { task_id: detached.id, message: 'x' })
  assert.match(noSession, /还没有子会话/)

  await call(tools, 'task_create', sampleBrief({ title: '终态' }))
  const finished = foundOf(listTasks(db).find(task => task.title === '终态'))
  markDone(db, finished.id)
  const terminal = await call(tools, 'task_message', { task_id: finished.id, message: 'x' })
  assert.match(terminal, /已结束/)

  await call(tools, 'task_create', sampleBrief({ title: '失败任务' }))
  const failed = foundOf(listTasks(db).find(task => task.title === '失败任务'))
  transition(db, failed.id, 'failed', { error: 'boom' })
  const before = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages').get()).n
  const retryOnly = await call(tools, 'task_message', { task_id: failed.id, message: '继续' })
  assert.match(retryOnly, /不能续派/)
  assert.match(retryOnly, /action: 'retry'/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages').get()).n, before)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'sendReliable').length, 0)
  db.close()
})

test('task_message：重试 3 次仍失败 → waiting_user + error + 失败消息行', async () => {
  const { db, tools } = await setup({ failSend: true })
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  assert.match(text, /续派失败/)
  assert.match(text, /等你确认/)
  const after = getTask(db, task.id)
  assert.equal(after.status, 'waiting_user')
  assert.match(String(after.error), /投递超时/)
  const kinds = db.prepare('SELECT kind, rendered, meta_json FROM messages WHERE task_id = ? ORDER BY seq').all(task.id)
  assert.ok(kinds.some(row => row.kind === 'delivery_failed'))
  const followup = foundOf(kinds.find(row => row.kind === 'followup'))
  assert.equal(JSON.parse(String(followup.meta_json)).delivery, 'failed', '投递失败后 followup 标 failed（详情抽屉显示投递失败）')
  db.close()
})

test('task_message 投递不可达 → orphaned，并释放写根 / 清 goal / 清占位 / 清检出', async () => {
  const cleaned: string[] = []
  const goalCleared: Array<string | null | undefined> = []
  const dispatcher = fakeDispatcher()
  dispatcher.sendReliable = async () => {
    const error: Error & { code?: string } = new Error('子会话不存在：not a direct child')
    error.code = 'SUBAGENT_NOT_FOUND'
    throw error
  }
  const { db, tools } = await setup({
    dispatcher,
    goalBridge: { clear: taskId => goalCleared.push(taskId) },
    cleanupWorktree: task => { if (task !== undefined) cleaned.push(task.id) },
  })
  await call(tools, 'task_create', sampleBrief({ title: '丢失' }))
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  assert.match(text, /会话丢失/)
  const after = getTask(db, task.id)
  assert.equal(after.status, 'orphaned')
  assert.ok(dispatcher.grantReleases.includes(after.session_id), 'orphaned 是终止态：要释放该会话的可写根')
  assert.deepEqual(goalCleared, [task.id], '平台 goal 不能留在 active')
  assert.deepEqual(cleaned, [task.id], '按 worktreeCleanup 档位清检出')
  db.close()
})

test('未打开主会话时 task_message/task_stop 给提示且不半执行', async () => {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const tools: ToolsByName = Object.fromEntries(createTools({
    db,
    dispatcher: asDispatcher(dispatcher),
    notifier: fakeNotifier(),
    config: asConfig({}),
    coordinatorStatus: () => ({ id: undefined, live: false }),
  }).map((tool): [string, StringTool] => [tool.name, tool as StringTool]))
  const task = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'm-1', target: 'w-1' })

  const message = await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  assert.match(message, /尚未打开主会话/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n, 0)

  const stop = await call(tools, 'task_message', { action: 'stop', task_id: task.id })
  assert.match(stop, /尚未打开主会话/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

test('task_stop：cancelled + interrupt；已结束不再 interrupt', async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_message', { action: 'stop', task_id: task.id })
  assert.match(text, /已停止/)
  assert.equal(getTask(db, task.id).status, 'cancelled')
  assert.ok(dispatcher.calls.some(call => call[0] === 'stop'))
  const again = await call(tools, 'task_message', { action: 'stop', task_id: task.id })
  assert.match(again, /已结束/)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'stop').length, 1)
  db.close()
})

test('可写根生命周期：delivered 交付即释放；cancelled 释放；blocked 保留以便续派', async () => {
  // done：交付回报落 delivered 时就释放写根（同目录才能新派）；确认（close）再兜一次释放（幂等）。
  const done = await setup()
  await call(done.tools, 'task_create', sampleBrief({ title: '甲' }))
  const doneTask = listTasks(done.db)[0]
  await call(done.tools, 'task_report', { task_id: doneTask.id, status: 'done', summary: '完成' }, agentOf(doneTask.session_id))
  assert.equal(getTask(done.db, doneTask.id).status, 'delivered')
  assert.deepEqual(done.dispatcher.grantReleases, [doneTask.session_id], '交付即释放写根')
  const closed = await call(done.tools, 'task_message', { action: 'close', task_id: doneTask.id })
  assert.match(closed, /已确认完成/)
  assert.equal(getTask(done.db, doneTask.id).status, 'done')
  // close 再释放一次是幂等的（dispatch.releaseWritableRoot 自己按会话去重）。
  assert.deepEqual(done.dispatcher.grantReleases, [doneTask.session_id, doneTask.session_id])
  done.db.close()

  // blocked → waiting_user：不释放（续派还要写 target）
  const blocked = await setup()
  await call(blocked.tools, 'task_create', sampleBrief({ title: '乙' }))
  const blockedTask = listTasks(blocked.db)[0]
  await call(blocked.tools, 'task_report', { task_id: blockedTask.id, status: 'blocked', summary: '等用户' }, agentOf(blockedTask.session_id))
  assert.deepEqual(blocked.dispatcher.grantReleases, [])
  blocked.db.close()

  // task_stop → cancelled：释放
  const stopped = await setup()
  await call(stopped.tools, 'task_create', sampleBrief({ title: '丙' }))
  const stoppedTask = listTasks(stopped.db)[0]
  await call(stopped.tools, 'task_message', { action: 'stop', task_id: stoppedTask.id })
  assert.deepEqual(stopped.dispatcher.grantReleases, [stoppedTask.session_id])
  stopped.db.close()
})

test('delivered 追问：投递带 target_dir（dispatch 幂等重建写根），状态回 running', async () => {
  const { db, dispatcher, tools } = await setup()
  const target = tempDir()
  await call(tools, 'task_create', sampleBrief({ title: '追问重建', target }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, agentOf(task.session_id))
  assert.equal(getTask(db, task.id).status, 'delivered')
  const text = await call(tools, 'task_message', { task_id: task.id, message: '再补一版' })
  assert.match(text, /重建写根/)
  const sent = foundOf(dispatcher.calls.find(item => item[0] === 'sendReliable'))
  assert.equal(sent[4], target, '追问投递必须带 target_dir，dispatch.send 据此补注册可写根')
  assert.equal(getTask(db, task.id).status, 'running')
  db.close()
})

test('waiting_user 续派：target_dir 透传、可写根不释放（第二轮仍能写）', async () => {
  const { db, dispatcher, tools } = await setup()
  const target = tempDir()
  await call(tools, 'task_create', sampleBrief({ title: '续派', target }))
  const task = listTasks(db)[0]
  // 首轮 blocked → waiting_user：settle 之后可写根必须保留。
  await call(tools, 'task_report', { task_id: task.id, status: 'blocked', summary: '等用户' }, agentOf(task.session_id))
  assert.equal(getTask(db, task.id).status, 'waiting_user')
  assert.deepEqual(dispatcher.grantReleases, [])
  // 续派：把 target_dir 传给 sendReliable，让 dispatch 投递前补注册；仍不释放。
  await call(tools, 'task_message', { task_id: task.id, message: '再写一个' })
  const sent = foundOf(dispatcher.calls.find(item => item[0] === 'sendReliable'))
  assert.equal(sent[4], target)
  assert.deepEqual(dispatcher.grantReleases, [])
  assert.equal(getTask(db, task.id).status, 'running')
  db.close()
})

test('task_report：progress 只 touch 不改状态', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const before = getTask(db, task.id)
  await new Promise(resolve => setTimeout(resolve, 2))
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'progress', summary: '在跑' })
  assert.match(text, /已记录/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.ok(getTask(db, task.id).last_event_at > before.last_event_at)
  assert.equal(notifier.pushed.length, 1)
  // progress 默认送达（0.25.x）：不再被 notifier 分级吞掉，而是按 coalesce 合并/节流送出。
  assert.equal(notifier.pushed[0].status, 'progress')
  assert.equal(notifier.pushed[0].answeredFollowup, false)
  db.close()
})

test('追问必达：task_message 投递成功 → 下一条 progress 标 answeredFollowup 并清标记', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  assert.equal(getTask(db, task.id).report_expected_at, null)
  // 协调者追问：投递成功 = 在等这条任务的回报。
  await call(tools, 'task_message', { task_id: task.id, message: '先给部分结论再继续' })
  assert.ok((getTask(db, task.id).report_expected_at ?? 0) > 0)
  await call(tools, 'task_report', { task_id: task.id, status: 'progress', summary: '部分结论：PR 已开，等 CI' }, agentOf(task.session_id))
  assert.equal(lastPushed(notifier).status, 'progress')
  assert.equal(lastPushed(notifier).answeredFollowup, true)
  // 必达只对追问后的第一条生效：清标记，后面的 progress 回到正常水位节奏。
  assert.equal(getTask(db, task.id).report_expected_at, null)
  await call(tools, 'task_report', { task_id: task.id, status: 'progress', summary: '还在等 CI' }, agentOf(task.session_id))
  assert.equal(lastPushed(notifier).answeredFollowup, false)
  db.close()
})

test('追问必达：blocked/needs_auth 之后被续派，下一条 done 也清标记（不污染下一条回报）', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'blocked', summary: '等拍板' })
  await call(tools, 'task_message', { task_id: task.id, message: '用户选 A' })
  assert.ok((getTask(db, task.id).report_expected_at ?? 0) > 0)
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '按 A 做完' }, agentOf(task.session_id))
  assert.equal(lastPushed(notifier).status, 'delivered')
  assert.equal(getTask(db, task.id).report_expected_at, null)
  db.close()
})

test('追问必达：投递失败不置标记（没送到就没有「在等回报」）', async () => {
  const { db, tools } = await setup({ failSend: true })
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_message', { task_id: task.id, message: '先给结论' })
  assert.match(text, /投递失败|失败/)
  assert.equal(getTask(db, task.id).report_expected_at, null)
  db.close()
})

test('task_report：done→待确认/blocked/needs_auth 迁移并通知，sender 透传', async () => {
  for (const [status, expected, pushed] of [['done', 'delivered', 'delivered'], ['blocked', 'waiting_user', 'blocked'], ['needs_auth', 'waiting_auth', 'needs_auth']]) {
    const { db, notifier, tools } = await setup()
    await call(tools, 'task_create', sampleBrief({ title: '甲' }))
    const task = listTasks(db)[0]
    assert.ok(task.session_id, '任务应已绑定子会话')
    const sender = { id: task.session_id }
    const signal = new AbortController().signal
    await call(tools, 'task_report', { task_id: task.id, status, summary: '说明' }, { agent: sender, signal })
    assert.equal(getTask(db, task.id).status, expected)
    assert.equal(notifier.pushed.length, 1)
    assert.equal(notifier.pushed[0].status, pushed)
    assert.equal(notifier.pushed[0].sender, sender)
    if (status !== 'done') assert.equal(notifier.pushed[0].signal, signal)
    db.close()
  }
})

// 发版验证 §6.1：子会话自然结束（不自调 task_report）时由 src/settlement.js 合成 delivered 通知，
// 这条路径曾漏带 ref，交付确认提示渲染成 `task_id: ''`。两条路径必须同口径：都带 tk- 引用且渲染一致。
test('交付通知两条路径一致：task_report 与结算都带任务引用（tk-），close 示例不是空串', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const selfReported = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: selfReported.id, status: 'done', summary: '自报完成' }, agentOf(selfReported.session_id))
  const reportedItem = foundOf(notifier.pushed.find(item => item.status === 'delivered'))
  assert.equal(getTask(db, selfReported.id).status, 'delivered')

  await call(tools, 'task_create', sampleBrief({ title: '乙' }))
  const naturallyEnded = foundOf(listTasks(db).find(task => task.title === '乙'))
  const pushed: NotifyItem[] = []
  const reporter = createSettlementReporter({ db, notifier: { push: item => pushed.push(item as NotifyItem) } })
  const outcome = reporter.report({ taskId: naturallyEnded.id, stopReason: 'completed', output: [{ type: 'text', text: '自然结束' }] })
  assert.equal(settledOf(outcome).to, 'delivered')
  assert.equal(pushed.length, 1)
  const settledItem = pushed[0]

  const notifications: Array<[string, NotifyItem, Task]> = [
    ['task_report', reportedItem, selfReported],
    ['settlement', settledItem, naturallyEnded],
  ]
  for (const [path, item, row] of notifications) {
    assert.equal(item.ref, row.ref, `${path} 的 delivered 通知要带台账行上的引用`)
    assert.match(String(item.ref), /^tk-[0-9a-z]{6}$/, `${path} 的 delivered 通知引用必须是 tk-xxxxxx`)
  }

  // 渲染层同口径：两条路径都给出可用的 close 示例，不退化成空串或未替换的占位符。
  const sent: string[] = []
  const renderer = createNotifier({ send: async text => sent.push(text), mergeWindowMs: 2 })
  renderer.push(reportedItem)
  await new Promise(resolve => setTimeout(resolve, 20))
  renderer.push(settledItem)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(sent.length, 2)
  for (const [index, item] of [reportedItem, settledItem].entries()) {
    assert.ok(sent[index].includes(DELIVERED_HINT.replace('<任务引用>', String(item.ref))), `交付确认应带 tk- 引用：${sent[index]}`)
    assert.doesNotMatch(sent[index], /task_id: ''/)
    assert.doesNotMatch(sent[index], /task_id: '<任务引用>'/)
  }
  db.close()
})

test('task_report：非本任务子会话回报被拒绝，不落库、不通知', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  await call(tools, 'task_create', sampleBrief({ title: '乙' }))
  const task = foundOf(listTasks(db).find(item => item.title === '甲'))
  const beforeMessages = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '冒名' }, { agent: { id: 'someone-else' } })
  assert.match(text, /回报被拒绝/)
  assert.match(text, /不是它/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n, beforeMessages)
  assert.equal(notifier.pushed.length, 0)
  db.close()
})

test('task_report：非法 status 不写消息不改状态', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const before = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'weird', summary: 'x' })
  assert.match(text, /progress \/ done \/ blocked \/ needs_auth/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n, before)
  assert.equal(notifier.pushed.length, 0)
  db.close()
})

test('task_report：不存在 id 提示且不写消息', async () => {
  const { db, tools } = await setup()
  const text = await call(tools, 'task_report', { task_id: 't-nope', status: 'progress', summary: 'x' })
  assert.match(text, /找不到这个任务引用/)
  assert.doesNotMatch(text, /t-nope/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages').get()).n, 0)
  db.close()
})

test('task_report：重复 done 幂等，不迁移、不产生第二条通知', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' })
  assert.equal(getTask(db, task.id).status, 'delivered')
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '再次完成' })
  assert.match(text, /重复 done 回报/)
  assert.equal(getTask(db, task.id).status, 'delivered')
  assert.equal(notifier.pushed.length, 1)
  db.close()
})

test('task_report：缺 summary 不崩', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'progress' })
  assert.match(text, /已记录/)
  db.close()
})

test('blocked → 续派 → 交付 → 确认闭环', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'blocked', summary: '等用户拍板' })
  assert.equal(getTask(db, task.id).status, 'waiting_user')
  const resumed = await call(tools, 'task_message', { task_id: task.id, message: '用户选 A' })
  assert.match(resumed, /已把消息追加/)
  assert.equal(getTask(db, task.id).status, 'running')
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '做完了' })
  assert.equal(getTask(db, task.id).status, 'delivered')
  await call(tools, 'task_message', { action: 'close', task_id: task.id })
  assert.equal(getTask(db, task.id).status, 'done')
  db.close()
})

test('needs_auth → 续派 → 交付 → 确认闭环', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'needs_auth', summary: '要授权' })
  assert.equal(getTask(db, task.id).status, 'waiting_auth')
  await call(tools, 'task_message', { task_id: task.id, message: '授权已给' })
  assert.equal(getTask(db, task.id).status, 'running')
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' })
  assert.equal(getTask(db, task.id).status, 'delivered')
  await call(tools, 'task_message', { action: 'close', task_id: task.id })
  assert.equal(getTask(db, task.id).status, 'done')
  db.close()
})

test('waiting_user 直接收到 done 回报：先回 running 再落待确认', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '甲' }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'blocked', summary: '卡住' })
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '已自行完成' })
  assert.equal(getTask(db, task.id).status, 'delivered')
  await call(tools, 'task_message', { action: 'close', task_id: task.id })
  assert.equal(getTask(db, task.id).status, 'done')
  db.close()
})

test('并发 8 个子任务：target/status 各归各，通知不丢', async () => {
  const { db, notifier, tools } = await setup()
  const exec = { agent: { id: 's-1' } }
  await Promise.all(Array.from({ length: 8 }, (_, i) =>
    call(tools, 'task_create', sampleBrief({ title: `T${i}` }), exec)))
  const tasks = listTasks(db, { active: true })
  assert.equal(tasks.length, 8)
  assert.equal(new Set(tasks.map(task => task.target)).size, 8)
  assert.ok(tasks.every(task => task.status === 'running'))
  await Promise.all(tasks.map(task =>
    call(tools, 'task_report', { task_id: task.id, status: 'done', summary: task.title }, agentOf(task.session_id))))
  // 交付后仍算活跃（待确认），确认后才退出活跃集。
  assert.ok(listTasks(db, { active: true }).every(task => task.status === 'delivered'))
  assert.equal(notifier.pushed.length, 8)
  assert.deepEqual(new Set(notifier.pushed.map(item => item.taskId)), new Set(tasks.map(task => task.id)))
  await Promise.all(tasks.map(task => call(tools, 'task_message', { action: 'close', task_id: task.id })))
  assert.equal(listTasks(db, { active: true }).length, 0)
  db.close()
})

test('非主会话调用 task_* 被拒，且不产生副作用', async () => {
  const { db, dispatcher, tools } = await setup()
  const other = { agent: { id: 'other-1' } }
  const create = await call(tools, 'task_create', sampleBrief({ title: '甲' }), other)
  assert.match(create, /主会话/)
  const list = await call(tools, 'task_list', {}, other)
  assert.match(list, /主会话/)
  const status = await call(tools, 'task_status', { task_id: 't-x' }, other)
  assert.match(status, /主会话/)
  assert.equal(listTasks(db).length, 0)
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

test('task_create 校验 target 并落 target_dir；brief 是纯指引，工作目录在 task_detail 里', async () => {
  const { db, tools } = await setup()
  const bad = await call(tools, 'task_create', { ...sampleBrief({ title: 'b' }), target: 'relative/dir' })
  assert.match(bad, /绝对路径/)
  assert.equal((bad.match(/绝对路径/g) ?? []).length, 1, '文案不应重复')
  const target = tempDir()
  const ok = await call(tools, 'task_create', { ...sampleBrief({ title: '带目录' }), target })
  assert.match(ok, /已派发/)
  const row = foundOf(db.prepare("SELECT target_dir FROM tasks WHERE title = '带目录'").get())
  assert.equal(row.target_dir, target)
  const task = foundOf(listTasks(db).find(item => item.title === '带目录'))
  const brief = foundOf(db.prepare("SELECT rendered FROM messages WHERE kind = 'brief' ORDER BY rowid DESC LIMIT 1").get())
  assert.match(String(brief.rendered), new RegExp(`【任务引用】${task.ref}`))
  assert.equal(String(brief.rendered).includes('【工作目录】'), false)
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task.session_id))
  assert.match(detail, /工作目录：/)
  assert.equal(detail.includes(target), true)
  db.close()
})

test('task_create 拒绝不存在的绝对目录', async () => {
  const { db, tools } = await setup()
  const missing = join(tempDir(), 'nope')
  const result = await call(tools, 'task_create', { ...sampleBrief({ title: 'x' }), target: missing })
  assert.match(result, /不存在或不是目录/)
  assert.equal(listTasks(db).length, 0)
  db.close()
})

// P2-2：续跑改成「按任务声明 goalRounds」——参数校验必须在建任务前做完，且默认 0 = 行为不变。
test('task_create.goalRounds：默认 0、只认 0–50 整数、与 gate:"plan" 互斥', async () => {
  const { db, tools } = await setup()
  const decimal = await call(tools, 'task_create', { ...sampleBrief({ title: 'g1' }), goalRounds: 8.5 })
  assert.match(decimal, /goalRounds 只接受 0–50 的整数/)
  const tooBig = await call(tools, 'task_create', { ...sampleBrief({ title: 'g2' }), goalRounds: 51 })
  assert.match(tooBig, /goalRounds 只接受 0–50 的整数/)
  const plan = await call(tools, 'task_create', { ...sampleBrief({ title: 'g3' }), gate: 'plan', goalRounds: 3 })
  assert.match(plan, /计划闸门（gate:"plan"）不接受 goalRounds/)
  assert.equal(listTasks(db).length, 0, '非法参数不该建任务')
  const ok = await call(tools, 'task_create', { ...sampleBrief({ title: 'g4' }), goalRounds: 5 })
  assert.match(ok, /续跑：goalRounds=5/)
  const withRounds = foundOf(listTasks(db).find(item => item.title === 'g4'))
  assert.equal(withRounds.goal_rounds, 5)
  assert.equal(withRounds.keep_alive_rounds, 0, '旧列停写')
  // 默认不传 = 0：回执里不出现续跑行，台账按 0 落库（与 P2-2 之前的行为一致）。
  const none = await call(tools, 'task_create', { ...sampleBrief({ title: 'g5' }) })
  assert.equal(none.includes('续跑：goalRounds='), false)
  assert.equal(foundOf(listTasks(db).find(item => item.title === 'g5')).goal_rounds, 0)
  db.close()
})


test('target 推断：唯一命中、多命中、无命中、空白、显式优先与服务缺失', async () => {
  const inferredDir = tempDir()
  let workspaceList = [{ id: 'w1', title: '公众号文章', path: inferredDir }]
  const { db, dispatcher, tools } = await setup({ workspaces: { list: () => workspaceList } })

  const unique = await call(tools, 'task_create', sampleBrief({ title: '公众号文章选题整理', goal: '给下一篇做准备', acceptance: ['a'] }))
  assert.match(unique, /已派发/)
  assert.match(unique, /目标目录按工作区推断/)
  const inferred = listTasks(db)[0]
  assert.equal(inferred.target_dir, inferredDir)
  assert.equal(inferred.brief.target, inferredDir)
  const brief = foundOf(db.prepare("SELECT rendered FROM messages WHERE kind = 'brief' ORDER BY rowid DESC LIMIT 1").get())
  assert.match(String(brief.rendered), /task_detail/)
  assert.equal(String(brief.rendered).includes('【工作目录】'), false)
  const detail = await call(tools, 'task_detail', { task_id: inferred.id }, agentOf(inferred.session_id))
  assert.equal(detail.includes(`工作目录：${inferredDir}`), true)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, 1)

  workspaceList = [
    { id: 'a', title: '项目甲', path: tempDir() },
    { id: 'b', title: '项目乙', path: tempDir() },
  ]
  const result = await call(tools, 'task_create', sampleBrief({ title: '项目甲和项目乙的对比', goal: 'g', acceptance: ['a'] }))
  assert.match(result, /匹配到多个工作区/)
  assert.match(result, /项目甲/)
  assert.match(result, /项目乙/)
  assert.equal(listTasks(db).length, 1)
  assert.equal(dispatcher.calls.filter(call => call[0] === 'spawn').length, 1)

  workspaceList = [{ id: 'w1', title: '公众号文章', path: inferredDir }]
  const noMatch = await call(tools, 'task_create', sampleBrief({ title: '评审 Rust 文章', goal: '找错', acceptance: ['a'] }))
  assert.match(noMatch, /已派发/)
  assert.doesNotMatch(noMatch, /按工作区推断/)
  assert.equal(foundOf(listTasks(db).find(task => task.title === '评审 Rust 文章')).target_dir, null)
  assert.equal(foundOf(dispatcher.calls.at(-1))[4], undefined)

  const emptyTarget = await call(tools, 'task_create', sampleBrief({ title: '公众号文章选题', goal: 'g', acceptance: ['a'], target: '' }))
  assert.match(emptyTarget, /已派发/)
  assert.equal(foundOf(listTasks(db).find(task => task.title === '公众号文章选题')).target_dir, inferredDir)
  assert.equal(foundOf(dispatcher.calls.at(-1))[4], inferredDir)

  const blankTarget = await call(tools, 'task_create', sampleBrief({ title: '无关任务', goal: 'g', acceptance: ['a'], target: '   ' }))
  assert.match(blankTarget, /已派发/)
  assert.equal(foundOf(listTasks(db).find(task => task.title === '无关任务')).target_dir, null)
  assert.equal(foundOf(dispatcher.calls.at(-1))[4], undefined)

  const explicit = tempDir()
  const explicitResult = await call(tools, 'task_create', sampleBrief({ title: '公众号文章选题', goal: '显式目录', acceptance: ['a'], target: explicit }))
  assert.match(explicitResult, /已派发/)
  assert.doesNotMatch(explicitResult, /按工作区推断/)
  assert.equal(foundOf(listTasks(db).find(task => task.brief.goal === '显式目录')).target_dir, explicit)
  db.close()

  const fallback = await setup()
  const noService = await call(fallback.tools, 'task_create', sampleBrief({ title: '公众号文章选题', goal: 'g', acceptance: ['a'] }))
  assert.match(noService, /已派发/)
  assert.equal(listTasks(fallback.db)[0].target_dir, null)
  fallback.db.close()
})


test('task_report artifacts：相对路径按任务 target_dir 解析、存在性标注、通知带产物', async () => {
  const { writeFileSync: write } = await import('node:fs')
  const target = tempDir()
  const file = join(target, 'report.md')
  write(file, '# ok', 'utf8')
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', { ...sampleBrief({ title: '产物任务' }), target })
  const task = listTasks(db)[0]
  const text = await call(tools, 'task_report', {
    task_id: task.id, status: 'done', summary: '完成',
    artifacts: [{ path: 'report.md', label: '报告' }, { path: 'missing.txt' }, { path: '' }, { bad: 1 }],
  }, agentOf(task.session_id))
  assert.match(text, /已记录/)
  const saved = getTask(db, task.id).artifacts
  assert.equal(saved.length, 2)
  const document = foundOf(saved.find(a => a.label === '报告'))
  assert.equal(readFileSync(document.path, 'utf8'), '# ok')
  assert.notEqual(document.path, file)
  assert.equal(stageFilesOf(getTask(db, task.id)).some(f => f.status === 'rejected'), true)
  const pushed = lastPushed(notifier)
  assert.equal((pushed.artifacts ?? []).some((a: unknown) => recordOf(a).path === document.path), true)
})

test('task_report 不传 artifacts：完全兼容旧行为，任务照常交付待确认', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '旧调用' }))
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, agentOf(task.session_id))
  assert.equal(getTask(db, task.id).status, 'delivered')
  assert.equal(getTask(db, task.id).artifacts.length, 1)
  assert.match(getTask(db, task.id).artifacts[0].path, /manifest\.json$/)
})

test('task_report done 自动收集：未显式产物时用 workspaceChanges.summary 收集本会话全部改动', async () => {
  const { writeFileSync: write, mkdirSync } = await import('node:fs')
  const target = tempDir()
  mkdirSync(join(target, 'sub'))
  const first = join(target, 'a.md')
  const second = join(target, 'sub', 'b.txt')
  write(first, 'a', 'utf8')
  write(second, 'b', 'utf8')
  const changeEvents = [{ type: 'workspace/changes', seq: 7, data: { turn: 1 } }, { type: 'workspace/changes', seq: 11, data: { turn: 2 } }]
  const summaries: Record<number, { cwd: string, files: Array<{ path: string, added: number, deleted: number }> }> = {
    7: { cwd: target, files: [{ path: 'a.md', added: 2, deleted: 0 }] },
    11: { cwd: target, files: [{ path: 'a.md', added: 4, deleted: 1 }, { path: 'sub/b.txt', added: 1, deleted: 0 }] },
  }
  const session = { id: 'c-auto', ownEvents: () => changeEvents }
  const { db, notifier, tools } = await setup({ workspaceChanges: { summary: (_id, seq) => summaries[seq] } })
  await call(tools, 'task_create', { ...sampleBrief({ title: '自动收集' }), target })
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, agentOf(task.session_id, { session }))
  const saved = getTask(db, task.id).artifacts
  const stage = recordOf(getTask(db, task.id).artifact_stage)
  assert.deepEqual(stageFilesOf(getTask(db, task.id)).map(item => item.source), [first, second])
  assert.deepEqual(stageFilesOf(getTask(db, task.id)).map(item => readFileSync(String(item.path), 'utf8')), ['a', 'b'])
  assert.equal(stage.complete, true)
  assert.equal((lastPushed(notifier).artifacts ?? []).length, 3)
})

test('task_report done 自动收集：没有改动事件时保持空产物，不伪造', async () => {
  const { db, tools } = await setup({ workspaceChanges: { summary: () => ({ cwd: tempDir(), files: [] }) } })
  await call(tools, 'task_create', sampleBrief({ title: '无改动' }))
  const task = listTasks(db)[0]
  const session = { id: 'c-empty', ownEvents: () => [] }
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, agentOf(task.session_id, { session }))
  assert.match(text, /已记录/)
  assert.equal(getTask(db, task.id).status, 'delivered')
  assert.equal(getTask(db, task.id).artifacts.length, 1)
  assert.equal(recordOf(getTask(db, task.id).artifact_stage).complete, false)
})

test('task_report done 自动收集：显式产物与自动收集按路径合并去重，显式标签优先', async () => {
  const { writeFileSync: write } = await import('node:fs')
  const target = tempDir()
  const shared = join(target, 'a.md')
  const autoOnly = join(target, 'b.txt')
  write(shared, 'a', 'utf8')
  write(autoOnly, 'b', 'utf8')
  const session = { id: 'c-merge', ownEvents: () => [{ type: 'workspace/changes', seq: 3, data: { turn: 1 } }] }
  const { db, tools } = await setup({
    workspaceChanges: {
      summary: () => ({ cwd: target, files: [{ path: 'a.md', added: 1, deleted: 0 }, { path: 'b.txt', added: 2, deleted: 0 }] }),
    },
  })
  await call(tools, 'task_create', { ...sampleBrief({ title: '合并去重' }), target })
  const task = listTasks(db)[0]
  await call(tools, 'task_report', {
    task_id: task.id, status: 'done', summary: '完成',
    artifacts: [{ path: 'a.md', label: '显式说明' }, { path: 'c.md', label: '手工补的' }],
  }, agentOf(task.session_id, { session }))
  const saved = getTask(db, task.id).artifacts
  assert.equal(saved.some(item => item.label === '显式说明'), true)
  assert.equal(saved.some(item => item.path === shared || item.path === autoOnly), false)
  assert.equal(stageFilesOf(getTask(db, task.id)).some(f => f.origin === 'document' && f.status === 'rejected'), true)
})


test('artifacts 最多保留 20 条，说明超长截断，通知标注未列出数量', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '多产物' }))
  const task = listTasks(db)[0]
  const artifacts = Array.from({ length: 25 }, (_, index) => ({ path: `file-${index}.txt`, label: '说'.repeat(200) }))
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成', artifacts }, agentOf(task.session_id))
  const saved = getTask(db, task.id).artifacts
  assert.equal(saved.length, 1)
  assert.match(saved[0].path, /manifest\.json$/)
  assert.equal(stageFilesOf(getTask(db, task.id)).length, 20)
  assert.equal(recordOf(getTask(db, task.id).artifact_stage).complete, false)
  assert.equal((lastPushed(notifier).artifacts ?? []).length, 1)
})

test('产物是目录时也算存在（只 stat，不读文件）', async () => {
  const { mkdirSync } = await import('node:fs')
  const target = tempDir()
  mkdirSync(join(target, 'dist'))
  const { db, tools } = await setup()
  await call(tools, 'task_create', { ...sampleBrief({ title: '目录产物' }), target })
  const task = listTasks(db)[0]
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成', artifacts: [{ path: 'dist' }] }, agentOf(task.session_id))
  const saved = getTask(db, task.id).artifacts
  assert.match(saved[0].path, /manifest\.json$/)
  assert.equal(saved[0].exists, true)
  assert.equal(stageFilesOf(getTask(db, task.id))[0].status, 'rejected')
})

test('无 target 时相对产物按 defaultCwd（主会话目录）解析，而不是进程 cwd', async () => {
  const base = tempDir()
  const { db, tools } = await setup({ defaultCwd: base })
  await call(tools, 'task_create', sampleBrief({ title: '无目标产物' }))
  const task = listTasks(db)[0]
  assert.equal(task.target_dir, null)
  await call(tools, 'task_report', {
    task_id: task.id, status: 'done', summary: '完成', artifacts: [{ path: 'out/report.md' }],
  }, agentOf(task.session_id))
  assert.equal(stageFilesOf(getTask(db, task.id))[0].source, join(base, 'out', 'report.md'))
})

test('多次回报的产物累积合并，不互相覆盖；同路径后报覆盖前报', async () => {
  const target = tempDir()
  const { db, tools } = await setup()
  await call(tools, 'task_create', { ...sampleBrief({ title: '累积产物' }), target })
  writeFileSync(join(target, 'a.md'), 'first')
  writeFileSync(join(target, 'b.md'), 'second')
  const task = listTasks(db)[0]
  await call(tools, 'task_report', {
    task_id: task.id, status: 'progress', summary: '第一步', artifacts: [{ path: 'a.md', label: 'A' }],
  }, agentOf(task.session_id))
  await call(tools, 'task_report', {
    task_id: task.id, status: 'done', summary: '完成', artifacts: [{ path: 'b.md', label: 'B' }, { path: 'a.md', label: 'A2' }],
  }, agentOf(task.session_id))
  const saved = getTask(db, task.id).artifacts
  assert.equal(saved.some(item => item.label === 'A'), true)
  assert.equal(saved.some(item => item.label === 'A2'), true)
  assert.equal(saved.some(item => item.label === 'B'), true)
  assert.equal(saved.some(item => item.path === join(target, 'a.md')), false)
})

test('task_message 重派：状态门控、waiting_user、幂等链与链外冲突', async () => {
  const { db, tools } = await setup()
  const running = createTask(db, { brief: sampleBrief({ title: '在跑' }), coordinatorSession: 's-1' })
  transition(db, running.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  const before = listTasks(db).length
  const rejected = await call(tools, 'task_message', { action: 'retry', task_id: running.id })
  assert.match(rejected, /不能重派|只有失败/)
  assert.equal(listTasks(db).length, before)

  const waiting = createTask(db, { brief: sampleBrief({ title: '等你决定', goal: '做同一件事' }), coordinatorSession: 's-1' })
  transition(db, waiting.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  transition(db, waiting.id, 'waiting_user')
  const first = await call(tools, 'task_message', { action: 'retry', task_id: waiting.id })
  assert.match(first, /已重派/)
  const second = listTasks(db).find(task => task.retry_of === waiting.id)
  assert.ok(second, '新任务要记录 retry_of')
  assert.equal(second.status, 'running')
  assert.equal(second.title, '等你决定')
  assert.equal(getTask(db, waiting.id).status, 'waiting_user', '旧任务仍等人决定')

  const again = await call(tools, 'task_message', { action: 'retry', task_id: waiting.id })
  assert.match(again, /已有活跃重派/)
  assert.ok(again.includes(String(second.ref)), again)
  assert.equal(listTasks(db).filter(task => task.retry_of === waiting.id).length, 1)

  transition(db, second.id, 'failed', { error: 'boom' })
  const r2 = await call(tools, 'task_message', { action: 'retry', task_id: second.id })
  assert.match(r2, /已重派/)
  const third = foundOf(listTasks(db).find(task => task.retry_of === second.id))
  assert.equal(third.status, 'running')
  assert.equal(getTask(db, second.id).status, 'failed', '旧尝试保留审计')
  transition(db, third.id, 'failed', { error: 'boom' })
  const r3 = await call(tools, 'task_message', { action: 'retry', task_id: third.id })
  assert.match(r3, /已重派/)
  const fourth = listTasks(db).find(task => task.retry_of === third.id)
  assert.ok(fourth, '三连重派要能建出第四代')
  assert.equal(getTask(db, waiting.id).status, 'waiting_user', '旧尝试仍留审计')

  const old = createTask(db, { brief: sampleBrief({ title: '同名同目标', goal: '做同一件事' }), coordinatorSession: 's-1' })
  transition(db, old.id, 'failed', { error: 'boom' })
  const other = createTask(db, { brief: sampleBrief({ title: '同名同目标', goal: '做同一件事' }), coordinatorSession: 's-1' })
  const conflict = await call(tools, 'task_message', { action: 'retry', task_id: old.id })
  assert.match(conflict, /已存在同名同目标的另一条活跃任务/)
  assert.ok(conflict.includes(String(other.ref)), conflict)
  assert.equal(listTasks(db).filter(task => task.retry_of === old.id).length, 0)
})

test('memory_note 写入并可按关键词检索；done 回报自动沉淀', async () => {
  const { db, tools } = await setup()
  // 决策类进 memories（可检索）：这是 context 检索 / task_detail 的来源。
  const noted = await call(tools, 'memory_note', { text: '用户偏好用 pnpm，不要 npm install', kind: 'decision' })
  assert.match(noted, /已记住/)
  const found = await call(tools, 'context', { mode: 'history', query: 'pnpm' })
  assert.match(found, /用户偏好用 pnpm/)
  // 重复写入幂等
  const again = await call(tools, 'memory_note', { text: '用户偏好用 pnpm，不要 npm install', kind: 'decision' })
  assert.match(again, /已经记过/)

  await call(tools, 'task_create', sampleBrief({ title: '登录修复', goal: '修复登录' }))
  const task = foundOf(listTasks(db).find(item => item.title === '登录修复'))
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '改用 session cookie' }, agentOf(task.session_id))
  const done = await call(tools, 'context', { mode: 'history', query: 'session cookie' })
  assert.match(done, /登录修复/)
})

test('memory_note 全局偏好走 settings（不进 memories）：单一事实源，不双写', async () => {
  const { db, tools } = await setup()
  const noted = await call(tools, 'memory_note', { text: '派任务时优先用 worktree 隔离', kind: 'preference' })
  // 返回文案必须说清「去了哪儿、会不会生效」，别让人以为记了就生效。
  assert.match(noted, /已保存为协调者偏好/)
  assert.match(noted, /每回合注入协调者提示词/)
  assert.match(noted, /不进 memories/)
  // settings 里有这条，memories 里没有（不双写）。
  const items = loadPreferences(db)
  assert.ok(items.some(item => item.rule.includes('worktree 隔离') && item.source === 'user'))
  const hits = searchMemories(db, { projectKey: GLOBAL_PROJECT, query: 'worktree 隔离' })
  assert.equal(hits.length, 0)
  // 重复写入是幂等的（同 id 覆盖，不新增条目）。
  const countBefore = loadPreferences(db).length
  await call(tools, 'memory_note', { text: '派任务时优先用 worktree 隔离', kind: 'preference' })
  assert.equal(loadPreferences(db).length, countBefore)
  db.close()
})

test('memory_note 偏好写入查重：归一化全等覆盖同 id 不新增；近重复拒绝并回执候选 id + 首 30 字', async () => {
  const { db, tools } = await setup()
  const rule = '派发任务时优先用 worktree 隔离。'
  const first = await call(tools, 'memory_note', { text: rule, kind: 'preference' })
  assert.match(first, /已保存为协调者偏好/)
  const countBefore = loadPreferences(db).length
  const id = foundOf(loadPreferences(db).find(entry => entry.rule.startsWith('派发任务时优先用 worktree 隔离'))).id
  // L0：空白/标点差异视为同一句 → 覆盖同 id，条数不变。
  const same = await call(tools, 'memory_note', { text: '派发任务时优先用　worktree 隔离', kind: 'preference' })
  assert.match(same, /已更新同义条目/)
  assert.match(same, new RegExp(id))
  assert.equal(loadPreferences(db).length, countBefore)
  assert.equal(loadPreferences(db).filter(entry => entry.rule.startsWith('派发任务时优先用 worktree 隔离')).length, 1)

  // L1：近重复 → 拒绝新增，回执候选 id + 首 30 字 + 「先 forget 再写」的可执行路径。
  const nearRule = '派发子任务时如果验收包含装依赖或跑构建或跑 pnpm 脚本，必须带 access full，'
    + '因为检出目录没有 node_modules 而装依赖要写用户级 HOME 缓存，纯改代码或只读分析不要带'
  await call(tools, 'memory_note', { text: nearRule, kind: 'preference' })
  const countAfterNear = loadPreferences(db).length
  const near = await call(tools, 'memory_note', { text: nearRule.replace('不要带', '不要传'), kind: 'preference' })
  assert.match(near, /未写入（近重复）/)
  assert.ok(near.includes(nearRule.slice(0, 30)), near)
  assert.match(near, /action: 'forget'/)
  assert.equal(loadPreferences(db).length, countAfterNear)
  db.close()
})

test('memory_note 冲突回执：带更正词 + 主题重合 → 仍然写入并提示疑似被改写的 id（不阻断）', async () => {
  const { db, tools } = await setup()
  await call(tools, 'memory_note', { text: '汇报时先给结论再给细节，不要先列过程', kind: 'preference' })
  const oldId = foundOf(loadPreferences(db).find(entry => entry.rule.startsWith('汇报时先给结论'))).id
  const corrected = await call(tools, 'memory_note', { text: '更正上一条：汇报时先给细节再给结论，不要先列过程', kind: 'preference' })
  // 纯提示：这一条照样写进去（不阻断、不自动取代旧条）。
  assert.match(corrected, /已保存为协调者偏好/)
  assert.match(corrected, /疑似改写\/推翻/)
  assert.match(corrected, new RegExp(oldId))
  assert.ok(loadPreferences(db).some(entry => entry.rule.startsWith('更正上一条')))
  assert.equal(foundOf(loadPreferences(db).find(entry => entry.id === oldId)).enabled, true, '旧条不被自动停用')
  db.close()
})

test('memory_note forget 命中偏好 id → 软停用（enabled:false + disabledAt）回执；重写同一句恢复注入', async () => {
  const logs: Array<{ event: string, fields?: Record<string, unknown> }> = []
  const { db, tools } = await setup({ logger: { log: (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields }) } } })
  const rule = '交付前先跑 pnpm test 再报 done'
  await call(tools, 'memory_note', { text: rule, kind: 'preference' })
  const id = foundOf(loadPreferences(db).find(entry => entry.rule === rule)).id
  assert.match(renderPreferenceBlock(loadPreferences(db)), new RegExp(rule))

  const disabled = await call(tools, 'memory_note', { action: 'forget', id, reason: '这条不再适用' })
  assert.match(disabled, /已停用偏好/)
  assert.match(disabled, /软失效/)
  // 停用的是偏好不是记忆：不能回「已遗忘」。
  assert.equal(disabled.includes('已遗忘'), false)
  const off = foundOf(loadPreferences(db).find(entry => entry.id === id))
  assert.equal(off.enabled, false)
  assert.ok((off.disabledAt ?? 0) > 0)
  assert.equal(renderPreferenceBlock(loadPreferences(db)).includes(rule), false)
  assert.ok(logs.some(row => row.event === 'memory.preferences.disabled'
    && recordOf(recordOf(row.fields).detail).id === id && recordOf(recordOf(row.fields).detail).reason === '这条不再适用'))
  // 重复停用是幂等的；偏好不提供物理删除。
  assert.match(await call(tools, 'memory_note', { action: 'forget', id }), /已经是停用状态/)
  assert.match(await call(tools, 'memory_note', { action: 'forget', id, hard: true, confirm: true }), /拒绝硬删除偏好/)
  assert.equal(rowOf<{ n: number }>(db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'preference'").get()).n, 0, '偏好只落 settings')

  // 重写同一句 = 同 id 覆盖 = 恢复注入（enabled 回落 true、disabledAt 清空）。
  await call(tools, 'memory_note', { text: rule, kind: 'preference' })
  const on = foundOf(loadPreferences(db).find(entry => entry.id === id))
  assert.equal(on.enabled, true)
  assert.equal(on.disabledAt, null)
  assert.match(renderPreferenceBlock(loadPreferences(db)), new RegExp(rule))

  // 子会话 forget 偏好仍被拒（沿用协调者专属护栏）。
  await call(tools, 'task_create', { ...sampleBrief({ title: '偏好停用护栏', goal: 'g' }), target: tempDir() })
  const task = foundOf(listTasks(db).find(item => item.title === '偏好停用护栏'))
  assert.match(await call(tools, 'memory_note', { action: 'forget', id }, agentOf(task.session_id)), /只对协调者开放/)
  assert.equal(foundOf(loadPreferences(db).find(entry => entry.id === id)).enabled, true)
  db.close()
})

test('memory_note 项目偏好仍走 memories（项目约定，随 task_detail 注入子会话）', async () => {
  const { db, tools } = await setup()
  const project = tempDir()
  const noted = await call(tools, 'memory_note', { text: '本项目测试用 vitest 不用 jest', kind: 'preference', project })
  assert.match(noted, /已保存为项目偏好/)
  assert.match(noted, /不进协调者提示词/)
  // 项目偏好不进 settings（不污染协调者提示词）。
  assert.equal(loadPreferences(db).some(item => item.rule.includes('vitest')), false)
  // 但 memories 里查得到（子会话按 task_detail 注入）。
  const hits = searchMemories(db, { projectKey: projectKeyOf(project), query: 'vitest' })
  assert.equal(hits.length, 1)
  db.close()
})

// ---- T1 brief 纯指引化：详情全走 task_detail ----

const longGoal = '把 brief 精简成指引加指针'.repeat(20)

test('T1 brief 纯指引：目标与经验都不进提示词，详情在 task_detail 里现取', async () => {
  const stateDir = tempDir()
  const target = tempDir()
  const { db, dispatcher, tools } = await setup({ stateDir })
  await call(tools, 'memory_note', { text: '登录模块统一走 session cookie', kind: 'decision' })
  await call(tools, 'task_create', { ...sampleBrief({ title: '修复登录模块', goal: longGoal }), target })
  const task = foundOf(listTasks(db).find(item => item.title === '修复登录模块'))
  const prompt = String(foundOf(dispatcher.calls.find(callRow => callRow[0] === 'spawn'))[2])
  // t-4f7ce108：提示词只剩引用 + 任务名 + 详情指针三行；静态提示（上报/交付/装依赖）归 W1 每回合注入。
  // R2：多了【任务名】一行——子会话第一句就能用任务名汇报（不再等到读完详情才知道怎么称呼）。
  const promptLines = prompt.split('\n')
  assert.equal(promptLines.length, 3)
  assert.equal(promptLines[0], `【任务引用】${task.ref}`)
  assert.equal(promptLines[1], '【任务名】修复登录模块')
  assert.match(prompt, /task_detail/)
  assert.match(promptLines[2], /^【任务详情】/)
  assert.equal(prompt.includes('【worktree 依赖】'), false)
  assert.equal(prompt.includes('【执行中待确认】'), false)
  assert.equal(prompt.includes('【确认方式】'), false)
  assert.equal(prompt.includes(longGoal.slice(0, 20)), false)
  assert.equal(prompt.includes('session cookie'), false)
  for (const section of ['【目标】', '【目标兜底】', '【历史经验】', '【验收标准】', 'get_goal']) {
    assert.equal(prompt.includes(section), false, `brief 不应内联 ${section}`)
  }
  // 详情：目标全文 + 经验文件指针（完整内容在文件里，可 read）。
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task.session_id))
  assert.equal(detail.includes(longGoal), true)
  assert.match(detail, /【验收标准】/)
  const pointerLine = detail.split('\n').find(line => line.startsWith('【经验文件】'))
  assert.ok(pointerLine !== undefined, detail)
  assert.match(pointerLine, /（1 条）｜可 read 全文/)
  const path = pointerLine.slice('【经验文件】'.length).split('（1 条）')[0]
  assert.equal(path.startsWith(join(stateDir, 'lessons')), true)
  assert.equal(existsSync(path), true)
  assert.equal(readFileSync(path, 'utf8').includes('session cookie'), true)
  // 指针模式不在详情里重复正文（避免详情又变长）。
  assert.equal(detail.includes('【历史经验】'), false)
  db.close()
})

test('T1 经验降级：stateDir 缺失时经验只进 task_detail（内联块），brief 仍是纯指引', async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'memory_note', { text: '登录模块统一走 session cookie', kind: 'decision' })
  await call(tools, 'task_create', sampleBrief({ title: '修复登录模块', goal: '登录异常' }))
  const task = foundOf(listTasks(db).find(item => item.title === '修复登录模块'))
  const prompt = String(foundOf(dispatcher.calls.find(callRow => callRow[0] === 'spawn'))[2])
  assert.equal(prompt.includes('session cookie'), false)
  assert.equal(prompt.includes('【历史经验】'), false)
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task.session_id))
  assert.match(detail, /【历史经验】\n/)
  assert.match(detail, /session cookie/)
  assert.equal(detail.includes('【经验文件】'), false)
  db.close()
})

test('T1 不相关经验：task_create 不为无关任务建经验指针，详情里没有经验小节', async () => {
  const stateDir = tempDir()
  const { db, dispatcher, tools } = await setup({ stateDir })
  await call(tools, 'memory_note', { text: '登录模块统一走 session cookie', kind: 'decision' })
  await call(tools, 'task_create', sampleBrief({ title: '写周报', goal: '整理本周进度' }))
  const task = foundOf(listTasks(db).find(item => item.title === '写周报'))
  assert.equal(task.brief.experience, undefined)
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task.session_id))
  assert.equal(detail.includes('【经验文件】'), false)
  assert.equal(detail.includes('【历史经验】'), false)
  assert.equal(dispatcher.calls.length, 1)
  db.close()
})

test('T1 重派：task_message action:retry 重渲染的 brief 与 task_create 同口径（任务引用 + 指引）', async () => {
  const { db, dispatcher, tools } = await setup()
  const created = createTask(db, { brief: { ...sampleBrief({ title: '重派目标' }), goal: longGoal }, coordinatorSession: 's-1' })
  transition(db, created.id, 'failed', { error: '子会话创建失败' })
  const text = await call(tools, 'task_message', { action: 'retry', task_id: created.id })
  assert.match(text, /已重派/)
  const retried = foundOf(listTasks(db).find(task => task.retry_of === created.id))
  // P1：台账 brief 只剩借条（单行摘要）；派发与展示都按任务行重渲染出同样的两行。
  const row = recentMessages(db, retried.id, 1)[0]
  assert.equal(row.kind, 'brief')
  assert.equal(row.rendered.includes('\n'), false)
  assert.equal(recordOf(row.meta).body, 'host')
  assert.equal(row.rendered.includes(longGoal), false)
  const resolved = await resolveMessageBody(retried, row, {})
  assert.equal(resolved.source, 'derived')
  assert.equal(resolved.text.split('\n')[0], `【任务引用】${retried.ref}`)
  assert.match(resolved.text, /task_detail/)
  assert.equal(resolved.text.includes(longGoal), false)
  assert.equal(dispatcher.calls.some(callRow => callRow[0] === 'spawn'), true)
  // 重派的新任务自己的子会话能读到原目标全文。
  const detail = await call(tools, 'task_detail', { task_id: retried.id }, agentOf(retried.session_id))
  assert.equal(detail.includes(longGoal), true)
  db.close()
})

test('context mode:history 合并 memories、历史任务与 sessionQuery 结果', async () => {
  const sessionQuery = {
    async searchSessions(request: { query: string }) {
      assert.equal(request.query, '登录')
      return { items: [{ header: { id: 's-old', cwd: undefined }, bestMatch: { snippet: '旧会话里讨论过登录' } }] }
    },
  }
  const { db, tools } = await setup({ sessionQuery })
  const done = createTask(db, { brief: sampleBrief({ title: '登录旧任务', goal: '修登录' }), coordinatorSession: 's-1' })
  transition(db, done.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  markDone(db, done.id)
  await call(tools, 'memory_note', { text: '登录用 cookie' })
  const text = await call(tools, 'context', { mode: 'history', query: '登录', limit: 5 })
  assert.match(text, /【记忆】/)
  assert.match(text, /【历史任务】/)
  assert.match(text, /【历史会话】/)
  assert.match(text, /s-old/)
})

test('context mode:project 读取白名单文件与顶层结构，不读 .env，不输出任意文件', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const project = tempDir()
  writeFileSync(join(project, 'README.md'), '# 示例项目\n这是说明。', 'utf8')
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' }, dependencies: { react: '^19' } }), 'utf8')
  writeFileSync(join(project, '.env'), 'SECRET=should-not-appear', 'utf8')
  mkdirSync(join(project, 'src'))
  const { tools } = await setup()
  const text = await call(tools, 'context', { mode: 'project', target: project })
  assert.match(text, /【项目】/)
  assert.match(text, /示例项目/)
  assert.match(text, /demo/)
  assert.match(text, /src\//)
  assert.doesNotMatch(text, /should-not-appear/)
  assert.doesNotMatch(text, /SECRET=/)
})

test('context 对子会话开放（只读）：三种 mode 与协调者逐字一致，不再被「请从主会话操作任务」拦住', async () => {
  const { writeFileSync } = await import('node:fs')
  const project = tempDir()
  writeFileSync(join(project, 'README.md'), '# 示例项目\n这是说明。', 'utf8')
  const { db, tools } = await setup()
  await call(tools, 'memory_note', { text: '登录模块统一走 session cookie', kind: 'decision' })
  await call(tools, 'task_create', sampleBrief({ title: '修复登录', goal: '修复登录' }))
  // 子会话执行上下文：id 不是主会话；带上自己的 session cwd（不应影响输出，默认目录仍取主会话目录）。
  const worker = { agent: { id: 'm-1', session: { header: { cwd: project } } } } as ToolExecContext
  const cases = [
    { mode: 'history', query: '登录' },
    { mode: 'project', target: project },
    { mode: 'workspaces' },
  ]
  for (const args of cases) {
    const asCoordinator = await call(tools, 'context', args)
    const asWorker = await call(tools, 'context', args, worker)
    assert.equal(asWorker, asCoordinator, `${JSON.stringify(args)} 子会话输出应与协调者逐字一致（同一实现）`)
    assert.doesNotMatch(asWorker, /请从主会话操作任务|尚未打开主会话/, `${JSON.stringify(args)} 不该被主会话门槛拦住`)
  }
  // 只读：子会话查完历史，台账与记忆都不多不少（context 不写任何东西）。
  const memories = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories').get()).n
  await call(tools, 'context', { mode: 'history', query: '登录' }, worker)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories').get()).n, memories)
  db.close()
})

test('memory_note 子会话可写自己任务的项目记忆：project 强制任务 target_dir、去重、来源留痕、单任务上限 3 条', async () => {
  const events: LogEvent[] = []
  const logger = { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } }
  const { db, tools } = await setup({ logger })
  const project = tempDir()
  const task = createTask(db, {
    brief: sampleBrief({ title: '写项目记忆', goal: '沉淀项目经验', target: project }),
    coordinatorSession: 's-1',
    targetDir: project,
  })
  transition(db, task.id, 'running', { sessionId: 'w-1', target: 'w-1' })
  const worker = { agent: { id: 'w-1' } }
  const rows = () => db.prepare("SELECT * FROM memories WHERE source = 'worker' ORDER BY created_at, rowid").all()

  // 1) 不传 project：项目键强制取任务的 target_dir（不落 global、不由模型决定）。
  const first = await call(tools, 'memory_note', { text: '本项目测试先跑 pnpm test', kind: 'lesson' }, worker)
  assert.match(first, /^已记住（项目：/)
  assert.match(first, /本任务 1\/3 条/)
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].project_key, projectKeyOf(project))
  assert.equal(rows()[0].kind, 'lesson')
  assert.equal(rows()[0].source, 'worker')
  assert.equal(rows()[0].source_task_id, task.id)
  assert.equal(rows()[0].source_session_id, 'w-1')
  // 审计日志写清来源与用量（排障时能回答「谁在哪个任务写了第几条」）。
  const noted = foundOf(events.filter(([event]) => event === 'memory.note').at(-1))
  assert.equal(detailOf(noted[1]).source, 'worker')
  assert.equal(detailOf(noted[1]).taskId, task.id)
  assert.equal(detailOf(noted[1]).cap, 3)
  assert.equal(detailOf(noted[1]).written, 1)

  // 2) 同 project + kind + text 幂等：重复写返回 already，不占额度、不新增行。
  const duplicate = await call(tools, 'memory_note', { text: '本项目测试先跑 pnpm test', kind: 'lesson' }, worker)
  assert.match(duplicate, /already/)
  assert.equal(rows().length, 1)

  // 3) 传自己任务的 target_dir（大小写/斜杠归一后同键）照常写入。
  const same = await call(tools, 'memory_note', { text: '构建产物只写 dist 目录', kind: 'decision', project }, worker)
  assert.match(same, /2\/3/)
  // 4) 第 3 条成功后到上限，第 4 条被硬护栏拒绝（不是提示词约束）。
  const third = await call(tools, 'memory_note', { text: '发布前先跑 check:docs', kind: 'note' }, worker)
  assert.match(third, /3\/3/)
  const over = await call(tools, 'memory_note', { text: '还想再记一条', kind: 'note' }, worker)
  assert.match(over, /^拒绝：本任务已经写过 3 条项目记忆/)
  assert.match(over, /task_report 的 summary/)
  assert.equal(rows().length, 3)
  const quota = events.filter(([event, fields]) => event === 'memory.note.rejected' && recordOf(fields.detail).reason === 'worker-quota-denied')
  assert.equal(quota.length, 1)
  db.close()
})

test('memory_note 子会话写 preference / 全局 / 别的项目 / 无归属任务一律拒绝，给替代路径并留审计', async () => {
  const events: LogEvent[] = []
  const logger = { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } }
  const { db, tools } = await setup({ logger })
  const project = tempDir()
  const other = tempDir()
  const task = createTask(db, {
    brief: sampleBrief({ title: '写项目记忆', goal: 'g', target: project }),
    coordinatorSession: 's-1',
    targetDir: project,
  })
  transition(db, task.id, 'running', { sessionId: 'w-1', target: 'w-1' })
  const worker = { agent: { id: 'w-1' } }
  const before = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories').get()).n
  const reasons: string[] = []

  // 1) 全局偏好只属协调者（每回合注入协调者 policy，不能被子会话改写）。
  const preference = await call(tools, 'memory_note', { text: '以后都用 vitest', kind: 'preference' }, worker)
  assert.match(preference, /^拒绝：子会话不能写全局偏好/)
  assert.match(preference, /kind:"note" \/ "lesson" \/ "decision"/)
  reasons.push('worker-preference-denied')

  // 2) 显式传 global 也不行（跨项目记忆不归子会话）。
  const global = await call(tools, 'memory_note', { text: '全局约定：统一用 pnpm', kind: 'note', project: 'global' }, worker)
  assert.match(global, /^拒绝：子会话只能写自己任务的项目记忆/)
  assert.match(global, /global/)
  reasons.push('worker-project-mismatch')

  // 3) 传别的项目也拒绝（不静默纠正到别的项目，也不落本项目）。
  const mismatch = await call(tools, 'memory_note', { text: '别的项目的约定', kind: 'note', project: other }, worker)
  assert.match(mismatch, /^拒绝：子会话只能写自己任务的项目记忆/)
  assert.ok(mismatch.includes(projectKeyOf(other)), '拒绝理由要点名收到的项目键，便于纠正')
  reasons.push('worker-project-mismatch')

  // 4) 没有 target 的任务：拒绝并要求走 summary（项目键只能来自 target_dir）。
  const noTarget = createTask(db, { brief: sampleBrief({ title: '无目录', goal: 'g' }), coordinatorSession: 's-1' })
  transition(db, noTarget.id, 'running', { sessionId: 'w-2', target: 'w-2' })
  const noDir = await call(tools, 'memory_note', { text: '无目录任务想记一条', kind: 'note' }, { agent: { id: 'w-2' } })
  assert.match(noDir, /^拒绝：任务「.*」没有 target 目录/)
  reasons.push('worker-no-target')

  // 5) 不在台账里的会话（别的 profile / 孙会话）也拒绝，而不是回落到 global。
  const orphan = await call(tools, 'memory_note', { text: '来路不明的写入', kind: 'note' }, { agent: { id: 'm-ghost' } })
  assert.match(orphan, /^拒绝：找不到你的任务归属/)
  reasons.push('worker-no-task')

  // 全都真没写：memories 一行没多；每次拒绝都有审计原因。
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories').get()).n, before)
  const rejected = events.filter(([event]) => event === 'memory.note.rejected').map(([, fields]) => recordOf(fields.detail).reason)
  assert.deepEqual(rejected, reasons)
  // 协调者行为不变：全局偏好照常进 settings、项目记忆照常可写。
  const preferenceSaved = await call(tools, 'memory_note', { text: '汇报时先给结论', kind: 'preference' })
  assert.match(preferenceSaved, /偏好/)
  assert.equal(loadPreferences(db).some(item => item.rule.includes('汇报时先给结论')), true)
  db.close()
})

test('context 与 memory_note 的 schema 说明体现「读开放、写按角色」', async () => {
  const { db, tools } = await setup()
  assert.match(tools.context.description, /协调者与子会话都可用/)
  assert.match(tools.context.description, /只读/)
  assert.match(tools.memory_note.description, /任务子会话只能写自己任务 target_dir 的项目记忆/)
  assert.match(tools.memory_note.description, /单任务最多 3 条/)
  assert.match(tools.memory_note.description, /写 preference 与全局\/跨项目记忆会被拒/)
  db.close()
})

test('依赖：前置未完成时建 waiting_dep、不派发；前置 done 后自动晋升，前置摘要/产物在 task_detail 里', async () => {
  const { writeFileSync } = await import('node:fs')
  const target = tempDir()
  const depFile = join(target, 'dep.md')
  writeFileSync(depFile, '# dep', 'utf8')
  const { db, dispatcher, tools } = await setup()
  const first = await call(tools, 'task_create', { ...sampleBrief({ title: '前置' }), target })
  assert.match(first, /已派发/)
  const depTask = foundOf(listTasks(db).find(task => task.title === '前置'))
  await call(tools, 'task_report', {
    task_id: depTask.id, status: 'done', summary: '前置已完成', artifacts: [{ path: 'dep.md', label: '前置产物' }],
  }, agentOf(depTask.session_id))
  // 两段式终态：交付≠done，依赖就绪只认 done，所以这里要先确认。
  await call(tools, 'task_message', { action: 'close', task_id: depTask.id })

  const second = await call(tools, 'task_create', {
    ...sampleBrief({ title: '下游' }), target, dependsOn: [depTask.id], group: '发布', priority: 5,
  })
  assert.match(second, /已派发/)
  const downstream = foundOf(listTasks(db).find(task => task.title === '下游'))
  assert.equal(downstream.depends_on[0], depTask.id)
  assert.equal(downstream.group_id, '发布')
  assert.equal(downstream.priority, 5)
  const prompt = String(foundOf(dispatcher.calls.filter(callRow => callRow[0] === 'spawn').at(-1))[2])
  // T1：派发提示词不拼前置摘要（避免快照过期），改为子会话 task_detail 现读。
  assert.equal(prompt.includes('【前置任务】'), false)
  assert.match(prompt, /task_detail/)
  const detail = await call(tools, 'task_detail', { task_id: downstream.id }, agentOf(downstream.session_id))
  assert.match(detail, /【前置任务】/)
  assert.match(detail, /前置已完成/)
  assert.match(detail, /dep\.md/)
})

test('依赖：前置运行中时下游 waiting_dep，前置交付（有下游在等 → 自动收）后晋升；前置失败时下游自动失败', async () => {
  const { db, dispatcher, tools } = await setup()
  const first = await call(tools, 'task_create', sampleBrief({ title: '前置A' }))
  assert.match(first, /已派发/)
  const dep = foundOf(listTasks(db).find(task => task.title === '前置A'))
  const second = await call(tools, 'task_create', { ...sampleBrief({ title: '下游B' }), dependsOn: [dep.id] })
  assert.match(second, /等待前置任务/)
  // 0.28.0：回执必须写明「自动晋升、不占回合」，否则协调者会自己盯着等（机制白搭）。
  assert.match(second, /自动晋升/)
  assert.match(second, /不占回合/)
  const waiting = foundOf(listTasks(db).find(task => task.title === '下游B'))
  assert.equal(waiting.status, 'waiting_dep')
  assert.equal(dispatcher.calls.filter(callRow => callRow[0] === 'spawn').length, 1)

  await call(tools, 'task_report', { task_id: dep.id, status: 'done', summary: 'A 完成' }, agentOf(dep.session_id))
  await new Promise(resolve => setTimeout(resolve, 10))
  // A（2026-12-05）：交付时仍有下游在等 → 自动收成 done（不必再 close），下游随即晋升。
  const closed = getTask(db, dep.id)
  assert.equal(closed.status, 'done')
  assert.equal(closed.accepted_by, 'chain')
  const promoted = foundOf(listTasks(db).find(task => task.title === '下游B'))
  assert.equal(promoted.status, 'running')
  assert.equal(dispatcher.calls.filter(callRow => callRow[0] === 'spawn').length, 2)

  const third = await call(tools, 'task_create', sampleBrief({ title: '前置C' }))
  assert.match(third, /已派发/)
  const depC = foundOf(listTasks(db).find(task => task.title === '前置C'))
  const fourth = await call(tools, 'task_create', { ...sampleBrief({ title: '下游D' }), dependsOn: [depC.id] })
  assert.match(fourth, /等待前置任务/)
  const failedDown = foundOf(listTasks(db).find(task => task.title === '下游D'))
  await call(tools, 'task_message', { action: 'stop', task_id: depC.id })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(getTask(db, failedDown.id).status, 'failed')
  assert.match(String(getTask(db, failedDown.id).error), /前置任务未完成/)
})

test('优先级：高优先级任务先派发', async () => {
  const { db, dispatcher, tools, queue } = await setup({ limit: 1 })
  const low = await call(tools, 'task_create', { ...sampleBrief({ title: '低优先级' }), priority: 1 })
  assert.match(low, /已派发/)
  const high = await call(tools, 'task_create', { ...sampleBrief({ title: '高优先级' }), priority: 9 })
  assert.match(high, /排队/)
  dispatcher.release()
  await queue.pump()
  const prompts = dispatcher.calls.filter(callRow => callRow[0] === 'spawn').map(callRow => callRow[2])
  assert.ok(prompts.length >= 2)
  const highTask = foundOf(listTasks(db).find(task => task.title === '高优先级'))
  // brief 是纯指引：用【任务引用】确认派发的是高优先级那条，而不是靠标题。
  assert.match(String(foundOf(prompts.at(-1))), new RegExp(`【任务引用】${highTask.ref}`))
})

// 行为变更（0.16）：写域重叠默认按 sameDirGuard=require 拒绝，不再只是 advisory。
// 这里锁住 off 档的旧口径（显式关掉防护时仍只提示），新的默认行为在 test/write/write-guard.test.js。
test('写域冲突在 sameDirGuard=off 时退回 advisory 提示；同组任务可按 group 过滤看进度', async () => {
  const { db, tools } = await setup({ config: { sameDirGuard: 'off' } })
  await call(tools, 'task_create', { ...sampleBrief({ title: '写域A' }), writeScopes: ['src/api'], group: 'G' })
  const second = await call(tools, 'task_create', { ...sampleBrief({ title: '写域B' }), writeScopes: ['src'], group: 'G' })
  assert.match(second, /已派发/)
  assert.match(second, /写域与活跃任务冲突/)
  const list = await call(tools, 'task_list', { group: 'G', active: true })
  assert.match(list, /组「G」/)
  assert.match(list, /写域A/)
  assert.match(list, /写域B/)
  assert.equal(listTasks(db).filter(task => task.group_id === 'G').length, 2)
})

test('依赖校验：不存在或已失败的前置任务不能作为依赖', async () => {
  const { db, tools } = await setup()
  const missing = await call(tools, 'task_create', { ...sampleBrief({ title: '缺前置' }), dependsOn: ['t-nope'] })
  assert.match(missing, /前置任务引用无效/)
  const failed = createTask(db, { brief: sampleBrief({ title: '失败前置' }), coordinatorSession: 's-1' })
  transition(db, failed.id, 'failed', { error: 'boom' })
  const rejected = await call(tools, 'task_create', { ...sampleBrief({ title: '依赖失败前置' }), dependsOn: [failed.id] })
  assert.match(rejected, /不能作为依赖/)
})

test('task_message action:retry 保留依赖/分组/写域/优先级', async () => {
  const { db, tools } = await setup()
  const dep = createTask(db, { brief: sampleBrief({ title: '已完成前置' }), coordinatorSession: 's-1' })
  transition(db, dep.id, 'running', { sessionId: 'c-dep', target: 'c-dep' })
  markDone(db, dep.id)
  const old = createTask(db, {
    brief: sampleBrief({ title: '待重派' }), coordinatorSession: 's-1',
    dependsOn: [dep.id], groupId: 'G', writeScopes: ['src'], priority: 3, status: 'pending',
  })
  transition(db, old.id, 'failed', { error: 'boom' })
  const text = await call(tools, 'task_message', { action: 'retry', task_id: old.id })
  assert.match(text, /已重派/)
  const retried = foundOf(listTasks(db).find(task => task.retry_of === old.id))
  assert.deepEqual(retried.depends_on, [dep.id])
  assert.equal(retried.group_id, 'G')
  assert.deepEqual(retried.write_scopes, ['src'])
  assert.equal(retried.priority, 3)
})

test('task_list view:inbox 汇总待你决定，并带出 blocked 的问题/选项', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '要拍板' }))
  const task = foundOf(listTasks(db).find(item => item.title === '要拍板'))
  await call(tools, 'task_report', {
    task_id: task.id, status: 'blocked', summary: '两个方案都行',
    question: '选哪个方案？', options: ['方案A', '方案B'],
  }, agentOf(task.session_id))
  const saved = getTask(db, task.id)
  assert.equal(saved.question, '选哪个方案？')
  assert.deepEqual(saved.options, ['方案A', '方案B'])
  const inbox = await call(tools, 'task_list', { view: 'inbox' })
  assert.match(inbox, /【待你决定】1/)
  assert.match(inbox, /选哪个方案/)
  assert.match(inbox, /方案A \/ 方案B/)
  const status = await call(tools, 'task_status', { task_id: task.id })
  assert.match(status, /问题：选哪个方案/)
})

test('连续 progress 达到 stallRounds 时推一条「可能卡住」通知，不重复刷', async () => {
  const { db, notifier, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '卡住任务' }))
  const task = foundOf(listTasks(db).find(item => item.title === '卡住任务'))
  for (let index = 0; index < 4; index += 1) {
    await call(tools, 'task_report', { task_id: task.id, status: 'progress', summary: `第 ${index + 1} 次` }, agentOf(task.session_id))
  }
  const stalled = notifier.pushed.filter(item => item.status === 'stalled')
  assert.equal(stalled.length, 1)
  assert.match(String(stalled[0].summary), /连续 3 次/)
  assert.equal(getTask(db, task.id).progress_count, 4)
})

test('M1 分层：done 只沉淀 task-log（一行、无产物清单），不注入下个 brief，context 检索仍能查到', async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '登录修复', goal: '修复登录' }))
  const task = foundOf(listTasks(db).find(item => item.title === '登录修复'))
  // 真实回报常见形态：一句结论 + 一串产物路径 + 一段贴回来的代码。
  const summary = [
    '替换了登录校验逻辑。',
    'C:\\work\\a\\src\\login.js',
    'C:\\work\\a\\src\\session.js',
    'C:\\work\\a\\test\\login.test.js',
    '```js',
    'console.log("debug dump")',
    '```',
  ].join('\n')
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary }, agentOf(task.session_id))

  const rows = db.prepare('SELECT kind, text FROM memories').all()
  const logs = rows.filter(row => row.kind === 'task-log')
  assert.equal(logs.length, 1)
  const logText = String(logs[0].text)
  assert.ok(logText.length <= 180)
  assert.equal(rows.some(row => row.kind === 'task-done'), false) // 新写入不再是旧 kind
  assert.match(logText, /登录修复/)
  assert.equal(logText.includes('login.js'), false) // 不落产物路径清单
  assert.equal(logText.includes('console.log'), false) // 不落 verbatim 代码
  assert.equal(rows.some(row => row.kind === 'lesson'), false) // 没有经验标记就不造 lesson

  // 下个同类任务：日志层不进详情（brief 本身已不含经验，详情里也只有事实层）。
  await call(tools, 'task_create', sampleBrief({ title: '再修登录', goal: '修复登录' }))
  const next = foundOf(listTasks(db).find(item => item.title === '再修登录'))
  const prompts = dispatcher.calls.filter(callRow => callRow[0] === 'spawn').map(callRow => callRow[2])
  assert.equal(prompts.length, 2)
  assert.doesNotMatch(String(prompts[1]), /【历史经验】/)
  const detail = await call(tools, 'task_detail', { task_id: next.id }, agentOf(next.session_id))
  assert.doesNotMatch(detail, /【历史经验】/)
  assert.doesNotMatch(detail, /替换了登录校验逻辑/)

  // 显式查历史时日志层可见，单独成块并标出层（P0：task-log 不再混进【记忆】块）
  const found = await call(tools, 'context', { mode: 'history', query: '登录校验' })
  assert.match(found, /【任务日志】/)
  assert.match(found, /\[日志\]/)
  assert.match(found, /登录修复/)
})

test('M1 分层：done 摘要里的经验分句蒸馏成 lesson 原子事实并进后续任务详情；verbatim/命令不注入', async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '登录修复', goal: '修复登录' }))
  const task = foundOf(listTasks(db).find(item => item.title === '登录修复'))
  const summary = [
    '结论：登录模块先查半成品再动手。',
    '经验：小步提交避免一次改太多。',
    '> 用户原话：把完整日志贴给我。',
    '$ npm test -- --watch',
  ].join('\n')
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary }, agentOf(task.session_id))

  const lessons = db.prepare("SELECT text FROM memories WHERE kind = 'lesson'").all().map(row => row.text)
  assert.equal(lessons.length, 2)
  assert.ok(lessons.every(text => String(text).length <= 160))
  assert.equal(lessons.some(text => String(text).includes('先查半成品')), true)

  await call(tools, 'task_create', sampleBrief({ title: '再修登录', goal: '登录异常' }))
  const next = foundOf(listTasks(db).find(item => item.title === '再修登录'))
  const prompt = String(foundOf(dispatcher.calls.filter(callRow => callRow[0] === 'spawn')[1])[2])
  // T1：经验不进 brief 提示词，只进 task_detail（stateDir 缺失时是内联块降级）。
  assert.doesNotMatch(prompt, /【历史经验】/)
  assert.doesNotMatch(prompt, /先查半成品/)
  const detail = await call(tools, 'task_detail', { task_id: next.id }, agentOf(next.session_id))
  assert.match(detail, /【历史经验】/)
  assert.match(detail, /先查半成品/)
  assert.match(detail, /\[经验\]/)
  assert.doesNotMatch(detail, /任务「登录修复」完成/) // 日志层不注入
  assert.doesNotMatch(detail, /用户原话：把完整日志贴给我/)
  assert.doesNotMatch(detail, /npm test -- --watch/)
})

test('M1 写入即蒸馏：memory_note 去代码块与命令日志，长文本截断为原子事实', async () => {
  const { db, tools } = await setup()
  const raw = '登录统一走 session cookie。\n```js\nconsole.log(1)\n```\n补充：' + '很长的背景'.repeat(60)
  const noted = await call(tools, 'memory_note', { text: raw, kind: 'lesson' })
  assert.match(noted, /已记住/)
  const row = db.prepare('SELECT kind, text FROM memories').all()[0]
  const rowText = String(row.text)
  assert.equal(row.kind, 'lesson')
  assert.ok(rowText.length <= 160)
  assert.equal(rowText.includes('console.log'), false)
  assert.match(rowText, /session cookie/)
  // 幂等：蒸馏后的同一条不会重复写
  const again = await call(tools, 'memory_note', { text: raw, kind: 'lesson' })
  assert.match(again, /已经记过/)
})

test('没传 checks：brief 不写 checks 键、没有验收记录，行为与今天一致', async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '无检查', target: tempDir() }))
  const task = foundOf(listTasks(db).find(item => item.title === '无检查'))
  assert.equal('checks' in task.brief, false)
  assert.equal(task.acceptance, null)
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, agentOf(task.session_id))
  assert.equal(getTask(db, task.id).status, 'delivered')
  assert.equal(dispatcher.calls.some(row => row[0] === 'spawn'), true)
  db.close()
})

test('task_create.checks：全部通过才交付，验收证据入台账、kind=acceptance 消息、task_status 可见', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const { db, tools } = await setup()
  const target = tempDir()
  const created = await call(tools, 'task_create', sampleBrief({
    title: '带验收',
    target,
    checks: [{ name: '单测', command: [process.execPath, '-e', 'process.exit(0)'] }],
  }))
  assert.match(created, /验收：已配置 1 条可执行检查/)
  const task = foundOf(listTasks(db).find(item => item.title === '带验收'))
  assert.equal(getTask(db, task.id).acceptance, null, '创建时不跑检查')
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task.session_id))
  assert.match(detail, /【可执行检查】/)
  assert.match(detail, /单测：/)

  const text = await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '改完了' }, agentOf(task.session_id))
  assert.match(text, /验收：1\/1 通过/)
  const after = getTask(db, task.id)
  assert.equal(after.status, 'delivered')
  assert.ok(after.acceptance, '应有验收记录')
  assert.equal(after.acceptance.ok, true)
  // P0-1：验收证据带上本轮轮次（结算侧据此判断证据是否属于本轮）。
  assert.equal(after.acceptance.attempts, after.attempts)
  assert.equal(after.acceptance.total, 1)
  assert.equal(after.acceptance.passed, 1)
  assert.equal(recordOf(after.acceptance.results[0]).name, '单测')
  assert.equal(recordOf(after.acceptance.results[0]).exitCode, 0)
  assert.equal(after.acceptance.cwd, target)
  const acceptanceMessage = recentMessages(db, task.id, 10).find(row => row.kind === 'acceptance')
  assert.ok(acceptanceMessage, '通过也要留一条 kind=acceptance 消息（证据）')
  assert.match(acceptanceMessage.rendered, /验收通过/)
  const status = await call(tools, 'task_status', { task_id: task.id })
  assert.match(status, /验收：1\/1 通过/)
  db.close()
})

test('task_create.checks：任一失败即拒绝交付（保持 running、不登记产物、不发交付通知）', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const { db, notifier, tools } = await setup()
  const target = tempDir()
  await call(tools, 'task_create', sampleBrief({
    title: '会失败',
    target,
    checks: [{
      name: '单测',
      command: [process.execPath, '-e', 'console.error("boom");process.exit(2)'],
    }],
    artifacts: undefined,
  }))
  const task = foundOf(listTasks(db).find(item => item.title === '会失败'))
  const text = await call(tools, 'task_report', {
    task_id: task.id,
    status: 'done',
    summary: '完成',
    artifacts: [{ path: 'out.md', label: '结果' }],
  }, agentOf(task.session_id))
  assert.match(text, /验收未通过/)
  assert.match(text, /退出码 2/)
  assert.match(text, /boom/)
  assert.match(text, /状态不变/)
  const after = getTask(db, task.id)
  assert.equal(after.status, 'running', '拒绝交付：状态不变')
  assert.equal(after.delivered_at, null)
  assert.ok(after.acceptance, '应有验收记录')
  assert.equal(after.acceptance.ok, false)
  assert.equal(recordOf(after.acceptance.results[0]).exitCode, 2)
  assert.deepEqual(after.artifacts, [], '拒绝交付时不登记产物')
  assert.ok(recentMessages(db, task.id, 10).some(row => row.kind === 'acceptance'))
  assert.equal(notifier.pushed.some(item => item.status === 'delivered'), false, '拒绝交付不发交付通知')
  db.close()
})

test('task_create.checks：命令不存在默认拒绝；skipIfMissing:true 跳过而不卡交付', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const target = tempDir()
  const strict = await setup()
  await call(strict.tools, 'task_create', sampleBrief({
    title: '缺命令', target, checks: [{ name: '缺', command: ['orch-definitely-no-such-command-xyz'] }],
  }))
  const strictTask = foundOf(listTasks(strict.db).find(item => item.title === '缺命令'))
  const strictText = await call(strict.tools, 'task_report', {
    task_id: strictTask.id, status: 'done', summary: '完成',
  }, agentOf(strictTask.session_id))
  assert.match(strictText, /命令不存在/)
  assert.equal(getTask(strict.db, strictTask.id).status, 'running')
  strict.db.close()

  const lenient = await setup()
  await call(lenient.tools, 'task_create', sampleBrief({
    title: '缺命令跳过',
    target,
    checks: [{ name: '缺', command: ['orch-definitely-no-such-command-xyz'], skipIfMissing: true }],
  }))
  const lenientTask = foundOf(listTasks(lenient.db).find(item => item.title === '缺命令跳过'))
  const lenientText = await call(lenient.tools, 'task_report', {
    task_id: lenientTask.id, status: 'done', summary: '完成',
  }, agentOf(lenientTask.session_id))
  assert.match(lenientText, /验收：0\/1 通过（跳过 1 条）/)
  const after = getTask(lenient.db, lenientTask.id)
  assert.equal(after.status, 'delivered')
  assert.ok(after.acceptance, '应有验收记录')
  assert.equal(after.acceptance.skipped, 1)
  lenient.db.close()
})

test('task_create.checks：非法形状 / 没有 target 直接报错且不建任务、不 spawn', async () => {
  const { db, dispatcher, tools } = await setup()
  const bad = await call(tools, 'task_create', sampleBrief({
    title: '坏检查', target: tempDir(), checks: [{ command: 'pnpm test' }],
  }))
  assert.match(bad, /checks 不合法/)
  assert.match(bad, /argv 数组/)
  const noTarget = await call(tools, 'task_create', sampleBrief({ title: '没目录', checks: [{ command: ['node'] }] }))
  assert.match(noTarget, /checks 需要 target/)
  const badTimeout = await call(tools, 'task_create', sampleBrief({
    title: '坏超时', target: tempDir(), checks: [{ command: ['node'], timeoutMs: 999 }],
  }))
  assert.match(badTimeout, /timeoutMs 必须在/)
  assert.equal(listTasks(db).length, 0)
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

test('task_report：brief 里的 checks 坏了 → 拒绝交付（fail-closed），不静默当没配', async () => {
  const { db, tools } = await setup()
  const task = createTask(db, {
    brief: { title: '坏验收', goal: 'g', acceptance: ['a'], checks: [{ command: 'pnpm test' }] },
    coordinatorSession: 's-1',
  })
  transition(db, task.id, 'running', { sessionId: 'c-bad', target: 'c-bad' })
  const text = await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, { agent: { id: 'c-bad' } })
  assert.match(text, /验收配置不可解析/)
  assert.match(text, /argv 数组/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(getTask(db, task.id).acceptance, null)
  assert.ok(recentMessages(db, task.id, 10).some(row => row.kind === 'acceptance'))
  db.close()
})

test('P0-1 集成：验收失败后子会话结束回合，结算不落 delivered（落 failed 并写明原因）', async () => {
  const failedRun = async () => ({
    ranAt: Date.now(),
    cwd: '/w',
    ok: false,
    total: 1,
    passed: 0,
    skipped: 0,
    failed: 1,
    results: [{
      name: 'c1', command: 'node --test', argv: ['node', '--test'], ok: false, exitCode: 2, signal: null,
      timedOut: false, skipped: false, missing: false, truncated: false, durationMs: 5, outputTail: 'boom', error: null,
    }],
  })
  const { db, tools } = await setup({ runAcceptance: failedRun })
  const target = tempDir()
  await call(tools, 'task_create', sampleBrief({
    title: '验收会失败', target, checks: [{ name: 'c1', command: ['node', '--test'] }],
  }))
  const task = foundOf(listTasks(db).find(item => item.title === '验收会失败'))
  const rejected = await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '完成' }, agentOf(task.session_id))
  assert.match(rejected, /验收未通过/)
  const afterReport = getTask(db, task.id)
  assert.equal(afterReport.status, 'running', '验收失败：task_report 不迁移状态')
  assert.ok(afterReport.acceptance, '应有验收记录')
  assert.equal(afterReport.acceptance.attempts, afterReport.attempts, '证据要带本轮 attempts')

  // 子会话随后结束回合（平台结算）：同一 db 上真实结算，绝不能再把它洗成「已交付待确认」。
  const pushed: NotifyItem[] = []
  const reporter = createSettlementReporter({ db, notifier: { push: (item: NotifyItem) => { pushed.push(item) } } })
  const settled = reporter.report({ taskId: task.id, stopReason: 'completed', output: [{ type: 'text', text: '做完了' }] })
  assert.equal(settledOf(settled).to, 'failed')
  assert.equal(getTask(db, task.id).status, 'failed')
  assert.match(String(getTask(db, task.id).error), /本轮验收未通过/)
  assert.equal(pushed.at(-1)?.status, 'failed')
  db.close()
})

test('task_create.checks：与只读/沙箱策略一致——sandbox:"readonly" 任务不接受 checks', async () => {
  const { db, dispatcher, tools } = await setup()
  const text = await call(tools, 'task_create', sampleBrief({
    title: '只读带检查', sandbox: 'readonly', target: tempDir(), checks: [{ command: ['node', '--test'] }],
  }))
  assert.match(text, /只读任务不接受 checks/)
  assert.equal(listTasks(db).length, 0)
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

test('task_report schema 没有命令字段：验收命令只能来自协调者的 task_create', async () => {
  const { db, tools } = await setup()
  const keys = Object.keys(tools.task_report.parameters.properties)
  for (const forbidden of ['command', 'checks', 'acceptance', 'argv', 'timeoutMs']) {
    assert.equal(keys.includes(forbidden), false, `task_report 不应有 ${forbidden} 参数`)
  }
  assert.equal(tools.task_create.parameters.properties.checks.type, 'array')
  assert.match(JSON.stringify(tools.task_create.parameters.properties.checks), /argv 数组/)
  db.close()
})

test('task_report.failure：结构化落库；不可用结构拒绝且不迁移状态/不覆盖旧快照', async () => {
  const { db, tools } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '失败回报' }))
  const task = foundOf(listTasks(db).find(item => item.title === '失败回报'))
  const worker = agentOf(task.session_id)
  const ok = await call(tools, 'task_report', {
    task_id: task.id,
    status: 'progress',
    summary: 'git add 被拒，先继续只读排查',
    failure: {
      tool: 'pwsh',
      code: 'COMMAND_PERMISSION_DENIED',
      category: 'git_index_write_denied',
      message: "git : fatal: Unable to create 'C:/Users/72489/x/.git/index.lock': Permission denied",
      exit_code: 0,
      retryable: false,
      action: 'inspect_acl_or_sandbox',
    },
  }, worker)
  assert.match(ok, /progress 回报/)
  const saved = getTask(db, task.id)
  const savedFailure = recordOf(saved.last_failure)
  assert.equal(savedFailure.tool, 'pwsh')
  assert.equal(savedFailure.category, 'git_index_write_denied')
  assert.equal(savedFailure.exit_code, 0)
  assert.equal(String(savedFailure.head).includes('72489'), false)

  const messagesBefore = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n
  const bad = await call(tools, 'task_report', {
    task_id: task.id,
    status: 'blocked',
    summary: '这次结构坏了',
    failure: { retryable: true },
  }, worker)
  assert.match(bad, /failure 结构不可用/)
  const unchanged = getTask(db, task.id)
  assert.equal(unchanged.status, saved.status, '坏结构不能迁移任务状态')
  assert.equal(unchanged.question, saved.question)
  assert.equal(recordOf(unchanged.last_failure).code, savedFailure.code, '坏结构不能覆盖已有快照')
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n, messagesBefore,
    '坏结构不能落回报消息')
  db.close()
})

// —— P2-4（D6）：官方 Team 板只读关联 ——
// task_create 只做**只读**校验并把官方任务 id/revision 记进台账；反写发生在确认交付时（见 team-board/delivered 测试）。

const fakeTeamBoard = ({ fail }: { fail?: unknown } = {}) => {
  const calls: Call[] = []
  return {
    calls,
    link(agent: unknown, teamTaskId: string) {
      const agentId = agent !== null && typeof agent === 'object' && 'id' in agent && typeof agent.id === 'string' ? agent.id : null
      calls.push(['link', agentId, teamTaskId])
      if (fail !== undefined) return fail
      return { ok: true, task: { id: teamTaskId, revision: 2, status: 'in_progress', subject: '官方任务' }, note: '' }
    },
  }
}

test('task_create.teamTaskId：只读校验并记 revision（brief 快照与台账都有），响应里有「官方板」提示', async () => {
  const board = fakeTeamBoard()
  const { db, tools } = await setup({ teamBoard: board })
  const text = await call(tools, 'task_create', { ...sampleBrief({ title: '关联官方板' }), teamTaskId: ' task-3 ' })
  assert.match(text, /已派发/)
  assert.match(text, /官方板：已关联「task-3」/)
  assert.deepEqual(board.calls, [['link', 's-1', 'task-3']], '只读调用一次，且带的是协调者 agent')
  const task = foundOf(listTasks(db).find(item => item.title === '关联官方板'))
  assert.equal(task.team_task_id, 'task-3')
  assert.equal(task.team_task_revision, 2)
  assert.equal(task.brief.teamTaskId, ' task-3 ', 'brief 保留原始入参快照（与其它参数同口径）')
  db.close()
})

test('task_create.teamTaskId：官方板拒绝/未装配时明确报错、不建任务、不派发', async () => {
  // 未装配（宿主缺 agentTeams）：不静默忽略参数。
  const noBoard = await setup()
  const first = await call(noBoard.tools, 'task_create', { ...sampleBrief({ title: '没装配' }), teamTaskId: 'task-3' })
  assert.match(first, /官方 Team 任务关联失败/)
  assert.match(first, /agentTeams/)
  assert.equal(listTasks(noBoard.db).length, 0)
  assert.equal(noBoard.dispatcher.calls.length, 0)
  noBoard.db.close()

  // 官方板明确拒绝（不存在/已完成/未开启）：原样转达原因。
  const rejected = await setup({
    teamBoard: fakeTeamBoard({ fail: { ok: false, code: 'TEAM_TASK_NOT_FOUND', reason: '官方板上没有任务「task-9」；现有：task-3' } }),
  })
  const second = await call(rejected.tools, 'task_create', { ...sampleBrief({ title: '不存在' }), teamTaskId: 'task-9' })
  assert.match(second, /官方 Team 任务关联失败：官方板上没有任务「task-9」/)
  assert.equal(listTasks(rejected.db).length, 0)
  rejected.db.close()
})

test('task_create.teamTaskId：空串等价于没传（普通任务行为逐字不变）', async () => {
  const board = fakeTeamBoard()
  const { db, tools } = await setup({ teamBoard: board })
  const text = await call(tools, 'task_create', { ...sampleBrief({ title: '没关联' }), teamTaskId: '   ' })
  assert.match(text, /已派发/)
  assert.doesNotMatch(text, /官方板/)
  assert.deepEqual(board.calls, [])
  assert.equal(foundOf(listTasks(db).find(item => item.title === '没关联')).team_task_id, null)
  db.close()
})

test('task_status：关联了官方任务才多一行（带创建时 revision 与 CAS 说明）', async () => {
  const { db, tools } = await setup({ teamBoard: fakeTeamBoard() })
  await call(tools, 'task_create', { ...sampleBrief({ title: '关联状态' }), teamTaskId: 'task-3' })
  const linked = foundOf(listTasks(db).find(item => item.title === '关联状态'))
  const linkedText = await call(tools, 'task_status', { task_id: linked.id })
  assert.match(linkedText, /官方 Team 任务：task-3（创建时 revision 2；确认交付时按 CAS 反写完成，冲突只提示）/)

  await call(tools, 'task_create', sampleBrief({ title: '没关联状态' }))
  const plain = foundOf(listTasks(db).find(item => item.title === '没关联状态'))
  const plainText = await call(tools, 'task_status', { task_id: plain.id })
  assert.doesNotMatch(plainText, /官方 Team 任务/)
  db.close()
})

test('task_message retry：官方板关联跟着原任务复制（重派不丢确认反写目标）', async () => {
  const { db, tools } = await setup({ teamBoard: fakeTeamBoard() })
  await call(tools, 'task_create', { ...sampleBrief({ title: '重派关联' }), teamTaskId: 'task-3' })
  const original = foundOf(listTasks(db).find(item => item.title === '重派关联'))
  transition(db, original.id, 'failed', { error: 'boom' })
  const text = await call(tools, 'task_message', { action: 'retry', task_id: original.id })
  assert.match(text, /已重派/)
  const retried = foundOf(listTasks(db).find(item => item.id !== original.id && item.title === '重派关联'))
  assert.equal(retried.team_task_id, 'task-3')
  assert.equal(retried.team_task_revision, 2)
  db.close()
})

// ---- P0 记忆优化（t-3e27f4b4）：检索范围 / 分块 / 白名单 / worktree 归一 ----

test('P0-a/P0-b context history：首行【检索范围】，project 多键与 all 合并，未知名报警告', async () => {
  const { db, tools } = await setup()
  const a = tempDir()
  const b = tempDir()
  await call(tools, 'memory_note', { text: '甲项目登录用 cookie', kind: 'decision', project: a })
  await call(tools, 'memory_note', { text: '乙项目登录用 token', kind: 'decision', project: b })

  // 不传 project：只查 global —— 首行必须写明「未含项目记忆」，不能让人以为「没有历史」。
  const plain = await call(tools, 'context', { mode: 'history', query: '登录' })
  assert.equal(plain.split('\n')[0], '【检索范围】global（未含项目记忆）')
  assert.equal(plain.includes('甲项目'), false)

  const one = await call(tools, 'context', { mode: 'history', query: '登录', project: a })
  assert.equal(one.split('\n')[0], `【检索范围】project: ${projectKeyOf(a)}｜+ global（跨项目记忆）`)
  assert.match(one, /甲项目/)
  assert.equal(one.includes('乙项目'), false)

  const merged = await call(tools, 'context', { mode: 'history', query: '登录', project: [a, b] })
  const mergedLine = merged.split('\n')[0]
  assert.ok(mergedLine.includes(projectKeyOf(a)), mergedLine)
  assert.ok(mergedLine.includes(projectKeyOf(b)), mergedLine)
  assert.match(merged, /甲项目/)
  assert.match(merged, /乙项目/)

  const all = await call(tools, 'context', { mode: 'history', query: '登录', project: 'all' })
  assert.equal(all.split('\n')[0], '【检索范围】all（全部项目记忆）')
  assert.match(all, /甲项目/)
  assert.match(all, /乙项目/)

  // 未知名项目：一行警告，不再静默回落。
  const unknown = await call(tools, 'context', { mode: 'history', query: '登录', project: '不存在的项目名' })
  assert.equal(unknown.split('\n')[0], '【检索范围】global（未含项目记忆）')
  assert.match(unknown, /【警告】未找到项目「不存在的项目名」/)
  db.close()
})

test('P0-b 项目名匹配多个工作区：给「请传绝对目录」的可执行警告，不猜一个', async () => {
  const a = tempDir()
  const b = tempDir()
  const { tools } = await setup({
    workspaces: { list: () => [{ id: 'w1', title: 'alpha', path: a }, { id: 'w2', title: 'beta', path: b }] },
  })
  const text = await call(tools, 'context', { mode: 'history', query: '登录', project: 'alpha beta' })
  assert.equal(text.split('\n')[0], '【检索范围】global（未含项目记忆）')
  assert.match(text, /【警告】项目名「alpha beta」匹配多个工作区/)
  assert.ok(text.includes(a), text)
  assert.ok(text.includes(b), text)
})

test('P0 检索分块：task-log 单独成块、最多 2 条、排在事实层【记忆】之后', async () => {
  const { db, tools } = await setup({ stateDir: tempDir() })
  await call(tools, 'memory_note', { text: '登录模块统一走 session cookie', kind: 'decision' })
  for (const title of ['登录甲', '登录乙', '登录丙']) {
    await call(tools, 'task_create', sampleBrief({ title, goal: '修复登录' }))
    const task = foundOf(listTasks(db).find(item => item.title === title))
    await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '改了登录逻辑' }, agentOf(task.session_id))
  }
  const found = await call(tools, 'context', { mode: 'history', query: '登录', limit: 5 })
  assert.ok(found.includes('【记忆】'), found)
  assert.ok(found.includes('【任务日志】'), found)
  assert.ok(found.indexOf('【记忆】') < found.indexOf('【任务日志】'), '事实层必须排在日志层之前')
  const logLines = found.split('\n').filter(line => line.includes('[日志]'))
  assert.equal(logLines.length, 2) // 最多 2 条，不占事实层槽位
  assert.match(found, /最多 2 条/)
  db.close()
})

test('P0 project 白名单：docs/ARCHITECTURE.md 默认前 1200 字，include 给前 4000 字，未知 include 有提示', async () => {
  const project = tempDir()
  mkdirSync(join(project, 'docs'), { recursive: true })
  writeFileSync(join(project, 'docs', 'ARCHITECTURE.md'), `# 架构\n${'决策正文。'.repeat(1200)}`, 'utf8')
  const { tools } = await setup()
  const architectureOf = (text: string): string => {
    const start = text.indexOf('【架构】')
    if (start === -1) return ''
    const rest = text.slice(start)
    const next = rest.indexOf('\n【', '【架构】'.length)
    return next === -1 ? rest : rest.slice(0, next)
  }
  const plain = await call(tools, 'context', { mode: 'project', target: project })
  assert.match(plain, /【架构】docs\/ARCHITECTURE\.md（前 1200 字/)
  const plainArch = architectureOf(plain)
  assert.ok(plainArch.length > 0)
  assert.ok(plainArch.length <= 1200 + 120, `默认架构段应受 1200 字约束：${plainArch.length}`)

  const deep = await call(tools, 'context', { mode: 'project', target: project, include: ['docs/ARCHITECTURE.md'] })
  assert.match(deep, /include 显式包含/)
  const deepArch = architectureOf(deep)
  assert.ok(deepArch.length > plainArch.length)
  assert.ok(deepArch.length <= 4000 + 120, `include 架构段应受 4000 字约束：${deepArch.length}`)

  const unknown = await call(tools, 'context', { mode: 'project', target: project, include: ['docs/SECRET.md'] })
  assert.match(unknown, /【提示】include 只支持 docs\/ARCHITECTURE\.md/)
  // 白名单外不读：放个 .env 也不会出现。
  writeFileSync(join(project, '.env'), 'SECRET=should-not-appear', 'utf8')
  const again = await call(tools, 'context', { mode: 'project', target: project })
  assert.equal(again.includes('should-not-appear'), false)
})

test('P0 worktree 记忆归一：done 的 projectKey 取 brief.target（不用检出目录），无 target 时退 repo_root', async () => {
  const { db, tools } = await setup()
  const target = tempDir()
  const checkout = join(target, '.agents', 'worktrees', 't-12345678')
  mkdirSync(checkout, { recursive: true })
  const brief = { ...sampleBrief({ title: '隔离任务', goal: '修一下' }), target }
  const isolated = createTask(db, { brief, coordinatorSession: 's-1' })
  transition(db, isolated.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  setTaskWorktree(db, isolated.id, { state: 'requested', repoRoot: target })
  setTaskWorktree(db, isolated.id, { state: 'created', repoRoot: target, targetDir: checkout })
  await call(tools, 'task_report', { task_id: isolated.id, status: 'done', summary: '改了实现' }, { agent: { id: 'c-1' } })
  const keys = db.prepare('SELECT DISTINCT project_key FROM memories').all().map(row => row.project_key)
  assert.deepEqual(keys, [projectKeyOf(target)])
  assert.equal(keys.includes(projectKeyOf(checkout)), false)

  // 没有 brief.target（老任务/无目标派发）时退到源仓库根，而不是检出目录。
  const orphanBrief = sampleBrief({ title: '无目标隔离任务', goal: '修一下' })
  const noTarget = createTask(db, { brief: orphanBrief, coordinatorSession: 's-1' })
  transition(db, noTarget.id, 'running', { sessionId: 'c-2', target: 'c-2' })
  setTaskWorktree(db, noTarget.id, { state: 'requested', repoRoot: target })
  setTaskWorktree(db, noTarget.id, { state: 'created', repoRoot: target, targetDir: checkout })
  await call(tools, 'task_report', { task_id: noTarget.id, status: 'done', summary: '又改了实现' }, { agent: { id: 'c-2' } })
  const second = db.prepare('SELECT DISTINCT project_key FROM memories').all().map(row => row.project_key)
  assert.deepEqual(second, [projectKeyOf(target)])
  db.close()
})

// ---------------------------------------------------------------------------
// 0.36.0 多协调者（用户 2026-11-26 拍板）：要求 task_* 对名单成员一视同仁、归属记实际派活的协调者、
// 追问/续跑把任务的协调者交给派发层（创建者离线时给可读失败，不回落主协调者）。
// ---------------------------------------------------------------------------

const twoCoordinators = () => ({
  id: 's-1',
  ids: ['s-1', 's-2'],
  live: true,
  anyLive: true,
  coordinators: [{ id: 's-1', primary: true, live: true }, { id: 's-2', primary: false, live: true }],
})

test('多协调者：副协调者也能 task_create，归属记实际派活者；非成员被拒（名单成员判定）', async () => {
  const { db, tools } = await setup({ coordinatorStatus: twoCoordinators })
  const mine = await call(tools, 'task_create', { ...sampleBrief({ title: '副协调者的活' }), allowConcurrent: true }, { agent: { id: 's-2' } })
  assert.match(mine, /副协调者的活/)
  const denied = await call(tools, 'task_create', { title: '外人', goal: 'g', acceptance: ['a'] }, { agent: { id: 's-9' } })
  assert.match(denied, /请从协调者会话操作任务/)
  const tasks = listTasks(db)
  assert.equal(tasks.length, 1, '非成员那一次没有建任务')
  assert.equal(tasks[0].coordinator_session, 's-2', '归属 = 实际派活的协调者，不是主协调者')
  db.close()
})

test('多协调者：memory_note 对副协调者同样放行（全局偏好）；非成员仍走子会话护栏被拒', async () => {
  const { db, tools } = await setup({ coordinatorStatus: twoCoordinators })
  const saved = await call(tools, 'memory_note', { text: '发布前必须问用户', kind: 'preference' }, { agent: { id: 's-2' } })
  assert.match(saved, /已记住|偏好/)
  assert.ok(loadPreferences(db).some(entry => entry.rule === '发布前必须问用户'), '副协调者写的全局偏好要生效')
  const rejected = await call(tools, 'memory_note', { text: '外人的话', kind: 'note' }, { agent: { id: 's-9' } })
  assert.match(rejected, /拒绝/)
  db.close()
})

test('多协调者：追问把任务协调者传给派发层；创建者离线时给可读中文、任务状态不变', async () => {
  const sends: Array<{ target: string, taskId: string | undefined, options: Record<string, unknown> }> = []
  const dispatcher = {
    ...fakeDispatcher(),
    async sendReliable(target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: unknown, access: unknown, options?: Record<string, unknown>) {
      sends.push({ target, taskId, options: options ?? {} })
      const error = new Error('创建这条任务的协调者会话（s-2）当前没打开：请先在左侧会话列表打开它，或把任务重派给当前协调者。') as Error & { code?: string }
      error.code = 'COORDINATOR_OFFLINE'
      throw error
    },
  }
  const { db, tools } = await setup({ coordinatorStatus: twoCoordinators, dispatcher: asDispatcher(dispatcher) })
  const target = tempDir()
  const task = createTask(db, { brief: { ...sampleBrief({ title: '甲' }), target }, coordinatorSession: 's-2' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  const text = await call(tools, 'task_message', { task_id: task.id, action: 'message', message: '再改一版' }, { agent: { id: 's-1' } })
  assert.match(text, /未投递（任务状态不变）/)
  assert.match(text, /创建这条任务的协调者会话（s-2）当前没打开/)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].options.coordinatorSession, 's-2', '派发层必须拿到任务自己的协调者')
  assert.equal(getTask(db, task.id).status, 'running', '创建者离线不改任务状态（等用户打开会话再追问/续跑）')
  db.close()
})

// ── 记忆生命周期（2026-11-29，v2 计划 §4/§5/§11）：检索/注入过滤、审计视图、手工遗忘 ──

test('memory_note 状态事实：回执带取代提示；context 默认隐藏旧说法、includeInvalid 可审计', async () => {
  const { db, tools } = await setup({ stateDir: tempDir() })
  const project = tempDir()
  const first = await call(tools, 'memory_note', { text: '结论：0.35.1 已完整发布（七面全通，无缺口）', kind: 'lesson', project })
  assert.match(first, /已记住/)
  assert.equal(first.includes('取代'), false, '没有旧说法时不提取代')
  const second = await call(tools, 'memory_note', { text: '结论：0.35.2 已完整发布（七面全通，无缺口）', kind: 'lesson', project })
  assert.match(second, /同时取代 1 条旧说法/)
  // 落库：两条都在，旧条 superseded（软失效不删行）。
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories').get()).n, 2)
  assert.equal(rowOf<{ n: number }>(db.prepare("SELECT count(*) AS n FROM memories WHERE status = 'superseded'").get()).n, 1)
  // 默认检索：只有新说法 + 一行隐藏计数。
  const plain = await call(tools, 'context', { mode: 'history', query: '完整发布', project })
  assert.match(plain, /0.35.2/)
  assert.equal(plain.includes('0.35.1'), false)
  assert.match(plain, /【隐藏】另有 1 条失效\/过期记忆未显示（1 条已被取代）/)
  assert.match(plain, /includeInvalid: true/)
  // 审计视图：旧说法可见并标「已失效·被取代」+ 状态事实标 [现状]。
  const audit = await call(tools, 'context', { mode: 'history', query: '完整发布', project, includeInvalid: true })
  assert.match(audit, /0\.35\.1/)
  assert.match(audit, /已失效·被取代/)
  assert.match(audit, /\[现状\]/)
  db.close()
})

test('memory_note 过期同文：回执「已续期」、不新增行，日志带 renewed；空内容回执不再伪装成已记过', async () => {
  const logs: LoggedEvent[] = []
  const { db, tools } = await setup({
    stateDir: tempDir(),
    logger: { log: (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields: { detail: recordOf(fields?.detail) } }) } },
  })
  const project = tempDir()
  const text = '当前版本 0.37.2（npm latest，带 provenance）'
  await call(tools, 'memory_note', { text, kind: 'note', project })
  const row = rowOf<{ id: string, expires_at: number | null }>(db.prepare('SELECT id, expires_at FROM memories ORDER BY rowid DESC LIMIT 1').get())
  assert.ok(row.expires_at !== null, '状态事实写入时应带 TTL')
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(Date.now() - 1, row.id)
  const renewed = await call(tools, 'memory_note', { text, kind: 'note', project })
  assert.match(renewed, /已续期/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories WHERE text = ?').get(text)).n, 1)
  assert.ok(logs.some(item => item.event === 'memory.note' && item.fields.detail.renewed === true))
  const empty = await call(tools, 'memory_note', { text: '```\nconst hidden = 1\n```', kind: 'note', project })
  assert.match(empty, /要记的内容不能为空/, '空内容不得伪装成「已经记过」')
  db.close()
})

test('context history 行带 id 与年龄：memory_note({action:"forget"}) 有可操作目标（默认软删，可审计可恢复）', async () => {
  const { db, tools } = await setup({ stateDir: tempDir() })
  const project = tempDir()
  await call(tools, 'memory_note', { text: '登录模块统一走 session cookie 校验', kind: 'decision', project })
  const listed = await call(tools, 'context', { mode: 'history', query: 'session cookie', project })
  const line = listed.split('\n').find(item => item.includes('session cookie') && item.startsWith('- m-'))
  assert.ok(line !== undefined, listed)
  assert.match(line, /今天/)
  const id = line.slice(2).split(' ')[0]
  const forgotten = await call(tools, 'memory_note', { action: 'forget', id, reason: '写错了' })
  assert.match(forgotten, /已遗忘（软删，可审计可恢复）/)
  // 默认检索不再可见；审计视图标「已遗忘」。
  const plain = await call(tools, 'context', { mode: 'history', query: 'session cookie', project })
  assert.equal(plain.includes('session cookie'), false)
  assert.match(plain, /1 条已归档\/遗忘/)
  const audit = await call(tools, 'context', { mode: 'history', query: 'session cookie', project, includeInvalid: true })
  assert.match(audit, /已遗忘/)
  db.close()
})

test('memory_note 遗忘：硬删必须 hard+confirm；非法/未知 id 给可操作文案；worker 一律拒绝并留审计', async () => {
  const logs: LoggedEvent[] = []
  const target = tempDir()
  const { db, tools } = await setup({
    logger: { log: (event: string, fields?: Record<string, unknown>) => { logs.push({ event, fields: { detail: recordOf(fields?.detail) } }) } },
  })
  await call(tools, 'memory_note', { text: '构建产物只写 dist 目录', kind: 'decision', project: target })
  const id = rowOf<{ id: string }>(db.prepare('SELECT id FROM memories ORDER BY rowid DESC LIMIT 1').get()).id
  assert.match(await call(tools, 'memory_note', { action: 'forget', id: 'not-an-id' }), /id 不合法/)
  assert.match(await call(tools, 'memory_note', { action: 'forget', id: 'm-nothere' }), /找不到这条记忆/)
  assert.match(await call(tools, 'memory_note', { action: 'forget', id, hard: true }), /拒绝硬删除/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories WHERE id = ?').get(id)).n, 1, '没给 confirm 不得物理删')
  // 软删后硬删（先软后硬是推荐路径）。
  assert.match(await call(tools, 'memory_note', { action: 'forget', id }), /已遗忘/)
  assert.match(await call(tools, 'memory_note', { action: 'forget', id }), /已经是失效\/已遗忘状态/)
  assert.match(await call(tools, 'memory_note', { action: 'forget', id, hard: true, confirm: true }), /已硬删除（不可恢复）/)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories WHERE id = ?').get(id)).n, 0)
  assert.ok(logs.some(item => item.event === 'memory.forget' && item.fields.detail.hard === true))
  // 子会话：拒绝 + memory.forget.rejected 审计（预设 keep-only 不含它，执行层再兜一次）。
  const created = await call(tools, 'task_create', { ...sampleBrief({ title: '遗忘测试', goal: 'g' }), target })
  assert.match(created, /已派发/)
  const task = foundOf(listTasks(db).find(item => item.title === '遗忘测试'))
  const denied = await call(tools, 'memory_note', { action: 'forget', id }, agentOf(task.session_id))
  assert.match(denied, /只对协调者开放/)
  assert.ok(logs.some(item => item.event === 'memory.forget.rejected'
    && item.fields.detail.reason === 'worker-denied'))
  db.close()
})

test('worker 写状态事实：同一 TTL 口径落库（expires_at 有值），单任务 3 条上限不变', async () => {
  const { db, tools } = await setup({ stateDir: tempDir() })
  const target = tempDir()
  await call(tools, 'task_create', { ...sampleBrief({ title: '状态事实', goal: 'g' }), target })
  const task = foundOf(listTasks(db).find(item => item.title === '状态事实'))
  const worker = agentOf(task.session_id)
  const saved = await call(tools, 'memory_note', { text: '当前版本 0.37.3（npm latest）', kind: 'note' }, worker)
  assert.match(saved, /已记住（项目：/)
  const row = rowOf<{ expires_at: number | null }>(db.prepare("SELECT expires_at FROM memories WHERE source = 'worker'").get())
  assert.ok(Number.isFinite(Number(row.expires_at)))
  // 护栏不变：第 4 条被拒。
  await call(tools, 'memory_note', { text: '第二条项目记忆', kind: 'note' }, worker)
  await call(tools, 'memory_note', { text: '第三条项目记忆', kind: 'note' }, worker)
  const over = await call(tools, 'memory_note', { text: '第四条项目记忆', kind: 'note' }, worker)
  assert.match(over, /单任务上限 3 条/)
  db.close()
})

test('context history 审计视图：limit=5 也能看到失效块（独立窗口 + 不吃 decision 配额）——F1', async () => {
  const { db, tools } = await setup({ stateDir: tempDir() })
  const project = tempDir()
  // 6 条 active（同关键词）压满 limit=5；2 条失效（一条被取代、一条被遗忘）也命中同关键词。
  for (let index = 0; index < 6; index += 1) {
    await call(tools, 'memory_note', { text: `发布流程经验 ${index}：先跑 check:docs 再打包`, kind: 'note', project })
  }
  await call(tools, 'memory_note', { text: '结论：0.35.1 已完整发布（七面全通，无缺口）', kind: 'lesson', project })
  await call(tools, 'memory_note', { text: '结论：0.35.2 已完整发布（七面全通，无缺口）', kind: 'lesson', project })
  await call(tools, 'memory_note', { text: '发布流程旧约定：先手工跑全量测试', kind: 'note', project })
  const toForget = rowOf<{ id: string }>(db.prepare("SELECT id FROM memories WHERE text LIKE '发布流程旧约定%'").get()).id
  await call(tools, 'memory_note', { action: 'forget', id: toForget })
  const now = Date.now()
  // 把这两条失效行改早，确保「最新 5 条失效」全部是 decision（见下）。
  const supersededLesson = rowOf<{ id: string }>(db.prepare("SELECT id FROM memories WHERE text LIKE '结论：0.35.1%'").get()).id
  db.prepare('UPDATE memories SET created_at = ? WHERE id IN (?, ?)').run(now - 10 * 86_400_000, toForget, supersededLesson)
  // 5 条失效 decision（同关键词、最新）+ 2 条更旧的失效 note：失效池 9 条 > 窗口 5。
  // 审计块若走 active 那套 decision 配额（最多 2 条），这 5 条里会被挤掉 3 条。
  const insertInvalidDecision = (id: string, text: string, createdAt: number) => db.prepare(`INSERT INTO memories
    (id, project_key, kind, text, hash, created_at, status, superseded_by, invalid_reason)
    VALUES (?, ?, 'decision', ?, ?, ?, 'superseded', 'm-newdecision', 'superseded')`)
    .run(id, projectKeyOf(project), text, `hash-fixture-${id}`, createdAt)
  for (let index = 1; index <= 5; index += 1) {
    insertInvalidDecision(`m-olddec00${index}`, `发布流程旧决策 ${index}：先手工发版再补测`, now - index * 3600_000)
  }
  for (let index = 1; index <= 2; index += 1) {
    db.prepare(`INSERT INTO memories
      (id, project_key, kind, text, hash, created_at, status, superseded_by, invalid_reason)
      VALUES (?, ?, 'note', ?, ?, ?, 'superseded', 'm-newdecision', 'superseded')`)
      .run(`m-oldnote00${index}`, projectKeyOf(project), `发布流程旧记录 ${index}：先手工跑全量测试`,
        `hash-fixture-oldnote00${index}`, now - (index + 2) * 86_400_000)
  }
  const audit = await call(tools, 'context', { mode: 'history', query: '发布', project, limit: 5, includeInvalid: true })
  const activeBlock = audit.split('【已失效/过期记忆】')[0].split('【记忆】')[1] ?? ''
  const activeLines = activeBlock.split('\n').filter(line => line.startsWith('- m-'))
  assert.equal(activeLines.length, 5, 'active 结果不应因失效行占位而减少（仍是 limit=5）')
  const invalidBlock = audit.split('【已失效/过期记忆】')[1] ?? ''
  const invalidLines = invalidBlock.split('\n').filter(line => line.startsWith('- m-'))
  assert.equal(invalidLines.length, 5, 'limit=5 时失效块也要能看到（独立窗口）')
  assert.equal(invalidBlock.split('\n').filter(line => line.includes('m-olddec')).length, 5,
    '5 条最新失效 decision 一条都不能少（吃 decision 配额只剩 2 条）')
  // 更旧的失效 lesson/遗忘 note 在窗口外（不是消失）：隐藏计数里仍算进去。
  assert.match(invalidBlock, /审计提示/)
  // 默认（不带 includeInvalid）只给 active + 隐藏计数。
  const plain = await call(tools, 'context', { mode: 'history', query: '发布', project, limit: 5 })
  assert.equal(plain.includes('0.35.1'), false)
  assert.match(plain, /【隐藏】另有 9 条失效\/过期记忆未显示（8 条已被取代、1 条已归档\/遗忘）/)
  db.close()
})

// —— 续跑（action:'resume'）投递前后的两条台账纪律 ——

/** 一条「失败 + 有原会话」的可续跑任务（resume 门控要求 failed/orphaned/done(timeout) 且 target 在）。 */
const resumableTask = (db: DatabaseSync) => {
  const task = createTask(db, { brief: sampleBrief({ title: '续跑纪律' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  transition(db, task.id, 'failed', { error: '子会话异常结束', lastStopReason: 'error' })
  return getTask(db, task.id)
}

test('task_message resume：写域被拒（投递期竞态）也要留一条 delivery_failed 行，与追问路径同口径', async () => {
  const denied = Object.assign(new Error('目标目录正被另一条任务写入'), { code: WRITE_DOMAIN_DENIED })
  const sent: Array<{ target: string, message: string }> = []
  const dispatcher = {
    releaseWritableRoots() {},
    async sendReliable(target: string, message: string) { sent.push({ target, message }); throw denied },
  }
  const { db, tools } = await setup({ dispatcher: asDispatcher(dispatcher) })
  const task = resumableTask(db)
  const text = await call(tools, 'task_message', { action: 'resume', task_id: task.id })
  assert.match(text, /未续跑/)
  const rows = db.prepare('SELECT kind, rendered, meta_json FROM messages WHERE task_id = ? ORDER BY seq').all(task.id)
  const resumeRow = foundOf(rows.find(row => row.kind === 'resume'))
  assert.equal(JSON.parse(String(resumeRow.meta_json)).delivery, 'failed', 'resume 借条标 failed（详情抽屉显示投递失败）')
  const failed = rows.filter(row => row.kind === 'delivery_failed')
  assert.equal(failed.length, 1, '写域被拒同样要留一条 delivery_failed（否则详情抽屉只看到一条没标记的借条）')
  assert.match(String(failed[0].rendered), /投递失败/)
  assert.deepEqual([getTask(db, task.id).status, sent.length, sent[0].target], ['failed', 1, 'c-1'])
  db.close()
})

test('task_message resume：投递成功后的台账记账抛错不回执成投递失败（不 rethrow、不写失败行）', async () => {
  const { db, dispatcher, tools } = await setup()
  const task = resumableTask(db)
  // 注入：投递已经成功，但把 resume 借条标 delivered 的那条 UPDATE 写不进去（模拟台账记账失败）。
  db.exec(`CREATE TRIGGER inject_delivery_bookkeeping_failure BEFORE UPDATE ON messages
    WHEN NEW.meta_json LIKE '%"delivery":"delivered"%'
    BEGIN SELECT RAISE(ABORT, '注入：台账写入失败'); END`)
  const text = await call(tools, 'task_message', { action: 'resume', task_id: task.id })
  assert.match(text, /投递已成功/)
  assert.match(text, /台账记账失败/)
  assert.doesNotMatch(text, /续跑投递失败/)
  assert.deepEqual(dispatcher.calls.filter(item => item[0] === 'sendReliable').map(item => item[1]), ['c-1'],
    '投递只发生一次，且投给原会话')
  assert.equal(rowOf<{ n: number }>(db.prepare("SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = 'delivery_failed'").get(task.id)).n, 0,
    '已投递的消息不许被写成投递失败')
  db.close()
})

// 线格式基线：批准回执与各拒绝文案逐字固定（收窄 PlanApproveGateResult 前先钉死）。
test('task_message approve：批准 / 幂等重批与各拒绝的回执文案逐字固定', async () => {
  const { db, tools } = await setup()
  const planRow = async ({ planPath = null, blocked = false }: { planPath?: string | null; blocked?: boolean } = {}) => {
    const task = createTask(db, { brief: sampleBrief({ title: '计划任务', goal: 'g' }), coordinatorSession: 's-1', planFirst: true })
    transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
    if (planPath !== null) setTaskPlanPath(db, task.id, planPath)
    if (blocked) {
      await tools.task_report.execute(
        { task_id: task.id, status: 'blocked', summary: '计划已就绪', question: '批准执行？' },
        { agent: { id: 'c-1' } },
      )
    }
    return getTask(db, task.id)
  }

  const plain = createTask(db, { brief: sampleBrief({ title: '普通' }), coordinatorSession: 's-1' })
  transition(db, plain.id, 'running', { sessionId: 'c-9', target: 'c-9' })
  const notPlan = await call(tools, 'task_message', { action: 'approve', task_id: plain.id })

  const planning = await planRow()
  const noBlocked = await call(tools, 'task_message', { action: 'approve', task_id: planning.id })

  const noPath = await planRow({ blocked: true })
  const noPlanPath = await call(tools, 'task_message', { action: 'approve', task_id: noPath.id })

  const busy = await planRow({ planPath: 'C:/ws/reports/plans/x.md' })
  setPlanState(db, busy.id, 'waiting_user')
  const busyText = await call(tools, 'task_message', { action: 'approve', task_id: busy.id })

  const revising = await planRow({ planPath: 'C:/ws/reports/plans/x.md' })
  setPlanState(db, revising.id, 'revising')
  const revisingText = await call(tools, 'task_message', { action: 'approve', task_id: revising.id })

  const waiting = await planRow({ planPath: 'C:/ws/reports/plans/x.md', blocked: true })
  const approved = await call(tools, 'task_message', { action: 'approve', task_id: waiting.id })
  const already = await call(tools, 'task_message', { action: 'approve', task_id: waiting.id })

  // 同名任务会追加引用（tk-xxxxxx）：快照前归一成固定 token，其余字节逐字比较。
  const pin = (text: string): string => JSON.stringify(text.replace(/（tk-[0-9a-z]{6}）/g, '（tk-REF）'))
  assert.equal(pin(notPlan),
    '"任务「普通」不是计划任务（gate:\\"plan\\"），没有计划可批准；要推进直接 task_message 续派，要新活请 task_create。"')
  assert.equal(pin(noBlocked),
    '"任务「计划任务」还没交回计划（plan_state=planning，子会话仍在只读探索）：等它 task_report blocked 上报摘要 + 计划文档路径后再批准。"')
  assert.equal(pin(noPlanPath),
    '"任务「计划任务（tk-REF）」还没有落盘的计划文档（plan_path 为空）：让子会话先 plan_save 把计划写进 reports/plans/，再批准。"')
  assert.equal(pin(busyText),
    '"任务「计划任务（tk-REF）」现在不能批准：子会话还在跑（任务状态「进行中」）；等它 task_report blocked 停下来后再批。"')
  assert.equal(pin(revisingText),
    '"任务「计划任务（tk-REF）」现在不能批准：计划状态是「修订中（子会话只读改计划）」，修订版还没交回；等子会话再次 task_report blocked 后再批。"')
  assert.equal(pin(approved),
    '"任务「计划任务（tk-REF）」计划已批准（沙箱待续派时切换）：批准只记账，这次没有改沙箱，也不影响批准生效；'
    + '下一步用 task_message 续派实现——**续派投递后才切可写**，批完还不能直接写。"')
  assert.equal(pin(already),
    '"任务「计划任务（tk-REF）」计划已经是「已批准执行」，无需重复批准（这次重试授予仍未切回可写——续派投递时会再授予一次）。'
    + '下一步用 task_message 续派实现。"')
  db.close()
})

// per-task 完整访问（task_create({ sandbox: 'full' })）：默认不动、显式生效、非法值/互斥拒绝、可观测。
// 只测插件自己的契约（台账 / brief / 派发参数 / 文案 / 通知 / 审计事件）；真实沙箱注入见 dispatch.test.js。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { openLedger, getTask, listTasks, transition } from '../../src/ledger.ts'
import type { Task } from '../../src/ledger.ts'
import { createTools } from '../../src/tools.ts'
import type { ToolArgs, ToolDefinition, ToolExecContext } from '../../src/tool-kit.ts'
import { createQueue } from '../../src/queue.ts'
import type { QueueMember, QueueSpawnRequest } from '../../src/queue.ts'
import type { Dispatcher, SpawnOptions, SpawnResult } from '../../src/dispatch.ts'
import { tempDir, sampleBrief, endReportedTurn, asConfig, asDispatcher } from '../helpers.ts'

/** 派发器桩记录的一次调用。 */
interface DispatcherCall {
  kind: 'spawn' | 'send' | 'sendReliable' | 'stop'
  readOnly?: boolean
  access?: string
  prompt?: string
  cwd?: string
  target?: string
  message?: string
  taskId?: string
}

/** 取第一条某类派发调用（缺失即测试失败，而不是访问 undefined）。 */
const callOf = (calls: DispatcherCall[], kind: DispatcherCall['kind']): DispatcherCall => {
  const found = calls.find(item => item.kind === kind)
  if (found === undefined) throw new Error(`缺少 ${kind} 派发调用`)
  return found
}

/** 取最后一条某类派发调用。 */
const lastCallOf = (calls: DispatcherCall[], kind: DispatcherCall['kind']): DispatcherCall => {
  const found = calls.filter(item => item.kind === kind).at(-1)
  if (found === undefined) throw new Error(`缺少 ${kind} 派发调用`)
  return found
}

/** 派发器桩：把 spawn 的 readOnly/access 原样记下来，用来断言「注入了什么」。 */
function fakeDispatcher(): {
  calls: DispatcherCall[]
  releaseWritableRoots: (target: string | null) => void
  slug: (title: unknown) => string
  spawn: (options?: SpawnOptions) => Promise<SpawnResult>
  send: Dispatcher['send']
  sendReliable: Dispatcher['sendReliable']
  stop: Dispatcher['stop']
} {
  let counter = 0
  const calls: DispatcherCall[] = []
  return {
    calls,
    releaseWritableRoots(_target: string | null) {},
    slug(title) { counter += 1; return `task-${counter}` },
    async spawn(input: SpawnOptions = {}) {
      counter += 1
      calls.push({
        kind: 'spawn',
        readOnly: input.readOnly,
        access: input.access,
        prompt: typeof input.prompt === 'string' ? input.prompt : '',
        cwd: input.cwd,
      })
      return { id: `s-${counter}`, name: input.name ?? `w-${counter}`, sessionId: `s-${counter}`, target: `s-${counter}` }
    },
    async send(target, message) { calls.push({ kind: 'send', target, message }) },
    async sendReliable(target, message, _signal, _targetDir, taskId, readOnly, _objective, access) {
      calls.push({ kind: 'sendReliable', target, message, taskId, readOnly, access })
      return { messageId: 'm-1' }
    },
    async stop(target) { calls.push({ kind: 'stop', target }) },
  }
}

interface FakeNotifier {
  pushed: Array<Record<string, unknown>>
  push: (item: Record<string, unknown>) => void
}

function fakeNotifier(): FakeNotifier {
  const pushed: Array<Record<string, unknown>> = []
  return { pushed, push(item) { pushed.push(item) } }
}

/** 审计字段（只声明断言读到的 detail.access）。 */
interface AuditFields extends Record<string, unknown> {
  detail?: { access?: unknown }
}

/** 某类审计事件的最后一条字段（缺失即测试失败）。 */
const auditOf = (events: Array<[string, AuditFields]>, name: string): AuditFields => {
  const found = events.find(([event]) => event === name)
  if (found === undefined) throw new Error(`缺少审计事件：${name}`)
  return found[1]
}

const taskTitled = (db: DatabaseSync, title: string): Task => {
  const task = listTasks(db).find(item => item.title === title)
  if (task === undefined) throw new Error(`找不到任务：${title}`)
  return task
}

const taskById = (db: DatabaseSync, id: string): Task => {
  const task = getTask(db, id)
  if (task === undefined) throw new Error(`找不到任务：${id}`)
  return task
}

/** 子会话执行上下文（任务必须已有会话 ID）。 */
const agentOf = (task: Task): ToolExecContext => {
  if (task.session_id === null) throw new Error(`任务 ${task.id} 缺少会话 ID`)
  return { agent: { id: task.session_id } }
}

async function setup() {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const notifier = fakeNotifier()
  const events: Array<[string, AuditFields]> = []
  const config = asConfig({ staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1' })
  const queue = createQueue({ db, dispatcher: asDispatcher(dispatcher), config })
  const tools = Object.fromEntries(createTools({
    db,
    dispatcher: asDispatcher(dispatcher),
    queue,
    notifier,
    config,
    defaultCwd: tempDir(),
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    logger: { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } },
  }).map(tool => [tool.name, tool])) as Record<string, ToolDefinition>
  const report = tools.task_report.execute
  tools.task_report.execute = async (args, exec) => {
    const response = await report(args, exec)
    const taskId = args?.task_id
    const task = listTasks(db).find(t => t.id === taskId || t.ref === taskId)
    if (task?.delivery_pending) await endReportedTurn(db, { taskId: task.id, notifier, dispatcher, queue })
    return response
  }
  return { db, dispatcher, notifier, tools, events }
}

const call = async (tools: Record<string, ToolDefinition>, name: string, args?: ToolArgs, exec?: ToolExecContext): Promise<string> =>
  String(await tools[name].execute(args, { agent: { id: 's-1' }, ...(exec ?? {}) }))

test('默认不受影响：不传 sandbox 时台账/brief/派发/文案都不出现完整访问', async () => {
  const { db, dispatcher, tools, events } = await setup()
  await call(tools, 'task_create', sampleBrief({ title: '普通任务' }))
  const task = taskTitled(db, '普通任务')
  assert.equal(task.access, null)
  assert.equal(task.brief.sandbox, 'write')
  const spawn = callOf(dispatcher.calls, 'spawn')
  assert.equal(spawn.access, undefined, '不传 access 就什么都不往派发层传')
  assert.equal(spawn.readOnly, false)
  assert.ok(spawn.prompt !== undefined, 'spawn 应带 prompt')
  assert.doesNotMatch(spawn.prompt, /访问级别/, 'brief 里不该有访问级别行')
  assert.equal(auditOf(events, 'task.create.created').detail?.access, null)
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task))
  assert.doesNotMatch(detail, /访问级别/)
  const status = await call(tools, 'task_status', { task_id: task.id })
  assert.doesNotMatch(status, /访问级别|完整访问/)
  const list = await call(tools, 'task_list', { active: false })
  assert.doesNotMatch(list, /完整访问/)
  db.close()
})

test("sandbox:'full'：台账/brief/派发/详情/列表/状态/通知/审计全部标出完整访问", async () => {
  const { db, dispatcher, notifier, tools, events } = await setup()
  const reply = await call(tools, 'task_create', { ...sampleBrief({ title: '构建发版' }), sandbox: 'full' })
  assert.match(reply, /已派发/)
  assert.match(reply, /访问级别：完整/)

  const task = taskTitled(db, '构建发版')
  assert.equal(task.access, 'full')
  assert.equal(task.brief.sandbox, 'full')
  assert.equal(taskById(db, task.id).access, 'full')

  // 派发层只收到显式 'full'（默认策略照旧由会话决定）。
  const spawn = callOf(dispatcher.calls, 'spawn')
  assert.equal(spawn.access, 'full')
  assert.equal(spawn.readOnly, false)
  // brief：任务编号之后就是访问级别，子会话一上来就知道自己不在沙箱里跑。
  assert.ok(spawn.prompt !== undefined, 'spawn 应带 prompt')
  assert.match(spawn.prompt, /【访问级别】完整/)
  assert.match(spawn.prompt, /danger-full-access/)

  // 审计：创建事件带 access（台账列 + 事件双留痕）。
  const created = events.filter(([event]) => event === 'task.create.created')
  assert.equal(created.length, 1)
  assert.equal(auditOf(events, 'task.create.created').detail?.access, 'full')

  // task_detail（子会话读的创建详情）与 task_status / task_list。
  const detail = await call(tools, 'task_detail', { task_id: task.id }, agentOf(task))
  assert.match(detail, /访问级别：完整（danger-full-access/)
  assert.match(detail, /状态：进行中｜完整访问/)
  const status = await call(tools, 'task_status', { task_id: task.id })
  assert.match(status, /访问级别：完整/)
  const list = await call(tools, 'task_list', { active: false })
  assert.match(list, /构建发版.*完整访问/)

  // 通知：完成/交付通知标题带「（完整访问）」。
  await call(tools, 'task_report', { task_id: task.id, status: 'done', summary: '打好了' }, agentOf(task))
  const lastNotification = notifier.pushed.at(-1)
  assert.ok(lastNotification !== undefined, '完成/交付通知应推送')
  assert.equal(lastNotification.access, 'full')
  db.close()
})

test('sandbox 非法值：创建期报错并提示，不建任务、不派发', async () => {
  const { db, dispatcher, tools } = await setup()
  for (const bad of ['workspace-write', 'read-only', 'true', 'FULL', 1, true]) {
    const reply = await call(tools, 'task_create', { ...sampleBrief({ title: `非法 ${String(bad)}` }), sandbox: bad })
    assert.match(reply, /sandbox 只接受/, `sandbox=${String(bad)} 应被拒绝`)
  }
  assert.equal(listTasks(db).length, 0, '非法值不建任务')
  assert.equal(dispatcher.calls.filter(item => item.kind === 'spawn').length, 0)

  // 空串/空白等价于没传（模型常用 "" 表示没有），不该报错。
  const blank = await call(tools, 'task_create', { ...sampleBrief({ title: '空 sandbox' }), sandbox: '  ' })
  assert.match(blank, /已派发/)
  assert.equal(taskTitled(db, '空 sandbox').access, null)
  db.close()
})

test("sandbox:'full' 与 gate:'plan' 互斥（创建期拒绝，不建任务）；与 sandbox:'readonly' 结构上不可表达", async () => {
  const { db, dispatcher, tools } = await setup()
  await assert.rejects(call(tools, 'task_create', {
    ...sampleBrief({ title: '互斥-计划' }), sandbox: 'full', gate: 'plan',
  }), /与完整访问（sandbox:"full"）互斥.*不要用相同参数重试/)
  assert.equal(listTasks(db).length, 0)
  assert.equal(dispatcher.calls.filter(item => item.kind === 'spawn').length, 0)
  db.close()
})

test("sandbox:'full'：续派与重派都沿用完整访问（不静默降级成默认策略）", async () => {
  const { db, dispatcher, tools } = await setup()
  await call(tools, 'task_create', { ...sampleBrief({ title: '续派' }), sandbox: 'full' })
  const task = taskTitled(db, '续派')
  await call(tools, 'task_message', { task_id: task.id, message: '继续' })
  const sent = lastCallOf(dispatcher.calls, 'sendReliable')
  assert.equal(sent.access, 'full', '续派把 access 传给 sendReliable（dispatch 侧补设沙箱）')
  assert.equal(sent.readOnly, false)

  // 重派：新任务沿用原任务的 access，brief 也带上访问级别。
  transition(db, task.id, 'failed', { error: '测试失败' })
  const retry = await call(tools, 'task_message', { action: 'retry', task_id: task.id })
  assert.match(retry, /已重派/)
  const retried = listTasks(db).filter(item => item.retry_of === task.id)
  assert.equal(retried.length, 1)
  assert.equal(retried[0].access, 'full')
  assert.equal(retried[0].brief.sandbox, 'full')
  db.close()
})

test("sandbox:'full' 与 worktree 不互斥（隔离是目录、沙箱是权限，两回事）", async () => {
  const { db, tools } = await setup()
  // 不是 git 仓库 → 降级普通模式，但创建期不该因为 access 被拒。
  // 分支名照旧必填（名字归协调者，降级是物理事实、不影响入参校验顺序）。
  const reply = await call(tools, 'task_create', {
    ...sampleBrief({ title: '隔离+完整访问' }), target: tempDir(), sandbox: 'full', worktree: true, worktreeBranch: 'chore/access-full-iso',
  })
  assert.doesNotMatch(reply, /互斥/)
  const task = taskTitled(db, '隔离+完整访问')
  assert.equal(task.access, 'full')
  assert.equal(task.worktree_state, 'degraded')
  db.close()
})

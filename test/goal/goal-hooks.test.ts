import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, setTaskGoalState, transition as transitionUnchecked } from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { createTools } from '../../src/tools.ts'
import type { ToolDefinition, ToolExecContext } from '../../src/tool-kit.ts'
import { createPanelActions } from '../../src/panel-actions.ts'
import { createHostRoute } from '../../src/host-route.ts'
import { objectiveForMessage } from '../../src/goal.ts'
import { asConfig, asDispatcher, tempDir, sampleBrief, endReportedTurn } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

const request = (body: unknown): Request => new Request('http://localhost/api/orchestrator', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

type Call = [string, ...unknown[]]

interface FakeSpawnInput {
  name?: string
  label?: string
  prompt?: unknown
  taskId?: string
  cwd?: string
  readOnly?: boolean
  goal?: string
}

interface FakeDispatcher {
  calls: Call[]
  slug: (title: unknown) => string
  spawn: (input?: FakeSpawnInput) => Promise<{ id: string; name: string; sessionId: string; target: string }>
  send: (target: string, message: string, signal?: AbortSignal, targetDir?: string, taskId?: string, readOnly?: boolean, objective?: string) => Promise<void>
  sendReliable: (target: string, message: string, signal?: AbortSignal, targetDir?: string, taskId?: string, readOnly?: boolean, objective?: string) => Promise<{ messageId: string }>
  stop: (target: string, taskId?: string) => Promise<void>
  releaseWritableRoots: (target: string) => void
}

function fakeDispatcher(): FakeDispatcher {
  const calls: Call[] = []
  return {
    calls,
    slug: (title: unknown) => `task-${String(title)}`,
    async spawn(input = {}) {
      calls.push(['spawn', input])
      return { id: 'c-new', name: 'w', sessionId: 'c-new', target: 'c-new' }
    },
    async send(target, message, signal, targetDir, taskId, readOnly, objective) {
      calls.push(['send', target, message, taskId, objective])
    },
    async sendReliable(target, message, signal, targetDir, taskId, readOnly, objective) {
      calls.push(['sendReliable', target, message, taskId, objective])
      return { messageId: 'm-1' }
    },
    async stop(target, taskId) { calls.push(['stop', target, taskId]) },
    releaseWritableRoots(target) { calls.push(['release', target]) },
  }
}

interface FakeBridge {
  calls: Call[]
  available: () => boolean
  attach: (...args: unknown[]) => Promise<void>
  update: (...args: unknown[]) => Promise<void>
  complete: (...args: unknown[]) => Promise<void>
  clear: (...args: unknown[]) => Promise<void>
}

function fakeBridge(): FakeBridge {
  const calls: Call[] = []
  return {
    calls,
    available: () => true,
    async attach(...args) { calls.push(['attach', ...args]) },
    async update(...args) { calls.push(['update', ...args]) },
    async complete(...args) { calls.push(['complete', ...args]) },
    async clear(...args) { calls.push(['clear', ...args]) },
  }
}

interface FakeQueue {
  pump(): Promise<void>
  remove(): void
  position(): number
  pendingCount(): number
  enqueueAndPump(id: string): Promise<{ task: Task; position: number }>
}

function fakeQueue(db: DatabaseSync, dispatcher: FakeDispatcher): FakeQueue {
  return {
    async pump() {},
    remove() {},
    position: () => 1,
    pendingCount: () => 0,
    async enqueueAndPump(id) {
      const task = getTask(db, id)
      // 最小派发：把 task.goal 交给 spawn，和服务端 queue 的契约一致。
      const member = await dispatcher.spawn({
        name: task.title, label: task.title, prompt: task.goal, taskId: id,
        cwd: task.target_dir ?? undefined, readOnly: task.read_only === true, goal: task.goal,
      })
      transition(db, id, 'running', { sessionId: member.sessionId, target: member.target })
      return { task: getTask(db, id), position: 1 }
    },
  }
}

/** `.find()`/`.at()` 的结果断言存在（测试里「查不到」本身就是失败）。 */
const foundOf = <T>(value: T | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

type StringTool = Omit<ToolDefinition, 'execute'> & {
  execute: (args?: object, exec?: ToolExecContext) => Promise<string>
}
type ToolsByName = Record<string, StringTool>

async function setup() {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const bridge = fakeBridge()
  const queue = fakeQueue(db, dispatcher)
  const tools: ToolsByName = Object.fromEntries(createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier: { push() {} }, config: asConfig({ staleMinutes: 30, maxQueue: 50 }),
    defaultCwd: tempDir(),
    coordinatorStatus: () => ({ id: 's-1', live: true }), goalBridge: bridge,
  }).map((tool): [string, StringTool] => [tool.name, tool as StringTool]))
  const panel = createPanelActions({
    db, dispatcher: asDispatcher(dispatcher), queue, config: {}, coordinatorStatus: () => ({ id: 's-1', live: true }), goalBridge: bridge,
    defaultCwd: tempDir(),
  })
  return { db, dispatcher, bridge, queue, tools, panel }
}

const runningTask = (db: DatabaseSync, overrides: Partial<TaskCreateOptions> = {}): Task => {
  const options = Object.assign({ brief: sampleBrief({ title: '目标任务', goal: '完成目标' }), coordinatorSession: 's-1' }, overrides) as TaskCreateOptions
  const task = createTask(db, options)
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  return getTask(db, task.id)
}

test('G1 工具挂钩：task_message 投递时把「原目标 + 最新指示」交给派发器 update', async () => {
  const { db, dispatcher, tools } = await setup()
  const task = runningTask(db)
  const text = await tools.task_message.execute({ task_id: task.id, message: '换方向' }, { agent: { id: 's-1' } })
  assert.match(text, /已把消息追加/)
  const sent = foundOf(dispatcher.calls.find(call => call[0] === 'sendReliable'), '应有一次 sendReliable')
  assert.equal(sent[1], 'c-1')
  assert.equal(sent[3], task.id)
  assert.equal(sent[4], objectiveForMessage('完成目标', '换方向'))
  db.close()
})

test('G1 工具挂钩：task_report done 只落待确认（不收口 goal），task_close 才 complete', async () => {
  const { db, bridge, tools } = await setup()
  const task = runningTask(db)
  await tools.task_report.execute({ task_id: task.id, status: 'done', summary: '完成了' }, { agent: { id: 'c-1' } })
  await endReportedTurn(db, { taskId: task.id })
  // 两段式终态：交付 ≠ 确认，goal 留到 done 再收口（追问还要 update 同一个 goal）。
  assert.deepEqual(bridge.calls, [])
  await tools.task_message.execute({ action: 'close', task_id: task.id }, { agent: { id: 's-1' } })
  assert.deepEqual(bridge.calls, [['complete', task.id, 'c-1']])
  db.close()
})

test('G1 工具挂钩：task_retry 清旧目标，新任务由派发器重新 attach', async () => {
  const { db, dispatcher, bridge, tools } = await setup()
  const task = createTask(db, {
    brief: sampleBrief({ title: '要重试', goal: '修好' }), coordinatorSession: 's-1',
    status: 'failed',
  })
  db.prepare("UPDATE tasks SET session_id = ?, target = ? WHERE id = ?").run('c-old', 'c-old', task.id)
  const text = await tools.task_message.execute({ action: 'retry', task_id: task.id }, { agent: { id: 's-1' } })
  assert.match(text, /已重派为/)
  assert.deepEqual(bridge.calls, [['clear', task.id, 'c-old']])
  const spawned = foundOf(dispatcher.calls.find(call => call[0] === 'spawn'), '应重新派发')
  assert.equal((spawned[1] as { goal?: unknown }).goal, '修好')
  db.close()
})

test('G1 工具挂钩：task_stop 把 taskId 传给派发器（stop 内部负责 clear）', async () => {
  const { db, dispatcher, tools } = await setup()
  const task = runningTask(db)
  await tools.task_message.execute({ action: 'stop', task_id: task.id }, { agent: { id: 's-1' } })
  const stopped = dispatcher.calls.find(call => call[0] === 'stop')
  assert.deepEqual(stopped, ['stop', 'c-1', task.id])
  db.close()
})

test('G1 面板挂钩：detail 只读展示 goalState；message 带目标；stop/retry 传 taskId', async () => {
  const { db, dispatcher, bridge, panel } = await setup()
  const task = runningTask(db)
  setTaskGoalState(db, task.id, {
    id: 'goal-1', revision: 2, objective: '完成目标', phase: 'active', activation: 'disarmed',
    roundsStarted: 0, maxGoalRounds: 256, updatedAt: 1,
  })
  const detail = panel.detail(task.id)
  assert.ok(detail.ok)
  const goalState = detail.task.goalState
  assert.ok(goalState)
  assert.equal(goalState.phase, 'active')
  assert.equal(goalState.activation, 'disarmed')
  await panel.message(task.id, '继续做')
  const sent = foundOf(dispatcher.calls.find(call => call[0] === 'sendReliable'), '应有一次 sendReliable')
  assert.equal(sent[4], objectiveForMessage('完成目标', '继续做'))
  await panel.stop(task.id)
  const stopped = dispatcher.calls.find(call => call[0] === 'stop')
  assert.deepEqual(stopped, ['stop', 'c-1', task.id])
  // 面板 retry：failed 任务 → clear 旧目标；新任务 spawn 时带 goal。
  const failed = createTask(db, { brief: sampleBrief({ title: '面板重试', goal: '修好' }), coordinatorSession: 's-1', status: 'failed' })
  db.prepare('UPDATE tasks SET session_id = ?, target = ? WHERE id = ?').run('c-old', 'c-old', failed.id)
  bridge.calls.length = 0
  await panel.retry(failed.id)
  assert.deepEqual(bridge.calls, [['clear', failed.id, 'c-old']])
  const spawned = foundOf(dispatcher.calls.filter(call => call[0] === 'spawn').at(-1), '应重新派发')
  assert.equal((spawned[1] as { goal?: unknown }).goal, '修好')
  db.close()
})

test('G1 面板快照：goalState 只给生命周期字段，不下发 objective 原文', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '甲', goal: '目标' }), coordinatorSession: 's-1' })
  setTaskGoalState(db, task.id, {
    id: 'goal-1', revision: 2, objective: '不该出现在 snapshot 的目标原文', phase: 'paused', activation: 'disarmed',
    roundsStarted: 3, maxGoalRounds: 256, updatedAt: 9,
  })
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-1', live: true }) })
  const body = await (await handler(request({ endpoint: 'snapshot' }))).json() as {
    tasks: Array<Record<string, unknown>>
  }
  const row = foundOf(body.tasks.find(item => item.id === task.id), '快照应包含目标任务')
  assert.deepEqual(row.goalState, { phase: 'paused', activation: 'disarmed', revision: 2, roundsStarted: 3, updatedAt: 9 })
  assert.equal(JSON.stringify(row).includes('不该出现'), false)
  db.close()
})

test('G1 工具只读展示：task_status 带目标生命周期', async () => {
  const { db, tools } = await setup()
  const task = runningTask(db)
  setTaskGoalState(db, task.id, { id: 'goal-1', revision: 2, phase: 'active', activation: 'disarmed', roundsStarted: 0 })
  const text = await tools.task_status.execute({ task_id: task.id }, { agent: { id: 's-1' } })
  assert.match(text, /目标状态：进行中｜不自动续轮｜修订 2/)
  db.close()
})

test('G1 结算挂钩：completed 落待确认不收口 goal；cancelled 收口 clear', async () => {
  const { createSettlementReporter } = await import('../../src/settlement.ts')
  const db = await openLedger(tempDir())
  const seen: Array<[string, string]> = []
  const reporter = createSettlementReporter({
    db,
    notifier: { push() {} },
    onTerminal: (task, status) => seen.push([task.id ?? '', status]),
  })
  const deliveredTask = runningTask(db, { brief: sampleBrief({ title: '交付', goal: 'g' }) })
  reporter.report({ taskId: deliveredTask.id, stopReason: 'completed' })
  assert.equal(getTask(db, deliveredTask.id).status, 'delivered')
  assert.deepEqual(seen, [])
  const cancelTask = runningTask(db, { brief: sampleBrief({ title: '取消', goal: 'g' }) })
  reporter.report({ taskId: cancelTask.id, stopReason: 'aborted' })
  assert.deepEqual(seen, [[cancelTask.id, 'cancelled']])
  db.close()
})

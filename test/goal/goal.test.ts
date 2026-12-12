import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, setTaskGoalState } from '../../packages/runtime-core/src/ledger.ts'
import type { Task, TaskCreateOptions } from '../../packages/runtime-core/src/ledger.ts'
import {
  GOAL_CAPABILITY_METHODS, createGoalBridge, goalStateOf, missingGoalMethods, normalizeGoalRounds, objectiveForMessage,
} from '../../packages/runtime-agents/src/goal.ts'
import type { AgentLike, GoalBridge, GoalBridgeOptions, GoalRef, GoalView } from '../../packages/runtime-agents/src/goal.ts'
import { tempDir, sampleBrief } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!

type Call = [string, ...unknown[]]

/** goal 状态存在性断言（桥的返回值允许 null/undefined；测试里「没有」本身就是失败）。 */
const recordOf = (value: unknown): Record<string, unknown> => {
  assert.ok(value !== null && value !== undefined, '期望 goal 状态存在')
  return value as Record<string, unknown>
}
const revisionOf = (value: unknown): number => typeof value === 'number' ? value : 0

interface FakeGoals {
  calls: Call[]
  state: { view: GoalView | undefined }
  get(agent: AgentLike): GoalView | undefined
  create(agent: AgentLike, request: { objective: string; maxGoalRounds?: number }): GoalView
  disarm(agent: AgentLike): GoalView
  edit(agent: AgentLike, ref: GoalRef, request: { objective?: string; maxGoalRounds?: number }): GoalView
  complete(agent: AgentLike, ref: GoalRef): GoalView
  clear(agent: AgentLike, ref: GoalRef): { id: unknown; revision: number }
}

function fakeGoals(): FakeGoals {
  const calls: Call[] = []
  const state: { view: GoalView | undefined } = { view: undefined }
  // create 之前的 view 不存在：夹具里直接抛错，暴露用例顺序问题。
  const current = (): GoalView => {
    if (state.view === undefined) throw new Error('goal 尚未创建')
    return state.view
  }
  return {
    calls,
    state,
    get(agent) {
      calls.push(['get', agent.id])
      return state.view
    },
    create(agent, request) {
      calls.push(['create', agent.id, request.objective, request.maxGoalRounds ?? null])
      state.view = {
        id: 'goal-1', revision: 1, objective: request.objective, phase: 'active',
        activation: 'armed', maxGoalRounds: request.maxGoalRounds ?? 256, roundsStarted: 0, createdAt: 1, updatedAt: 1,
      }
      return state.view
    },
    disarm(agent) {
      calls.push(['disarm', agent.id])
      state.view = { ...current(), activation: 'disarmed' }
      return state.view
    },
    edit(agent, ref, request) {
      calls.push(['edit', agent.id, ref, request])
      if (ref.revision !== current().revision) {
        throw Object.assign(new Error('stale goal ref'), { code: 'GOAL_STALE_REVISION' })
      }
      const next: GoalView = { ...current(), revision: revisionOf(current().revision) + 1 }
      if (request.objective !== undefined) next.objective = request.objective
      if (request.maxGoalRounds !== undefined) next.maxGoalRounds = request.maxGoalRounds
      state.view = next
      return state.view
    },
    complete(agent, ref) {
      calls.push(['complete', agent.id, ref])
      state.view = { ...current(), phase: 'complete', activation: 'disarmed', revision: revisionOf(current().revision) + 1 }
      return state.view
    },
    clear(agent, ref) {
      calls.push(['clear', agent.id, ref])
      state.view = undefined
      return { id: ref.id, revision: revisionOf(ref.revision) + 1 }
    },
  }
}

function fakeAgents(initial: string[] = []) {
  const live = new Map(initial.map(id => [id, { id }]))
  return {
    live,
    get: (id: string) => live.get(id),
    add(id: string) {
      const agent = { id }
      live.set(id, agent)
      return agent
    },
  }
}
type FakeAgents = ReturnType<typeof fakeAgents>

interface SetupOptions {
  goals?: unknown
  goalsAccessor?: () => unknown
  agents?: unknown
  onAgentCreated?: GoalBridgeOptions['onAgentCreated']
  onWarn?: (message: string) => void
  onEvent?: (event: string, payload: Record<string, unknown>) => void
  goalRounds?: number
}

async function setup({
  goals = fakeGoals(), goalsAccessor, agents = fakeAgents(['s-1']), onAgentCreated, onWarn, onEvent, goalRounds,
}: SetupOptions = {}): Promise<{ db: DatabaseSync; task: Task; bridge: GoalBridge; goals: FakeGoals; agents: FakeAgents }> {
  const activeGoals = goals as FakeGoals
  const activeAgents = agents as FakeAgents
  const db = await openLedger(tempDir())
  const task = createTask(db, {
    brief: sampleBrief({ title: '目标任务', goal: '完成目标' }),
    coordinatorSession: 'c-1',
    ...(goalRounds === undefined ? {} : { goalRounds }),
  })
  const bridge = createGoalBridge({
    db,
    goals: goalsAccessor ?? (() => activeGoals),
    agents: () => activeAgents,
    onAgentCreated,
    onWarn,
    onEvent,
    waitMs: 20,
  })
  return { db, task, bridge, goals: activeGoals, agents: activeAgents }
}

test('能力探测：缺方法即视为不可用（服务缺失返回全部）', () => {
  assert.deepEqual(missingGoalMethods(undefined), GOAL_CAPABILITY_METHODS)
  assert.deepEqual(missingGoalMethods({ get() {}, create() {}, disarm() {}, edit() {}, complete() {} }), ['clear'])
  assert.deepEqual(missingGoalMethods(fakeGoals()), [])
})

test('objectiveForMessage：把续派消息并成「最新指示」，重复消息文本稳定', () => {
  assert.equal(objectiveForMessage('原目标', '继续'), '原目标\n\n最新指示：继续')
  assert.equal(objectiveForMessage('原目标', '  继续  '), objectiveForMessage('原目标', '继续'))
  assert.equal(objectiveForMessage('原目标', '  '), '原目标')
  assert.equal(objectiveForMessage('', '只给消息'), '只给消息')
  const long = objectiveForMessage('g', 'x'.repeat(5000), 100)
  assert.equal(long.length, 100)
  assert.equal(long.endsWith('…'), true)
})

test('attach：create 后按 goalRounds 决定 disarm 或保持 armed，并把只读镜像写进台账', async () => {
  const cases = [
    // goalRounds=0（默认）：create 不带 maxGoalRounds —— 与 P2-2 之前逐字一致。
    { goalRounds: undefined, expectedCalls: ['get', 'create', 'disarm'], activation: 'disarmed', maxGoalRounds: null },
    // goalRounds>0：不 disarm（arm 着才轮得到 dsh-goal-round-driver），create 入参 maxGoalRounds。
    { goalRounds: 3, expectedCalls: ['get', 'create'], activation: 'armed', maxGoalRounds: 3 },
  ] as const
  for (const { goalRounds, expectedCalls, activation, maxGoalRounds } of cases) {
    const { db, task, bridge, goals } = await setup(goalRounds === undefined ? {} : { goalRounds })
    const state = recordOf(await bridge.attach(task.id, 's-1', '完成目标'))
    assert.deepEqual(goals.calls.map(call => call[0]), expectedCalls)
    assert.equal(goals.calls[1][3], maxGoalRounds)
    assert.deepEqual([state.phase, state.activation], ['active', activation])
    const stored = recordOf(getTask(db, task.id).goal_state)
    if (activation === 'armed') assert.deepEqual([stored.activation, stored.maxGoalRounds], ['armed', 3])
    else assert.deepEqual([stored.phase, stored.activation, stored.objective], ['active', 'disarmed', '完成目标'])
    db.close()
  }
})

test('P2-2 normalizeGoalRounds：只认 0–50 的整数，其余返回 undefined（不静默降级成 0）', () => {
  assert.deepEqual([undefined, null, 0, 1, 50].map(normalizeGoalRounds), [0, 0, 0, 1, 50])
  for (const bad of [-1, 51, 1.5, '3', Number.NaN, Infinity, {}, []]) {
    assert.equal(normalizeGoalRounds(bad), undefined, `${JSON.stringify(bad)} 应被拒绝`)
  }
})

test('P2-2 attach：goalRounds>0 但平台只给 disarmed → 记 goal.degraded，不假装续跑', async () => {
  const events: Array<[string, Record<string, unknown>]> = []
  const goals = fakeGoals()
  const create = goals.create
  goals.create = (agent, request) => ({ ...create(agent, request), activation: 'disarmed' })
  const { db, task, bridge } = await setup({ goals, goalRounds: 4, onEvent: (event, fields) => events.push([event, fields]) })
  const state = recordOf(await bridge.attach(task.id, 's-1', '完成目标'))
  assert.equal(state.activation, 'disarmed')
  const degraded = events.find(([event]) => event === 'goal.degraded')
  assert.ok(degraded !== undefined, '缺 armed 时必须留一条降级事件')
  assert.deepEqual([recordOf(degraded[1].detail).reason, recordOf(degraded[1].detail).goalRounds], ['not-armed', 4])
  // 平台没 arm ≠ 插件注入消息：台账镜像如实写 disarmed，task_status 会显示「不自动续轮」。
  assert.equal(recordOf(getTask(db, task.id).goal_state).activation, 'disarmed')
  db.close()
})

test('P2-2 update：goalRounds>0 保留 armed 并同步 maxGoalRounds；goalRounds=0 压回 disarmed', async () => {
  const rounds = await setup({ goalRounds: 3 })
  await rounds.bridge.attach(rounds.task.id, 's-1', '原目标')
  rounds.goals.calls.length = 0
  const armed = recordOf(await rounds.bridge.update(rounds.task.id, 's-1', '原目标\n\n最新指示：换方向'))
  // 文本变了 → edit；轮次没变 → 不重复 edit；armed 保持（不 disarm）。
  assert.deepEqual(rounds.goals.calls.map(call => call[0]), ['get', 'edit'])
  assert.equal(recordOf(rounds.goals.calls[1][3]).maxGoalRounds, undefined, '目标文本变更不该顺手改轮次预算')
  assert.equal(armed.activation, 'armed')
  assert.match(String(armed.objective), /换方向/)
  rounds.db.close()
  const plain = await setup()
  await plain.bridge.attach(plain.task.id, 's-1', '原目标')
  plain.goals.state.view = { ...(plain.goals.state.view ?? {}), activation: 'armed' }
  plain.goals.calls.length = 0
  const disarmed = recordOf(await plain.bridge.update(plain.task.id, 's-1', '原目标'))
  assert.deepEqual(plain.goals.calls.map(call => call[0]), ['get', 'disarm'])
  assert.equal(disarmed.activation, 'disarmed')
  plain.db.close()
})

test('attach：目标已存在时只 edit（文本变化）+ 保持 disarmed，不重复 create', async () => {
  const { db, task, bridge, goals, agents } = await setup()
  goals.state.view = {
    id: 'goal-old', revision: 3, objective: '旧目标', phase: 'active',
    activation: 'armed', maxGoalRounds: 256, roundsStarted: 1, createdAt: 1, updatedAt: 2,
  }
  await bridge.attach(task.id, 's-1', '新目标')
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'edit', 'disarm'])
  assert.deepEqual([
    recordOf(goals.state.view).objective, recordOf(goals.state.view).activation, agents.live.size,
  ], ['新目标', 'disarmed', 1])
  db.close()
})

test('attach：子 agent 晚于派发出现时等 agent/created，再 create+disarm', async () => {
  let notify: (agent: unknown) => void = () => {}
  const agents = fakeAgents([])
  const { db, task, bridge, goals } = await setup({
    goals: fakeGoals(),
    agents,
    onAgentCreated: handler => { notify = handler },
  })
  const pending = bridge.attach(task.id, 's-9', '晚到的目标')
  await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(goals.calls.length, 0)
  notify(agents.add('s-9'))
  const state = recordOf(await pending)
  assert.equal(state.activation, 'disarmed')
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'create', 'disarm'])
  db.close()
})

test('update：目标缺失时补 create+disarm；目标文本变了才 edit，同一文本只确保 disarmed', async () => {
  const { db, task, bridge, goals } = await setup()
  // 能力晚挂载/旧任务：目标缺失时补建。
  const created = recordOf(await bridge.update(task.id, 's-1', '原目标'))
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'create', 'disarm'])
  assert.deepEqual([created.phase, recordOf(getTask(db, task.id).goal_state).activation], ['active', 'disarmed'])
  // 模拟外部把 goal 重新 arm（例如宿主 /goal resume）：桥必须把它压回 disarmed。
  goals.state.view = { ...(goals.state.view ?? {}), activation: 'armed' }
  goals.calls.length = 0
  await bridge.update(task.id, 's-1', '原目标')
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'disarm'])
  goals.state.view = { ...(goals.state.view ?? {}), activation: 'armed' }
  goals.calls.length = 0
  const state = recordOf(await bridge.update(task.id, 's-1', '原目标\n\n最新指示：换方向'))
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'edit', 'disarm'])
  assert.match(String(state.objective), /换方向/)
  assert.equal(state.activation, 'disarmed')
  db.close()
})

test('complete/clear：done 收敛为 complete、stop/retry 收敛为 cleared；各自幂等，孤儿直接收口镜像', async () => {
  const { db, task, bridge, goals, agents } = await setup()
  await bridge.attach(task.id, 's-1', '完成目标')
  goals.calls.length = 0
  await bridge.complete(task.id, 's-1')
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'complete'])
  assert.equal(recordOf(getTask(db, task.id).goal_state).phase, 'complete')
  // 已 complete 不重复调用平台。
  goals.calls.length = 0
  await bridge.complete(task.id, 's-1')
  assert.deepEqual(goals.calls.map(call => call[0]), ['get'])
  goals.calls.length = 0
  await bridge.clear(task.id, 's-1')
  assert.deepEqual(goals.calls.map(call => call[0]), ['get', 'clear'])
  assert.equal(recordOf(getTask(db, task.id).goal_state).phase, 'cleared')
  // 孤儿场景：agent 已经不在注册表，镜像直接收口、不再调平台。
  agents.live.delete('s-1')
  goals.calls.length = 0
  const state = recordOf(await bridge.clear(task.id, 's-1'))
  assert.equal(state.phase, 'cleared')
  assert.deepEqual(goals.calls, [])
  db.close()
})

test('能力缺失/访问器异常：所有钩子静默降级（不抛、不写镜像、不 warn）', async () => {
  const cases: Array<[string, Omit<SetupOptions, 'onWarn'>, 'missing-all' | 'missing-deep']> = [
    ['没有 GoalService', { goals: {} }, 'missing-deep'],
    ['访问器本身抛错', { goalsAccessor: () => { throw new Error('cannot get property "goals" without inject') } }, 'missing-deep'],
    ['访问器返回 undefined（宿主没注册 goals）', { goalsAccessor: () => undefined }, 'missing-all'],
  ]
  for (const [label, options, mode] of cases) {
    const warnings: string[] = []
    const { db, task, bridge } = await setup({ ...options, onWarn: message => warnings.push(message) })
    assert.equal(bridge.available(), false, label)
    if (mode === 'missing-all') assert.deepEqual(bridge.missing(), GOAL_CAPABILITY_METHODS, label)
    else assert.equal(bridge.missing().length, GOAL_CAPABILITY_METHODS.length, label)
    assert.equal(await bridge.attach(task.id, 's-1', '目标'), undefined, label)
    assert.equal(await bridge.update(task.id, 's-1', '目标2'), undefined, label)
    assert.equal(await bridge.complete(task.id, 's-1'), undefined, label)
    assert.equal(await bridge.clear(task.id, 's-1'), undefined, label)
    if (mode === 'missing-deep') assert.equal(bridge.stateOf(task.id, 's-1'), null, label)
    assert.equal(getTask(db, task.id).goal_state, null, label)
    assert.deepEqual(warnings, [], `${label}：能力缺失不打扰用户`)
    db.close()
  }
})

test('平台调用抛错：不冒泡，同类错误只 warn 一次', async () => {
  const warnings: string[] = []
  const goals = fakeGoals()
  goals.create = agent => {
    goals.calls.push(['create', agent.id])
    const error = new Error('goal service exploded')
    Object.assign(error, { code: 'GOAL_UPSTREAM' })
    throw error
  }
  const { db, task, bridge } = await setup({ goals, onWarn: message => warnings.push(message) })
  assert.equal(await bridge.attach(task.id, 's-1', '目标'), undefined)
  assert.equal(await bridge.attach(task.id, 's-1', '目标'), undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /GOAL_UPSTREAM/)
  db.close()
})

test('stateOf / goalStateOf / 台账镜像：live 优先、无 live 读镜像、字段裁剪、坏 JSON 按无镜像', async () => {
  const { db, task, bridge, goals, agents } = await setup()
  await bridge.attach(task.id, 's-1', '目标')
  assert.equal(recordOf(bridge.stateOf(task.id, 's-1')).objective, '目标')
  agents.live.delete('s-1')
  assert.equal(recordOf(bridge.stateOf(task.id, 's-1')).objective, '目标')
  goals.state.view = undefined
  agents.live.set('s-1', { id: 's-1' })
  assert.equal(recordOf(bridge.stateOf(task.id, 's-1')).phase, 'active')
  // goalStateOf 字段裁剪，不携带内部结构。
  assert.deepEqual(goalStateOf({
    id: 'goal-1', revision: 2, objective: 'o', phase: 'active', activation: 'disarmed',
    roundsStarted: 1, maxGoalRounds: 256, updatedAt: 3, createdAt: 1, secret: 'x',
  }), {
    id: 'goal-1', revision: 2, objective: 'o', phase: 'active', activation: 'disarmed',
    roundsStarted: 1, maxGoalRounds: 256, updatedAt: 3,
  })
  // 坏 JSON 在读取时按无镜像处理。
  const broken = createTask(db, { brief: sampleBrief(), coordinatorSession: 'c-1' })
  db.prepare('UPDATE tasks SET goal_state_json = ? WHERE id = ?').run('{bad', broken.id)
  assert.equal(getTask(db, broken.id).goal_state, null)
  setTaskGoalState(db, broken.id, { phase: 'active' })
  assert.equal(recordOf(getTask(db, broken.id).goal_state).phase, 'active')
  db.close()
})

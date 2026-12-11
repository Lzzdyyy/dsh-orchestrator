// 阶段 2：task_create 的**原子能力字段**（sandbox / gate）+ 角色两键默认 + 旧三字段显式拒。
//
// 参数面一次性切换（删 readOnly / planFirst / access，加 sandbox / gate）之后，「四个合法组合、6 条互斥、推导事实、角色默认合并、旧字段拒」五组判据必须各有一条会红的用例，否则下一次改文案就会把「只读其实可写」
// 这类静默降级放回来。断言只看可观察结果：归一 draft、台账三列、派发层 spawn 收到的参数、brief 快照、插件事件、task_detail 投影。
import test from 'node:test'
import assert from 'node:assert/strict'
import { openLedger, createTask, listTasks } from '../../packages/runtime/src/ledger.ts'
import { createTools } from '../../packages/surfaces/src/tools.ts'
import { createQueue } from '../../packages/runtime/src/queue.ts'
import { normalizeTaskCreate } from '../../packages/runtime/src/task/create-args.ts'
import { completeRoleTable } from '../../packages/runtime/src/builtin-roles.ts'
import { asConfig, asDispatcher, tempDir, sampleBrief } from '../helpers.ts'
import type { ConfigShape } from '../../packages/surfaces/src/config.ts'
import type { RoleSource } from '../../packages/surfaces/src/tools/deps.ts'
import type { ToolDefinition } from '../../packages/kernel/src/tool-kit.ts'
type LogEvent = [string, Record<string, unknown> | undefined]
function fakeDispatcher() {
  let counter = 0
  const calls: Array<Record<string, unknown>> = []
  return {
    calls,
    releaseWritableRoots() {},
    slug() { counter += 1; return `task-${counter}` },
    async spawn(input: { name?: string }) {
      counter += 1
      calls.push({ kind: 'spawn', ...input })
      return { id: `s-${counter}`, name: input.name ?? `w-${counter}`, sessionId: `s-${counter}`, target: `s-${counter}` }
    },
    async send() {},
    async sendReliable() { return { messageId: 'm-1' } },
    async stop() {},
  }
}
async function setup({ roles }: { roles?: RoleSource } = {}) {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const events: LogEvent[] = []
  const config: Partial<ConfigShape> = { staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', sameDirGuard: 'off' }
  const queue = createQueue({ db, dispatcher, config: asConfig(config) })
  const tools: Record<string, ToolDefinition> = Object.fromEntries(createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier: { push(_notice: Record<string, unknown>) {} },
    config: asConfig(config), defaultCwd: tempDir(), coordinatorStatus: () => ({ id: 's-1', live: true }),
    logger: { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields]) } },
    ...(roles === undefined ? {} : { roles }),
  }).map(tool => [tool.name, tool]))
  return { db, dispatcher, queue, tools, events }
}
const call = async (
  tools: Record<string, ToolDefinition>, name: string, args: Record<string, unknown>, exec?: Record<string, unknown>,
): Promise<string> => String(await tools[name].execute(args, { agent: { id: 's-1' }, ...(exec ?? {}) }))
/** 纯归一（只看 draft）：不碰台账，四个组合与角色合并的「入参 → 派生」口径在这里锁。 */
const draftOf = (args: Record<string, unknown>, { roles }: { roles?: readonly unknown[] } = {}) => {
  const result = normalizeTaskCreate({ ...sampleBrief(), ...args }, {
    config: { roles: roles === undefined ? '' : JSON.stringify(roles) },
    log: () => {},
    agentId: 's-1',
    callId: 'c-1',
    sanitizeFacing: (value: string) => value,
    validateDepends: () => ({ ok: true, ids: [] }),
    inferTarget: () => ({ ok: true }),
    defaultDir: () => tempDir(),
    linkTeamTask: () => ({ ok: false, reason: '未装配' }),
  })
  if (!result.ok) assert.fail(`归一应通过：${result.text}`)
  return result.draft
}
const rejectionsOf = async (env: Awaited<ReturnType<typeof setup>>, args: Record<string, unknown>) => {
  const rejected: Array<Record<string, unknown> | undefined> = []
  env.events.length = 0
  let thrown: unknown
  let text = ''
  try {
    text = await call(env.tools, 'task_create', { ...sampleBrief({ title: `拒-${Math.random()}` }), ...args })
  } catch (error) {
    thrown = error
  }
  for (const [event, fields] of env.events) {
    if (event === 'task.create.rejected') rejected.push(fields?.detail as Record<string, unknown> | undefined)
  }
  return {
    text,
    thrown,
    reasons: rejected.map(detail => (detail as { reason?: string } | undefined)?.reason),
    tasks: listTasks(env.db).length,
  }
}

// —— ① 四个合法组合：draft / 台账三列 / spawn 参数与今天逐字一致 ——
const COMBOS = [
  { label: 'write+none（都不传）', args: {}, sandbox: 'write', gate: 'none', readOnly: false, planFirst: false, access: null, modeSource: 'default' },
  { label: 'readonly+none', args: { sandbox: 'readonly' }, sandbox: 'readonly', gate: 'none', readOnly: true, planFirst: false, access: null, modeSource: 'task' },
  { label: 'write+plan', args: { gate: 'plan' }, sandbox: 'write', gate: 'plan', readOnly: false, planFirst: true, access: null, modeSource: 'task' },
  { label: 'full+none', args: { sandbox: 'full' }, sandbox: 'full', gate: 'none', readOnly: false, planFirst: false, access: 'full', modeSource: 'task' },
]
for (const combo of COMBOS) {
  test(`四个组合·${combo.label}：draft、台账三列与 spawn 参数与今天逐字一致`, async () => {
    const draft = draftOf(combo.args)
    assert.equal(draft.sandbox, combo.sandbox); assert.equal(draft.gate, combo.gate)
    assert.equal(draft.readOnly, combo.readOnly); assert.equal(draft.planFirst, combo.planFirst)
    assert.equal(draft.fullAccess, combo.access === 'full'); assert.equal(draft.modeSource, combo.modeSource)
    const env = await setup()
    const reply = await call(env.tools, 'task_create', { ...sampleBrief({ title: `组合 ${combo.label}` }), ...combo.args })
    assert.match(reply, /已派发|已创建/)
    const task = listTasks(env.db).find(item => item.title === `组合 ${combo.label}`)!
    assert.equal(task.read_only, combo.readOnly); assert.equal(task.plan_first, combo.planFirst)
    assert.equal(task.access, combo.access)
    const spawn = env.dispatcher.calls.find(item => item.kind === 'spawn')!
    assert.equal(spawn.readOnly, combo.readOnly); assert.equal(spawn.planFirst, combo.planFirst)
    assert.equal(spawn.access === 'full', combo.access === 'full')
    env.db.close()
  })
}

// —— ② 推导事实 writableRoot / artifactDir（§2.2 表）——
const DERIVED = [
  { args: {}, writableRoot: 'target', artifactDir: 'staging' },
  { args: { sandbox: 'readonly' }, writableRoot: 'none', artifactDir: 'none' },
  { args: { gate: 'plan' }, writableRoot: 'none', artifactDir: 'none' },
  { args: { sandbox: 'full' }, writableRoot: 'target', artifactDir: 'staging' },
]
for (const item of DERIVED) {
  test(`推导事实·${JSON.stringify(item.args)}：brief 快照、task_detail 与 task.create.mode 同值`, async () => {
    const draft = draftOf(item.args)
    assert.equal(draft.writableRoot, item.writableRoot); assert.equal(draft.artifactDir, item.artifactDir)
    const env = await setup()
    const title = `推导 ${JSON.stringify(item.args)}`
    await call(env.tools, 'task_create', { ...sampleBrief({ title }), ...item.args })
    const task = listTasks(env.db).find(row => row.title === title)!
    assert.equal(task.brief.writableRoot, item.writableRoot); assert.equal(task.brief.artifactDir, item.artifactDir)
    const mode = env.events.find(([event]) => event === 'task.create.mode')
    assert.ok(mode, '插件日志应有 task.create.mode')
    const modeDetail = (mode[1]?.detail ?? {}) as Record<string, unknown>
    assert.equal(modeDetail.writableRoot, item.writableRoot); assert.equal(modeDetail.artifactDir, item.artifactDir)
    assert.equal(modeDetail.sandbox, draft.sandbox); assert.equal(modeDetail.gate, draft.gate)
    const detail = await call(env.tools, 'task_detail', { task_id: task.id }, { agent: { id: task.session_id } })
    assert.match(detail, new RegExp(`可写根=${item.writableRoot}`)); assert.match(detail, new RegExp(`产物目录=${item.artifactDir}`))
    env.db.close()
  })
}

// —— ③ 6 条互斥（错误码 + 文案稳定 + 未建任务）+ full + worktree 合法 ——

test('6 条互斥：readonly+plan / full+plan 抛工具错误，其余四条回执拒绝；都不建任务', async () => {
  const env = await setup()
  const target = tempDir()
  const readonlyPlan = await rejectionsOf(env, { sandbox: 'readonly', gate: 'plan' })
  assert.ok(readonlyPlan.thrown instanceof Error, '权限类互斥必须抛工具错误')
  assert.match(readonlyPlan.thrown.message, /互斥/); assert.match(readonlyPlan.thrown.message, /未创建任务/)
  assert.deepEqual(readonlyPlan.reasons, ['SANDBOX_GATE_CONFLICT']); assert.equal(readonlyPlan.tasks, 0)
  const fullPlan = await rejectionsOf(env, { sandbox: 'full', gate: 'plan' })
  assert.ok(fullPlan.thrown instanceof Error, '权限类互斥必须抛工具错误')
  assert.match(fullPlan.thrown.message, /互斥/); assert.deepEqual(fullPlan.reasons, ['SANDBOX_GATE_CONFLICT'])
  assert.equal(fullPlan.tasks, 0)
  const worktreeReadonly = await rejectionsOf(env, { sandbox: 'readonly', worktree: true, worktreeBranch: 'chore/ro', target })
  assert.match(worktreeReadonly.text, /互斥/); assert.deepEqual(worktreeReadonly.reasons, ['READONLY_CONFLICT'])
  assert.equal(worktreeReadonly.tasks, 0)
  const worktreePlan = await rejectionsOf(env, { gate: 'plan', worktree: true, worktreeBranch: 'chore/plan', target })
  assert.match(worktreePlan.text, /互斥/); assert.deepEqual(worktreePlan.reasons, ['PLAN_CONFLICT'])
  assert.equal(worktreePlan.tasks, 0)
  const checksReadonly = await rejectionsOf(env, { sandbox: 'readonly', checks: [{ command: ['node', '--test'] }], target })
  assert.match(checksReadonly.text, /只读任务不接受 checks/); assert.deepEqual(checksReadonly.reasons, ['checks-readonly-conflict'])
  assert.equal(checksReadonly.tasks, 0)
  const goalPlan = await rejectionsOf(env, { gate: 'plan', goalRounds: 3 })
  assert.match(goalPlan.text, /不接受 goalRounds/); assert.deepEqual(goalPlan.reasons, ['goal-rounds-plan-conflict'])
  assert.equal(goalPlan.tasks, 0)
  env.db.close()
})

test('full + worktree 合法（隔离是目录、沙箱是权限）', async () => {
  const env = await setup()
  const reply = await call(env.tools, 'task_create', {
    ...sampleBrief({ title: '隔离+完整' }), target: tempDir(), sandbox: 'full', worktree: true, worktreeBranch: 'chore/full-iso',
  })
  assert.doesNotMatch(reply, /互斥/)
  const task = listTasks(env.db).find(item => item.title === '隔离+完整')!
  assert.equal(task.access, 'full'); assert.equal(task.worktree_state, 'degraded')
  env.db.close()
})

// —— ④ 旧三字段显式拒（LEGACY_MODE_FIELDS，文案带三行映射）——

test('旧字段显式拒：三种映射文案都在；新旧同传同一个码；不建任务', async () => {
  const env = await setup()
  for (const legacy of [{ readOnly: true }, { planFirst: true }, { access: 'full' }]) {
    const result = await rejectionsOf(env, legacy)
    assert.ok(result.thrown instanceof Error, `旧字段 ${JSON.stringify(legacy)} 必须抛工具错误`)
    assert.deepEqual(result.reasons, ['LEGACY_MODE_FIELDS'])
    assert.match(result.thrown.message, /readOnly: true → sandbox: 'readonly'/)
    assert.match(result.thrown.message, /access: 'full' → sandbox: 'full'/)
    assert.match(result.thrown.message, /planFirst: true → sandbox: 'write', gate: 'plan'/)
    assert.match(result.thrown.message, /未创建任务/); assert.equal(result.tasks, 0)
  }
  // 新旧同传：仍是 LEGACY_MODE_FIELDS（不因为新字段合法就放行）。
  const both = await rejectionsOf(env, { readOnly: true, sandbox: 'write' })
  assert.ok(both.thrown instanceof Error); assert.deepEqual(both.reasons, ['LEGACY_MODE_FIELDS'])
  assert.equal(both.tasks, 0)
  env.db.close()
})

test('sandbox / gate 非法值显式拒（不静默降级成默认）', async () => {
  const env = await setup()
  const badSandbox = await rejectionsOf(env, { sandbox: 'workspace-write' })
  assert.match(badSandbox.text, /sandbox 只接受/); assert.deepEqual(badSandbox.reasons, ['sandbox-invalid'])
  const badGate = await rejectionsOf(env, { gate: 'true' })
  assert.match(badGate.text, /gate 只接受/); assert.deepEqual(badGate.reasons, ['gate-invalid'])
  assert.equal(badGate.tasks, 0)
  env.db.close()
})

test('原子参数边界（zod）：非字符串入参沿用原中文拒绝，空白仍按没给', async () => {
  const env = await setup()
  const numericSandbox = await rejectionsOf(env, { sandbox: 42 })
  assert.match(numericSandbox.text, /sandbox 只接受/); assert.deepEqual(numericSandbox.reasons, ['sandbox-invalid'])
  const booleanGate = await rejectionsOf(env, { gate: false })
  assert.match(booleanGate.text, /gate 只接受/); assert.deepEqual(booleanGate.reasons, ['gate-invalid'])
  const numericRole = await rejectionsOf(env, { role: 42 })
  assert.match(numericRole.text, /缺少 role/); assert.deepEqual(numericRole.reasons, ['role-required'])
  const stringRounds = await rejectionsOf(env, { goalRounds: '3' })
  assert.match(stringRounds.text, /goalRounds 只接受/); assert.deepEqual(stringRounds.reasons, ['goal-rounds'])
  const numericChain = await rejectionsOf(env, { chain: 5 })
  assert.match(numericChain.text, /chain 只接受/); assert.deepEqual(numericChain.reasons, ['chain-invalid'])
  const numericGroup = await rejectionsOf(env, { group: 42 })
  assert.match(numericGroup.text, /缺少 group/); assert.deepEqual(numericGroup.reasons, ['group-required'])
  assert.equal(numericGroup.tasks, 0)
  env.db.close()
  // 空白 = 没给（模型常用 "" 表示没有），边界校验不能把它变成拒绝。
  const blank = draftOf({ sandbox: '', gate: '  ', chain: '' })
  assert.equal(blank.sandbox, 'write'); assert.equal(blank.gate, 'none')
})

// —— ⑤ 角色默认合并 ——

test('角色默认：role 提供 sandbox/gate，显式参数逐字段覆盖，都不给走默认', async () => {
  const roles = completeRoleTable([])
  const env = await setup({ roles: () => roles })
  const planRole = draftOf({ role: 'plan' }, { roles })
  assert.equal(planRole.sandbox, 'write'); assert.equal(planRole.gate, 'plan'); assert.equal(planRole.modeSource, 'role')
  const planNone = draftOf({ role: 'plan', gate: 'none' }, { roles })
  assert.equal(planNone.sandbox, 'write'); assert.equal(planNone.gate, 'none'); assert.equal(planNone.modeSource, 'task')
  const researchWrite = draftOf({ role: 'research', sandbox: 'write' }, { roles })
  assert.equal(researchWrite.sandbox, 'write'); assert.equal(researchWrite.gate, 'none')
  const plain = draftOf({}, { roles })
  assert.equal(plain.sandbox, 'write'); assert.equal(plain.gate, 'none'); assert.equal(plain.modeSource, 'default')
  // 端到端：role:'plan' 不传参 → 台账是计划任务，brief 记 modeSource=role。
  await call(env.tools, 'task_create', { ...sampleBrief({ title: '角色计划' }), role: 'plan' })
  const task = listTasks(env.db).find(item => item.title === '角色计划')!
  assert.equal(task.plan_first, true); assert.equal(task.read_only, false)
  assert.equal(task.brief.sandbox, 'write'); assert.equal(task.brief.gate, 'plan'); assert.equal(task.brief.modeSource, 'role')
  env.db.close()
})

// —— ⑥ 结构断言：schema 里真删了三旧字段 ——

test('结构：task_create 的 parameters.properties 没有 readOnly / planFirst / access，只有 sandbox / gate', async () => {
  const env = await setup()
  const props = env.tools.task_create.parameters.properties
  for (const legacy of ['readOnly', 'planFirst', 'access']) {
    assert.equal(Object.hasOwn(props, legacy), false, `schema 不该再有 ${legacy}`)
  }
  assert.deepEqual(props.sandbox.enum, ['write', 'readonly', 'full']); assert.deepEqual(props.gate.enum, ['none', 'plan'])
  env.db.close()
})

// —— ⑦ 存量兼容：brief 带旧键的存量任务，派发参数不变 ——

test('存量兼容：brief 带 readOnly / planFirst / access 旧键的任务，派发参数仍按台账三列', async () => {
  const env = await setup()
  const legacy = createTask(env.db, {
    brief: sampleBrief({ title: '存量任务', readOnly: true, planFirst: true, access: 'full' }),
    coordinatorSession: 's-1', readOnly: true,
  })!
  await env.queue.enqueueAndPump(legacy.id)
  const spawn = env.dispatcher.calls.filter(item => item.kind === 'spawn').at(-1)!
  assert.equal(spawn.taskId, legacy.id)
  assert.equal(spawn.readOnly, true); assert.equal(spawn.planFirst, false); assert.equal(spawn.access, undefined)
  env.db.close()
})

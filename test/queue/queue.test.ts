import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, transition as transitionUnchecked, failStalePending } from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { WRITE_DEFER_DELAY_MS, WRITE_DEFER_MAX, createQueue } from '../../src/queue.ts'
import type {
  QueueDispatcher, QueueHandle, QueueMember, QueueSpawnRequest, WriteDomainJudgeInput,
} from '../../src/queue.ts'
import { decideDispatchGrant } from '../../src/write/gate.ts'
import { tempDir, sampleBrief } from '../helpers.ts'

// 台账写入入口按契约返回 `Task | undefined`；测试夹具断言这些调用必然成功，局部收敛掉 undefined（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

/** 一次 spawn 调用的记录（只收测试断言会读的字段）。 */
interface SpawnCall {
  name?: string
  label?: string
  prompt?: string
  signal?: AbortSignal
  taskId?: string
  cwd?: string
  readOnly?: boolean
  agentPreset?: string
}

/** 队列用到的派发面；spawn 允许同步返回（测试替身），注入前统一收窄到 QueueDispatcher。 */
interface TestDispatcher {
  calls?: SpawnCall[]
  slug(title: string): string
  spawn(request: QueueSpawnRequest): QueueMember | Promise<QueueMember>
  stop?(target: string): unknown
  release?(count?: number): void
  readonly alive?: number
  rolePresetOf?(task: Task): string | undefined
}

interface FakeDispatcher extends TestDispatcher {
  calls: SpawnCall[]
  release(count?: number): void
  readonly alive: number
}

/** 测试替身只实现被用到的窄面；spawn 同步返回来自夹具，这里显式收窄到装配契约。 */
const asQueueDispatcher = (fake: TestDispatcher): QueueDispatcher => fake as QueueDispatcher

/** logger 记录：`[event, fields]`，fields 只收断言会读的 detail。 */
type LogEntry = [string, Record<string, unknown> | undefined]

/** 从日志字段里取 detail.count（字段按 unknown 收窄）。 */
const detailOf = (fields: Record<string, unknown> | undefined): { count?: number } => {
  const detail = fields?.detail
  return detail !== null && typeof detail === 'object' ? detail as { count?: number } : {}
}

function fakeDispatcher({ limit = Infinity, fail = false, failTimes = 0 }: { limit?: number; fail?: boolean; failTimes?: number } = {}): FakeDispatcher {
  let alive = 0
  let failures = 0
  const calls: SpawnCall[] = []
  return {
    calls,
    slug: (title: string) => `slug-${title}`,
    spawn({ name, label, prompt, signal, taskId, cwd, readOnly }) {
      calls.push({ name, label, prompt, signal, taskId, cwd, readOnly })
      if (fail || failures < failTimes) {
        failures += 1
        throw new Error('spawn 挂了')
      }
      if (alive >= limit) {
        throw Object.assign(new Error('subagent limit reached'), { code: 'ACTIVATION_LIMIT_REACHED' })
      }
      alive += 1
      return { id: `child-${alive}`, sessionId: `child-${alive}`, target: `child-${alive}`, name: label }
    },
    release(count = 1) { alive = Math.max(0, alive - count) },
    get alive() { return alive },
  }
}

interface SetupOptions {
  limit?: number
  retryDelaysMs?: number[]
  dispatcher?: TestDispatcher
  notifier?: { push?: (item: Record<string, unknown>) => unknown }
}

const setup = async ({ limit = Infinity, retryDelaysMs = [0], dispatcher: custom, notifier }: SetupOptions = {}): Promise<{ db: DatabaseSync; dispatcher: FakeDispatcher; queue: QueueHandle }> => {
  const db = await openLedger(tempDir())
  const dispatcher = (custom ?? fakeDispatcher({ limit })) as FakeDispatcher
  const queue = createQueue({ db, dispatcher: asQueueDispatcher(dispatcher), retryDelaysMs, notifier })
  return { db, dispatcher, queue }
}

test('load 后按创建顺序派发 pending', async () => {
  const { db, dispatcher, queue } = await setup()
  const first = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  const second = createTask(db, { brief: sampleBrief({ title: '乙' }), coordinatorSession: 's-1' })
  queue.load()
  await queue.pump()
  assert.equal(getTask(db, first.id).status, 'running')
  assert.equal(getTask(db, second.id).status, 'running')
  assert.deepEqual(dispatcher.calls.map(call => call.label), ['甲', '乙'])
  assert.equal(dispatcher.calls[0].name, 'slug-甲')
  // 没有 brief 消息（直接建台账）时用 renderBrief 兜底：任务引用 + task_detail 指引。
  assert.match(String(dispatcher.calls[0].prompt), new RegExp(`【任务引用】${first.ref}`))
  assert.match(String(dispatcher.calls[0].prompt), /task_detail/)
  assert.equal(String(dispatcher.calls[0].prompt).includes('【任务】'), false)
  db.close()
})

test('派发时把 task.target_dir 作为 cwd 传给 dispatcher', async () => {
  const { db, dispatcher, queue } = await setup()
  createTask(db, { brief: sampleBrief({ title: '带目录' }), coordinatorSession: 's-1', targetDir: 'C:/work/project' })
  createTask(db, { brief: sampleBrief({ title: '无目录' }), coordinatorSession: 's-1' })
  queue.load()
  await queue.pump()
  assert.equal(dispatcher.calls[0].cwd, 'C:/work/project')
  assert.equal(dispatcher.calls[1].cwd, undefined)
  db.close()
})

test('容量满：任务留 pending + queued_at；释放后补位并清标记', async () => {  const { db, dispatcher, queue } = await setup({ limit: 1 })
  const first = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  const second = createTask(db, { brief: sampleBrief({ title: '乙' }), coordinatorSession: 's-1' })
  await queue.enqueueAndPump(first.id)
  const outcome = await queue.enqueueAndPump(second.id)
  assert.equal(getTask(db, first.id).status, 'running')
  const queued = outcome.task
  assert.ok(queued)
  assert.equal(queued.status, 'pending')
  assert.notEqual(queued.queued_at, null)
  assert.equal(outcome.position, 1)

  dispatcher.release()
  await queue.pump()
  const resumed = getTask(db, second.id)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.queued_at, null)
  db.close()
})

test('角色预设通道：dispatcher.rolePresetOf 给出的 agentPreset 传给 spawn；没给就不带', async () => {
  const db = await openLedger(tempDir())
  const calls: QueueSpawnRequest[] = []
  const roleIdOf = (task: Task): unknown => {
    const role = task.brief?.role
    return role !== null && typeof role === 'object' ? (role as { id?: unknown }).id : undefined
  }
  const dispatcher: TestDispatcher = {
    slug: (title: string) => `slug-${title}`,
    rolePresetOf: (task: Task) => (roleIdOf(task) === 'e2e-temp' ? 'dsh-orchestrator-role-e2e-temp' : undefined),
    spawn(args: QueueSpawnRequest) {
      calls.push(args)
      return { id: 'c1', sessionId: 'c1', target: 'c1', name: args.label }
    },
  }
  const queue = createQueue({ db, dispatcher: asQueueDispatcher(dispatcher), retryDelaysMs: [0] })
  createTask(db, { brief: sampleBrief({ title: '带角色', role: { id: 'e2e-temp', name: 'E2E 临时角色' } }), coordinatorSession: 's-1' })
  createTask(db, { brief: sampleBrief({ title: '无角色' }), coordinatorSession: 's-1' })
  queue.load()
  await queue.pump()
  assert.equal(calls[0].agentPreset, 'dsh-orchestrator-role-e2e-temp')
  assert.equal(calls[1].agentPreset, undefined)
  db.close()
})

test('readOnly：spawn 收到 readOnly；派发失败通知也带 readOnly', async () => {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const queue = createQueue({ db, dispatcher: asQueueDispatcher(dispatcher), retryDelaysMs: [0] })
  const task = createTask(db, { brief: sampleBrief({ title: '只读任务' }), coordinatorSession: 's-1', readOnly: true })
  queue.enqueue(task.id)
  await queue.pump()
  assert.equal(dispatcher.calls[0].readOnly, true)
  db.close()

  const pushed: Array<Record<string, unknown>> = []
  const db2 = await openLedger(tempDir())
  const failing = createQueue({
    db: db2,
    dispatcher: asQueueDispatcher(fakeDispatcher({ fail: true })),
    retryDelaysMs: [0],
    notifier: { push: item => pushed.push(item) },
  })
  const ro = createTask(db2, { brief: sampleBrief({ title: '只读失败' }), coordinatorSession: 's-1', readOnly: true })
  failing.enqueue(ro.id)
  await failing.pump()
  const failed = pushed.find(item => item.status === 'failed')
  assert.ok(failed)
  assert.equal(failed.readOnly, true)
  db2.close()
})


test('非容量错误：标 failed 并继续下一个', async () => {
  const { db } = await setup()
  const first = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  const second = createTask(db, { brief: sampleBrief({ title: '乙' }), coordinatorSession: 's-1' })
  const failedQueue = createQueue({ db, dispatcher: asQueueDispatcher(fakeDispatcher({ fail: true })), retryDelaysMs: [0] })
  failedQueue.enqueue(first.id)
  failedQueue.enqueue(second.id)
  await failedQueue.pump()
  assert.equal(getTask(db, first.id).status, 'failed')
  assert.match(getTask(db, first.id).error ?? '', /子会话创建失败/)
  assert.equal(getTask(db, second.id).status, 'failed')
  db.close()
})

test('容量满时整条队列都标 queued_at，重启清理不会误杀', async () => {
  const { db, queue } = await setup({ limit: 1 })
  const first = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  const second = createTask(db, { brief: sampleBrief({ title: '乙' }), coordinatorSession: 's-1' })
  const third = createTask(db, { brief: sampleBrief({ title: '丙' }), coordinatorSession: 's-1' })
  queue.enqueue(first.id)
  queue.enqueue(second.id)
  queue.enqueue(third.id)
  await queue.pump()

  assert.equal(getTask(db, first.id).status, 'running')
  assert.equal(getTask(db, second.id).status, 'pending')
  assert.equal(getTask(db, third.id).status, 'pending')
  assert.notEqual(getTask(db, second.id).queued_at, null)
  assert.notEqual(getTask(db, third.id).queued_at, null)

  // 把创建时间调到很老，模拟重启时已经超过 staleMinutes；排队中的任务不能被判「派发中断」
  db.prepare("UPDATE tasks SET created_at = 1 WHERE status = 'pending'").run()
  const cleanup = failStalePending(db, { staleMinutes: 1 })
  assert.equal(cleanup.count, 0)
  assert.equal(getTask(db, second.id).status, 'pending')
  db.close()
})

test('spawn 在途时任务被取消：收掉子会话、不误删后续任务、pump 不死', async () => {
  const db = await openLedger(tempDir())
  let releaseSpawn: () => void = () => {}
  const gate = new Promise<void>(resolve => { releaseSpawn = () => resolve() })
  const calls: string[] = []
  const disposed: string[] = []
  const dispatcher: TestDispatcher = {
    slug: (title: string) => `slug-${title}`,
    async spawn({ taskId }) {
      calls.push(taskId)
      await gate
      return { id: `child-${taskId}`, sessionId: `child-${taskId}`, target: `child-${taskId}`, name: taskId }
    },
    async stop(target: string) { disposed.push(target) },
  }
  const queue = createQueue({ db, dispatcher: asQueueDispatcher(dispatcher), retryDelaysMs: [0] })
  const first = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  const second = createTask(db, { brief: sampleBrief({ title: '乙' }), coordinatorSession: 's-1' })
  queue.enqueue(first.id)
  queue.enqueue(second.id)

  const pumping = queue.pump()
  // A 的 spawn 还在等，用户把 A 停掉（task_stop 的 pending 分支）
  transition(db, first.id, 'cancelled')
  queue.remove(first.id)
  releaseSpawn()
  await pumping

  assert.equal(calls[0], first.id)
  assert.deepEqual(disposed, [`child-${first.id}`])
  assert.equal(getTask(db, first.id).status, 'cancelled')
  assert.equal(getTask(db, second.id).status, 'running')
  assert.equal(queue.size(), 0)
  db.close()
})

test('stop 后队列中的任务不再派发', async () => {
  const { db, dispatcher, queue } = await setup()
  const task = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  queue.enqueue(task.id)
  queue.stop()
  await queue.pump()
  assert.equal(getTask(db, task.id).status, 'pending')
  assert.equal(dispatcher.calls.length, 0)
  db.close()
})

test('已非 pending 的队首会被丢弃，不重复派发', async () => {
  const { db, dispatcher, queue } = await setup()
  const task = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'cancelled')
  queue.enqueue(task.id)
  await queue.pump()
  assert.equal(dispatcher.calls.length, 0)
  assert.equal(queue.size(), 0)
  db.close()
})


test('协调者会话未就绪：按可重试处理，任务留 pending、不发失败通知', async () => {
  const pushes: Array<Record<string, unknown>> = []
  const dispatcher: TestDispatcher = { slug: (title: string) => title, async spawn() { throw new Error('协调者会话尚未就绪（agent.session 为空），稍后重试') } }
  const { db, queue } = await setup({ dispatcher, notifier: { push: item => pushes.push(item) } })
  const task = createTask(db, { brief: sampleBrief({ title: '未就绪' }), coordinatorSession: 's-1' })
  await queue.enqueueAndPump(task.id)
  assert.equal(getTask(db, task.id).status, 'pending')
  assert.equal(pushes.length, 0)
  db.close()
})

test('派发真失败：任务 failed 并给主会话推一条 system 通知', async () => {
  const pushes: Array<Record<string, unknown>> = []
  const dispatcher: TestDispatcher = { slug: (title: string) => title, async spawn() { throw new Error('boom') } }
  const { db, queue } = await setup({ dispatcher, notifier: { push: item => pushes.push(item) } })
  const task = createTask(db, { brief: sampleBrief({ title: '真失败' }), coordinatorSession: 's-1' })
  await queue.enqueueAndPump(task.id)
  assert.equal(getTask(db, task.id).status, 'failed')
  assert.match(getTask(db, task.id).error ?? '', /boom/)
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].status, 'failed')
  assert.equal(pushes[0].system, true)
  assert.match(String(pushes[0].summary), /boom/)
  db.close()
})

// ---- C（链可靠推进）：写域被占 → 等，不判死 ----
//
// 口径：占用是**可重试冲突**（占用方交付/关闭后就能派），所以——晋升前被占 → 留 waiting_dep；
// preflight 被占 → 留 pending；节奏 12 次 × 30 秒（常量），到上限只通知、仍不判 failed、不丢任务。

const occupiedSetup = async () => {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const pushes: Array<Record<string, unknown>> = []
  const logs: LogEntry[] = []
  const dir = tempDir()
  const judge = ({ taskId, directory }: WriteDomainJudgeInput) => decideDispatchGrant({ db, taskId, directory, mode: 'require' })
  const queue = createQueue({
    db,
    dispatcher: asQueueDispatcher(dispatcher),
    retryDelaysMs: [0],
    writableRootJudge: judge,
    notifier: { push: item => pushes.push(item) },
    logger: { log: (event, fields) => logs.push([event, fields]) },
  })
  // 占着目标目录的活跃任务（另一个子会话在写）。
  const holder = createTask(db, { brief: sampleBrief({ title: '占位' }), coordinatorSession: 's-1', targetDir: dir })
  transition(db, holder.id, 'running', { sessionId: 'child-hold', target: 'child-hold' })
  return { db, dispatcher, queue, pushes, logs, dir, holder }
}

test('C：晋升遇写域被占 → 仍 waiting_dep（不迁移、不连坐），释放后一次 pump 就晋升派发', async () => {
  const f = await occupiedSetup()
  const upstream = createTask(f.db, { brief: sampleBrief({ title: '上游' }), coordinatorSession: 's-1', status: 'done' })
  const downstream = createTask(f.db, {
    brief: sampleBrief({ title: '下游' }), coordinatorSession: 's-1', dependsOn: [upstream.id], status: 'waiting_dep', targetDir: f.dir,
  })

  await f.queue.pump()
  assert.equal(getTask(f.db, downstream.id).status, 'waiting_dep', '目录被占：留在 waiting_dep，不迁移、不入队')
  assert.equal(f.dispatcher.calls.length, 0)
  assert.ok(f.logs.some(([event]) => event === 'task.dep.deferred'), '晋升被推迟要留审计')

  // 释放占用（占用方被停掉）→ 下一次 pump 就晋升并真的派发。
  transition(f.db, f.holder.id, 'cancelled')
  await f.queue.pump()
  assert.equal(getTask(f.db, downstream.id).status, 'running')
  assert.equal(f.dispatcher.calls.length, 1)
  f.db.close()
})

test('C：preflight 被占 → 留 pending + 一条 stalled 通知（不判 failed），释放后 pump 即派发', async () => {
  const f = await occupiedSetup()
  const task = createTask(f.db, { brief: sampleBrief({ title: '同目录任务' }), coordinatorSession: 's-1', targetDir: f.dir })
  await f.queue.enqueueAndPump(task.id)

  const kept = getTask(f.db, task.id)
  assert.equal(kept.status, 'pending', '写域被占不判 failed')
  assert.equal(kept.error, null)
  assert.equal(f.dispatcher.calls.length, 0)
  const deferred = f.logs.find(([event]) => event === 'task.spawn.write-deferred')
  assert.ok(deferred !== undefined, '要留 task.spawn.write-deferred 审计')
  assert.equal(detailOf(deferred[1]).count, 1)
  assert.deepEqual(f.pushes.map(item => item.status), ['stalled'])
  assert.match(String(f.pushes[0].summary), /每 30 秒自动重试/)

  transition(f.db, f.holder.id, 'cancelled')
  await f.queue.pump()
  assert.equal(getTask(f.db, task.id).status, 'running')
  assert.equal(f.dispatcher.calls.length, 1)
  f.db.close()
})

test('C：占用持续 → 12 次（30 秒一档）后只再通知一次，仍不判 failed、任务不丢', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const f = await occupiedSetup()
  const task = createTask(f.db, { brief: sampleBrief({ title: '一直被占' }), coordinatorSession: 's-1', targetDir: f.dir })
  await f.queue.enqueueAndPump(task.id)
  assert.equal(f.pushes.length, 1)

  for (let index = 1; index < WRITE_DEFER_MAX; index += 1) {
    t.mock.timers.tick(WRITE_DEFER_DELAY_MS)
    await f.queue.pump()
  }
  const kept = getTask(f.db, task.id)
  assert.equal(kept.status, 'pending', '用尽仍不判死')
  assert.equal(kept.error, null)
  const counts = f.logs.filter(([event]) => event === 'task.spawn.write-deferred').map(([, fields]) => detailOf(fields).count)
  assert.equal(counts.at(-1), WRITE_DEFER_MAX, '12 次一档，计数封顶')
  const summaries = f.pushes.filter(item => item.taskId === task.id).map(item => item.summary)
  assert.equal(summaries.length, 2, '首次一条 + 上限一条，不刷屏')
  assert.match(String(summaries[1]), /一直被占用/)
  assert.equal(getTask(f.db, task.id).status, 'pending')

  // 到上限之后的每个 30s 窗口都不许再推（15 个窗口总共仍只 1 条上限通知）。
  for (let index = 0; index < 3; index += 1) {
    t.mock.timers.tick(WRITE_DEFER_DELAY_MS)
    await f.queue.pump()
  }
  assert.equal(f.pushes.filter(item => item.taskId === task.id).length, 2, '上限通知只推一次，不随窗口重复')
  assert.equal(f.logs.filter(([event]) => event === 'task.spawn.write-deferred').length, 15, '日志仍逐窗口留审计')

  // 上限之后仍然「释放即派发」：任务没被丢掉。
  transition(f.db, f.holder.id, 'cancelled')
  await f.queue.pump()
  assert.equal(getTask(f.db, task.id).status, 'running')
  f.db.close()
})

test('应改2：晋升被写域挡住 → 首次通知一次；12×30s 有上限，到上限后不再自己排重试', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const f = await occupiedSetup()
  const upstream = createTask(f.db, { brief: sampleBrief({ title: '上游2' }), coordinatorSession: 's-1', status: 'done' })
  const downstream = createTask(f.db, {
    brief: sampleBrief({ title: '等待晋升' }), coordinatorSession: 's-1', dependsOn: [upstream.id], status: 'waiting_dep', targetDir: f.dir,
  })

  await f.queue.pump()
  const stalls = () => f.pushes.filter(item => item.taskId === downstream.id && item.status === 'stalled')
  assert.equal(stalls().length, 1, '晋升被挡住要通知协调者（旧行为只有一行日志）')
  assert.match(String(stalls()[0].summary), /暂不晋升/)
  for (let index = 1; index < WRITE_DEFER_MAX; index += 1) {
    t.mock.timers.tick(WRITE_DEFER_DELAY_MS)
    await f.queue.pump()
  }
  const counts = f.logs.filter(([event]) => event === 'task.dep.deferred-wait').map(([, fields]) => detailOf(fields).count)
  assert.equal(counts.at(-1), WRITE_DEFER_MAX, '晋升推迟也吃 12 次预算')
  assert.equal(stalls().length, 2, '首次一条 + 上限一条')
  assert.match(String(stalls()[1].summary), /一直被占用/)
  // 到上限后不再自排 30s 定时器：没有新窗口就不该再有轮询日志（tick 一次也不会自己 pump）。
  const before = f.logs.filter(([event]) => event === 'task.dep.deferred-wait').length
  t.mock.timers.tick(WRITE_DEFER_DELAY_MS * 3)
  await Promise.resolve()
  assert.equal(f.logs.filter(([event]) => event === 'task.dep.deferred-wait').length, before, '上限后停止自排轮询')
  assert.equal(getTask(f.db, downstream.id).status, 'waiting_dep')

  // 外部 pump（占用方释放后的一次唤醒）仍能晋升并派发。
  transition(f.db, f.holder.id, 'cancelled')
  await f.queue.pump()
  assert.equal(getTask(f.db, downstream.id).status, 'running')
  f.db.close()
})

test('S1：两个依赖已就绪、同写域的 waiting_dep 互推 → 检测到死锁并只通知一次', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const db = await openLedger(tempDir())
  const dir = tempDir()
  const pushes: Array<Record<string, unknown>> = []
  const logs: LogEntry[] = []
  const queue = createQueue({
    db,
    dispatcher: asQueueDispatcher(fakeDispatcher()),
    retryDelaysMs: [0],
    writableRootJudge: ({ taskId, directory }: WriteDomainJudgeInput) => decideDispatchGrant({ db, taskId, directory, mode: 'require' }),
    notifier: { push: item => pushes.push(item) },
    logger: { log: (event, fields) => logs.push([event, fields]) },
  })
  const first = createTask(db, { brief: sampleBrief({ title: '上游甲' }), coordinatorSession: 's-1', status: 'done' })
  const second = createTask(db, { brief: sampleBrief({ title: '上游乙' }), coordinatorSession: 's-1', status: 'done' })
  const left = createTask(db, {
    brief: sampleBrief({ title: '左' }), coordinatorSession: 's-1', dependsOn: [first.id], status: 'waiting_dep', targetDir: dir,
  })
  const right = createTask(db, {
    brief: sampleBrief({ title: '右' }), coordinatorSession: 's-1', dependsOn: [second.id], status: 'waiting_dep', targetDir: dir,
  })

  await queue.pump()
  // 互推：两个都留在 waiting_dep，谁都不晋升。
  assert.equal(getTask(db, left.id).status, 'waiting_dep')
  assert.equal(getTask(db, right.id).status, 'waiting_dep')
  const deadlocks = () => pushes.filter(item => /互相等待/.test(String(item.summary)))
  assert.equal(deadlocks().length, 1, '互推死锁要通知一次')
  assert.match(String(deadlocks()[0].summary), /dependsOn/)
  assert.ok(logs.some(([event]) => event === 'task.dep.deadlock'), '死锁要留审计')
  // 同一组只通知一次（再来一个窗口也不重复推）。
  t.mock.timers.tick(WRITE_DEFER_DELAY_MS)
  await queue.pump()
  assert.equal(deadlocks().length, 1, '同一组死锁不重复通知')
  db.close()
})

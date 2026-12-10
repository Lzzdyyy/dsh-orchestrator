import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import {
  openLedger, createTask as createTaskUnchecked, transition as transitionUnchecked, markQueued, setTaskArtifacts,
} from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import type { PanelActions } from '../../src/panel-actions.ts'
import { createHostRoute, HOST_ROUTE, HOST_ROUTE_OPTIONS } from '../../src/host-route.ts'
import { createWorkbench } from '../../src/workbench.ts'
import type { ScheduleHost } from '../../src/workbench.ts'
import type { MainNavHandle, MainNavRecord } from '../../src/main-nav.ts'
import { tempDir, sampleBrief, markDone } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

/** JSON 对象（面板响应是外部输入，按记录读取、逐字段断言）。 */
type Row = Record<string, unknown>
const recordOf = (value: unknown): Row => (value !== null && typeof value === 'object' ? value as Row : {})
const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** 部分实现收窄成完整 PanelActions（同 asDispatcher：断言来自 object，调用点仍受接口约束）。 */
const asPanel = (fake: object): PanelActions => fake as PanelActions

/** 测试用面板注入面：只约束本文件会用到的成员，返回形状由各断言负责。 */
interface FakePanel {
  detail?: (taskId: string) => unknown
  artifacts?: (limit?: number) => unknown
  preview?: (taskId: string, path: string) => unknown
  stop?: (taskId: string) => Promise<unknown>
  retry?: (taskId: string) => Promise<unknown>
  close?: (taskId: string) => Promise<unknown>
  delete?: (taskId: string) => Promise<unknown>
  message?: (taskId: string, message: string) => Promise<unknown>
}

type Call = [string, ...unknown[]]

const request = (body: unknown): Request => new Request('http://localhost/api/orchestrator', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const countOf = (db: DatabaseSync, sql: string): number =>
  Number(recordOf(foundOf(db.prepare(sql).get(), '计数查询应有结果')).n)

const counts = (db: DatabaseSync): Record<string, number> => ({
  tasks: countOf(db, 'SELECT count(*) AS n FROM tasks'),
  messages: countOf(db, 'SELECT count(*) AS n FROM messages'),
  settings: countOf(db, 'SELECT count(*) AS n FROM settings'),
  notifications: countOf(db, 'SELECT count(*) AS n FROM notifications'),
})

/** 解析任意 JSON 响应对象（字段由调用点断言）。 */
const jsonOf = async (response: Response | Promise<Response>): Promise<Row> => recordOf(await (await response).json())

/** snapshot 的响应形状（只声明本文件会用的结构）。 */
interface SnapshotBody extends Row {
  tasks: Row[]
  mainSession: Row
  teamBoard: Row
}
const snapshotOf = async (response: Response | Promise<Response>): Promise<SnapshotBody> =>
  await (await response).json() as SnapshotBody

/** 把 JSON 数组读成记录数组（非数组按空数组）。 */
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value.map(item => recordOf(item)) : [])


const setup = async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-1', live: true }), staleMinutes: 30 })
  return { db, handler }
}

test('路由声明：POST /api/orchestrator，buffered body', () => {
  assert.equal(HOST_ROUTE, '/api/orchestrator')
  assert.deepEqual(HOST_ROUTE_OPTIONS, { path: '/api/orchestrator', methods: ['POST'], requestBody: 'buffered' })
})

test('snapshot 返回任务安全字段与协调者状态', async () => {
  const { db, handler } = await setup()
  const task = createTask(db, { brief: sampleBrief({ title: '甲', goal: '目标', user_verbatim: '用户原话' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  const response = await handler(request({ endpoint: 'snapshot' }))
  assert.equal(response.status, 200)
  const body = await snapshotOf(response)
  assert.equal(body.ok, true)
  assert.deepEqual(body.mainSession, {
    id: 's-1',
    ids: ['s-1'],
    live: true,
    anyLive: true,
    coordinators: [{ id: 's-1', primary: true, live: null }],
    context: null,
  }, '主会话状态（0.36.0 增加 ids/anyLive/coordinators；0.25.0 的只读 context 观测槽保留）')
  assert.equal(body.tasks.length, 1)
  const row = body.tasks[0]
  assert.equal(row.id, task.id)
  assert.equal(row.title, '甲')
  assert.equal(row.status, 'running')
  assert.equal(row.label, '进行中')
  assert.equal(row.tone, 'info')
  assert.equal(row.childSessionId, 'c-1')
  // 会话归属：客户端回复底部 chip 靠这个字段判断「任务是不是当前会话派出去的」。
  assert.equal(row.coordinatorSession, 's-1')
  assert.equal(row.queued, false)
  assert.equal(row.readOnly, false)
  const readOnlyTask = createTask(db, { brief: sampleBrief({ title: '只读', goal: 'g' }), coordinatorSession: 's-1', readOnly: true })
  const nextBody = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  assert.equal(foundOf(nextBody.tasks.find(item => item.id === readOnlyTask.id)).readOnly, true)
  assert.equal(typeof row.lastEventAt, 'number')
  assert.equal('goal' in row, false)
  assert.equal('user_verbatim' in row, false)
  db.close()
})

test('snapshot 返回待决计数（waiting_user / waiting_auth / delivered）', async () => {
  const { db, handler } = await setup()
  const waiting = createTask(db, { brief: sampleBrief({ title: '等你' }), coordinatorSession: 's-1' })
  transition(db, waiting.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  transition(db, waiting.id, 'waiting_user')
  const auth = createTask(db, { brief: sampleBrief({ title: '要授权' }), coordinatorSession: 's-1' })
  transition(db, auth.id, 'running', { sessionId: 'c-2', target: 'c-2' })
  transition(db, auth.id, 'waiting_auth')
  const delivered = createTask(db, { brief: sampleBrief({ title: '待确认' }), coordinatorSession: 's-1' })
  transition(db, delivered.id, 'running', { sessionId: 'c-3', target: 'c-3' })
  transition(db, delivered.id, 'delivered')
  createTask(db, { brief: sampleBrief({ title: '在跑' }), coordinatorSession: 's-1' })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  assert.equal(body.inboxCount, 3)
  const row = foundOf(body.tasks.find(item => item.id === delivered.id))
  assert.equal(row.status, 'delivered')
  assert.equal(row.label, '待确认')
  assert.equal(row.tone, 'warn')
  assert.equal(row.canClose, true)
  assert.equal(row.canFollowup, true)
  assert.equal(row.canDelete, false)
  assert.ok(Number.isFinite(row.deliveredAt))
  assert.equal(row.closeReason, null)
  // P2-3 交接契约 v1（精简版）：交付未确认时 acceptedAt/acceptedBy 都是 null，契约版本可判定。
  assert.deepEqual(row.handoff, {
    contract: 1,
    deliveredAt: row.deliveredAt,
    acceptedAt: null,
    acceptedBy: null,
    acceptedByLabel: null,
    acceptanceOk: null,
  })
  // 没交付过的任务没有交接（null，而不是空壳对象）。
  assert.equal(foundOf(body.tasks.find(item => item.id === waiting.id)).handoff, null)
  db.close()
})

test('snapshot 带 P1 字段：依赖/分组/写域/优先级', async () => {
  const { db, handler } = await setup()
  const task = createTask(db, {
    brief: sampleBrief({ title: 'P1 任务' }), coordinatorSession: 's-1',
    dependsOn: ['t-upstream'], groupId: '发布', writeScopes: ['src/api'], priority: 7,
    status: 'waiting_dep',
  })
  db.prepare('UPDATE tasks SET question = ?, question_options_json = ? WHERE id = ?').run('选哪个？', JSON.stringify(['A', 'B']), task.id)
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const row = foundOf(body.tasks.find(item => item.id === task.id))
  assert.deepEqual(row.dependsOn, ['t-upstream'])
  assert.equal(row.groupId, '发布')
  assert.deepEqual(row.writeScopes, ['src/api'])
  assert.equal(row.priority, 7)
  assert.equal(row.question, '选哪个？')
  assert.deepEqual(row.options, ['A', 'B'])
  db.close()
})

test('snapshot 带官方 Team 板只读快照（P2-4）：默认降级、可注入只读行、读抛错也不 500', async () => {
  const db = await openLedger(tempDir())
  // 1) 未装配：稳定降级形状（面板据此隐藏该分区，不假装「没有官方板」）。
  const plain = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-1', live: true }) })
  const plainBody = await jsonOf(plain(request({ endpoint: 'snapshot' })))
  assert.equal(recordOf(plainBody.teamBoard).enabled, false)
  assert.deepEqual(recordOf(plainBody.teamBoard).rows, [])
  assert.equal(recordOf(recordOf(plainBody.teamBoard).degraded).code, 'TEAM_BOARD_UNAVAILABLE')

  // 2) 装配只读视图：行原样下发（只读分区不改台账）。
  const rows = [{
    id: 'task-3', revision: 2, subject: '官方任务', status: 'in_progress', statusLabel: '进行中',
    owner: 'w-1', blockedBy: [], writeScopes: ['src/'], ready: false,
  }]
  const before = counts(db)
  const wired = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    teamBoard: () => ({ enabled: true, rows, degraded: null }),
  })
  const body = await snapshotOf(wired(request({ endpoint: 'snapshot' })))
  assert.deepEqual(body.teamBoard, { enabled: true, rows, degraded: null })
  assert.deepEqual(counts(db), before, 'snapshot 不应写库')

  // 3) 读板抛错：降级而不是 500（快照是面板轮询入口，不能因为一块只读分区挂掉）。
  const broken = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    teamBoard: () => { throw new Error('boom') },
  })
  const response = await broken(request({ endpoint: 'snapshot' }))
  assert.equal(response.status, 200)
  assert.equal(recordOf(recordOf((await jsonOf(response)).teamBoard).degraded).code, 'TEAM_BOARD_READ_FAILED')
  db.close()
})

test('snapshot 任务行带官方 Team 关联（teamTask）：没关联是 null，有关联带创建时 revision', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-1', live: true }) })
  const plain = createTask(db, { brief: sampleBrief({ title: '没关联' }), coordinatorSession: 's-1' })
  const linked = createTask(db, {
    brief: sampleBrief({ title: '有关联' }),
    coordinatorSession: 's-1',
    teamTask: { id: 'task-3', revision: 2 },
  })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  assert.equal(foundOf(body.tasks.find(item => item.id === plain.id)).teamTask, null)
  assert.deepEqual(foundOf(body.tasks.find(item => item.id === linked.id)).teamTask, { id: 'task-3', revision: 2 })
  db.close()
})

test('未知端点返回 400，不泄漏内部错误', async () => {
  const { db, handler } = await setup()
  const response = await handler(request({ endpoint: 'delete-everything' }))
  assert.equal(response.status, 400)
  const body = await jsonOf(response)
  assert.deepEqual(body, { ok: false, code: 'UNKNOWN_ENDPOINT', error: 'unknown-endpoint' })
  db.close()
})

test('面板动作端点：detail/artifacts/stop/retry/message/close 走 panel，失败返回 400', async () => {
  const db = await openLedger(tempDir())
  const calls: Call[] = []
  const panel: FakePanel = {
    detail: taskId => ({ ok: true, taskId }),
    artifacts: limit => ({ ok: true, limit }),
    stop: async taskId => { calls.push(['stop', taskId]); return { ok: true, taskId } },
    retry: async taskId => { calls.push(['retry', taskId]); return { ok: true, taskId } },
    close: async taskId => { calls.push(['close', taskId]); return { ok: true, taskId, status: 'done' } },
    message: async (taskId, message) => {
      calls.push(['message', taskId, message])
      return message === '' ? { ok: false, error: '消息不能为空' } : { ok: true, taskId }
    },
  }
  const handler = createHostRoute({ db, panel: asPanel(panel), coordinatorStatus: () => ({ id: 's-1', live: true }) })
  const detail = await jsonOf(handler(request({ endpoint: 'detail', taskId: 't-1' })))
  assert.equal(detail.taskId, 't-1')
  const artifacts = await jsonOf(handler(request({ endpoint: 'artifacts', limit: 5 })))
  assert.equal(artifacts.limit, 5)
  await handler(request({ endpoint: 'stop', taskId: 't-1' }))
  await handler(request({ endpoint: 'retry', taskId: 't-1' }))
  await handler(request({ endpoint: 'close', taskId: 't-1' }))
  const bad = await handler(request({ endpoint: 'message', taskId: 't-1', message: '' }))
  assert.equal(bad.status, 400)
  assert.deepEqual(calls, [['stop', 't-1'], ['retry', 't-1'], ['close', 't-1'], ['message', 't-1', '']])
  db.close()
})

test('preview 端点把 taskId/path 透传给 panel.preview', async () => {
  const db = await openLedger(tempDir())
  const calls: Call[] = []
  const panel: FakePanel = {
    detail: () => ({ ok: true }),
    artifacts: () => ({ ok: true, items: [] }),
    preview: (taskId, path) => { calls.push([taskId, path]); return { ok: true, kind: 'text', text: 'hi' } },
  }
  const handler = createHostRoute({ db, panel: asPanel(panel) })
  const response = await handler(request({ endpoint: 'preview', taskId: 't-1', path: 'C:/w/a.md' }))
  assert.equal(response.status, 200)
  assert.deepEqual(await jsonOf(response), { ok: true, kind: 'text', text: 'hi' })
  assert.deepEqual(calls, [['t-1', 'C:/w/a.md']])
  db.close()
})

test('坏 body / 空 body 也不会写台账', async () => {
  const { db, handler } = await setup()
  const before = counts(db)
  const bad = new Request('http://localhost/api/orchestrator', { method: 'POST', body: 'not-json' })
  const response = await handler(bad)
  assert.equal(response.status, 400)
  assert.deepEqual(counts(db), before)
  db.close()
})

test('调用所有端点后台账零写入', async () => {
  const { db, handler } = await setup()
  const task = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  const before = counts(db)
  await handler(request({ endpoint: 'snapshot' }))
  await handler(request({ endpoint: 'snapshot' }))
  await handler(request({ endpoint: 'session-role', sessionId: 's-1' }))
  await handler(request({ endpoint: 'session-role', sessionId: 'c-1' }))
  await handler(request({ endpoint: 'nope' }))
  assert.deepEqual(counts(db), before)
  db.close()
})

test('未打开主会话：mainSession.id 为 null (JSON null)', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: undefined, live: false }) })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  assert.equal(recordOf(body.mainSession).id, null)
  assert.equal(recordOf(body.mainSession).live, false)
  db.close()
})

test('session-role：任务入口判定——当前会话在协调者名单里 isMain=true（副协调者也 true）', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-main', ids: ['s-main', 's-side'], live: true }) })
  const main = await handler(request({ endpoint: 'session-role', sessionId: 's-main' }))
  assert.equal(main.status, 200)
  assert.deepEqual(await jsonOf(main), { ok: true, isMain: true, coordinatorCount: 2 })
  const side = await handler(request({ endpoint: 'session-role', sessionId: 's-side' }))
  assert.deepEqual(await jsonOf(side), { ok: true, isMain: true, coordinatorCount: 2 }, '副协调者同样拿到入口')
  const child = await handler(request({ endpoint: 'session-role', sessionId: 'c-child' }))
  assert.deepEqual(await jsonOf(child), { ok: true, isMain: false, coordinatorCount: 2 })
  // 语义：不在名单里（含子会话、空 body、空串）都隐藏任务入口。
  assert.equal((await jsonOf(handler(request({ endpoint: 'session-role' })))).isMain, false)
  assert.equal((await jsonOf(handler(request({ endpoint: 'session-role', sessionId: '' })))).isMain, false)
  assert.equal((await jsonOf(handler(request({ endpoint: 'session-role', sessionId: 42 })))).isMain, false)
  db.close()
})

test('session-role：只有单值 id 的旧装配也按单元素名单判定；未打开 / coordinatorStatus 缺失时降级为 false', async () => {
  const db = await openLedger(tempDir())
  const legacy = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-main', live: true }) })
  assert.deepEqual(
    await jsonOf(legacy(request({ endpoint: 'session-role', sessionId: 's-main' }))),
    { ok: true, isMain: true, coordinatorCount: 1 },
    '兼容旧装配：只有 id 时名单 = [id]',
  )
  const noMain = createHostRoute({ db, coordinatorStatus: () => ({ id: undefined, live: false }) })
  assert.deepEqual(
    await jsonOf(noMain(request({ endpoint: 'session-role', sessionId: 's-main' }))),
    { ok: true, isMain: false, coordinatorCount: 0 },
  )
  const noStatus = createHostRoute({ db })
  assert.deepEqual(
    await jsonOf(noStatus(request({ endpoint: 'session-role', sessionId: 's-main' }))),
    { ok: true, isMain: false, coordinatorCount: 0 },
  )
  db.close()
})

// 线格式基线：协调者状态收窄前先钉死三处响应体的字节（键顺序 + 字段集合 + 取值）。
test('线格式快照：session-role / main-nav-ack 响应体与 mainSession 投影逐字固定', async () => {
  const db = await openLedger(tempDir())
  const coordinators = [
    { id: 's-main', primary: true, live: true },
    { id: 's-side', primary: false, live: false },
  ]
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', ids: ['s-main', 's-side'], live: true, anyLive: true, coordinators }),
    mainNav: {
      read: () => null,
      ack: ({ id } = {}) => (String(id ?? '') === 'nav-1'
        ? { cleared: true, kind: 'notice', sessionId: null }
        : { cleared: false }),
    },
  })
  const role = await handler(request({ endpoint: 'session-role', sessionId: 's-side' }))
  assert.equal(JSON.stringify(await jsonOf(role)), '{"ok":true,"isMain":true,"coordinatorCount":2}')
  assert.equal(JSON.stringify(await jsonOf(handler(request({ endpoint: 'main-nav-ack', id: 'nav-1', ok: true })))),
    '{"ok":true,"cleared":true}')
  assert.equal(JSON.stringify(await jsonOf(handler(request({ endpoint: 'main-nav-ack', id: 'nav-x', ok: true })))),
    '{"ok":true,"cleared":false}')
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  assert.equal(JSON.stringify(body.mainSession),
    '{"id":"s-main","ids":["s-main","s-side"],"live":true,"anyLive":true,'
    + '"coordinators":[{"id":"s-main","primary":true,"live":true},{"id":"s-side","primary":false,"live":false}],"context":null}')
  db.close()
})

// t-a79e12d8：客户端只能通过轮询拿到「要不要跳到新主会话」这条待办（服务端不假装能导航）。
test('adopt-session：回传 ids/primary/added（多协调者加入语义）；空 sessionId 409', async () => {
  const db = await openLedger(tempDir())
  const calls: string[] = []
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', ids: ['s-main', 's-side'], live: true }),
    adoptSession: async ({ sessionId }) => {
      calls.push(sessionId)
      return {
        ok: true, change: 'added' as const, sessionId, previous: 's-main', ids: [sessionId, 's-main'],
        primary: sessionId, added: true, promoted: false, evicted: null,
      }
    },
  })
  const response = await handler(request({ endpoint: 'adopt-session', sessionId: ' s-side ' }))
  assert.equal(response.status, 200)
  const body = await jsonOf(response)
  // 改类型前的基线：adopt wire 的 key 集合（U11 收窄成员后必须逐字不变）。
  assert.deepEqual(Object.keys(body).sort(), [
    'added', 'evicted', 'ids', 'ok', 'previous', 'primary', 'promoted', 'sessionId', 'unchanged',
  ])
  assert.deepEqual(body, {
    ok: true,
    sessionId: 's-side',
    previous: 's-main',
    unchanged: false,
    added: true,
    promoted: false,
    evicted: null,
    ids: ['s-side', 's-main'],
    primary: 's-side',
  })
  assert.deepEqual(calls, ['s-side'], 'sessionId 先 trim 再交给服务端')
  const empty = await handler(request({ endpoint: 'adopt-session', sessionId: '   ' }))
  assert.equal(empty.status, 409)
  assert.equal((await jsonOf(empty)).code, 'ADOPT_NO_SESSION')
  db.close()
})

test('adopt-session：unchanged 仍发扁平键（added/promoted/evicted/primary 用默认值）', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', ids: ['s-main'], live: true }),
    adoptSession: async ({ sessionId }) => ({
      ok: true, change: 'unchanged' as const, sessionId, previous: 's-main', ids: ['s-main'],
    }),
  })
  const body = await jsonOf(await handler(request({ endpoint: 'adopt-session', sessionId: 's-main' })))
  assert.deepEqual(Object.keys(body).sort(), [
    'added', 'evicted', 'ids', 'ok', 'previous', 'primary', 'promoted', 'sessionId', 'unchanged',
  ])
  assert.deepEqual(body, {
    ok: true,
    sessionId: 's-main',
    previous: 's-main',
    unchanged: true,
    added: false,
    promoted: false,
    evicted: null,
    ids: ['s-main'],
    primary: null,
  })
  db.close()
})

test('adopt-session：满员腾位成功时回传 evicted', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-1', ids: ['s-1', 's-2', 's-3', 's-4'], live: true }),
    adoptSession: async ({ sessionId }) => ({
      ok: true, change: 'added' as const, sessionId, previous: 's-1', ids: [sessionId, 's-1', 's-2', 's-3'],
      primary: sessionId, added: true, promoted: false, evicted: 's-4',
    }),
  })
  const response = await handler(request({ endpoint: 'adopt-session', sessionId: 's-9' }))
  assert.equal(response.status, 200)
  const body = await jsonOf(response)
  assert.equal(body.ok, true)
  assert.equal(body.evicted, 's-4')
  assert.deepEqual(body.ids, ['s-9', 's-1', 's-2', 's-3'])
  db.close()
})

test('drop-coordinator：删名单成功回 ids/primary；空 sessionId / 不在名单 / 未装配各自可读；台账零写入', async () => {
  const db = await openLedger(tempDir())
  const before = counts(db)
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-a', ids: ['s-a', 's-b'], live: true }),
    dropCoordinator: async ({ sessionId }) => (sessionId === 's-a'
      ? { ok: true, change: 'dropped' as const, sessionId, ids: ['s-b'], primary: 's-b', primaryChanged: true }
      : { ok: false, code: 'DROP_NOT_FOUND' }),
  })
  const ok = await handler(request({ endpoint: 'drop-coordinator', sessionId: 's-a' }))
  assert.equal(ok.status, 200)
  const dropped = await jsonOf(ok)
  // 改类型前的基线：drop wire 的 key 集合（U11 收窄成员后必须逐字不变）。
  assert.deepEqual(Object.keys(dropped).sort(), ['ids', 'ok', 'primary', 'primaryChanged', 'sessionId'])
  assert.deepEqual(dropped, { ok: true, sessionId: 's-a', ids: ['s-b'], primary: 's-b', primaryChanged: true })

  const blank = await handler(request({ endpoint: 'drop-coordinator', sessionId: '  ' }))
  assert.equal(blank.status, 409)
  assert.equal((await jsonOf(blank)).code, 'DROP_NO_SESSION')

  const missing = await handler(request({ endpoint: 'drop-coordinator', sessionId: 's-zz' }))
  assert.equal(missing.status, 409)
  assert.equal((await jsonOf(missing)).code, 'DROP_NOT_FOUND')

  const unbound = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-a', ids: ['s-a'], live: true }) })
  const unavailable = await unbound(request({ endpoint: 'drop-coordinator', sessionId: 's-a' }))
  assert.equal(unavailable.status, 500)
  assert.equal((await jsonOf(unavailable)).code, 'DROP_UNAVAILABLE')
  assert.deepEqual(counts(db), before, '路由层只调注入的服务，自己不写台账')
  db.close()
})

test('main-nav / main-nav-ack：读待办、ack 要 id 匹配、未装配时降级为 null/false 且不写台账', async () => {
  const db = await openLedger(tempDir())
  const pending = new Map<string, MainNavRecord>()
  const acks: Array<Row> = []
  const mainNav: Pick<MainNavHandle, 'read' | 'ack'> = {
    read: () => (pending.size === 0 ? null : [...pending.values()][0]),
    ack: ({ id, ok, error } = {}) => {
      acks.push({ id, ok, error })
      const key = String(id ?? '')
      const record = pending.get(key)
      if (record === undefined) return { cleared: false }
      pending.delete(key)
      return { cleared: true, kind: record.kind, sessionId: record.sessionId ?? null }
    },
  }
  const handler = createHostRoute({ db, mainNav, coordinatorStatus: () => ({ id: 's-main', live: true }) })
  const before = counts(db)

  assert.deepEqual(await jsonOf(handler(request({ endpoint: 'main-nav' }))), { ok: true, nav: null })
  pending.set('nav-1', { id: 'nav-1', kind: 'navigate', sessionId: 's-new', at: 1 })
  const read = await handler(request({ endpoint: 'main-nav' }))
  assert.equal(read.status, 200)
  assert.deepEqual(await jsonOf(read), { ok: true, nav: { id: 'nav-1', kind: 'navigate', sessionId: 's-new', at: 1 } })

  // id 不匹配：不清（多客户端时先到先得）。
  assert.deepEqual(await jsonOf(handler(request({ endpoint: 'main-nav-ack', id: 'nav-9', ok: true }))),
    { ok: true, cleared: false })
  assert.deepEqual(acks.at(-1), { id: 'nav-9', ok: true, error: '' })
  assert.deepEqual(await jsonOf(handler(request({ endpoint: 'main-nav-ack', id: 'nav-1', ok: false, error: 'unknown session' }))),
    { ok: true, cleared: true })
  assert.deepEqual(acks.at(-1), { id: 'nav-1', ok: false, error: 'unknown session' })
  assert.deepEqual(await jsonOf(handler(request({ endpoint: 'main-nav' }))), { ok: true, nav: null })
  assert.deepEqual(counts(db), before, 'main-nav / main-nav-ack 不写台账')

  // 未装配 mainNav（老装配/测试）：读 null、ack 视为已清，不 500。
  const bare = createHostRoute({ db })
  assert.deepEqual(await jsonOf(bare(request({ endpoint: 'main-nav' }))), { ok: true, nav: null })
  assert.deepEqual(await jsonOf(bare(request({ endpoint: 'main-nav-ack', id: 'nav-1', ok: true }))),
    { ok: true, cleared: false })
  db.close()
})

test('queued 按 queued_at 精确标记：新建未排队不算排队', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    staleMinutes: 30,
    now: () => Date.now() + 60 * 60_000,
  })
  const fresh = createTask(db, { brief: sampleBrief({ title: '新建' }), coordinatorSession: 's-1' })
  const queued = createTask(db, { brief: sampleBrief({ title: '排队' }), coordinatorSession: 's-1' })
  markQueued(db, queued.id)
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const byId = Object.fromEntries(body.tasks.map(row => [String(row.id), row]))
  assert.equal(byId[fresh.id].queued, false)
  assert.equal(byId[queued.id].queued, true)
  assert.equal(byId[queued.id].stale, true)
  db.close()
})

test('快照：活跃任务全量 + 历史最多 limit 条（老 running 不被截掉）', async () => {
  const db = await openLedger(tempDir())
  const running = createTask(db, { brief: sampleBrief({ title: '老的运行中' }), coordinatorSession: 's-1' })
  transition(db, running.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  for (let i = 0; i < 3; i += 1) {
    const done = createTask(db, { brief: sampleBrief({ title: `新完成${i}` }), coordinatorSession: 's-1' })
    transition(db, done.id, 'running', { sessionId: `c-${i}`, target: `c-${i}` })
    markDone(db, done.id)
  }
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-1', live: true }), limit: 2 })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const ids = body.tasks.map(row => row.id)
  assert.ok(ids.includes(running.id), '老 running 必须在快照里')
  assert.equal(body.tasks.filter(row => row.status === 'done').length, 2)
  assert.equal(body.tasks.length, 3)
  db.close()
})

test('snapshot 带 mainSession 与 targetDir；open-main 只建主会话', async () => {
  const db = await openLedger(tempDir())
  createTask(db, { brief: sampleBrief({ title: 't', goal: 'g', acceptance: ['a'] }), coordinatorSession: 's', targetDir: 'C:/work' })
  const calls: string[] = []
  const handler = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's', live: true }),
    openMain: async () => {
      calls.push('open')
      return {
        ok: true, phase: 'reused', sessionId: 'session-main', created: false, cold: false, onboardingError: null,
      }
    },
  })
  const before = counts(db)
  const snapshot = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  assert.deepEqual(snapshot.mainSession, {
    id: 's',
    ids: ['s'],
    live: true,
    anyLive: true,
    coordinators: [{ id: 's', primary: true, live: null }],
    context: null,
  })
  assert.equal(snapshot.tasks[0].targetDir, 'C:/work')
  assert.deepEqual(counts(db), before, 'snapshot 不应写库')
  const opened = await handler(request({ endpoint: 'open-main' }))
  const body = await jsonOf(opened)
  assert.equal(opened.status, 200)
  // 改类型前的基线：HTTP 成功只发三键（panel 线的 cold/loading/onboardingError 等不得泄漏）。
  assert.deepEqual(Object.keys(body).sort(), ['created', 'ok', 'sessionId'])
  assert.equal(body.sessionId, 'session-main')
  assert.equal(body.created, false)
  assert.deepEqual(calls, ['open'])
  db.close()
})

test('open-main 失败返回 500 与可读原因；无 openMain 时 500', async () => {
  const db = await openLedger(tempDir())
  const failing = createHostRoute({ db, openMain: async () => ({ ok: false, error: '指挥舱工作区不可用' }) })
  const failed = await failing(request({ endpoint: 'open-main' }))
  assert.equal(failed.status, 500)
  assert.match(String((await jsonOf(failed)).error), /指挥舱/)
  const unavailable = createHostRoute({ db })
  const missing = await unavailable(request({ endpoint: 'open-main' }))
  assert.equal(missing.status, 500)
  assert.equal((await jsonOf(missing)).error, 'open-main-unavailable')
  db.close()
})


test('open-main：panel 线欢迎语失败（onboardingError）→ 503，且不泄漏 panel 字段', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({
    db,
    openMain: async () => ({
      ok: true, phase: 'created', sessionId: 's-new', created: true, agentPreset: 'dsh-orchestrator-coordinator',
      onboardingError: '欢迎语写不进',
    }),
  })
  const response = await handler(request({ endpoint: 'open-main' }))
  assert.equal(response.status, 503)
  const body = await jsonOf(response)
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'ok'])
  assert.deepEqual(body, {
    ok: false, code: 'OPEN_MAIN_FAILED', error: '打开主会话失败：欢迎语写不进',
  })
  db.close()
})

test('open-main 抛异常时返回 500 可读错误，且不产生 unhandledRejection', async () => {
  const db = await openLedger(tempDir())
  let unhandled = 0
  const onUnhandled = () => { unhandled += 1 }
  process.on('unhandledRejection', onUnhandled)
  try {
    const handler = createHostRoute({ db, openMain: async () => { throw new Error('workspace boom') } })
    const response = await handler(request({ endpoint: 'open-main' }))
    const body = await jsonOf(response)
    assert.equal(response.status, 500)
    assert.equal(body.ok, false)
    assert.match(String(body.error), /workspace boom/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(unhandled, 0)
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    db.close()
  }
})


test('snapshot 任务行带 artifacts（path/label/exists），旧任务按空数组', async () => {
  const { db, handler } = await setup()
  const task = createTask(db, { brief: sampleBrief({ title: '有产物' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  setTaskArtifacts(db, task.id, [{ path: 'C:/w/a.md', label: '报告', exists: true }, { path: 'C:/w/b.txt', label: '', exists: false }])
  createTask(db, { brief: sampleBrief({ title: '旧任务' }), coordinatorSession: 's-1' })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const withArtifacts = foundOf(body.tasks.find(row => row.title === '有产物'))
  assert.deepEqual(withArtifacts.artifacts, [
    { path: 'C:/w/a.md', label: '报告', exists: true },
    { path: 'C:/w/b.txt', label: '', exists: false },
  ])
  const legacy = foundOf(body.tasks.find(row => row.title === '旧任务'))
  assert.deepEqual(legacy.artifacts, [])
  db.close()
})

test('面板失败按 code 映射 HTTP 状态（404/409/502/500）', async () => {
  const db = await openLedger(tempDir())
  const panel: FakePanel = {
    detail: () => ({ ok: false, code: 'TASK_NOT_FOUND', error: '没有任务 t-x' }),
    artifacts: () => ({ ok: true, items: [] }),
    stop: async () => ({ ok: false, code: 'STOP_FAILED', error: '停止失败：boom' }),
    retry: async () => ({ ok: false, code: 'RETRY_NOT_ALLOWED', error: '不能重派' }),
    message: async () => ({ ok: false, code: 'MESSAGE_DELIVERY_FAILED', error: '续派失败：offline' }),
  }
  const handler = createHostRoute({ db, panel: asPanel(panel) })
  const detail = await handler(request({ endpoint: 'detail', taskId: 't-x' }))
  assert.equal(detail.status, 404)
  assert.equal((await jsonOf(detail)).code, 'TASK_NOT_FOUND')
  const stop = await handler(request({ endpoint: 'stop', taskId: 't-x' }))
  assert.equal(stop.status, 500)
  const retry = await handler(request({ endpoint: 'retry', taskId: 't-x' }))
  assert.equal(retry.status, 409)
  const message = await handler(request({ endpoint: 'message', taskId: 't-x', message: 'x' }))
  assert.equal(message.status, 502)
  db.close()
})

test('面板旧格式失败（无 code）仍 400；抛异常返回 ACTION_FAILED 500', async () => {
  const db = await openLedger(tempDir())
  const legacy = createHostRoute({
    db,
    panel: asPanel({ message: async () => ({ ok: false, error: '消息不能为空' }), detail: () => ({ ok: true }), artifacts: () => ({ ok: true, items: [] }) }),
  })
  const old = await legacy(request({ endpoint: 'message', taskId: 't-1', message: '' }))
  assert.equal(old.status, 400)
  assert.equal((await jsonOf(old)).code, undefined)
  const throwing = createHostRoute({
    db,
    panel: asPanel({ stop: async () => { throw new Error('ledger boom') }, detail: () => ({ ok: true }), artifacts: () => ({ ok: true, items: [] }) }),
  })
  const failed = await throwing(request({ endpoint: 'stop', taskId: 't-1' }))
  assert.equal(failed.status, 500)
  const body = await jsonOf(failed)
  assert.equal(body.code, 'ACTION_FAILED')
  assert.match(String(body.error), /ledger boom/)
  db.close()
})

test('未注入 panel 时返回 PANEL_ACTIONS_UNAVAILABLE', async () => {
  const db = await openLedger(tempDir())
  const handler = createHostRoute({ db })
  const response = await handler(request({ endpoint: 'stop', taskId: 't-1' }))
  assert.equal(response.status, 500)
  assert.deepEqual(await jsonOf(response), {
    ok: false, code: 'PANEL_ACTIONS_UNAVAILABLE', error: 'panel-actions-unavailable',
  })
  db.close()
})

test('open-main 失败路径都带错误码', async () => {
  const db = await openLedger(tempDir())
  const unavailable = createHostRoute({ db })
  const missing = await unavailable(request({ endpoint: 'open-main' }))
  assert.equal(missing.status, 500)
  assert.deepEqual(await jsonOf(missing), {
    ok: false, code: 'OPEN_MAIN_UNAVAILABLE', error: 'open-main-unavailable',
  })
  const failed = createHostRoute({ db, openMain: async () => ({ ok: false, error: '指挥舱工作区不可用' }) })
  const reason = await failed(request({ endpoint: 'open-main' }))
  assert.equal(reason.status, 500)
  const body = await jsonOf(reason)
  assert.equal(body.code, 'OPEN_MAIN_FAILED')
  assert.match(String(body.error), /指挥舱/)
  db.close()
})

test('message 请求级幂等：同 (taskId, clientRequestId) 只投递一次', async () => {
  const db = await openLedger(tempDir())
  const calls: Call[] = []
  const panel: FakePanel = {
    detail: () => ({ ok: true }),
    artifacts: () => ({ ok: true, items: [] }),
    message: async (taskId, message) => {
      calls.push([taskId, message])
      return { ok: true, taskId }
    },
  }
  const handler = createHostRoute({ db, panel: asPanel(panel) })
  const first = await jsonOf(handler(request({
    endpoint: 'message', taskId: 't-1', message: '继续', clientRequestId: 'req-1',
  })))
  const second = await jsonOf(handler(request({
    endpoint: 'message', taskId: 't-1', message: '继续', clientRequestId: 'req-1',
  })))
  assert.equal(first.ok, true)
  assert.equal(first.already, undefined)
  assert.equal(second.ok, true)
  assert.equal(second.already, true)
  assert.equal(second.duplicate, true)
  assert.deepEqual(calls, [['t-1', '继续']])
  const other = await jsonOf(handler(request({
    endpoint: 'message', taskId: 't-1', message: '继续', clientRequestId: 'req-2',
  })))
  assert.equal(other.ok, true)
  assert.equal(calls.length, 2)
  db.close()
})

test('message 失败结果不缓存：同一个 clientRequestId 允许重试', async () => {
  const db = await openLedger(tempDir())
  let calls = 0
  const panel: FakePanel = {
    detail: () => ({ ok: true }),
    artifacts: () => ({ ok: true, items: [] }),
    message: async () => {
      calls += 1
      return { ok: false, code: 'MESSAGE_DELIVERY_FAILED', error: '续派失败：offline' }
    },
  }
  const handler = createHostRoute({ db, panel: asPanel(panel) })
  const body = { endpoint: 'message', taskId: 't-1', message: '继续', clientRequestId: 'req-fail' }
  const first = await handler(request(body))
  const second = await handler(request(body))
  assert.equal(first.status, 502)
  assert.equal(second.status, 502)
  assert.equal(calls, 2)
  db.close()
})

test('message 并发同 clientRequestId 合并成一次投递', async () => {
  const db = await openLedger(tempDir())
  let calls = 0
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const panel: FakePanel = {
    detail: () => ({ ok: true }),
    artifacts: () => ({ ok: true, items: [] }),
    message: async (taskId) => {
      calls += 1
      await gate
      return { ok: true, taskId }
    },
  }
  const handler = createHostRoute({ db, panel: asPanel(panel) })
  const body = { endpoint: 'message', taskId: 't-1', message: '继续', clientRequestId: 'req-concurrent' }
  const first = handler(request(body))
  const second = handler(request(body))
  await new Promise(resolve => setImmediate(resolve))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(calls, 1)
  assert.equal((await jsonOf(a)).already, undefined)
  assert.equal((await jsonOf(b)).already, true)
  db.close()
})

// 面板优化：快照下发按钮可见性，前端不自己重写状态表（前后端同源）。
test('snapshot 下发 canFollowup/canDelete：进行中不可删可续派，终态可删不可续派', async () => {
  const { db, handler } = await setup()
  const running = createTask(db, { brief: sampleBrief({ title: '在跑' }), coordinatorSession: 's-1' })
  transition(db, running.id, 'running', { sessionId: 'c-run', target: 'c-run' })
  const done = createTask(db, { brief: sampleBrief({ title: '完成' }), coordinatorSession: 's-1' })
  transition(db, done.id, 'running', { sessionId: 'c-done', target: 'c-done' })
  markDone(db, done.id)
  const pending = createTask(db, { brief: sampleBrief({ title: '待派发' }), coordinatorSession: 's-1' })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const byId = Object.fromEntries(body.tasks.map(row => [String(row.id), row]))
  assert.equal(byId[running.id].canFollowup, true)
  assert.equal(byId[running.id].canDelete, false)
  assert.equal(byId[done.id].canFollowup, false)
  assert.equal(byId[done.id].canDelete, true)
  assert.equal(byId[pending.id].canFollowup, false)
  assert.equal(byId[pending.id].canDelete, false)
  db.close()
})

test('snapshot 的 canDelete 与活跃下游依赖同源：有活跃下游的终态任务不给删', async () => {
  const { db, handler } = await setup()
  const upstream = createTask(db, { brief: sampleBrief({ title: '已完成后置' }), coordinatorSession: 's-1' })
  transition(db, upstream.id, 'running', { sessionId: 'c-up', target: 'c-up' })
  markDone(db, upstream.id)
  const downstream = createTask(db, {
    brief: sampleBrief({ title: '下游' }), coordinatorSession: 's-1', dependsOn: [upstream.id], status: 'waiting_dep',
  })
  const body = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const byId = Object.fromEntries(body.tasks.map(row => [String(row.id), row]))
  assert.equal(byId[upstream.id].canDelete, false, '还有活跃下游时不能删')
  assert.equal(byId[downstream.id].canDelete, false, '下游本身还在活跃')
  transition(db, downstream.id, 'cancelled')
  const next = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const nextById = Object.fromEntries(next.tasks.map(row => [String(row.id), row]))
  assert.equal(nextById[upstream.id].canDelete, true, '下游结束后可以删')
  db.close()
})

test('delete 端点透传 panel.delete；活跃任务的门控错误按 409 返回', async () => {
  const db = await openLedger(tempDir())
  const calls: Call[] = []
  const panel: FakePanel = {
    detail: () => ({ ok: true }),
    artifacts: () => ({ ok: true, items: [] }),
    delete: async taskId => {
      calls.push(['delete', taskId])
      if (taskId === 't-active') {
        return { ok: false, code: 'DELETE_TASK_ACTIVE', error: '任务「跑着」还在进行中，不能删除；先「停止」再删。' }
      }
      return { ok: true, taskId, deleted: { messages: 2, notifications: 1 } }
    },
  }
  const handler = createHostRoute({ db, panel: asPanel(panel) })
  const removed = await handler(request({ endpoint: 'delete', taskId: 't-done' }))
  assert.equal(removed.status, 200)
  assert.deepEqual(await jsonOf(removed), { ok: true, taskId: 't-done', deleted: { messages: 2, notifications: 1 } })
  const blocked = await handler(request({ endpoint: 'delete', taskId: 't-active' }))
  assert.equal(blocked.status, 409)
  assert.equal((await jsonOf(blocked)).code, 'DELETE_TASK_ACTIVE')
  assert.deepEqual(calls, [['delete', 't-done'], ['delete', 't-active']])
  db.close()
})

// ---------------------------------------------------------------------------
// 工作台 v1（P11）：只读投影 / 窄写口 / 幂等 / 反例端点在路由层不存在
// ---------------------------------------------------------------------------

interface WorkbenchSetupOptions {
  schedule?: ScheduleHost
}
const workbenchSetup = async ({ schedule }: WorkbenchSetupOptions = {}) => {
  const db = await openLedger(tempDir())
  const workbench = createWorkbench({
    db,
    schedule: () => schedule,
    mainSessionId: () => 's-main',
    now: () => Date.parse('2026-11-21T10:00:00+08:00'),
  })
  const handler = createHostRoute({ db, coordinatorStatus: () => ({ id: 's-main', live: true }), workbench })
  return { db, handler, workbench }
}

test('工作台只读端点：groups / group / calendar / automations 都可读，且不需要 panel', async () => {
  const { db, handler } = await workbenchSetup()
  createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-main', groupId: 'gzh', status: 'pending' })
  const groups = await handler(request({ endpoint: 'groups' }))
  assert.equal(groups.status, 200)
  const groupBody = await jsonOf(groups)
  assert.equal(groupBody.ok, true)
  assert.equal(foundOf(rowsOf(groupBody.groups)[0]).id, 'gzh')
  const detail = await jsonOf(handler(request({ endpoint: 'group', groupId: 'gzh' })))
  assert.equal(detail.ok, true)
  assert.equal(rowsOf(detail.tasks).length, 1)
  const missing = await handler(request({ endpoint: 'group', groupId: 'nope' }))
  assert.equal(missing.status, 404)
  assert.equal((await jsonOf(missing)).code, 'GROUP_NOT_FOUND')
  const calendar = await jsonOf(handler(request({ endpoint: 'calendar', from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T00:00:00.000Z' })))
  assert.equal(calendar.ok, true)
  const automations = await jsonOf(handler(request({ endpoint: 'automations' })))
  assert.equal(automations.ok, true)
  assert.equal(automations.available, false, '没有 schedule 服务时如实降级')
  db.close()
})

test('stats 端点：复盘页只读统计（days 缺省 7、上限 62、非法回落 7），不需要 panel', async () => {
  const { db, handler } = await workbenchSetup()
  const task = createTask(db, { brief: sampleBrief({ title: '复盘' }), coordinatorSession: 's-main', groupId: 'gzh' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  transition(db, task.id, 'delivered')
  // 台账时间戳对齐 workbenchSetup 的固定 now（2026-11-21T10:00+08:00）→ 落在 30/7 天窗口内。
  const at = Date.parse('2026-11-21T10:00:00+08:00')
  db.prepare('UPDATE tasks SET created_at = ?, delivered_at = ?, updated_at = ? WHERE id = ?')
    .run(at - 2 * 24 * 60 * 60 * 1000, at - 24 * 60 * 60 * 1000, at - 60 * 60 * 1000, task.id)
  const response = await handler(request({ endpoint: 'stats', days: 30 }))
  assert.equal(response.status, 200)
  const body = await jsonOf(response)
  assert.equal(body.ok, true)
  assert.equal(body.days, 30)
  assert.ok(Number.isFinite(Number(body.from)) && Number.isFinite(Number(body.to)) && Number(body.to) > Number(body.from))
  for (const key of ['delivered', 'accepted', 'failed', 'messages']) assert.equal(typeof body[key], 'number', key)
  for (const key of ['failures', 'artifacts', 'groups']) assert.ok(Array.isArray(body[key]), key)
  assert.equal(foundOf(rowsOf(body.groups)[0]).id, 'gzh')
  // 缺省 7 天；超上限夹到 62；非法值回落 7。
  assert.equal((await jsonOf(handler(request({ endpoint: 'stats' })))).days, 7)
  assert.equal((await jsonOf(handler(request({ endpoint: 'stats', days: 999 })))).days, 62)
  assert.equal((await jsonOf(handler(request({ endpoint: 'stats', days: 'x' })))).days, 7)
  // 只读：任务状态没被统计读改写。
  assert.equal(recordOf(foundOf(db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id))).status, 'delivered')
  db.close()
})

test('工作台端点未装配时返回 500，未知端点仍 400；反例端点不存在', async () => {  const db = await openLedger(tempDir())
  const handler = createHostRoute({ db })
  const unavailable = await handler(request({ endpoint: 'groups' }))
  assert.equal(unavailable.status, 500)
  assert.equal((await jsonOf(unavailable)).code, 'PANEL_ACTIONS_UNAVAILABLE')
  // 设计稿 §5.3 的反例清单：这些端点一个都不许存在（派发/批准/批量确认/通用 patch）。
  for (const endpoint of ['task-create', 'plan-approve', 'close-all', 'patch-task', 'message-all']) {
    const response = await handler(request({ endpoint }))
    assert.equal(response.status, 400, endpoint)
    assert.equal((await jsonOf(response)).code, 'UNKNOWN_ENDPOINT', endpoint)
  }
  db.close()
})

test('plan-set：写 planned_at → snapshot 下发 plannedAt/canPlan；终态 409；clientRequestId 幂等', async () => {
  const { db, handler } = await workbenchSetup()
  const task = createTask(db, { brief: sampleBrief({ title: '排期' }), coordinatorSession: 's-main', groupId: 'gzh' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  const when = '2026-11-22T20:00:00+08:00'
  const first = await handler(request({ endpoint: 'plan-set', taskId: task.id, plannedAt: when, clientRequestId: 'r-1' }))
  assert.equal(first.status, 200)
  assert.equal((await jsonOf(first)).plannedAt, Date.parse(when))
  const snapshot = await snapshotOf(handler(request({ endpoint: 'snapshot' })))
  const row = foundOf(snapshot.tasks.find(item => item.id === task.id))
  assert.equal(row.plannedAt, Date.parse(when))
  assert.equal(row.canPlan, true)
  // 同一个 clientRequestId 重发：命中缓存，回 already + duplicate，只写一次。
  const repeat = await handler(request({ endpoint: 'plan-set', taskId: task.id, plannedAt: when, clientRequestId: 'r-1' }))
  const repeatBody = await jsonOf(repeat)
  assert.equal(repeat.status, 200)
  assert.equal(repeatBody.already, true)
  assert.equal(repeatBody.duplicate, true)
  // 终态任务不能排期。
  const done = createTask(db, { brief: sampleBrief({ title: '完了' }), coordinatorSession: 's-main' })
  transition(db, done.id, 'running', { sessionId: 'c-2', target: 'c-2' })
  transition(db, done.id, 'delivered')
  transition(db, done.id, 'done')
  const ended = await handler(request({ endpoint: 'plan-set', taskId: done.id, plannedAt: when }))
  assert.equal(ended.status, 409)
  assert.equal((await jsonOf(ended)).code, 'PLAN_TASK_ENDED')
  const badTime = await handler(request({ endpoint: 'plan-set', taskId: task.id, plannedAt: 'nope' }))
  assert.equal(badTime.status, 400)
  assert.equal((await jsonOf(badTime)).code, 'PLAN_TIME_INVALID')
  db.close()
})

test('group-save / group-archive：危险动作要 confirm，归档后不能改名，组键不变', async () => {
  const { db, handler } = await workbenchSetup()
  const task = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-main', groupId: 'gzh' })
  const saved = await handler(request({ endpoint: 'group-save', id: 'gzh', name: '公众号文章组' }))
  assert.equal(saved.status, 200)
  assert.equal(recordOf((await jsonOf(saved)).group).name, '公众号文章组')
  assert.equal(recordOf(foundOf(db.prepare('SELECT group_id FROM tasks WHERE id = ?').get(task.id))).group_id, 'gzh')
  const noConfirm = await handler(request({ endpoint: 'group-archive', id: 'gzh', archived: true }))
  assert.equal(noConfirm.status, 409)
  assert.equal((await jsonOf(noConfirm)).code, 'GROUP_NOT_CONFIRMED')
  const archived = await handler(request({ endpoint: 'group-archive', id: 'gzh', archived: true, confirm: true, clientRequestId: 'g-1' }))
  assert.equal(recordOf((await jsonOf(archived)).group).archived, true)
  const rename = await handler(request({ endpoint: 'group-save', id: 'gzh', name: '改不了' }))
  assert.equal(rename.status, 409)
  assert.equal((await jsonOf(rename)).code, 'GROUP_ARCHIVED')
  db.close()
})

test('automation-save / toggle / delete：confirm 门控、目标强制主会话、全链路成功', async () => {
  const calls: Call[] = []
  const rows = new Map<string, Row>()
  let seq = 0
  const schedule: ScheduleHost = {
    async create(request) {
      calls.push(['create', request])
      const id = `schedule-${++seq}`
      const row: Row = { id, ...request, status: 'active', scheduledAt: '2026-11-22T01:00:00.000Z', updatedAt: `u${seq}` }
      rows.set(id, row)
      return row
    },
    async view({ id }) { return rows.get(id) ?? { id, code: 'schedule_not_found' } },
    async edit(req) {
      calls.push(['edit', req])
      const id = String(req.id ?? '')
      const row = rows.get(id)
      if (row === undefined) return { id, code: 'schedule_not_found' }
      if (req.action === 'delete') { rows.delete(id); return { id, deleted: true } }
      const next: Row = { ...row, ...recordOf(req.patch), updatedAt: `${String(row.updatedAt)}+` }
      rows.set(id, next)
      return next
    },
  }
  const { db, handler } = await workbenchSetup({ schedule })
  createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-main', groupId: 'gzh' })
  const missingConfirm = await handler(request({ endpoint: 'automation-save', kind: 'group', refId: 'gzh', timing: { kind: 'daily', time: '09:00' } }))
  assert.equal(missingConfirm.status, 409)
  assert.equal((await jsonOf(missingConfirm)).code, 'AUTOMATION_NOT_CONFIRMED')
  const created = await handler(request({
    endpoint: 'automation-save', kind: 'group', refId: 'gzh', timing: { kind: 'daily', time: '09:00' }, confirm: true, clientRequestId: 'a-1',
  }))
  assert.equal(created.status, 200)
  const createdBody = await jsonOf(created)
  const automation = recordOf(createdBody.automation)
  assert.equal(automation.kind, 'group')
  assert.deepEqual(recordOf(recordOf(foundOf(calls[0])[1]).target), { kind: 'session', sessionId: 's-main' })
  const list = await jsonOf(handler(request({ endpoint: 'automations' })))
  assert.equal(list.available, true)
  assert.equal(rowsOf(list.rows).length, 1)
  const toggled = await handler(request({ endpoint: 'automation-toggle', id: automation.id, active: false, confirm: true }))
  assert.equal(toggled.status, 200)
  const removed = await handler(request({ endpoint: 'automation-delete', id: automation.id, confirm: true }))
  assert.equal(removed.status, 200)
  assert.equal((await jsonOf(removed)).deleted, true)
  db.close()
})

test('工作台写动作在宿主没有 schedule 时返回 502（可读降级，不是 500）', async () => {
  const { db, handler } = await workbenchSetup()
  createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-main', groupId: 'gzh' })
  const response = await handler(request({
    endpoint: 'automation-save', kind: 'group', refId: 'gzh', timing: { kind: 'daily', time: '09:00' }, confirm: true,
  }))
  assert.equal(response.status, 502)
  assert.equal((await jsonOf(response)).code, 'AUTOMATION_UNAVAILABLE')
  db.close()
})

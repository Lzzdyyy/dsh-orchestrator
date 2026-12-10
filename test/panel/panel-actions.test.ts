import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import {
  openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, listTasks, transition as transitionUnchecked,
  addMessage, addNotification, setTaskAcceptance, setTaskArtifacts, setTaskLastMessage, deleteTask,
} from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { createPanelActions } from '../../src/panel-actions.ts'
import type { PanelActions, PanelConfig, PanelDispatcher } from '../../src/panel-actions.ts'
import type { CoordinatorStatus } from '../../src/coordinator-set.ts'
import type { QueueHandle } from '../../src/queue.ts'
import { resolveMessageBody } from '../../src/message-body.ts'
import { __resetHolds, isWriteHeld } from '../../src/write/hold.ts'
import { tempDir, sampleBrief, markDone } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

const rowsOf = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.map(item => recordOf(item)) : []

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** 部分实现收窄成完整依赖接口（同 asDispatcher：断言来自 object，调用点仍受接口约束）。 */
const asPanelDispatcher = (fake: object): PanelDispatcher => fake as PanelDispatcher
type QueueDep = Pick<QueueHandle, 'remove' | 'pump' | 'enqueueAndPump'>
const asQueue = (fake: object): QueueDep => fake as QueueDep

/** 面板结果的成功/失败形状（成功行的 ok 是 boolean，用 Exclude 去掉失败的 ok:false）。 */
type DetailSuccess = Exclude<ReturnType<PanelActions['detail']>, { ok: false }>
type OkOf<T> = Exclude<T, { ok: false }>
type FailOf<T> = Extract<T, { ok: false }>

const okOf = <T extends { ok: boolean }>(result: T): OkOf<T> => {
  assert.equal(result.ok, true)
  return result as OkOf<T>
}
const failureOf = <T extends { ok: boolean }>(result: T): FailOf<T> => {
  assert.equal(result.ok, false)
  return result as FailOf<T>
}

const detailOf = (actions: PanelActions, taskId: string): DetailSuccess => {
  const result = actions.detail(taskId)
  assert.equal(result.ok, true)
  return result as DetailSuccess
}

/** 等到条件成立（动作链路里有若干 await，setImmediate 轮询足够）。 */
const waitFor = async (predicate: () => unknown, label: string): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => { setImmediate(resolve) })
  }
  assert.fail(`等待超时：${label}`)
}

interface SetupCalls {
  stop: unknown[]
  send: Array<Record<string, unknown>>
  release: unknown[]
}

interface FakeDispatcher {
  stop: (target: string, taskId?: string, coordinatorSession?: string) => Promise<unknown>
  releaseWritableRoots?: (taskId: string) => unknown
  sendReliable?: (
    target: string, message: string, signal?: AbortSignal, targetDir?: string,
    taskId?: string, readOnly?: boolean, objective?: string, access?: string,
  ) => Promise<unknown>
}

interface FakeQueue {
  removed: unknown[]
  pumped: number
  remove: (id: string) => unknown
  pump: () => unknown
  enqueueAndPump: (id: string) => Promise<{ task: Task | undefined; position: number }>
}

interface SetupOptions {
  makeQueue?: (db: () => DatabaseSync) => Partial<FakeQueue>
  makeDispatcher?: (db: () => DatabaseSync) => Partial<FakeDispatcher>
  defaultCwd?: string
  artifactCwd?: string
  config?: PanelConfig
  coordinatorStatus?: () => CoordinatorStatus
  teamBoard?: (task: Task) => unknown
  goalBridge?: { clear?: (taskId: unknown, sessionId: unknown) => unknown; complete?: (taskId: unknown, sessionId: unknown) => unknown }
  cleanupWorktree?: (task?: unknown) => unknown
}

interface SetupApi {
  db: DatabaseSync
  actions: PanelActions
  queue: FakeQueue
  calls: SetupCalls
  dispatcher: FakeDispatcher
}

function setup(options: SetupOptions = {}) {
  const calls: SetupCalls = { stop: [], send: [], release: [] }
  const defaultQueue: FakeQueue = {
    removed: [],
    pumped: 0,
    remove(id) { this.removed.push(id) },
    pump() { this.pumped += 1 },
    async enqueueAndPump(id) {
      this.pumped += 1
      return { task: getTask(db, id), position: 1 }
    },
  }
  const defaultDispatcher: FakeDispatcher = {
    async stop(target) { calls.stop.push(target) },
    releaseWritableRoots(target) { calls.release.push(target) },
    async sendReliable(target, message, _signal, targetDir, taskId, readOnly) {
      calls.send.push({ target, message, targetDir, taskId, readOnly })
      return { messageId: 'm-1' }
    },
  }
  let db: DatabaseSync
  const queue: FakeQueue = { ...defaultQueue, ...(options.makeQueue ? options.makeQueue(() => db) : {}) }
  const dispatcher: FakeDispatcher = { ...defaultDispatcher, ...(options.makeDispatcher ? options.makeDispatcher(() => db) : {}) }
  const actions = (): PanelActions => createPanelActions({
    db,
    defaultCwd: options.defaultCwd ?? tempDir(),
    artifactCwd: options.artifactCwd,
    dispatcher: asPanelDispatcher(dispatcher),
    queue: asQueue(queue),
    config: options.config ?? {},
    coordinatorStatus: options.coordinatorStatus ?? (() => ({ id: 's-1', live: true })),
    logger: { log() {} },
    // P2-4（D6）：官方 Team 板关联视图（不传 = 未装配，detail 里 teamTask 为 null）。
    teamBoard: options.teamBoard,
    goalBridge: options.goalBridge,
    cleanupWorktree: options.cleanupWorktree,
  })
  return {
    async init(): Promise<SetupApi> {
      db = await openLedger(tempDir())
      return { db, actions: actions(), queue, calls, dispatcher }
    },
  }
}

function runningTask(db: DatabaseSync, title: string, extra: Partial<TaskCreateOptions> = {}): Task {
  const task = createTask(db, { brief: sampleBrief({ title }), coordinatorSession: 's-1', ...extra })
  transition(db, task.id, 'running', { sessionId: `c-${task.id}`, target: `c-${task.id}` })
  return task
}

test('detail 返回 brief/消息/产物/依赖', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const dep = createTask(db, { brief: sampleBrief({ title: '前置' }), coordinatorSession: 's-1' })
  transition(db, dep.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  markDone(db, dep.id)
  const task = createTask(db, {
    brief: sampleBrief({ title: '详情任务', goal: '看详情' }), coordinatorSession: 's-1',
    dependsOn: [dep.id], groupId: 'G',
  })
  transition(db, task.id, 'running', { sessionId: 'c-2', target: 'c-2' })
  addMessage(db, task.id, { kind: 'followup', rendered: '继续' })
  setTaskArtifacts(db, task.id, [{ path: 'C:/out.md', label: '结果', exists: true }])
  const detail = detailOf(actions, task.id)
  assert.equal(detail.ok, true)
  assert.equal(detail.task.title, '详情任务')
  assert.equal(detail.task.group, 'G')
  assert.equal(detail.task.artifacts.length, 1)
  assert.equal(detail.dependencies[0].status, 'done')
  assert.equal(detail.messages.some(row => row.text === '继续'), true)
  db.close()
})

test('detail 带官方 Team 关联（P2-4）：没关联是 null；有关联给台账 + 官方当前行；读视图抛错也不 500', async () => {
  const teamBoard = (task: Task) => task.team_task_id === null
    ? null
    : { id: task.team_task_id, revision: task.team_task_revision, enabled: true, row: { id: task.team_task_id, status: 'in_progress' }, degraded: null }
  const env = setup({ teamBoard })
  const { db, actions } = await env.init()
  const plain = runningTask(db, '没关联')
  assert.equal(detailOf(actions, plain.id).task.teamTask, null)
  const linked = runningTask(db, '有关联', { teamTask: { id: 'task-3', revision: 2 } })
  const view = recordOf(detailOf(actions, linked.id).task.teamTask)
  assert.equal(view.id, 'task-3')
  assert.equal(view.revision, 2)
  assert.equal(recordOf(view.row).status, 'in_progress')
  db.close()
})

test('detail 的官方 Team 关联视图抛错时退化为 null（抽屉照常打开）', async () => {
  const env = setup({ teamBoard: () => { throw new Error('boom') } })
  const { db, actions } = await env.init()
  const task = runningTask(db, '抛错')
  const detail = detailOf(actions, task.id)
  assert.equal(detail.ok, true)
  assert.equal(detail.task.teamTask, null)
  db.close()
})

test('stop 中断子会话并标 cancelled', async () => {
  const env = setup()
  const { db, actions, queue, calls } = await env.init()
  const task = createTask(db, { brief: sampleBrief({ title: '停止任务' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  const result = await actions.stop(task.id)
  assert.equal(result.ok, true)
  assert.equal(getTask(db, task.id).status, 'cancelled')
  assert.deepEqual(calls.stop, ['c-1'])
  assert.deepEqual(calls.release, ['c-1'])
  assert.equal(queue.removed.includes(task.id), true)
  db.close()
})

test('retry 的 brief 与 task_create 同口径：任务引用 + task_detail 指引（面板重派）', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const old = createTask(db, {
    brief: sampleBrief({ title: '失败任务', goal: '把目标写得很长'.repeat(40) }), coordinatorSession: 's-1',
  })
  transition(db, old.id, 'failed', { error: 'boom' })
  const result = await actions.retry(old.id)
  assert.equal(result.ok, true)
  const row = db.prepare("SELECT seq, rendered, meta_json FROM messages WHERE task_id = ? AND kind = 'brief'").get(result.taskId)
  assert.ok(row !== undefined, '重派也要写 brief 消息')
  // P1：台账里 brief 只剩借条（digest + 单行摘要），正文按需重渲染/冷读。
  const meta = JSON.parse(String(row.meta_json))
  assert.equal(meta.body, 'host')
  assert.equal(typeof meta.digest, 'string')
  assert.equal(String(row.rendered).includes('\n'), false)
  assert.ok(String(row.rendered).length <= 241, `摘要应 ≤240 字，实际 ${String(row.rendered).length}`)
  assert.equal(String(row.rendered).includes('把目标写得很长把目标写得很长'), false)
  assert.equal(String(row.rendered).includes('【目标】'), false)
  const resolved = await resolveMessageBody(
    getTask(db, result.taskId),
    { seq: Number(row.seq), kind: 'brief', rendered: String(row.rendered), meta },
    {},
  )
  const lines = resolved.text.split('\n')
  // t-4f7ce108：面板重派与 task_create 同口径——只剩新任务**引用 + 任务名** + 详情指针
  // （静态提示归 W1，不再内联目标）。R2：brief 补名字，子会话第一句就能用任务名汇报。
  // 版本 B：这里写 tk-，不写台账编号（子会话手里没有 id，就不会把它抄进给用户的回复）。
  assert.equal(resolved.source, 'derived')
  assert.equal(lines.length, 3)
  const retried = getTask(db, result.taskId)
  assert.match(lines[0], /^【任务引用】tk-[0-9a-z]{6}$/)
  assert.equal(lines[0], `【任务引用】${retried.ref}`)
  assert.equal(lines[1], `【任务名】${retried.title}`)
  assert.doesNotMatch(resolved.text, /\bt-[0-9a-z]{8}\b/)
  assert.match(lines[2], /^【任务详情】.*task_detail/)
  assert.equal(resolved.text.includes('把目标写得很长把目标写得很长'), false)
  assert.equal(resolved.text.includes('【目标】'), false)
  db.close()
})

test('retry 用原 brief 新建任务并保留编排字段', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const dep = createTask(db, { brief: sampleBrief({ title: '完成前置' }), coordinatorSession: 's-1' })
  transition(db, dep.id, 'running', { sessionId: 'c-dep', target: 'c-dep' })
  markDone(db, dep.id)
  const old = createTask(db, {
    brief: sampleBrief({ title: '失败任务' }), coordinatorSession: 's-1',
    dependsOn: [dep.id], groupId: 'G', writeScopes: ['src'], priority: 4,
  })
  transition(db, old.id, 'failed', { error: 'boom' })
  const result = await actions.retry(old.id)
  assert.equal(result.ok, true)
  const next = getTask(db, result.taskId)
  assert.equal(next.retry_of, old.id)
  assert.deepEqual(next.depends_on, [dep.id])
  assert.equal(next.group_id, 'G')
  assert.deepEqual(next.write_scopes, ['src'])
  assert.equal(next.priority, 4)
  db.close()
})

// 重派是「同一次尝试的延续」：续跑预算与官方 Team 板关联必须跟着原任务走。
// 面板重派曾漏带这两个字段——从面板点「重派」会静默丢掉续跑轮次预算，交付确认时也不再反写官方板。
// 工具层 task_message(action:'retry') 一直带着，这里把两个入口钉成同口径。
test('retry 沿用原任务的续跑预算与官方 Team 板关联（与工具层同口径）', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const old = createTask(db, {
    brief: sampleBrief({ title: '带预算与官方板的任务' }),
    coordinatorSession: 's-1',
    goalRounds: 5,
    teamTask: { id: 'o-1', revision: 4 },
  })
  transition(db, old.id, 'failed', { error: 'boom' })
  const result = await actions.retry(old.id)
  assert.equal(result.ok, true)
  const next = getTask(db, result.taskId)
  assert.equal(next.goal_rounds, 5, '续跑预算要跟着原任务走，否则重派后不再自动续轮')
  assert.equal(next.team_task_id, 'o-1', '官方 Team 板关联要跟着原任务走，否则确认交付时不会反写')
  assert.equal(next.team_task_revision, 4, 'CAS 基线沿用创建时读到的 revision')
  db.close()
})

test('message 投递续派并记录 attempts/清问题', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  const task = createTask(db, { brief: sampleBrief({ title: '续派任务' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  db.prepare('UPDATE tasks SET question = ?, question_options_json = ? WHERE id = ?').run('继续吗？', '[]', task.id)
  const result = await actions.message(task.id, '继续修')
  assert.equal(result.ok, true)
  assert.equal(calls.send[0].message, '继续修')
  const next = getTask(db, task.id)
  assert.equal(next.attempts, 1)
  assert.equal(next.question, null)
  // 追问必达（与工具层 task_message 同口径）：面板追问投递成功也要置「等回报」，下一条 progress 才必达。
  assert.ok((next.report_expected_at ?? 0) > 0)
  db.close()
})

test('retry / message 的产物根用 artifactCwd：不落协调者所在仓库', async () => {
  const { join } = await import('node:path')
  // 跨工作区协调者的形态：defaultCwd 指用户仓库，产物根固定在插件工作区（<state>/workspace）。
  const repo = tempDir()
  const workspace = tempDir()
  const env = setup({ defaultCwd: repo, artifactCwd: workspace })
  const { db, actions } = await env.init()
  const old = createTask(db, { brief: sampleBrief({ title: '仓库里的失败任务' }), coordinatorSession: 's-1' })
  transition(db, old.id, 'failed', { error: 'boom' })
  const retried = await actions.retry(old.id)
  assert.equal(retried.ok, true)
  const next = getTask(db, retried.taskId)
  assert.equal(next.artifact_dir, join(workspace, 'artifacts', next.id))
  assert.equal(next.artifact_dir.startsWith(repo), false, '面板重派不往协调者仓库写 artifacts')
  // 追问：老任务还没有产物目录时也补在插件工作区。
  const legacy = createTask(db, { brief: sampleBrief({ title: '没有产物目录的老任务' }), coordinatorSession: 's-1' })
  transition(db, legacy.id, 'running', { sessionId: 'c-legacy', target: 'c-legacy' })
  assert.equal(getTask(db, legacy.id).artifact_dir, null)
  assert.equal((await actions.message(legacy.id, '继续')).ok, true)
  assert.equal(getTask(db, legacy.id).artifact_dir, join(workspace, 'artifacts', legacy.id))
  db.close()
})

test('artifacts 汇总所有任务的产物', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const task = createTask(db, { brief: sampleBrief({ title: '产物任务' }), coordinatorSession: 's-1' })
  setTaskArtifacts(db, task.id, [{ path: 'C:/a.md', label: 'A', exists: true }])
  const result = actions.artifacts(10)
  assert.equal(result.ok, true)
  assert.equal(result.items[0].path, 'C:/a.md')
  assert.equal(result.items[0].taskId, task.id)
  db.close()
})

test('artifacts 带项目/目标目录/子会话与总数，供产物页分组和打开', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const task = runningTask(db, '产物元数据', { targetDir: 'C:/work/project-a' })
  setTaskArtifacts(db, task.id, [{ path: 'C:/work/project-a/a.md', label: 'A', exists: true }])
  const result = actions.artifacts(10)
  assert.equal(result.ok, true)
  assert.equal(result.total, 1)
  assert.equal(result.items[0].project, 'project-a')
  assert.equal(result.items[0].targetDir, 'C:/work/project-a')
  assert.equal(result.items[0].childSessionId, `c-${task.id}`)
  assert.equal(result.items[0].status, 'running')
  db.close()
})

test('preview 只读台账里登记过的产物：文本 / 二进制 / 目录 / 缺失 / 未登记', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir()
  const textFile = join(dir, 'note.md')
  writeFileSync(textFile, '# 标题\n正文', 'utf8')
  const binaryFile = join(dir, 'bin.dat')
  writeFileSync(binaryFile, Buffer.from([0x61, 0x00, 0x62]))
  mkdirSync(join(dir, 'dist'))
  const env = setup()
  const { db, actions } = await env.init()
  const task = createTask(db, { brief: sampleBrief({ title: '预览任务' }), coordinatorSession: 's-1' })
  setTaskArtifacts(db, task.id, [
    { path: textFile, label: '文本', exists: true },
    { path: binaryFile, label: '二进制', exists: true },
    { path: join(dir, 'dist'), label: '目录', exists: true },
    { path: join(dir, 'gone.txt'), label: '已删除', exists: false },
  ])
  const text = actions.preview(task.id, textFile)
  assert.equal(text.ok, true)
  assert.equal(text.kind, 'text')
  assert.equal(text.text, '# 标题\n正文')
  assert.equal(text.truncated, false)
  assert.equal(actions.preview(task.id, binaryFile).kind, 'binary')
  assert.equal(actions.preview(task.id, join(dir, 'dist')).kind, 'directory')
  assert.equal(failureOf(actions.preview(task.id, join(dir, 'gone.txt'))).code, 'ARTIFACT_MISSING')
  assert.equal(failureOf(actions.preview(task.id, 'C:/not-recorded.md')).code, 'ARTIFACT_NOT_FOUND')
  db.close()
})

test('stop：中断子会话；重复、终态与并发双击都保持幂等', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  const task = runningTask(db, '重复停止')
  const first = await actions.stop(task.id)
  const stopCalls = calls.stop.length
  const second = await actions.stop(task.id)
  assert.equal(first.ok, true)
  assert.equal(recordOf(okOf(first)).already, undefined)
  assert.equal(second.ok, true)
  assert.equal(recordOf(okOf(second)).already, true)
  assert.equal(recordOf(okOf(second)).status, 'cancelled')
  assert.equal(getTask(db, task.id).status, 'cancelled')
  assert.deepEqual(calls.stop, [`c-${task.id}`])
  assert.equal(calls.stop.length, stopCalls, '重复 stop 不再中断子会话')

  const done = createTask(db, { brief: sampleBrief({ title: '已完成' }), coordinatorSession: 's-1', status: 'done' })
  const orphaned = createTask(db, { brief: sampleBrief({ title: '已丢失' }), coordinatorSession: 's-1', status: 'orphaned' })
  const terminalStopCalls = calls.stop.length
  for (const task of [done, orphaned]) {
    const result = await actions.stop(task.id)
    assert.equal(result.ok, true)
    assert.equal(recordOf(okOf(result)).already, true)
    assert.equal(recordOf(okOf(result)).status, task.status)
  }
  assert.equal(calls.stop.length, terminalStopCalls, '终态任务不再中断子会话')

  const concurrent = runningTask(db, '并发停止')
  const [left, right] = await Promise.all([actions.stop(concurrent.id), actions.stop(concurrent.id)])
  assert.equal(left.ok, true)
  assert.equal(right.ok, true)
  assert.equal([recordOf(okOf(left)).already === true, recordOf(okOf(right)).already === true].filter(Boolean).length, 1)
  assert.equal(getTask(db, concurrent.id).status, 'cancelled')
  db.close()
})

test('stop 失败：迁移失败报 STOP_FAILED，收子会话失败只降级为警告', async () => {
  const migration = setup()
  const migrationEnv = await migration.init()
  const task = runningTask(migrationEnv.db, '迁移失败')
  migrationEnv.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('weird', task.id)
  const failed = await migrationEnv.actions.stop(task.id)
  assert.equal(failed.ok, false)
  assert.equal(failureOf(failed).code, 'STOP_FAILED')
  assert.match(failureOf(failed).error, /停止失败/)
  assert.equal(failed.taskId, task.id)
  migrationEnv.db.close()

  const interrupted = setup({
    makeDispatcher: () => ({
      async stop() { throw new Error('interrupt boom') },
      releaseWritableRoots() {},
      async sendReliable() { return { messageId: 'm-1' } },
    }),
  })
  const { db, actions } = await interrupted.init()
  const running = runningTask(db, '中断失败')
  const result = await actions.stop(running.id)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'cancelled')
  const warnings = foundOf(okOf(result).warnings)
  assert.equal(warnings[0].code, 'STOP_DISPATCH_FAILED')
  assert.match(warnings[0].error, /interrupt boom/)
  assert.equal(getTask(db, running.id).status, 'cancelled')
  db.close()
})

test('retry 门控：拒绝其他状态，failed/orphaned/waiting_user 可重派', async () => {
  const env = setup()
  const { db, actions, queue } = await env.init()
  const blocked: TaskStatus[] = ['pending', 'running', 'waiting_dep', 'waiting_auth', 'done', 'cancelled']
  for (const status of blocked) {
    const task = createTask(db, { brief: sampleBrief({ title: `门控-${status}` }), coordinatorSession: 's-1', status })
    const result = await actions.retry(task.id)
    assert.equal(result.ok, false, status)
    assert.equal(failureOf(result).code, 'RETRY_NOT_ALLOWED', status)
  }
  assert.equal(listTasks(db).length, blocked.length)
  assert.equal(queue.pumped, 0)

  const waiting = createTask(db, {
    brief: sampleBrief({ title: '等你决定', goal: '做同一件事' }), coordinatorSession: 's-1', status: 'waiting_user',
  })
  const waitingRetry = await actions.retry(waiting.id)
  assert.equal(waitingRetry.ok, true)
  assert.equal(getTask(db, waitingRetry.taskId).retry_of, waiting.id)
  assert.equal(getTask(db, waiting.id).status, 'waiting_user', '旧任务仍留给人决定（重派不吞掉问题）')
  assert.equal(queue.pumped, 1)

  const orphaned = createTask(db, { brief: sampleBrief({ title: '丢失重派' }), coordinatorSession: 's-1', status: 'orphaned' })
  const orphanedRetry = await actions.retry(orphaned.id)
  assert.equal(orphanedRetry.ok, true)
  assert.equal(getTask(db, orphanedRetry.taskId).retry_of, orphaned.id)
  db.close()
})

test('retry 幂等：重复点击与并发双击都返回同一条活跃重派任务', async () => {
  const env = setup()
  const { db, actions, queue } = await env.init()
  const old = runningTask(db, '重复重派')
  transition(db, old.id, 'failed', { error: 'boom' })
  const first = await actions.retry(old.id)
  const second = await actions.retry(old.id)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(okOf(second).already, true)
  assert.equal(okOf(second).taskId, first.taskId)
  assert.equal(second.retryOf, old.id)
  assert.equal(listTasks(db).length, 2)
  assert.equal(queue.pumped, 1)

  const concurrent = runningTask(db, '并发重派')
  transition(db, concurrent.id, 'failed', { error: 'boom' })
  const [left, right] = await Promise.all([actions.retry(concurrent.id), actions.retry(concurrent.id)])
  assert.equal(left.ok, true)
  assert.equal(right.ok, true)
  assert.equal(left.taskId, right.taskId)
  assert.equal(listTasks(db, { active: true }).filter(task => task.retry_of === concurrent.id).length, 1)
  assert.equal(listTasks(db).length, 4)
  db.close()
})

test('retry 重复检测：链外同名同目标拒绝，retry_of 链内三连重派放行', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const old = createTask(db, {
    brief: sampleBrief({ title: '同目标', goal: '做同一件事' }), coordinatorSession: 's-1', status: 'failed',
  })
  const other = createTask(db, { brief: sampleBrief({ title: '同目标', goal: '做同一件事' }), coordinatorSession: 's-1' })
  const result = await actions.retry(old.id)
  assert.equal(result.ok, false)
  assert.equal(failureOf(result).code, 'RETRY_DUPLICATE_ACTIVE')
  // P3：文案要点名「真正占位的那条」（带引用），不再含糊成「未重复重派」。
  assert.match(failureOf(result).error, /已存在同名同目标的另一条活跃任务/)
  assert.ok(failureOf(result).error.includes(String(other.ref)), failureOf(result).error)

  const first = createTask(db, {
    brief: sampleBrief({ title: '链式重派', goal: '做同一件事' }), coordinatorSession: 's-1', status: 'waiting_user',
  })
  const second = await actions.retry(first.id)
  assert.equal(second.ok, true, String(recordOf(second).error))
  assert.equal(getTask(db, second.taskId).retry_of, first.id)
  // 再点一次「重派」= 幂等返回那条活跃重派，不建第二条。
  const again = await actions.retry(first.id)
  assert.equal(recordOf(okOf(again)).already, true)
  assert.equal(okOf(again).taskId, second.taskId)
  // 第二代失败 → 重派第二代（第一代仍停在 waiting_user）
  transition(db, second.taskId, 'failed', { error: 'boom' })
  const third = await actions.retry(second.taskId)
  assert.equal(third.ok, true, String(recordOf(third).error))
  transition(db, third.taskId, 'failed', { error: 'boom' })
  const fourth = await actions.retry(third.taskId)
  assert.equal(fourth.ok, true, String(recordOf(fourth).error))
  assert.equal(getTask(db, fourth.taskId).retry_of, third.taskId)
  assert.equal(getTask(db, first.id).status, 'waiting_user', '旧尝试仍留给人决定（重派不吞掉它）')
  db.close()
})

test('retry 错误码：坏依赖、主会话失效、派发失败各自可读', async () => {
  const invalidDependency = setup()
  const dependencyEnv = await invalidDependency.init()
  const badDependency = createTask(dependencyEnv.db, {
    brief: sampleBrief({ title: '坏依赖' }), coordinatorSession: 's-1', status: 'failed', dependsOn: ['t-missing'],
  })
  const badDependencyResult = await dependencyEnv.actions.retry(badDependency.id)
  assert.equal(badDependencyResult.ok, false)
  assert.equal(failureOf(badDependencyResult).code, 'RETRY_DEPENDS_INVALID')
  assert.match(failureOf(badDependencyResult).error, /不能重派/)
  dependencyEnv.db.close()

  const missingCoordinator = setup({ coordinatorStatus: () => ({ id: 's-1', live: false }) })
  const coordinatorEnv = await missingCoordinator.init()
  const orphaned = createTask(coordinatorEnv.db, {
    brief: sampleBrief({ title: '主会话失效' }), coordinatorSession: 's-1', status: 'failed',
  })
  const missingResult = await coordinatorEnv.actions.retry(orphaned.id)
  assert.equal(missingResult.ok, false)
  assert.equal(failureOf(missingResult).code, 'MAIN_SESSION_UNAVAILABLE')
  assert.equal(listTasks(coordinatorEnv.db).length, 1)
  coordinatorEnv.db.close()

  const dispatchFailure = setup({
    makeQueue: getDb => ({
      remove() {},
      pump() {},
      async enqueueAndPump(id) {
        const db = getDb()
        db.prepare("UPDATE tasks SET status = 'failed', error = ? WHERE id = ?").run('spawn boom', id)
        return { task: getTask(db, id), position: 0 }
      },
    }),
  })
  const { db, actions } = await dispatchFailure.init()
  const failed = createTask(db, { brief: sampleBrief({ title: '派发失败' }), coordinatorSession: 's-1', status: 'failed' })
  const dispatchResult = await actions.retry(failed.id)
  assert.equal(dispatchResult.ok, false)
  assert.equal(failureOf(dispatchResult).code, 'RETRY_FAILED')
  assert.equal(failureOf(dispatchResult).error, 'spawn boom')
  assert.equal(typeof failureOf(dispatchResult).taskId, 'string')
  db.close()
})

test('message 失败路径错误码齐全', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const missing = await actions.message('t-nope', 'x')
  assert.equal(failureOf(missing).code, 'TASK_NOT_FOUND')
  const running = runningTask(db, '空消息')
  const empty = await actions.message(running.id, '   ')
  assert.equal(failureOf(empty).code, 'MESSAGE_EMPTY')
  const done = createTask(db, { brief: sampleBrief({ title: '已结束续派' }), coordinatorSession: 's-1', status: 'done' })
  assert.equal(failureOf(await actions.message(done.id, 'x')).code, 'MESSAGE_TASK_ENDED')
  const waiting = createTask(db, { brief: sampleBrief({ title: '等前置续派' }), coordinatorSession: 's-1', status: 'waiting_dep' })
  assert.equal(failureOf(await actions.message(waiting.id, 'x')).code, 'MESSAGE_WAITING_DEP')
  const pending = createTask(db, { brief: sampleBrief({ title: '无会话续派' }), coordinatorSession: 's-1' })
  assert.equal(failureOf(await actions.message(pending.id, 'x')).code, 'MESSAGE_NO_SESSION')
  db.close()
})

test('message 投递失败返回 MESSAGE_DELIVERY_FAILED，失败后允许立刻重发', async () => {
  let attempt = 0
  const sent: string[] = []
  const env = setup({
    makeDispatcher: () => ({
      async stop() {},
      releaseWritableRoots() {},
      async sendReliable(target, message) {
        attempt += 1
        sent.push(message)
        if (attempt === 1) throw new Error('offline')
        return { messageId: 'm-1' }
      },
    }),
  })
  const { db, actions } = await env.init()
  const task = runningTask(db, '投递失败')
  const first = await actions.message(task.id, '继续修')
  assert.equal(first.ok, false)
  assert.equal(failureOf(first).code, 'MESSAGE_DELIVERY_FAILED')
  assert.match(failureOf(first).error, /offline/)
  assert.equal(getTask(db, task.id).status, 'waiting_user')
  const second = await actions.message(task.id, '继续修')
  assert.equal(second.ok, true)
  assert.equal(okOf(second).duplicate, undefined)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(getTask(db, task.id).attempts, 1)
  assert.deepEqual(sent, ['继续修', '继续修'])
  db.close()
})

test('message 同文窗口内幂等：不重复投递、不重复累计 attempts', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  const task = runningTask(db, '同文幂等')
  const first = await actions.message(task.id, '继续修')
  const second = await actions.message(task.id, '继续修')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(okOf(second).already, true)
  assert.equal(okOf(second).duplicate, true)
  assert.equal(calls.send.length, 1)
  assert.equal(getTask(db, task.id).attempts, 1)
  db.close()
})

test('message 幂等窗口可配置关闭（messageDedupeMs=0）', async () => {
  const env = setup({ config: { messageDedupeMs: 0 } })
  const { db, actions, calls } = await env.init()
  const task = runningTask(db, '窗口关闭')
  await actions.message(task.id, '继续修')
  await actions.message(task.id, '继续修')
  assert.equal(calls.send.length, 2)
  assert.equal(getTask(db, task.id).attempts, 2)
  db.close()
})

test('detail 不存在时返回 TASK_NOT_FOUND 错误码', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const result = actions.detail('t-nope')
  assert.equal(result.ok, false)
  assert.equal(failureOf(result).code, 'TASK_NOT_FOUND')
  db.close()
})

test('stop 队列/写权限释放失败作为 warning 返回，不阻断取消', async () => {
  const env = setup({
    makeQueue: () => ({
      remove() { throw new Error('queue boom') },
      pump() { throw new Error('pump boom') },
      async enqueueAndPump() { throw new Error('unused') },
    }),
    makeDispatcher: () => ({
      async stop() {},
      releaseWritableRoots() { throw new Error('release boom') },
      async sendReliable() { return { messageId: 'm-1' } },
    }),
  })
  const { db, actions } = await env.init()
  const task = runningTask(db, '收尾警告')
  const result = await actions.stop(task.id)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'cancelled')
  const warnings = foundOf(okOf(result).warnings)
  assert.equal(warnings.some(item => item.code === 'STOP_QUEUE_FAILED'), true)
  assert.equal(warnings.some(item => item.code === 'STOP_RELEASE_FAILED'), true)
  assert.equal(getTask(db, task.id).status, 'cancelled')
  db.close()
})

test('stop 未派发任务（无子会话）：不以 null 调用释放可写根', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  // createTask 从不写 target；pending 任务也没有 session_id —— 旧实现会带着 null 调下去。
  const task = createTask(db, { brief: sampleBrief({ title: '还没派发' }), coordinatorSession: 's-1' })
  const result = await actions.stop(task.id)
  assert.equal(result.ok, true)
  assert.equal(getTask(db, task.id).status, 'cancelled')
  assert.deepEqual(calls.release, [], '空会话 id 提前返回，不产生一次 null 释放')
  db.close()
})


test('detail 四区块：brief 原样返回，依赖带上下游与空态', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const dep = createTask(db, { brief: sampleBrief({ title: '前置' }), coordinatorSession: 's-1' })
  transition(db, dep.id, 'running', { sessionId: 'c-dep', target: 'c-dep' })
  markDone(db, dep.id)
  const task = createTask(db, {
    brief: sampleBrief({
      title: '中间任务', goal: '中间目标', acceptance: ['甲', '乙'], constraints: ['只读跑'],
      refs: ['docs/x.md'], user_verbatim: '原话',
    }),
    coordinatorSession: 's-1', dependsOn: [dep.id],
  })
  transition(db, task.id, 'running', { sessionId: 'c-mid', target: 'c-mid' })
  const downstream = createTask(db, { brief: sampleBrief({ title: '下游' }), coordinatorSession: 's-1', dependsOn: [task.id] })
  const detail = detailOf(actions, task.id)
  assert.equal(detail.ok, true)
  // 1) brief 区块的数据来源：台账 tasks.brief_json 原样返回，不裁剪。
  assert.deepEqual(detail.task.brief.acceptance, ['甲', '乙'])
  assert.deepEqual(detail.task.brief.constraints, ['只读跑'])
  assert.deepEqual(detail.task.brief.refs, ['docs/x.md'])
  assert.equal(detail.task.brief.user_verbatim, '原话')
  // 2) 消息为空时是空数组，不补假消息。
  assert.deepEqual(detail.messages, [])
  // 3) 依赖：上游 + 下游，都带状态。
  assert.deepEqual(detail.dependencies.map(row => [row.title, row.status]), [['前置', 'done']])
  assert.deepEqual(detail.dependents.map(row => [row.title, row.status]), [['下游', downstream.status]])
  assert.equal(detail.task.count.dependencies, 1)
  assert.equal(detail.task.count.dependents, 1)
  // 4) 产物为空时是空数组。
  assert.deepEqual(detail.task.artifacts, [])
  // 孤立任务：上下游都是空数组（面板显示「没有前置/下游任务」）。
  const lonely = createTask(db, { brief: sampleBrief({ title: '孤立' }), coordinatorSession: 's-1' })
  const empty = detailOf(actions, lonely.id)
  assert.deepEqual(empty.dependencies, [])
  assert.deepEqual(empty.dependents, [])
  assert.deepEqual(empty.messages, [])
  db.close()
})

test('detail 上游依赖缺失时标 missing，不伪造标题', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const task = createTask(db, {
    brief: sampleBrief({ title: '缺前置' }), coordinatorSession: 's-1', dependsOn: ['t-404'],
  })
  const detail = detailOf(actions, task.id)
  // R1：缺前置时不伪造标题、也不回落内部编号（t-404 那个 4 位后缀不再当名字）；
  // 带上墓碑引用（这里没有登记过引用 → ref 为 null）与「已删除」标记，由客户端显示占位。
  assert.deepEqual(detail.dependencies, [{ id: 't-404', ref: null, title: '', status: 'missing', deleted: true }])
  db.close()
})

test('detail 依赖行带 ref；已删除的前置用墓碑引用（客户端显示名字 + 引用，不回落编号）', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const up = createTask(db, { brief: sampleBrief({ title: '前置活' }), coordinatorSession: 's-1' })
  markDone(db, up.id)
  const down = createTask(db, {
    brief: sampleBrief({ title: '下游活' }), coordinatorSession: 's-1', dependsOn: [up.id],
  })
  const detail = detailOf(actions, down.id)
  assert.equal(detail.dependencies[0].ref, up.ref, '依赖行要带引用（抽屉显示 tk- 用）')
  assert.equal(detail.dependents.length, 0)
  const upDetail = detailOf(actions, up.id)
  assert.equal(upDetail.dependents[0].ref, down.ref, '下游行也要带引用')
  // 删除前置：任务行没了、引用置墓碑；依赖行仍能给出那条引用（面板说「（任务已删除）tk-xxx」）。
  const ref = up.ref
  deleteTask(db, up.id)
  const after = detailOf(actions, down.id)
  assert.equal(after.dependencies[0].ref, ref, '已删除的前置要给出墓碑引用')
  assert.equal(after.dependencies[0].title, '')
  assert.equal(after.dependencies[0].deleted, true)
  db.close()
})

test('detail refs：消息正文里提到的引用解析成台账现名（含已删除的墓碑引用）', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const target = createTask(db, { brief: sampleBrief({ title: '被提到的' }), coordinatorSession: 's-1' })
  const gone = createTask(db, { brief: sampleBrief({ title: '会被删的' }), coordinatorSession: 's-1' })
  const goneRef = gone.ref
  deleteTask(db, gone.id)
  const task = runningTask(db, '提到引用')
  addMessage(db, task.id, {
    kind: 'report',
    rendered: `做完了，等 ${target.ref} 与 ${goneRef}；另外 tk-zzzzzz 不存在。`,
  })
  const detail = detailOf(actions, task.id)
  const byRef = Object.fromEntries(detail.refs.map(row => [row.ref, row]))
  assert.deepEqual(byRef[String(target.ref)], { ref: target.ref, title: '被提到的', status: target.status, deleted: false })
  // 已删除：引用置墓碑 → deleted=true、没有现名（客户端原样显示 + 「引用已失效」）。
  assert.deepEqual(byRef[String(goneRef)], { ref: goneRef, title: '', status: 'missing', deleted: true })
  // 查不到的引用也进索引（found=false 的形态），客户端据此原样显示。
  assert.equal(byRef['tk-zzzzzz'].deleted, false)
  // 同一条消息里重复出现的引用只索引一次。
  addMessage(db, task.id, { kind: 'report', rendered: `再说一次 ${target.ref}` })
  assert.equal(detailOf(actions, task.id).refs.filter(row => row.ref === target.ref).length, 1)
  db.close()
})

test('detail 消息投递状态：投递中是 pending（待发），成功后 delivered（已投递）', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const env = setup({
    makeDispatcher: () => ({
      async stop() {},
      releaseWritableRoots() {},
      async sendReliable() { await gate; return { messageId: 'm-1' } },
    }),
  })
  const { db, actions } = await env.init()
  const task = runningTask(db, '待发消息')
  const sending = actions.message(task.id, '排队中')
  // 投递尚未完成：followup 已落库但状态是 pending。
  const during = foundOf(detailOf(actions, task.id).messages.find(row => row.kind === 'followup'))
  assert.equal(during.text, '排队中')
  assert.equal(during.delivery, 'pending')
  release()
  const result = await sending
  assert.equal(result.ok, true)
  const after = foundOf(detailOf(actions, task.id).messages.find(row => row.kind === 'followup'))
  assert.equal(after.delivery, 'delivered')
  db.close()
})

test('detail 消息投递失败：followup 标 failed，并保留 delivery_failed 行', async () => {
  const env = setup({
    makeDispatcher: () => ({
      async stop() {},
      releaseWritableRoots() {},
      async sendReliable() { throw new Error('offline') },
    }),
  })
  const { db, actions } = await env.init()
  const task = runningTask(db, '投递失败')
  const result = await actions.message(task.id, '继续修')
  assert.equal(result.ok, false)
  const detail = detailOf(actions, task.id)
  assert.equal(foundOf(detail.messages.find(row => row.kind === 'followup')).delivery, 'failed')
  assert.equal(detail.messages.some(row => row.kind === 'delivery_failed'), true)
  db.close()
})

// U2/B1：详情抽屉新增「最新回复」区块（子会话最后一条 assistant 消息）。
// 内联消息给正文，大文件消息给摘要 + 路径；没有回复时是 null（面板显示空态），不造空字符串。
test('detail 回传最新回复（B1）：内联正文 / 文件摘要 / 没有回复为 null', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const task = runningTask(db, '有回复')
  const at = Date.now()
  setTaskLastMessage(db, task.id, {
    at, stopReason: 'end_turn', source: 'settlement', bytes: 6, chars: 2, digest: 'd1',
    summary: '搞定', stored: 'inline', text: '搞定',
  })
  const inline = detailOf(actions, task.id)
  assert.equal(inline.ok, true)
  const inlineMessage = foundOf(inline.task.lastMessage)
  assert.equal(inlineMessage.stored, 'inline')
  assert.equal(inlineMessage.text, '搞定')
  assert.equal(inlineMessage.at, at)
  // 大消息只留摘要 + 路径，正文不进 detail（避免详情接口被 64 KiB 正文撑大）。
  setTaskLastMessage(db, task.id, {
    at, stopReason: null, source: 'settlement', bytes: 90000, chars: 90000, digest: 'd2',
    summary: '很长…', stored: 'file', path: 'C:/state/reports/t-x.md',
  })
  const file = detailOf(actions, task.id)
  const fileMessage = foundOf(file.task.lastMessage)
  assert.equal(fileMessage.stored, 'file')
  assert.equal(fileMessage.path, 'C:/state/reports/t-x.md')
  assert.equal(fileMessage.text, undefined)
  assert.equal(fileMessage.summary, '很长…')
  // 没有回复的任务：null，而不是 {} 或 ''。
  const lonely = createTask(db, { brief: sampleBrief({ title: '没有回复' }), coordinatorSession: 's-1' })
  assert.equal(detailOf(actions, lonely.id).task.lastMessage, null)
  db.close()
})

// ---------------------------------------------------------------------------
// 面板优化：追加消息状态门控 + 删除任务/子会话。
// 门控与 client.js 的按钮显示同源：detail 下发 canFollowup / canDelete，
// 面板只渲染，不在前端另写一套状态表。
// ---------------------------------------------------------------------------

test('message 门控与按钮同源：失败任务拒绝续派，提示改用重派', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  const task = runningTask(db, '失败任务')
  transition(db, task.id, 'failed', { error: 'boom' })
  const result = await actions.message(task.id, '继续')
  assert.equal(result.ok, false)
  assert.equal(failureOf(result).code, 'MESSAGE_NOT_FOLLOWABLE')
  assert.match(failureOf(result).error, /重派/)
  assert.equal(calls.send.length, 0)
  // 失败任务仍可重派：门控只挡续派，不挡建新尝试。
  assert.equal(detailOf(actions, task.id).task.canFollowup, false)
  assert.equal(detailOf(actions, task.id).task.canDelete, true)
  db.close()
})

test('detail 回传 canFollowup/canDelete：进行中可续派不可删，终态不可续派但可删', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const running = runningTask(db, '在跑')
  const runningDetail = detailOf(actions, running.id).task
  assert.equal(runningDetail.canFollowup, true)
  assert.equal(runningDetail.canDelete, false)
  const done = createTask(db, { brief: sampleBrief({ title: '已完成' }), coordinatorSession: 's-1', status: 'done' })
  const doneDetail = detailOf(actions, done.id).task
  assert.equal(doneDetail.canFollowup, false)
  assert.equal(doneDetail.canDelete, true)
  const waitingDep = createTask(db, {
    brief: sampleBrief({ title: '等前置' }), coordinatorSession: 's-1', status: 'waiting_dep',
  })
  const waitingDetail = detailOf(actions, waitingDep.id).task
  assert.equal(waitingDetail.canFollowup, false)
  assert.equal(waitingDetail.canDelete, false)
  db.close()
})

test('delete：终态任务级联清理消息与通知，其他任务不受影响', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const keep = runningTask(db, '保留')
  const task = createTask(db, { brief: sampleBrief({ title: '待删' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-del', target: 'c-del' })
  markDone(db, task.id)
  addMessage(db, task.id, { kind: 'brief', rendered: '简报' })
  addMessage(db, task.id, { kind: 'report', rendered: '结果' })
  addMessage(db, keep.id, { kind: 'brief', rendered: '别删' })
  addNotification(db, { taskId: task.id, level: 'info' })
  addNotification(db, { taskId: keep.id, level: 'info' })
  const result = await actions.delete(task.id)
  assert.equal(result.ok, true)
  assert.equal(result.taskId, task.id)
  assert.deepEqual(okOf(result).deleted, { messages: 2, notifications: 1 })
  assert.equal(getTask(db, task.id), undefined)
  assert.equal(recordOf(foundOf(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id))).n, 0)
  assert.equal(recordOf(foundOf(db.prepare('SELECT count(*) AS n FROM notifications WHERE task_id = ?').get(task.id))).n, 0)
  assert.equal(getTask(db, keep.id).status, 'running')
  assert.equal(recordOf(foundOf(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(keep.id))).n, 1)
  assert.equal(recordOf(foundOf(db.prepare('SELECT count(*) AS n FROM notifications WHERE task_id = ?').get(keep.id))).n, 1)
  // 已删除的任务再查详情：按不存在处理，不留半截记录。
  assert.equal(failureOf(actions.detail(task.id)).code, 'TASK_NOT_FOUND')
  db.close()
})

test('delete 门控：活跃任务返回 DELETE_TASK_ACTIVE，且一行都不删', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  for (const status of ['waiting_dep', 'pending', 'running', 'waiting_user', 'waiting_auth', 'delivered'] as TaskStatus[]) {
    const task = createTask(db, { brief: sampleBrief({ title: `活跃-${status}` }), coordinatorSession: 's-1', status })
    addMessage(db, task.id, { kind: 'brief', rendered: '简报' })
    const result = await actions.delete(task.id)
    assert.equal(result.ok, false, status)
    assert.equal(failureOf(result).code, 'DELETE_TASK_ACTIVE', status)
    assert.match(failureOf(result).error, /先「停止」/, status)
    assert.notEqual(getTask(db, task.id), undefined, status)
    assert.equal(recordOf(foundOf(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id))).n, 1, status)
  }
  db.close()
})

test('delete 门控：还有活跃下游依赖时拒绝（避免依赖链变 missing）', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const upstream = createTask(db, { brief: sampleBrief({ title: '已完成前置' }), coordinatorSession: 's-1' })
  transition(db, upstream.id, 'running', { sessionId: 'c-up', target: 'c-up' })
  markDone(db, upstream.id)
  const downstream = createTask(db, {
    brief: sampleBrief({ title: '等前置的下游' }), coordinatorSession: 's-1', dependsOn: [upstream.id], status: 'waiting_dep',
  })
  // 详情与快照同源：活跃下游在的时候 canDelete=false（按钮隐藏），不是等点了才 409。
  assert.equal(detailOf(actions, upstream.id).task.canDelete, false)
  const blocked = await actions.delete(upstream.id)
  assert.equal(blocked.ok, false)
  assert.equal(failureOf(blocked).code, 'DELETE_HAS_ACTIVE_DEPENDENTS')
  assert.match(failureOf(blocked).error, /下游/)
  assert.notEqual(getTask(db, upstream.id), undefined)
  // 下游也结束之后才允许删：只挡活跃依赖，不永久禁止删历史。
  transition(db, downstream.id, 'cancelled')
  assert.equal(detailOf(actions, upstream.id).task.canDelete, true)
  const result = await actions.delete(upstream.id)
  assert.equal(result.ok, true)
  assert.equal(getTask(db, upstream.id), undefined)
  db.close()
})

test('delete 不存在：TASK_NOT_FOUND，不碰其他数据', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const keep = runningTask(db, '保留')
  const result = await actions.delete('t-nope')
  assert.equal(result.ok, false)
  assert.equal(failureOf(result).code, 'TASK_NOT_FOUND')
  assert.equal(listTasks(db).length, 1)
  assert.equal(getTask(db, keep.id).status, 'running')
  db.close()
})

test('detail 旧 followup 无 meta：按失败行推断，只归给最近一条', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const task = runningTask(db, '旧消息')
  addMessage(db, task.id, { kind: 'followup', rendered: '旧A' })
  addMessage(db, task.id, { kind: 'followup', rendered: '旧B' })
  addMessage(db, task.id, { kind: 'delivery_failed', rendered: '[投递失败] boom' })
  const rows = detailOf(actions, task.id).messages
  assert.equal(foundOf(rows.find(row => row.text === '旧A')).delivery, 'delivered')
  assert.equal(foundOf(rows.find(row => row.text === '旧B')).delivery, 'failed')
  db.close()
})

// ---------------------------------------------------------------------------
// 两段式终态（delivered）：待确认 → 确认交付（close）/ 追问（message）。
// 门控与按钮同源：detail 下发 canClose / canFollowup，前端只渲染。
// ---------------------------------------------------------------------------
const deliveredTask = (db: DatabaseSync, title = '待确认', extra: Partial<TaskCreateOptions> = {}): Task => {
  const task = runningTask(db, title, extra)
  transition(db, task.id, 'delivered')
  return getTask(db, task.id)
}

test('delivered：detail 下发交付时间与 canClose；追问复用原会话回 running', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  const task = deliveredTask(db, '待确认')
  const detail = detailOf(actions, task.id).task
  assert.equal(detail.status, 'delivered')
  assert.equal(detail.canClose, true)
  assert.equal(detail.canFollowup, true)
  assert.equal(detail.canDelete, false)
  assert.ok(Number.isFinite(detail.deliveredAt))
  assert.equal(detail.closeReason, null)

  const resumed = await actions.message(task.id, '再补一份说明')
  assert.equal(resumed.ok, true)
  assert.equal(calls.send.length, 1)
  assert.equal(calls.send[0].target, task.target)
  assert.equal(getTask(db, task.id).status, 'running')
  db.close()
})

test('close：delivered → done（写关闭原因、释放可写根、唤醒队列）；非待确认拒绝', async () => {
  const env = setup()
  const { db, actions, calls, queue } = await env.init()
  const task = deliveredTask(db, '可确认')
  const result = await actions.close(task.id)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'done')
  const closed = getTask(db, task.id)
  assert.equal(closed.status, 'done')
  assert.equal(closed.close_reason, 'coordinator')
  assert.deepEqual(calls.release, [task.session_id])
  assert.equal(queue.pumped, 1)
  assert.equal(detailOf(actions, task.id).task.closeReasonLabel, '协调者确认')

  // 已 done 再确认：幂等成功，不重复释放/补位。
  const again = await actions.close(task.id)
  assert.equal(again.ok, true)
  assert.equal(recordOf(okOf(again)).already, true)
  assert.equal(calls.release.length, 1)

  // 进行中的任务不能确认：按钮不显示 + 动作 409，并给出可执行提示。
  const running = runningTask(db, '在跑')
  assert.equal(detailOf(actions, running.id).task.canClose, false)
  const denied = await actions.close(running.id)
  assert.equal(denied.ok, false)
  assert.equal(failureOf(denied).code, 'CLOSE_NOT_DELIVERED')
  assert.match(failureOf(denied).error, /待确认/)
  // 已取消的任务：CLOSE_TASK_ENDED（不是「还没交付」）。
  const cancelled = runningTask(db, '已取消')
  transition(db, cancelled.id, 'cancelled')
  const ended = await actions.close(cancelled.id)
  assert.equal(failureOf(ended).code, 'CLOSE_TASK_ENDED')
  assert.equal(failureOf(await actions.close('t-nope')).code, 'TASK_NOT_FOUND')
  db.close()
})

test('delivered 追问与工具层同口径：同目录被占着就拒绝（409），不投递、不改状态、不写 followup 行', async () => {
  const env = setup()
  const { db, actions, calls } = await env.init()
  const target = tempDir()
  const first = createTask(db, { brief: sampleBrief({ title: '待确认' }), coordinatorSession: 's-1', targetDir: target })
  transition(db, first.id, 'running', { sessionId: 'c-a', target: 'c-a' })
  transition(db, first.id, 'delivered')
  // 交付即释放写根后，同目录可以新建任务；它现在占着这个目录。
  const busy = runningTask(db, '占着目录', { targetDir: target })
  const rejected = await actions.message(first.id, '再改一版')
  assert.equal(rejected.ok, false)
  assert.equal(failureOf(rejected).code, 'MESSAGE_WRITE_CONFLICT')
  assert.match(failureOf(rejected).error, /未把消息追给任务/)
  assert.match(failureOf(rejected).error, /worktree:true/)
  assert.equal(getTask(db, first.id).status, 'delivered', '被拒的追问不能改状态')
  assert.equal(calls.send.length, 0, '被拒的追问不能投递')
  assert.equal(recordOf(foundOf(db.prepare("SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = 'followup'").get(first.id))).n, 0)

  // 占用任务结束后同一句追问可以投递，并回到 running。
  await actions.stop(busy.id)
  const ok = await actions.message(first.id, '再改一版')
  assert.equal(ok.ok, true)
  assert.equal(calls.send.length, 1)
  assert.equal(getTask(db, first.id).status, 'running')
  db.close()
})

test('面板重派也过写域判定：同 target 被另一条活跃任务占着 → RETRY_WRITE_CONFLICT，不建新任务、不排队', async () => {
  const env = setup()
  const { db, actions, queue } = await env.init()
  const target = tempDir()
  const failed = createTask(db, { brief: sampleBrief({ title: '失败任务', goal: 'g1' }), coordinatorSession: 's-1', targetDir: target })
  transition(db, failed.id, 'running', { sessionId: 'c-f', target: 'c-f' })
  transition(db, failed.id, 'failed', { error: 'boom' })
  const busy = runningTask(db, '占位任务', { targetDir: target })

  const rejected = await actions.retry(failed.id)
  assert.equal(rejected.ok, false)
  assert.equal(failureOf(rejected).code, 'RETRY_WRITE_CONFLICT')
  assert.match(failureOf(rejected).error, /未重派任务/)
  assert.match(failureOf(rejected).error, /占位任务/)
  assert.equal(listTasks(db).filter(task => task.retry_of === failed.id).length, 0, '被拒的重派不能建新任务')
  assert.equal(queue.pumped, 0, '被拒的重派不排队、不派发')
  assert.equal(getTask(db, busy.id).status, 'running', '占用任务不受影响')
  db.close()
})

test('面板追问在投递窗口占住写域：窗口内同目录的重派被拒（RETRY_WRITE_CONFLICT），投递结束后释放占位', async () => {
  __resetHolds()
  let release: () => void = () => {}
  const blocked = new Promise<void>(resolve => { release = resolve })
  const env = setup({
    makeDispatcher: () => ({
      async sendReliable() { await blocked; return { messageId: 'm-1' } },
      releaseWritableRoots() {},
      async stop() {},
    }),
  })
  const { db, actions } = await env.init()
  const target = tempDir()
  const delivered = deliveredTask(db, '待确认', { targetDir: target })
  const failed = createTask(db, { brief: sampleBrief({ title: '失败任务', goal: 'g1' }), coordinatorSession: 's-1', targetDir: target })
  transition(db, failed.id, 'running', { sessionId: 'c-f', target: 'c-f' })
  transition(db, failed.id, 'failed', { error: 'boom' })

  const pending = actions.message(delivered.id, '再补一份说明')
  await waitFor(() => isWriteHeld(delivered.id), '面板追问投递前占住写域')
  const denied = await actions.retry(failed.id)
  assert.equal(denied.ok, false)
  assert.equal(failureOf(denied).code, 'RETRY_WRITE_CONFLICT')
  assert.equal(listTasks(db).filter(task => task.retry_of === failed.id).length, 0)

  release()
  const ok = await pending
  assert.equal(ok.ok, true)
  assert.equal(isWriteHeld(delivered.id), false, '投递结束必须释放占位')
  __resetHolds()
  db.close()
})

test('delivered 追问失败：保持 delivered 只记原因，不降级', async () => {
  const env = setup({
    makeDispatcher: () => ({
      async sendReliable() { throw new Error('投递超时') },
      releaseWritableRoots() {},
      async stop() {},
    }),
  })
  const { db, actions } = await env.init()
  const task = deliveredTask(db, '投递失败')
  const result = await actions.message(task.id, '再改一下')
  assert.equal(result.ok, false)
  assert.equal(failureOf(result).code, 'MESSAGE_DELIVERY_FAILED')
  const after = getTask(db, task.id)
  assert.equal(after.status, 'delivered')
  assert.match(String(after.error), /投递超时/)
  db.close()
})

// B1：面板「追加」投递失败要与工具层 task_message 同口径——子会话彻底不可达（被删/不是直接子级）时
// 标 orphaned（releases:true）并释放会话，而不是停在 waiting_user（releases:false → 可写根与平台 goal
// 都不释放，用户看到的还是「等你确认」而不是「会话丢失」）。
test('message 投递失败且子会话不可达：任务标 orphaned 并释放写根 / 清 goal / 清占位 / 清检出（与工具层同口径）', async () => {
  const released: unknown[] = []
  const goalCleared: unknown[] = []
  const cleaned: unknown[] = []
  const env = setup({
    makeDispatcher: () => ({
      async stop() {},
      releaseWritableRoots(target) { released.push(target) },
      async sendReliable() {
        throw Object.assign(new Error('子会话不存在：not a direct child'), { code: 'SUBAGENT_NOT_FOUND' })
      },
    }),
    goalBridge: { clear: taskId => goalCleared.push(taskId) },
    cleanupWorktree: task => cleaned.push(recordOf(task).id),
  })
  const { db, actions } = await env.init()
  const task = runningTask(db, '子会话已消失')
  const result = await actions.message(task.id, '还在吗')
  assert.equal(result.ok, false)
  // 面板与工具层（src/tools/task-message.ts）对同一种不可达必须报同一个错误码。
  assert.equal(failureOf(result).code, 'MESSAGE_UNREACHABLE')
  const after = getTask(db, task.id)
  assert.equal(after.status, 'orphaned')
  assert.match(String(after.error), /子会话不可达/)
  assert.deepEqual(released, [`c-${task.id}`], '会话丢失要释放可写根（orphaned 是 releases:true）')
  assert.deepEqual(goalCleared, [task.id], '平台 goal 不能留在 active')
  assert.deepEqual(cleaned, [task.id], '按 worktreeCleanup 档位清检出')
  db.close()
})

test('P2-1 面板详情下发验收证据（没跑过是 null）', async () => {
  const env = setup()
  const { db, actions } = await env.init()
  const task = runningTask(db, '验收任务')
  assert.equal(detailOf(actions, task.id).task.acceptance, null)
  setTaskAcceptance(db, task.id, {
    spec: [{ name: '单测', command: ['node', '--test'], timeoutMs: 120000, skipIfMissing: false }],
    ranAt: 1_700_000_000_000,
    cwd: 'C:/work',
    ok: true,
    total: 1,
    passed: 1,
    skipped: 0,
    failed: 0,
    results: [{
      name: '单测', command: 'node --test', argv: ['node', '--test'], exitCode: 0, signal: null,
      timedOut: false, skipped: false, missing: false, truncated: false, durationMs: 12,
      outputTail: 'ok', error: null, ok: true,
    }],
  })
  const detail = detailOf(actions, task.id)
  const acceptance = foundOf(detail.task.acceptance)
  assert.equal(acceptance.ok, true)
  assert.equal(recordOf(foundOf(rowsOf(acceptance.results)[0])).name, '单测')
  const spec = recordOf(foundOf(rowsOf(acceptance.spec)[0]))
  const command = spec.command
  assert.equal(Array.isArray(command) ? command[0] : undefined, 'node')
  db.close()
})

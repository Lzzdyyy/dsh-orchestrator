import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  openLedger,
  createTask as createTaskUnchecked,
  getTask as getTaskUnchecked,
  listTasks, listHistoryTasks, listPendingQueue, countPending,
  transition as transitionUnchecked,
  setTransitionObserver,
  touchTask as touchTaskUnchecked,
  addMessage, setMessageDelivery, addNotification, deleteTask,
  getSetting, setSetting, bindSettingOnce, rebindSetting, getMainSessionId, setMainSessionId, setCoordinatorIds, getCoordinatorIds, addCoordinatorId, removeCoordinatorId,
  setTaskArtifacts as setTaskArtifactsUnchecked,
  setTaskLastMessage as setTaskLastMessageUnchecked,
  setTaskLastFailure as setTaskLastFailureUnchecked,
  setTaskAcceptance as setTaskAcceptanceUnchecked,
  setTaskDeliveryPending as setTaskDeliveryPendingUnchecked,
  setTaskArtifactStage as setTaskArtifactStageUnchecked,
  markReportExpected as markReportExpectedUnchecked,
  clearReportExpected as clearReportExpectedUnchecked,
} from '../../src/ledger.ts'
import type { ArtifactStageWrite, LastMessage, Task, TaskArtifact, TaskCreateOptions, TransitionEvent, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { tempDir, sampleBrief, markDone } from '../helpers.ts'

// 台账的写入口按契约返回 `Task | undefined`（「不存在/写入失败」）；测试夹具断言这些调用必然成功，
// 用局部包装把 undefined 收窄，避免在几十个断言点上重复非空判断（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!
const touchTask = (db: DatabaseSync, id: string): Task => touchTaskUnchecked(db, id)!
const setTaskArtifacts = (db: DatabaseSync, id: string, artifacts: readonly TaskArtifact[] | null | undefined): Task => setTaskArtifactsUnchecked(db, id, artifacts)!
const setTaskLastMessage = (db: DatabaseSync, id: string, record: LastMessage | null | undefined): Task => setTaskLastMessageUnchecked(db, id, record)!
const setTaskLastFailure = (db: DatabaseSync, id: string, failure: unknown): Task => setTaskLastFailureUnchecked(db, id, failure)!
const setTaskAcceptance = (db: DatabaseSync, id: string, record: unknown): Task => setTaskAcceptanceUnchecked(db, id, record)!
const setTaskDeliveryPending = (db: DatabaseSync, id: string, record: unknown): Task => setTaskDeliveryPendingUnchecked(db, id, record)!
// 读路径要按 unknown 容错：测试故意写合法写入口拿不到的形状，这里显式绕过写侧类型。
const setTaskArtifactStage = (db: DatabaseSync, id: string, record: unknown): Task => setTaskArtifactStageUnchecked(db, id, record as ArtifactStageWrite)!
const markReportExpected = (db: DatabaseSync, id: string, now?: number): Task => markReportExpectedUnchecked(db, id, now)!
const clearReportExpected = (db: DatabaseSync, id: string, options?: { reread?: boolean }): Task => clearReportExpectedUnchecked(db, id, options)!

// node:sqlite 的 get()/all() 返回 unknown：按查询列形状在测试内显式收窄（不引入 any）。
const rowOf = <T>(value: unknown): T => value as T
const rowsOf = <T>(value: unknown[]): T[] => value as T[]
// 非法投递状态用例刻意传 'weird'：类型层只收 MessageDelivery，这里放宽入口复现运行时的抛错行为。
const setMessageDeliveryLoose = setMessageDelivery as (
  db: DatabaseSync, id: string, seq: number, delivery: string, extra?: Record<string, unknown>,
) => boolean

test('建表、WAL 与幂等打开', async () => {
  const dir = tempDir()
  const db = await openLedger(dir)
  const tables = rowsOf<{ name: string }>(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()).map(row => row.name)
  assert.deepEqual(tables, ['automations', 'groups_v1', 'memories', 'messages', 'notifications', 'settings', 'task_refs', 'tasks'])
  assert.equal(rowOf<{ journal_mode: string }>(db.prepare('PRAGMA journal_mode').get()).journal_mode, 'wal')
  db.close()
  const again = await openLedger(dir)
  assert.equal(rowOf<{ n: number }>(again.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()).n, 8)
  again.close()
})

test('创建并读回任务', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: 'A' }), coordinatorSession: 's-1' })
  assert.match(task.id, /^t-[0-9a-f]{8}$/)
  assert.equal(task.status, 'pending')
  assert.equal(getTask(db, task.id).title, 'A')
  assert.equal(typeof task.created_at, 'number')
  assert.equal(typeof task.updated_at, 'number')
  assert.equal(typeof task.last_event_at, 'number')
  db.close()
})

test('listTasks 默认只列活跃任务', async () => {
  const db = await openLedger(tempDir())
  const a = createTask(db, { brief: sampleBrief({ title: 'A' }), coordinatorSession: 's-1' })
  const b = createTask(db, { brief: sampleBrief({ title: 'B' }), coordinatorSession: 's-1' })
  transition(db, a.id, 'running')
  transition(db, b.id, 'cancelled')
  assert.deepEqual(listTasks(db, { active: true }).map(task => task.title), ['A'])
  assert.equal(listTasks(db).length, 2)
  db.close()
})

test('listTasks 活跃集合覆盖四种状态', async () => {
  const db = await openLedger(tempDir())
  const ids: Record<string, string> = {}
  for (const title of ['pending', 'running', 'waiting_user', 'waiting_auth', 'done', 'cancelled']) {
    ids[title] = createTask(db, { brief: sampleBrief({ title }), coordinatorSession: 's-1' }).id
  }
  transition(db, ids.running, 'running')
  transition(db, ids.waiting_user, 'running')
  transition(db, ids.waiting_user, 'waiting_user')
  transition(db, ids.waiting_auth, 'running')
  transition(db, ids.waiting_auth, 'waiting_auth')
  transition(db, ids.done, 'running')
  markDone(db, ids.done)
  transition(db, ids.cancelled, 'cancelled')
  assert.deepEqual(listTasks(db, { active: true }).map(t => t.title).sort(), ['pending', 'running', 'waiting_auth', 'waiting_user'])
  db.close()
})

test('settings 读写与覆盖', async () => {
  const db = await openLedger(tempDir())
  assert.equal(getSetting(db, 'coordinator_session_id'), undefined)
  setSetting(db, 'coordinator_session_id', 's-1')
  assert.equal(getSetting(db, 'coordinator_session_id'), 's-1')
  setSetting(db, 'coordinator_session_id', 's-2')
  assert.equal(getSetting(db, 'coordinator_session_id'), 's-2')
  db.close()
})

test('首次绑定先到先得，失效重绑是 CAS', async () => {
  const db = await openLedger(tempDir())
  assert.equal(bindSettingOnce(db, 'k', 's-1'), 's-1')
  assert.equal(bindSettingOnce(db, 'k', 's-2'), 's-1')
  assert.equal(rebindSetting(db, 'k', 's-0', 's-3'), false)
  assert.equal(getSetting(db, 'k'), 's-1')
  assert.equal(rebindSetting(db, 'k', 's-1', 's-3'), true)
  assert.equal(getSetting(db, 'k'), 's-3')
  db.close()
})

test('同毫秒创建的排序稳定：按 created_at DESC, rowid DESC', async () => {
  const db = await openLedger(tempDir())
  const ids = []
  for (let i = 0; i < 5; i += 1) ids.push(createTask(db, { brief: sampleBrief({ title: `T${i}` }), coordinatorSession: 's-1' }).id)
  assert.deepEqual(listTasks(db).map(t => t.id), [...ids].reverse())
  db.close()
})

test('非法状态迁移被拒绝且不落库', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  transition(db, task.id, 'running')
  // v0.24：收尾态 → running 现在是 resume 的合法边（failed/orphaned/done），死边改取 cancelled→running
  // （用户主动停掉的任务不续跑，见 src/resume.js 的 resumeGate）。
  transition(db, task.id, 'cancelled')
  const before = getTask(db, task.id)
  assert.throws(() => transition(db, task.id, 'running'), /不允许/)
  const after = getTask(db, task.id)
  assert.equal(after.status, 'cancelled')
  assert.equal(after.updated_at, before.updated_at)
  db.close()
})

test('迁移观察者按台账隔离：每个实例只收到自己的迁移', async () => {
  const dbA = await openLedger(tempDir())
  const dbB = await openLedger(tempDir())
  const seenA: TransitionEvent[] = []
  const seenB: TransitionEvent[] = []
  const unbindA = setTransitionObserver(event => seenA.push(event), { db: dbA })
  const unbindB = setTransitionObserver(event => seenB.push(event), { db: dbB })
  try {
    const taskA = createTask(dbA, { brief: sampleBrief({ title: 'A' }), coordinatorSession: 's-1' })
    const taskB = createTask(dbB, { brief: sampleBrief({ title: 'B' }), coordinatorSession: 's-1' })
    transition(dbA, taskA.id, 'running', { sessionId: 'c-a' })
    transition(dbB, taskB.id, 'running', { sessionId: 'c-b' })
    assert.deepEqual(seenA.map(event => `${event.taskId}:${event.from}->${event.to}`), [`${taskA.id}:pending->running`])
    assert.deepEqual(seenB.map(event => `${event.taskId}:${event.from}->${event.to}`), [`${taskB.id}:pending->running`])

    // 解绑只影响自己的台账：A 的后续迁移不再通知，B 照常。
    unbindA()
    transition(dbA, taskA.id, 'cancelled')
    transition(dbB, taskB.id, 'cancelled')
    assert.equal(seenA.length, 1)
    assert.equal(seenB.length, 2)
  } finally {
    unbindA()
    unbindB()
    dbA.close()
    dbB.close()
  }
})

test('迁移观察者读到迁移后的任务行：patch 写入的 session_id 是新的，不是迁移前快照', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '观察者' }), coordinatorSession: 's-1' })
  const seen: TransitionEvent[] = []
  const unbind = setTransitionObserver(event => seen.push(event), { db })
  try {
    // pending → running 时通过 patch 写 session_id：观察者必须看到新会话，而不是迁移前的 null。
    transition(db, task.id, 'running', { sessionId: 'c-new' })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].sessionId, 'c-new')
    assert.equal(seen[0].from, 'pending')
    assert.equal(seen[0].to, 'running')
    assert.equal(getTask(db, task.id).session_id, 'c-new')
    // 后续迁移不传 sessionId：观察者沿用行上的会话。
    transition(db, task.id, 'cancelled')
    assert.equal(seen[1].sessionId, 'c-new')
  } finally {
    unbind()
    db.close()
  }
})

test('不存在任务抛可读中文错误', async () => {
  const db = await openLedger(tempDir())
  assert.throws(() => transition(db, 't-nope', 'running'), /任务不存在：t-nope/)
  db.close()
})

test('消息按 seq 递增保存', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  for (let i = 1; i <= 5; i += 1) addMessage(db, task.id, { kind: 'brief', rendered: `m${i}` })
  const rows = rowsOf<{ seq: number; rendered: string }>(db.prepare('SELECT seq, rendered FROM messages WHERE task_id = ? ORDER BY seq').all(task.id))
  assert.deepEqual(rows.map(row => row.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(rows.map(row => row.rendered), ['m1', 'm2', 'm3', 'm4', 'm5'])
  db.close()
})

test('8 个任务各写 20 条消息：seq 连续、不串号、不丢失', async () => {
  const db = await openLedger(tempDir())
  const tasks = Array.from({ length: 8 }, (_, i) =>
    createTask(db, { brief: sampleBrief({ title: `T${i}` }), coordinatorSession: 's-1' }))
  const work: Array<Promise<void>> = []
  for (const task of tasks) {
    for (let i = 0; i < 20; i += 1) {
      work.push((async () => {
        await new Promise(resolve => setTimeout(resolve, 0))
        addMessage(db, task.id, { kind: 'report', rendered: `${task.id}:${i}` })
      })())
    }
  }
  await Promise.all(work)
  for (const task of tasks) {
    const rows = rowsOf<{ seq: number; rendered: string }>(db.prepare('SELECT seq, rendered FROM messages WHERE task_id = ? ORDER BY seq').all(task.id))
    assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 20 }, (_, i) => i + 1))
    assert.ok(rows.every(row => row.rendered.startsWith(`${task.id}:`)))
  }
  db.close()
})

test('touchTask 只更新时间戳', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  transition(db, task.id, 'running')
  const before = getTask(db, task.id)
  await new Promise(resolve => setTimeout(resolve, 2))
  touchTask(db, task.id)
  const after = getTask(db, task.id)
  assert.equal(after.status, 'running')
  assert.ok(after.updated_at >= before.updated_at)
  assert.ok(after.last_event_at > before.last_event_at)
  db.close()
})

test('patch.error 可以显式清空，未传则不覆盖', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { error: '第一次失败' })
  assert.equal(getTask(db, task.id).error, '第一次失败')
  transition(db, task.id, 'waiting_user')
  assert.equal(getTask(db, task.id).error, '第一次失败')
  transition(db, task.id, 'running', { error: null })
  assert.equal(getTask(db, task.id).error, null)
  db.close()
})

test('notifications 可写入并返回自增 id', async () => {
  const db = await openLedger(tempDir())
  const first = addNotification(db, { taskId: 't-1', level: 'notify', status: 'delivered' })
  const second = addNotification(db, { taskId: 't-2', level: 'notify', status: 'delivered', mergedInto: first })
  assert.equal(typeof first, 'number')
  assert.ok(second > first)
  const rows = rowsOf<{ merged_into: number; delivered_at: number }>(db.prepare('SELECT task_id, level, status, delivered_at, merged_into FROM notifications ORDER BY rowid').all())
  assert.equal(rows.length, 2)
  assert.equal(rows[1].merged_into, first)
  assert.ok(rows[0].delivered_at > 0)
  db.close()
})

test('追问必达标记：markReportExpected 置位、clearReportExpected 清空，旧库自动补列', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  // 新行默认「没在等回报」（NULL 归一成 null，不是 0）。
  assert.equal(getTask(db, task.id).report_expected_at, null)
  assert.equal(markReportExpected(db, task.id, 1234).report_expected_at, 1234)
  assert.equal(getTask(db, task.id).report_expected_at, 1234)
  assert.equal(clearReportExpected(db, task.id).report_expected_at, null)
  db.close()
})

test('迁移兼容：旧库（无 report_expected_at）自动补列，存量行读 null、写入照常', async () => {
  const dir = tempDir()
  const dbPath = join(dir, 'tasks.sqlite')
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, target_dir TEXT, artifacts_json TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER, read_only INTEGER NOT NULL DEFAULT 0,
    retry_of TEXT, depends_json TEXT, group_id TEXT, write_scopes_json TEXT, priority INTEGER NOT NULL DEFAULT 0,
    question TEXT, question_options_json TEXT, progress_count INTEGER NOT NULL DEFAULT 0, stall_notified_at INTEGER,
    goal_state_json TEXT, last_message_json TEXT, keep_alive_rounds INTEGER NOT NULL DEFAULT 0,
    plan_first INTEGER NOT NULL DEFAULT 0, plan_state TEXT,
    worktree_path TEXT, worktree_branch TEXT, repo_root TEXT, worktree_base TEXT,
    worktree_mode TEXT, worktree_source TEXT, worktree_state TEXT
  )`)
  legacy.prepare(`INSERT INTO tasks (id, title, goal, brief_json, status, coordinator_session, attempts, created_at, updated_at, last_event_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 100, 200, 200)`).run('t-legacy', '旧任务', '旧目标', '{}', 'running', 's-1')
  legacy.close()

  const db = await openLedger(dir)
  assert.ok(rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name).includes('report_expected_at'))
  assert.equal(getTask(db, 't-legacy').report_expected_at, null)
  assert.equal(markReportExpected(db, 't-legacy', 99).report_expected_at, 99)
  db.close()
})

test('损坏账本给出可读中文错误，不泄漏 SQLITE_ 或堆栈', async () => {
  const dir = tempDir('orchestrator-corrupt-')
  writeFileSync(join(dir, 'tasks.sqlite'), 'this is not a sqlite database at all')
  await assert.rejects(
    () => openLedger(dir),
    error => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /台账损坏/)
      assert.match(message, /tasks\.sqlite/)
      assert.match(message, /snapshots/)
      assert.equal(message.includes('SQLITE_'), false)
      assert.equal(/\n\s+at /.test(message), false)
      return true
    },
  )
})

test('非损坏的打开失败不报「台账损坏」，保留原始原因', async () => {
  const dir = tempDir()
  const file = join(dir, 'plain-file')
  writeFileSync(file, 'x')
  await assert.rejects(
    () => openLedger(join(file, 'state')),
    error => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /台账不可用/)
      assert.equal(message.includes('台账损坏'), false)
      assert.match(message, /ENOTDIR|not a directory/i)
      return true
    },
  )
})

test('落盘范围仅限传入目录', async () => {
  const dir = tempDir()
  const db = await openLedger(dir)
  createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  db.close()
  const { readdirSync } = await import('node:fs')
  const names = readdirSync(dir).sort()
  assert.ok(names.length > 0)
  assert.ok(names.every(name => name.startsWith('tasks.sqlite')), names.join(','))
  assert.deepEqual(names.filter(name => !name.startsWith('tasks.sqlite')), [])
})

test('tasks 表有 target_dir，旧库自动补列', async () => {
  const dir = tempDir('orch-ledger-')
  const db = await openLedger(dir)
  const cols = rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(cols.includes('target_dir'))
  const task = createTask(db, {
    brief: { title: '任务', goal: '目标', acceptance: ['a'] },
    coordinatorSession: 's-1',
    targetDir: 'C:/work/project',
  })
  assert.equal(task.target_dir, 'C:/work/project')
  db.close()
})

test('旧库缺 target_dir 时自动 ALTER 补列', async () => {
  const dir = tempDir('orch-ledger-old-')
  const { DatabaseSync } = await import('node:sqlite')
  const legacy = new DatabaseSync(join(dir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.close()
  const db = await openLedger(dir)
  const cols = rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(cols.includes('target_dir'))
  db.close()
})

test('access：默认 null（沿用会话策略）、显式 full 落库、坏值归一成 null', async () => {
  const db = await openLedger(tempDir())
  const normal = createTask(db, { brief: { title: '普通', goal: 'g', acceptance: ['a'] }, coordinatorSession: 's-1' })
  assert.equal(normal.access, null)
  const full = createTask(db, {
    brief: { title: '完整访问', goal: 'g', acceptance: ['a'] }, coordinatorSession: 's-1', access: 'full',
  })
  assert.equal(full.access, 'full')
  assert.equal(getTask(db, full.id).access, 'full')
  // 手改/旧版写入的其它值一律按默认处理（读取侧不信任库里的自由文本）。
  db.prepare("UPDATE tasks SET access = 'workspace-write' WHERE id = ?").run(full.id)
  assert.equal(getTask(db, full.id).access, null)
  db.close()
})

test('access：旧库自动补列，历史行按默认（null）', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const legacyDir = tempDir('orch-ledger-access-legacy-')
  const legacy = new DatabaseSync(join(legacyDir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.prepare(`INSERT INTO tasks (id, title, goal, brief_json, status, coordinator_session, created_at, updated_at, last_event_at)
    VALUES ('t-old', '旧任务', 'g', '{}', 'done', 's-1', 1, 1, 1)`).run()
  legacy.close()
  const migrated = await openLedger(legacyDir)
  const cols = rowsOf<{ name: string }>(migrated.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(cols.includes('access'))
  assert.equal(getTask(migrated, 't-old').access, null)
  migrated.close()
})

test('read_only：默认 false、显式 true 落库、旧库自动补列', async () => {
  const db = await openLedger(tempDir())
  const normal = createTask(db, { brief: { title: '普通', goal: 'g', acceptance: ['a'] }, coordinatorSession: 's-1' })
  assert.equal(normal.read_only, false)
  const readOnly = createTask(db, { brief: { title: '只读', goal: 'g', acceptance: ['a'] }, coordinatorSession: 's-1', readOnly: true })
  assert.equal(readOnly.read_only, true)
  assert.equal(getTask(db, readOnly.id).read_only, true)
  db.close()

  const { DatabaseSync } = await import('node:sqlite')
  const legacyDir = tempDir('orch-ledger-ro-legacy-')
  const legacy = new DatabaseSync(join(legacyDir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.prepare(`INSERT INTO tasks (id, title, goal, brief_json, status, coordinator_session, created_at, updated_at, last_event_at)
    VALUES ('t-old', '旧任务', 'g', '{}', 'done', 's-1', 1, 1, 1)`).run()
  legacy.close()
  const migrated = await openLedger(legacyDir)
  const cols = rowsOf<{ name: string }>(migrated.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(cols.includes('read_only'))
  assert.equal(getTask(migrated, 't-old').read_only, false)
  migrated.close()
})

test('main_session_id 读写', async () => {
  const db = await openLedger(tempDir())
  assert.equal(getMainSessionId(db), undefined)
  setMainSessionId(db, 'session-main')
  assert.equal(getMainSessionId(db), 'session-main')
  db.close()
})

test('多协调者名单：读侧三级回落、写侧同步 main_session_id、加入/删除与上限', async () => {
  const db = await openLedger(tempDir())
  // 1) 两个键都不存在 → 空名单（未绑定）
  assert.deepEqual(getCoordinatorIds(db), [])

  // 2) 存量单协调者：只有 main_session_id → 回落成单元素名单（读路径不写库）
  setMainSessionId(db, 's-old')
  assert.deepEqual(getCoordinatorIds(db), ['s-old'])
  assert.equal(getSetting(db, 'main_session_ids'), undefined, '读路径不写库')

  // 3) 配置覆盖（运维通道）优先，且不落库
  assert.deepEqual(getCoordinatorIds(db, 's-pinned'), ['s-pinned'])
  assert.deepEqual(getCoordinatorIds(db, '   '), ['s-old'], '空白覆盖不生效')

  // 4) 写名单：同步 main_session_id = 首位
  assert.deepEqual(setCoordinatorIds(db, ['s-b', 's-a', 's-b']), ['s-b', 's-a'], '去重保序')
  assert.equal(getSetting(db, 'main_session_ids'), '["s-b","s-a"]')
  assert.equal(getMainSessionId(db), 's-b')
  assert.deepEqual(getCoordinatorIds(db), ['s-b', 's-a'])

  // 5) 加入：新成员前插为主；已在名单只提升；满 4 个后拒绝新增（不写库）
  const added = addCoordinatorId(db, 's-c')
  assert.equal(added.added, true)
  assert.deepEqual(added.ids, ['s-c', 's-b', 's-a'])
  assert.equal(getMainSessionId(db), 's-c')
  const promoted = addCoordinatorId(db, 's-a')
  assert.equal(promoted.promoted, true)
  assert.deepEqual(promoted.ids, ['s-a', 's-c', 's-b'])
  addCoordinatorId(db, 's-d')
  const full = addCoordinatorId(db, 's-e')
  assert.equal(full.limitReached, true)
  assert.deepEqual(getCoordinatorIds(db), ['s-d', 's-a', 's-c', 's-b'], '满员时名单原样不动')

  // 6) 删除：删首位下一位升主；删光两个键都清
  const dropped = removeCoordinatorId(db, 's-d')
  assert.equal(dropped.dropped, true)
  assert.equal(dropped.primaryChanged, true)
  assert.equal(getMainSessionId(db), 's-a')
  const missing = removeCoordinatorId(db, 's-zz')
  assert.equal(missing.dropped, false)
  for (const id of ['s-a', 's-c', 's-b']) removeCoordinatorId(db, id)
  assert.deepEqual(getCoordinatorIds(db), [])
  assert.equal(getMainSessionId(db), undefined, '空名单清掉镜像键')
  db.close()
})


test('tasks 表有 artifacts_json，旧库自动补列，旧行按空数组', async () => {
  const dir = tempDir('orch-ledger-art-')
  const db = await openLedger(dir)
  const cols = rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(cols.includes('artifacts_json'))
  const task = createTask(db, { brief: { title: '任务', goal: '目标', acceptance: ['a'] }, coordinatorSession: 's-1' })
  assert.deepEqual(task.artifacts, [])
  db.close()

  const { DatabaseSync } = await import('node:sqlite')
  const legacyDir = tempDir('orch-ledger-art-legacy-')
  const legacy = new DatabaseSync(join(legacyDir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, target_dir TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.prepare('INSERT INTO tasks (id,title,goal,brief_json,status,coordinator_session,created_at,updated_at,last_event_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('t-old', 'old', 'g', '{}', 'done', 's-1', 1, 1, 1)
  legacy.close()
  const reopened = await openLedger(legacyDir)
  const old = getTask(reopened, 't-old')
  assert.deepEqual(old.artifacts, [])
  const legacyCols = rowsOf<{ name: string }>(reopened.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(legacyCols.includes('artifacts_json'))
  reopened.close()
})

test('setTaskArtifacts 落库并可读回，不改状态', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '带产物' }), coordinatorSession: 's-1' })
  const artifacts = [
    { path: 'C:/work/report.md', label: '报告', exists: true },
    { path: 'C:/work/missing.txt', label: '', exists: false },
  ]
  const updated = setTaskArtifacts(db, task.id, artifacts)
  assert.deepEqual(updated.artifacts, artifacts)
  assert.equal(updated.status, task.status)
  assert.deepEqual(getTask(db, task.id).artifacts, artifacts)
  db.close()
})

test('setTaskArtifacts 累积合并：不同路径保留，同路径后报覆盖，总数有上限', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '累积' }), coordinatorSession: 's-1' })
  setTaskArtifacts(db, task.id, [{ path: 'C:/a.md', label: 'A', exists: true }])
  setTaskArtifacts(db, task.id, [{ path: 'C:/b.md', label: 'B', exists: true }, { path: 'C:/a.md', label: 'A2', exists: true }])
  const saved = getTask(db, task.id).artifacts
  assert.deepEqual(saved.map(item => item.path), ['C:/a.md', 'C:/b.md'])
  assert.equal(saved[0].label, 'A2')
  const many = Array.from({ length: 60 }, (_, index) => ({ path: `C:/x-${index}.txt`, label: '', exists: true }))
  setTaskArtifacts(db, task.id, many)
  assert.equal(getTask(db, task.id).artifacts.length, 50)
  db.close()
})

test('P1 字段：依赖/分组/写域/优先级落库，waiting_dep 算活跃，队列按优先级排', async () => {
  const db = await openLedger(tempDir())
  const low = createTask(db, {
    brief: sampleBrief({ title: '低' }), coordinatorSession: 's-1', priority: 1,
    dependsOn: ['t-a'], groupId: 'G', writeScopes: ['src'],
  })
  const high = createTask(db, {
    brief: sampleBrief({ title: '高' }), coordinatorSession: 's-1', priority: 9,
    status: 'waiting_dep',
  })
  assert.deepEqual(low.depends_on, ['t-a'])
  assert.equal(low.group_id, 'G')
  assert.deepEqual(low.write_scopes, ['src'])
  assert.equal(low.priority, 1)
  assert.equal(high.status, 'waiting_dep')
  assert.deepEqual(listTasks(db, { active: true }).map(task => task.id).sort(), [low.id, high.id].sort())
  assert.deepEqual(listHistoryTasks(db).map(task => task.id), [])
  assert.equal(countPending(db), 2)
  assert.deepEqual(listPendingQueue(db).map(task => task.priority), [1])
  db.close()
})

test('artifacts_json 损坏或非数组时读回空数组', async () => {  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '坏数据' }), coordinatorSession: 's-1' })
  db.prepare('UPDATE tasks SET artifacts_json = ? WHERE id = ?').run('not-json', task.id)
  assert.deepEqual(getTask(db, task.id).artifacts, [])
  db.prepare('UPDATE tasks SET artifacts_json = ? WHERE id = ?').run('{"a":1}', task.id)
  assert.deepEqual(getTask(db, task.id).artifacts, [])
  db.close()
})

test('JSON 列的形状边界：元素不是对象/不是字符串时按既有回退，读路径不抛错', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '形状边界' }), coordinatorSession: 's-1' })
  // 产物清单：数组本身合法但元素不是对象 → 整列当空（消费方按 TaskArtifact 读，不能让标量混进来）。
  db.prepare('UPDATE tasks SET artifacts_json = ? WHERE id = ?').run(JSON.stringify([{ path: 'a' }, 5, 'x']), task.id)
  assert.deepEqual(getTask(db, task.id).artifacts, [])
  db.prepare('UPDATE tasks SET artifacts_json = ? WHERE id = ?').run(JSON.stringify([{ path: 'a' }, { path: 'b' }]), task.id)
  assert.deepEqual(getTask(db, task.id).artifacts.map(item => item.path), ['a', 'b'])
  // 字符串数组列：夹带的非字符串/空串逐项过滤（历史口径，不整列丢弃）。
  db.prepare('UPDATE tasks SET depends_json = ? WHERE id = ?').run(JSON.stringify(['x', '', 2, 'y']), task.id)
  assert.deepEqual(getTask(db, task.id).depends_on, ['x', 'y'])
  db.close()
})

test('delivery_pending_json / artifact_stage_json：坏 JSON 与形状不符按没有，读路径不抛错', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '坏镜像' }), coordinatorSession: 's-1' })
  // 坏 JSON：旧实现在这里直接 JSON.parse 抛错；交付判定/面板读取必须回落 null。
  db.prepare('UPDATE tasks SET delivery_pending_json = ?, artifact_stage_json = ? WHERE id = ?')
    .run('not-json', '{bad', task.id)
  const broken = getTask(db, task.id)
  assert.equal(broken.delivery_pending, null)
  assert.equal(broken.artifact_stage, null)
  // 非对象 JSON（数组/标量）同样不算记录。
  db.prepare('UPDATE tasks SET delivery_pending_json = ?, artifact_stage_json = ? WHERE id = ?')
    .run('[]', '3', task.id)
  assert.equal(getTask(db, task.id).delivery_pending, null)
  assert.equal(getTask(db, task.id).artifact_stage, null)
  // 合法形状原样读回（未知键保留，字段由读取方收窄）。
  setTaskDeliveryPending(db, task.id, { summary: '等收集', at: 1 })
  setTaskArtifactStage(db, task.id, { mode: 'files', complete: false, extra: true })
  const ok = getTask(db, task.id)
  assert.deepEqual(ok.delivery_pending, { summary: '等收集', at: 1 })
  assert.equal(ok.artifact_stage?.mode, 'files')
  assert.equal(ok.artifact_stage?.complete, false)
  assert.equal(rowOf<{ extra: boolean }>(ok.artifact_stage).extra, true)
  db.close()
})

test('B1 last_message_json：旧库自动补列、坏 JSON 当没有、同正文回落幂等', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const legacyDir = tempDir('orch-ledger-lm-legacy-')
  const legacy = new DatabaseSync(join(legacyDir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.prepare('INSERT INTO tasks (id,title,goal,brief_json,status,coordinator_session,created_at,updated_at,last_event_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('t-old', 'old', 'g', '{}', 'done', 's-1', 1, 1, 1)
  legacy.close()
  const db = await openLedger(legacyDir)
  assert.ok(rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name).includes('last_message_json'))
  assert.equal(getTask(db, 't-old').last_message, null)
  db.prepare('UPDATE tasks SET last_message_json = ? WHERE id = ?').run('not-json', 't-old')
  assert.equal(getTask(db, 't-old').last_message, null)

  const task = createTask(db, { brief: sampleBrief({ title: '带返回' }), coordinatorSession: 's-1' })
  const record = { at: 1, stopReason: 'completed', source: 'lifecycle', bytes: 6, chars: 2, digest: 'abc123', summary: '正文', stored: 'inline', text: '正文' }
  const first = setTaskLastMessage(db, task.id, record)
  assert.equal(first.last_message!.text, '正文')
  const firstUpdatedAt = first.updated_at
  // 同 digest 再写：幂等，不动 updated_at
  const again = setTaskLastMessage(db, task.id, { ...record, at: 999 })
  assert.equal(again.last_message!.at, 1)
  assert.equal(again.updated_at, firstUpdatedAt)
  // digest 变了才覆盖
  const replaced = setTaskLastMessage(db, task.id, { ...record, digest: 'def456', text: '新正文', summary: '新正文' })
  assert.equal(replaced.last_message!.text, '新正文')
  assert.equal(replaced.last_message!.digest, 'def456')
  // 空记录不覆盖
  assert.equal(setTaskLastMessage(db, task.id, null).last_message!.text, '新正文')
  db.close()
})

test('last_failure_json：结构化快照只写镜像列、坏 JSON 当没有、旧库自动补列', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const legacyDir = tempDir('orch-ledger-lf-legacy-')
  const legacy = new DatabaseSync(join(legacyDir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.prepare('INSERT INTO tasks (id,title,goal,brief_json,status,coordinator_session,created_at,updated_at,last_event_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('t-old', 'old', 'g', '{}', 'done', 's-1', 1, 1, 1)
  legacy.close()
  const db = await openLedger(legacyDir)
  assert.ok(rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name).includes('last_failure_json'))
  assert.equal(getTask(db, 't-old').last_failure, null)

  const task = createTask(db, { brief: sampleBrief({ title: '失败快照' }), coordinatorSession: 's-1' })
  const before = getTask(db, task.id)
  const after = setTaskLastFailure(db, task.id, {
    kind: 'denied',
    tool: 'pwsh',
    code: 'COMMAND_PERMISSION_DENIED',
    category: 'git_index_write_denied',
    retryable: false,
    action: 'inspect_acl_or_sandbox',
    head: "git : fatal: Unable to create 'C:/Users/72489/x/.git/index.lock': Permission denied",
    exitCode: 0,
  })
  const failure = rowOf<{
    kind: string; tool: string; category: string; exit_code: number; retryable: boolean; observed_at: number; head: string
  }>(after.last_failure)
  assert.equal(failure.kind, 'denied')
  assert.equal(failure.tool, 'pwsh')
  assert.equal(failure.category, 'git_index_write_denied')
  assert.equal(failure.exit_code, 0)
  assert.equal(failure.retryable, false)
  assert.equal(typeof failure.observed_at, 'number')
  assert.equal(failure.head.includes('72489'), false, '落库也要脱敏家目录')
  // 观测字段不能伪造任务活跃时间或状态。
  assert.equal(after.status, before.status)
  assert.equal(after.updated_at, before.updated_at)
  assert.equal(after.last_event_at, before.last_event_at)

  assert.doesNotThrow(() => setTaskLastFailure(db, task.id, {}))
  assert.equal(rowOf<{ category: string }>(getTask(db, task.id).last_failure).category, 'git_index_write_denied', '不可用结构不能覆盖已有快照')
  db.prepare('UPDATE tasks SET last_failure_json = ? WHERE id = ?').run('not-json', task.id)
  assert.equal(getTask(db, task.id).last_failure, null)
  db.prepare('UPDATE tasks SET last_failure_json = ? WHERE id = ?').run('{"retryable":true}', task.id)
  assert.equal(getTask(db, task.id).last_failure, null)
  db.close()
})

test('setMessageDelivery 只改 meta_json，不新增消息行', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief(), coordinatorSession: 's-1' })
  const seq = addMessage(db, task.id, { kind: 'followup', rendered: '继续', meta: { delivery: 'pending' } })
  const before = rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n
  assert.equal(setMessageDelivery(db, task.id, seq, 'delivered'), true)
  const row = rowOf<{ meta_json: string }>(db.prepare('SELECT meta_json FROM messages WHERE task_id = ? AND seq = ?').get(task.id, seq))
  assert.equal(JSON.parse(row.meta_json).delivery, 'delivered')
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ?').get(task.id)).n, before)
  // 保留已有 meta 字段：只覆盖 delivery 和传入的补充字段。
  setMessageDelivery(db, task.id, seq, 'failed', { error: 'boom' })
  const merged = JSON.parse(rowOf<{ meta_json: string }>(db.prepare('SELECT meta_json FROM messages WHERE task_id = ? AND seq = ?').get(task.id, seq)).meta_json)
  assert.deepEqual(merged, { delivery: 'failed', error: 'boom' })
  // 不存在的 seq / 非法状态：返回 false 或抛错，不静默写坏库。
  assert.equal(setMessageDelivery(db, task.id, 999, 'delivered'), false)
  assert.throws(() => setMessageDeliveryLoose(db, task.id, seq, 'weird'), /未知投递状态/)
  db.close()
})

test('M1 迁移：旧 kind=task-done 迁到 task-log 并重算 hash，重复打开幂等', async () => {
  const dir = tempDir()
  const db = await openLedger(dir)
  // 模拟旧版本写入的行（kind='task-done'，hash 按旧公式）。
  db.prepare(`INSERT INTO memories (id, project_key, kind, text, hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run('m-legacy', 'c:/work/legacy', 'task-done', '任务「旧版」完成：改用 cookie', 'legacy-hash', Date.now())
  db.close()

  const migrated = await openLedger(dir)
  const row = rowOf<{ kind: string; hash: string }>(migrated.prepare("SELECT kind, hash FROM memories WHERE id = 'm-legacy'").get())
  assert.equal(row.kind, 'task-log')
  assert.notEqual(row.hash, 'legacy-hash')
  migrated.close()

  // 再打开一次：不重复迁移、不新增行、hash 稳定。
  const again = await openLedger(dir)
  const rows = rowsOf<{ kind: string; hash: string }>(again.prepare("SELECT kind, hash FROM memories WHERE id = 'm-legacy'").all())
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'task-log')
  assert.equal(rows[0].hash, row.hash)
  assert.equal(rowOf<{ n: number }>(again.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'task-done'").get()).n, 0)
  again.close()
})

test('记忆生命周期迁移：旧库补 6 列 + status 索引，重复打开幂等，存量行默认 active/无过期/未截断', async () => {
  const dir = tempDir()
  // 手写「升级前」的 memories 表（没有生命周期列），插一行存量数据。
  const legacy = new DatabaseSync(join(dir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE memories (
    id TEXT PRIMARY KEY, project_key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    source_task_id TEXT, source_session_id TEXT, source TEXT, hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, last_used_at INTEGER, use_count INTEGER NOT NULL DEFAULT 0)`)
  legacy.prepare('INSERT INTO memories (id, project_key, kind, text, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('m-old1', 'c:/work/old', 'lesson', '结论：0.35.1 已完整发布', 'hash-old1', Date.now())
  legacy.close()

  const db = await openLedger(dir)
  const columns = rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(memories)').all()).map(row => row.name)
  for (const column of ['status', 'expires_at', 'last_confirmed_at', 'superseded_by', 'truncated', 'invalid_reason']) {
    assert.equal(columns.includes(column), true, `旧库必须补出 ${column} 列`)
  }
  const row = rowOf<{ status: string; expires_at: number | null; truncated: number; superseded_by: string | null; invalid_reason: string | null }>(db.prepare("SELECT status, expires_at, truncated, superseded_by, invalid_reason FROM memories WHERE id = 'm-old1'").get())
  assert.equal(row.status, 'active')
  assert.equal(row.expires_at, null)
  assert.equal(Number(row.truncated), 0)
  assert.equal(row.superseded_by, null)
  assert.equal(row.invalid_reason, null)
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_status'").get(),
    '补列后必须建 idx_memories_status（旧库上先建会抛）')
  db.close()

  // 第二次打开：不抛、列不重复、存量行值不变（迁移幂等）。
  const again = await openLedger(dir)
  const columnsAgain = rowsOf<{ name: string }>(again.prepare('PRAGMA table_info(memories)').all()).map(item => item.name)
  assert.equal(columnsAgain.length, columns.length)
  const rowAgain = rowOf<{ status: string; expires_at: number | null }>(again.prepare("SELECT status, expires_at FROM memories WHERE id = 'm-old1'").get())
  assert.equal(rowAgain.status, 'active')
  assert.equal(rowAgain.expires_at, null)
  again.close()
})

test('deleteTask：删任务行并级联 messages/notifications，返回删除计数；不存在返回 undefined', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '待删' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  markDone(db, task.id)
  addMessage(db, task.id, { kind: 'brief', rendered: '简报' })
  addMessage(db, task.id, { kind: 'report', rendered: '结果' })
  addNotification(db, { taskId: task.id, level: 'info' })
  addNotification(db, { taskId: task.id, level: 'warn' })
  const removed = deleteTask(db, task.id)!
  assert.equal(removed.task.id, task.id)
  assert.deepEqual(removed.deleted, { messages: 2, notifications: 2 })
  assert.equal(getTask(db, task.id), undefined)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages').get()).n, 0)
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM notifications').get()).n, 0)
  // 幂等：再删一次返回 undefined，不抛错。
  assert.equal(deleteTask(db, task.id), undefined)
  db.close()
})

test('P2-1 验收记录：acceptance_json 列、旧库自动补列、坏 JSON 当没有', async () => {
  const dir = tempDir()
  const db = await openLedger(dir)
  const cols = rowsOf<{ name: string }>(db.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(cols.includes('acceptance_json'))
  const task = createTask(db, { brief: sampleBrief({ title: '验收' }), coordinatorSession: 's-1' })
  assert.equal(task.acceptance, null, '没跑过验收就是 null')

  const record = {
    spec: [{ name: 'c1', command: ['node', '--test'], timeoutMs: 120000, skipIfMissing: false }],
    ranAt: 1_700_000_000_000,
    cwd: 'C:/work',
    ok: false,
    total: 1,
    passed: 0,
    skipped: 0,
    failed: 1,
    results: [{
      name: 'c1', command: 'node --test', argv: ['node', '--test'], exitCode: 1, signal: null,
      timedOut: false, skipped: false, missing: false, truncated: true, durationMs: 42,
      outputTail: 'FAIL', error: null, ok: false,
    }],
  }
  const saved = setTaskAcceptance(db, task.id, record)
  const acceptance = rowOf<{ ok: boolean; results: Array<{ exitCode: number; truncated: boolean }> }>(saved.acceptance)
  assert.equal(acceptance.ok, false)
  assert.equal(acceptance.results[0].exitCode, 1)
  assert.equal(acceptance.results[0].truncated, true)
  assert.equal(rowOf<{ cwd: string }>(getTask(db, task.id).acceptance).cwd, 'C:/work')

  // 手改坏 JSON / 缺 results：读取侧当「没跑过」，不让面板与 task_status 崩。
  db.prepare("UPDATE tasks SET acceptance_json = '{bad' WHERE id = ?").run(task.id)
  assert.equal(getTask(db, task.id).acceptance, null)
  db.prepare('UPDATE tasks SET acceptance_json = ? WHERE id = ?').run(JSON.stringify({ ok: true }), task.id)
  assert.equal(getTask(db, task.id).acceptance, null)
  db.close()

  // 旧库补列 + 存量行 NULL → null。
  const { DatabaseSync } = await import('node:sqlite')
  const legacyDir = tempDir()
  const legacy = new DatabaseSync(join(legacyDir, 'tasks.sqlite'))
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
    status TEXT NOT NULL, session_id TEXT, target TEXT, coordinator_session TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER)`)
  legacy.prepare('INSERT INTO tasks (id,title,goal,brief_json,status,coordinator_session,created_at,updated_at,last_event_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('t-old', 'old', 'g', '{}', 'done', 's-1', 1, 1, 1)
  legacy.close()
  const migrated = await openLedger(legacyDir)
  const legacyCols = rowsOf<{ name: string }>(migrated.prepare('PRAGMA table_info(tasks)').all()).map(row => row.name)
  assert.ok(legacyCols.includes('acceptance_json'))
  assert.equal(getTask(migrated, 't-old').acceptance, null)
  migrated.close()
})

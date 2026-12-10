import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import {
  openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, setTaskDeliveryPending, transition as transitionUnchecked,
} from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { reconcileOrphans, createStartupReconciler, reconcileSummary } from '../../src/reconcile.ts'
import type { ReconcileOrphansResult } from '../../src/reconcile.ts'
import { createDispatcher } from '../../src/dispatch.ts'
import type { SubagentsService } from '../../src/dispatch/parent.ts'
import { createAutoResumer } from '../../src/auto-resume.ts'
import { tempDir, sampleBrief, markDone, waitUntil } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

/** `.find()`/`.get()` 的结果断言存在（测试里「查不到」本身就是失败）。 */
const foundOf = <T>(value: T | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** 跑过的那支（有扫描载荷）；跳过两支由 `skippedOf` 断言原因。 */
const ranOf = (result: ReconcileOrphansResult): Extract<ReconcileOrphansResult, { count: number }> => {
  assert.equal('skipped' in result, false, '期望对账真的跑过（不是跳过）')
  return result as Extract<ReconcileOrphansResult, { count: number }>
}
const skippedOf = (result: ReconcileOrphansResult): 'nothing-active' | 'no-coordinator' | undefined =>
  'skipped' in result ? result.skipped : undefined

const setup = async (): Promise<{ db: DatabaseSync; running: (title: string, sessionId: string, coordinatorSession?: string) => Task }> => {
  const db = await openLedger(tempDir())
  const running = (title: string, sessionId: string, coordinatorSession = 's-1'): Task => {
    const task = createTask(db, { brief: sampleBrief({ title }), coordinatorSession })
    transition(db, task.id, 'running', { sessionId, target: sessionId })
    return task
  }
  return { db, running }
}

test('catalog 里查不到 → orphaned；live 的 running 保持；waiting 查不到也 orphaned', async () => {
  const { db, running } = await setup()
  const alive = running('活着', 'c-1')
  const gone = running('丢了', 'c-2')
  const waiting = running('等用户', 'c-3')
  transition(db, waiting.id, 'waiting_user')
  const dispatcher = { catalog: async () => [{ id: 'c-1', mode: 'continuable', label: 'x', activity: 'inactive' }] }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorSessionId: 's-1', isLive: id => id === 'c-1',
  })
  assert.deepEqual(new Set(ranOf(result).ids), new Set([gone.id, waiting.id]))
  assert.equal(getTask(db, alive.id).status, 'running')
  assert.equal(getTask(db, gone.id).status, 'orphaned')
  assert.equal(getTask(db, waiting.id).status, 'orphaned')
  db.close()
})

test('running 不 live：catalog 有也标 orphaned；waiting 不 live 保持（可冷恢复）', async () => {
  const { db, running } = await setup()
  const ghost = running('幽灵', 'c-1')
  const waiting = running('等授权', 'c-2')
  transition(db, waiting.id, 'waiting_auth')
  const dispatcher = { catalog: async () => [
    { id: 'c-1', mode: 'continuable', label: 'x', activity: 'inactive' },
    { id: 'c-2', mode: 'continuable', label: 'y', activity: 'inactive' },
  ] }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorSessionId: 's-1', isLive: () => false,
  })
  assert.deepEqual(ranOf(result).ids, [ghost.id])
  assert.equal(getTask(db, ghost.id).status, 'orphaned')
  assert.match(String(getTask(db, ghost.id).error), /没有在运行的回合/)
  assert.equal(getTask(db, waiting.id).status, 'waiting_auth')
  db.close()
})

test('catalog 读取失败：只 warn，不把 live 的 running 和 waiting 判死', async () => {
  const { db, running } = await setup()
  const task = running('任务', 'c-1')
  const waiting = running('等用户', 'c-2')
  transition(db, waiting.id, 'waiting_user')
  const warnings: string[] = []
  const dispatcher = { catalog: async () => { throw new Error('catalog 挂了') } }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorSessionId: 's-1', isLive: () => true, onWarn: message => warnings.push(message),
  })
  assert.equal(ranOf(result).count, 0)
  assert.match(warnings[0], /目录读取失败/)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.equal(getTask(db, waiting.id).status, 'waiting_user')
  db.close()
})

test('dispatcher.catalog 抛错（派发后端不可用口径）：走不可用分支，running 不被误标 orphaned', async () => {
  const { db, running } = await setup()
  const task = running('任务', 'c-1')
  const warnings: string[] = []
  // 没有 subagents 服务时派发器仍能构造，catalog 抛可读错误。
  const dispatcher = createDispatcher({
    subagents: {} as SubagentsService,
    getAgent: () => ({ id: 's-1' }),
    onWarn: message => warnings.push(message),
  })
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorSessionId: 's-1', isLive: () => true, onWarn: message => warnings.push(message),
  })
  assert.equal(ranOf(result).count, 0)
  assert.equal(getTask(db, task.id).status, 'running')
  assert.ok(warnings.some(message => /目录读取失败/.test(message)))
  db.close()
})

test('未绑定协调者：跳过对账', async () => {
  const { db, running } = await setup()
  const task = running('任务', 'c-1')
  const dispatcher = { catalog: async () => [] }
  const result = await reconcileOrphans({ db, dispatcher, coordinatorSessionId: undefined })
  assert.equal(skippedOf(result), 'no-coordinator')
  assert.equal(getTask(db, task.id).status, 'running')
  db.close()
})

test('0.36.0 多协调者：各协调者名下的子会话只拿自己那份目录判定，副协调者派出的不误判 orphaned', async () => {
  const { db, running } = await setup()
  const byMain = running('主派', 'c-main', 's-main')
  const bySide = running('副派', 'c-side', 's-side')
  const gone = running('真丢了', 'c-gone', 's-main')
  for (const task of [byMain, bySide, gone]) transition(db, task.id, 'waiting_user')
  const catalogs: Record<string, Array<{ id: string }> | undefined> = { 's-main': [{ id: 'c-main' }], 's-side': [{ id: 'c-side' }] }
  const dispatcher = {
    catalog: async (id: string) => {
      if (catalogs[id] === undefined) throw new Error(`unknown ${id}`)
      return catalogs[id]
    },
  }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorIds: ['s-main', 's-side', 's-dead'], isLive: () => true,
  })
  assert.deepEqual(ranOf(result).ids, [gone.id], '只把自己那份目录里也没有的标 orphaned')
  assert.equal(getTask(db, byMain.id).status, 'waiting_user')
  assert.equal(getTask(db, bySide.id).status, 'waiting_user')
  assert.equal(getTask(db, gone.id).status, 'orphaned')
  db.close()
})

test('0.36.0 多协调者：单个协调者目录读不到只降级这一份，它名下的任务保持现状', async () => {
  const { db, running } = await setup()
  const bySide = running('副派', 'c-side', 's-side')
  transition(db, bySide.id, 'waiting_user')
  const warnings: string[] = []
  const dispatcher = {
    catalog: async (id: string) => {
      if (id === 's-main') throw new Error('目录挂了')
      return [{ id: 'c-side' }]
    },
  }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorIds: ['s-main', 's-side'], isLive: () => true, onWarn: message => warnings.push(message),
  })
  assert.deepEqual(ranOf(result).ids, [])
  assert.equal(getTask(db, bySide.id).status, 'waiting_user')
  assert.ok(warnings.some(message => /继续按其余协调者对账/.test(message)))
  db.close()
})

test('0.36.0 多协调者：目录判定按任务自己的协调者归属——owner 目录读不到 / owner 已移出名单都不判丢失', async () => {
  const { db, running } = await setup()
  const unreadableOwner = running('副协调者目录读不到', 'c-side', 's-side')
  transition(db, unreadableOwner.id, 'waiting_user')
  const removedOwner = running('创建者已移出名单', 'c-removed', 's-removed')
  transition(db, removedOwner.id, 'waiting_user')
  const reallyGone = running('自己那份目录里查不到', 'c-missing', 's-main')
  transition(db, reallyGone.id, 'waiting_user')
  const dispatcher = {
    catalog: async (id: string) => {
      if (id === 's-side') throw new Error('目录挂了')
      return []
    },
  }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorIds: ['s-main', 's-side'], isLive: () => true,
  })
  assert.deepEqual(ranOf(result).ids, [reallyGone.id], '只有「自己那份目录可读且查不到」的任务才算会话丢失')
  assert.equal(getTask(db, unreadableOwner.id).status, 'waiting_user')
  assert.equal(getTask(db, removedOwner.id).status, 'waiting_user')
  assert.equal(getTask(db, reallyGone.id).status, 'orphaned')
  db.close()
})

test('live 的 running 只信活跃性：目录里查不到也不假续跑、不标 orphaned', async () => {
  const { db, running } = await setup()
  const live = running('活着', 'c-live')
  const resumeCalls = []
  const result = await reconcileOrphans({
    db,
    dispatcher: { catalog: async () => [] },
    coordinatorSessionId: 's-1',
    isLive: () => true,
    autoResume: input => {
      resumeCalls.push(input)
      return { handled: true, action: 'auto-resumed', task: input.task }
    },
  })
  assert.deepEqual(ranOf(result).ids, [])
  assert.equal(resumeCalls.length, 0, 'live 的 running 不触发续跑')
  assert.equal(getTask(db, live.id).status, 'running')
  db.close()
})

test('已交付待收集（delivery_pending）不参与对账：保持 running，交给启动补收集按已交付结算', async () => {
  const { db, running } = await setup()
  const collecting = running('交付已落库', 'c-collect')
  setTaskDeliveryPending(db, collecting.id, {
    summary: '子会话自述：已按验收完成', eventSeq: 1, changedFiles: [], artifacts: [], frozen: false,
  })
  const result = await reconcileOrphans({
    db, dispatcher: { catalog: async () => [] }, coordinatorSessionId: 's-1', isLive: () => false,
  })
  assert.equal(skippedOf(result), 'nothing-active', '交付自述已落库的任务不标会话丢失')
  assert.equal(getTask(db, collecting.id).status, 'running')
  db.close()
})

test('没有活跃任务时不读 catalog', async () => {
  const { db } = await setup()
  let called = false
  const result = await reconcileOrphans({
    db,
    dispatcher: { catalog: async () => { called = true; return [] } },
    coordinatorSessionId: 's-1',
  })
  assert.equal(skippedOf(result), 'nothing-active')
  assert.equal(called, false)
  db.close()
})

test('S2 仅 running 参与活跃性对账：waiting_dep / waiting_* / 终态都不误标', async () => {
  const { db, running } = await setup()
  const ghost = running('幽灵', 'c-run')
  const waitingUser = running('等用户', 'c-wu')
  transition(db, waitingUser.id, 'waiting_user')
  const waitingAuth = running('等授权', 'c-wa')
  transition(db, waitingAuth.id, 'waiting_auth')
  const finished = running('已完成', 'c-done')
  markDone(db, finished.id)
  // waiting_dep 还没有子会话；这里强行塞一个 session_id 的异常行，确认对账完全绕开它。
  const waitingDep = createTask(db, { brief: sampleBrief({ title: '等前置' }), coordinatorSession: 's-1' })
  db.prepare('UPDATE tasks SET status = ?, session_id = ? WHERE id = ?').run('waiting_dep', 'c-dep', waitingDep.id)
  const dispatcher = { catalog: async () => [
    { id: 'c-wu', mode: 'continuable' },
    { id: 'c-wa', mode: 'continuable' },
    { id: 'c-done', mode: 'continuable' },
  ] }
  const result = await reconcileOrphans({
    db, dispatcher, coordinatorSessionId: 's-1', isLive: () => false, // 全部不 live
  })
  assert.deepEqual(ranOf(result).ids, [ghost.id])
  assert.equal(ranOf(result).tasks.length, 1)
  assert.equal(ranOf(result).tasks[0].id, ghost.id)
  assert.equal(getTask(db, ghost.id).status, 'orphaned')
  assert.equal(getTask(db, ghost.id).error, '进程重启后子会话没有在运行的回合（可重建）')
  for (const task of [waitingUser, waitingAuth, finished, waitingDep]) {
    assert.notEqual(getTask(db, task.id).status, 'orphaned', `${task.id} 不应被标 orphaned`)
  }
  assert.equal(getTask(db, waitingUser.id).status, 'waiting_user')
  assert.equal(getTask(db, waitingAuth.id).status, 'waiting_auth')
  assert.equal(getTask(db, finished.id).status, 'done')
  assert.equal(getTask(db, waitingDep.id).status, 'waiting_dep')
  db.close()
})

test('S2 重复启动幂等：第二次对账不重复标记、不改死因', async () => {
  const { db, running } = await setup()
  const ghost = running('幽灵', 'c-1')
  const dispatcher = { catalog: async () => [] }
  const first = await reconcileOrphans({ db, dispatcher, coordinatorSessionId: 's-1', isLive: () => false })
  assert.equal(ranOf(first).count, 1)
  const marked = getTask(db, ghost.id)
  assert.equal(marked.status, 'orphaned')
  const firstError = marked.error
  const second = await reconcileOrphans({ db, dispatcher, coordinatorSessionId: 's-1', isLive: () => false })
  assert.equal(skippedOf(second), 'nothing-active')
  assert.equal(getTask(db, ghost.id).status, 'orphaned')
  assert.equal(getTask(db, ghost.id).error, firstError)
  db.close()
})

test('S2 孤儿收口：标记 orphaned 后清 goal、强清写占位、按档位清检出', async () => {
  const { db, running } = await setup()
  const ghost = running('幽灵', 'c-1')
  const goals: string[] = []
  const holds: string[] = []
  const cleaned: string[] = []
  const reconciler = createStartupReconciler({
    db,
    dispatcher: { catalog: async () => [] },
    isLive: () => false,
    notifier: { summary: async () => ({ delivered: true }) },
    onOrphaned: task => goals.push(task.id ?? ''),
    releaseWriteHold: id => holds.push(id ?? ''),
    cleanupWorktree: task => cleaned.push(task.id ?? ''),
  })
  const result = await reconciler.reconcile({ coordinatorSessionId: 's-1' })
  assert.equal(ranOf(result).count, 1)
  assert.equal(getTask(db, ghost.id).status, 'orphaned')
  assert.deepEqual(goals, [ghost.id], 'orphaned 是终态，平台 goal 要收口')
  assert.deepEqual(holds, [ghost.id], '内存写占位也要放掉')
  assert.deepEqual(cleaned, [ghost.id], '按 worktreeCleanup 档位清检出（默认 off 由 wrapper 自己跳过）')
  db.close()
})

test('S2 汇总通知：一次只发一条，列出本轮全部孤儿任务', async () => {
  const { db, running } = await setup()
  const first = running('甲', 'c-1')
  const second = running('乙', 'c-2')
  const calls: Array<{ items: Array<Record<string, unknown>>; text: string | null }> = []
  const notifier = {
    summary(items: Array<Record<string, unknown>>, text: string | null) {
      calls.push({ items, text })
      return { delivered: true }
    },
  }
  const reconciler = createStartupReconciler({
    db,
    dispatcher: { catalog: async () => [] },
    isLive: () => false,
    notifier,
    labelFor: task => String(recordOf(task).title ?? ''),
  })
  const result = await reconciler.reconcile({ coordinatorSessionId: 's-1' })
  assert.equal(ranOf(result).count, 2)
  assert.equal(recordOf(ranOf(result).summary).delivered, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].items.length, 2)
  assert.deepEqual(calls[0].items.map(item => item.taskId).sort(), [first.id, second.id].sort())
  assert.ok(calls[0].items.every(item => item.status === 'orphaned' && item.system === true))
  assert.match(String(calls[0].text), /启动对账：2 个任务/)
  // 版本 B：汇总只写名称 + 引用（tk-），不写裸编号。
  assert.match(String(calls[0].text), /- 甲（tk-/)
  assert.match(String(calls[0].text), /- 乙（tk-/)
  assert.doesNotMatch(String(calls[0].text), /\bt-[0-9a-z]{8}\b/)
  assert.match(String(calls[0].text), /action: 'retry'/)
  assert.equal(reconciler.pendingCount(), 0)
  db.close()
})

test('S2 汇总被跳过时保留待发，协调者加载后补发一次、不重复', async () => {
  const { db, running } = await setup()
  running('幽灵', 'c-1')
  const calls: Array<string | null> = []
  let deliverable = false
  const notifier = {
    summary(items: Array<Record<string, unknown>>, text: string | null) {
      calls.push(text)
      return deliverable ? { delivered: true } : { skipped: true, reason: '主会话未加载' }
    },
  }
  const reconciler = createStartupReconciler({
    db,
    dispatcher: { catalog: async () => [] },
    isLive: () => false,
    notifier,
  })
  const first = await reconciler.reconcile({ coordinatorSessionId: 's-1' })
  assert.equal(ranOf(first).count, 1)
  assert.equal(recordOf(ranOf(first).summary).delivered, false)
  assert.equal(calls.length, 1)
  assert.equal(reconciler.pendingCount(), 1)

  deliverable = true
  // 第二次对账：任务已不是 running，但上一次的汇总要补发。
  const second = await reconciler.reconcile({ coordinatorSessionId: 's-1' })
  assert.equal(skippedOf(second), 'nothing-active')
  assert.equal(recordOf(second.summary).delivered, true)
  assert.equal(calls.length, 2)
  assert.match(String(calls[1]), /启动对账：1 个任务/)
  assert.equal(reconciler.pendingCount(), 0)

  // 第三次：没有新孤儿也没有待发，不再发。
  const third = await reconciler.reconcile({ coordinatorSessionId: 's-1' })
  assert.equal(skippedOf(third), 'nothing-active')
  assert.equal(calls.length, 2)
  db.close()
})

test('S2 汇总文案：超过上限折叠为「另有 N 个」，空列表返回 null', () => {
  assert.equal(reconcileSummary([]), null)
  const tasks = Array.from({ length: 12 }, (_, index) => ({ id: `t-${index}`, ref: `tk-00000${index % 10}`, title: `任务${index}` }))
  const text = reconcileSummary(tasks, { max: 5, labelFor: task => String(recordOf(task).title ?? '') })
  assert.match(String(text), /启动对账：12 个任务/)
  assert.match(String(text), /- 任务0（tk-000000）/)
  assert.match(String(text), /另有 7 个任务未列出/)
  assert.doesNotMatch(String(text), /- 任务5（tk-/)
  // 零裸编号：摘要里不出现 t-0 / t-5 这类台账编号（引用才是出口值）。
  assert.doesNotMatch(String(text), /\bt-\d+\b/)
  assert.equal(reconcileSummary(undefined), null)
})

// ---- B（链可靠推进）：重启对账也纳入自动续跑 ----

interface ResumeSetupOptions {
  resumeCount?: number
  worktreeState?: string
}

const resumeSetup = async ({ resumeCount = 0, worktreeState }: ResumeSetupOptions = {}) => {
  const db = await openLedger(tempDir())
  const sends: Array<[target: string | null | undefined, message: string]> = []
  const logs: Array<[string, Record<string, unknown> | undefined]> = []
  const pushed: Array<Record<string, unknown>> = []
  const dispatcher = {
    catalog: async () => [],
    async sendReliable(
      target: string | null | undefined,
      message: string,
      _signal?: AbortSignal,
      _targetDir?: string,
      _taskId?: string,
      _readOnly?: boolean,
      _objective?: string,
      _access?: string,
    ) {
      sends.push([target, message])
      return { messageId: 'm-reconcile-1' }
    },
  }
  const autoResumer = createAutoResumer({
    db,
    dispatcher,
    logger: { log: (event: string, fields?: Record<string, unknown>) => logs.push([event, fields]) },
    notifier: { push: (item: Record<string, unknown>) => pushed.push(item) },
    labelFor: task => String(recordOf(task).title ?? ''),
  })
  // 模拟「重启后台账还在 running，子会话已不 live」。
  const task = createTask(db, { brief: sampleBrief({ title: '重启孤儿' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'c-old', target: 'c-old' })
  for (let index = 0; index < resumeCount; index += 1) db.prepare('UPDATE tasks SET resume_count = resume_count + 1 WHERE id = ?').run(task.id)
  if (worktreeState !== undefined) db.prepare('UPDATE tasks SET worktree_state = ? WHERE id = ?').run(worktreeState, task.id)
  const downstream = createTask(db, {
    brief: sampleBrief({ title: '下游' }), coordinatorSession: 's-1', dependsOn: [task.id], status: 'waiting_dep',
  })
  return { db, task: getTask(db, task.id), downstream, dispatcher, sends, logs, pushed, autoResumer }
}

test('B（重启）：模拟重启发现孤儿 → 自动续跑同一会话一次（任务 id 不变、仍 running），下游不连坐', async () => {
  const f = await resumeSetup()
  const result = await reconcileOrphans({
    db: f.db,
    dispatcher: f.dispatcher,
    coordinatorSessionId: 's-1',
    isLive: () => false,
    autoResume: input => f.autoResumer.autoResume(input),
  })
  assert.deepEqual(ranOf(result).ids, [], '自动续跑成立时不再标 orphaned')
  assert.deepEqual(ranOf(result).resumed, [f.task.id])
  // 投递是后台完成的（结算/对账不等它）：等投递落库再断言审计与通知，别靠微任务顺序。
  await waitUntil(() => f.logs.some(([event]) => event === 'task.auto-resume'), { label: '续跑投递完成' })
  const after = getTask(f.db, f.task.id)
  assert.equal(after.id, f.task.id, '任务 id 不变（续跑不是重派）')
  assert.equal(after.status, 'running')
  assert.equal(after.resume_count, 1)
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0][0], 'c-old', '冷恢复的是原会话')
  const logged = foundOf(f.logs.find(([event]) => event === 'task.auto-resume'))
  assert.equal(recordOf(foundOf(logged[1]).detail).trigger, 'reconcile', '审计写明触发来源')
  assert.match(String(f.pushed[0].summary), /重启对账发现子会话已不活跃/)
  assert.equal(getTask(f.db, f.downstream.id).status, 'waiting_dep')
  f.db.close()
})

test('B（重启）：预算已用尽 → 落 waiting_user（不标 orphaned）、下游保持 waiting_dep', async () => {
  const f = await resumeSetup({ resumeCount: 1 })
  const result = await reconcileOrphans({
    db: f.db,
    dispatcher: f.dispatcher,
    coordinatorSessionId: 's-1',
    isLive: () => false,
    autoResume: input => f.autoResumer.autoResume(input),
  })
  assert.deepEqual(ranOf(result).ids, [])
  assert.deepEqual(ranOf(result).paused, [f.task.id])
  assert.equal(f.sends.length, 0, '预算用尽不再投递')
  const after = getTask(f.db, f.task.id)
  assert.equal(after.status, 'waiting_user')
  assert.match(String(after.question), /自动续跑已用过 1 次/)
  assert.equal(f.pushed[0].status, 'blocked')
  assert.equal(getTask(f.db, f.downstream.id).status, 'waiting_dep')
  f.db.close()
})

test('B（重启）：不可续跑（检出已清理）→ 仍标 orphaned（保持旧口径），不误伤汇总', async () => {
  const f = await resumeSetup({ worktreeState: 'cleaned' })
  const result = await reconcileOrphans({
    db: f.db,
    dispatcher: f.dispatcher,
    coordinatorSessionId: 's-1',
    isLive: () => false,
    autoResume: input => f.autoResumer.autoResume(input),
  })
  assert.deepEqual(ranOf(result).ids, [f.task.id])
  assert.equal(getTask(f.db, f.task.id).status, 'orphaned')
  assert.equal(f.sends.length, 0)
  f.db.close()
})

test('B（重启）：不注入 autoResume = 旧口径（全部标 orphaned，仍走汇总）', async () => {
  const f = await resumeSetup()
  const reconciler = createStartupReconciler({
    db: f.db,
    dispatcher: f.dispatcher,
    isLive: () => false,
    notifier: { summary: async () => ({ delivered: true }) },
    labelFor: task => String(recordOf(task).title ?? ''),
  })
  const result = await reconciler.reconcile({ coordinatorSessionId: 's-1' })
  assert.equal(ranOf(result).count, 1)
  assert.equal(getTask(f.db, f.task.id).status, 'orphaned')
  f.db.close()
})

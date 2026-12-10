// 自动续跑（B，链可靠推进 2026-12-05 拍板）：会话**异常结束**（stopReason=error）不判 failed，
// 而是冷恢复同一个子会话再跑一次；任务 id 不变、下游 waiting_dep 原地不动（链不连坐）。
//
// 这组用例锁六件事：
//   1. 门控：只认 stopReason=error + running + 预算未用尽 + 会话/检出可用（delivery_pending 一律排除）；
//   2. 成功路径：状态仍 running、resume_count=1（**发起即 +1**，不等投递成功）、attempts+1、审计消息 meta.auto 带 trigger/attempt、
//      通知走 progress 档、下游仍是 waiting_dep（不连坐）；
//   3. 预算用尽：落 waiting_user（不判 failed）+ question/options + blocked 通知，下游仍 waiting_dep；
//   4. 投递失败：同样落 waiting_user（不判 failed）；
//   5. 写域被占：不投递、落 waiting_user（等协调者/等释放），不判失败；
//   6. 不注入 autoResume（老装配）= 旧行为（settlement.test 的既有断言守着）。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import {
  createTask as createTaskUnchecked, getTask as getTaskUnchecked, incrementResumeCount, openLedger, recentMessages, transition as transitionUnchecked,
} from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { createSettlementReporter } from '../../src/settlement.ts'
import { AUTO_RESUME_LIMIT, autoResumeGate, createAutoResumer } from '../../src/auto-resume.ts'
import type { AutoResumeOutcome, AutoResumer } from '../../src/auto-resume.ts'
import { isWriteHeld } from '../../src/write/hold.ts'
import { sampleBrief, tempDir, waitUntil } from '../helpers.ts'

/** 读 `action` 前先把「已处理」钉住（未处理成员只有 reason）。 */
const autoActionOf = (outcome: AutoResumeOutcome): 'auto-resumed' | 'waiting-user' => {
  if (outcome.handled !== true) throw new Error(`期望已处理，实际未处理：${outcome.reason}`)
  return outcome.action
}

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

type SendCall = [target: string | null | undefined, message: string, ...rest: unknown[]]

interface FakeDispatcherOptions {
  fail?: boolean
  failCode?: string
  delayMs?: number
  hang?: boolean
}

interface FakeDispatcher {
  calls: SendCall[]
  sendReliable(
    target: string | null | undefined,
    message: string,
    signal: AbortSignal | undefined,
    targetDir: string | undefined,
    taskId: string | undefined,
    readOnly: boolean | undefined,
    objective: string | undefined,
    access: string | undefined,
  ): Promise<unknown>
}

function fakeDispatcher({ fail = false, failCode, delayMs = 0, hang = false }: FakeDispatcherOptions = {}): FakeDispatcher {
  const calls: SendCall[] = []
  return {
    calls,
    async sendReliable(target, message, ...rest) {
      calls.push([target, message, ...rest])
      if (hang) return new Promise(() => {})
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
      if (fail) throw Object.assign(new Error('冷恢复失败：会话不可达'), failCode === undefined ? {} : { code: failCode })
      return { messageId: 'm-auto-1' }
    },
  }
}

interface SetupOptions {
  resumeCount?: number
  downstream?: boolean
  dispatcher?: FakeDispatcher
  config?: { sameDirGuard?: unknown } | Record<string, unknown>
  targetDir?: string
  deliveryTimeoutMs?: number
}

interface SetupApi {
  db: DatabaseSync
  task: Task
  waiter: Task
  dispatcher: FakeDispatcher
  pushed: Array<Record<string, unknown>>
  logs: Array<[string, Record<string, unknown> | undefined]>
  reporter: ReturnType<typeof createSettlementReporter>
  autoResumer: AutoResumer
}

const setup = async ({
  resumeCount = 0, downstream = true, dispatcher = fakeDispatcher(), config = {}, targetDir, deliveryTimeoutMs,
}: SetupOptions = {}): Promise<SetupApi> => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '上游' }), coordinatorSession: 's-1', targetDir })
  transition(db, task.id, 'running', { sessionId: 'child-1', target: 'child-1' })
  for (let index = 0; index < resumeCount; index += 1) incrementResumeCount(db, task.id)
  const waiter = downstream
    ? createTask(db, {
      brief: sampleBrief({ title: '下游' }), coordinatorSession: 's-1', dependsOn: [task.id], status: 'waiting_dep',
    })
    : undefined
  const pushed: Array<Record<string, unknown>> = []
  const logs: Array<[string, Record<string, unknown> | undefined]> = []
  const notifier = { push: (item: Record<string, unknown>) => pushed.push(item) }
  const logger = { log: (event: string, fields?: Record<string, unknown>) => logs.push([event, fields]) }
  const labelFor = (item: unknown): string => String(recordOf(item).title ?? '')
  const autoResumer = createAutoResumer({
    db, dispatcher, config, logger, notifier, labelFor, ...(deliveryTimeoutMs === undefined ? {} : { deliveryTimeoutMs }),
  })
  const reporter = createSettlementReporter({
    db, notifier, logger, labelFor, autoResume: input => autoResumer.autoResume({
      task: input.task,
      stopReason: typeof input.stopReason === 'string' ? input.stopReason : undefined,
    }),
  })
  // 用例只在默认 downstream=true 下读取 waiter；false 分支没有下游可断言。
  return { db, task: getTask(db, task.id), waiter: waiter as Task, dispatcher, pushed, logs, reporter, autoResumer }
}

const kinds = (db: DatabaseSync, taskId: string): unknown[] =>
  db.prepare('SELECT kind FROM messages WHERE task_id = ? ORDER BY seq').all(taskId).map(row => (row as { kind: unknown }).kind)

test('autoResumeGate：只认 error + running + 预算未用尽 + 会话/检出可用', () => {
  const base = { status: 'running', resume_count: 0, delivery_pending: null, target: 'child-1', worktree_state: 'none' }
  assert.deepEqual(autoResumeGate(base, { stopReason: 'completed' }), { ok: false, reason: 'not-error' })
  assert.equal(autoResumeGate(base, { stopReason: 'error' }).ok, true)
  assert.equal(autoResumeGate({ ...base, status: 'waiting_user' }, { stopReason: 'error' }).reason, 'state')
  assert.equal(autoResumeGate({ ...base, resume_count: AUTO_RESUME_LIMIT }, { stopReason: 'error' }).reason, 'exhausted')
  // 已交付待收集的任务续跑会重做已完成的工作：排除（保持现状按失败结算），且优先于「预算用尽」判定。
  assert.equal(autoResumeGate({ ...base, delivery_pending: { summary: 'x' } }, { stopReason: 'error' }).reason, 'delivery-pending')
  assert.equal(
    autoResumeGate({ ...base, delivery_pending: {}, resume_count: AUTO_RESUME_LIMIT }, { stopReason: 'error' }).reason,
    'delivery-pending',
  )
  assert.equal(autoResumeGate({ ...base, target: null }, { stopReason: 'error' }).reason, 'no-session')
  assert.equal(autoResumeGate({ ...base, worktree_state: 'cleaned' }, { stopReason: 'error' }).reason, 'checkout-cleaned')
})

test('成功路径：stopReason=error → 冷恢复同一会话（仍 running），resume_count=1、下游不连坐、审计带 trigger', async () => {
  const f = await setup()
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'dispatcher', output: '炸了' })
  assert.equal(outcome.action, 'auto-resumed')
  assert.equal(outcome.to, 'running')

  await waitUntil(() => getTask(f.db, f.task.id).resume_count === 1, { label: '自动续跑记账' })
  const after = getTask(f.db, f.task.id)
  assert.equal(after.status, 'running', '任务不离开 running（下游才不会被 FAILED_DEP 看到）')
  assert.equal(after.resume_count, 1)
  assert.equal(after.attempts, 1)
  assert.notEqual(after.report_expected_at, null, '续跑后第一条回报必达（与手动 resume 同口径）')
  assert.equal(after.last_stop_reason, null, '自动续跑不改 last_stop_reason（审计在消息与日志里）')

  // 投递：同一会话 target + 续跑文案（说清「异常结束」而不是「以进行中收尾」）。
  assert.equal(f.dispatcher.calls.length, 1)
  const [target, body] = f.dispatcher.calls[0]
  assert.equal(target, 'child-1')
  assert.match(body, /【续跑】/)
  assert.match(body, /会话异常结束/)

  // 审计：messages 里 kind=resume 且 meta.auto/trigger/attempt；日志 task.auto-resume。
  const resumeRow = foundOf(recentMessages(f.db, f.task.id, 10).find(row => row.kind === 'resume'))
  const meta = recordOf(resumeRow.meta)
  assert.equal(meta.auto, true)
  assert.equal(meta.trigger, 'dispatcher')
  assert.equal(meta.delivery, 'delivered')
  const logged = foundOf(f.logs.find(([event]) => event === 'task.auto-resume'))
  const logDetail = recordOf(foundOf(logged[1]).detail)
  assert.equal(logDetail.trigger, 'dispatcher')
  assert.equal(logDetail.attempt, 1)

  // 通知是 progress（不是失败），正文说明已自动续跑。
  assert.deepEqual(f.pushed.map(item => item.status), ['progress'])
  assert.match(String(f.pushed[0].summary), /已自动续跑同一会话/)
  // 下游保持 waiting_dep：上游没有落 failed，链没有连坐。
  assert.equal(getTask(f.db, f.waiter.id).status, 'waiting_dep')
  f.db.close()
})

test('预算用尽：再次 stopReason=error → waiting_user（不判 failed）+ 问题/选项，下游仍 waiting_dep', async () => {
  const f = await setup({ resumeCount: AUTO_RESUME_LIMIT })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'lifecycle' })
  assert.equal(outcome.action, 'waiting-user')
  assert.equal(outcome.to, 'waiting_user')

  const after = getTask(f.db, f.task.id)
  assert.equal(after.status, 'waiting_user', '预算用尽落 waiting_user，不落 failed')
  assert.equal(after.resume_count, AUTO_RESUME_LIMIT, '不再多用预算')
  assert.equal(f.dispatcher.calls.length, 0, '预算用尽不再投递')
  assert.match(String(after.question), /自动续跑已用过 1 次/)
  assert.ok(after.options.length >= 2)
  assert.match(after.options.join(' '), /retry/)
  assert.deepEqual(f.pushed.map(item => item.status), ['blocked'])
  assert.match(String(f.pushed[0].summary), /不会连坐/)
  assert.ok(kinds(f.db, f.task.id).includes('settle'))
  // 下游仍是 waiting_dep：waiting_user 不在 FAILED_DEP 里。
  assert.equal(getTask(f.db, f.waiter.id).status, 'waiting_dep')
  f.db.close()
})

test('投递失败：自动续跑送不出去 → waiting_user（不判 failed），原因写明投递失败', async () => {
  const f = await setup({ dispatcher: fakeDispatcher({ fail: true }) })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'startup-recovery' })
  assert.equal(outcome.action, 'auto-resumed', '投递在后台进行，结算先给出「已发起续跑」')

  await waitUntil(() => getTask(f.db, f.task.id).status === 'waiting_user', { label: '投递失败落 waiting_user' })
  const after = getTask(f.db, f.task.id)
  assert.equal(after.resume_count, AUTO_RESUME_LIMIT, '预算在「发起续跑」时就已用掉（投递失败也不再重投）')
  assert.match(String(after.question), /自动续跑投递失败/)
  assert.match(String(after.error), /自动续跑投递失败/)
  const failedRow = recentMessages(f.db, f.task.id, 10).find(row => row.kind === 'delivery_failed')
  assert.ok(failedRow !== undefined, '投递失败要留一条 delivery_failed')
  assert.deepEqual(f.pushed.map(item => item.status), ['blocked'])
  assert.equal(getTask(f.db, f.waiter.id).status, 'waiting_dep')
  f.db.close()
})

// ---- 阻断 2：自动续跑必须是**硬 1 次** ----
//
// 旧行为：resume_count 只在投递成功后 +1，且成功路径任务不离开 running → 同一激活的第二条结算事件既不被
// 状态机跳过、也看不到预算已用，gap=0ms 时会投第二次（resume_count=2）；gap>0 又会把刚被冷恢复、还活着的
// 任务误落 waiting_user。现在：预算在**发起**时 +1，在途事件按「已发起」返回（不重投、不迁移）。

test('硬 1 次：间隔 0ms 两条 stopReason=error → 只投一次，任务仍在 running、预算只涨 1', async () => {
  const f = await setup({ dispatcher: fakeDispatcher({ delayMs: 40 }) })
  const first = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'dispatcher' })
  const second = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'lifecycle' })
  assert.equal(first.action, 'auto-resumed')
  assert.equal(second.action, 'auto-resumed', '在途的重复事件也按「已发起」返回，不落等待态')
  assert.equal(second.reason, 'in-flight')

  await waitUntil(() => getTask(f.db, f.task.id).attempts === 1, { label: '续跑投递完成' })
  await new Promise(resolve => setTimeout(resolve, 50))
  const after = getTask(f.db, f.task.id)
  assert.equal(after.status, 'running', '子会话还活着，不能因为重复事件落 waiting_user')
  assert.equal(after.resume_count, AUTO_RESUME_LIMIT, '预算只涨一次')
  assert.equal(f.dispatcher.calls.length, 1, '同一激活只投一次续跑')
  assert.deepEqual(f.pushed.map(item => item.status), ['progress'], '没有 blocked 通知')
  assert.ok(f.logs.some(([event]) => event === 'task.auto-resume.in-flight'), '在途挡住要留审计')
  f.db.close()
})

test('硬 1 次：间隔 200ms 第二条 stopReason=error → 一定落 waiting_user（不再投第二次）', async () => {
  const f = await setup({ dispatcher: fakeDispatcher({ delayMs: 20 }) })
  f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'dispatcher' })
  // 等第一条真正投完（在途标记释放）
  await waitUntil(() => getTask(f.db, f.task.id).attempts === 1, { label: '第一条续跑投递完成' })
  await new Promise(resolve => setTimeout(resolve, 200))
  const second = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'startup-recovery' })
  assert.equal(second.action, 'waiting-user')
  const after = getTask(f.db, f.task.id)
  assert.equal(after.status, 'waiting_user')
  assert.equal(after.resume_count, AUTO_RESUME_LIMIT, '预算不再涨')
  assert.equal(f.dispatcher.calls.length, 1, '只投一次')
  assert.match(String(after.question), /自动续跑已用过 1 次/)
  f.db.close()
})

test('投递挂死：等满上限就按失败落 waiting_user，并释放写域 hold（不再无限占目录）', async () => {
  const dir = tempDir()
  const f = await setup({ config: { sameDirGuard: 'require' }, targetDir: dir, dispatcher: fakeDispatcher({ hang: true }), deliveryTimeoutMs: 20 })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'dispatcher' })
  assert.equal(outcome.action, 'auto-resumed', '投递在后台进行，结算先给「已发起」')

  await waitUntil(() => getTask(f.db, f.task.id).status === 'waiting_user', { label: '投递超时落 waiting_user' })
  const after = getTask(f.db, f.task.id)
  assert.match(String(after.question), /自动续跑投递失败/)
  assert.match(String(after.question), /没有返回/, '原因要写明是超时（不是会话不可达）')
  assert.equal(after.resume_count, AUTO_RESUME_LIMIT, '超时同样不还预算（发起即计数）')
  assert.equal(isWriteHeld(f.task.id), false, '超时后必须释放写域 hold，别把目标目录锁到 TTL')
  assert.equal(getTask(f.db, f.waiter.id).status, 'waiting_dep', '下游仍不连坐')
  f.db.close()
})

test('写域被占：不投递、落 waiting_user 等释放（不判 failed、下游不连坐）', async () => {
  const dir = tempDir()
  const f = await setup({ config: { sameDirGuard: 'require' }, targetDir: dir })
  // 另一个活跃任务占着同一个目标目录。
  const holder = createTask(f.db, { brief: sampleBrief({ title: '占位' }), coordinatorSession: 's-1', targetDir: dir })
  transition(f.db, holder.id, 'running', { sessionId: 'child-9', target: 'child-9' })

  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'dispatcher' })
  assert.equal(outcome.action, 'waiting-user')
  assert.equal(getTask(f.db, f.task.id).status, 'waiting_user')
  assert.equal(f.dispatcher.calls.length, 0, '写域被占就不投递')
  assert.match(String(getTask(f.db, f.task.id).question), /写域判定拦下/)
  assert.equal(getTask(f.db, f.waiter.id).status, 'waiting_dep')
  f.db.close()
})

test('协调者还没打开（COORDINATOR_OFFLINE）：不落 waiting_user、不吃预算，任务留 running 等下一次对账', async () => {
  const f = await setup({ dispatcher: fakeDispatcher({ fail: true, failCode: 'COORDINATOR_OFFLINE' }) })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', source: 'startup-recovery' })
  assert.equal(outcome.action, 'auto-resumed')

  await waitUntil(() => getTask(f.db, f.task.id).resume_count === 0, { label: '注定送不出去的投递把预算还回去' })
  const after = getTask(f.db, f.task.id)
  assert.equal(after.status, 'running', '任务留在 running，等协调者加载后的下一次对账再投')
  assert.equal(after.resume_count, 0)
  assert.equal(after.question, null)
  assert.deepEqual(f.pushed, [], '不推 blocked 通知')
  assert.equal(getTask(f.db, f.waiter.id).status, 'waiting_dep')
  assert.ok(f.logs.some(([event]) => event === 'task.auto-resume.deferred'))

  await new Promise(resolve => setTimeout(resolve, 30))
  const retry = f.autoResumer.autoResume({ task: getTask(f.db, f.task.id), stopReason: 'error', trigger: 'reconcile' })
  assert.equal(autoActionOf(retry), 'auto-resumed', '预算还在：协调者打开后的对账能再投一次')
  f.db.close()
})

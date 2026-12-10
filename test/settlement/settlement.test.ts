import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  openLedger, createTask as createTaskUnchecked, getTask as getTaskUnchecked, transitionDynamic as transitionUnchecked, addMessage, recentMessages,
  recordProgress, setTaskArtifacts, setTaskAcceptance, incrementAttempts,
} from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { createSettlementReporter, mapSettle, outputSummary, PAUSED_REASON } from '../../src/settlement.ts'
import type { SettlementAutoResume, SettlementAutoResumeInput, SettlementReportResult } from '../../src/settlement.ts'
import { assertNever } from '../../src/result.ts'
import { MAX_INLINE_BYTES, SUMMARY_CHARS, resolveLastMessage } from '../../src/last-message.ts'
import { HOST_LOG_MISSING } from '../../src/session-body.ts'
import { saveWorkspaceIndex } from '../../src/workspace/scan.ts'
import { acquireWriteHold, isWriteHeld } from '../../src/write/hold.ts'
import { tempDir, sampleBrief, markDone, settledOf, autoSettledOf, skippedOf, failedOf } from '../helpers.ts'

/** 只有 updated 与自动续跑成员带 `to`；读之前先把结局钉住。 */
const toOf = (result: SettlementReportResult): TaskStatus => {
  switch (result.action) {
    case 'updated':
    case 'auto-resumed':
    case 'waiting-user':
      return result.to
    case 'captured':
    case 'skipped':
    case 'failed':
      throw new Error(`期望带 to 的结算，实际 ${result.action}`)
    default:
      return assertNever(result)
  }
}

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言调用必然成功（不改运行时行为）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

interface SetupOptions {
  status?: TaskStatus
  sessionId?: string
  progress?: number
  terminal?: string[]
  autoResume?: SettlementAutoResume
}

const setup = async ({ status = 'running', sessionId = 'child-1', progress = 0, terminal, autoResume }: SetupOptions = {}) => {
  const dir = tempDir()
  const db = await openLedger(dir)
  const reportsDir = join(dir, 'reports')
  const task = createTask(db, { brief: sampleBrief({ title: '甲' }), coordinatorSession: 's-1' })
  if (status === 'running') {
    transition(db, task.id, 'running', { sessionId })
    for (let i = 0; i < progress; i += 1) recordProgress(db, task.id, { stallRounds: 99, staleMinutes: 30 })
  } else if (status !== 'pending') {
    // pending 只能先派发成 running，再进 waiting_user 这类中间态。
    transition(db, task.id, 'running', { sessionId })
    transition(db, task.id, status, status === 'waiting_user' ? {} : { error: '旧死因' })
  }
  const pushed: Array<Record<string, unknown>> = []
  const logs: Array<[string, Record<string, unknown> | undefined]> = []
  const released: Array<string | null> = []
  const cleaned: string[] = []
  const held: Array<string | null> = []
  // 传了 terminal 数组就收集 onTerminal 收到的状态（只有真终态才会收到）。
  const terminals: string[] = terminal ?? []
  let pumped = 0
  const reporter = createSettlementReporter({
    db,
    notifier: { push: (item: Record<string, unknown>) => pushed.push(item) },
    logger: { log: (event: string, fields?: Record<string, unknown>) => logs.push([event, fields]) },
    labelFor: item => String(recordOf(item).title ?? ''),
    reportsDir,
    releaseSession: target => released.push(target),
    releaseWriteHold: taskId => held.push(taskId),
    cleanupWorktree: task => cleaned.push(task.id ?? ''),
    onTerminal: (_task, status) => terminals.push(status),
    pump: () => { pumped += 1 },
    ...(autoResume === undefined ? {} : { autoResume }),
  })
  return {
    db, task, pushed, logs, released, cleaned, held, reporter, dir, reportsDir, terminals,
    pumped: () => pumped,
    kinds: (): unknown[] => db.prepare('SELECT kind FROM messages WHERE task_id = ? ORDER BY seq').all(task.id).map(row => (row as { kind: unknown }).kind),
  }
}

test('索引缺完整持久化时自然completed落failed；成功证据按任务保留', async () => {
  const db = await openLedger(tempDir())
  const entries = [{ id: 'ws', title: 'alias', path: '/work/repo' }]
  const make = () => {
    const task = createTask(db, { brief: sampleBrief({ title: '工作区与仓库索引', workspaceIndexEntries: entries }), readOnly: true, coordinatorSession: 's-1' })
    return transition(db, task.id, 'running', { sessionId: task.id })
  }
  const incomplete = make()
  const saved = make()
  const latest = make()
  const payload = JSON.stringify({ entries: [{ ...entries[0], status: 'not_git', sampledAt: new Date().toISOString() }] })
  assert.throws(() => saveWorkspaceIndex(db, incomplete, '{broken'))
  saveWorkspaceIndex(db, saved, payload)
  saveWorkspaceIndex(db, latest, payload)
  const pushed: Array<Record<string, unknown>> = []
  const reporter = createSettlementReporter({ db, notifier: { push: item => pushed.push(item) } })
  assert.equal(toOf(reporter.report({ taskId: incomplete.id, stopReason: 'completed' })), 'failed')
  assert.match(String(getTask(db, incomplete.id).error), /task_message\(\{ action: "retry" \}\)/)
  assert.equal(reporter.report({ taskId: incomplete.id, stopReason: 'completed' }).action, 'skipped')
  assert.equal(toOf(reporter.report({ taskId: saved.id, stopReason: 'completed' })), 'delivered', '全局索引被其他任务覆盖不影响本任务成功标记')
  assert.deepEqual(pushed.map(item => item.status), ['failed', 'delivered'])
  db.close()
})

test('自动沉淀按配置 TTL：stateTtlDays 透传到 addMemory，stateTtlDays=0 不吃默认 7 天', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '自动沉淀' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'child-1' })
  const reporter = createSettlementReporter({ db, notifier: { push() {} }, stateTtlDays: 0 })
  const result = reporter.report({
    taskId: task.id,
    stopReason: 'completed',
    output: '结论：当前版本 0.37.2 已完整发布（npm latest，带 provenance）',
  })
  assert.equal(toOf(result), 'delivered')
  const rows = db.prepare("SELECT text, expires_at FROM memories WHERE kind = 'lesson'").all()
  assert.equal(rows.length, 1, 'done 自动沉淀出一条 lesson')
  assert.equal(rows[0].expires_at, null, 'TTL=0 时自动沉淀同样不设 expires_at')
  db.close()

  // 默认口径：7 天（与 memory_note 共用同一读侧规则）。
  const db2 = await openLedger(tempDir())
  const task2 = createTask(db2, { brief: sampleBrief({ title: '自动沉淀2' }), coordinatorSession: 's-1' })
  transition(db2, task2.id, 'running', { sessionId: 'child-2' })
  const reporter2 = createSettlementReporter({ db: db2, notifier: { push() {} } })
  reporter2.report({
    taskId: task2.id,
    stopReason: 'completed',
    output: '结论：当前版本 0.37.3 已完整发布（npm latest）',
  })
  const row2 = db2.prepare("SELECT expires_at, created_at FROM memories WHERE kind = 'lesson'").get() as { expires_at: unknown; created_at: unknown }
  assert.equal(Math.round((Number(row2.expires_at) - Number(row2.created_at)) / 86_400_000), 7)
  db2.close()
})

test('mapSettle：平台五个 stopReason 的映射与死因', () => {
  // 两段式终态：completed 先落「已交付待确认」，确认/超时才 done。
  assert.deepEqual(mapSettle('completed'), { status: 'delivered', reason: null, stopReason: 'completed' })
  assert.equal(mapSettle('aborted').status, 'cancelled')
  assert.match(String(mapSettle('aborted').reason), /中断/)
  assert.equal(mapSettle('error').status, 'failed')
  assert.match(String(mapSettle('error').reason), /异常/)
  assert.equal(mapSettle('max-tokens').status, 'failed')
  assert.match(String(mapSettle('max-tokens').reason), /长度上限/)
  assert.equal(mapSettle('refusal').status, 'failed')
  assert.match(String(mapSettle('refusal').reason), /策略拒绝/)
})

test('mapSettle：只报过 progress 的 completed 落 orphaned，不假报完成', () => {
  const mapped = mapSettle('completed', { progressCount: 2 })
  assert.equal(mapped.status, 'orphaned')
  assert.equal(mapped.reason, PAUSED_REASON)
  assert.match(mapped.reason, /progress/)
})

test('mapSettle：未知/缺失 stopReason 按会话丢失处理（orphaned）', () => {
  assert.equal(mapSettle(undefined).status, 'orphaned')
  assert.match(String(mapSettle(undefined).reason), /stopReason=null/)
  assert.equal(mapSettle(null).status, 'orphaned')
  assert.equal(mapSettle('future-reason').status, 'orphaned')
  assert.match(String(mapSettle('future-reason').reason), /future-reason/)
  // 原型链上的键不能被当成合法取值。
  assert.equal(mapSettle('toString').status, 'orphaned')
})

test('outputSummary：只取 text 块、压空白、截断', () => {
  assert.equal(outputSummary([{ type: 'text', text: '  a\n b ' }, { type: 'image' }, { type: 'text', text: 'c' }]), 'a b c')
  assert.equal(outputSummary(undefined), '')
  assert.equal(outputSummary([{ type: 'toolCall' }]), '')
  assert.equal(outputSummary([{ type: 'text', text: 'x'.repeat(400) }]).length, 241)
})

test('completed → delivered：写 settle 消息、清空 error、发通知、交付即释放写根并唤醒队列', async () => {
  const f = await setup()
  const outcome = f.reporter.report({
    taskId: f.task.id,
    sessionId: 'child-1',
    stopReason: 'completed',
    output: [{ type: 'text', text: '改完了，测试全绿' }],
    source: 'dispatcher',
  })
  assert.equal(outcome.action, 'updated')
  assert.equal(outcome.from, 'running')
  assert.equal(toOf(outcome), 'delivered')
  const task = getTask(f.db, f.task.id)
  assert.equal(task.status, 'delivered')
  assert.equal(task.error, null)
  assert.ok(Number.isFinite(task.delivered_at), '进入 delivered 要记交付时间（超时判据）')
  assert.deepEqual(f.kinds(), ['settle'])
  const message = recentMessages(f.db, f.task.id, 1)[0]
  assert.match(message.rendered, /结算/)
  assert.match(message.rendered, /待确认/)
  assert.deepEqual(message.meta, { stopReason: 'completed', status: 'delivered', source: 'dispatcher' })
  assert.equal(f.pushed.length, 1)
  assert.equal(f.pushed[0].status, 'delivered')
  assert.equal(f.pushed[0].system, true)
  assert.match(String(f.pushed[0].summary), /改完了/)
  // 发版验证 §6.1：delivered 通知必须带任务引用（tk-xxxxxx），否则「交付确认」渲染成 task_id: ''。
  assert.match(String(f.pushed[0].ref), /^tk-[0-9a-z]{6}$/, '结算路径的 delivered 通知要带任务引用（tk-），不能是空串')
  assert.equal(f.pushed[0].ref, task.ref, '通知里的引用与台账行上的引用一致')
  // D5：通知 payload 永远带 artifacts 字段（空也是 []），渲染层据此决定要不要写产物区块。
  assert.deepEqual(f.pushed[0].artifacts, [])
  // 交付即释放写根（同目录才能新派）；会话与 goal 仍保留给追问/确认（两段式语义不变）。
  assert.deepEqual(f.released, ['child-1'])
  assert.deepEqual(f.terminals, [], 'delivered 不是真终态，不收口 goal')
  assert.deepEqual(f.cleaned, [], 'delivered 不清检出：任务还可以追问复用')
  assert.deepEqual(f.held, [], 'delivered 不强清写占位')
  assert.equal(f.pumped(), 1)
  assert.ok(f.logs.some(([event]) => event === 'task.settle'))
  // 边界快照：结算日志 detail 逐字段固定（内部联合形状可变，外出值不变）。
  assert.deepEqual(recordOf(foundOf(f.logs.find(([event]) => event === 'task.settle'))[1]).detail, {
    from: 'running', to: 'delivered', stopReason: 'completed', source: 'dispatcher',
    chainAuto: false,
    lastMessage: { stored: 'host', bytes: 24, chars: 8 },
  })
  f.db.close()
})

test('真终态（cancelled/failed/orphaned）才释放可写根、清检出、强清写占位并收口 goal', async () => {
  for (const [stopReason, expected] of [['aborted', 'cancelled'], ['error', 'failed'], [undefined, 'orphaned']]) {
    const f = await setup({ terminal: [] })
    const outcome = f.reporter.report({ taskId: f.task.id, stopReason, output: [] })
    assert.equal(toOf(outcome), expected, String(stopReason))
    assert.deepEqual(f.released, ['child-1'], `${expected} 应释放可写根`)
    assert.deepEqual(f.terminals, [expected], `${expected} 应收口 goal`)
    assert.deepEqual(f.cleaned, [f.task.id], `${expected} 应按档位清检出`)
    assert.deepEqual(f.held, [f.task.id], `${expected} 应强清写占位`)
    f.db.close()
  }
})

test('结算默认清写占位：没注入 releaseWriteHold 时也强清该任务的占位（与 closeDelivered 同口径）', async () => {
  const f = await setup({ terminal: [] })
  // 不注入 releaseWriteHold：走 write/hold.ts 的默认实例（与 closeDelivered 的默认同源）。
  const reporter = createSettlementReporter({ db: f.db })
  acquireWriteHold({ taskId: f.task.id, ownerToken: 'tool:c1', targetDir: '/work/repo' })
  assert.equal(isWriteHeld(f.task.id), true, '前置：投递期间占着写域')
  const outcome = reporter.report({ taskId: f.task.id, stopReason: 'aborted' })
  assert.equal(toOf(outcome), 'cancelled')
  assert.equal(isWriteHeld(f.task.id), false, '终态结算必须释放写占位，否则同目录新任务会被误拦')
  f.db.close()
})

// —— P0-1：配了 checks 的任务，自然结束不得绕过验收 ——

interface AcceptanceSetupOptions {
  record?: Record<string, unknown>
  stopReason?: string
}

const acceptanceSetup = async ({ record, stopReason = 'completed' }: AcceptanceSetupOptions = {}) => {
  const db = await openLedger(tempDir())
  const task = createTask(db, {
    brief: sampleBrief({ title: '带检查', checks: [{ name: 'c1', command: ['node', '--test'] }] }),
    coordinatorSession: 's-1',
  })
  transition(db, task.id, 'running', { sessionId: 'child-1' })
  if (record !== undefined) {
    setTaskAcceptance(db, task.id, {
      spec: [{ name: 'c1', command: ['node', '--test'], timeoutMs: 120000, skipIfMissing: false }],
      ranAt: Date.now(),
      cwd: '/w',
      total: 1,
      passed: 1,
      skipped: 0,
      failed: 0,
      results: [],
      attempts: getTask(db, task.id).attempts,
      ...record,
    })
  }
  const released: Array<string | null> = []
  const pushed: Array<Record<string, unknown>> = []
  const reporter = createSettlementReporter({
    db,
    notifier: { push: item => pushed.push(item) },
    releaseSession: id => released.push(id),
  })
  const outcome = reporter.report({ taskId: task.id, stopReason, output: [{ type: 'text', text: '做完了' }] })
  return { db, task, outcome, released, pushed, reporter }
}

test('P0-1：配了 checks 但本轮没跑过验收（子会话没报 done）→ failed，不落 delivered', async () => {
  const f = await acceptanceSetup()
  assert.equal(toOf(f.outcome), 'failed')
  const task = getTask(f.db, f.task.id)
  assert.equal(task.status, 'failed')
  assert.match(String(task.error), /没有通过验收的记录/)
  assert.match(String(task.error), /task_report/)
  assert.match(String(task.error), /resume/)
  assert.match(String(task.error), /retry/)
  assert.match(String(settledOf(f.outcome).reason), /没有通过验收的记录/, '返回值里的 reason 要能直接读到为什么没交付')
  assert.deepEqual(f.released, ['child-1'], 'failed 要释放写根')
  assert.equal(f.pushed[0].status, 'failed')
  const message = foundOf(recentMessages(f.db, f.task.id, 1)[0])
  assert.equal(message.kind, 'settle')
  assert.match(message.rendered, /没有通过验收的记录/)
  assert.ok(recordOf(f.db.prepare("SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = 'settle'").get(f.task.id)).n === 1)
  f.db.close()
})

test('P0-1：本轮验收已失败后子会话再结束回合 → 仍 failed，死因写「本轮验收未通过」', async () => {
  const f = await acceptanceSetup({ record: { ok: false, total: 1, passed: 0, failed: 1 } })
  assert.equal(toOf(f.outcome), 'failed')
  assert.match(String(getTask(f.db, f.task.id).error), /本轮验收未通过/)
  assert.match(String(getTask(f.db, f.task.id).error), /验收：0\/1 通过/)
  f.db.close()
})

test('P0-1：本轮有通过证据 → 照常 delivered（闸门放行，不误杀）', async () => {
  const f = await acceptanceSetup({ record: { ok: true } })
  assert.equal(toOf(f.outcome), 'delivered')
  assert.equal(getTask(f.db, f.task.id).error, null)
  assert.deepEqual(f.released, ['child-1'])
  f.db.close()
})

test('P0-1：上一轮通过的证据不算本轮（attempts 变了）→ failed', async () => {
  const f = await acceptanceSetup({ record: { ok: true } })
  // 模拟「追问/续跑进入新一轮」：attempts +1，上一轮的验收记录随即失效。
  incrementAttempts(f.db, f.task.id)
  const reporter = createSettlementReporter({ db: f.db, notifier: { push() {} } })
  // 上一轮已经 delivered，先把它拉回 running 模拟新一轮结束。
  transition(f.db, f.task.id, 'running')
  const outcome = reporter.report({ taskId: f.task.id, stopReason: 'completed' })
  assert.equal(toOf(outcome), 'failed')
  assert.match(String(getTask(f.db, f.task.id).error), /没有通过验收的记录/)
  f.db.close()
})

test('P0-1 只对 completed 生效：配了 checks 的任务 aborted 仍按 cancelled（不改成 failed）', async () => {
  const f = await acceptanceSetup({ stopReason: 'aborted' })
  assert.equal(toOf(f.outcome), 'cancelled')
  f.db.close()
})

test('lookup-failed / transition-failed：回执按失败成员收口（带 action/reason 判别键）', async () => {
  // 查台账就抛：lookup-failed（不进入迁移）。
  const lookup = await setup()
  const downDb = new Proxy(lookup.db, {
    get(target, prop) {
      if (prop === 'prepare') return () => { throw new Error('台账不可用') }
      return Reflect.get(target, prop)
    },
  })
  const skipped = createSettlementReporter({ db: downDb }).report({ taskId: lookup.task.id, stopReason: 'completed' })
  assert.equal(skippedOf(skipped).reason, 'lookup-failed')
  assert.equal(getTask(lookup.db, lookup.task.id).status, 'running')
  lookup.db.close()

  // 查到了但迁移写库抛错：transition-failed（任务保持 running）。
  const move = await setup()
  const readonlyDb = new Proxy(move.db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => {
        if (String(sql).toUpperCase().includes('UPDATE TASKS')) throw new Error('写库失败')
        return target.prepare(sql)
      }
      return Reflect.get(target, prop)
    },
  })
  const failed = createSettlementReporter({ db: readonlyDb, notifier: { push() {} } }).report({ taskId: move.task.id, stopReason: 'completed', output: 'ok' })
  assert.equal(failedOf(failed).reason, 'transition-failed')
  assert.equal(getTask(move.db, move.task.id).status, 'running')
  move.db.close()
})

test('D5：结算通知带台账里已有的产物（不用等收集）', async () => {
  const f = await setup()
  const report = join(tempDir(), 'report.md')
  writeFileSync(report, '# ok', 'utf8')
  setTaskArtifacts(f.db, f.task.id, [{ path: report, label: '报告', exists: true }])
  f.reporter.report({ taskId: f.task.id, stopReason: 'completed', output: [{ type: 'text', text: '改完了' }] })
  assert.equal(f.pushed.length, 1)
  const artifacts = recordOf(f.pushed[0]).artifacts as Array<Record<string, unknown>>
  assert.deepEqual(artifacts.map(item => item.path), [report])
  assert.equal(foundOf(artifacts[0]).label, '报告')
  f.db.close()
})

test('aborted → cancelled：死因写进 error 列并通知', async () => {
  const f = await setup()
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'aborted', source: 'dispatcher' })
  assert.equal(toOf(outcome), 'cancelled')
  const task = getTask(f.db, f.task.id)
  assert.equal(task.status, 'cancelled')
  assert.match(String(task.error), /stopReason=aborted/)
  assert.equal(f.pushed[0].status, 'cancelled')
  f.db.close()
})

test('error / max-tokens / refusal → failed，死因可读', async () => {
  for (const [stopReason, pattern] of [['error', /异常结束/], ['max-tokens', /长度上限/], ['refusal', /策略拒绝/]] as Array<[string, RegExp]>) {
    const f = await setup()
    const outcome = f.reporter.report({ taskId: f.task.id, stopReason, output: [], source: 'lifecycle' })
    assert.equal(toOf(outcome), 'failed', stopReason)
    const task = getTask(f.db, f.task.id)
    assert.equal(task.status, 'failed')
    assert.match(String(task.error), pattern)
    assert.equal(f.pushed[0].status, 'failed')
    f.db.close()
  }
})

test('settle 失败（activation.result 被拒）→ failed，死因带原始错误', async () => {
  const f = await setup()
  const outcome = f.reporter.fail({ taskId: f.task.id, error: 'teardown 炸了' })
  assert.equal(toOf(outcome), 'failed')
  assert.match(String(getTask(f.db, f.task.id).error), /teardown 炸了/)
  f.db.close()
})

test('B：注入 autoResume 时 stopReason=error 不再直接 failed（钩子说处理了就不迁移、不通知、不收口）', async () => {
  const seen: SettlementAutoResumeInput[] = []
  // 钉住结算器这一侧的契约：钩子收到上下文并说 handled → 不迁移、不发失败通知、不释放/收口。
  // 真实续跑（记账 + 后台投递 + 用尽落 waiting_user）由 test/recovery/auto-resume.test.js 覆盖。
  const f = await setup({
    autoResume: input => {
      seen.push(input)
      return { handled: true, action: 'auto-resumed', task: input.task }
    },
  })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error', output: '炸了', source: 'dispatcher' })
  assert.equal(autoSettledOf(outcome).action, 'auto-resumed')
  assert.equal(autoSettledOf(outcome).to, 'running')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].stopReason, 'error')
  assert.match(String(seen[0].error), /异常结束/, '死因文本要交给钩子做审计/通知')
  assert.equal(getTask(f.db, f.task.id).status, 'running')
  assert.equal(f.pushed.length, 0, '自动续跑的通知由钩子发，结算器不重复发失败通知')
  assert.deepEqual(f.terminals, [], '不释放可写根、不收口 goal（任务还在跑）')
  assert.deepEqual(recordOf(foundOf(f.logs.find(([event]) => event === 'task.settle.auto-resume'))[1]).detail, {
    action: 'auto-resumed', reason: null, source: 'dispatcher', to: 'running',
  })
  f.db.close()
})

test('B：autoResume 说「不适用」时照旧 failed；max-tokens / refusal 不进自动续跑', async () => {
  const f = await setup({ autoResume: () => ({ handled: false, reason: 'no-session' }) })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'error' })
  assert.equal(toOf(outcome), 'failed', '钩子管不了（无会话）时保持旧行为')
  assert.equal(f.pushed[0].status, 'failed')
  f.db.close()

  let called = 0
  const g = await setup({ autoResume: input => { called += 1; return { handled: true, action: 'auto-resumed', task: input.task } } })
  assert.equal(toOf(g.reporter.report({ taskId: g.task.id, stopReason: 'max-tokens' })), 'failed')
  assert.equal(called, 0, '只覆盖 stopReason=error：长度上限/策略拒绝仍直接 failed')
  g.db.close()
})

test('未知 stopReason → orphaned（会话丢失口径）', async () => {
  const f = await setup()
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: undefined })
  assert.equal(toOf(outcome), 'orphaned')
  assert.match(String(getTask(f.db, f.task.id).error), /stopReason=null/)
  f.db.close()
})

test('只报过 progress 后回合结束 → orphaned，不误判完成', async () => {
  const f = await setup({ progress: 1 })
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'completed' })
  assert.equal(toOf(outcome), 'orphaned')
  assert.equal(getTask(f.db, f.task.id).status, 'orphaned')
  assert.match(String(getTask(f.db, f.task.id).error), /progress/)
  f.db.close()
})

test('按 sessionId 反查任务：会话没对上就跳过', async () => {
  const f = await setup({ sessionId: 'child-9' })
  const missing = f.reporter.report({ sessionId: 'child-unknown', stopReason: 'completed' })
  assert.equal(missing.action, 'skipped')
  assert.equal(missing.reason, 'no-task')
  const bySession = f.reporter.report({ sessionId: 'child-9', stopReason: 'completed' })
  assert.equal(bySession.action, 'updated')
  assert.equal(getTask(f.db, f.task.id).status, 'delivered')
  f.db.close()
})

test('waiting_user / pending 等非 running 状态：结算不改状态、不发通知', async () => {
  const waiting = await setup({ status: 'waiting_user' })
  const outcome = waiting.reporter.report({ taskId: waiting.task.id, stopReason: 'completed' })
  assert.equal(outcome.action, 'skipped')
  assert.equal(outcome.reason, 'not-running')
  assert.equal(getTask(waiting.db, waiting.task.id).status, 'waiting_user')
  assert.equal(waiting.pushed.length, 0)
  assert.deepEqual(waiting.kinds(), [])
  waiting.db.close()

  const pending = await setup({ status: 'pending' })
  assert.equal(skippedOf(pending.reporter.report({ taskId: pending.task.id, stopReason: 'error' })).reason, 'not-running')
  assert.equal(getTask(pending.db, pending.task.id).status, 'pending')
  pending.db.close()
})

test('重复结算幂等：派发侧与生命周期事件同时到达只落一次终态', async () => {
  const f = await setup()
  const first = f.reporter.report({ taskId: f.task.id, stopReason: 'completed', source: 'lifecycle' })
  const second = f.reporter.report({ taskId: f.task.id, stopReason: 'completed', source: 'dispatcher' })
  assert.equal(first.action, 'updated')
  assert.equal(second.action, 'skipped')
  assert.equal(second.reason, 'not-running')
  assert.equal(f.pushed.length, 1)
  assert.deepEqual(f.kinds(), ['settle'])
  f.db.close()
})

test('通知/释放/补位抛错都不能打断结算落库', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '乙' }), coordinatorSession: 's-1' })
  transition(db, task.id, 'running', { sessionId: 'child-2' })
  const reporter = createSettlementReporter({
    db,
    notifier: { push() { throw new Error('通知炸了') } },
    logger: { log() { throw new Error('日志炸了') } },
    releaseSession() { throw new Error('释放炸了') },
    onTerminal() { throw new Error('goal 炸了') },
    pump() { throw new Error('队列炸了') },
  })
  // 用 aborted（cancelled）走「释放 + goal 收口 + 补位」全部副作用。
  const outcome = reporter.report({ taskId: task.id, stopReason: 'aborted' })
  assert.equal(outcome.action, 'updated')
  assert.equal(getTask(db, task.id).status, 'cancelled')
  db.close()
})

test('交付后（delivered）再收到 aborted：保持 delivered，不再迁移', async () => {
  const f = await setup()
  f.reporter.report({ taskId: f.task.id, stopReason: 'completed' })
  const later = f.reporter.report({ taskId: f.task.id, stopReason: 'aborted' })
  assert.equal(skippedOf(later).reason, 'not-running')
  assert.equal(getTask(f.db, f.task.id).status, 'delivered')
  assert.deepEqual(f.kinds(), ['settle'])
  f.db.close()
})

test('结算消息不影响 task_report 的回报行顺序', async () => {
  const f = await setup()
  addMessage(f.db, f.task.id, { kind: 'report', rendered: '[progress] 做了一半' })
  f.reporter.report({ taskId: f.task.id, stopReason: 'aborted' })
  assert.deepEqual(f.kinds(), ['report', 'settle'])
  f.db.close()
})

// B1：结算把完整 lastAssistantMessage 的**借条**落进台账（P1：正文留在宿主会话日志）。
test('B1：completed 落 lastAssistantMessage 借条（借条不含正文，摘要仍只 240 字）', async () => {
  const f = await setup()
  const full = '第一段：改完了。\n第二段：npm test 540/540 全绿。'
  const outcome = f.reporter.report({
    taskId: f.task.id,
    sessionId: 'child-1',
    stopReason: 'completed',
    output: [{ type: 'text', text: full }],
    source: 'lifecycle',
  })
  const record = foundOf(getTask(f.db, f.task.id).last_message)
  // P1：台账只存借条（stored='host'），不再有 text/path。
  assert.equal(record.stored, 'host')
  assert.equal(record.text, undefined)
  assert.equal(record.path, undefined)
  assert.equal(record.chars, full.length)
  assert.equal(record.bytes, Buffer.byteLength(full))
  assert.equal(record.stopReason, 'completed')
  assert.equal(record.source, 'lifecycle')
  assert.match(String(record.digest), /^[0-9a-f]{16}$/)
  assert.equal(record.summary, '第一段：改完了。 第二段：npm test 540/540 全绿。')
  // 摘要给通知，正文只在台账里
  assert.equal(f.pushed[0].summary, '第一段：改完了。 第二段：npm test 540/540 全绿。')
  assert.equal(recordOf(settledOf(outcome).lastMessage).stored, 'host')
  assert.equal(recordOf(settledOf(outcome).lastMessage).path, null)
  // 短消息不建 reports 目录
  assert.equal(existsSync(f.reportsDir), false)
  // 读侧：宿主会话日志给了全文 → source='host'；宿主读不到 → 摘要 + unavailable（不抛错）。
  const host = await resolveLastMessage(record, { sessionId: 'child-1', body: { lastAssistant: async () => full } })
  assert.deepEqual(host, { text: full, source: 'host' })
  const missing = foundOf(await resolveLastMessage(record, { sessionId: 'child-1', body: { lastAssistant: async () => undefined } }))
  assert.equal(missing.source, 'summary')
  assert.equal(missing.text, record.summary)
  assert.equal(missing.unavailable, HOST_LOG_MISSING)
  f.db.close()
})

test('B1：超 64KB 也只存借条（不再写 reports 文件），正文由宿主会话日志提供', async () => {
  const f = await setup()
  const full = Array.from({ length: 400 }, (_, index) => `第 ${index} 段：${'细'.repeat(100)}`).join('\n')
  assert.ok(Buffer.byteLength(full) > MAX_INLINE_BYTES)
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'completed', output: [{ type: 'text', text: full }] })
  const record = foundOf(getTask(f.db, f.task.id).last_message)
  assert.equal(record.stored, 'host')
  assert.equal(record.text, undefined)
  assert.equal(record.path, undefined)
  assert.equal(record.bytes, Buffer.byteLength(full))
  assert.equal(String(record.summary).length, SUMMARY_CHARS + 1)
  assert.match(String(record.summary), /…$/)
  assert.equal(recordOf(settledOf(outcome).lastMessage).path, null)
  // 大文本也不落盘：reports 目录根本不存在（正文真源是宿主会话日志）。
  assert.equal(existsSync(f.reportsDir), false)
  const resolved = foundOf(await resolveLastMessage(record, { sessionId: 'child-1', body: { lastAssistant: async () => full } }))
  assert.equal(resolved.source, 'host')
  assert.equal(resolved.text.length, full.length)
  f.db.close()
})

test('B1：派发侧只给全文 lastMessage 也落借条（日志摘要不参与持久化）', async () => {
  const f = await setup()
  const full = '改完了，测试全绿。\n（这里比 240 字摘要更长的部分也要留下）'
  const outcome = f.reporter.report({
    taskId: f.task.id,
    stopReason: 'completed',
    lastMessage: full,
    output: [{ type: 'text', text: '改完了，测试全绿。' }],
    source: 'dispatcher',
  })
  const record = foundOf(getTask(f.db, f.task.id).last_message)
  assert.equal(record.stored, 'host')
  assert.equal(record.source, 'dispatcher')
  assert.equal(record.chars, full.length)
  // 派发侧的全文优先于 output：digest 记的是 full 的摘要
  assert.equal(record.summary, '改完了，测试全绿。 （这里比 240 字摘要更长的部分也要留下）')
  assert.equal(settledOf(outcome).summary, '改完了，测试全绿。 （这里比 240 字摘要更长的部分也要留下）')
  f.db.close()
})

test('B1：重复结算幂等——不改状态、同正文不重写返回消息、不再写文件', async () => {
  const f = await setup()
  const full = '长'.repeat(25_000)
  assert.ok(Buffer.byteLength(full) > MAX_INLINE_BYTES)
  const first = f.reporter.report({ taskId: f.task.id, stopReason: 'completed', output: [{ type: 'text', text: full }] })
  // 同一段正文的重复结算（派发侧 + 生命周期双到达）：只补消息通道，不重写、不落第二条 settle。
  const second = f.reporter.report({ taskId: f.task.id, stopReason: 'completed', output: [{ type: 'text', text: full }] })
  assert.equal(first.action, 'updated')
  assert.equal(second.action, 'captured')
  assert.equal(second.changed, false)
  const record = foundOf(getTask(f.db, f.task.id).last_message)
  assert.equal(record.digest, recordOf(first.lastMessage).digest)
  assert.equal(record.stored, 'host')
  assert.equal(existsSync(f.reportsDir), false)
  assert.deepEqual(f.kinds(), ['settle'])
  // 更晚的 activation（例如 task_report done 所在回合的收尾文本）可以覆盖：它才是「最后一段话」。
  const third = f.reporter.report({ taskId: f.task.id, stopReason: 'completed', output: [{ type: 'text', text: '第二次的不同内容' }] })
  assert.equal(third.action, 'captured')
  assert.equal(third.changed, true)
  assert.equal(foundOf(getTask(f.db, f.task.id).last_message).summary, '第二次的不同内容')
  assert.equal(getTask(f.db, f.task.id).status, 'delivered')
  f.db.close()
})

test('B1：空输出不覆盖已有返回消息（不回写空记录）', async () => {
  const f = await setup()
  f.reporter.report({ taskId: f.task.id, stopReason: 'completed', output: [{ type: 'text', text: '先有正文' }] })
  const done = getTask(f.db, f.task.id)
  assert.equal(foundOf(done.last_message).summary, '先有正文')
  // 已完成任务再收到空输出：跳过，返回消息保持不动
  const later = f.reporter.report({ taskId: f.task.id, stopReason: 'aborted', output: [] })
  assert.equal(later.action, 'skipped')
  assert.equal(foundOf(getTask(f.db, f.task.id).last_message).summary, '先有正文')
  f.db.close()
})

// B1 时序修复：task_report done 会把任务先落到终态，回合真正结束后到达的 settlement
// 之前被状态闸门整条丢掉，导致 done 任务的 last_message 永远为空（真实台账 104/104 全缺）。
test('B1 时序修复：done 之后到达的 settlement 只补写最后消息，不改状态/不通知/不写 settle 行', async () => {
  const f = await setup()
  // 模拟 task_report done 已经在回合中途把任务推到终态
  markDone(f.db, f.task.id)
  const outcome = f.reporter.report({
    taskId: f.task.id,
    sessionId: 'child-1',
    stopReason: 'completed',
    output: [{ type: 'text', text: '做完了，测试全绿。\n第二段也要留下。' }],
    source: 'lifecycle',
  })
  assert.equal(outcome.action, 'captured')
  assert.equal(outcome.from, 'done')
  assert.equal(outcome.changed, true)
  const task = getTask(f.db, f.task.id)
  assert.equal(task.status, 'done')
  assert.equal(foundOf(task.last_message).stored, 'host')
  assert.equal(foundOf(task.last_message).summary, '做完了，测试全绿。 第二段也要留下。')
  // 只落消息：不写 settle 行、不发通知、不释放可写根、不唤醒队列
  assert.deepEqual(f.kinds(), [])
  assert.equal(f.pushed.length, 0)
  assert.deepEqual(f.released, [])
  assert.equal(f.pumped(), 0)
  assert.ok(f.logs.some(([event]) => event === 'task.settle.late-message'))

  // 幂等：同一段正文再来一次不重写（digest 去重）
  const again = f.reporter.report({
    taskId: f.task.id,
    stopReason: 'completed',
    output: [{ type: 'text', text: '做完了，测试全绿。\n第二段也要留下。' }],
  })
  assert.equal(again.action, 'captured')
  assert.equal(again.changed, false)
  f.db.close()
})

test('B1 时序修复：终态上收到空输出不写、不报 captured（维持跳过）', async () => {
  const f = await setup()
  markDone(f.db, f.task.id)
  const outcome = f.reporter.report({ taskId: f.task.id, stopReason: 'completed' })
  assert.equal(outcome.action, 'skipped')
  assert.equal(outcome.reason, 'not-running')
  assert.equal(getTask(f.db, f.task.id).last_message, null)
  assert.deepEqual(f.kinds(), [])
  f.db.close()
})

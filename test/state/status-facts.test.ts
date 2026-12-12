// 状态事实源（status-facts）：单一 caps 表、派生集合、三处历史不一致的回归。
//
// 审计 §2.3 的三处真实不一致在这里各有一条正向用例：1. `RESUME_STATUS` 含 failed（工具层）vs `RESUMABLE` 不含（面板层）——现在都从能力表派生，且 `resumable` 与 `followup` 是两个字段（running 能续派但不迁状态）；
//   2. 「流程终态」（无 failed）与「要释放资源的终态」（有 failed）名字几乎一样——现在叫      `terminal` 与 `releases`，语义各自可断言；3. 面板 stop 用「不含 failed 的终态」判幂等 → 对失败任务点停止会把它改成「已取消」——
//      `stopIsIdempotent` 用 `releases`，这条用例直接锁住行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { CAP_KEYS, STATUS_CAPS, STATUSES, hasCap, sourcesOf, statusesWith } from '../../packages/kernel/src/status-facts.ts'
import {
  ACTIVE_STATUSES, DELETABLE_STATUSES, FOLLOWUP_STATUSES, RETRYABLE_STATUSES, TERMINAL_STATUSES,
  canFollowup, canDelete, followupGate, stopGate, stopIsIdempotent,
} from '../../packages/surfaces-core/src/panel-gates.ts'
import { openLedger, createTask, getTask, transition } from '../../packages/runtime-core/src/ledger.ts'
import { createPanelActions } from '../../packages/surfaces-domain/src/panel-actions.ts'
import { createTools } from '../../packages/surfaces-tools/src/tools.ts'
import { createQueue } from '../../packages/runtime-flow/src/queue.ts'
import { tempDir, sampleBrief, asConfig, asDispatcher } from '../helpers.ts'
// 未知能力位的用例刻意传 'nope'：类型层只收 StatusCap，这里放宽入口复现运行时的 false 行为。
const hasCapLoose = hasCap as (status: unknown, cap: string) => boolean

test('caps 表：10 个状态 × 全部能力字段都是布尔，无遗漏', () => {
  assert.equal(STATUSES.length, 10)
  for (const status of STATUSES) {
    assert.ok(STATUS_CAPS[status], `${status} 缺能力定义`)
    for (const key of CAP_KEYS) {
      assert.equal(typeof STATUS_CAPS[status][key], 'boolean', `${status}.${key}`)
    }
    // 多余字段（拼错的 key）会被静默忽略——这里反过来禁止，避免「写了但没生效」。
    assert.deepEqual(Object.keys(STATUS_CAPS[status]).sort(), [...CAP_KEYS].sort(), `${status} 字段集不一致`)
  }
})

test('hasCap：未知状态一律 false，不抛错', () => {
  assert.equal(hasCap('running', 'active'), true); assert.equal(hasCap('done', 'active'), false)
  assert.equal(hasCap('weird', 'active'), false); assert.equal(hasCap(undefined, 'active'), false)
  assert.equal(hasCapLoose('running', 'nope'), false)
})

test('三处历史不一致已收敛：面板与工具的集合同源（审计 §2.3.2）', () => {
  // ① 续派集合：面板与工具都从能力表派生，不再一个含 failed 一个不含。
  assert.deepEqual([...FOLLOWUP_STATUSES], statusesWith('followup')); assert.equal(FOLLOWUP_STATUSES.includes('failed'), false)
  // running 能续派但不「恢复」（续派不改状态，改了会撞 running → running）。
  assert.equal(hasCap('running', 'followup'), true); assert.equal(hasCap('running', 'resumable'), false)
  assert.deepEqual(statusesWith('resumable'), ['waiting_user', 'waiting_auth', 'delivered'])
  // ② 「流程终态」与「要释放资源的终态」分名：failed 只在后者里。
  assert.deepEqual([...TERMINAL_STATUSES], ['done', 'cancelled', 'orphaned']); assert.equal(hasCap('failed', 'terminal'), false, 'failed 不是流程终态（还能重派）')
  assert.equal(hasCap('failed', 'releases'), true, 'failed 要释放可写根与 goal'); assert.equal(DELETABLE_STATUSES.includes('failed'), true)
  // 但删除判据只看 deletable：失败任务可以删。
  assert.deepEqual([...DELETABLE_STATUSES], statusesWith('deletable'))
  // waiting_user：落点时给的「retry 重派新任务」必须真能执行（等协调者决定的停顿态，两条路都该通）。
  assert.deepEqual([...RETRYABLE_STATUSES], ['waiting_user', 'failed', 'orphaned'])
  assert.equal(hasCap('waiting_user', 'retryable'), true)
  assert.equal(hasCap('waiting_user', 'waiting'), true, '开 retry 不等于不再等协调者决定')
  assert.deepEqual([...ACTIVE_STATUSES], statusesWith('active'))
})

test('③ 失败任务点「停止」是幂等成功，不再被改成「已取消」（审计 §2.3.2 第 3 条）', () => {
  // 纯函数层：failed 已收尾 → already。
  assert.equal(stopIsIdempotent({ status: 'failed' }), true)
  assert.equal(stopIsIdempotent({ status: 'orphaned' }), true)
  assert.equal(stopIsIdempotent({ status: 'done' }), true); assert.equal(stopIsIdempotent({ status: 'running' }), false)
  assert.equal(stopIsIdempotent({ status: 'delivered' }), false)
  assert.deepEqual(stopGate(undefined), { ok: false, already: false, reason: 'not_found' }); assert.deepEqual(stopGate({ status: 'failed' }), { ok: true, already: true, reason: null })
})

test('③ 端到端：面板 stop 对 failed 任务返回 already:true，状态仍是 failed', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '失败的' }), coordinatorSession: 's-1' })!
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  transition(db, task.id, 'failed', { error: '子会话异常结束' })
  const panel = createPanelActions({
    db,
    dispatcher: { async send() {}, async stop() { throw new Error('不该调 dispatcher.stop') } },
    queue: { remove() {}, async pump() {}, async enqueueAndPump() { return { task: undefined, position: 0 } } },
    config: {}, coordinatorStatus: () => ({ id: 's-1', live: true }), logger: { log() {} },
  })
  const stopped = await panel.stop(task.id) as { ok: boolean; already?: boolean; status: string }
  assert.equal(stopped.ok, true); assert.equal(stopped.already, true)
  assert.equal(stopped.status, 'failed')
  // 关键回归：状态没被改成 cancelled，失败信息还在。
  assert.equal(getTask(db, task.id)!.status, 'failed')
  db.close()
})

test('③ 端到端：工具 task_stop 对 failed 任务给「已结束」，不改状态', async () => {
  const db = await openLedger(tempDir())
  const task = createTask(db, { brief: sampleBrief({ title: '失败的' }), coordinatorSession: 's-1' })!
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  transition(db, task.id, 'failed', { error: '子会话异常结束' })
  const tools = Object.fromEntries(createTools({
    db,
    dispatcher: asDispatcher({ async stop() { throw new Error('不该调 dispatcher.stop') } }),
    queue: createQueue({
      db,
      dispatcher: { async spawn() { return { id: 's-1', name: 'w', sessionId: 's-1', target: 's-1' } }, stop() {} },
      config: {},
    }),
    notifier: { push() {} }, config: asConfig({}),
    coordinatorStatus: () => ({ id: 's-1', live: true }), logger: { log() {} },
  }).map(tool => [tool.name, tool]))
  const text = String(await tools.task_message.execute({ action: 'stop', task_id: task.id }, { agent: { id: 's-1' } }))
  assert.match(text, /已结束/); assert.match(text, /失败/)
  assert.equal(getTask(db, task.id)!.status, 'failed')
  db.close()
})

test('followupGate：failed/orphaned 各给专门 reason，不落泛化 not_followable', () => {
  assert.deepEqual(followupGate({ status: 'failed', target: 'c-1' }), { ok: false, reason: 'failed' }); assert.deepEqual(followupGate({ status: 'orphaned', target: 'c-1' }), { ok: false, reason: 'ended' })
  assert.equal(canFollowup({ status: 'running', target: 'c-1' }), true)
  // 状态在能力表里能续派但没有子会话 → no_session（面板据此显示「无会话」而不是「不能续派」）。
  assert.deepEqual(followupGate({ status: 'running', target: null }), { ok: false, reason: 'no_session' })
})

test('deleteGate 与能力表一致：活跃不可删、失败可删', () => {
  assert.equal(canDelete({ status: 'running' }), false); assert.equal(canDelete({ status: 'failed' }), true)
  assert.equal(canDelete({ status: 'done' }), true); assert.equal(canDelete({ status: 'done' }, { activeDependents: 2 }), false)
})

test('转移表与能力表自洽：每条边都从「能续派/能推进」的状态出发', () => {
  for (const status of STATUSES) {
    if (STATUS_CAPS[status].terminal) assert.equal(STATUS_CAPS[status].followup, false)
    if (STATUS_CAPS[status].releases) assert.equal(STATUS_CAPS[status].active, false, `${status} 要释放资源，不该还算活跃`)
  }
  // 每个非入口状态都有入边。
  for (const status of STATUSES.filter(item => item !== 'waiting_dep')) {
    assert.ok(sourcesOf(status).length > 0, `${status} 没有入边`)
  }
})
/** 扫三个包源码，跳过「允许出现状态字面量」的事实表/文案表/卡片映射（按文件名豁免，不看目录）。 */
function* scannedSources(): Generator<{ path: string; text: string }> {
  const allowed = new Set(['status-facts.ts', 'state.ts', 'card.ts'])
  const ROOTS = ['packages/kernel/src', 'packages/pack/src', 'packages/runtime-core/src', 'packages/runtime-agents/src', 'packages/runtime-task/src', 'packages/runtime-flow/src', 'packages/surfaces-core/src', 'packages/surfaces-domain/src', 'packages/surfaces-host/src', 'packages/surfaces-tools/src']
  for (const root of ROOTS) {
    for (const file of readdirSync(new URL(`../../${root}`, import.meta.url), { recursive: true }).map(String)) {
      if (!file.endsWith('.js') && !file.endsWith('.ts')) continue
      if (allowed.has(file.split(/[\\/]/).pop() ?? '')) continue
      yield { path: `${root}/${file}`, text: readFileSync(new URL(`../../${root}/${file}`, import.meta.url), 'utf8') }
    }
  }
}

test('静态断言：源码里不再有本地状态集合（审计 §2.3.4 的验证项）', () => {
  const offenders: string[] = []
  for (const { path, text } of scannedSources()) {
    // 「new Set([... 'waiting_xxx' ...])」这种本地集合一律不允许。
    if (/new Set\(\[[^\]]*'waiting_(?:dep|user|auth)'[^\]]*\]\)/.test(text)) offenders.push(path)
  }
  assert.deepEqual(offenders, [], `这些文件还在自己写状态集合：${offenders.join('、')}`)
})

test('静态断言：状态字面量只出现在事实表/文案表/卡片映射里', () => {
  const statuses = ['waiting_dep', 'waiting_user', 'waiting_auth', 'delivered', 'orphaned']
  const offenders: string[] = []
  for (const { path, text } of scannedSources()) {
    // 只查「多个状态一起出现在同一行」的硬编码列表（单点判断如 `status === 'delivered'` 是允许的语义判断）。
    for (const line of text.split('\n')) {
      const hits = statuses.filter(status => line.includes(`'${status}'`))
      if (hits.length >= 2) offenders.push(`${path}: ${line.trim().slice(0, 80)}`)
    }
  }
  assert.deepEqual(offenders, [], `这些位置把多个状态写在同一行：\n${offenders.join('\n')}`)
})

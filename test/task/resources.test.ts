// 任务资源事实源与统一释放计划（task/resources.ts + task/commit.ts）。
//
// 这两层只回答两个问题：1) 这个任务此刻**可能占着**哪些资源？（heldResources，纯读台账字段）2) 迁到目标状态后，**按策略**该对哪些资源做什么？（planRelease，纯函数）真正碰资源的是 applyReleasePlan：端口一个个执行、单个失败不阻断其余。
import test from 'node:test'
import assert from 'node:assert/strict'
import { heldResources, planRelease, resourceAction, sessionIdOf } from '../../packages/runtime-task/src/task/resources.ts'
import type { ReleaseOp, ResourceAction, ResourceKind, ResourceTask } from '../../packages/runtime-task/src/task/resources.ts'
import { applyReleasePlan, convergeReleaseResources } from '../../packages/runtime-task/src/task/commit.ts'
import type { Task } from '../../packages/runtime-core/src/ledger.ts'
type ResourceTaskFixture = ResourceTask & { status?: string; worktree_path?: string | null }
const task = (overrides: Partial<ResourceTaskFixture> = {}): ResourceTaskFixture => ({
  id: 't-1', status: 'running', session_id: 'c-1', target: 'c-1', goal_state: { phase: 'active' },
  worktree_state: 'created', worktree_path: '/repo/.agents/worktrees/t-1', ...overrides,
})
// convergeReleaseResources 的入参契约是完整 Task 行；这里只造它真正读的字段，用局部断言收窄。
const asTask = (value: object): Task => value as Task
// 未知状态用例刻意传 undefined：类型层只收 string，这里放宽入口复现运行时的 keep 行为。
const resourceActionLoose = resourceAction as (kind: ResourceKind, status: string | undefined) => ResourceAction
const kindsOf = (plan: readonly ReleaseOp[]): string[] => plan.map(op => `${op.kind}:${op.action}`)

test('释放策略：交付只放写根；真终态按 done/其它收口 goal 并清理占位与检出', () => {
  // 两段式终态：delivered 交付即放手（同目录才能新派），但会话 / goal 仍留给追问与确认。
  assert.deepEqual(kindsOf(planRelease(task(), 'delivered')), ['writeRoots:release'])
  assert.deepEqual(kindsOf(planRelease(task({ status: 'done' }), 'done')), [
    'writeHold:release', 'writeRoots:release', 'goal:complete', 'checkout:cleanup',
  ])
  for (const status of ['failed', 'cancelled', 'orphaned']) {
    assert.deepEqual(kindsOf(planRelease(task({ status }), status)), [
      'writeHold:release', 'writeRoots:release', 'goal:clear', 'checkout:cleanup',
    ], `${status} 应释放写占位/写根、清 goal 与检出`)
  }
  // 还在路上的状态一律不动：追问 / 续跑要复用原会话、原写根与原 goal。
  for (const status of ['waiting_dep', 'pending', 'running', 'waiting_user', 'waiting_auth']) {
    assert.deepEqual(planRelease(task({ status }), status), [], `${status} 不应释放任何资源`)
  }
})

test('heldResources：没有子会话的任务只可能占着写占位', () => {
  assert.deepEqual(heldResources(task({ status: 'pending', session_id: null, target: null, goal_state: null, worktree_state: null })), {
    writeHold: true, writeRoots: false, goal: false, checkout: false,
  })
  // 有会话：写根 / goal 可能在；检出只在 liveCheckout 状态算占着。
  assert.deepEqual(heldResources(task()), { writeHold: true, writeRoots: true, goal: true, checkout: true })
  assert.equal(heldResources(task({ worktree_state: 'cleaned' })).checkout, false, '已清理的检出不算还占着')
  assert.equal(heldResources(task({ status: 'waiting_dep', session_id: null, target: undefined, goal_state: null })).goal, false)
  // 队列位不算释放计划的一部分：内存队列由 queue.ts 自己在派发/停止时 remove（重启即空）。
  assert.deepEqual(kindsOf(planRelease(task({ status: 'pending', session_id: null, target: null, goal_state: null }), 'cancelled')), [
    'writeHold:release', 'checkout:cleanup',
  ])
})

test('sessionIdOf：字符串原样，任务行取 session_id，再退回 target', () => {
  assert.equal(sessionIdOf('c-9'), 'c-9')
  assert.equal(sessionIdOf({ session_id: 'c-1', target: 'c-2' }), 'c-1')
  assert.equal(sessionIdOf({ session_id: null, target: 'c-2' }), 'c-2')
})

test('applyReleasePlan：逐项执行，单个端口抛错不阻断后续释放', () => {
  const called: string[] = []
  const failures: string[] = []
  const results = applyReleasePlan(planRelease(task(), 'failed'), {
    writeHold: () => called.push('hold'),
    writeRoots: () => { throw new Error('写根释放炸了') },
    goal: (op: ReleaseOp) => called.push(`goal:${op.action}`),
    checkout: () => called.push('checkout'),
  }, { onError: (error, op) => failures.push(`${op.kind}:${error instanceof Error ? error.message : String(error)}`) })
  assert.deepEqual(called, ['hold', 'goal:clear', 'checkout'], '写根失败后仍要继续收口 goal 与清理检出')
  assert.deepEqual(failures, ['writeRoots:写根释放炸了'])
  assert.deepEqual(results.map(result => `${result.kind}:${result.outcome}`), [
    'writeHold:applied', 'writeRoots:failed', 'goal:applied', 'checkout:applied',
  ])
  // 没注入端口 = 明确跳过，不猜也不抛。
  assert.equal(applyReleasePlan(planRelease(task(), 'failed'), {}).every(result => result.outcome === 'skipped'), true)
})

test('convergeReleaseResources：只补放终态里仍持有的 goal / 检出（崩溃窗口收敛）', () => {
  const calls: string[] = []
  const ports = {
    goal: (op: ReleaseOp) => calls.push(`${op.taskId}:goal:${op.action}`),
    checkout: (op: ReleaseOp) => calls.push(`${op.taskId}:checkout`),
  }
  const reports = convergeReleaseResources({
    tasks: [
      asTask(task({ id: 'a', status: 'failed' })),
      // 已经被正常收口过：goal 镜像 cleared、检出 cleaned → 不重复动。
      asTask(task({ id: 'b', status: 'failed', goal_state: { phase: 'cleared' }, worktree_state: 'cleaned' })),
      // 已交付待确认还没有释放检出（也不该在启动时清）。
      asTask(task({ id: 'c', status: 'delivered' })),
      asTask(task({ id: 'd', status: 'done' })),
      asTask(task({ id: 'e', status: 'running' })),
    ],
    ports,
  })
  assert.deepEqual(calls, ['a:goal:clear', 'a:checkout', 'd:goal:complete', 'd:checkout'])
  assert.deepEqual(reports.map(report => report.taskId), ['a', 'd'])
})

test('resourceAction：未知状态一律 keep，策略不猜', () => {
  assert.equal(resourceAction('goal', 'weird'), 'keep'); assert.equal(resourceActionLoose('goal', undefined), 'keep')
  assert.equal(resourceAction('checkout', 'delivered'), 'keep'); assert.equal(resourceAction('goal', 'done'), 'complete')
})

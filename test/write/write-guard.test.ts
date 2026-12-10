// 同写域并发防护（0.16）：纯函数 + task_create 集成回归。
//
// 事故：协调者在同一个 target 目录并发派了两个未隔离任务，两个子会话同时写同一份工作树。
// 这里锁住四件事：默认拒绝、四条出路（task_message action:close / dependsOn 串行 / worktree / allowConcurrent）、
// 降级配置（warn / off）、以及既有合法场景不受影响。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  openLedger,
  createTask as createTaskUnchecked,
  getTask as getTaskUnchecked,
  listTasks,
  transition as transitionUnchecked,
} from '../../src/ledger.ts'
import type { Task, TaskCreateOptions, TransitionPatch } from '../../src/ledger.ts'
import type { TaskStatus } from '../../src/status-facts.ts'
import { createTools } from '../../src/tools.ts'
import type { ToolDefinition } from '../../src/tool-kit.ts'
import { createQueue } from '../../src/queue.ts'
import {
  DEFAULT_SAME_DIR_GUARD, ISOLATED_WORKTREE_STATES, SAME_DIR_GUARD_MODES, checkoutConflicts, checkoutRejection,
  decideFollowupGuard, decideRegrantGuard, decideWriteGuard, deliveredTask as deliveredTaskOf, downstreamSerializedIds, guardModeOf,
  isolatedTask as isolatedTaskOf, normalizePath, occupiesCheckout as occupiesCheckoutOf, occupiesTarget as occupiesTargetOf,
  occupiesTargetOnFollowup as occupiesTargetOnFollowupOf, pathWithin, pathsOverlap,
  sameDirRejection, scopeRejection, scopesOverlap, serializedIdsOf, taskTargetDir as taskTargetDirOf,
} from '../../src/write/guard.ts'
import type { TaskLike } from '../../src/write/guard.ts'
import type { WorktreeService } from '../../src/tools/deps.ts'
import { loadConfig } from '../../src/config.ts'
import type { ConfigShape } from '../../src/config.ts'
import { renderCoordinatorPolicy } from '../../index.ts'
import { __resetHolds, isWriteHeld } from '../../src/write/hold.ts'
import { asConfig, asDispatcher, tempDir, sampleBrief, endReportedTurn } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言这些调用必然成功（运行时行为不变）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const getTask = (db: DatabaseSync, id: string): Task => getTaskUnchecked(db, id)!
const transition = (db: DatabaseSync, id: string, to: TaskStatus, patch?: TransitionPatch): Task => transitionUnchecked(db, id, to, patch)!

// node:sqlite 的 get() 返回 unknown：按查询列形状在测试内显式收窄（不引入 any）。
const rowOf = <T>(value: unknown): T => value as T

/** 纯判定只读任务行的少数字段；夹具按用例局部构造（缺省字段运行时不读），在此一次收窄入口。 */
type TaskFixture = Partial<TaskLike> & { id?: string, title?: string, [key: string]: unknown }
const asTaskLike = (task: TaskFixture): TaskLike => task as TaskLike
const asTasks = (tasks: readonly TaskFixture[]): TaskLike[] => tasks.map(asTaskLike)
const occupiesTarget = (task: TaskFixture): boolean => occupiesTargetOf(asTaskLike(task))
const occupiesTargetOnFollowup = (task: TaskFixture): boolean => occupiesTargetOnFollowupOf(asTaskLike(task))
const occupiesCheckout = (task: TaskFixture): boolean => occupiesCheckoutOf(asTaskLike(task))
const deliveredTask = (task: TaskFixture): boolean => deliveredTaskOf(asTaskLike(task))
const isolatedTask = (task: TaskFixture): boolean => isolatedTaskOf(asTaskLike(task))
const taskTargetDir = (task: TaskFixture): string => taskTargetDirOf(asTaskLike(task))

/** 工具 execute 的返回值在类型上是 unknown；测试统一按文本消费（与生产 render 行为一致）。 */
type StringTool = Omit<ToolDefinition, 'execute'> & {
  execute: (args?: Parameters<ToolDefinition['execute']>[0], exec?: Parameters<ToolDefinition['execute']>[1]) => Promise<string>
}

/** 等到条件成立（工具链路里有若干 await，setImmediate 轮询足够）。 */
const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => { setImmediate(resolve) })
  }
  assert.fail(`等待超时：${label}`)
}

// —— 一、纯函数 ——

test('路径归一与包含判定：相等/父子目录算重叠，兄弟目录不算；Windows 大小写不敏感', () => {
  // 归一的口径是「去掉尾部分隔符」，不是「一定得到 POSIX 形式」：Windows 上 resolve('/a/b/')
  // 会补盘符（c:\a\b），钉死字面量只在 macOS/Linux 成立。这里断不变量：两种写法归一后相等，
  // 且结果不带尾部分隔符（大小写不敏感由 win32 分支保证，见下方跨平台用例）。
  assert.equal(normalizePath('/a/b/'), normalizePath('/a/b'))
  assert.doesNotMatch(normalizePath('/a/b/'), /[\\/]$/)
  assert.equal(pathsOverlap('/a/b', '/a/b'), true)
  assert.equal(pathsOverlap('/a/b', '/a/b/c'), true)
  assert.equal(pathsOverlap('/a/b/c', '/a/b'), true)
  assert.equal(pathsOverlap('/a/bc', '/a/b'), false)
  assert.equal(pathsOverlap('', '/a/b'), false)
  assert.equal(pathsOverlap(undefined, '/a/b'), false)
  // 单向包含（隔离任务只看「别人是否写进我的检出」，不看「我是否在别人目录里」）。
  assert.equal(pathWithin('/a/b/c', '/a/b'), true)
  assert.equal(pathWithin('/a/b', '/a/b'), true)
  assert.equal(pathWithin('/a/b', '/a/b/c'), false, '方向必须单向：父目录不算在子目录里')
  assert.equal(pathWithin('/a/bc', '/a/b'), false)
  assert.equal(pathWithin('', '/a/b'), false)
  assert.equal(pathsOverlap('/a/b', '/a/b/c'), pathWithin('/a/b', '/a/b/c') || pathWithin('/a/b/c', '/a/b'))
})

test('写域重叠：相等或父子目录；空值与不相关路径不算', () => {
  assert.equal(scopesOverlap('src/api', 'src/api'), true)
  assert.equal(scopesOverlap('src/api', 'src'), true)
  assert.equal(scopesOverlap('src', 'src/api'), true)
  assert.equal(scopesOverlap('src/api', 'src/app'), false)
  assert.equal(scopesOverlap('', 'src'), false)
  assert.equal(scopesOverlap('src\\api\\', 'src/api'), true)
})

test('占用判定：只读任务与隔离任务不占写域；计划任务照常占（批准后会转可写）', () => {
  assert.equal(occupiesTarget({ read_only: false, worktree_state: 'none' }), true)
  assert.equal(occupiesTarget({ read_only: true, worktree_state: 'none' }), false)
  assert.equal(occupiesTarget({ read_only: false, worktree_state: 'created' }), false)
  assert.equal(occupiesTarget({ read_only: false, worktree_state: 'reused' }), false)
  assert.equal(occupiesTarget({ read_only: false, plan_first: true, worktree_state: 'none' }), true)
})

test('占用判定：已交付待确认不占目录（写根已释放），但追问视角仍算潜在写者', () => {
  assert.equal(deliveredTask({ status: 'delivered' }), true)
  assert.equal(deliveredTask({ status: 'running' }), false)
  assert.equal(occupiesTarget({ status: 'delivered', read_only: false, worktree_state: 'none' }), false)
  assert.equal(occupiesTarget({ status: 'running', read_only: false, worktree_state: 'none' }), true)
  // 追问会让原会话重新拿到写根，所以判追问冲突时它必须算一方（否则两条 delivered 会一起开工）。
  assert.equal(occupiesTargetOnFollowup({ status: 'delivered', read_only: false, worktree_state: 'none' }), true)
  assert.equal(occupiesTargetOnFollowup({ status: 'delivered', read_only: true, worktree_state: 'none' }), false)
})

// 回归（P1）：requested 是「派发时建检出」的待建状态，target_dir 还没换算成检出目录，
// 但任务注定在检出里跑、不碰原目录。曾因 isolatedTask 只认 created/reused 而误拦同目录合法任务。
test('占用判定：requested（待建检出）也算已隔离，不占原目录；degraded 仍占（降级后仍在原工作树写）', () => {
  assert.deepEqual([...ISOLATED_WORKTREE_STATES], ['requested', 'created', 'reused'])
  for (const state of ISOLATED_WORKTREE_STATES) {
    assert.equal(isolatedTask({ worktree_state: state }), true, `${state} 应算已隔离`)
    assert.equal(occupiesTarget({ read_only: false, worktree_state: state }), false, `${state} 不应占原目录`)
  }
  // degraded 看起来像开了隔离，实际降级后仍在原工作树写 —— 必须继续占目录。
  assert.equal(isolatedTask({ worktree_state: 'degraded' }), false)
  assert.equal(occupiesTarget({ read_only: false, worktree_state: 'degraded' }), true)
  // 未隔离（none）与异常态照常占目录。
  for (const state of ['none', 'failed', 'cleaned', undefined]) {
    assert.equal(occupiesTarget({ read_only: false, worktree_state: state }), true, `${state} 应占目录`)
  }
})

test('判定：requested 的隔离任务不算冲突方，同目录新任务放行（含 waiting_dep 的待建检出）', () => {
  // 隔离任务因 dependsOn 停在 waiting_dep，worktree_state 仍是 requested，target_dir 还是原目录。
  const tasks: TaskFixture[] = [{ id: 't-iso', title: '隔离任务', status: 'waiting_dep', target_dir: '/repo', worktree_state: 'requested' }]
  const result = decideWriteGuard({ tasks: asTasks(tasks), target: '/repo' })
  assert.equal(result.action, 'pass')
  assert.deepEqual(result.targetConflicts, [])
  // 同一份台账里若换成未隔离任务，仍必须拒绝（确认放行只针对隔离状态）。
  const plain = decideWriteGuard({ tasks: asTasks([{ ...tasks[0], worktree_state: 'none' }]), target: '/repo' })
  assert.equal(plain.action, 'reject')
})

test('target 取值：优先 target_dir（隔离任务已换算成检出目录），退回 brief.target', () => {
  assert.equal(taskTargetDir({ target_dir: '/a', brief: { target: '/b' } }), '/a')
  assert.equal(taskTargetDir({ target_dir: null, brief: { target: '/b' } }), '/b')
  assert.equal(taskTargetDir({ target_dir: '  ', brief: {} }), '')
})

test('dependsOn 祖先集合：含间接前置，不存在的 id 也记账但不炸', () => {
  const tasks: TaskFixture[] = [
    { id: 't-a', depends_on: [] },
    { id: 't-b', depends_on: ['t-a'] },
  ]
  const ids = serializedIdsOf(asTasks(tasks), ['t-b', 't-missing'])
  assert.deepEqual([...ids].sort(), ['t-a', 't-b', 't-missing'])
})

test('检出占用（P0-2）：有路径且活跃才算占用；cleaned/终态/无路径都不算', () => {
  const checkout = '/repo/.agents/worktrees/t-1'
  assert.equal(occupiesCheckout({ status: 'running', worktree_state: 'created', worktree_path: checkout }), true)
  // pending / waiting_dep / delivered 都会在之后写这份检出，同样算占用（追问会让 delivered 重新拿到写根）。
  const occupyingStatuses: TaskStatus[] = ['pending', 'waiting_dep', 'waiting_user', 'waiting_auth', 'delivered']
  for (const status of occupyingStatuses) {
    assert.equal(occupiesCheckout({ status, worktree_state: 'reused', worktree_path: checkout }), true, status)
  }
  const terminalStatuses: TaskStatus[] = ['done', 'failed', 'cancelled', 'orphaned']
  for (const status of terminalStatuses) {
    assert.equal(occupiesCheckout({ status, worktree_state: 'created', worktree_path: checkout }), false, status)
  }
  assert.equal(occupiesCheckout({ status: 'running', worktree_state: 'none', worktree_path: null }), false)
  // cleaned 只在终态发生（目录已删 + 状态已释放），没有路径可写。
  assert.equal(occupiesCheckout({ status: 'done', worktree_state: 'cleaned', worktree_path: checkout }), false)

  const tasks: TaskFixture[] = [
    { id: 't-a', title: '占着', status: 'running', worktree_state: 'created', worktree_path: checkout },
    { id: 't-b', title: '串行前置', status: 'delivered', worktree_state: 'created', worktree_path: checkout },
    { id: 't-c', title: '别的检出', status: 'running', worktree_state: 'created', worktree_path: '/repo/.agents/worktrees/t-2' },
    { id: 't-d', title: '已完成', status: 'done', worktree_state: 'created', worktree_path: checkout },
  ]
  const hits = checkoutConflicts(asTasks(tasks), { path: checkout })
  assert.deepEqual(hits.map(item => item.task.id), ['t-a', 't-b'])
  // dependsOn 串行前置不算冲突（新任务会等它 done 才派发）。
  assert.deepEqual(
    checkoutConflicts(asTasks(tasks), { path: checkout, serializedIds: new Set(['t-b']) }).map(item => item.task.id),
    ['t-a'],
  )
  const text = checkoutRejection({ path: checkout, conflicts: [{ task: asTaskLike(tasks[0]), path: checkout }] })
  assert.match(text, /worktreeMode:"continue"/)
  assert.match(text, /dependsOn/)
  assert.match(text, /worktreeMode:"new"/)
})

test('下游串行集合：间接下游也算（它们只在本任务 done 后才派发，追问不会与它们并发）', () => {
  const tasks: TaskFixture[] = [
    { id: 't-a', depends_on: [] },
    { id: 't-b', depends_on: ['t-a'] },
    { id: 't-c', depends_on: ['t-b'] },
    { id: 't-x', depends_on: [] },
  ]
  assert.deepEqual([...downstreamSerializedIds(asTasks(tasks), 't-a')].sort(), ['t-b', 't-c'])
  assert.deepEqual([...downstreamSerializedIds(asTasks(tasks), 't-x')], [])
  assert.deepEqual([...downstreamSerializedIds(asTasks(tasks), 't-missing')], [])
})

test('追问复判：delivered 交付后写根已释放，同目录被别人占着就拒绝（并给两条可执行出路）', () => {
  const delivered: TaskFixture = { id: 't-a', title: '已交付', status: 'delivered', target_dir: '/repo', write_scopes: [] }
  const runner: TaskFixture = { id: 't-b', title: '在跑', status: 'running', target_dir: '/repo', write_scopes: [] }

  // 没人占 → 放行。
  const alone = decideFollowupGuard({ tasks: asTasks([delivered]), task: asTaskLike(delivered) })
  assert.equal(alone.action, 'pass')
  assert.equal(alone.text, '')

  // running 占着同目录 → 拒绝，文案必须能直接照着做。
  const blocked = decideFollowupGuard({ tasks: asTasks([delivered, runner]), task: asTaskLike(delivered) })
  assert.equal(blocked.action, 'reject')
  assert.match(blocked.text, /正在跑|在跑/)
  assert.match(blocked.text, /close/)
  assert.match(blocked.text, /stop/)
  assert.match(blocked.text, /worktree:true/)
  assert.doesNotMatch(blocked.text, /allowConcurrent/)

  // 两条 delivered 同目录：先追问的那条也会被另一条挡住（它随时能被追问重新拿到写根）。
  const peer: TaskFixture = { id: 't-c', title: '同样待确认', status: 'delivered', target_dir: '/repo', write_scopes: [] }
  assert.equal(decideFollowupGuard({ tasks: asTasks([delivered, peer]), task: asTaskLike(delivered) }).action, 'reject')

  // 下游 dependsOn 任务不算（只在本任务 done 后才派发）。
  const downstream: TaskFixture = { id: 't-d', title: '下游', status: 'running', target_dir: '/repo', depends_on: ['t-a'] }
  assert.equal(decideFollowupGuard({ tasks: asTasks([delivered, downstream]), task: asTaskLike(delivered) }).action, 'pass')

  // 只读任务不判；off 不判；warn 放行但带风险行。
  const ro: TaskFixture = { id: 't-r', title: '只读', status: 'delivered', target_dir: '/repo', read_only: true }
  assert.equal(decideFollowupGuard({ tasks: asTasks([ro, runner]), task: asTaskLike(ro) }).action, 'pass')
  assert.equal(decideFollowupGuard({ tasks: asTasks([delivered, runner]), task: asTaskLike(delivered), mode: 'off' }).action, 'pass')
  const warn = decideFollowupGuard({ tasks: asTasks([delivered, runner]), task: asTaskLike(delivered), mode: 'warn' })
  assert.equal(warn.action, 'pass')
  assert.match(warn.note, /并发风险/)

  // 不是 delivered 的状态不走这条复判（running 本来就占着写域，判定在 task_create 那侧）。
  const running: TaskFixture = { ...runner, id: 't-b', target_dir: '/repo' }
  assert.equal(decideFollowupGuard({ tasks: asTasks([running, delivered, { ...delivered, id: 't-e' }]), task: asTaskLike(running) }).action, 'pass')

  // 隔离任务：写域是检出目录，另一条任务占着同一份检出也必须拒绝。
  const isolatedDelivered: TaskFixture = {
    id: 't-i', title: '待确认隔离', status: 'delivered', target_dir: '/repo/.agents/worktrees/t-i',
    worktree_state: 'created', worktree_path: '/repo/.agents/worktrees/t-i', write_scopes: [],
  }
  const otherInSameCheckout: TaskFixture = {
    id: 't-j', title: '同检出在跑', status: 'running', target_dir: '/repo/.agents/worktrees/t-i',
    worktree_state: 'reused', worktree_path: '/repo/.agents/worktrees/t-i', write_scopes: [],
  }
  const isolatedGuard = decideFollowupGuard({ tasks: asTasks([isolatedDelivered, otherInSameCheckout]), task: asTaskLike(isolatedDelivered) })
  assert.equal(isolatedGuard.action, 'reject')
  assert.match(isolatedGuard.text, /同一个检出/)
  assert.equal(isolatedGuard.checkoutConflicts.length, 1)
})

// 回归（v0.34.x）：隔离任务的「重新拿写根」（resume / 追问 / 派发）只看检出，不看原 target。
// 事故形态：仓库根任务在跑，隔离任务的检出建在仓库根内（`<repo>/.agents/worktrees/<t>`），
// 旧口径把「仓库根 ⊃ 检出目录」的父子包含当同写域 → 隔离任务的 resume/追问被仓库根任务挡住，
// 只能等仓库根任务收尾（用户原话：「看起来续跑写域判定有问题」）。
test('回归：隔离任务 resume/追问不被仓库根任务误拦；同一检出仍然拦', () => {
  const root = '/repo'
  const checkout = '/repo/.agents/worktrees/t-iso'
  // 仓库根任务：target 就是仓库根，正在跑（占着仓库根）。
  const rootTask: TaskFixture = { id: 't-root', title: '仓库根任务', status: 'running', target_dir: root, write_scopes: [] }
  // 隔离任务：派发后 target_dir 已换算成检出目录，写域就是这份检出。
  const isolated: TaskFixture = {
    id: 't-iso', title: '隔离任务', status: 'failed', target_dir: checkout,
    worktree_state: 'created', worktree_path: checkout, write_scopes: [],
  }
  const resumed = decideRegrantGuard({ tasks: asTasks([rootTask, isolated]), task: asTaskLike(isolated), kind: 'resume' })
  assert.equal(resumed.action, 'pass', resumed.text)
  assert.deepEqual(resumed.targetConflicts, [])
  assert.deepEqual(resumed.checkoutConflicts, [])
  // 追问（delivered → running）同口径：交付过的隔离任务也只在检出里写。
  const deliveredIsolated: TaskFixture = { ...isolated, status: 'delivered' }
  const followed = decideFollowupGuard({ tasks: asTasks([rootTask, deliveredIsolated]), task: asTaskLike(deliveredIsolated) })
  assert.equal(followed.action, 'pass', followed.text)
  // requested（待建检出）的 target_dir 还是仓库根，但任务注定在检出里跑，同样不被拦。
  const requested: TaskFixture = {
    id: 't-req', title: '待建检出', status: 'failed', target_dir: root,
    worktree_state: 'requested', worktree_path: '/repo/.agents/worktrees/t-req', write_scopes: [],
  }
  assert.equal(decideRegrantGuard({ tasks: asTasks([rootTask, requested]), task: asTaskLike(requested), kind: 'resume' }).action, 'pass')

  // 同一份检出仍然拒绝（含 worktreeMode:'continue' 复用）：两个子会话写同一份检出会踩 git 索引。
  const otherInSameCheckout: TaskFixture = {
    id: 't-reuse', title: '复用同检出', status: 'running', target_dir: checkout,
    worktree_state: 'reused', worktree_path: checkout, write_scopes: [],
  }
  const sameCheckout = decideRegrantGuard({ tasks: asTasks([rootTask, otherInSameCheckout, isolated]), task: asTaskLike(isolated), kind: 'resume' })
  assert.equal(sameCheckout.action, 'reject')
  assert.match(sameCheckout.text, /同一个检出/)
  assert.deepEqual(sameCheckout.checkoutConflicts.map(({ task }) => task.id), ['t-reuse'])
  // 别人直接写进这份检出（target 落在检出内）是真冲突，不能一起放过。
  const intoCheckout: TaskFixture = { id: 't-in', title: '写进检出', status: 'running', target_dir: '/repo/.agents/worktrees/t-iso/pkg', write_scopes: [] }
  const nested = decideRegrantGuard({ tasks: asTasks([intoCheckout, isolated]), task: asTaskLike(isolated), kind: 'resume' })
  assert.equal(nested.action, 'reject')
  assert.deepEqual(nested.targetConflicts.map(({ task }) => task.id), ['t-in'])

  // 非隔离任务的口径不变：同目录 / 父子包含照样拒绝。
  const plainFailed: TaskFixture = { id: 't-plain', title: '普通失败', status: 'failed', target_dir: '/repo/pkg' }
  const plainBlocked = decideRegrantGuard({ tasks: asTasks([rootTask, plainFailed]), task: asTaskLike(plainFailed), kind: 'resume' })
  assert.equal(plainBlocked.action, 'reject')
  assert.match(plainBlocked.text, /不能续跑/)
  assert.deepEqual(plainBlocked.targetConflicts.map(({ task }) => task.id), ['t-root'])
})

test('判定：require 档冲突即拒绝；allowConcurrent 放行并带风险标注', () => {
  const tasks: TaskFixture[] = [{ id: 't-old', title: '旧任务', status: 'running', target_dir: '/repo', write_scopes: [] }]
  const rejected = decideWriteGuard({ tasks: asTasks(tasks), target: '/repo' })
  assert.equal(rejected.action, 'reject')
  assert.equal(rejected.mode, 'require')
  assert.match(rejected.text, /未创建任务/)
  assert.match(rejected.text, /action: 'close'/)
  assert.match(rejected.text, /worktree:true/)
  assert.match(rejected.text, /allowConcurrent:true/)
  assert.match(rejected.text, /旧任务/)

  const allowed = decideWriteGuard({ tasks: asTasks(tasks), target: '/repo', allowConcurrent: true })
  assert.equal(allowed.action, 'pass')
  assert.match(allowed.note, /并发风险/)
  assert.match(allowed.note, /allowConcurrent:true/)
})

test('判定：warn 档照常创建但留强警告；off 档完全不判', () => {
  const tasks: TaskFixture[] = [{ id: 't-old', title: '旧任务', status: 'running', target_dir: '/repo' }]
  const warn = decideWriteGuard({ tasks: asTasks(tasks), target: '/repo', mode: 'warn' })
  assert.equal(warn.action, 'pass')
  assert.match(warn.note, /sameDirGuard="warn"/)
  assert.match(warn.note, /本应拒绝/)
  const off = decideWriteGuard({ tasks: asTasks(tasks), target: '/repo', mode: 'off' })
  assert.equal(off.action, 'pass')
  assert.equal(off.note, '')
  assert.deepEqual(off.targetConflicts, [])
})

test('判定：只读/隔离任务不算冲突方；dependsOn 链上的前置也不算', () => {
  const tasks: TaskFixture[] = [
    { id: 't-ro', title: '只读', status: 'running', target_dir: '/repo', read_only: true },
    { id: 't-wt', title: '隔离', status: 'running', target_dir: '/repo', worktree_state: 'created' },
  ]
  assert.equal(decideWriteGuard({ tasks: asTasks(tasks), target: '/repo' }).action, 'pass')

  const chain: TaskFixture[] = [{ id: 't-dep', title: '前置', status: 'running', target_dir: '/repo', depends_on: [] }]
  assert.equal(decideWriteGuard({ tasks: asTasks(chain), target: '/repo', dependsOn: ['t-dep'] }).action, 'pass')
})

test('判定：写域重叠（不同目录）也拦，文案列出重叠路径与冲突任务名', () => {
  const tasks: TaskFixture[] = [{
    id: 't-a', title: '写域A', status: 'running', target_dir: '/repo-a', write_scopes: ['src/api'],
  }]
  const result = decideWriteGuard({ tasks: asTasks(tasks), target: '/repo-b', scopes: ['src'] })
  assert.equal(result.action, 'reject')
  assert.match(result.text, /写域/)
  assert.match(result.text, /src\/api/)
  assert.match(result.text, /写域A/)
  // 同 target 的冲突优先用目录文案（更贴近事故形态）。
  assert.match(sameDirRejection({ target: '/repo', conflicts: [{ task: asTaskLike(tasks[0]), target: '/repo' }] }), /目标目录/)
  assert.match(scopeRejection({ scopes: ['src'], conflicts: [{ task: asTaskLike(tasks[0]), scope: 'src', other: 'src/api' }] }), /src\/api/)
})

test('配置归一：默认 require；warn/off 认；拼错回落 require（默认必须安全）', () => {
  assert.deepEqual([...SAME_DIR_GUARD_MODES], ['require', 'warn', 'off'])
  assert.equal(DEFAULT_SAME_DIR_GUARD, 'require')
  assert.equal(loadConfig({}).sameDirGuard, 'require')
  assert.equal(loadConfig({ sameDirGuard: 'warn' }).sameDirGuard, 'warn')
  assert.equal(loadConfig({ sameDirGuard: 'off' }).sameDirGuard, 'off')
  for (const bad of ['reject', 'WARN', 'false', '', 0, null, {}]) {
    assert.equal(loadConfig({ sameDirGuard: bad }).sameDirGuard, 'require', `${JSON.stringify(bad)} 应回落 require`)
  }
  assert.equal(guardModeOf('warn'), 'warn')
  assert.equal(guardModeOf('nope'), 'require')
})

// —— 二、task_create 集成 ——

type Call = [string, ...unknown[]]
interface SendOptionsShape { planApproved?: boolean; attemptKey?: string; taskId?: string; messageId?: string; planPhase?: string }

function fakeDispatcher() {
  const calls: Call[] = []
  let counter = 0
  return {
    calls,
    slug() { counter += 1; return `task-${counter}` },
    async spawn(input: { name?: string }) {
      calls.push(['spawn', input])
      counter += 1
      return { id: `c-${counter}`, name: input.name, sessionId: `c-${counter}`, target: `c-${counter}` }
    },
    async sendReliable(target: string, message: string, signal: unknown, targetDir: unknown, taskId: unknown, readOnly: unknown, objective: unknown, access: unknown, options?: SendOptionsShape) {
      // 记全部参数：追问后写根重建要看第 5 个参数（target_dir），只记前两个就断言不了。
      calls.push(['sendReliable', target, message, signal, targetDir, taskId, readOnly, objective, access, options])
      return { messageId: 'm-1' }
    },
    async stop(target: string) { calls.push(['stop', target]) },
    releaseWritableRoots(target: string) { calls.push(['release', target]) },
  }
}

interface ToolsHandle {
  db: DatabaseSync
  dispatcher: ReturnType<typeof fakeDispatcher>
  queue: ReturnType<typeof createQueue>
  tools: Record<string, StringTool>
  call: (name: string, args: Record<string, unknown>, exec?: Record<string, unknown>) => Promise<string>
}

interface SetupOptions { config?: Partial<ConfigShape>, worktree?: WorktreeService }

async function setup({ config: overrides = {}, worktree }: SetupOptions = {}): Promise<ToolsHandle> {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const pushed: unknown[] = []
  const notifier = { pushed, push(item: Record<string, unknown>) { pushed.push(item) } }
  const config = asConfig({ staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', sameDirGuard: 'require', ...overrides })
  const queue = createQueue({
    db, dispatcher: asDispatcher(dispatcher), config, notifier,
    worktree: worktree as Parameters<typeof createQueue>[0]['worktree'],
  })
  const tools: Record<string, StringTool> = {}
  for (const tool of createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier, config,
    defaultCwd: tempDir(),
    worktree,
    coordinatorStatus: () => ({ id: 's-1', live: true }),
  })) {
    tools[tool.name] = { ...tool, execute: async (args, exec) => String(await tool.execute(args, exec)) }
  }
  const call = async (name: string, args: Record<string, unknown>, exec?: Record<string, unknown>): Promise<string> => {
    const response = await tools[name].execute(args, exec ?? { agent: { id: 's-1' } })
    if (name === 'task_report' && getTask(db, String(args.task_id)).delivery_pending) {
      await endReportedTurn(db, {
        taskId: String(args.task_id),
        dispatcher: { releaseWritableRoots: (id: string | null) => { if (id !== null) dispatcher.releaseWritableRoots(id) } },
        queue,
      })
    }
    return response
  }
  return { db, dispatcher, queue, tools, call }
}

test('同 target 且无 worktree：默认拒绝，不建任务、不派发，错误给出四条出路', async () => {
  const { db, dispatcher, call } = await setup()
  const target = tempDir()
  const first = await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target })
  assert.match(first, /已派发/)

  const second = await call('task_create', { ...sampleBrief({ title: '新任务', goal: 'g2' }), target })
  assert.match(second, /未创建任务/)
  assert.match(second, /目标目录/)
  assert.match(second, /旧任务/)
  assert.match(second, /action: 'close'/)
  assert.match(second, /worktree:true/)
  assert.match(second, /allowConcurrent:true/)
  assert.equal(listTasks(db, { active: true }).length, 1)
  assert.equal(dispatcher.calls.filter(item => item[0] === 'spawn').length, 1)
  db.close()
})

test('互相包含也拦：子目录 target 与父目录活跃任务算同写域', async () => {
  const { db, call } = await setup()
  const root = tempDir()
  mkdirSync(join(root, 'pkg'))
  await call('task_create', { ...sampleBrief({ title: '父目录', goal: 'g1' }), target: root })
  const child = await call('task_create', { ...sampleBrief({ title: '子目录', goal: 'g2' }), target: join(root, 'pkg') })
  assert.match(child, /未创建任务/)
  assert.equal(listTasks(db, { active: true }).length, 1)
  db.close()
})

test('allowConcurrent:true 显式放行，并在返回里标注并发风险', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target })
  const second = await call('task_create', {
    ...sampleBrief({ title: '并发任务', goal: 'g2' }), target, allowConcurrent: true,
  })
  assert.match(second, /已派发/)
  assert.match(second, /并发风险/)
  assert.match(second, /allowConcurrent:true/)
  assert.equal(listTasks(db, { active: true }).length, 2)
  db.close()
})

test('旧任务关闭（done/cancelled）后可正常创建；不同 target 一直不受影响', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  const other = tempDir()
  const first = await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target })
  assert.match(first, /已派发/)
  const old = listTasks(db, { active: true })[0]
  await call('task_message', { action: 'stop', task_id: old.id })
  assert.equal(getTask(db, old.id).status, 'cancelled')

  const again = await call('task_create', { ...sampleBrief({ title: '接续任务', goal: 'g2' }), target })
  assert.match(again, /已派发/)

  const elsewhere = await call('task_create', { ...sampleBrief({ title: '别的目录', goal: 'g3' }), target: other })
  assert.match(elsewhere, /已派发/)
  // 旧任务已 cancelled（不算活跃），只剩「接续任务」与「别的目录」。
  assert.equal(listTasks(db, { active: true }).length, 2)
  assert.equal(listTasks(db).length, 3)
  db.close()
})

test('已完成任务不占目录：done 之后同 target 可再派', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '前一轮', goal: 'g1' }), target })
  const first = listTasks(db, { active: true })[0]
  await call('task_report', { task_id: first.id, status: 'done', summary: '完成' }, { agent: { id: first.session_id } })
  await call('task_message', { action: 'close', task_id: first.id })
  assert.equal(getTask(db, first.id).status, 'done')

  const second = await call('task_create', { ...sampleBrief({ title: '下一轮', goal: 'g2' }), target })
  assert.match(second, /已派发/)
  db.close()
})

test('delivered 交付即释放：同目录可新派；追问被占用时拒绝，腾出后再追问成功并重建写根', async () => {
  const { db, dispatcher, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '待确认任务', goal: 'g1' }), target })
  const first = listTasks(db, { active: true })[0]
  await call('task_report', { task_id: first.id, status: 'done', summary: '完成' }, { agent: { id: first.session_id } })
  assert.equal(getTask(db, first.id).status, 'delivered')
  // 交付即释放写根（不再占目录）。
  assert.ok(dispatcher.calls.some(item => item[0] === 'release' && item[1] === first.session_id))

  // 交付后同目录可以正常创建新任务（旧行为：被 sameDirGuard 硬拒）。
  const created = await call('task_create', { ...sampleBrief({ title: '同目录新任务', goal: 'g2' }), target })
  assert.match(created, /已派发/)
  const second = listTasks(db, { active: true }).find(task => task.title === '同目录新任务')
  assert.ok(second, '应能找到同目录新任务')
  assert.equal(getTask(db, second.id).status, 'running')

  // 新任务正占着目录 → 追问被拒：不投递、不改状态、不写 followup 行。
  const sendsBefore = dispatcher.calls.filter(item => item[0] === 'sendReliable').length
  const rejected = await call('task_message', { task_id: first.id, message: '再补一份说明' })
  assert.match(rejected, /未把消息追给任务/)
  assert.match(rejected, /worktree:true/)
  assert.equal(getTask(db, first.id).status, 'delivered', '被拒的追问不能改状态')
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = ?').get(first.id, 'followup')).n, 0)
  assert.equal(dispatcher.calls.filter(item => item[0] === 'sendReliable').length, sendsBefore, '被拒的追问不能投递')

  // 关掉占用任务 → 追问成功、回 running，且 sendReliable 带上 target_dir（dispatch 会据此重建写根）。
  await call('task_message', { action: 'stop', task_id: second.id })
  const ok = await call('task_message', { task_id: first.id, message: '再补一份说明' })
  assert.match(ok, /已把消息追加给任务/)
  assert.match(ok, /重建写根/)
  assert.equal(getTask(db, first.id).status, 'running')
  const sent = dispatcher.calls.filter(item => item[0] === 'sendReliable').at(-1)
  assert.ok(sent, '应有追问投递')
  assert.equal(sent[4], target, '追问投递要带 target_dir，dispatch 据此幂等重建可写根')
  assert.equal(rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM messages WHERE task_id = ? AND kind = ?').get(first.id, 'followup')).n, 1)
  db.close()
})

test('worktree 隔离任务放行：新任务隔离、或旧任务已在检出里跑', async () => {
  // 新任务要隔离（worktree 决定权在协调者；这里只验证防护不误拦）。
  const service = {
    async probeRepo() {
      return { isRepo: true as const, repoRoot: '/repo', defaultBranch: 'main', head: 'abc', n: 1, recentBranches: [{ name: 'main', committerdate: 0, subject: '' }], suggestedBase: 'main', needsBranchChoice: false }
    },
    async refExists() { return true },
    async branchExists() { return false },
    async create(args: { path: string, branch: string, base: string }) { return { ok: true, path: args.path, branch: args.branch, base: args.base } },
    async ensureExcluded() { return { outcome: 'added' as const, path: '/repo/.git/info/exclude' } },
    async remove() { return { outcome: 'removed' as const, checkout: true as const, branch: false, unmerged: 0 } },
  }
  const { db, call } = await setup({ worktree: service })
  const target = tempDir()
  const first = await call('task_create', { ...sampleBrief({ title: '普通任务', goal: 'g1' }), target })
  assert.match(first, /已派发/)
  const isolated = await call('task_create', {
    ...sampleBrief({ title: '隔离任务', goal: 'g2' }), target, worktree: true, worktreeBranch: 'feat/guard-iso', worktreeBase: 'main',
  })
  assert.match(isolated, /已派发/)
  assert.match(isolated, /隔离：/)
  db.close()

  // 旧任务本身在隔离检出里跑：不占原 target。
  const second = await setup()
  const dir = tempDir()
  createTask(second.db, {
    brief: sampleBrief({ title: '已有隔离任务', goal: 'g' }),
    coordinatorSession: 's-1',
    targetDir: join(dir, '.agents', 'worktrees', 't-x'),
    worktree: { state: 'created', source: 'task', repoRoot: dir, path: join(dir, '.agents', 'worktrees', 't-x'), branch: 'orch/t-x', base: 'main', mode: 'new' },
  })
  const plain = await second.call('task_create', { ...sampleBrief({ title: '普通任务2', goal: 'g2' }), target: dir })
  assert.match(plain, /已派发/)
  second.db.close()
})

// 回归（P1）：隔离任务因 dependsOn 停在 waiting_dep 时 worktree_state 仍是 requested、
// target_dir 还是原目录。它注定在检出里跑，不该阻塞同目录的普通任务。
test('回归：worktree:true + waiting_dep（worktree_state=requested）的隔离任务不阻塞同目录普通任务', async () => {
  const service = {
    async probeRepo() {
      return { isRepo: true as const, repoRoot: '/repo', defaultBranch: 'main', head: 'abc', n: 1, recentBranches: [{ name: 'main', committerdate: 0, subject: '' }], suggestedBase: 'main', needsBranchChoice: false }
    },
    async refExists() { return true },
    async branchExists() { return false },
    async create(args: { path: string, branch: string, base: string }) { return { ok: true, path: args.path, branch: args.branch, base: args.base } },
    async ensureExcluded() { return { outcome: 'added' as const, path: '/repo/.git/info/exclude' } },
    async remove() { return { outcome: 'removed' as const, checkout: true as const, branch: false, unmerged: 0 } },
  }
  const { db, call } = await setup({ worktree: service })
  const target = tempDir()
  // 前置任务占着另一个目录，用来把隔离任务卡在 waiting_dep。
  const depDir = tempDir()
  await call('task_create', { ...sampleBrief({ title: '前置', goal: 'g0' }), target: depDir })
  const dep = listTasks(db, { active: true })[0]

  const isolated = await call('task_create', {
    ...sampleBrief({ title: '隔离任务', goal: 'g1' }), target, worktree: true, worktreeBranch: 'feat/guard-waiting-dep', worktreeBase: 'main', dependsOn: [dep.id],
  })
  assert.match(isolated, /等待前置任务完成/)
  const iso = listTasks(db, { active: true }).find(task => task.title === '隔离任务')
  assert.ok(iso, '应能找到隔离任务')
  assert.equal(iso.status, 'waiting_dep')
  assert.equal(iso.worktree_state, 'requested', '待建检出的隔离任务应停在 requested')
  assert.equal(iso.target_dir, target, 'requested 阶段 target_dir 还没换算成检出目录')

  // 同目录普通任务不该被这个隔离任务拦住。
  const plain = await call('task_create', { ...sampleBrief({ title: '同目录普通任务', goal: 'g2' }), target })
  assert.match(plain, /已派发/)
  assert.doesNotMatch(plain, /未创建任务/)
  assert.equal(listTasks(db, { active: true }).length, 3)
  db.close()
})

test('回归：degraded（隔离降级）仍占原目录，同目录新任务被拒且文案说明降级原因', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  // 目标不是 git 仓库时 worktree 会降级 —— 任务实际仍在原工作树里写。
  await call('task_create', { ...sampleBrief({ title: '降级任务', goal: 'g1' }), target })
  const degraded = listTasks(db, { active: true })[0]
  // 直接改台账状态模拟降级（正常路径需要真 git 仓库，这里只验证判定与文案）。
  db.prepare('UPDATE tasks SET worktree_state = ? WHERE id = ?').run('degraded', degraded.id)

  const blocked = await call('task_create', { ...sampleBrief({ title: '同目录新任务', goal: 'g2' }), target })
  assert.match(blocked, /未创建任务/)
  assert.match(blocked, /降级/)
  assert.match(blocked, /仍在原工作树写/)
  db.close()
})

test('计划任务照常参与：计划阶段只读，但批准后会转可写，不能把冲突推迟到那一刻', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '在跑任务', goal: 'g1' }), target })
  const planned = await call('task_create', { ...sampleBrief({ title: '计划任务', goal: 'g2' }), target, gate: 'plan' })
  assert.match(planned, /未创建任务/)
  // 显式放行仍可用（协调者按用户要求并发时）。
  const allowed = await call('task_create', {
    ...sampleBrief({ title: '计划任务', goal: 'g3' }), target, gate: 'plan', allowConcurrent: true,
  })
  assert.match(allowed, /已派发|等待前置|排队|已创建/)
  assert.match(allowed, /并发风险/)
  db.close()
})

test('只读任务既不占目录也不被拦', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '只读任务', goal: 'g1' }), target, sandbox: 'readonly' })
  assert.equal(getTask(db, listTasks(db, { active: true })[0].id).read_only, true)
  const writable = await call('task_create', { ...sampleBrief({ title: '可写任务', goal: 'g2' }), target })
  assert.match(writable, /已派发/)

  // 反过来：已有可写任务时，只读任务不被拦。
  const readonly = await call('task_create', { ...sampleBrief({ title: '只读任务2', goal: 'g3' }), target, sandbox: 'readonly' })
  assert.match(readonly, /已派发/)
  db.close()
})

test('dependsOn 串行的同目录任务不被拦（前置完成才派发，不会同时写）', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '前置', goal: 'g1' }), target })
  const dep = listTasks(db, { active: true })[0]
  const downstream = await call('task_create', {
    ...sampleBrief({ title: '下游', goal: 'g2' }), target, dependsOn: [dep.id],
  })
  assert.match(downstream, /等待前置任务完成/)
  assert.equal(listTasks(db, { active: true }).length, 2)
  db.close()
})

test('写域重叠被拒：不同目录但写域撞了，文案列出重叠路径与冲突任务', async () => {
  const { db, call } = await setup()
  const a = tempDir()
  const b = tempDir()
  await call('task_create', { ...sampleBrief({ title: '写域A', goal: 'g1' }), target: a, writeScopes: ['src/api'] })
  const blocked = await call('task_create', { ...sampleBrief({ title: '写域B', goal: 'g2' }), target: b, writeScopes: ['src'] })
  assert.match(blocked, /未创建任务/)
  assert.match(blocked, /写域/)
  assert.match(blocked, /src\/api/)
  assert.match(blocked, /写域A/)
  assert.equal(listTasks(db, { active: true }).length, 1)
  db.close()
})

test('sameDirGuard=warn：照常创建，但返回里带强警告', async () => {
  const { db, call } = await setup({ config: { sameDirGuard: 'warn' } })
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target })
  const second = await call('task_create', { ...sampleBrief({ title: '新任务', goal: 'g2' }), target })
  assert.match(second, /已派发/)
  assert.match(second, /并发风险/)
  assert.match(second, /sameDirGuard="warn"/)
  assert.equal(listTasks(db, { active: true }).length, 2)
  db.close()
})

test('sameDirGuard=off：不判 target，写域也退回旧 advisory 文案', async () => {
  const { db, call } = await setup({ config: { sameDirGuard: 'off' } })
  const target = tempDir()
  const other = tempDir()
  await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target, writeScopes: ['src/api'] })
  const same = await call('task_create', { ...sampleBrief({ title: '同目录', goal: 'g2' }), target })
  assert.match(same, /已派发/)
  assert.doesNotMatch(same, /并发风险/)
  const scoped = await call('task_create', { ...sampleBrief({ title: '写域重叠', goal: 'g3' }), target: other, writeScopes: ['src'] })
  assert.match(scoped, /已派发/)
  assert.match(scoped, /写域与活跃任务冲突/)
  db.close()
})

/** 日志字段包（LoggerLike 收 Record；detail 是各事件自定义的对象）。 */
const eventDetail = (entry: [string, Record<string, unknown>] | undefined): Record<string, unknown> => {
  assert.ok(entry, '应有日志事件')
  const detail = entry[1].detail
  return detail !== null && typeof detail === 'object' ? detail as Record<string, unknown> : {}
}

test('拒绝走日志：task.create.rejected 带 same-dir/write-scope 与冲突任务 id', async () => {
  const events: Array<[string, Record<string, unknown>]> = []
  const logger = { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } }
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const notifier = { pushed: [], push() {} }
  const config = asConfig({ staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', sameDirGuard: 'require' })
  const queue = createQueue({ db, dispatcher: asDispatcher(dispatcher), config, notifier })
  const tools: Record<string, StringTool> = {}
  for (const tool of createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier, config, logger, coordinatorStatus: () => ({ id: 's-1', live: true }),
  })) {
    tools[tool.name] = { ...tool, execute: async (args, exec) => String(await tool.execute(args, exec)) }
  }
  const call = (name: string, args: Record<string, unknown>, exec?: Record<string, unknown>): Promise<string> =>
    tools[name].execute(args, exec ?? { agent: { id: 's-1' } })
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target })
  const old = listTasks(db, { active: true })[0]
  await call('task_create', { ...sampleBrief({ title: '新任务', goal: 'g2' }), target })
  const rejected = events.filter(([event]) => event === 'task.create.rejected')
  assert.equal(rejected.length, 1)
  assert.equal(eventDetail(rejected[0]).reason, 'same-dir')
  assert.equal(eventDetail(rejected[0]).mode, 'require')
  assert.deepEqual(eventDetail(rejected[0]).conflicts, [old.id])
  db.close()
})

test('放行走日志：task.create.concurrent-write 记 mode/allowed/冲突任务', async () => {
  const events: Array<[string, Record<string, unknown>]> = []
  const logger = { log: (event: string, fields?: Record<string, unknown>) => { events.push([event, fields ?? {}]) } }
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const notifier = { pushed: [], push() {} }
  const config = asConfig({ staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', sameDirGuard: 'require' })
  const queue = createQueue({ db, dispatcher: asDispatcher(dispatcher), config, notifier })
  const tools: Record<string, StringTool> = {}
  for (const tool of createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier, config, logger, coordinatorStatus: () => ({ id: 's-1', live: true }),
  })) {
    tools[tool.name] = { ...tool, execute: async (args, exec) => String(await tool.execute(args, exec)) }
  }
  const call = (name: string, args: Record<string, unknown>, exec?: Record<string, unknown>): Promise<string> =>
    tools[name].execute(args, exec ?? { agent: { id: 's-1' } })
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '旧任务', goal: 'g1' }), target })
  await call('task_create', { ...sampleBrief({ title: '并发任务', goal: 'g2' }), target, allowConcurrent: true })
  const logged = events.filter(([event]) => event === 'task.create.concurrent-write')
  assert.equal(logged.length, 1)
  assert.equal(eventDetail(logged[0]).allowed, true)
  assert.equal(eventDetail(logged[0]).mode, 'require')
  db.close()
})

test('schema 暴露 allowConcurrent，且 writeScopes 描述不再自称 advisory', async () => {
  const { db, tools } = await setup()
  const schema = tools.task_create.parameters.properties
  assert.equal(schema.allowConcurrent.type, 'boolean')
  assert.match(String(schema.allowConcurrent.description), /allowConcurrent|并发/)
  assert.doesNotMatch(String(schema.writeScopes.description), /advisory/)
  assert.match(String(schema.writeScopes.description), /sameDirGuard/)
  db.close()
})

test('重派（task_message action:retry）不受影响：失败任务腾出目录后按原 target 重派', async () => {
  const { db, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '会失败', goal: 'g1' }), target })
  const task = listTasks(db, { active: true })[0]
  transition(db, task.id, 'failed', { error: 'boom' })
  const retried = await call('task_message', { action: 'retry', task_id: task.id })
  assert.match(retried, /已重派/)
  assert.equal(listTasks(db, { active: true }).length, 1)
  db.close()
})

test('重派也过写域判定：同 target 被另一条活跃任务占着 → 拒绝，台账不新增任务、不派发', async () => {
  const { db, dispatcher, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '会失败', goal: 'g1' }), target })
  const old = listTasks(db, { active: true })[0]
  transition(db, old.id, 'failed', { error: 'boom' })
  // 另一条任务占着同一个目录（title/goal 不同，避免撞「链外同名重复」那条判定）。
  await call('task_create', { ...sampleBrief({ title: '占位任务', goal: 'g2' }), target })
  const spawnsBefore = dispatcher.calls.filter(item => item[0] === 'spawn').length

  const denied = await call('task_message', { action: 'retry', task_id: old.id })
  assert.match(denied, /未重派任务/)
  assert.match(denied, /占位任务/)
  assert.equal(listTasks(db, { active: true }).length, 1, '被拒的重派不能建新任务')
  assert.equal(listTasks(db).filter(task => task.retry_of === old.id).length, 0)
  assert.equal(dispatcher.calls.filter(item => item[0] === 'spawn').length, spawnsBefore, '被拒的重派不能派发')
  db.close()
})

test('投递窗口占位：追问在 await 投递期间占住写域，同目录并发 task_create 被拒；投递结束后释放', async () => {
  __resetHolds()
  const { db, dispatcher, call } = await setup()
  const target = tempDir()
  await call('task_create', { ...sampleBrief({ title: '待确认任务', goal: 'g1' }), target })
  const first = listTasks(db, { active: true })[0]
  await call('task_report', { task_id: first.id, status: 'done', summary: '完成' }, { agent: { id: first.session_id } })
  assert.equal(getTask(db, first.id).status, 'delivered')

  // 把投递卡在 await 窗口里：这时写域必须已经被占住，否则并发 task_create 能通过判定。
  let release: () => void = () => {}
  const blocked = new Promise<void>(resolve => { release = resolve })
  const original = dispatcher.sendReliable.bind(dispatcher)
  dispatcher.sendReliable = async (...args: Parameters<typeof original>) => { await blocked; return original(...args) }

  const pending = call('task_message', { task_id: first.id, message: '再补一份说明' })
  await waitFor(() => isWriteHeld(first.id), '追问投递前占住写域')
  const denied = await call('task_create', { ...sampleBrief({ title: '并发新任务', goal: 'g2' }), target })
  assert.match(denied, /未创建任务/)
  assert.equal(listTasks(db, { active: true }).length, 1)

  release()
  const ok = await pending
  assert.match(ok, /已把消息追加给任务/)
  assert.equal(isWriteHeld(first.id), false, '投递结束必须释放占位')
  __resetHolds()
  db.close()
})

// 回归（集成）：真实台账 + 真实工具层。仓库根任务在跑时，隔离任务的 resume / 追问必须能投递——
// 修复前 `decideRegrantGuard` 用「互相包含」判 target，检出目录（在仓库根内）与仓库根任务被判同写域，
// resume/追问一律返回 `RESUME_WRITE_CONFLICT` / `MESSAGE_WRITE_CONFLICT`，占用方是仓库根任务。
test('回归（集成）：仓库根任务在跑时隔离任务 resume / 追问照样投递；普通任务同目录仍被拒', async () => {
  const { db, dispatcher, call } = await setup()
  const root = tempDir()
  // 仓库根任务：target = 仓库根，已派发在跑。
  await call('task_create', { ...sampleBrief({ title: '仓库根任务', goal: 'g1' }), target: root })
  const rootTask = listTasks(db, { active: true }).find(task => task.title === '仓库根任务')
  assert.ok(rootTask, '应能找到仓库根任务')
  assert.equal(rootTask.status, 'running')
  // 隔离任务：检出建在仓库根内（`<repo>/.agents/worktrees/<t>`），派发后 target_dir 已换算成检出目录。
  const checkout = join(root, '.agents', 'worktrees', 't-iso')
  const isolated = createTask(db, {
    brief: sampleBrief({ title: '隔离任务', goal: 'g2' }),
    coordinatorSession: 's-1',
    targetDir: checkout,
    worktree: { state: 'created', source: 'task', repoRoot: root, path: checkout, branch: 'orch/t-iso', base: 'main', mode: 'new' },
  })
  transition(db, isolated.id, 'running', { sessionId: 'c-iso', target: 'c-iso' })
  transition(db, isolated.id, 'failed', { error: '额度中断' })

  const sendsBefore = dispatcher.calls.filter(item => item[0] === 'sendReliable').length
  const resumed = await call('task_message', { action: 'resume', task_id: isolated.id })
  assert.doesNotMatch(resumed, /未续跑任务/)
  assert.match(resumed, /已续跑任务/)
  assert.equal(getTask(db, isolated.id).status, 'running')
  assert.equal(dispatcher.calls.filter(item => item[0] === 'sendReliable').length, sendsBefore + 1)

  // 追问（delivered → running）同口径：交付过的隔离任务重新开工也不碰仓库根。
  const checkout2 = join(root, '.agents', 'worktrees', 't-iso2')
  const delivered = createTask(db, {
    brief: sampleBrief({ title: '已交付隔离任务', goal: 'g3' }),
    coordinatorSession: 's-1',
    targetDir: checkout2,
    worktree: { state: 'created', source: 'task', repoRoot: root, path: checkout2, branch: 'orch/t-iso2', base: 'main', mode: 'new' },
  })
  transition(db, delivered.id, 'running', { sessionId: 'c-iso2', target: 'c-iso2' })
  transition(db, delivered.id, 'delivered')
  const followed = await call('task_message', { task_id: delivered.id, message: '再补一份说明' })
  assert.doesNotMatch(followed, /未把消息追给任务/)
  assert.match(followed, /已把消息追加给任务/)
  assert.equal(getTask(db, delivered.id).status, 'running')

  // 非隔离任务的行为不变：同样 target = 仓库根（父子包含也算），resume 仍被仓库根任务挡住。
  const plain = createTask(db, { brief: sampleBrief({ title: '普通失败任务', goal: 'g4' }), coordinatorSession: 's-1', targetDir: join(root, 'pkg') })
  transition(db, plain.id, 'running', { sessionId: 'c-plain', target: 'c-plain' })
  transition(db, plain.id, 'failed', { error: 'boom' })
  const denied = await call('task_message', { action: 'resume', task_id: plain.id })
  assert.match(denied, /未续跑任务/)
  assert.match(denied, /仓库根任务/)
  assert.equal(getTask(db, plain.id).status, 'failed', '被拒的续跑不改状态')
  db.close()
})

// —— 三、协调者 policy 与文档同口径 ——

test('协调者 policy 渲染同写域防护：当前档位 + 档位行为 + 技能指针（判据与出路各自归位）', () => {
  const policy = renderCoordinatorPolicy({})
  assert.match(policy, /## 同写域并发防护/)
  assert.match(policy, /sameDirGuard=require/)
  // L1 只留档位行为 + 指针；同写域定义归 task_create schema，判据/出路归技能。
  assert.match(policy, /同写域冲突直接拒绝/)
  assert.match(policy, /skill\(\{ name: 'orch-worktree' \}\)/)
  assert.doesNotMatch(policy, /target 相同或 writeScopes 重叠/, '同写域定义不该回涨到 L1')
  // 降级档位要如实渲染，不能一律写「拒绝」。
  assert.match(renderCoordinatorPolicy({ sameDirGuard: 'warn' }), /sameDirGuard=warn/)
  assert.match(renderCoordinatorPolicy({ sameDirGuard: 'warn' }), /只警告/)
  assert.match(renderCoordinatorPolicy({ sameDirGuard: 'off' }), /已关闭/)
  // 改判据版（C2-3c）：四条出路（close/stop、dependsOn 串行、worktree、allowConcurrent）、判定对象、delivered 不占目录
  // 都下沉 skills/orch-worktree/SKILL.md——原断言锁 L1 正文，现在逐条锁技能文件（口径没丢）。
const skill = readFileSync(new URL('../../skills/orch-worktree/SKILL.md', import.meta.url), 'utf8')
  for (const fragment of [
    "task_message({ action: 'close' })", "task_message({ action: 'stop' })",
    'allowConcurrent:true', '被拒时按顺序选一条', '判定对象：同一 target 目录',
    '已交付待确认（delivered，写根已释放）', '已交付待确认（delivered）**不占目录**',
  ]) {
    assert.ok(skill.includes(fragment), `技能文件缺同写域细则：${fragment}`)
  }
  // 反回涨：出路清单不许再回到每回合都在的 L1。
  for (const fragment of ['allowConcurrent:true', '被拒时按顺序选一条']) {
    assert.equal(policy.includes(fragment), false, `L1 段不该再摊开出路细则：${fragment}`)
  }
})

test('README / docs 写明行为变更、配置字段与默认值、四条出路', () => {
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.match(readme, /### 同写域并发防护/)
  assert.match(readme, /行为变更/)
  assert.match(readme, /sameDirGuard/)
  assert.match(readme, /`require`/)
  assert.match(readme, /allowConcurrent/)
  assert.match(readme, /task_message\(\{ action: 'close'/)  
  // 2026-11-29：拒绝回执新增「dependsOn 串行」这条路，README 的出路清单同步到四条。
  assert.match(readme, /四条出路/)
  assert.match(readme, /dependsOn: \[旧任务\]/)
  // 迁移表里要能查到旧名与对应新调用（README「工具迁移映射」）。
  assert.match(readme, /task_close/) 
  assert.match(readme, /worktree:true/)
  for (const file of ['docs/ARCHITECTURE.md', 'docs/LIMITATIONS.md']) {
const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.match(text, /sameDirGuard|同写域/, `${file} 缺防护说明`)
  }
  // 2026-11-29：LIMITATIONS 的放行路清单原本漏了 dependsOn（旧缺口），补上后一并锁住。
const limitations = readFileSync(new URL('../../docs/LIMITATIONS.md', import.meta.url), 'utf8')
  assert.match(limitations, /`dependsOn` 串行/, 'docs/LIMITATIONS.md 的放行路清单缺 dependsOn 串行')
const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
  assert.match(changelog, /同写域并发防护/)
  assert.match(changelog, /行为变更/)
})

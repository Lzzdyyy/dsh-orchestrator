// 写域门面（write-gate）静态断言 + 派发层判定行为（S1–S12，v6 §5.7.3 / v7 §1.1 §3）。
// 静态断言锁结构性事实（唯一 register 点、动作层不直接 import 判定入口、post-send 全段保护、无 token 释放只允许终态）；
// 行为用例锁 `decideDispatchGrant` 的派发口径（isolated 只看检出、无 target 归一父 cwd、hold 并列视图不误拦）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { openLedger, createTask as createTaskUnchecked, setTaskWorktree, transition as transitionUnchecked } from '../../packages/runtime/src/ledger.ts'
import type { Task, TaskCreateOptions } from '../../packages/runtime/src/ledger.ts'
import { decideCreate, decideDispatchGrant } from '../../packages/runtime/src/write/gate.ts'
import { acquireWriteHold, __resetHolds, createWriteHolds } from '../../packages/runtime/src/write/hold.ts'
import { tempDir, sampleBrief } from '../helpers.ts'

// 台账写入口按契约返回 `Task | undefined`；测试夹具断言这些调用必然成功（运行时行为不变）。
const createTask = (db: DatabaseSync, options: TaskCreateOptions): Task => createTaskUnchecked(db, options)!
const transition = (db: DatabaseSync, id: string, to: Parameters<typeof transitionUnchecked>[2], patch?: Parameters<typeof transitionUnchecked>[3]): Task =>
  transitionUnchecked(db, id, to, patch)!

const root = fileURLToPath(new URL('../..', import.meta.url))
const read = (relative: string): string => readFileSync(join(root, relative), 'utf8')
const sourceFiles = (): string[] => ['packages/runtime/src', 'packages/surfaces/src'].flatMap(base =>
  readdirSync(join(root, base), { recursive: true })
    .filter(name => String(name).endsWith('.js') || String(name).endsWith('.ts'))
    .map(name => `${base}/${String(name).replace(/\\/g, '/')}`))

// —— 静态断言 ——
// S1（唯一 register 点）/ S6（stop/close/终态释放）已由行为覆盖：重复投递只注册一次、只读/计划未批准不注册、
// resume 后按新 session 补注册、终态释放新旧 disposer、stop 后同目录可重建、close 幂等——见 dispatch/plan/tools/settlement 测试。
// S2/S5/S8'/S12（源码文本断言，审计后删）：原用例靠登记表/函数体/全仓字符串扫描，与实现写法强绑定且会假绿，已改为行为断言：
// 写域被占即拒绝、投递窗口真占住写域、send 成功后抛错不重发——见 write-guard / panel-actions / dispatch / plan-mode 测试
// （approve 只记账、不授予写权限亦由 plan-mode 的 P0-4 与下方 decideDispatchGrant chokepoint 覆盖）。

test("S3'：动作层不直接 import 判定入口（decideWriteGuard/decideFollowupGuard/decideRegrantGuard）", () => {
  const banned = ['decideWriteGuard', 'decideFollowupGuard', 'decideRegrantGuard']
  // 工具层拆成每工具一个文件后，动作层 = 注册表 + src/tools/** + 面板动作，判定入口的禁令对整层成立。
  const actionFiles = ['packages/surfaces/src/tools.ts', 'packages/surfaces/src/panel-actions.ts', ...sourceFiles().filter(file => file.includes('/src/tools/'))]
  for (const file of actionFiles) {
    const source = read(file)
    const imports = [...source.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*'[^']*write\/guard\.(?:js|ts)'/g)]
      .map(match => match[1])
      .join(',')
    for (const name of banned) {
      assert.equal(imports.includes(name), false, `${file} 不能从 write-guard import ${name}（判定入口只走 write-gate）`)
    }
    // 纯谓词/文案是允许的（S3' 的 allowlist，别把门面收口做成「什么都不能用」）。
    if (imports !== '') {
      assert.equal(imports.includes('taskTargetDir') || imports.includes('checkoutRejection'), true,
        `${file} 从 write-guard 只允许取纯谓词/文案（taskTargetDir / checkoutRejection）`)
    }
  }
})

test('S4：`activeWriteHolds(` 只在 write-gate 里被调用（动作层只问 isWriteHeld）', () => {
  const hits = sourceFiles()
    .filter(file => file.startsWith('packages/runtime/src/') && read(file).includes('activeWriteHolds('))
    .map(file => file.slice('packages/runtime/src/'.length))
  assert.deepEqual(hits.sort(), ['write/gate.ts', 'write/hold.ts'])
  const hold = read('packages/runtime/src/write/hold.ts')
  assert.equal(hold.includes('export function activeWriteHolds('), true)
  for (const file of ['packages/surfaces/src/tools.ts', 'packages/surfaces/src/panel-actions.ts', 'packages/runtime/src/queue.ts', 'index.ts',
    ...sourceFiles().filter(name => name.includes('/src/tools/'))]) {
    assert.equal(read(file).includes('activeWriteHolds('), false, `${file} 不该直接取 holds 数组`)
  }
})

test("S10'：无 token 的 releaseWriteHold 只允许 stop/close/终态；finally 一律带 token", () => {
  const singleArg = (source: string): RegExpMatchArray[] => [...source.matchAll(/releaseWriteHold\(\s*([^,)]*)\)/g)]
  const toolFiles = sourceFiles().filter(name => name.includes('/src/tools/'))
  for (const file of ['packages/surfaces/src/tools.ts', ...toolFiles, 'packages/surfaces/src/panel-actions.ts', 'packages/runtime/src/delivered.ts', 'index.ts']) {
    const source = read(file)
    const lines = source.split('\n')
    for (const match of singleArg(source)) {
      const line = source.slice(0, match.index).split('\n').length
      // 强制释放必须显式标注 S10'（stop/close/终态），标注在本行或上一行都算（长行会折到上一行注释）。
      const context = `${lines[line - 2] ?? ''}\n${lines[line - 1] ?? ''}`
      assert.equal(context.includes("S10'"), true, `${file}:${line} 的无 token 释放缺少 S10' 标注：${context.trim()}`)
    }
  }
  // 工具/面板的投递 finally 必须是双参数（带自己的 owner token）。
  assert.equal(read('packages/surfaces/src/tools/task-message.ts').includes('releaseWriteHold(task.id, ownerToken)'), true)
  assert.equal(read('packages/surfaces/src/panel-actions.ts').includes('releaseWriteHold(task.id, holdToken)'), true)
})

// —— 行为：派发 chokepoint ——

const runningTask = async (db: DatabaseSync, { title, targetDir }: { title: string, targetDir: string }): Promise<Task> => {
  const task = createTask(db, { brief: sampleBrief({ title }), coordinatorSession: 's-1', targetDir })
  return transition(db, task.id, 'running', { sessionId: `c-${title}`, target: `c-${title}` })
}

// 共享检出：holder 已建检出；reusedOn 把新任务挂到同一份检出（dependsOn 可选）。
const holderInCheckout = async (db: DatabaseSync): Promise<Task> => {
  const holder = await runningTask(db, { title: 'holder', targetDir: 'C:/ws' })
  setTaskWorktree(db, holder.id, { state: 'requested' })
  setTaskWorktree(db, holder.id, { state: 'created', branch: 'orch/a', path: 'C:/wt/shared' })
  return holder
}
const reusedOn = (db: DatabaseSync, { title = '复用', dependsOn }: { title?: string, dependsOn?: string[] } = {}): Task => {
  const reuse = createTask(db, { brief: sampleBrief({ title }), coordinatorSession: 's-1', dependsOn })
  setTaskWorktree(db, reuse.id, { state: 'requested' })
  setTaskWorktree(db, reuse.id, { state: 'reused', branch: 'orch/a', path: 'C:/wt/shared' })
  return reuse
}

test('decideDispatchGrant：台账外/只读/allowConcurrent 放行', async () => {
  const db = await openLedger(tempDir())
  assert.deepEqual(decideDispatchGrant({ db, taskId: 'missing', directory: 'C:/ws' }), { ok: true })
  const readOnly = createTask(db, { brief: sampleBrief({ title: '只读', readOnly: true }), coordinatorSession: 's-1', targetDir: 'C:/ws', readOnly: true })
  transition(db, readOnly.id, 'running', { sessionId: 'c-ro', target: 'c-ro' })
  await runningTask(db, { title: '普通', targetDir: 'C:/ws' })
  assert.deepEqual(decideDispatchGrant({ db, taskId: readOnly.id, directory: 'C:/ws' }), { ok: true })
  const concurrent = createTask(db, { brief: sampleBrief({ title: '并发', allowConcurrent: true }), coordinatorSession: 's-1', targetDir: 'C:/ws' })
  transition(db, concurrent.id, 'running', { sessionId: 'c-cc', target: 'c-cc' })
  assert.deepEqual(decideDispatchGrant({ db, taskId: concurrent.id, directory: 'C:/ws' }), { ok: true })
  db.close()
})

test('decideDispatchGrant：isolated 只看 worktree_path（原 target 被占也放行）', async () => {
  const db = await openLedger(tempDir())
  await runningTask(db, { title: '占目录', targetDir: 'C:/ws' })
  // requested/created/reused = 在独立检出里跑：原 target 相同也不算并发写。
  const isolated = createTask(db, { brief: sampleBrief({ title: '隔离' }), coordinatorSession: 's-1', targetDir: 'C:/ws' })
  setTaskWorktree(db, isolated.id, { state: 'requested', branch: 'orch/x', path: 'C:/wt/x' })
  assert.deepEqual(decideDispatchGrant({ db, taskId: isolated.id, directory: 'C:/ws' }), { ok: true })
  db.close()
})

test('decideDispatchGrant：复用检出被活跃任务占着 → 拒绝（带检出拒绝文案）', async () => {
  const db = await openLedger(tempDir())
  await holderInCheckout(db)
  const verdict = decideDispatchGrant({ db, taskId: reusedOn(db).id, directory: 'C:/ws' })
  if (verdict.ok) assert.fail('复用检出被活跃任务占着时应拒绝')
  assert.equal(verdict.code, 'WRITE_DOMAIN_DENIED')
  assert.match(verdict.text, /检出/)
  db.close()
})

test('decideDispatchGrant：dependsOn 串行共享检出 → 放行（serializedIds）', async () => {
  const db = await openLedger(tempDir())
  const holder = await holderInCheckout(db)
  const serial = reusedOn(db, { title: '串行复用', dependsOn: [holder.id] })
  assert.deepEqual(decideDispatchGrant({ db, taskId: serial.id, directory: 'C:/ws' }), { ok: true })
  db.close()
})

test('decideDispatchGrant：无 target 的任务按 directory（父 cwd）归一，同一父 cwd 被占就拒', async () => {
  const db = await openLedger(tempDir())
  await runningTask(db, { title: '占目录', targetDir: 'C:/ws' })
  const noTarget = createTask(db, { brief: sampleBrief({ title: '无目标' }), coordinatorSession: 's-1' })
  const verdict = decideDispatchGrant({ db, taskId: noTarget.id, directory: 'C:/ws' })
  if (verdict.ok) assert.fail('同一父 cwd 被占时应拒绝')
  assert.equal(verdict.code, 'WRITE_DOMAIN_DENIED')
  // 换一个父 cwd → 不冲突（说明它真的用了 fallback，不是「无 target 一律放行」）。
  assert.deepEqual(decideDispatchGrant({ db, taskId: noTarget.id, directory: 'C:/other' }), { ok: true })
  db.close()
})

test('decideDispatchGrant：内存 hold 参与判定（delivered 追问挂起期间同目录 create 被拒，G3）', async () => {
  __resetHolds()
  const db = await openLedger(tempDir())
  const delivered = createTask(db, { brief: sampleBrief({ title: '已交付' }), coordinatorSession: 's-1', targetDir: 'C:/ws' })
  transition(db, delivered.id, 'running', { sessionId: 'c-d', target: 'c-d' })
  transition(db, delivered.id, 'delivered')
  // 交付态本身不占写域；但追问投递期间的 hold 要占住（否则同目录能新建任务）。
  acquireWriteHold({ taskId: delivered.id, ownerToken: 'tool:c1', targetDir: 'C:/ws' })
  const next = createTask(db, { brief: sampleBrief({ title: '新任务' }), coordinatorSession: 's-1' })
  const verdict = decideDispatchGrant({ db, taskId: next.id, directory: 'C:/ws' })
  assert.equal(verdict.ok, false)
  __resetHolds()
  db.close()
})

test('decideCreate：hold 并列视图不误拦；判定只认默认 hold 实例，隔离实例不参与', async () => {
  __resetHolds()
  const db = await openLedger(tempDir())
  acquireWriteHold({ taskId: 't-held', ownerToken: 'tool:a', targetDir: 'C:/a/b' })
  acquireWriteHold({ taskId: 't-held', ownerToken: 'tool:b', targetDir: 'C:/a/c' })
  assert.equal(decideCreate({ db, target: 'C:/a/d' }).action, 'pass')
  assert.equal(decideCreate({ db, target: 'C:/a/b' }).action, 'reject')
  assert.equal(decideCreate({ db, target: 'C:/a/c' }).action, 'reject')
  __resetHolds()
  const isolated = createWriteHolds()
  isolated.acquire({ taskId: 't-iso', ownerToken: 'tool:a', targetDir: 'C:/iso' })
  assert.equal(decideCreate({ db, target: 'C:/iso' }).action, 'pass', '隔离实例的 hold 不拦真实派发')
  acquireWriteHold({ taskId: 't-default', ownerToken: 'tool:b', targetDir: 'C:/default' })
  assert.equal(decideCreate({ db, target: 'C:/default' }).action, 'reject', '默认实例的 hold 照旧拦')
  isolated.reset()
  __resetHolds()
  db.close()
})

// 阶段 2 证据门禁：计划含 [verified] 证据时，最终计划必须伴随可用的 plan-evidence 产物；
// plan_save 先查、批准前再查。不含 [verified] 的计划不受影响（阶段 1 结构门禁照旧）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { openLedger, createTask, getTask, transition } from '../../src/ledger.js'
import { createTools } from '../../src/tools.js'
import { createQueue } from '../../src/queue.js'
import { tempDir, sampleBrief } from '../helpers.js'

function fakeDispatcher() {
  const calls = []
  let counter = 0
  return {
    calls,
    async spawn(input) {
      calls.push(['spawn', input])
      counter += 1
      return { id: `c-${counter}`, name: input.name, sessionId: `c-${counter}`, target: `c-${counter}` }
    },
    async sendReliable(target, message, signal, targetDir, taskId, readOnly) {
      calls.push(['sendReliable', target, message, readOnly])
      return { messageId: 'm-1' }
    },
    async stop(target) { calls.push(['stop', target]) },
    releaseWritableRoots(target) { calls.push(['release', target]) },
    slug() { counter += 1; return `task-${counter}` },
  }
}

async function setupTools({ mainDir } = {}) {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const notifier = { pushed: [], push(item) { this.pushed.push(item) } }
  const config = { staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1' }
  const queue = createQueue({ db, dispatcher, config })
  const tools = Object.fromEntries(createTools({
    db, dispatcher, queue, notifier, config,
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    defaultCwd: () => mainDir,
  }).map(tool => [tool.name, tool]))
  return { db, dispatcher, tools }
}

const compactTask = (db, title = '证据计划') => {
  const brief = {
    ...sampleBrief({ title, goal: '目标' }),
    role: { id: 'plan', name: '计划', responsibility: '计划' },
    gate: 'plan',
    sandbox: 'write',
  }
  const task = createTask(db, { brief, coordinatorSession: 's-1', planFirst: true })
  transition(db, task.id, 'running', { sessionId: 'c-1', target: 'c-1' })
  return getTask(db, task.id)
}

const VERIFIED_PLAN = [
  '## 概要',
  '修复对账误判。',
  '',
  '## 关键改动',
  '- 按 owner 维护 known 集合。',
  '',
  '## 验证',
  '- F1 [verified] 复现 reconcile-partial.mjs：修复前误判、修复后通过。',
  '',
].join('\n')

const MECHANISM_PLAN = [
  '## 概要',
  '统一调用点。',
  '',
  '## 关键改动',
  '- 删除第二份判据。',
  '',
  '## 验证',
  '- F1 [mechanism] 代码路径能证明，尚未复现。',
  '',
].join('\n')

const asSub = (tools, name, args, agentId = 'c-1') => tools[name].execute(args, { agent: { id: agentId } })
const asMain = (tools, name, args) => tools[name].execute(args, { agent: { id: 's-1' } })

test('计划含 [verified]：没有 plan-evidence 产物时 plan_save 拒绝，补产物后通过', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = compactTask(db)

  const rejected = await asSub(tools, 'plan_save', { task_id: task.ref, content: VERIFIED_PLAN })
  assert.match(rejected, /plan-evidence/)
  assert.match(rejected, /artifact_save/)
  assert.match(rejected, /\[verified\]/)
  assert.equal(getTask(db, task.id).plan_path, null, '缺证据产物时不能落盘计划')
  assert.deepEqual(getTask(db, task.id).artifacts, [])

  const saved = await asSub(tools, 'artifact_save', {
    task_id: task.ref,
    name: 'plan-evidence',
    content: '# 证据\n- F1 [verified] 复现记录。',
  })
  assert.match(saved, /文档已保存/)

  const passed = await asSub(tools, 'plan_save', { task_id: task.ref, content: VERIFIED_PLAN })
  assert.match(passed, /计划已落盘/)
  assert.ok(getTask(db, task.id).plan_path)
  db.close()
})

test('计划不含 [verified]：不需要 plan-evidence，[mechanism] 照常落盘', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = compactTask(db)

  const text = await asSub(tools, 'plan_save', { task_id: task.ref, content: MECHANISM_PLAN })
  assert.match(text, /计划已落盘/)
  assert.ok(getTask(db, task.id).plan_path)
  db.close()
})

test('批准前复核证据产物：文件被删 → 拒绝批准；补回后可批准', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = compactTask(db)
  await asSub(tools, 'artifact_save', {
    task_id: task.ref,
    name: 'plan-evidence',
    content: '# 证据\n- F1 [verified] 复现记录。',
  })
  await asSub(tools, 'plan_save', { task_id: task.ref, content: VERIFIED_PLAN })
  const evidence = getTask(db, task.id).artifacts.find(item => item.label === 'plan-evidence')
  assert.ok(evidence?.path && existsSync(evidence.path), '证据产物应真实存在')

  await asSub(tools, 'task_report', {
    task_id: task.id, status: 'blocked', summary: '计划已就绪', question: '批准执行？',
  })
  assert.equal(getTask(db, task.id).plan_state, 'waiting_user')

  unlinkSync(evidence.path)
  const rejected = await asMain(tools, 'task_message', { action: 'approve', task_id: task.id })
  assert.match(rejected, /复核未通过/)
  assert.match(rejected, /plan-evidence/)
  assert.equal(getTask(db, task.id).plan_state, 'waiting_user', '拒绝批准不能改计划状态')

  await asSub(tools, 'artifact_save', {
    task_id: task.ref,
    name: 'plan-evidence',
    content: '# 证据\n- F1 [verified] 复现记录（重新保存）。',
  })
  const approved = await asMain(tools, 'task_message', { action: 'approve', task_id: task.id })
  assert.match(approved, /计划已批准/)
  assert.equal(getTask(db, task.id).plan_state, 'approved')
  db.close()
})

// 阶段 1 计划结构门禁：计划角色（role:"plan"）的任务在 plan_save 时校验最终计划的必需小节，
// 批准前再复核落盘文件；其他角色 / 旧任务保持自由正文（既有调用方行为不变）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openLedger, createTask, getTask, transition } from '../../src/ledger.js'
import { createTools } from '../../src/tools.js'
import { createQueue } from '../../src/queue.js'
import { renderTaskDetail } from '../../src/task/detail.js'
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
  return { db, dispatcher, queue, notifier, tools }
}

const VALID_PLAN = [
  '## 1. 概要',
  '把重复判据合并到唯一写者。',
  '',
  '## 2. 关键改动：删除第二份判据',
  '- 改 src/reconcile.js',
  '',
  '## 3. 验证与门禁',
  '- 跑 pnpm test',
  '',
  '## 4. 假设与默认值',
  '- 默认不迁移存量数据',
  '',
].join('\n')

/** 计划角色的计划任务（brief 里带 role.id="plan"，与 task_create 的真实快照同形）。 */
const compactTask = (db, title = '结构化计划') => {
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

/** 非计划角色但同样走计划闸门的任务：正文格式不归结构门禁管（既有调用方行为）。 */
const freeTask = (db, title = '自由正文计划') => {
  const brief = {
    ...sampleBrief({ title, goal: '目标' }),
    role: { id: 'implement', name: '实现', responsibility: '实现' },
    gate: 'plan',
    sandbox: 'write',
  }
  const task = createTask(db, { brief, coordinatorSession: 's-1', planFirst: true })
  transition(db, task.id, 'running', { sessionId: 'c-2', target: 'c-2' })
  return getTask(db, task.id)
}

const asSub = (tools, name, args, agentId = 'c-1') => tools[name].execute(args, { agent: { id: agentId } })
const asMain = (tools, name, args) => tools[name].execute(args, { agent: { id: 's-1' } })

test('计划角色任务：缺必需小节 plan_save 被拒，返回缺项与模板，不落盘也不登记产物', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = compactTask(db)

  const text = await asSub(tools, 'plan_save', { task_id: task.ref, content: '## 概要\n只有概要，没有别的。' })
  assert.match(text, /计划结构不合规/)
  assert.match(text, /缺少必需小节/)
  assert.match(text, /「关键改动」/)
  assert.match(text, /「验证」/)
  assert.match(text, /3–5/)
  assert.equal(text.includes(task.id), false, '拒绝文案不许回显台账编号')

  const after = getTask(db, task.id)
  assert.equal(after.plan_path, null, '结构不合规不能留下 plan_path')
  assert.deepEqual(after.artifacts, [], '结构不合规不能登记产物')
  assert.equal(existsSync(join(mainDir, 'reports')), false, '结构不合规不能创建计划目录')
  db.close()
})

test('计划角色任务：3–5 小节（含编号标题与可选小节）通过并原样落盘', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = compactTask(db)

  const text = await asSub(tools, 'plan_save', { task_id: task.ref, content: VALID_PLAN })
  assert.match(text, /计划已落盘/)
  const saved = getTask(db, task.id)
  assert.ok(saved.plan_path, '合法计划应记录 plan_path')
  const body = readFileSync(saved.plan_path, 'utf8')
  assert.ok(body.includes('## 2. 关键改动：删除第二份判据'), '正文应原样落盘（编号标题不被改写）')
  assert.ok(body.includes('## 4. 假设与默认值'))
  db.close()
})

test('非计划角色的计划任务：自由正文照常落盘（既有调用方行为不变）', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = freeTask(db)

  const text = await asSub(tools, 'plan_save', { task_id: task.ref, content: '第一版计划：先读现状，再改。' }, 'c-2')
  assert.match(text, /计划已落盘/)
  assert.ok(getTask(db, task.id).plan_path)
  db.close()
})

test('task_detail：计划角色任务展示结构校验，但不复述正文口径（口径仍在计划模式提示）', async () => {
  const { db } = await setupTools({ mainDir: join(tempDir(), 'main') })
  const compact = compactTask(db)
  const free = freeTask(db)

  const detail = renderTaskDetail(compact)
  assert.match(detail, /结构化校验已启用/)
  assert.match(detail, /plan_save/)
  assert.doesNotMatch(detail, /3–5 个短小节/, '正文口径不许回流到 task_detail（be01adf）')

  assert.doesNotMatch(renderTaskDetail(free), /结构化校验已启用/)
  db.close()
})

test('批准前复核：落盘文件被改坏 → 拒绝批准且状态不动；重新落盘合法版本后可批准', async () => {
  const mainDir = join(tempDir(), 'main')
  const { db, tools } = await setupTools({ mainDir })
  const task = compactTask(db)
  await asSub(tools, 'plan_save', { task_id: task.ref, content: VALID_PLAN })
  const planPath = getTask(db, task.id).plan_path
  assert.ok(planPath)

  const reported = await asSub(tools, 'task_report', {
    task_id: task.id, status: 'blocked', summary: '计划已就绪', question: '批准执行？',
  })
  assert.match(reported, /已交回|等待|待拍板|blocked/)
  assert.equal(getTask(db, task.id).plan_state, 'waiting_user')

  // 落盘后文件被改坏（模拟绕过 plan_save 的修改）：批准必须重新读文件复核结构。
  writeFileSync(planPath, '# 已被改坏\n没有必需小节。', 'utf8')
  const rejected = await asMain(tools, 'task_message', { action: 'approve', task_id: task.id })
  assert.match(rejected, /复核未通过/)
  assert.match(rejected, /缺少必需小节/)
  const afterReject = getTask(db, task.id)
  assert.equal(afterReject.plan_state, 'waiting_user', '拒绝批准不能改计划状态')
  assert.equal(afterReject.accepted_kind, null, '拒绝批准不能写审计')

  // 子会话按口径重新落盘 → 新版本文件合法 → 批准成功。
  await asSub(tools, 'plan_save', { task_id: task.ref, content: VALID_PLAN })
  assert.notEqual(getTask(db, task.id).plan_path, planPath, '重新落盘应生成新版本文件')
  const approved = await asMain(tools, 'task_message', { action: 'approve', task_id: task.id })
  assert.match(approved, /计划已批准/)
  assert.equal(getTask(db, task.id).plan_state, 'approved')
  db.close()
})

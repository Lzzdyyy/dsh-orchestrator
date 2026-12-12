// 任务链归层守卫：判据在 L1 单句（copy.ts 单源）、schema 只留参数契约、明细在技能；
// 机制（delivered 不晋升、done 自动晋升、failed 向下传播）另有行为用例锁。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { createTask, getTask, openLedger } from '../../packages/runtime-core/src/ledger.ts'
import { dependencyState, promoteDependents } from '../../packages/runtime-core/src/deps.ts'
import {
  CHAIN_AUTO_TOOL_DESC, TASK_CHAIN_CRITERIA, TASK_CHAIN_LINES, TASK_CHAIN_TOOL_DESC, TASK_CHAIN_WAITING_NOTE,
} from '../../packages/kernel/src/copy.ts'
import { renderTaskChainPolicy } from '../../packages/surfaces-core/src/prompt-layers.ts'
import { renderCoordinatorPolicy } from '../../index.ts'
import { createTools } from '../../packages/surfaces-tools/src/tools.ts'
import { loadConfig } from '../../packages/surfaces-host/src/config.ts'
import { renderBrief } from '../../packages/runtime-core/src/brief.ts'
import { renderTaskDetail } from '../../packages/runtime-task/src/task/detail.ts'
import { sampleBrief, tempDir } from '../helpers.ts'

const policy = () => renderCoordinatorPolicy({})
const toolsOf = (): ReturnType<typeof createTools> => createTools({ db: {} as DatabaseSync, config: loadConfig({}) })
const taskCreateParameters = (): ReturnType<typeof createTools>[number]['parameters'] => {
  const tool = toolsOf().find(item => item.name === 'task_create')
  assert.ok(tool !== undefined, '工具表缺少 task_create')
  return tool.parameters
}
const RULES = [
  TASK_CHAIN_LINES.criteria, TASK_CHAIN_LINES.buildNow, TASK_CHAIN_LINES.notBlocking,
  TASK_CHAIN_LINES.upstreamFailed, TASK_CHAIN_LINES.deliveredNotDone, TASK_CHAIN_LINES.worktreeSerial,
]
const SKILL = readFileSync(new URL('../../skills/orch-task-chain/SKILL.md', import.meta.url), 'utf8')

test('任务链段是 L1 的独立一段：排在推进循环之后、worktree 与写域之前', () => {
  const text = policy()
  const chain = text.indexOf('## 任务链（dependsOn：依赖完成自动开始，不占你的回合）')
  assert.ok(chain > 0, 'L1 缺少任务链段')
  assert.ok(chain > text.indexOf('## 推进循环'), '任务链应在推进循环之后')
  assert.ok(chain < text.indexOf('## worktree 隔离'), '任务链应在 worktree 段之前')
  assert.ok(chain < text.indexOf('## 同写域并发防护'), '任务链应在写域段之前')
})

test('任务链段只留一句判据 + 技能指针；展开细则不回涨 L1', () => {
  const block = renderTaskChainPolicy()
  assert.ok(block.includes(TASK_CHAIN_CRITERIA), '任务链段缺少判据句')
  assert.ok(policy().includes(TASK_CHAIN_CRITERIA), 'L1 policy 缺少判据句')
  assert.match(block, /详见 skill\(\{ name: 'orch-task-chain' \}\)/)
  assert.ok(readdirSync(new URL('../../skills', import.meta.url)).includes('orch-task-chain'), '技能指针指向的技能目录必须存在')
  for (const line of RULES) assert.equal(block.includes(line), false, `L1 段不该再摊开细则句：${line.slice(0, 24)}…`)
  // 细则确实有落点：技能文件承载展开版。
  for (const fragment of ['建链时机', '不是阻塞等待', '前置失败 → 下游自动 failed', '不算 done', '必须用 dependsOn 串行']) {
    assert.ok(SKILL.includes(fragment), `技能文件缺少细则：${fragment}`)
  }
})

test('task_create 契约：dependsOn 只留判据 + 自动晋升事实，schema 有预算上限', () => {
  const parameters = taskCreateParameters()
  const description = parameters.properties.dependsOn.description
  assert.equal(description, TASK_CHAIN_TOOL_DESC, 'dependsOn 描述应直接引用 copy.ts 的 TASK_CHAIN_TOOL_DESC')
  assert.equal(parameters.properties.chain.description, CHAIN_AUTO_TOOL_DESC)
  for (const line of RULES) assert.equal(description.includes(line), false, `schema 不该再摊开细则：${line.slice(0, 24)}…`)
  assert.ok([...description].length <= 180, `dependsOn 描述回涨到 ${[...description].length} 字`)
  const size = [...JSON.stringify(parameters)].length
  assert.ok(size <= 3700, `task_create schema 回涨到 ${size} 字符`)
  for (const [key, spec] of Object.entries(parameters.properties)) {
    const length = [...(spec.description ?? '')].length
    assert.ok(length <= 220, `${key} 的 description 回涨到 ${length} 字`)
  }
  // waiting_dep 回执只留一句结论，不搬展开版。
  assert.equal(TASK_CHAIN_WAITING_NOTE.includes(TASK_CHAIN_LINES.notBlocking), false, '回执只留一句结论，不搬展开版')
})

test('机制：delivered 不算 done、done 后自动晋升、失败向下游传播', async () => {
  const db = await openLedger(tempDir())
  try {
    const enqueued: string[] = []
    const pre = (title: string, status: 'delivered' | 'done' | 'failed') =>
      createTask(db, { brief: sampleBrief({ title }), coordinatorSession: 's-1', status })
    const waiter = (dependsOn: string, title: string) => createTask(db, {
      brief: sampleBrief({ title }), coordinatorSession: 's-1', dependsOn: [dependsOn], status: 'waiting_dep',
    })
    const delivered = pre('前置交付', 'delivered')
    assert.ok(delivered !== undefined)
    const waiting = waiter(delivered.id, '下游等确认')
    assert.ok(waiting !== undefined)
    promoteDependents(db, { enqueue: (id: string) => { enqueued.push(id) } })
    assert.deepEqual([dependencyState(db, waiting).ready, enqueued.length], [false, 0], 'delivered 不晋升')
    const finished = pre('前置完成', 'done')
    assert.ok(finished !== undefined)
    const next = waiter(finished.id, '下游开始')
    assert.ok(next !== undefined)
    assert.deepEqual(promoteDependents(db, { enqueue: (id: string) => { enqueued.push(id) } }).promoted, [next.id])
    assert.deepEqual([getTask(db, next.id)?.status, enqueued], ['pending', [next.id]])
    const broken = pre('前置失败', 'failed')
    assert.ok(broken !== undefined)
    const downstream = waiter(broken.id, '下游连坐')
    assert.ok(downstream !== undefined)
    assert.deepEqual(promoteDependents(db, { enqueue: (id: string) => { enqueued.push(id) } }).failed, [downstream.id])
    const failedRow = getTask(db, downstream.id)
    assert.equal(failedRow?.status, 'failed')
    assert.match(String(failedRow?.error), /前置任务未完成/)
  } finally {
    db.close()
  }
})

test('归层：任务链属 L1，brief / task_detail 不复述建链判断', () => {
  const legacyBriefInput = { taskId: 't-1a2b3c4d', taskRef: undefined }
  const brief = renderBrief(legacyBriefInput)
  assert.equal(brief.includes('任务链'), false, 'brief 只指路，不建链')
  const detail = renderTaskDetail(
    { id: 't-1', title: '示例', status: 'running', brief: { title: '示例', goal: '目标', acceptance: ['验收'] } },
    { dependencies: '【前置任务】\n- 任务「上游」已完成：结论' },
  )
  assert.equal(detail.includes('任务链'), false, 'task_detail 只给前置事实，不讲建链规则')
  assert.match(detail, /【前置任务】/)
})

test('硬规则不被判据化带走：禁阻塞等待、推进循环、交付两段式都在', () => {
  const text = policy()
  assert.match(text, /禁止使用 wait_agent/)
  assert.match(text, /## 推进循环/)
  assert.match(text, /不是终态/)
  for (const pattern of [/先等前置任务完成再派/, /等 A 结束后再建 B/, /为等前置可以 sleep/]) {
    assert.doesNotMatch(text, pattern, `policy 出现人工等待口径：${pattern}`)
  }
})

test('文案单源：任务链的规则句只在 copy.ts 定义一次', () => {
  const files: Array<[string, string]> = []
  const dir = new URL('../../packages/kernel/src/', import.meta.url)
  for (const file of readdirSync(dir, { recursive: true }).map(file => String(file).replaceAll('\\', '/'))) {
    if (!file.endsWith('.js') && !file.endsWith('.ts')) continue
    files.push([file, readFileSync(new URL(file, dir), 'utf8')])
  }
  files.push(['index.ts', readFileSync(new URL('../../index.ts', import.meta.url), 'utf8')])
  const filesWith = (marker: string): string[] => files.filter(([, text]) => text.includes(marker)).map(([file]) => file)
  for (const marker of ['依赖完成自动开始', '不要等 A 完成再来建 B', '插件队列自动晋升']) {
    assert.deepEqual(filesWith(marker), ['copy.ts'], `「${marker}」在其它模块又写了一份（应引用 copy.ts）`)
  }
})

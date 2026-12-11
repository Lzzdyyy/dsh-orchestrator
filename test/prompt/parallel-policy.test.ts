// 并行策略归层守卫：判据在 L1 单句（copy.ts 单源），明细只在技能文件；
// 写法本身可读，这里只锁类型防不住的部分——段位置、回涨、派发落点、拒绝回执。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { renderCoordinatorPolicy, renderWorktreePolicy, renderWriteGuardPolicy } from '../../index.ts'
import { PARALLEL_CRITERIA, PARALLEL_LINES } from '../../packages/kernel/src/copy.ts'
import { PROMPT_LAYERS, renderParallelPolicy } from '../../packages/surfaces/src/prompt-layers.ts'
import { renderBrief } from '../../packages/runtime/src/brief.ts'
import { renderTaskDetail } from '../../packages/runtime/src/task/detail.ts'
import { sameDirRejection } from '../../packages/runtime/src/write/guard.ts'
import { createTools } from '../../packages/surfaces/src/tools.ts'
import { loadConfig } from '../../packages/surfaces/src/config.ts'

const policy = () => renderCoordinatorPolicy({})
const SKILL = readFileSync(new URL('../../skills/orch-parallel/SKILL.md', import.meta.url), 'utf8')
const RULES = [
  PARALLEL_LINES.criteria, PARALLEL_LINES.prefer, PARALLEL_LINES.serial,
  PARALLEL_LINES.cost, PARALLEL_LINES.exceptions, PARALLEL_LINES.align,
]
const toolsOf = () => createTools({ db: {} as DatabaseSync, config: loadConfig({}) })

test('并行策略是 L1 的独立一段：排在任务链之后、worktree 与写域之前', () => {
  const text = policy()
  const parallel = text.indexOf('## 并行策略')
  assert.ok(parallel > 0, 'L1 缺少并行策略段')
  assert.ok(parallel > text.indexOf('## 任务链（dependsOn：依赖完成自动开始，不占你的回合）'), '并行策略应在任务链之后')
  assert.ok(parallel < text.indexOf('## worktree 隔离'), '并行策略应在 worktree 段之前')
  assert.ok(parallel < text.indexOf('## 同写域并发防护'), '并行策略应在写域段之前')
})

test('判据单句 + 技能指针；展开细则不回涨 L1', () => {
  const block = renderParallelPolicy()
  assert.ok(block.includes(PARALLEL_CRITERIA), '并行策略段缺少判据句')
  assert.ok(policy().includes(PARALLEL_CRITERIA), 'L1 policy 缺少判据句')
  assert.match(block, /详见 skill\(\{ name: 'orch-parallel' \}\)/)
  assert.ok(readdirSync(new URL('../../skills', import.meta.url)).includes('orch-parallel'), '技能指针指向的技能目录必须存在')
  for (const line of RULES) assert.equal(block.includes(line), false, `L1 段不该再摊开细则句：${line.slice(0, 24)}…`)
  for (const pattern of [/默认(?:先)?串行/, /默认排成(?:一条)?链/, /先串行再考虑并行/]) {
    assert.doesNotMatch(policy(), pattern, `policy 仍暗示默认串行：${pattern}`)
  }
  assert.doesNotMatch(block, /pnpm install/)
})

test('worktree / 写域段只留配置与技能指针，不重抄判据与出路清单', () => {
  const worktree = renderWorktreePolicy({})
  assert.match(worktree, /skill\(\{ name: 'orch-worktree' \}\)/)
  assert.doesNotMatch(worktree, /互不依赖且同写域/, 'worktree 段不该重抄并行判据')
  assert.doesNotMatch(worktree, /默认(?:先)?串行/)
  const guard = renderWriteGuardPolicy({})
  assert.match(guard, /sameDirGuard=require/)
  assert.match(guard, /同写域冲突直接拒绝/)
  assert.doesNotMatch(guard, /target 相同或 writeScopes 重叠/, '同写域定义归 schema/技能')
  assert.equal(guard.includes('被拒时按顺序选一条'), false, 'L1 写域段不该再摊开出路清单')
  // 出路顺序是行为约束：隔离并行排在「关旧任务重派」之前，allowConcurrent 最后。
  const worktreeSkill = readFileSync(new URL('../../skills/orch-worktree/SKILL.md', import.meta.url), 'utf8')
  const blocked = worktreeSkill.indexOf('被拒时按顺序选一条')
  assert.ok(blocked > 0, '技能文件缺少「被拒时按顺序选一条」')
  const parallelStep = worktreeSkill.indexOf('两个任务互不依赖、也不需要复用同一子会话上下文', blocked)
  const serialStep = worktreeSkill.indexOf('这个目录确实只该有一个任务在写', blocked)
  const dependsStep = worktreeSkill.indexOf('有先后关系', blocked)
  const forceStep = worktreeSkill.indexOf('用户明确要求并发写同一目录', blocked)
  assert.ok(parallelStep > blocked, '写域出路缺少「优先隔离并行」一条')
  assert.ok(parallelStep < serialStep && serialStep < dependsStep && dependsStep < forceStep, '写域出路顺序错误')
})

test('派发指引落在 task_create 描述与同写域拒绝回执（L1 不重抄）', () => {
  assert.equal(policy().includes('派发前先判三件事'), false, 'L1 不该再重抄派发三判据（落点是 task_create 描述）')
  const tool = toolsOf().find(item => item.name === 'task_create')
  assert.ok(tool !== undefined, '工具表缺少 task_create')
  for (const fragment of [
    'B 的输入是 A 的产物就 dependsOn 建链',
    '互不依赖、不复用同一子会话上下文、同写域会撞车就 worktree:true 隔离并行',
    'task_message 追问原会话',
  ]) assert.ok(tool.description.includes(fragment), `task_create 描述缺少：${fragment}`)
  assert.doesNotMatch(tool.description, /建议(?:考虑|可以)|可以考虑|视情况/)
  const oldTask = { id: 't-old', title: '旧任务', status: 'running' as const }
  const receipt = sameDirRejection({ target: '/repo', conflicts: [{ task: oldTask, target: '/repo' }] })
  assert.match(receipt, /dependsOn:\[旧任务\] 串行/)
  assert.match(receipt, /worktree:true 隔离并行/)
})

test('归层：并行策略属 L1，brief / task_detail 不复述', () => {
  const l1 = PROMPT_LAYERS.find(layer => layer.id === 'L1')
  assert.ok(l1 !== undefined, 'PROMPT_LAYERS 缺少 L1')
  assert.ok(l1.owns.some(item => item.includes('并行策略')), 'L1 owns 应登记并行策略')
  const legacyBriefInput = { taskId: 't-1a2b3c4d', taskRef: undefined }
  const brief = renderBrief(legacyBriefInput)
  assert.equal(brief.includes('并行策略'), false, 'brief 不该复述并行策略')
  const detail = renderTaskDetail(
    { id: 't-1', title: '示例', status: 'running', brief: { title: '示例', goal: '目标', acceptance: ['验收'] } },
    {},
  )
  assert.equal(detail.includes(PARALLEL_LINES.heading), false, 'task_detail 不许内联并行策略段')
})

test('文案单源：并行策略的规则句只在 copy.ts 定义一次', () => {
  const files: Array<[string, string]> = []
  const dir = new URL('../../packages/kernel/src/', import.meta.url)
  for (const file of readdirSync(dir, { recursive: true }).map(file => String(file).replaceAll('\\', '/'))) {
    if (!file.endsWith('.js') && !file.endsWith('.ts')) continue
    files.push([file, readFileSync(new URL(file, dir), 'utf8')])
  }
  files.push(['index.ts', readFileSync(new URL('../../index.ts', import.meta.url), 'utf8')])
  const filesWith = (marker: string): string[] => files.filter(([, text]) => text.includes(marker)).map(([file]) => file)
  for (const marker of ['判断标准（三条同时满足才并行）', '串行是**有依赖**时的解法', '并行越多合并面越大']) {
    assert.deepEqual(filesWith(marker), ['copy.ts'], `「${marker}」在其它模块又写了一份（应引用 copy.ts）`)
  }
})

// 提示词分层（prompt-layers）：各层渲染出的行为口径。
// 这一组不锁具体措辞，锁**归层**：同一条口径只许出现在一个层，跨层共享的必须逐字同源。
// t-4f7ce108：新增 W1（任务执行者 per-turn policy）。brief 与 worker persona 里的静态提示全部迁进 W1，
// 这一组同时锁住「brief 只剩一次性参数」「persona 只剩身份」「W1 的句子逐字来自 copy.ts」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DELIVERY_NOT_FINAL, PRESENT_LIMIT_TEXT, WORKER_CONTEXT_HINT,
  WORKER_MEMORY_HINT, renderRolesPolicy, renderWorkerPolicy,
} from '../../packages/surfaces-core/src/prompt-layers.ts'
import {
  ROLE_LINES, WORKER_PERMISSION_HINT, WORKER_POLICY_HEADING, WORKER_POLICY_LINES, WORKER_SCOPE_HINT,
} from '../../packages/kernel/src/copy.ts'
import { renderCoordinatorPolicy } from '../../index.ts'
import { CONFIRM_HINT, SUMMARY_FIELDS, renderBrief } from '../../packages/runtime-core/src/brief.ts'
import { renderTaskDetail } from '../../packages/runtime-task/src/task/detail.ts'
import { ONBOARDING_PROMPT } from '../../packages/surfaces-core/src/onboarding.ts'
import { DELIVERED_HINT, PRESENT_HINT } from '../../packages/runtime-core/src/notify.ts'
import { PRESET_PREFERENCES, renderPreferenceBlock } from '../../packages/runtime-agents/src/preferences.ts'

const sampleDetail = () => renderTaskDetail({
  id: 't-1', title: '示例', status: 'running',
  brief: { title: '示例', goal: '目标', acceptance: ['验收'], constraints: ['约束'] },
})
const l1Policy = () => renderCoordinatorPolicy({})

test('L1 承担全部协调者规则（每回合重渲染的那一层）', () => {
  const policy = l1Policy()
  for (const fragment of ['wait_agent', "task_message({ action: 'close' })", 'task_message', 'present', 'read_workspace', 'ask_user_question', 'schedule_create', 'grill-me']) {
    assert.ok(policy.includes(fragment), `L1 缺 ${fragment}`)
  }
  assert.match(policy, /skill\(\{ name: 'grill-me' \}\)/, 'L1 应给出加载 grill-me 的调用形状')
  assert.match(policy, /读产物用 read_workspace/, 'L1 应把文件读取指向 read_workspace')
  assert.match(policy, /读整机文件\/检索派只读子任务/, 'L1 应要求读整机文件/检索时派只读子任务')
  assert.match(policy, /凭据不读不转述/, 'L1 必须常驻「凭据不读不转述」安全条款')
  assert.doesNotMatch(policy, /原生 read|glob\/grep|grep 用随包 ripgrep/, 'L1 不应再声称能 read/glob/grep')
  for (const name of ['subagent_codex', 'subagent_claude_code']) assert.ok(policy.includes(name), `L1 应点名 ${name}`)
  assert.match(policy, /不直接调用 subagent_codex \/ subagent_claude_code[^。]*只允许子会话用/, 'L1 应说明直连子代理工具只允许子会话用')
  assert.doesNotMatch(policy, /只有用户明确指定时才用/, '硬拦后不应保留「用户指定可用」的例外措辞')
  assert.match(policy, /全新只读子任务复核/, 'L1 应给 done 后独立复核的触发口径')
  assert.match(policy, /不复用原会话，避免自证/, 'L1 应说明复核不复用原会话（避免自证）')
  assert.match(policy, /## worktree 隔离/)
  assert.match(policy, /## 同写域并发防护/)
  assert.match(policy, /## 交互三闸门/)
  assert.match(policy, /直答＝不动文件/)
  assert.match(policy, /补细节：转原会话/)
})

// ---- W1：任务执行者 per-turn policy（t-4f7ce108） ---------------------------------

test('W1 段落固定七句 + 条件一句：句子逐字来自 copy.ts', () => {
  const plain = renderWorkerPolicy()
  assert.match(plain, new RegExp(`^## ${WORKER_POLICY_HEADING}`))
  for (const [key, line] of Object.entries(WORKER_POLICY_LINES)) {
    if (key === 'worktree') {
      assert.equal(plain.includes(line), false, '非隔离任务不给装依赖授权')
      continue
    }
    assert.ok(plain.includes(line), `W1 缺少 ${key} 的句子`)
  }
  assert.ok(plain.includes(WORKER_SCOPE_HINT), 'W1 应有改动范围一句')
  const scopeOrder = (['detail', 'scope', 'blocked'] as const).map(key => plain.indexOf(WORKER_POLICY_LINES[key]))
  assert.ok(scopeOrder.every(index => index >= 0), 'W1 应同时含 detail / scope / blocked')
  assert.deepEqual([...scopeOrder].sort((a, b) => a - b), scopeOrder, 'W1 渲染顺序应为 detail → scope → blocked')
  assert.ok(plain.includes(WORKER_MEMORY_HINT), 'W1 应有项目经验沉淀引导')
  assert.ok(plain.includes(WORKER_PERMISSION_HINT), 'W1 应有权限/环境失败的回报要求')
  assert.equal(WORKER_POLICY_LINES.permission, WORKER_PERMISSION_HINT)
  for (const worktreeState of ['requested', 'created', 'reused']) {
    assert.ok(renderWorkerPolicy({ worktreeState }).includes(WORKER_POLICY_LINES.worktree), `${worktreeState} 应给装依赖授权`)
  }
  for (const worktreeState of [undefined, 'none', 'degraded', 'rejected', 'failed', 'cleaned']) {
    assert.equal(renderWorkerPolicy({ worktreeState }).includes(WORKER_POLICY_LINES.worktree), false, String(worktreeState))
  }
})

test('W1 每句逐字单源：段落里的条目全部来自 copy.ts 的 WORKER_POLICY_LINES', () => {
  const policy = renderWorkerPolicy({ worktreeState: 'created' })
  const expected = [
    WORKER_POLICY_LINES.detail, WORKER_POLICY_LINES.skill, WORKER_POLICY_LINES.scope,
    WORKER_POLICY_LINES.blocked, WORKER_POLICY_LINES.permission, WORKER_POLICY_LINES.report,
    WORKER_POLICY_LINES.context, WORKER_POLICY_LINES.memory, WORKER_POLICY_LINES.worktree,
  ].map(line => `- ${line}`)
  assert.deepEqual(policy.split('\n').filter(item => item.startsWith('- ')), expected)
})

test('W1 专家角色段（R6）：有 role 才出现，职责原文每回合注入，无 role 时输出逐字不变', () => {
  const role = { id: 'review', name: '代码审查', responsibility: '只找具体缺陷、风险与漏测点；不重构。' }
  const withRole = renderWorkerPolicy({ role })
  assert.ok(withRole.includes(`## ${ROLE_LINES.heading}：代码审查`), 'W1 应有专家角色段标题')
  assert.ok(withRole.includes(role.responsibility), 'W1 应带职责原文')
  assert.ok(withRole.indexOf(role.responsibility) < withRole.indexOf(WORKER_POLICY_LINES.detail), '职责段应排在固定八句之前')
  const plain = renderWorkerPolicy()
  assert.equal(plain, renderWorkerPolicy({}))
  assert.equal(plain.includes(ROLE_LINES.heading), false)
  assert.equal(renderWorkerPolicy({ role: {} }).includes(ROLE_LINES.heading), false)
})

test('L1 角色目录段（R6）：配了角色才出现（只列 id），空配置时 policy 逐字不变', () => {
  const roles = '[{"id":"review","responsibility":"x"},{"id":"arch","responsibility":"y"}]'
  const configured = renderCoordinatorPolicy({ roles })
  assert.ok(configured.includes('task_create.role）'), 'L1 角色段应说明 role 参数')
  assert.ok(configured.includes('review、arch'), 'L1 角色段应列出可用角色 id')
  assert.equal(renderRolesPolicy([]), '')
  const plain = l1Policy()
  assert.equal(plain.includes(ROLE_LINES.heading), false, '没配角色时 L1 不该出现角色段')
  assert.equal(plain, renderCoordinatorPolicy({ roles: '' }))
})

test('W1 与 brief / persona / task_detail 的句子不重复（同一句只在一层）', () => {
  const brief = renderBrief({ taskRef: 'tk-1a2b3c', access: 'full' })
  const detail = sampleDetail()
  const policy = renderWorkerPolicy({ worktreeState: 'created' })
  for (const line of Object.values(WORKER_POLICY_LINES)) {
    assert.equal(brief.includes(line), false, 'brief 不许内联 W1 的句子')
    assert.equal(detail.includes(line), false, 'task_detail 不许内联 W1 的句子')
  }
  assert.equal(policy.includes('【任务详情】'), false)
  const yml = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  // v1 起任务执行者 persona 在 orch-executor Preset 内，不再与旧 worker 预设同文。
  const executorPrefix = yml.split('id: orch-executor\n')[1] ?? ''
  assert.equal(executorPrefix.includes(WORKER_CONTEXT_HINT), false, 'executor persona 不再内联上下文引导（归 W1）')
  assert.match(executorPrefix, /你是代码执行子代理/, 'executor persona 只留身份与写域约束')
  assert.match(WORKER_CONTEXT_HINT, /主动调 context/)
  assert.match(WORKER_CONTEXT_HINT, /不要等协调者注入/)
})

test('L4 onboarding 瘦身：不再复述 L1 的 6 条能力边界（审计 §2.7）', () => {
  assert.match(ONBOARDING_PROMPT, /先向用户简短介绍/)
  assert.match(ONBOARDING_PROMPT, /sandbox:'readonly',worktree:false/)
  assert.ok(ONBOARDING_PROMPT.length < 620, `onboarding 应瘦身到 620 字以内，实际 ${ONBOARDING_PROMPT.length}`)
  assert.match(ONBOARDING_PROMPT, /系统提示词/)
})

test('L2 brief 只指路、只报送商品：不定义交付/关闭口径，不讲协调者工具，不复述 L1 分级与评估', () => {
  const brief = renderBrief({ taskRef: 'tk-1a2b3c', access: 'full' })
  assert.match(brief, /【任务引用】tk-1a2b3c/)
  assert.match(brief, /task_query/)
  assert.doesNotMatch(brief, /task_close|present|read_workspace|已交付待确认/)
  assert.doesNotMatch(brief, /task_report|worktree 检出|主动调 context/)
})

test('L3 task_detail 只给任务详情：不重复 brief 的指路，不讲协调者口径，不重复 W1 的回报口径', () => {
  const detail = sampleDetail()
  assert.match(detail, /【验收标准】/)
  assert.match(detail, /【约束】/)
  assert.doesNotMatch(detail, /先调 task_query/)
  assert.doesNotMatch(detail, new RegExp(SUMMARY_FIELDS))
  assert.doesNotMatch(detail, /progress \/ done \/ blocked \/ needs_auth/)
})

test('通知只讲动作：交付指令与 present 上限不重复解释能力边界', () => {
  assert.match(PRESENT_HINT, new RegExp(PRESENT_LIMIT_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(PRESENT_HINT, /已登记的产物/)
})

test('L1 允许协调者按需加载技能来判断派活（只读不执行、一次 1–2 个）', () => {
  const policy = l1Policy()
  assert.match(policy, /技能按需加载，只为判断怎么派活/)
  assert.match(policy, /\*\*只读不执行\*\*：加载技能 ≠ 按技能步骤干活/)
  assert.match(policy, /一次 1–2 个/)
  assert.match(policy, /能直接回答的不加载/)
  assert.match(policy, /task_create 的 goal \/ constraints/)
  assert.doesNotMatch(policy, /skill\s*\([^)]*\)[^。\n]*写文件/)
  assert.equal(renderBrief({ taskRef: 'tk-test1' }).includes('按需加载技能'), false)
  assert.equal(sampleDetail().includes('按需加载技能'), false)
})

test('矛盾 2 已修：交付口径只有 W1 一份（summary 三问 + done 清空 question/options）', () => {
  const policy = renderWorkerPolicy()
  assert.ok(CONFIRM_HINT.includes(SUMMARY_FIELDS))
  assert.ok(policy.includes(SUMMARY_FIELDS))
  for (const text of [CONFIRM_HINT, policy, l1Policy(), ONBOARDING_PROMPT, DELIVERED_HINT]) {
    assert.doesNotMatch(text, /选项进\s*question\+options/)
  }
  assert.match(CONFIRM_HINT, /done 会清空 question\/options/)
})

test('矛盾 1/3 已修：文档不再教「选项进 question+options」，brief 行数描述与实现一致', () => {
  for (const file of ['docs/LIMITATIONS.md', 'docs/testing.md', 'docs/ARCHITECTURE.md', 'README.md']) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /选项进\s*question\+options/, `${file} 仍在教不存在的能力`)
  }
  const limits = readFileSync(new URL('../../docs/LIMITATIONS.md', import.meta.url), 'utf8')
  assert.match(limits, /done\*\*?不支持|不支持 `question`\/`options`|会把它们清空/)
  assert.match(readFileSync(new URL('../../docs/testing.md', import.meta.url), 'utf8'), /2–4 行/)
})

test('跨层共享口径只有一个来源：present 上限、交付不是结束', () => {
  assert.match(PRESENT_LIMIT_TEXT, /1-4 个最关键的/)
  assert.ok(l1Policy().includes(PRESENT_LIMIT_TEXT))
  assert.ok(PRESENT_HINT.includes(PRESENT_LIMIT_TEXT))
  assert.match(DELIVERY_NOT_FINAL, /不是终态/)
  for (const [name, text] of [['L1', l1Policy()], ['W1', renderWorkerPolicy()], ['NOTIFY', DELIVERED_HINT]]) {
    assert.doesNotMatch(text, /done\s*即(?:任务)?(?:结束|终态|完成)/, `${name} 出现「done 即结束」`)
  }
})

test('偏好段归 L1 末尾：优先级低于硬规则，且可单独开关', () => {
  const block = renderPreferenceBlock(PRESET_PREFERENCES, { maxItems: 24, maxChars: 2400 })
  assert.match(block, /^## 偏好/)
  assert.match(block, /不覆盖/)
  assert.match(block, /硬性规则/)
  assert.match(block, /- \[派发\]/)
})

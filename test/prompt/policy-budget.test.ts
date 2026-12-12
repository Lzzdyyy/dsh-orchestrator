// 协调者 policy 的字符预算回归门：总量/分段上限、minimal 档、极端预算下不可逆闸门不降级、
// 降级顺序。计长按码点（`[...text].length`），与 renderCoordinatorPolicy 的 policyMaxChars 同口径。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COORDINATOR_POLICY, renderCoordinatorPolicy, renderInteractionPolicy, renderWorktreePolicy,
  renderWriteGuardPolicy, resetPolicyDropWarnings,
} from '../../index.ts'
import { PLAN_APPROVAL_OPTIONS_TEXT } from '../../packages/kernel/src/copy.ts'
import {
  POLICY_DROP_ORDER, POLICY_MINIMAL_SEGMENTS, renderAdvanceLoopPolicy, renderDecisionPolicy,
  renderParallelPolicy, renderTaskChainPolicy, renderWorkerPolicy,
} from '../../packages/surfaces-core/src/prompt-layers.ts'

/** 码点计长（与 policyMaxChars 同口径）。 */
const chars = (text: string): number => [...text].length

/** 默认配置总量上限（实测 2722，余量给措辞微调）。 */
const TOTAL_MAX = 2780
/** minimal 档上限（实测 1601）。 */
const MINIMAL_MAX = 1660
/** W1 每次注入上限（实测 1325）。 */
const WORKER_MAX = 1380

/** 八段逐段上限：只防回涨，不逼着继续压。 */
const SEGMENT_CAPS: Readonly<Record<string, number | undefined>> = Object.freeze({
  hard: 1350, gates: 520, decision: 330, advance: 230,
  chain: 150, parallel: 150, worktree: 130, writeGuard: 150,
})

/** 八段逐段文本（顺序与 renderCoordinatorPolicy 的拼接顺序一致）。 */
const segmentsOf = (config: Parameters<typeof renderWorktreePolicy>[0] = {}) => ({
  hard: COORDINATOR_POLICY,
  gates: renderInteractionPolicy(),
  decision: renderDecisionPolicy(),
  advance: renderAdvanceLoopPolicy(),
  chain: renderTaskChainPolicy(),
  parallel: renderParallelPolicy(),
  worktree: renderWorktreePolicy(config),
  writeGuard: renderWriteGuardPolicy(config),
})

/** 捕获一次渲染期间的 console.warn（测试统一用「一次渲染 + 断言警告」的姿势）。 */
const captureWarnings = <T>(render: () => T): { value: T, warnings: string[] } => {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '))
  try { return { value: render(), warnings } } finally { console.warn = original }
}

test('① 默认配置：协调者 policy 总量不超预算上限', () => {
  resetPolicyDropWarnings()
  const policy = renderCoordinatorPolicy({})
  assert.ok(chars(policy) <= TOTAL_MAX, `L1 policy 实测 ${chars(policy)} 字符，超出上限 ${TOTAL_MAX}`)
})

test('①b 硬规则段只放工具边界与派发/交付，不再承载分级与拍板细则', () => {
  assert.match(COORDINATOR_POLICY, /### 工具边界/)
  assert.match(COORDINATOR_POLICY, /### 派发与交付/)
  // 工具数量/旧工具迁移表属于工具面文档，不再常驻每回合提示词。
  assert.doesNotMatch(COORDINATOR_POLICY, /12 个工具|旧 task_/)
  // 判级表与计划批准细则各有唯一所有者，硬规则段只留短指针。
  assert.equal(COORDINATOR_POLICY.includes('| 直答 |'), false)
})

test('①c 结构重排：下沉的细节不再回到常驻段（反回涨），两个技能目录是它们的落点', () => {
  const policy = renderCoordinatorPolicy({})
  // 判级全表 / 不算堵塞项清单 / 追加 R0–R2 细节 / 四选一选项 / 拍板仪式 / 推进会细节：都在技能里。
  for (const detail of [
    '| 直答 |', '不算堵塞项', '只补细节、不动验收与已交付结论', 'D1/D2', 'renderDecisionSummary',
    '上述顺序不能换', '回到第 2 步', PLAN_APPROVAL_OPTIONS_TEXT, '软门禁', '不重复轰炸',
  ]) {
    assert.equal(policy.includes(detail), false, `L1 不该再摊开细节：${detail}`)
  }
  // 指针必须在：技能名写进常驻段，否则细节无处可取。
  assert.match(policy, /dispatch-gates/)
  assert.match(policy, /approval-flow/)
  assert.match(policy, /skill\(\{ name: 'dispatch-gates' \}\)/)
  assert.match(policy, /skill\(\{ name: 'approval-flow' \}\)/)
})

test('② minimal 档：只留硬规则 + 拍板流程，且体量显著更小', () => {
  resetPolicyDropWarnings()
  const minimal = renderCoordinatorPolicy({ promptProfile: 'minimal' })
  assert.ok(chars(minimal) <= MINIMAL_MAX, `minimal 档实测 ${chars(minimal)} 字符，超出上限 ${MINIMAL_MAX}`)
  // 结构口径：只保留 POLICY_MINIMAL_SEGMENTS 这两段，其余六段的标题一个都不许出现。
  for (const [id, text] of Object.entries(segmentsOf())) {
    const heading = text.split('\n')[0]
    const present = minimal.includes(heading)
    assert.equal(present, (POLICY_MINIMAL_SEGMENTS as readonly string[]).includes(id), `minimal 档里「${id}」段的出现与否不符合预期`)
  }
})

test('③ 预算压到 1500：三个不可逆探针仍在（硬规则段与拍板流程段永不降级）', () => {
  resetPolicyDropWarnings()
  const squeezed = renderCoordinatorPolicy({ policyMaxChars: 1500 })
  // 探针 1：wait_agent 禁令（硬规则段）。探针 2：硬规则段仍在（直连子代理工具只允许子会话用）。
  // 探针 3：拍板硬闸门（拍板流程段）：计划批准必须由用户拍板。
  assert.match(squeezed, /禁止使用 wait_agent/, 'wait_agent 禁用句被降级丢掉了')
  assert.match(squeezed, /不直接调用 subagent_codex \/ subagent_claude_code/, '硬规则段的直连子代理禁令被降级丢掉了')
  assert.match(squeezed, /计划批准必须由用户拍板/, '拍板硬闸门被降级丢掉了')
  // 预算再小也不许降到「两段不可逆闸门」以下——超预算是可接受的，丢闸门不是。
  const floor = renderCoordinatorPolicy({ promptProfile: 'minimal', policyMaxChars: 1500 })
  assert.equal(squeezed, floor, 'full 档压到 1500 后的结果应与 minimal 档一致（只剩两段不可逆闸门）')
})

test('④ 八段逐段不超上限（防「总量没超但某段偷偷膨胀」）', () => {
  const segments = segmentsOf()
  const segmentsById: Record<string, string | undefined> = segments
  for (const [id, text] of Object.entries(segments)) {
    const cap = SEGMENT_CAPS[id]
    assert.ok(cap !== undefined, `段 ${id} 没有上限口径`)
    assert.ok(chars(text) <= cap, `段「${id}」实测 ${chars(text)} 字符，超出逐段上限 ${cap}`)
  }
  // 段表必须覆盖 POLICY_DROP_ORDER 里的每个可降级段，否则降级顺序会指向不存在的段。
  for (const id of POLICY_DROP_ORDER) {
    assert.ok(segmentsById[id] !== undefined, `降级顺序里的「${id}」不是八段之一`)
    assert.equal((POLICY_MINIMAL_SEGMENTS as readonly string[]).includes(id), false, `不可降级段「${id}」不得出现在降级顺序里`)
  }
})

test('⑤ W1 每次注入不超上限', () => {
  const worker = renderWorkerPolicy()
  assert.ok(chars(worker) <= WORKER_MAX, `W1 实测 ${chars(worker)} 字符，超出上限 ${WORKER_MAX}`)
})

test('降级顺序：超预算时按固定顺序丢段，且每次只 warn 一次', () => {
  resetPolicyDropWarnings()
  // 预算刚好卡在「丢前两段够、丢第三段不够」的位置之外：用 2000 逼它把可降级段丢到底。
  const { warnings } = captureWarnings(() => {
    renderCoordinatorPolicy({ policyMaxChars: 2000 })
    renderCoordinatorPolicy({ policyMaxChars: 2000 })
  })
  // 第二次渲染不再重复 warn（进程级去重）。
  const dropped = warnings.filter(line => line.includes('已丢弃'))
  assert.ok(dropped.length > 0, '超预算应至少 warn 一次')
  assert.equal(new Set(dropped).size, dropped.length, `同一次降级被重复 warn：${dropped.length} 条`)
  // 顺序口径：并行最先、三闸门最后（硬规则与拍板流程不在表里）。
  assert.deepEqual([...POLICY_DROP_ORDER], ['parallel', 'chain', 'worktree', 'writeGuard', 'advance', 'gates'])
})

test('预算内不降级：八段全渲染，不产生任何降级 warn', () => {
  resetPolicyDropWarnings()
  const { value: policy, warnings } = captureWarnings(() => renderCoordinatorPolicy({ policyMaxChars: 20000 }))
  assert.deepEqual(warnings, [], `预算充足时不该 warn：${warnings.join(' | ')}`)
  for (const text of Object.values(segmentsOf())) assert.ok(policy.includes(text), '预算内应八段全渲染')
})

// C3：协调者 policy 的**字符预算回归门**。
//
// 为什么要有这个文件：C2 把四段压成判据句以后，L1 的体量靠「这次压了多少」这种一次性结论是守不住的——
// 下一次谁再往 policy 里加两句，没有任何东西会红。这里把「预算」变成断言：
//   ① 默认配置下总量有上限；② minimal 档更小；③ 预算被压到极小时**三个不可逆探针仍在**
//   （硬规则段与拍板流程段永不降级）；④ 八段逐段各有上限，防「总量没超但某一段偷偷膨胀」。
//
// 口径说明：计长一律按**码点**（`[...text].length`），与 renderCoordinatorPolicy 的 policyMaxChars 一致；
// 不用 `.length`（UTF-16 会把中文算 1、emoji 算 2，与用户直觉和配置口径都不符）。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COORDINATOR_POLICY, renderCoordinatorPolicy, renderInteractionPolicy, renderWorktreePolicy,
  renderWriteGuardPolicy, resetPolicyDropWarnings,
} from '../../index.js'
import { PLAN_APPROVAL_OPTIONS_TEXT } from '../../src/copy.js'
import {
  POLICY_DROP_ORDER, POLICY_MAX_CHARS_MIN, POLICY_MINIMAL_SEGMENTS, renderAdvanceLoopPolicy, renderDecisionPolicy,
  renderParallelPolicy, renderTaskChainPolicy, renderWorkerPolicy,
} from '../../src/prompt-layers.js'

/** 码点计长（与 policyMaxChars 同口径）。 */
const chars = text => [...text].length

/**
 * ① 默认配置下的总量上限（2026-11-29 第二批「结构重排」：4392 → 实测 2410）。
 *
 * 目标 ≈2,180（用户口径）；实测 2410 = +10.6%：其中 21 码点是复核要求补回的常驻必需句
 * （「凭据不读不转述」安全条款 + 「均按推荐必须由用户点选」拍板闸门），复核给的上限是 ≤2450。
 * 差额来自常驻保留清单里那些「不能下沉」的句子（身份+判级一句、技能加载许可、四类堵塞项一句、
 * 拍板硬闸门、done 两段式、独立复核、工具边界、worktree/写域配置渲染、任务链/并行判据）——
 * 再压就要删规则本身，不是压措辞了。细节量级：判级全表 1310→判级一句 452（gates 段）、
 * 拍板 847→279、推进循环 438→179，腾出的 2,003 码点全部落在 skills/dispatch-gates 与 skills/approval-flow。
 */
// 2026-12-01：硬规则段新增「按任务类型路由技能」一句（重构 → refactor，其余 → karpathy-guidelines），
// 实测 2410 → 2550；2026-12-05 worker 指针句 +136 → 2686；上限同步抬到 2740，仍只留措辞微调余量。
// 2026-12-05（复核返修口径）：独立复核那句所在 bullet 内补「统一修」一句 36 码点，实测 2686 → 2722；
// 上限 2740 → 2780，余量 58 给措辞微调。
const TOTAL_MAX = 2780
/** ② minimal 档上限（结构重排后 1289，路由句后 1429，worker 句后 1565，复核统一修句后实测 1601）。 */
const MINIMAL_MAX = 1660
/** 默认拆解只添一条常驻指引，其他规则的预算保持不变。 */
const DECOMPOSE_MAX = 155
/** ⑤ W1 每次注入体量上限（路由句后实测 1325）。 */
const WORKER_MAX = 1380

/**
 * ④ 八段逐段上限（C3 落地时的实测值 + 少量余量，只防回涨、不逼着继续压）。
 *
 * 为什么逐段也要管：总量是一条线，一条线挡不住「这段加 200、那段减 200」的腾挪——
 * 真正要守的是「每一段都别再长回去」。
 */
const SEGMENT_CAPS = Object.freeze({
  // 1600 → 1750（派发三判据）→ 1320（去重第一批）→ 1050（结构重排：只留总原则 + 各能力一句判据 +
  // 不可逆闸门 + 技能加载触发 + 凭据安全句，实测 995）→ 1170（+ 按任务类型路由技能一句，实测 1135）→ 1310（+ worker 指针句，实测 1271）。
  // 1350：复核统一修一句 +36 落在这一段，实测 1307，余量 43。
  hard: 1350,
  // 1310（判级全表那一段）→ 452（判级一句 + 四类堵塞项一句 + 追加一句），余量只够换同义词。
  gates: 520,
  // 847（五条拍板规则）→ 292（拍板硬闸门一句 + 四选一指针 + 均按推荐必须用户点选）。
  decision: 330,
  // 438（五条推进规则）→ 179（三类动作一句）。
  advance: 230,
  chain: 150,
  parallel: 150,
  worktree: 130,
  writeGuard: 150,
})

/** 八段逐段文本（顺序与 renderCoordinatorPolicy 的拼接顺序一致）。 */
const segmentsOf = (config = {}) => ({
  hard: COORDINATOR_POLICY,
  gates: renderInteractionPolicy(),
  decision: renderDecisionPolicy(),
  advance: renderAdvanceLoopPolicy(),
  chain: renderTaskChainPolicy(),
  parallel: renderParallelPolicy(),
  worktree: renderWorktreePolicy(config),
  writeGuard: renderWriteGuardPolicy(config),
})

test('① 默认配置：协调者 policy 总量不超预算上限', () => {
  resetPolicyDropWarnings()
  const policy = renderCoordinatorPolicy({})
  const disabled = renderCoordinatorPolicy({ coordinatorDefaultDecompose: false })
  assert.ok(chars(disabled) <= TOTAL_MAX, `关闭拆解时 L1 policy 实测 ${chars(disabled)} 字符，超出上限 ${TOTAL_MAX}`)
  assert.ok(chars(policy) <= TOTAL_MAX + DECOMPOSE_MAX, `默认 L1 policy 实测 ${chars(policy)} 字符，超过上限`)
})

test('默认拆解的常驻规则简短，压到最低预算时仍保留不可降级段', () => {
  resetPolicyDropWarnings()
  const config = { promptProfile: 'minimal', policyMaxChars: POLICY_MAX_CHARS_MIN }
  const disabled = renderCoordinatorPolicy({ ...config, coordinatorDefaultDecompose: false })
  const enabled = renderCoordinatorPolicy({ ...config, coordinatorDefaultDecompose: true })
  const extra = chars(enabled) - chars(disabled)
  assert.ok(extra > 0 && extra <= DECOMPOSE_MAX, `默认拆解规则应简短，实际增量 ${extra} 字符`)
  assert.ok(chars(disabled) <= MINIMAL_MAX, '关闭拆解时保留原 minimal 上限')
  assert.ok(chars(enabled) <= MINIMAL_MAX + DECOMPOSE_MAX)
  assert.ok(chars(enabled) <= POLICY_MAX_CHARS_MIN)
  assert.ok(enabled.includes(COORDINATOR_POLICY), '不能挤掉工具和派发硬规则')
  assert.ok(enabled.includes(renderDecisionPolicy()), '不能挤掉拍板硬闸门')
})

test('①b 硬规则段只放工具边界与派发/交付，不再承载分级与拍板细则', () => {
  assert.match(COORDINATOR_POLICY, /### 工具边界/)
  assert.match(COORDINATOR_POLICY, /### 派发与交付/)
  // 工具数量/旧工具迁移表属于工具面文档，不再常驻每回合提示词。
  assert.doesNotMatch(COORDINATOR_POLICY, /12 个工具|旧 task_/)
  // 判级表与计划批准细则各有唯一所有者，硬规则段只留短指针。
  assert.equal(COORDINATOR_POLICY.includes('| 直答 |'), false)
  assert.equal(COORDINATOR_POLICY.includes('options 固定四项'), false)
  assert.equal(COORDINATOR_POLICY.includes('renderDecisionSummary'), false)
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
  // 结构口径：只保留 POLICY_MINIMAL_SEGMENTS 这两段，其余六段的标题一个都不许出现。
  const kept = segmentsOf()
  for (const [id, text] of Object.entries(kept)) {
    const heading = text.split('\n')[0]
    const present = minimal.includes(heading)
    assert.equal(present, POLICY_MINIMAL_SEGMENTS.includes(id), `minimal 档里「${id}」段的出现与否不符合预期`)
  }
})

test('③ 预算压到 1500：三个不可逆探针仍在（硬规则段与拍板流程段永不降级）', () => {
  resetPolicyDropWarnings()
  // 结构重排后 full 只有 2410：预算取 1500 = 比「硬规则 + 拍板流程」多一点、比 full 小，
  // 逼它把 gates/advance/chain/parallel/worktree/writeGuard 六段全丢，只剩两段不可逆闸门。
  const squeezed = renderCoordinatorPolicy({ policyMaxChars: 1500 })
  // 探针 1：wait_agent 禁令（硬规则段）。
  assert.match(squeezed, /禁止使用 wait_agent/, 'wait_agent 禁用句被降级丢掉了')
  // 探针 2：硬规则段仍在——access:'full' 的边界说明已去重到 task_create.access 描述，
  // 这里换成同一段里另一条不可逆禁令（直连子代理工具只允许子会话用）。
  assert.match(squeezed, /不直接调用 subagent_codex \/ subagent_claude_code/, '硬规则段的直连子代理禁令被降级丢掉了')
  // 探针 3：拍板硬闸门（拍板流程段）。四选一选项文本已下沉 skills/approval-flow（结构重排），
  // 这里换成拍板段里真正不可降级的那句：计划必须用户拍板。
  assert.match(squeezed, /计划批准必须由用户拍板/, '拍板硬闸门被降级丢掉了')
  // 预算再小也不许降到「两段不可逆闸门」以下——超预算是可接受的，丢闸门不是。
  const floor = renderCoordinatorPolicy({ promptProfile: 'minimal', policyMaxChars: 1500 })
  assert.equal(squeezed, floor, 'full 档压到 1500 后的结果应与 minimal 档一致（只剩两段不可逆闸门）')
})

test('④ 八段逐段不超上限（防「总量没超但某段偷偷膨胀」）', () => {
  const segments = segmentsOf()
  for (const [id, text] of Object.entries(segments)) {
    const cap = SEGMENT_CAPS[id]
    assert.ok(cap !== undefined, `段 ${id} 没有上限口径`)
    assert.ok(chars(text) <= cap, `段「${id}」实测 ${chars(text)} 字符，超出逐段上限 ${cap}`)
  }
  // 段表必须覆盖 POLICY_DROP_ORDER 里的每个可降级段，否则降级顺序会指向不存在的段。
  for (const id of POLICY_DROP_ORDER) {
    assert.ok(segments[id] !== undefined, `降级顺序里的「${id}」不是八段之一`)
    assert.equal(POLICY_MINIMAL_SEGMENTS.includes(id), false, `不可降级段「${id}」不得出现在降级顺序里`)
  }
})

test('⑤ W1 每次注入不超上限', () => {
  const worker = renderWorkerPolicy()
  assert.ok(chars(worker) <= WORKER_MAX, `W1 实测 ${chars(worker)} 字符，超出上限 ${WORKER_MAX}`)
})

test('降级顺序：超预算时按固定顺序丢段，且每次只 warn 一次', () => {
  resetPolicyDropWarnings()
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    // 预算刚好卡在「丢前两段够、丢第三段不够」的位置之外：用 2000 逼它把可降级段丢到底。
    renderCoordinatorPolicy({ policyMaxChars: 2000 })
    renderCoordinatorPolicy({ policyMaxChars: 2000 })
  } finally {
    console.warn = original
  }
  // 第二次渲染不再重复 warn（进程级去重）。
  const dropped = warnings.filter(line => line.includes('已丢弃'))
  assert.ok(dropped.length > 0, '超预算应至少 warn 一次')
  assert.equal(new Set(dropped).size, dropped.length, `同一次降级被重复 warn：${dropped.length} 条`)
  // 顺序口径：并行最先、三闸门最后（硬规则与拍板流程不在表里）。
  assert.deepEqual([...POLICY_DROP_ORDER], ['parallel', 'chain', 'worktree', 'writeGuard', 'advance', 'gates'])
})

test('预算内不降级：八段全渲染，不产生任何降级 warn', () => {
  resetPolicyDropWarnings()
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let policy
  try {
    policy = renderCoordinatorPolicy({ policyMaxChars: 20000 })
  } finally {
    console.warn = original
  }
  assert.deepEqual(warnings, [], `预算充足时不该 warn：${warnings.join(' | ')}`)
  for (const text of Object.values(segmentsOf())) assert.ok(policy.includes(text), '预算内应八段全渲染')
})

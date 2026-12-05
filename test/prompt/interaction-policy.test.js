// 交互三闸门（0.26.0）：开工前确认（T0–T3）→ 执行期少打扰（B1–B4）→ 变更先评估（R0–R2）。
//
// 这批用例锁的是**结构与口径**，不是逐字措辞：段在 L1 且排在 worktree/写域之前、判级可判定、堵塞项四类
// 与 W1 同源、R0–R2 三档与「先评估 → 再确认 → 才通知」的顺序闸门都在。
// 为什么单独一个文件：三闸门是协调者每回合都要读的行为规则，删掉一段或把顺序调换都不会报错，
// 只会让「该问没问 / 不该问又问」在真机上悄悄回来。
//
// 第二批瘦身（2026-11-29 结构重排）：同一条规则现在分两层锁——
//   ① L1 常驻段（`renderInteractionPolicy`）：判级一句、T1 不可逆闸门、四类堵塞项一句、追加一句；
//   ② 技能正文（`skills/dispatch-gates/SKILL.md`）：判级全表、不算堵塞项清单、追加 R0–R2 与评估三行。
// 原锁 L1 正文的细节断言一律改锁**新位置**（技能正文），并加「反回涨」：细节不许再回到每回合都在的 L1。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { renderCoordinatorPolicy, renderInteractionPolicy } from '../../index.js'
import { renderBrief } from '../../src/brief.js'
import { BLOCKER_RULE, CHANGE_REVIEW_FIELDS, PLAN_APPROVAL_OPTIONS_TEXT } from '../../src/copy.js'
import { ADVANCE_LOOP_LINES, renderWorkerPolicy } from '../../src/prompt-layers.js'
import { BUNDLED_SKILL_NAMES, apply as applyBundledSkills, readBundledSkill } from '../../src/skill-bundled.js'
import { createTools } from '../../src/tools.js'
import { loadConfig } from '../../src/config.js'

const policy = () => renderCoordinatorPolicy({})
const section = () => renderInteractionPolicy()
/** 细节的唯一落点：`dispatch-gates` 管判级/堵塞项/追加评估，`approval-flow` 管拍板仪式与推进循环。 */
const gatesSkill = () => readFileSync(new URL('../../skills/dispatch-gates/SKILL.md', import.meta.url), 'utf8')
const flowSkill = () => readFileSync(new URL('../../skills/approval-flow/SKILL.md', import.meta.url), 'utf8')

test('交互闸门是 L1 的独立一段：排硬规则之后、worktree 与写域之前', () => {
  const text = policy()
  const gate = text.indexOf('## 交互三闸门')
  const identity = text.indexOf('你是 dsh-orchestrator 的协调者')
  assert.ok(identity >= 0, 'L1 缺少身份句')
  assert.ok(text.includes('## 交互三闸门（开工前确认 → 执行期少打扰 → 变更先评估）'), 'L1 缺少交互三闸门段落')
  // 硬规则在最前（判级是硬规则的补充，不改写既有口径）。
  assert.ok(identity < gate, '身份句与硬规则应在交互闸门之前')
  // 交互判级决定「要不要派单、怎么派」，逻辑上先于隔离与写域判定。
  assert.ok(gate < text.indexOf('## worktree 隔离'), '交互闸门必须在 worktree 段之前')
  assert.ok(gate < text.indexOf('## 同写域并发防护'), '交互闸门必须在写域段之前')
})

test('判级一句常驻、全表在 dispatch-gates 技能（同一需求沿用已判级别）', () => {
  // 常驻：四个级别各自可判定的触发词都在同一句里。
  const text = section()
  for (const level of ['T0 直答', 'T1 直接做', 'T2 先确认', 'T3 先计划']) {
    assert.ok(text.includes(level), `L1 判级一句缺少 ${level}`)
  }
  assert.match(text, /判级（沿用已判级别；全表见 skill\(\{ name: 'dispatch-gates' \}\)）/, 'L1 判级句必须带技能指针')
  assert.match(text, /T3 先计划＝跨仓库、≥5 文件、迁移、不可逆、推远端或写仓库外/, 'T3 判据必须可判定')
  // 全表只在技能里：四行 + 表头 + 「判级只做一次」的口径。
  const skill = gatesSkill()
  for (const level of ['T0 直答', 'T1 直接做', 'T2 先确认', 'T3 先计划']) {
    assert.ok(skill.includes(`| ${level} |`), `dispatch-gates 判级表缺少 ${level} 行`)
  }
  assert.match(skill, /\| 级别 \| 判据（任一命中） \| 动作 \|/)
  assert.match(skill, /同一需求后续轮次沿用已判级别，不重复确认/)
  assert.match(skill, /T3 可多轮/, 'T3 可多轮追问同一计划会话的细则应留在技能里')
  // 反回涨：判级表不许回到每回合都在的 L1。
  assert.equal(text.includes('| T0 直答 |'), false, 'L1 不该再摊开判级表（落点是 dispatch-gates 技能）')
})

test('堵塞项四类与 W1 同源：L1 与 W1 都逐字引用 copy.js 的 BLOCKER_RULE', () => {
  assert.ok(section().includes(BLOCKER_RULE), 'L1 的堵塞项一句必须逐字引用 BLOCKER_RULE')
  assert.ok(renderWorkerPolicy().includes(BLOCKER_RULE), 'W1 的 BLOCKED_HINT 必须逐字引用 BLOCKER_RULE')
  assert.equal(renderBrief({ taskId: 't-1a2b3c4d' }).includes(BLOCKER_RULE), false, 'brief 不再内联堵塞项口径（归 W1）')
  // 四类本身：验收/范围不可达、要新授权、子会话 blocked 且选项要用户定、工具面外查不到。
  for (const fragment of ['已确认的验收/范围/方案不可达', '需要新授权', '子会话报 blocked 且选项要用户定', '事实在你的工具面外查不到']) {
    assert.equal(BLOCKER_RULE.includes(fragment), true, `BLOCKER_RULE 缺少：${fragment}`)
    assert.ok(gatesSkill().includes(fragment), `dispatch-gates 没有把四类堵塞项写全：${fragment}`)
  }
})

test('「不算堵塞项」清单在 dispatch-gates 技能：进度、能否关闭、可给默认值的细节都不打扰', () => {
  const skill = gatesSkill()
  assert.match(skill, /不算堵塞项/)
  for (const item of ['进度与交付汇报', '任务能否关闭', '命名/文案/顺序', '自己查得清的事实', '能回退的取舍']) {
    assert.ok(skill.includes(item), `「不算堵塞项」清单缺少：${item}`)
  }
  // 反回涨：清单不再回到 L1（常驻只留「只在四类堵塞项上打断用户」一句）。
  assert.equal(section().includes('不算堵塞项'), false, 'L1 不该再摊开不算堵塞项清单')
})

test('追加调整按影响分三档：R0 直接转 / R1 先评估再确认 / R2 必须拍板', () => {
  const text = section()
  // 常驻一句：三档关键词必须在（判据可判定），细节与评估三行在技能里。
  assert.match(text, /R0 补细节转原会话/)
  assert.match(text, /R1 动验收\/范围先确认/)
  assert.match(text, /R2 不可逆或推翻已交付必须拍板/)
  assert.match(text, /评估三行见 skill\(\{ name: 'dispatch-gates' \}\)/)
  const skill = gatesSkill()
  assert.match(skill, /R0 只补细节、不动验收与已交付结论 → 直接 task_message 转给原会话/)
  assert.match(skill, /R1 动到验收\/范围\/方案 → 先给评估 \+ ask_user_question 拿确认/)
  assert.match(skill, /R2 不可逆、权限、推翻已交付结论 → 必须拍板/)
  // 评估三行与 task_message 描述同源（影响面 → 风险 → 建议）：技能逐字承载，schema 侧逐字一致。
  assert.ok(skill.includes(CHANGE_REVIEW_FIELDS), '评估要素必须逐字落进 dispatch-gates 技能')
  const taskMessage = createTools({ db: {}, config: loadConfig({}) }).find(tool => tool.name === 'task_message')
  assert.ok(taskMessage.parameters.properties.message.description.includes(CHANGE_REVIEW_FIELDS), 'task_message 描述与评估要素不同源')
})

test('顺序闸门：先评估、再确认、最后才通知子任务（顺序不能换）', () => {
  const text = section()
  assert.match(text, /先评估、再确认、最后才通知子任务，顺序不能换/)
  // 陷阱写清（C1 修正旧口径：追加不是批准，只转「修订中」），所以评估必须早于 task_message。
  const skill = gatesSkill()
  assert.match(skill, /评估 →（必要时）确认 → 才 task_message 通知子任务/)
  assert.match(skill, /追加不能替代评估或显式计划批准/)
  assert.doesNotMatch(text + skill, /追加消息即被视为批准|收到追加消息即视为批准/, `旧口径「追加即批准」不许再出现`)
})

test('T1 不是免确认挡箭牌：不可逆最低 T2，且必须拍板', () => {
  const text = section()
  assert.match(text, /T1 不是「不问就干」/)
  assert.match(text, /不可逆动作永远不算 T1（最低 T2）/)
  assert.match(text, /不可逆仍必须拍板/)
  // 「你看着办」最多降一档，不能降掉不可逆的拍板。
  assert.match(text, /至多把 T2 降一档/)
  // 这条也必须在技能正文里可复查（细节层与常驻层不矛盾）。
  assert.match(gatesSkill(), /不可逆动作永远不算 T1（最低 T2）/)
})

test('推进循环：一句判据在 L1、细则在 approval-flow，与「少打扰 / 不催关闭」不冲突也不重复', () => {
  const text = policy()
  const loop = text.indexOf('## 推进循环')
  assert.ok(loop > 0, 'L1 缺少推进循环段')
  // 位置：三闸门之后（先讲什么时候能打断，再讲回报后必须做什么），worktree/写域之前。
  assert.ok(loop > text.indexOf('## 交互三闸门'), '推进循环应在三闸门之后')
  assert.ok(loop < text.indexOf('## worktree 隔离'), '推进循环应在 worktree 段之前')
  // 常驻一句：三类动作 + 已批准计划立即续派 + 技能指针。
  assert.match(text, /推进 = task_message 续派\/追问同一子会话/)
  assert.match(text, /提问 = ask_user_question/)
  assert.match(text, /问新任务 = 无活跃与待确认任务时问「还有新任务吗」/)
  assert.match(text, /边界见 skill\(\{ name: 'approval-flow' \}\)/)
  // 标题与通知尾部（ADVANCE_NOTICE_HINT）同源：通知里的「下一步」仍指向 L1 这一段。
  assert.ok(text.includes(`## ${ADVANCE_LOOP_LINES.heading}`), '推进循环标题必须与 copy.js 同源')
  // 细则落点：三类动作原文、已批准计划立即续派、问新任务只问一次、软门禁都在技能正文里。
  const skill = flowSkill()
  for (const [key, line] of Object.entries(ADVANCE_LOOP_LINES)) {
    if (key === 'heading') continue
    assert.ok(skill.includes(line), `approval-flow 缺少推进循环细则 ${key}`)
  }
  assert.match(skill, /同一事件只问一次，用户不答不重复轰炸/, '问新任务不许重复轰炸的口径要留在技能里')
  assert.match(skill, /提示词约束（软门禁），不是执行层拦截/)
  // 反回涨：细则不许回到每回合都在的 L1。
  for (const key of ['rule', 'advance', 'ask', 'askNewTask', 'approvedPlan', 'soft']) {
    assert.equal(text.includes(ADVANCE_LOOP_LINES[key]), false, `L1 不该再摊开推进循环细则 ${key}`)
  }
  // 不重复：堵塞项四类只在三闸门里逐字出现一次（推进循环只留判据，不重抄 BLOCKER_RULE）。
  assert.equal(text.split(BLOCKER_RULE).length - 1, 1, 'BLOCKER_RULE 只该出现一次')
})

test('与既有三原则互引不冲突：能直接回答就不派任务 / 少打扰只在执行期', () => {
  const text = policy()
  // 硬规则里的既有口径都还在，且都指向同一段交互闸门。
  assert.match(text, /能直接回答就不派任务/)
  assert.ok((text.match(/见下「## 交互三闸门」/g) ?? []).length >= 2, '硬规则应至少两处把判级指回交互闸门')
  // 「少打扰」的边界口径下沉到 dispatch-gates（常驻段只留判级/堵塞/追加三句）。
  assert.match(gatesSkill(), /「少打扰」只针对「不用拍板的进展汇报」/)
  assert.match(gatesSkill(), /是执行期口径，不是开工前不问/)
  assert.match(gatesSkill(), /与直答、不催关闭不矛盾/)
  // 反向：不许出现「不确认就执行 / 免审查」这类把闸门关掉的授权句式。
  for (const pattern of [/不问用户[^\n]{0,12}执行/, /无需(?:询问|确认)[^\n]{0,12}(?:执行|发布|推送)/, /自行决定[^\n]{0,8}不可逆/]) {
    assert.doesNotMatch(text, pattern, `policy 出现「不问用户直接干」的授权口径：${pattern}`)
  }
})

// 拍板流程优化（版本 A，2026-11-22 用户拍板）：五条规则 + 计划批准四选一 + 先逐项再总批准。
// 这批锁的是「协调者怎么问」：老口径「一次合成清单一把批 / options 至少三项含批准执行」必须消失，
// 否则模型会立刻回到「一段话总批准」。
// 第二批瘦身：L1 只留拍板硬闸门一句；逐项仪式 / 四选一 / 决策汇总 / 软门禁在 approval-flow 技能里。
test('拍板硬闸门常驻 L1：不得自批、一项一问、approve 只认用户消息', () => {
  const text = policy()
  const heading = text.indexOf('## 拍板流程（逐项确认，再总批准）')
  assert.ok(heading > 0, 'L1 缺少拍板流程段')
  // 位置：三闸门之后（先讲何时打断，再讲怎么问），推进循环 / worktree / 写域之前。
  assert.ok(heading > text.indexOf('## 交互三闸门'), '拍板流程应在交互三闸门之后')
  assert.ok(heading < text.indexOf('## 推进循环'), '拍板流程应在推进循环之前')
  assert.ok(heading < text.indexOf('## worktree 隔离'), '拍板流程应在 worktree 段之前')
  // 硬闸门四件事：计划必须用户批准 / 不得自批·代批 / 一项一问 / approve 只认用户消息。
  assert.match(text, /计划批准必须由用户拍板/)
  assert.match(text, /协调者不得自行批准/)
  assert.match(text, /禁止代批/)
  assert.match(text, /\*\*待拍板项\*\*按「一项一问」逐项提问/)
  assert.match(text, /每问独立 options/)
  // 复核建议①：四选一 + 「均按推荐必须由用户点选」写进常驻（不许只在技能里）。
  assert.match(text, /四选一逐项问（均按推荐必须由用户点选）/, 'L1 必须常驻「均按推荐必须由用户点选」')
  assert.match(text, /不合成总确认/)
  assert.match(text, /批准只认用户消息里的话/)
  assert.match(text, /普通 message 不批准、不得推断/)
  assert.match(text, /只记账，不碰沙箱/)
  assert.match(text, /没回答就保持 blocked/)
  // 反向口径：不允许「计划默认批准 / 不问用户就续派实现」这类授权句式。
  for (const pattern of [/默认视为批准/, /自动批准计划/, /计划无需(?:用户)?批准/]) {
    assert.doesNotMatch(text, pattern, `policy 出现「协调者代批计划」的授权口径：${pattern}`)
  }
})

test('拍板仪式细则在 approval-flow 技能：五条规则 / 四选一 / 决策汇总 / 软门禁', () => {
  const skill = flowSkill()
  const text = policy()
  // 规则 1：一项一问，不得合成一个总体确认；规则 2：不用代号；规则 3：依赖分批。
  assert.match(skill, /\*\*一项一问\*\*/)
  assert.match(skill, /\*\*不得\*\*把多项塞进一个选项组/)
  assert.match(skill, /\*\*不得\*\*只问一个「总体确认」/)
  assert.match(skill, /不出现 D1\/D2、A\/B\/C 这类代号/)
  assert.match(skill, /按依赖顺序分批/)
  assert.match(skill, /同一批里连续问多个/)
  // 规则 4：计划审批先逐项确认（或均按推荐），最后才总批准核对。
  assert.match(skill, /\*\*计划审批先逐项\*\*/)
  assert.match(skill, /\*\*最后\*\*才做一次总批准核对/)
  assert.match(skill, /不混入新问题/)
  assert.match(skill, /均按推荐：必须用户明确点选「均按推荐」——协调者不得默认、不得替用户选/)
  assert.match(skill, /先把待拍板清单与各自推荐复核一遍贴给用户/)
  // 规则 5：落地可测——只改文案（工具层不改造），文档只由模型写。
  assert.match(skill, /文档只由模型写/)
  assert.match(skill, /\*\*软门禁\*\*/)
  assert.match(skill, /工具层不做格式校验/)
  // 决策汇总函数名（回答后、总批准前贴给用户的那一步）。
  assert.match(skill, /renderDecisionSummary/)
  // 先看 / 放弃分支与「回到第 2 步」的顺序细节也在技能里。
  assert.match(skill, /只给路径、不续派、不催，用户明确表态后回到第 2 步/)
  assert.match(skill, /上述顺序不能换/)
  // 反回涨：仪式细节不许回到 L1。
  for (const fragment of ['renderDecisionSummary', '上述顺序不能换', '回到第 2 步', 'D1/D2']) {
    assert.equal(text.includes(fragment), false, `L1 不该再摊开拍板仪式细节：${fragment}`)
  }
})

test('计划批准四选一：逐项确认 / 均按推荐 / 先看计划文档 / 放弃（旧「批准执行」组合不再出现）', () => {
  const skill = flowSkill()
  const text = policy()
  assert.equal(PLAN_APPROVAL_OPTIONS_TEXT, '逐项确认 / 均按推荐 / 先看计划文档 / 放弃')
  // 四选一文本随仪式详情落进技能（L1 只留「四选一」这个指针）。
  assert.ok(skill.includes(PLAN_APPROVAL_OPTIONS_TEXT), 'approval-flow 必须逐字写全四选一选项')
  assert.match(skill, /options 固定四项/)
  assert.match(skill, /options 固定四项/)
  assert.match(skill, /先把待拍板清单与各自推荐复核一遍贴给用户/)
  // 旧口径清干净：一把批的「批准执行」组合与「至少三项」都已删除。
  assert.doesNotMatch(skill + text, /批准执行 \/ 先看计划文档 \/ 调整计划/)
  assert.doesNotMatch(skill + text, /options \*\*至少三项\*\*/)
  // 反回涨：具体选项文本不再每回合注入 L1。
  assert.equal(text.includes(PLAN_APPROVAL_OPTIONS_TEXT), false, 'L1 不该再重抄四选一选项（落点是 approval-flow）')
})

// 复核建议②：常驻段里每个 skill({ name: 'xxx' }) 指针都必须真实可达——目录存在且已登记注册。
// 注册失败只 warn（协调者看不到），所以「指针悬空」必须在测试里变成红。
test('常驻 policy 的 skill 指针不悬空：技能目录存在 + 已登记注册清单', () => {
  const text = policy()
  const names = [...text.matchAll(/skill\(\{ name: '([^']+)' \}\)/g)].map(match => match[1])
  assert.ok(names.length >= 5, `常驻 policy 的 skill 指针只有 ${names.length} 个：下沉细节必须留够按需取回入口`)
  const dirs = readdirSync(new URL('../../skills/', import.meta.url))
  for (const name of new Set(names)) {
    assert.ok(dirs.includes(name), `L1 指向的技能目录 skills/${name} 不存在（指针悬空）`)
    assert.ok(
      BUNDLED_SKILL_NAMES.includes(name),
      `${name} 没登记到 BUNDLED_SKILL_NAMES：注册失败只 warn，协调者看不到`,
    )
  }
  // 反向：两个新技能必须真的被常驻段引用（登记了却没人加载 = 细节永远取不回来）。
  for (const name of ['dispatch-gates', 'approval-flow']) {
    assert.ok(names.includes(name), `常驻段没有引用 ${name}，下沉的细节没有入口`)
  }
})

// 第二批瘦身：两个新技能必须真的注册进协调者预设作用域，否则 L1 的指针是死链。
// 0.44.0 起单技能/批量注册器已合并成 src/skill-bundled.js 的同一份清单。
test('两个新技能已注册且能加载：目录 / frontmatter / 预设作用域注册表', () => {
  // ① 目录与注册清单：技能名 = `skills/<name>/SKILL.md` 的目录名。
  const dirs = readdirSync(new URL('../../skills/', import.meta.url))
  for (const name of ['dispatch-gates', 'approval-flow']) {
    assert.ok(dirs.includes(name), `技能目录 skills/${name} 不存在`)
    assert.ok(BUNDLED_SKILL_NAMES.includes(name), `src/skill-bundled.js 的 BUNDLED_SKILL_NAMES 没登记 ${name}`)
  }
  // ② frontmatter：name 与目录同名、description 能当路由摘要、whenToUse 写明触发时机。
  for (const name of ['dispatch-gates', 'approval-flow']) {
    const skill = readBundledSkill(name)
    assert.equal(skill.name, name)
    assert.ok(skill.description.length > 20, `${name} 的 description 太短，无法做路由`)
    assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 20, `${name} 缺 whenToUse`)
    assert.equal(skill.content.includes('whenToUse:'), false, 'frontmatter 不许泄进正文')
    assert.ok(skill.path.endsWith(`skills/${name}/SKILL.md`) || skill.path.endsWith(`skills\\${name}\\SKILL.md`), skill.path)
  }
  // ③ 注册：apply 后两者都进注册表，source=bundled，路径可定位（排障用）。
  const registered = []
  const warnings = []
  const result = applyBundledSkills({
    logger: { warn: message => warnings.push(message) },
    skills: { register(skill) { registered.push(skill); return () => {} } },
  })
  assert.deepEqual(warnings, [], `注册不该有 warn：${warnings.join(' | ')}`)
  assert.deepEqual(result.failed, [])
  for (const name of ['dispatch-gates', 'approval-flow']) {
    const skill = registered.find(item => item.name === name)
    assert.ok(skill !== undefined, `${name} 没被注册`)
    assert.equal(skill.source, 'bundled')
    assert.ok(skill.path.endsWith('SKILL.md'))
    assert.ok(skill.content.length > 200, `${name} 正文太短，细节没落盘`)
  }
  // ④ 触发时机写清：L1 的「何时加载技能」一句与技能 whenToUse 对得上（抽查两边都提同一场景）。
  const text = policy()
  assert.match(text, /判级\/堵塞\/追加评估 → dispatch-gates/)
  assert.match(text, /拍板、推进、通知 → approval-flow/)
  assert.match(readBundledSkill('dispatch-gates').whenToUse, /T0 直答|T1 直接做/)
  assert.match(readBundledSkill('approval-flow').whenToUse, /待拍板|计划批准/)
})

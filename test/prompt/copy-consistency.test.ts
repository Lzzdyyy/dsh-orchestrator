// 文案一致性（0.14.1：两段式终态口径 + 预设默认 + present 口径）：brief / 协调者 policy / 通知 / task_detail / README
// 不得出现「done 即终态」「默认立刻关闭（旧 task_close）」这类互相打架的措辞。
//
// 为什么单独一个测试文件：这些文案分散在 5 个模块里，逐条断言容易被后续改动悄悄改回去；
// 这里只锁「口径」——默认保持待确认、追问复用原会话、present 1-4 个——不锁具体措辞细节。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { renderCoordinatorPolicy } from '../../index.ts'
import { renderBrief } from '../../src/brief.ts'
import { renderTaskDetail } from '../../src/task/detail.ts'
import { DELIVERED_HINT, PRESENT_HINT, createNotifier } from '../../src/notify.ts'
import { createTools } from '../../src/tools.ts'
import { loadConfig } from '../../src/config.ts'
import { DELIVERY_NOT_FINAL, renderWorkerPolicy } from '../../src/prompt-layers.ts'
import {
  EXIT_PLAN_MODE_DENIAL, PLAN_FIRST_DETAIL, PLAN_PHASE_LINES, PLAN_STATE_LABEL, PLAN_STATUS_LINES,
} from '../../src/plan-mode.ts'
import * as planMode from '../../src/plan-mode.ts'
import {
  ACCESS_FULL, BLOCKER_RULE, CHANGE_REVIEW_FIELDS, DELIVERY_LINES, DELIVERY_NOT_FINAL as DELIVERY_NOT_FINAL_COPY, PROGRESS_NOTICE_HINT,
  PLAN_SAVE_TOOL_DESC, planCreateReceipt, planDocPathText,
} from '../../src/copy.ts'
import { planSavedNote } from '../../src/plan-doc.ts'
import { STATUS_LABEL } from '../../src/state.ts'

/** 工具表（内存 db 占位；配置走默认值，只为读工具描述文案）。 */
const toolsOf = (): ReturnType<typeof createTools> => createTools({ db: {} as DatabaseSync, config: loadConfig({}) })

/**
 * 第二批瘦身（结构重排）后的两个细节落点：判级/堵塞项/追加评估在 `dispatch-gates`，
 * 拍板仪式/推进循环/通知处理在 `approval-flow`。原锁 L1 正文的细节断言改锁这里，
 * 并保留「反回涨」：细节不许再回到每回合都在的 L1。
 */
const skillBody = (name: string): string => readFileSync(new URL(`../../skills/${name}/SKILL.md`, import.meta.url), 'utf8')
const gatesSkill = (): string => skillBody('dispatch-gates')
const flowSkill = (): string => skillBody('approval-flow')

/** 与两段式终态冲突的旧口径：命中任何一条都说明文案在「done 即结束 / 默认自动关闭」。 */
const CONFLICTS = [
  /默认立刻\s*task_close/,
  /done\s*即(?:任务)?(?:结束|终态|完成)/,
  /报\s*done\s*即/,
  /自动关闭/,
  /1-2 个最关键/,
]

const assertNoConflicts = (name: string, text: string): void => {
  for (const pattern of CONFLICTS) {
    assert.doesNotMatch(text, pattern, `${name} 出现与两段式终态冲突的旧口径：${pattern}`)
  }
}

test('brief 只引向 task_detail，不越权定义交付/关闭口径', () => {
  const brief = renderBrief({ taskRef: 'tk-1a2b3c', access: 'full' })
  assert.match(brief, /【任务引用】tk-1a2b3c/)
  assert.match(brief, /task_detail/)
  // 交付语义一律在 task_detail / 协调者 policy 里讲，brief 不该出现这些词。
  assert.doesNotMatch(brief, /task_close|delivered|已交付待确认|终态/)
  assertNoConflicts('brief', brief)
})

test('协调者 policy：done 后默认保持待确认，不主动 action:close', () => {
  const policy = renderCoordinatorPolicy({})
  assert.match(policy, /不是终态/)
  assert.match(policy, /默认\*\*保持待确认、不要主动 task_message\(\{ action: 'close' \}\)\*\*/)
  // 追问细则（复用同一个子会话、不催关闭）下沉 skills/approval-flow；L1 只留「保持待确认」硬口径。
  assert.match(flowSkill(), /要改就 task_message 追问（复用同一个子会话）/)
  assert.equal(policy.includes('task_message 追问'), false, 'L1 不该再摊开追问细则（落点是 approval-flow）')
  assert.match(policy, /超时/)
  assertNoConflicts('COORDINATOR_POLICY', policy)
})

// 2026-12-01 用户拍板：重构类任务用 refactor 技能，非重构任务继续 karpathy-guidelines。
// 两份 policy 都必须带路由规则与判据（只改结构不改行为 = 重构；混入行为变更按非重构），
// 否则执行者要么按 karpathy 做重构（缺「行为不变 / 小步 / 测试先行」），要么把混合改动当纯重构。
test('policy 技能路由：重构 → refactor，其余 → karpathy-guidelines（L1 与 W1 同口径）', () => {
  for (const [label, text] of [
    ['L1 协调者 policy', renderCoordinatorPolicy({})],
    ['W1 任务执行者 policy', renderWorkerPolicy()],
  ]) {
    assert.match(text, /refactor/, `${label} 缺 refactor 技能路由`)
    assert.match(text, /karpathy-guidelines/, `${label} 缺 karpathy-guidelines 兜底路由`)
    assert.match(text, /只改结构不改行为/, `${label} 缺「重构 = 只改结构不改行为」判据`)
    assert.match(text, /非重构/, `${label} 缺「混入行为变更按非重构」判据`)
  }
})

// 任务组判据（2026-12-01 用户方向「相关任务应尽量放在同一个任务组里，便于管理与观察」）。
// 落点选 `task_create.group` 的字段描述：工具 schema 每回合随工具目录进协调者上下文，
// 位置就在「派发那一刻 + group 参数旁」，既不用占 L1 硬规则段（实测 1135/1170；2026-12-05 worker 指针句后 1271/1310，余 39），
// 也不会出现 policy 与工具描述两套说法。三条新增规则（技能路由 ×2 + 任务组）各占各的落点、互不覆盖。
test('任务组判据：task_create.group 描述给可执行判据（同需求/依赖链同组，跨需求不同组）', () => {
  const tool = toolsOf().find(item => item.name === 'task_create')
  assert.ok(tool !== undefined, '工具表缺少 task_create')
  const groupParam = tool.parameters.properties.group
  assert.ok(groupParam !== undefined, 'task_create 缺少 group 参数')
  const group = groupParam.description
  assert.ok(group !== undefined, 'task_create.group 缺少描述')
  // 锁判据关键词而不是整段措辞：文案可以改写法，但「同需求 / 有依赖链 / 跨需求」三条判据不许少。
  for (const keyword of ['同一需求', 'dependsOn', '跨需求']) {
    assert.ok(group.includes(keyword), `task_create.group 判据缺：${keyword}`)
  }
  assert.doesNotMatch(group, /尽量|建议/, '判据不许退化成「尽量」类软话')
  // 与技能路由三条规则同层：各自落点都在、措辞互不覆盖。
  assert.match(renderCoordinatorPolicy({}), /重构类任务.*refactor.*karpathy-guidelines/s)
  assert.match(renderWorkerPolicy(), /重构类任务.*refactor.*karpathy-guidelines/s)
  assert.equal(group.includes('refactor') || group.includes('karpathy-guidelines'), false, '任务组描述不该混入技能路由')
})

test('协调者 policy：progress 只是信号——动作指令只在通知尾部，L1 不再重复', async () => {
  const policy = renderCoordinatorPolicy({})
  // 去重第一批（2026-11-29）：progress 的动作指令随通知尾部逐条送达（notify.js 的 progressHint），
  // L1 不再每回合重抄一遍；反过来盯住「不许回涨」。
  assert.equal(policy.includes('收到 progress 通知'), false, 'L1 不该再重复 progress 通知指引（落点是通知尾部）')
  assert.equal(policy.includes(PROGRESS_NOTICE_HINT), false, 'L1 不该再把 PROGRESS_NOTICE_HINT 抄一遍')
  // 落点仍在：progress 送达时，通知尾部逐字带同一句（要结论就追问同一子会话，别重派）。
  const delivered: string[] = []
  const notifier = createNotifier({ send: async (text: string) => { delivered.push(text) }, mergeWindowMs: 5 })
  notifier.push({ taskId: 't-p', title: '跑', status: 'progress', summary: '一半' })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(delivered.length, 1, 'progress 应作为通知送达')
  assert.ok(delivered[0].includes(PROGRESS_NOTICE_HINT), '通知尾部必须逐字带 PROGRESS_NOTICE_HINT')
  assert.match(delivered[0], /task_message 追问同一子会话/)
  assert.match(delivered[0], /别为此重派任务/)
  assertNoConflicts('COORDINATOR_POLICY', policy)
})

test('协调者 policy：不主动问「任务能否关闭」，交付后保持待确认等超时', () => {
  const policy = renderCoordinatorPolicy({})
  assert.match(policy, /ask_user_question/)
  // 0.22.1：从「必须主动问用户」改成「不主动问关闭」——催关闭比超时自动完成更打扰。
  assert.match(policy, /不要问「任务能不能关闭」/)
  assert.match(flowSkill(), /不要问「任务能不能关闭」、不要催关闭/)
  assert.match(policy, /等超时自动完成/)
  // 提问不是禁用，而是收窄到真需要拍板的场合。
  assert.match(gatesSkill(), /只在真正需要拍板时提问：不可逆操作、权限与远端写授权/)
  // 待拍板项逐项问（不合成总体确认）；其余待决才合并成一条清单。
  assert.match(policy, /待拍板项\*\*.*按「一项一问」逐项提问/)
  assert.match(flowSkill(), /同一批里连续问多个/)
  // 不再要求「收到交付通知的同一回合里就用 ask_user_question 问」。
  assert.doesNotMatch(policy, /待确认要主动问用户/)
  assert.doesNotMatch(policy, /同一回合里就用 ask_user_question 问/)
})

test('协调者 policy：需要拍板必须用 ask_user_question 结构化提问，不得用纯文字问句', () => {
  const policy = renderCoordinatorPolicy({})
  // 「少打扰」只覆盖不用拍板的进展汇报：不能拿它当作跳过决策的借口。
  assert.match(gatesSkill(), /「少打扰」只针对「不用拍板的进展汇报」/)
  // 决策走结构化提问：问题 + 选项，纯文字问句不算（容易被忽略、也没东西可点）。
  assert.match(gatesSkill(), /必须用 ask_user_question 结构化提问/)
  assert.match(gatesSkill(), /不得用纯文字问句代替/)
  assert.match(gatesSkill(), /question \+ 2–4 个 options/)
  // 与既有两原则并列，且写明不矛盾。
  assert.match(gatesSkill(), /与直答、不催关闭不矛盾/)
  assert.match(policy, /能直接回答就不派任务/)
  // 反向口径：不允许「不问用户就直接执行不可逆操作」这类授权句式。
  for (const pattern of [/不问用户[^\n]{0,12}执行/, /无需(?:询问|确认)[^\n]{0,12}(?:执行|发布|推送)/, /自行决定[^\n]{0,8}不可逆/]) {
    assert.doesNotMatch(policy, pattern, `policy 出现「不问用户直接干」的授权口径：${pattern}`)
  }
  assertNoConflicts('COORDINATOR_POLICY', policy)
})

test('协调者 policy：交互三闸门与 W1 同源，直接做不免确认、追加调整先评估', () => {
  const policy = renderCoordinatorPolicy({})
  assert.ok(policy.includes('## 交互三闸门'), 'L1 缺少交互三闸门段落')
  // 四类堵塞项与评估要素都只从 copy.ts 取（W1 policy / task_message 描述共用同一句）。
  assert.ok(policy.includes(BLOCKER_RULE))
  assert.ok(gatesSkill().includes(CHANGE_REVIEW_FIELDS), '评估三行必须逐字落进 dispatch-gates 技能')
  assert.equal(policy.includes(CHANGE_REVIEW_FIELDS), false, 'L1 不该再重抄评估三行（落点是 dispatch-gates）')
  assert.ok(renderWorkerPolicy().includes(BLOCKER_RULE), 'W1 的执行期上报与 L1 的堵塞项不同源')
  assert.equal(renderBrief({ taskRef: 'tk-1a2b3c' }).includes(BLOCKER_RULE), false, 'brief 不再内联堵塞项口径（归 W1）')
  // 判级不是免确认：直接做不提问，但不可逆最低先确认、必须拍板（正向断言保留，别被反向断言挤掉）。
  assert.match(policy, /直接做不是「不问就干」/)
  assert.match(policy, /不可逆仍必须拍板/)
  assert.match(policy, /你看着办/)
  // 追加调整：只补细节的直接转给原会话（不打扰），动验收/范围与不可逆的必须取得确认。
  assert.match(policy, /补细节：转原会话/)
  assert.match(policy, /动验收或范围：动验收\/范围先确认/)
  assert.match(policy, /不可逆或推翻结论：不可逆或推翻已交付必须拍板/)
  assert.match(gatesSkill(), /只补细节、不动验收与已交付结论/)
  assertNoConflicts('COORDINATOR_POLICY', policy)
})

test('协调者 policy：计划批准必须用户拍板，禁止协调者自行批准（含直接续派实现）', () => {
  const policy = renderCoordinatorPolicy({})
  // 硬规则：blocked 计划必须先转交摘要 + 路径，再必须结构化提问请用户批准。
  assert.match(policy, /计划批准必须由用户拍板/)
  assert.match(gatesSkill(), /必须用 ask_user_question 结构化提问/)
  // 0.25.0：问用户之前要先回复摘要 + present 计划文档，且选项必须有「先看计划文档」这一项。
  // 拍板流程（版本 A）：批准四选一，最后才总批准核对；旧的「批准执行」一把批已删除。
  const flow = flowSkill()
  assert.match(flow, /逐项确认 \/ 均按推荐 \/ 先看计划文档 \/ 放弃/)
  assert.doesNotMatch(policy + flow, /批准执行 \/ 先看计划文档 \/ 调整计划/)
  assert.match(flow, /先交付/)
  assert.match(flow, /绝对路径/)
  assert.match(flow, /present 声明该计划文档/)
  assert.match(flow, /只给路径、不续派、不催，用户明确表态后回到第 2 步/)
  assert.equal(policy.includes('均按推荐 / 先看计划文档 / 放弃'), false, '四选一选项不该再每回合注入 L1')
  // 禁止代批：不得自行批准，也不得把沉默/含糊回应当默认批准。
  assert.match(policy, /协调者不得自行批准/)
  assert.match(policy, /禁止代批/)
  assert.match(policy, /不得推断/)
  // 三个分支都写清：批准才可续派 / 调整转回重出计划 / 未回答保持 blocked。
  assert.match(flow, /用户答「批准」/)
  assert.match(policy, /答「调整」只修订计划不实现/)
  assert.match(policy, /没回答就保持 blocked/)
  assert.match(policy, /保持 blocked/)
  assert.match(flow, /只修订计划、不要开始实现/)
  // 反向口径：不允许「计划默认批准 / 不问用户就续派实现」这类授权句式。
  for (const pattern of [/默认视为批准/, /自动批准计划/, /计划无需(?:用户)?批准/]) {
    assert.doesNotMatch(policy, pattern, `policy 出现「协调者代批计划」的授权口径：${pattern}`)
  }
  assertNoConflicts('COORDINATOR_POLICY', policy)
})

test('README / ARCHITECTURE 与预设同口径：计划批准是人工闸门', () => {
  const docs = [['README.md', readFileSync(new URL('../../README.md', import.meta.url), 'utf8')],
    ['docs/ARCHITECTURE.md', readFileSync(new URL('../../docs/ARCHITECTURE.md', import.meta.url), 'utf8')]]
  for (const [file, text] of docs) {
    assert.match(text, /计划批准必须由用户拍板/, `${file} 没写「计划批准必须由用户拍板」`)
    assert.match(text, /协调者不得自行批准/, `${file} 没写「协调者不得自行批准」`)
    assert.match(text, /ask_user_question/, `${file} 没写用 ask_user_question 请用户批准`)
    assert.match(text, /逐项确认/, `${file} 没写清「逐项确认」分支`)
    assert.match(text, /均按推荐/, `${file} 没写清「均按推荐」分支`)
  }
  // 计划模式的技术小节要把「调整也得重新拍板」讲明，避免把第一次批准当成修订版授权。
  assert.match(docs[1][1], /只修订计划、不要开始实现/)
})

test('协调者 policy：能直接回答就不派任务（只有新鲜取证/写文件/跨仓库才委派）', () => {
  const policy = renderCoordinatorPolicy({})
  assert.match(policy, /能直接回答就不派任务/)
  assert.match(policy, /直接回复用户/)
  assert.match(policy, /新鲜取证/)
  assert.match(policy, /写文件/)
  assert.match(policy, /跨仓库证据/)
})

test('协调者 policy：主动提问与「默认保持待确认、不主动关闭」不矛盾', () => {
  const policy = renderCoordinatorPolicy({})
  // 提问不再是交付后的固定动作，但「不替用户默认确认、等超时」的口径必须还在。
  assert.match(policy, /不要替用户默认确认|等超时自动完成/)
  assert.match(flowSkill(), /默认保持待确认/)
  // 两段口径必须能同时读到：保持待确认那条还在。
  assert.match(policy, /默认\*\*保持待确认、不要主动 task_message\(\{ action: 'close' \}\)\*\*/)
  assertNoConflicts('COORDINATOR_POLICY', policy)
})

test('W1 对子会话讲清：done 只是交付，不是任务结束（task_detail 不再重复）', () => {
  const w1 = renderWorkerPolicy()
  assert.match(w1, /报 done 只是「交付」/)
  assert.match(w1, /已交付待确认/)
  assert.match(w1, /不要自行宣告任务结束/)
  assertNoConflicts('W1', w1)
  // task_detail 只给任务详情：交付口径只在 W1 一份（t-4f7ce108）。
  const detail = renderTaskDetail({
    id: 't-1',
    title: '示例',
    status: 'running',
    brief: { title: '示例', goal: '目标', acceptance: ['验收'] },
  })
  assert.equal(detail.includes('报 done 只是「交付」'), false, 'task_detail 不许再重复 W1 的交付口径')
})

test('交付通知口径：默认保持待确认、要改走追问；不再以「确认」开头催关闭', () => {
  assert.match(DELIVERED_HINT, /默认保持待确认/)
  assert.match(DELIVERED_HINT, /task_message 追问/)
  assert.match(DELIVERED_HINT, /task_message\(\{ action: "close"/)
  // 旧文案以「确认：task_close」开头，等于每条通知都在催关闭。
  assert.doesNotMatch(DELIVERED_HINT, /^确认：/)
  assertNoConflicts('DELIVERED_HINT', DELIVERED_HINT)
})

test('present 口径：通知里的交付指令与协调者 policy 一致（1-4 个）', () => {
  assert.match(PRESENT_HINT, /1-4 个最关键的/)
  assert.match(renderCoordinatorPolicy({}), /1-4 个最关键的产物/)
  assertNoConflicts('PRESENT_HINT', PRESENT_HINT)
})

test('README 与预设同口径：默认保持待确认、工具数 14、升级要重启', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.match(readme, /默认保持待确认/)
  assert.match(readme, /14 个工具/)
  // 迁移映射表在 README 里（旧名 → 新调用），旧名不能只删不说。
  assert.match(readme, /工具迁移映射/)
  for (const legacy of ['task_stop', 'task_retry', 'task_close', 'task_inbox', 'history_search', 'project_context']) assert.ok(readme.includes(legacy), `README 迁移表缺少 ${legacy}`)
  assert.match(readme, /刷新页面不会换版本/)
  assert.doesNotMatch(readme, /默认立刻 `?task_close/)
  assert.doesNotMatch(readme, /12 个工具/)
  assertNoConflicts('README', readme)
})

test('原生自动化 policy 与文档锁住真实工具、授权及会话边界', () => {
  // README 只留用户旅程，工具契约的正文在 docs/TOOLS.md「原生自动化工具」与 ARCHITECTURE/LIMITATIONS；
  // 去重第一批后 L1 只留「工具名 + Host-wide 需明确授权」，会话边界/编辑冲突/worker 份额的细节在文档里。
  const policy = renderCoordinatorPolicy({})
  for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) assert.ok(policy.includes(name))
  assert.match(policy, /Host-wide/)
  assert.match(policy, /明确授权/)
  // 0.36.0 多协调者：口径从「非唯一主会话」改成「不在协调者名单」——policy 与三份文档必须同口径。
  assert.match(policy, /协调者名单/)
  // 反回涨：下沉的细节不再回到每回合都在的 L1。
  for (const dropped of ['this_session', 'new/new_once', 'expectedUpdatedAt']) {
    assert.equal(policy.includes(dropped), false, `L1 不该再重抄自动化细节：${dropped}`)
  }
  // 细节的落点：三份文档仍要写全，不能靠把细节从 L1 删掉就让它变绿。
  for (const file of ['docs/TOOLS.md', 'docs/ARCHITECTURE.md', 'docs/LIMITATIONS.md']) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.match(text, /this_session/, `${file} 没写 target 只支持 this_session`)
    assert.match(text, /new.*new_once/, `${file} 没写 new/new_once 的会话边界`)
    assert.match(text, /不在协调者名单|不在名单里|非名单成员/, `${file} 没写协调者名单边界`)
    assert.match(text, /(?:默认|default) worker 不(?:开放|新增)/, `${file} 没写默认 worker 的自动化边界`)
    assert.match(text, /full.*不增加工具/, `${file} 没写完整访问不增加工具`)
    assert.match(text, /expectedUpdatedAt/, `${file} 没写编辑冲突保护`)
    // 复核缺口 2（去重第一批的唯一阻断项）：工具名 / Host-wide / 授权这三条曾只锁 policy 侧，
    // 文档侧断言被删掉 9 条。这里补回去——文档缺一条就红，不能靠删断言让测试变绿。
    for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) {
      assert.ok(text.includes(name), `${file} 没写自动化工具 ${name}`)
    }
    assert.match(text, /Host-wide/, `${file} 没写 Host-wide 边界`)
    assert.match(text, /明确授权|确认时间/, `${file} 没写「需要用户明确授权」`)
  }
  // 完整访问的边界说明：L1 不再重述，落点是 task_create.sandbox 描述（工具面文档里也各有一份）。
  const sandboxTool = toolsOf().find(item => item.name === 'task_create')
  assert.ok(sandboxTool !== undefined, '工具表缺少 task_create')
  const sandboxParam = sandboxTool.parameters.properties.sandbox
  assert.ok(sandboxParam !== undefined, 'task_create 缺少 sandbox 参数')
  const sandboxDesc = sandboxParam.description
  assert.ok(sandboxDesc !== undefined, 'task_create.sandbox 缺少描述')
  assert.match(sandboxDesc, /只改沙箱/, 'task_create.sandbox 描述缺「只改沙箱」')
  assert.match(sandboxDesc, /不增加工具/, 'task_create.sandbox 描述缺「不增加工具」')
  assert.match(sandboxDesc, /不绕审批/, 'task_create.sandbox 描述缺「不绕审批」')
  assert.equal(policy.includes('只改沙箱'), false, 'L1 不该再重复 access 的沙箱边界（落点是 schema）')
})

// 复核缺口 1：去重第一批把 L1 的「待决定/失败/久无动静看 task_list({ view: 'inbox' })」半句删了，
// 但没有任何断言护栏——谁删掉 task_list 描述里那半句也不会红。这里把落点锁住，并反向锁 L1 不回涨。
test('inbox 口径落在 task_list 描述与 approval-flow 技能：L1 不再重抄', () => {
  const listTool = toolsOf().find(item => item.name === 'task_list')
  assert.ok(listTool !== undefined, '工具表缺少 task_list')
  const description = listTool.description
  assert.match(description, /收件箱/, 'task_list 描述必须写清 view:"inbox" 是收件箱')
  for (const fragment of ['待你决定', '待确认', '失败丢失', '长时间没动静', '只读不写台账']) {
    assert.ok(description.includes(fragment), `task_list 描述的收件箱口径缺少：${fragment}`)
  }
  // 技能侧：通知处理给出 inbox 入口（协调者遇到「待决定/失败/久无动静」时有可执行动作）。
  assert.match(flowSkill(), /task_list\(\{ view: 'inbox' \}\)/, 'approval-flow 的通知处理缺少 inbox 入口')
  // 反回涨：L1 不再在每回合重复这半句。
  assert.equal(renderCoordinatorPolicy({}).includes('inbox'), false, 'L1 不该再重抄 inbox 指引（落点是 task_list 描述 + 技能）')
})

test('文档工具数一致：docs 与 README 都说 14 个（审计 §3.1/§3.2 的漏检）', () => {
  // 0.19.x 的 copy-consistency 只断言 README 的「15 个」，不检查 docs/ARCHITECTURE.md 的「14」，
  // 于是这条漂移长期没被发现。现在把 docs 也纳入同一断言。
  const docs = ['README.md', 'docs/ARCHITECTURE.md', 'docs/testing.md']
    .map(file => [file, readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')])
  for (const [file, text] of docs) {
    // 任何「N 个工具」的说法都必须与实现一致（P1-B 起 10 个全局工具：7 协调者 + 3 子会话专属）。
    for (const match of text.matchAll(/(\d+)\s*个(?:全局)?工具/g)) {
      assert.equal(match[1], '14', `${file} 的工具数写成 ${match[1]}，实现是 14 个`)
    }
    assert.doesNotMatch(text, /仍为\s*15|工具数\s*15/, `${file} 还写着 15 个工具`)
  }
  // ARCHITECTURE 的「常用工具」清单必须含 read_workspace（审计 §3.2；原 DETAIL.md 已并进该节）。
  const arch = readFileSync(new URL('../../docs/ARCHITECTURE.md', import.meta.url), 'utf8')
  assert.match(arch, /常用工具[\s\S]{0,200}?read_workspace/)
})

test('README 只服务使用者：维护者内容放 docs/，仅留链接', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  // 维护者章节（发布/CI/内部架构/开发命令）不该再回到 README。
  assert.doesNotMatch(readme, /^##\s*(版本与发布|架构与安全|开发)\s*$/m)
  assert.doesNotMatch(readme, /release\.yml|npm publish|npm version patch/)
  assert.doesNotMatch(readme, /npm test\s+#|npm run build\s+#/)
  // 技术细节（状态机 / 工具清单 / 配置全表）留在 docs/，README 不再自带整表。
  for (const heading of ['## 工具清单', '## 核心概念', '### 提示词分层']) {
    assert.ok(!readme.includes(heading), `README 又长回了技术章节 ${heading}：细节放 docs/，README 只留链接`)
  }
  // 指向文档的链接要在。
  for (const doc of ['docs/CONTRIBUTING.md', 'docs/ARCHITECTURE.md', 'docs/LIMITATIONS.md', 'docs/CONFIG.md', 'docs/TOOLS.md', 'docs/testing.md', 'CHANGELOG.md']) {
    assert.ok(readme.includes(doc), `README 缺少文档链接：${doc}`)
  }
})

// —— P1-C 文案单源：同一句话只许在 src/copy.ts 定义一次，其余模块一律引用 ——

/**
 * 服务端源码文本（`src/**` 全部模块 + index.js）：静态扫描「这句话是不是又被抄了一份」。
 *
 * 必须递归扫子目录：模块按域拆进 `src/ledger/`、`src/memory/`、`src/dispatch/`… 之后，
 * 只扫顶层会让「文案单源」这条守卫对子目录里的复制粘贴完全失明（重构期间假绿过）。
 */
const serverSources = (): Array<[string, string]> => {
  const dir = new URL('../../src/', import.meta.url)
  const files: Array<[string, string]> = readdirSync(dir, { recursive: true })
    .map(file => String(file).replaceAll('\\', '/'))
    .filter(file => file.endsWith('.js') || file.endsWith('.ts'))
    .map((file): [string, string] => [file, readFileSync(new URL(file, dir), 'utf8')])
  files.push(['index.ts', readFileSync(new URL('../../index.ts', import.meta.url), 'utf8')])
  return files
}

/** 出现某段文案的文件名（同一文件里写几遍只算一次）。 */
const filesWith = (marker: string): string[] => serverSources().filter(([, text]) => text.includes(marker)).map(([file]) => file)

/** 一份计划任务 / 普通任务的渲染夹具（文案口径的端到端检查）。 */
const planDetail = () => renderTaskDetail({
  id: 't-1a2b3c4d', title: '计划', goal: 'g', status: 'running', plan_first: true, plan_state: 'planning',
  brief: { title: '计划', goal: 'g', acceptance: ['a'] },
})

test('文案单源：计划/交付/完整访问的原子句只在 src/copy.ts 定义（其它模块只能引用）', () => {
  const markers = [
    '计划用 plan_save、阶段报告用 artifact_save',
    '3–8 行摘要',
    '计划文档绝对路径 + 待拍板问题清单',
    '不要自行宣告任务结束',
    'danger-full-access：文件沙箱不限制写入',
    '决策完备、形式紧凑',
  ]
  for (const marker of markers) {
    assert.deepEqual(filesWith(marker), ['copy.ts'], `「${marker}」在其它模块又写了一份（应引用 src/copy.ts）`)
  }
  // plan-mode.ts 是计划域门面：对外仍从这里拿同一份常量（对象引用相同，不是副本）。
  assert.equal(planMode.PLAN_PHASE_LINES, PLAN_PHASE_LINES)
  assert.equal(planMode.PLAN_FIRST_DETAIL, PLAN_FIRST_DETAIL)
  assert.equal(planMode.EXIT_PLAN_MODE_DENIAL, EXIT_PLAN_MODE_DENIAL)
})

test('交互闸门的跨层措辞只有一处真源：堵塞项四类 / 评估要素只在 src/copy.ts 定义', () => {
  // L1 与 brief / task_message 描述都靠插值引用这两句；任何一处再抄一份完整句子，这里就会红。
  for (const marker of ['已确认的验收/范围/方案不可达', '影响面（哪些任务/产物/已交付结论会变）']) {
    assert.deepEqual(filesWith(marker), ['copy.ts'], `「${marker}」在其它模块又写了一份（应引用 src/copy.ts）`)
  }
})

test('计划文案只有一处真源：详情 / 创建回执 / 工具描述 / 落盘回执 / 拒绝文案逐字同源', () => {
  const id = 't-1a2b3c4d'
  // 详情（L3）：整段说明就是 copy.ts 的那一份，包含全部动作要素。
  const detail = planDetail()
  assert.ok(detail.includes(PLAN_FIRST_DETAIL), 'task_detail 没有渲染 PLAN_FIRST_DETAIL 原文')
  for (const part of [
    PLAN_PHASE_LINES.saveCall, planDocPathText(), PLAN_PHASE_LINES.reportRule,
    PLAN_PHASE_LINES.reportQuestion, PLAN_PHASE_LINES.noExitPlanMode, PLAN_PHASE_LINES.resume,
  ]) assert.ok(PLAN_FIRST_DETAIL.includes(part), `计划说明缺少要素：${part}`)
  // 创建回执（L1 看到的动作指令）与详情同源，不是另一套说法。
  assert.ok(planCreateReceipt(id).includes(planDocPathText(id)))
  assert.ok(planCreateReceipt(id).includes(PLAN_PHASE_LINES.reportSummaryShort))
  assert.ok(planCreateReceipt(id).includes(PLAN_PHASE_LINES.reportQuestion))
  // plan_save 工具描述、落盘回执、exit_plan_mode 拒绝文案。
  assert.ok(PLAN_SAVE_TOOL_DESC.includes(planDocPathText()))
  assert.ok(PLAN_SAVE_TOOL_DESC.includes(PLAN_PHASE_LINES.saveEntry))
  assert.ok(planSavedNote({ path: 'p', chars: 1, bytes: 2 }).includes(PLAN_PHASE_LINES.reportRule))
  assert.ok(EXIT_PLAN_MODE_DENIAL.includes(PLAN_PHASE_LINES.reportCallFull))
  assert.ok(EXIT_PLAN_MODE_DENIAL.includes(planDocPathText()))
  // 计划状态行与 plan_save 的落盘目录同一口径。
  assert.ok(PLAN_STATUS_LINES.planning.includes('docs/'))
  // 协调者 policy（L1）与 approval-flow 技能仍要提到同一批事实（口径对齐，不重复定义句子）。
  // 结构重排后：L1 只留「blocked 的计划先交付文档」硬闸门，路径/待拍板清单/plan_save 细节在技能里。
  const policy = renderCoordinatorPolicy({})
  assert.ok(flowSkill().includes(PLAN_PHASE_LINES.reportQuestion), 'approval-flow 必须写全计划阶段报告字段')
  assert.ok(flowSkill().includes('plan_save'))
  assert.match(policy, /blocked 的计划先交付文档/)
})

test('交付文案只有一处真源：W1 / 通知 / 分层常量引用同一批原子句', () => {
  const w1 = renderWorkerPolicy()
  // W1 与通知的「交付不是结束」都从 copy.ts 来（不是各写一句相似的）。
  assert.ok(w1.includes(DELIVERY_LINES.state))
  assert.ok(w1.includes(DELIVERY_LINES.timeout))
  // task_detail 不再重复交付口径（t-4f7ce108：完成动作归 W1）。
  const detail = renderTaskDetail({ id: 't-1', title: '示例', status: 'running', brief: { title: '示例', goal: '目标', acceptance: ['验收'] } })
  assert.equal(detail.includes(DELIVERY_LINES.state), false, 'task_detail 不再重复两段式终态口径')
  assert.equal(DELIVERY_NOT_FINAL, DELIVERY_NOT_FINAL_COPY)
  assert.ok(DELIVERY_NOT_FINAL.includes(DELIVERY_LINES.notFinal))
  assert.ok(DELIVERED_HINT.includes(DELIVERY_LINES.followupRule))
  assert.ok(DELIVERED_HINT.includes(DELIVERY_LINES.closeCallWithTaskId))
  assert.ok(DELIVERED_HINT.includes(DELIVERY_LINES.timeout))
  // 文档/策略里的同一句事实：done 只是交付（两处必须是同一个词）。
  // C2-3c：写域段的「已交付待确认（delivered）不占目录」两条 bullet 已下沉技能，L1 不再出现「已交付待确认」
  // 这个词（硬规则里写作「进入『待确认』（delivered），**不是终态**」）。所以这里改锁两件事：
  // ① L1 仍逐字带 copy.ts 的「不是终态」；② 交付状态词与「不占目录」细则在技能文件里逐字仍在。
  const policy = renderCoordinatorPolicy({})
  assert.ok(policy.includes(DELIVERY_LINES.notFinal))
  assert.match(policy, /进入「待确认」（delivered）/)
  const orchWorktree = readFileSync(new URL('../../skills/orch-worktree/SKILL.md', import.meta.url), 'utf8')
  assert.ok(orchWorktree.includes(`已交付待确认（delivered，写根已释放）`), '技能文件缺 delivered 判定口径')
  assert.ok(orchWorktree.includes(`已交付待确认（delivered）**不占目录**`), '技能文件缺 delivered 不占目录细则')
  // 反回涨：这两条细则不许再回到每回合都在的 L1（C2-3c 已下沉）。
  assert.equal(policy.includes('已交付待确认（delivered）'), false, 'L1 不该再摊开 delivered 细则')
})

test('完整访问文案只有一处真源：brief 行 / 详情标签 / 详情纪律 / 创建回执同源', () => {
  const brief = renderBrief({ taskRef: 'tk-test1', access: 'full' })
  assert.ok(brief.includes(ACCESS_FULL.briefLine), 'brief 的访问级别行不是 copy.ts 那一份')
  const detail = renderTaskDetail({
    id: 't-1', status: 'running', access: 'full', brief: { title: 'x', goal: 'g', acceptance: ['a'], target: 'C:/work' },
  })
  assert.ok(detail.includes(`访问级别：${ACCESS_FULL.label}`))
  assert.ok(detail.includes(ACCESS_FULL.workerHint))
  // 只读任务绝不带完整访问文案（两者互斥，随机组合由 status-property 覆盖）。
  const readOnly = renderTaskDetail({
    id: 't-1', status: 'running', read_only: true, access: 'full', brief: { title: 'x', goal: 'g', acceptance: ['a'], target: 'C:/work' },
  })
  assert.equal(readOnly.includes(ACCESS_FULL.label), false)
})

test('面板文案与服务端同值：STATUS_LABEL / PLAN_STATE_LABEL 不在客户端各写一套（漂移即失败）', () => {
  const read = (file: string): string => readFileSync(new URL(`../../client/src/${file}`, import.meta.url), 'utf8')
  const source = read('constants.ts')
  const literalPairs = (name: string): Record<string, string> => {
    const matched = new RegExp(`export const ${name}(?:: [^=]+)? = \\{([\\s\\S]*?)\\n\\}`).exec(source)
    assert.ok(matched !== null, `client/src/constants.ts 里找不到 ${name}`)
    return Object.fromEntries([...matched[1].matchAll(/(\w+):\s*'([^']*)'/g)].map(item => [item[1], item[2]]))
  }
  const clientPlan = literalPairs('PLAN_STATE_LABEL')
  assert.deepEqual(clientPlan, PLAN_STATE_LABEL, '面板计划状态文案与服务端漂移')
  // STATUS_LABEL：客户端多一个 missing（面板专有），其余必须逐字一致。
  const clientStatus = literalPairs('STATUS_LABEL')
  for (const [status, label] of Object.entries(STATUS_LABEL)) {
    assert.equal(clientStatus[status], label, `面板状态文案与服务端漂移：${status}`)
  }
  assert.equal(clientStatus.missing, '缺失')
})

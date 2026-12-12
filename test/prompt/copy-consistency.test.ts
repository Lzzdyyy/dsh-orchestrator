// 跨模块口径守卫：文案本体在 copy.ts 与各模块里可读，这里只锁类型无法防住的部分——
// ① 冲突口径（done 即结束 / 默认自动关闭）不得回流；② 单一真源（同一句不许抄第二份）；
// ③ 每回合注入的 L1 不得重新摊开细节（落点在技能/schema/通知尾部）；④ 安全语义（计划必须用户拍板）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { renderCoordinatorPolicy } from '../../index.ts'
import { renderBrief } from '../../packages/runtime-core/src/brief.ts'
import { renderTaskDetail } from '../../packages/runtime-task/src/task/detail.ts'
import { DELIVERED_HINT, createNotifier } from '../../packages/runtime-core/src/notify.ts'
import { createTools } from '../../packages/surfaces-tools/src/tools.ts'
import { loadConfig } from '../../packages/surfaces-host/src/config.ts'
import { DELIVERY_NOT_FINAL, renderWorkerPolicy } from '../../packages/surfaces-core/src/prompt-layers.ts'
import {
  EXIT_PLAN_MODE_DENIAL, PLAN_FIRST_DETAIL, PLAN_PHASE_LINES, PLAN_STATE_LABEL, PLAN_STATUS_LINES,
} from '../../packages/runtime-agents/src/plan-mode.ts'
import * as planMode from '../../packages/runtime-agents/src/plan-mode.ts'
import {
  ACCESS_FULL, CHANGE_REVIEW_FIELDS, DELIVERY_LINES, DELIVERY_NOT_FINAL as DELIVERY_NOT_FINAL_COPY, PROGRESS_NOTICE_HINT,
  PLAN_SAVE_TOOL_DESC, planCreateReceipt, planDocPathText,
} from '../../packages/kernel/src/copy.ts'
import { planSavedNote } from '../../packages/runtime-core/src/plan-doc.ts'
import { STATUS_LABEL } from '../../packages/kernel/src/state.ts'

const toolsOf = (): ReturnType<typeof createTools> => createTools({ db: {} as DatabaseSync, config: loadConfig({}) })
const docText = (file: string): string => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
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
  for (const pattern of CONFLICTS) assert.doesNotMatch(text, pattern, `${name} 出现与两段式终态冲突的旧口径：${pattern}`)
}

test('brief 不越权定义交付/关闭口径；policy 不催关闭、结构化提问、计划必须用户拍板', () => {
  const brief = renderBrief({ taskRef: 'tk-1a2b3c', access: 'full' })
  assert.doesNotMatch(brief, /task_close|delivered|已交付待确认|终态/)
  assertNoConflicts('brief', brief)
  const policy = renderCoordinatorPolicy({})
  assert.match(policy, /不是终态/)
  assert.equal(policy.includes('task_message 追问'), false, 'L1 不该再摊开追问细则（落点是 approval-flow）')
  assertNoConflicts('COORDINATOR_POLICY', policy)
  // 提问收窄到真需要拍板；待拍板项逐项问，纯文字问句不算。
  assert.match(policy, /ask_user_question/)
  assert.match(gatesSkill(), /只在真正需要拍板时提问/)
  assert.match(gatesSkill(), /必须用 ask_user_question 结构化提问/)
  assert.match(policy, /待拍板项\*\*.*按「一项一问」逐项提问/)
  for (const pattern of [/不问用户[^\n]{0,12}执行/, /无需(?:询问|确认)[^\n]{0,12}(?:执行|发布|推送)/, /自行决定[^\n]{0,8}不可逆/]) {
    assert.doesNotMatch(policy, pattern, `policy 出现「不问用户直接干」的授权口径：${pattern}`)
  }
  // 计划批准是人工闸门：禁止代批，沉默不是批准；四个分支写在技能里。
  assert.match(policy, /计划批准必须由用户拍板/)
  assert.match(policy, /协调者不得自行批准/)
  assert.match(flowSkill(), /逐项确认 \/ 均按推荐 \/ 先看计划文档 \/ 放弃/)
  for (const pattern of [/默认视为批准/, /自动批准计划/, /计划无需(?:用户)?批准/]) {
    assert.doesNotMatch(policy, pattern, `policy 出现「协调者代批计划」的授权口径：${pattern}`)
  }
})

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

test('任务组判据：task_create.group 描述给可执行判据，不混入技能路由', () => {
  const groupParam = toolsOf().find(item => item.name === 'task_create')?.parameters.properties.group
  assert.ok(groupParam !== undefined, 'task_create 缺少 group 参数')
  const group = groupParam.description
  assert.ok(group !== undefined, 'task_create.group 缺少描述')
  for (const keyword of ['同一需求', 'dependsOn', '跨需求']) assert.ok(group.includes(keyword), `task_create.group 判据缺：${keyword}`)
  assert.doesNotMatch(group, /尽量|建议/, '判据不许退化成「尽量」类软话')
  assert.equal(group.includes('refactor') || group.includes('karpathy-guidelines'), false, '任务组描述不该混入技能路由')
})

test('progress 只是信号：L1 不重复，通知尾部逐字带 PROGRESS_NOTICE_HINT', async () => {
  const policy = renderCoordinatorPolicy({})
  assert.equal(policy.includes(PROGRESS_NOTICE_HINT), false, 'L1 不该再把 PROGRESS_NOTICE_HINT 抄一遍')
  const delivered: string[] = []
  const notifier = createNotifier({ send: async (text: string) => { delivered.push(text) }, mergeWindowMs: 5 })
  notifier.push({ taskId: 't-p', title: '跑', status: 'progress', summary: '一半' })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(delivered.length, 1, 'progress 应作为通知送达')
  assert.ok(delivered[0].includes(PROGRESS_NOTICE_HINT), '通知尾部必须逐字带 PROGRESS_NOTICE_HINT')
})

test('交互三闸门：评估三行只在 dispatch-gates；直接做不是免确认', () => {
  const policy = renderCoordinatorPolicy({})
  assert.ok(policy.includes('## 交互三闸门'), 'L1 缺少交互三闸门段落')
  assert.ok(gatesSkill().includes(CHANGE_REVIEW_FIELDS), '评估三行必须逐字落进 dispatch-gates 技能')
  assert.equal(policy.includes(CHANGE_REVIEW_FIELDS), false, 'L1 不该再重抄评估三行（落点是 dispatch-gates）')
  assert.match(policy, /直接做不是「不问就干」/)
  assert.match(policy, /不可逆仍必须拍板/)
  assert.match(policy, /补细节：转原会话/)
})

test('W1 对子会话讲清：done 只是交付（task_detail 不重复）', () => {
  const w1 = renderWorkerPolicy()
  assert.match(w1, /报 done 只是「交付」/)
  assertNoConflicts('W1', w1)
  const detail = renderTaskDetail({
    id: 't-1', title: '示例', status: 'running',
    brief: { title: '示例', goal: 'goal', acceptance: ['验收'] },
  })
  assert.equal(detail.includes('报 done 只是「交付」'), false, 'task_detail 不许再重复 W1 的交付口径')
})

test('原生自动化 policy：工具名/授权/名单边界在 L1，细节落文档与 schema', () => {
  const policy = renderCoordinatorPolicy({})
  for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) assert.ok(policy.includes(name))
  assert.match(policy, /Host-wide/)
  assert.match(policy, /明确授权/)
  assert.match(policy, /协调者名单/)
  for (const dropped of ['this_session', 'new/new_once', 'expectedUpdatedAt']) {
    assert.equal(policy.includes(dropped), false, `L1 不该再重抄自动化细节：${dropped}`)
  }
  const sandboxDesc = toolsOf().find(item => item.name === 'task_create')?.parameters.properties.sandbox?.description
  assert.ok(sandboxDesc !== undefined, 'task_create.sandbox 缺少描述')
  for (const fragment of ['只改沙箱', '不增加工具', '不绕审批']) assert.match(sandboxDesc, new RegExp(fragment))
  assert.equal(policy.includes('只改沙箱'), false, 'L1 不该再重复 access 的沙箱边界（落点是 schema）')
})

test('inbox 口径落在 task_query 描述与 approval-flow 技能：L1 不再重抄', () => {
  const description = toolsOf().find(item => item.name === 'task_query')?.description
  assert.ok(description !== undefined, '工具表缺少 task_query')
  for (const fragment of ['待你决定', '待确认', '失败丢失', '长时间没动静']) {
    assert.ok(description.includes(fragment), `task_query 描述的收件箱口径缺少：${fragment}`)
  }
  assert.match(flowSkill(), /task_query\(\{ view: 'inbox' \}\)/, 'approval-flow 的通知处理缺少 inbox 入口')
  assert.equal(renderCoordinatorPolicy({}).includes('inbox'), false, 'L1 不该再重抄 inbox 指引（落点是 task_query 描述 + 技能）')
})

test('文档口径：工具数一致（10 个），README 不再自带技术整表', () => {
  for (const file of ['README.md', 'docs/ARCHITECTURE.md', 'docs/testing.md']) {
    const text = docText(file)
    for (const match of text.matchAll(/(\d+)\s*个(?:全局)?工具/g)) {
      assert.equal(match[1], '10', `${file} 的工具数写成 ${match[1]}，实现是 10 个`)
    }
    assert.doesNotMatch(text, /仍为\s*15|工具数\s*15/, `${file} 还写着 15 个工具`)
  }
  const readme = docText('README.md')
  for (const heading of ['## 工具清单', '## 核心概念', '### 提示词分层']) {
    assert.ok(!readme.includes(heading), `README 又长回了技术章节 ${heading}：细节放 docs/`)
  }
})

// —— 文案单源：同一句话只许在 copy.ts 定义一次，其余模块一律引用 ——

const serverSources = (): Array<[string, string]> => {
  const files: Array<[string, string]> = []
  const dir = new URL('../../packages/kernel/src/', import.meta.url)
  for (const file of readdirSync(dir, { recursive: true }).map(file => String(file).replaceAll('\\', '/'))) {
    if (!file.endsWith('.js') && !file.endsWith('.ts')) continue
    files.push([file, readFileSync(new URL(file, dir), 'utf8')])
  }
  files.push(['index.ts', readFileSync(new URL('../../index.ts', import.meta.url), 'utf8')])
  return files
}
const filesWith = (marker: string): string[] => serverSources().filter(([, text]) => text.includes(marker)).map(([file]) => file)

test('文案单源：原子句只在 copy.ts 定义；计划/交付/完整访问文案逐字同源', () => {
  for (const marker of [
    '计划用 plan_save、阶段报告用 artifact_save',
    '3–8 行摘要',
    '计划文档绝对路径 + 待拍板问题清单',
    '不要自行宣告任务结束',
    'danger-full-access：文件沙箱不限制写入',
    '决策完备、形式紧凑',
    '已确认的验收/范围/方案不可达',
    '影响面（哪些任务/产物/已交付结论会变）',
  ]) {
    assert.deepEqual(filesWith(marker), ['copy.ts'], `「${marker}」在其它模块又写了一份（应引用 src/copy.ts）`)
  }
  // plan-mode.ts 是计划域门面：对外仍从这里拿同一份常量（对象引用相同，不是副本）。
  assert.equal(planMode.PLAN_PHASE_LINES, PLAN_PHASE_LINES)
  assert.equal(planMode.PLAN_FIRST_DETAIL, PLAN_FIRST_DETAIL)
  assert.equal(planMode.EXIT_PLAN_MODE_DENIAL, EXIT_PLAN_MODE_DENIAL)
  // 计划文案：详情 / 创建回执 / 工具描述 / 落盘回执 / 拒绝文案逐字同源。
  const id = 't-1a2b3c4d'
  const detail = renderTaskDetail({
    id, title: '计划', goal: 'g', status: 'running', plan_first: true, plan_state: 'planning',
    brief: { title: '计划', goal: 'g', acceptance: ['a'] },
  })
  assert.ok(detail.includes(PLAN_FIRST_DETAIL), 'task_detail 没有渲染 PLAN_FIRST_DETAIL 原文')
  for (const part of [
    PLAN_PHASE_LINES.saveCall, planDocPathText(), PLAN_PHASE_LINES.reportRule,
    PLAN_PHASE_LINES.reportQuestion, PLAN_PHASE_LINES.noExitPlanMode, PLAN_PHASE_LINES.resume,
  ]) assert.ok(PLAN_FIRST_DETAIL.includes(part), `计划说明缺少要素：${part}`)
  assert.ok(planCreateReceipt(id).includes(planDocPathText(id)))
  assert.ok(planCreateReceipt(id).includes(PLAN_PHASE_LINES.reportSummaryShort))
  assert.ok(PLAN_SAVE_TOOL_DESC.includes(planDocPathText()))
  assert.ok(planSavedNote({ path: 'p', chars: 1, bytes: 2 }).includes(PLAN_PHASE_LINES.reportRule))
  assert.ok(EXIT_PLAN_MODE_DENIAL.includes(PLAN_PHASE_LINES.reportCallFull))
  assert.ok(PLAN_STATUS_LINES.planning.includes('docs/'))
  // 交付文案：W1 / 通知引用同一批原子句；task_detail 不重复。
  assert.ok(renderWorkerPolicy().includes(DELIVERY_LINES.state))
  assert.ok(renderWorkerPolicy().includes(DELIVERY_LINES.timeout))
  assert.equal(DELIVERY_NOT_FINAL, DELIVERY_NOT_FINAL_COPY)
  assert.ok(DELIVERED_HINT.includes(DELIVERY_LINES.followupRule))
  assert.ok(DELIVERED_HINT.includes(DELIVERY_LINES.closeCallWithTaskId))
  assert.ok(renderCoordinatorPolicy({}).includes(DELIVERY_LINES.notFinal))
  // 完整访问：brief 行 / 详情标签 / 详情纪律同源；只读任务绝不带完整访问文案。
  const brief = renderBrief({ taskRef: 'tk-test1', access: 'full' })
  assert.ok(brief.includes(ACCESS_FULL.briefLine), 'brief 的访问级别行不是 copy.ts 那一份')
  const accessDetail = renderTaskDetail({
    id: 't-1', status: 'running', access: 'full', brief: { title: 'x', goal: 'g', acceptance: ['a'], target: 'C:/work' },
  })
  assert.ok(accessDetail.includes(`访问级别：${ACCESS_FULL.label}`))
  assert.ok(accessDetail.includes(ACCESS_FULL.workerHint))
  const readOnly = renderTaskDetail({
    id: 't-1', status: 'running', read_only: true, access: 'full', brief: { title: 'x', goal: 'g', acceptance: ['a'], target: 'C:/work' },
  })
  assert.equal(readOnly.includes(ACCESS_FULL.label), false)
})

test('面板文案与服务端同值：STATUS_LABEL / PLAN_STATE_LABEL 不在客户端各写一套（漂移即失败）', () => {
  const source = docText('client/src/constants.ts')
  const literalPairs = (name: string): Record<string, string> => {
    const matched = new RegExp(`export const ${name}(?:: [^=]+)? = \\{([\\s\\S]*?)\\n\\}`).exec(source)
    assert.ok(matched !== null, `client/src/constants.ts 里找不到 ${name}`)
    return Object.fromEntries([...matched[1].matchAll(/(\w+):\s*'([^']*)'/g)].map(item => [item[1], item[2]]))
  }
  assert.deepEqual(literalPairs('PLAN_STATE_LABEL'), PLAN_STATE_LABEL, '面板计划状态文案与服务端漂移')
  const clientStatus = literalPairs('STATUS_LABEL')
  for (const [status, label] of Object.entries(STATUS_LABEL)) {
    assert.equal(clientStatus[status], label, `面板状态文案与服务端漂移：${status}`)
  }
  assert.equal(clientStatus.missing, '缺失')
})

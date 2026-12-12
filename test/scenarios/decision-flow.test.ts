// 拍板流程优化（版本 A，2026-11-22 用户最终拍板：**只改提示词/文案**）。
// - 不做工具层改造：`plan_save` 仍只有 task_id / content 两个参数；不解析正文、不存待拍板元数据。
// - 待拍板清单由模型自己生成，经 `ask_user_question` 逐项提问；插件只负责 policy/文案。
// - 本文件锁「文案与提示词」：决策汇总顺序、blocked 通知措辞、plan_save 参数面未变、回执保留会话 id。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { createTools } from '../../packages/surfaces-tools/src/tools.ts'
import { createNotifier } from '../../packages/runtime-core/src/notify.ts'
import { loadConfig } from '../../packages/surfaces-host/src/config.ts'
import { PENDING_DECISION_NOTICE, renderDecisionSummary } from '../../packages/kernel/src/copy.ts'
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const ITEMS = [
  { question: '发布窗口选哪个：本周五下午还是下周一上午？', chosen: '本周五下午' },
  { question: '历史数据要不要一起迁移？', chosen: '先迁最近 30 天' },
  { question: '失败重试用固定间隔还是指数退避？', chosen: '指数退避' },
]

test('决策汇总：按提问顺序输出「问句原文 → 选择」，3 项样例逐条对上', () => {
  const summary = renderDecisionSummary(ITEMS)
  const lines = summary.split('\n')
  assert.equal(lines[0], '决策汇总：'); assert.equal(lines.length, 4)
  assert.equal(lines[1], `${ITEMS[0].question} → 本周五下午`); assert.equal(lines[2], `${ITEMS[1].question} → 先迁最近 30 天`)
  assert.equal(lines[3], `${ITEMS[2].question} → 指数退避`)
  // 没回答的项只留问句（不编造选择）；空输入有明确占位。
  assert.equal(renderDecisionSummary([{ question: '只问不答？' }]), '决策汇总：\n只问不答？')
  assert.equal(renderDecisionSummary([]), '决策汇总：（无待拍板项）')
})

test('blocked 通知：question 里列 3 项待拍板 →「待拍板 3 项，逐项提问，不要合并成一个总批准」', async () => {
  const delivered: string[] = []
  const notifier = createNotifier({ send: async (text: string) => { delivered.push(text) }, mergeWindowMs: 5 })
  notifier.push({
    taskId: 't-df', title: '拍板样例', status: 'blocked', summary: '计划待拍板',
    question: '计划已落盘。\n待拍板：\n- 发布窗口选哪个？\n- 历史数据要不要一起迁移？\n- 失败重试用固定间隔还是指数退避？',
  })
  await wait(20)
  assert.equal(delivered.length, 1); assert.match(delivered[0], /待拍板 3 项，逐项提问，不要合并成一个总批准/)
  assert.ok(delivered[0].includes(PENDING_DECISION_NOTICE(3)), '通知文案必须来自 copy.ts 的单点常量')
  // 没有「待拍板」标记的普通 blocked 不硬加这句（不误标、不硬凑数字）。
  notifier.push({ taskId: 't-df2', title: '普通阻塞', status: 'blocked', summary: '要授权', question: '选一个方案' })
  await wait(20)
  assert.equal(delivered[1].includes('待拍板'), false)
})

test('工具层未改造：plan_save 仍只有 task_id / content 两个参数', () => {
  const planSave = createTools({ db: {} as DatabaseSync, config: loadConfig({}) }).find(tool => tool.name === 'plan_save')
  assert.ok(planSave !== undefined, 'plan_save 必须仍注册')
  assert.deepEqual(Object.keys(planSave.parameters.properties).sort(), ['content', 'task_id'])
  // 工具描述仍指向「写正文 + 登记产物」，不再提结构化参数。
  assert.equal(planSave.description.includes('pendingItems'), false)
  assert.equal(planSave.description.includes('noPendingReason'), false)
})

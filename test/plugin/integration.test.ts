import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tempDir } from '../helpers.ts'
import { apply } from '../../index.ts'
import { taskCard } from '../../src/card.ts'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** node:sqlite 的 get() 返回 unknown：按查询列形状在测试内显式收窄（不引入 any）。 */
const rowOf = <T>(value: unknown): T => value as T

/** `task_create` 的回报文本里的任务引用（tk-xxxxxx）。 */
const taskIdOf = (text: string): string => foundOf(text.match(/（(tk-[0-9a-z]{6})）/), '回报里应有任务引用')[1]

/** 工具替身：测试直呼 execute，返回值按文本消费（与生产 render 同口径）。 */
interface FakeTool {
  name: string
  execute: (args: Record<string, unknown>, exec: { agent: unknown }) => Promise<string>
}

/** 注入消息（协调者收到的主会话画外音）。 */
interface InjectedMessage { content: Array<{ text: string }> }

/** 派发规格：startActivation 的入参（team 只在 agentTeams 路径出现，prompt 只在 spawn 路径出现）。 */
interface SpawnedSpec {
  team?: unknown
  provider?: string
  delivery?: string
  parent?: unknown
  prompt?: Array<{ text: string }>
}

/** 台账查询行的窄面。 */
interface TaskRow { title: string; status: string; close_reason?: string | null; level?: string; reason?: string }

// P2-2：合并窗口是固定常量（配置键已删）；冒烟里用测试旁路压到毫秒级，语义（合并成一条）不变。
process.env.DSH_ORCH_NOTIFY_MERGE_MS = '5'

test('集成冒烟：建任务 → 子会话 → 回报 → 卡片 → 交付通知 → 确认完成', async () => {
  const home = tempDir('orch-smoke-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const coordinator = {
    id: 's-1',
    session: { id: 's-1', header: {} },
    injected: [] as InjectedMessage[],
    steer(message: InjectedMessage) { this.injected.push(message) },
    ctx: { tools: { view: () => ({ knownNames: new Set() }), restrict: () => () => {} } },
  }
  const teammate = { id: 'm-1' }
  const spawned: SpawnedSpec[] = []
  const sent: Array<Record<string, unknown>> = []
  const tools: FakeTool[] = []
  const listeners = new Map<string, (payload: unknown) => unknown>()
  const subagentsService = {
    async startActivation(spec: SpawnedSpec) {
      spawned.push(spec)
      return {
        childId: teammate.id,
        messageId: 'msg-1',
        result: new Promise(() => {}),
        dispose: async () => {},
      }
    },
    async sendMessage(sender: unknown, target: unknown, content: unknown, options: unknown) { sent.push({ sender, target, content, options }) },
    async interruptByParent() {},
    async listChildren() { return [] },
  }
  const ctx = {
    logger: { warn() {} },
    // host-capabilities 一律经 ctx.get 取服务：subagents 也得走这里（真 cordis 的 `ctx.get` 对
    // inject 里声明的服务同样返回实例），其余服务沿用冒烟用的 agents 替身。
    get(name: string) {
      if (name === 'subagents') return subagentsService
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
      return { get: (id: string) => (id === coordinator.id ? coordinator : undefined) }
    },
    tools: { register(tool: unknown) { tools.push(tool as FakeTool); return () => {} } },
    on: (name: string, handler: (...args: never[]) => unknown) => { listeners.set(name, handler as (payload: unknown) => unknown); return () => {} },
    effect: () => () => {},
    agentTeams: {
      async spawnTeammate(agent: unknown, input: unknown) {
        spawned.push({ team: input })
        return { member: { id: teammate.id, name: 'w-1' } }
      },
      async sendMessage(sender: unknown, input: unknown) { sent.push({ sender, input }) },
      async interrupt() {},
      listMembers() { return [] },
    },
    subagents: subagentsService,
  }
  try {
    await apply(ctx, { coordinatorSession: 's-1' })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    const created = await byName.task_create.execute({
      title: '修复空数据文案',
      goal: '空窗口时报表给出明确说明',
      constraints: ['只改 src/report.js'],
      acceptance: ['空窗口输出明确说明', 'npm test 全绿'],
      user_verbatim: '返回 {"a":1} 不是数组',
      role: 'inherit',
      group: '测试',
    }, { agent: coordinator })
    const taskId = taskIdOf(created)
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].team, undefined)
    assert.equal(spawned[0].provider, 'spawn')
    assert.equal(spawned[0].delivery, 'caller')
    assert.equal(spawned[0].parent, coordinator)
    const promptText = foundOf(spawned[0].prompt)[0].text
    assert.match(promptText, new RegExp(`【任务引用】${taskId}`))
    assert.match(promptText, /task_detail/)
    assert.equal(promptText.includes('空窗口时报表给出明确说明'), false)
    assert.throws(() => JSON.parse(promptText))
    assert.equal(promptText.includes('"title"'), false)

    // T1：子会话按指引读详情（验收/约束/原话都在 task_detail 里）。
    const detail = await byName.task_detail.execute({ task_id: taskId }, { agent: teammate })
    assert.match(detail, /【验收标准】/)
    assert.match(detail, /【约束】/)
    assert.match(detail, /【用户原话】/)

    await byName.task_report.execute({ task_id: taskId, status: 'progress', summary: '已定位分支' }, { agent: teammate })
    assert.equal(sent.length, 0)

    await byName.task_report.execute({ task_id: taskId, status: 'done', summary: '改完，测试全绿' }, { agent: teammate })
    await foundOf(listeners.get('subagent/end'), 'subagent/end 监听未注册')({ id: teammate.id, local: true, stopReason: 'completed' })
    await wait(30)
    assert.equal(sent.length, 0)
    const deliveryNotices = coordinator.injected.filter(n => /已交付待确认/.test(n.content[0].text))
    assert.equal(deliveryNotices.length, 1)
    // R3：通知标题带任务引用（tk-），用户一眼对上 task_list 里的那条。
  assert.match(deliveryNotices[0].content[0].text, /任务「修复空数据文案（tk-[0-9a-z]{6}）」已交付待确认/)

    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(home, 'state', 'orchestrator', 'tasks.sqlite'))
    const delivered = rowOf<TaskRow>(db.prepare('SELECT status, title FROM tasks WHERE id = (SELECT task_id FROM task_refs WHERE token = ?)').get(taskId))
    db.close()
    // 两段式终态：回报 done = 交付待确认；协调者确认后才 done。
    assert.equal(delivered.status, 'delivered')
    const deliveredCard = taskCard({ id: taskId, title: delivered.title, status: delivered.status, session_id: teammate.id }, { summary: '改完，测试全绿' })
    assert.equal(deliveredCard.label, '待确认')
    assert.equal(deliveredCard.tone, 'warn')

    const closed = await byName.task_message.execute({ action: 'close', task_id: taskId }, { agent: coordinator })
    assert.match(closed, /已确认完成/)
    const confirmed = new DatabaseSync(join(home, 'state', 'orchestrator', 'tasks.sqlite'))
    const stored = rowOf<TaskRow>(confirmed.prepare('SELECT status, title, close_reason FROM tasks WHERE id = (SELECT task_id FROM task_refs WHERE token = ?)').get(taskId))
    confirmed.close()
    assert.equal(stored.status, 'done')
    assert.equal(stored.close_reason, 'coordinator')
    const card = taskCard({ id: taskId, title: stored.title, status: stored.status, session_id: teammate.id }, { summary: '改完，测试全绿' })
    assert.deepEqual(card, {
      taskId,
      title: '修复空数据文案',
      status: 'done',
      label: '已完成',
      tone: 'good',
      summary: '改完，测试全绿',
      childSessionId: teammate.id,
      queued: false,
      openVia: 'subagent-catalog',
      artifactCount: 0,
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

// 端到端回归（t-99d4a98c）：用户报的原始场景——「子会话长时间没回 → 协调者 task_message 追问 →
// 子会话先 task_report(progress) 给部分结论再继续跑」时，主会话必须**立刻**收到这条部分结论，
// 而不是像 0.25.0 那样（progress=silent）等到 15 分钟看门狗才知道有事。
test('追问后子会话先报 progress：主会话立刻收到；后续 progress 按水位合并（端到端）', async () => {
  const home = tempDir('orch-progress-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const coordinator = {
    id: 's-1',
    session: { id: 's-1', header: {} },
    injected: [] as InjectedMessage[],
    steer(message: InjectedMessage) { this.injected.push(message) },
    ctx: { tools: { view: () => ({ knownNames: new Set() }), restrict: () => () => {} } },
  }
  const teammate = { id: 'm-1' }
  const tools: FakeTool[] = []
  const sent: Array<Record<string, unknown>> = []
  const subagentsService = {
    async startActivation(spec: SpawnedSpec) {
      return { childId: teammate.id, messageId: 'msg-1', result: new Promise(() => {}), dispose: async () => {} }
    },
    async sendMessage(sender: unknown, target: unknown, content: unknown, options: unknown) { sent.push({ sender, target, content, options }) },
    async interruptByParent() {},
    async listChildren() { return [] },
  }
  const ctx = {
    logger: { warn() {} },
    get(name: string) {
      if (name === 'subagents') return subagentsService
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) }
      return { get: (id: string) => (id === coordinator.id ? coordinator : undefined) }
    },
    tools: { register(tool: unknown) { tools.push(tool as FakeTool); return () => {} } },
    on: () => () => {},
    effect: () => () => {},
    subagents: subagentsService,
  }
  try {
    await apply(ctx, { coordinatorSession: 's-1' })
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    const created = await byName.task_create.execute({ title: '长任务', goal: '长跑需求', acceptance: ['做完'], role: 'inherit', group: '测试' }, { agent: coordinator })
    const taskId = taskIdOf(created)
    // 追问：投递成功即「在等回报」。
    await byName.task_message.execute({ task_id: taskId, message: '先给部分结论，再继续跑' }, { agent: coordinator })
    assert.equal(sent.length, 1)
    // 子会话先报部分结论，然后继续跑——这条必须立刻到主会话（不等合并窗口、不看水位）。
    await byName.task_report.execute({ task_id: taskId, status: 'progress', summary: '部分结论：PR 已开，等 CI' }, { agent: teammate })
    assert.equal(coordinator.injected.length, 1)
    const text = coordinator.injected[0].content[0].text
    assert.match(text, /任务「长任务（tk-[0-9a-z]{6}）」有新进展（回答你的追问）：部分结论：PR 已开，等 CI/)
    assert.match(text, /task_message 追问同一子会话/)

    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(home, 'state', 'orchestrator', 'tasks.sqlite'))
    const delivered = rowOf<TaskRow>(db.prepare('SELECT level, status FROM notifications ORDER BY rowid').get())
    assert.deepEqual([delivered.level, delivered.status], ['coalesce', 'delivered'])
    // 必达只覆盖追问后的第一条：后续 progress 回到 60 秒水位，不刷屏，但写 skipped + 原因供排查。
    await byName.task_report.execute({ task_id: taskId, status: 'progress', summary: '还在等 CI' }, { agent: teammate })
    assert.equal(coordinator.injected.length, 1, '水位内的第二条 progress 不该再唤醒主会话')
    const throttled = rowOf<TaskRow>(db.prepare("SELECT status, reason FROM notifications ORDER BY rowid DESC LIMIT 1").get())
    assert.deepEqual([throttled.status, throttled.reason], ['skipped', 'progress_watermark'])
    db.close()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

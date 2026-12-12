// task_create 的 role 从「可选、缺省继承协调者」改为**必选**：省略即拒建，继承要显式传 "inherit"。
//
// 断言只看外部行为：拒绝文案与审计事件、台账是否建了任务、建出来的任务三列与 brief 快照。
import test from 'node:test'
import assert from 'node:assert/strict'
import { openLedger, listTasks } from '../../packages/runtime-core/src/ledger.ts'
import { createTools } from '../../packages/surfaces-tools/src/tools.ts'
import { createQueue } from '../../packages/runtime-flow/src/queue.ts'
import { tempDir, asConfig, asDispatcher } from '../helpers.ts'
import type { ConfigShape } from '../../packages/surfaces-host/src/config.ts'
import type { ToolDefinition } from '../../packages/kernel/src/tool-kit.ts'
type LogEvent = [string, { detail?: { reason?: string } } | undefined]
function fakeDispatcher() {
  let counter = 0
  const calls: Array<Record<string, unknown>> = []
  return {
    calls,
    releaseWritableRoots() {},
    slug() { counter += 1; return `task-${counter}` },
    async spawn(input: { name?: string }) {
      counter += 1
      calls.push({ kind: 'spawn', ...input })
      return { id: `s-${counter}`, name: input.name ?? `w-${counter}`, sessionId: `s-${counter}`, target: `s-${counter}` }
    },
    async send() {},
    async sendReliable() { return { messageId: 'm-1' } },
    async stop() {},
  }
}
async function setup() {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const events: LogEvent[] = []
  const config: Partial<ConfigShape> = { staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', sameDirGuard: 'off' }
  const queue = createQueue({ db, dispatcher, config })
  const pushed: unknown[] = []
  const notifier = { pushed, push(item: Record<string, unknown>): void { pushed.push(item) } }
  const tools = Object.fromEntries(createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier, config: asConfig(config), defaultCwd: tempDir(),
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    logger: { log: (event: string, fields?: LogEvent[1]) => events.push([event, fields]) },
  }).map(tool => [tool.name, tool]))
  return { db, dispatcher, queue, tools, events }
}
const call = (tools: Record<string, ToolDefinition>, name: string, args: Record<string, unknown>) => tools[name].execute(args, { agent: { id: 's-1' } })

test('role 必填：省略 role 拒绝建任务，并提示继承要显式传 "inherit"', async () => {
  const env = await setup()
  const reply = String(await call(env.tools, 'task_create', {
    title: '无角色', goal: 'g', acceptance: ['a'], group: '测试',
  }))
  assert.match(reply, /缺少 role/); assert.match(reply, /inherit/)
  assert.equal(listTasks(env.db).length, 0, '入参不合法时不能先建任务')
  assert.equal(env.dispatcher.calls.length, 0, '不能派发')
  const rejected = env.events.filter(([event]) => event === 'task.create.rejected')
  assert.deepEqual(rejected.map(([, fields]) => fields?.detail?.reason), ['role-required'])
  env.db.close()
})

test('role:"inherit"：显式继承协调者，按默认 write/none 创建，brief 不记角色快照', async () => {
  const env = await setup()
  const reply = String(await call(env.tools, 'task_create', {
    title: '继承协调者', goal: 'g', acceptance: ['a'], group: '测试', role: 'inherit',
  }))
  assert.match(reply, /已派发/)
  const task = listTasks(env.db).find(row => row.title === '继承协调者')
  assert.ok(task, '任务应当已创建')
  assert.equal(task.brief.role, undefined, '继承不是某个具体角色，brief 不写角色快照')
  assert.equal(task.read_only, false); assert.equal(task.plan_first, false); assert.equal(task.access, null)
  assert.equal(env.dispatcher.calls.filter(item => item.kind === 'spawn').length, 1)
  env.db.close()
})

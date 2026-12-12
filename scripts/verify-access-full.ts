#!/usr/bin/env node
// 离线验证 per-task 完整访问（access:'full'）：不派真实子会话，只跑插件的真实代码路径，
// 把「台账 → brief → 派发参数 → 会话沙箱事件 → 通知」整条链打出来，便于人工核对。
//
// 为什么不是「真的派一个任务」：脚本跑在子会话里，没有 task_create 权限（requireMain 只放主会话），
// 而真实沙箱注入需要宿主进程里活着的 subagents 服务。这里用桩替代平台服务，
// 其余（createTools / createQueue / createSubagentDispatcher / ledger / brief）都是生产代码。
//
// 用法：node scripts/verify-access-full.ts
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openLedger, getTask } from '../packages/runtime-core/src/ledger.ts'
import type { Task } from '../packages/runtime-core/src/ledger.ts'
import { renderBrief } from '../packages/runtime-core/src/brief.ts'
import { createTools } from '../packages/surfaces-tools/src/tools.ts'
import { createQueue } from '../packages/runtime-flow/src/queue.ts'
import { createSubagentDispatcher } from '../packages/runtime-task/src/dispatch.ts'
import type { ActivationSpec } from '../packages/runtime-task/src/dispatch.ts'
import type { ActivationHandle } from '../packages/runtime-task/src/dispatch/activation.ts'
import type { AgentLike, SandboxPolicyLike, SessionLike, SubagentsService } from '../packages/runtime-task/src/dispatch/parent.ts'
import { loadConfig } from '../packages/surfaces-host/src/config.ts'
import type { ToolDefinition } from '../packages/kernel/src/tool-kit.ts'

/** 一条会话 append 事件（sandbox/mode 的 payload 带 mode）。 */
type SessionAppend = [childId: string, event: string, payload: { mode?: string }]

/** 桩会话（真实代码只读 id / header.cwd / append）。 */
interface StubSession extends SessionLike {
  id: string
  header: { cwd: string }
  append(event: string, payload: unknown): void
}

/** 台账行（按 title 查出来做后续断言）。 */
interface TaskRow {
  id: string
  session_id: string
  title: string
}

/** 通知卡片（脚本读 access / title 两个字段）。 */
interface PushedNote {
  access?: unknown
  title?: unknown
  [key: string]: unknown
}

const line = (title: string): void => console.log(`\n=== ${title} ===`)

// 平台侧折折叠规则（见 @deepseek-ai/dsh-sandbox-policy/lib/types/session-mode.d.ts）：
// 每个会话自己的日志里最后一条 sandbox/mode 事件就是该会话的覆盖值，缺省回落部署默认。
const foldModes = (appends: SessionAppend[]): Map<string, { mode?: string }> => {
  const modes = new Map<string, { mode?: string }>()
  for (const [childId, event, payload] of appends) {
    if (event === 'sandbox/mode') modes.set(childId, payload)
  }
  return modes
}

const sessionAppends: SessionAppend[] = []
const sessionsById = new Map<string, StubSession>()
const parentAgent: AgentLike = { id: 'a-parent', session: { id: 's-parent', header: { cwd: process.cwd() } } }

// 只桩平台服务：startActivation 会给子会话建 session 对象并记下 append 事件。
const subagents: SubagentsService = {
  async startActivation(spec: ActivationSpec): Promise<ActivationHandle> {
    const session: StubSession = {
      id: spec.childId,
      header: { cwd: spec.cwd ?? process.cwd() },
      append(event: string, payload: unknown) { sessionAppends.push([spec.childId, event, payload as { mode?: string }]) },
    }
    sessionsById.set(spec.childId, session)
    return {
      childId: spec.childId,
      messageId: 'm1',
      result: Promise.resolve({ stopReason: 'completed' }),
      dispose: async () => {},
    }
  },
  async sendMessage() { return 'msg' },
  async interruptByParent() {},
  async listChildren() { return [] },
}

// sandboxPolicy 桩：overrideOf 读「本会话日志里最后一条 sandbox/mode」，与平台一致。
const sandboxPolicy: SandboxPolicyLike = {
  overrideOf: session => foldModes(sessionAppends).get(session.id ?? '')?.mode,
  registerWritableRoot(session, dir) {
    console.log(`  [writable-root] ${session.id} → ${dir}`)
    return () => {}
  },
}

const dispatcher = createSubagentDispatcher({
  subagents,
  agent: parentAgent,
  // 多协调者：队列按 task.coordinator_session 取 parent，桩里把协调者会话也登记进去。
  agents: () => ({ get: id => (id === 's-parent' ? parentAgent : (sessionsById.has(id) ? { id, session: sessionsById.get(id) } : undefined)) }),
  sessions: () => ({ get: id => sessionsById.get(id) }),
  sandboxPolicy: () => sandboxPolicy,
})

const dir = mkdtempSync(join(tmpdir(), 'orch-access-full-'))
const db = await openLedger(dir)
const pushed: PushedNote[] = []
const notifier = { pushed, push(item: Record<string, unknown>): void { pushed.push(item) } }
const events: Array<[string, Record<string, unknown>]> = []
const config = loadConfig({ staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-parent' })
const queue = createQueue({ db, dispatcher, config })
const tools: Record<string, ToolDefinition> = Object.fromEntries(createTools({
  db,
  dispatcher,
  queue,
  notifier,
  config,
  coordinatorStatus: () => ({ id: 's-parent', live: true }),
  logger: { log: (event, fields) => events.push([event, fields ?? {}]) },
}).map(tool => [tool.name, tool]))

const toolOf = (name: string): ToolDefinition => {
  const tool = tools[name]
  if (tool === undefined) throw new Error(`未知工具：${name}`)
  return tool
}

const asMain = (name: string, args: Record<string, unknown>): Promise<unknown> => toolOf(name).execute(args, { agent: { id: 's-parent' } })

const rowOf = (sql: string): TaskRow => {
  const row = db.prepare(sql).get() as TaskRow | undefined
  if (row === undefined) throw new Error('夹具任务行不存在')
  return row
}

const accessOf = (id: string): unknown => {
  const task: Task | undefined = getTask(db, id)
  return task?.access
}

line('1. 默认任务（不传 sandbox）')
await asMain('task_create', { title: '普通任务', goal: 'g', acceptance: ['a'], group: '验证', role: 'inherit' })
const normal = rowOf("SELECT * FROM tasks WHERE title = '普通任务'")

line("2. 完整访问任务（sandbox:'full' → 台账 access='full'）")
const reply = await asMain('task_create', {
  title: '构建发版', goal: '打一个包', acceptance: ['产物落盘'], group: '验证', role: 'inherit', sandbox: 'full',
})
console.log(reply)
const full = rowOf("SELECT * FROM tasks WHERE title = '构建发版'")

line('3. 台账（审计）')
console.log(`普通任务  access=${JSON.stringify(accessOf(normal.id))}  session=${normal.session_id}`)
console.log(`构建发版  access=${JSON.stringify(accessOf(full.id))}  session=${full.session_id}`)
console.log(`task.create.created: ${JSON.stringify(events.filter(([e]) => e === 'task.create.created').map(([, f]) => f.detail))}`)

line('4. 派发给子会话的 brief')
console.log(renderBrief({ access: 'full' }))

line('5. 会话沙箱事件 + 折叠后的有效模式（平台规则：本会话最后一条 sandbox/mode）')
const modes = foldModes(sessionAppends)
for (const task of [normal, full]) {
  const mode = modes.get(task.session_id)?.mode
  console.log(`  ${task.title}: append=${JSON.stringify(modes.get(task.session_id) ?? null)} → 有效模式=${mode ?? '(未覆盖，沿用会话策略)'}`)
}
const leaked = [...modes.entries()].filter(([id, payload]) => id !== full.session_id && payload.mode === 'danger-full-access')
console.log(`  其他会话被注入 danger-full-access 的事件：${leaked.length} 条（应为 0，即不污染其他任务）`)

line('6. 通知文案')
// done 的终态通知由交付结算（settlement）发，这里用 progress 验证 task_report 推送的身份段：
// notify.nameOf 见 readOnly / access='full' 就加（只读）/（完整访问）后缀。
await toolOf('task_report').execute(
  { task_id: full.id, status: 'progress', summary: '包快打好了' },
  { agent: { id: full.session_id } },
)
const pushedNote = pushed.at(-1)
console.log(`  ${JSON.stringify({ title: pushedNote?.title, displayName: pushedNote?.displayName, readOnly: pushedNote?.readOnly, access: pushedNote?.access })}`)

line('7. 非法值 / 互斥（创建期拒绝）')
for (const extra of [
  { sandbox: 'workspace-write' },
  { sandbox: true },
  { sandbox: 'full', gate: 'plan' },
  { sandbox: 'readonly', gate: 'plan' },
  // 旧字段必须显式拒（静默忽略 = 用户以为只读其实可写）。
  { access: 'full' },
] as Array<Record<string, unknown>>) {
  const args = { title: '非法值', goal: 'g', acceptance: ['a'], group: '验证', role: 'inherit', ...extra }
  let outcome: string
  try {
    outcome = String(await asMain('task_create', args))
  } catch (error) {
    outcome = `${error instanceof Error ? error.message : String(error)}`
  }
  console.log(`  ${JSON.stringify(extra)} → ${outcome}`)
}

db.close()
console.log(`\n台账目录（临时，可删）：${dir}`)

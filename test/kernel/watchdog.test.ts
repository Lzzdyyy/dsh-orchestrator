import test from 'node:test'
import assert from 'node:assert/strict'
import { createWatchdog, findStalled, watchdogMessage } from '../../src/watchdog.ts'
import type { TrackedChild, WatchdogMessage } from '../../src/watchdog.ts'

const MIN = 60_000
const NOW = 100 * MIN

const child = (id: string, lastSeenAt: number, status: TrackedChild['status'] = 'running'): TrackedChild => ({
  id, preset: 'orch-executor', status, lastSeenAt, parent: { followup() {} },
})

test('findStalled：只挑 running 且超过空闲阈值；同一活动水位只提醒一次', () => {
  const old = child('old', NOW - 20 * MIN)
  const fresh = child('fresh', NOW - 2 * MIN)
  const idle = child('idle', NOW - 20 * MIN, 'idle')
  const alerted = new Map([['old', NOW - 20 * MIN]])
  assert.deepEqual(findStalled([old, fresh, idle], NOW, 15 * MIN, alerted), [])
  const found = findStalled([old, fresh], NOW, 15 * MIN, new Map())
  assert.deepEqual(found.map(item => item.id), ['old'])
  assert.equal(found[0]?.idleMs, 20 * MIN)
  // 活动水位抬高后允许在同一会话上再次提醒。
  const again = findStalled([old], NOW, 15 * MIN, new Map([['old', NOW - 30 * MIN]]))
  assert.deepEqual(again.map(item => item.id), ['old'])
})

test('watchdogMessage：文案标明只提醒，不改状态也不杀进程', () => {
  const message = watchdogMessage({ ...child('c-1', NOW - 18 * MIN), idleMs: 18 * MIN })
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'orchestrator-watchdog')
  assert.match(String(message.content[0]?.text), /18 分钟无活动/)
  assert.match(String(message.content[0]?.text), /只提醒，不取消、不改任务状态/)
})

test('createWatchdog：按 subagent/start 的 parentSessionId 反查父 agent，只盯编排协调者的子代理', () => {
  const messages: WatchdogMessage[] = []
  const coordinator = {
    session: { header: { agentPreset: 'orch-coordinator' } },
    followup(message: WatchdogMessage) { messages.push(message) },
  }
  const plain = { session: { header: { agentPreset: 'default' } }, followup() {} }
  const handlers = new Map<string, (...args: unknown[]) => void>()
  let at = NOW
  const watchdog = createWatchdog({
    on(event, handler) { handlers.set(event, handler); return () => {} },
    agents: () => ({
      get(id: string) {
        if (id === 'session-coord') return coordinator
        if (id === 'session-plain') return plain
        return undefined
      },
    }),
    intervalMs: 60 * MIN,
    now: () => at,
  })
  // 宿主真实事件只带 info（runId / provider / parentSessionId / id / local），没有第二个父对象参数。
  const start = (parentSessionId: string, id: string): void => {
    handlers.get('subagent/start')?.({ runId: 'run-1', provider: 'spawn', parentSessionId, id, local: true })
  }
  start('session-missing', 'c-missing')
  start('session-plain', 'c-plain')
  at += 20 * MIN
  assert.deepEqual(watchdog.scan(), [], '父会话未注册或不是协调者时不建档')
  start('session-coord', 'c-1')
  at += 20 * MIN
  assert.equal(watchdog.scan().length, 1)
  assert.match(String(messages[0]?.content[0]?.text), /空闲看门狗/)
  assert.deepEqual(watchdog.scan(), [], '同一段空闲不重复提醒')
  handlers.get('agent/assistant-stream')?.({ agent: { id: 'c-1', session: { header: { agentPreset: 'orch-executor' } } }, frame: {} })
  at += 16 * MIN
  assert.equal(watchdog.scan().length, 1)
  assert.equal(messages.length, 2)
  handlers.get('subagent/end')?.({ id: 'c-1' })
  at += 16 * MIN
  assert.deepEqual(watchdog.scan(), [])
  watchdog.stop()
})

test('createWatchdog：agents 服务不可用时忽略 subagent/start，只 warn 一次', () => {
  const warnings: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const watchdog = createWatchdog({
    on(event, handler) { handlers.set(event, handler); return () => {} },
    logger: { warn: message => { warnings.push(message) } },
    intervalMs: 60 * MIN,
    now: () => NOW,
  })
  const start = (id: string): void => { handlers.get('subagent/start')?.({ parentSessionId: 'p-1', id }) }
  assert.doesNotThrow(() => start('c-1'))
  assert.doesNotThrow(() => start('c-2'))
  assert.deepEqual(watchdog.scan(), [])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /agents 服务不可用/)
  watchdog.stop()
})

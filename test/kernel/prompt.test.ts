import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROMPT_NAME, PROMPT_ORDER, registerPrompt, renderStatusCard } from '../../src/prompt.ts'
import type { GuardAgent } from '../../src/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const active = () => ({
  ...defaultState(1), active: true, phase: 'execute' as const,
  writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  evidence: [
    { command: 'pnpm test', at: 5, exitCode: 0, stale: true },
    { command: 'pnpm run typecheck', at: 9, exitCode: 0, stale: false },
  ],
  lastWriteAt: 6,
})

test('状态卡：未开启编排或未知角色不注入', () => {
  assert.equal(renderStatusCard(defaultState(1), 'orch-coordinator'), '')
  assert.equal(renderStatusCard(active(), undefined), '')
})

test('状态卡：阶段、写域、证据新鲜度与角色护栏齐备且足够短', () => {
  const card = renderStatusCard(active(), 'orch-coordinator')
  assert.match(card, /## 编排状态（v1 Hook）/)
  assert.match(card, /阶段：execute/)
  assert.match(card, /写域：1 条/)
  assert.match(card, /1 条新鲜 \/ 1 条失效/)
  assert.match(card, /禁止写文件\/Shell/)
  assert.match(card, /send_message 续派/)
  assert.ok(card.length < 600, `状态卡应保持短小，实际 ${card.length}`)
  assert.match(renderStatusCard(active(), 'orch-executor'), /create_worktree/)
  assert.match(renderStatusCard(active(), 'orch-verifier'), /PASS 或 FAIL/)
  assert.match(renderStatusCard(active(), 'orch-planner'), /阶段：execute/)
  assert.equal(renderStatusCard(active(), 'orch-explorer').includes('本角色护栏'), false)
})

test('registerPrompt：注册固定名称/顺序，并按 agent 的 cwd 读取状态文件', () => {
  const repo = join(tempDir('orch-prompt-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeStateAt(stateFileForRoot(repo), active())
  const entries: Array<{ name: string; order?: number; interpolate?: boolean; text: (ctx: { agent?: GuardAgent }) => string }> = []
  registerPrompt({ systemPrompt: { context: entry => { entries.push(entry); return () => {} } } })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, PROMPT_NAME)
  assert.equal(entries[0].order, PROMPT_ORDER)
  assert.equal(entries[0].interpolate, false)
  const agent = { id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: repo } } }
  assert.match(entries[0].text({ agent }), /阶段：execute/)
  assert.equal(entries[0].text({ agent: { id: 'x', session: { header: { agentPreset: 'standard', cwd: repo } } } }), '')
  assert.equal(entries[0].text({}), '')
})

test('registerPrompt：systemPrompt 缺失时只 warn，不抛错', () => {
  const warnings: string[] = []
  assert.doesNotThrow(() => registerPrompt({ logger: { warn: message => { warnings.push(message) } } }))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /systemPrompt/)
})

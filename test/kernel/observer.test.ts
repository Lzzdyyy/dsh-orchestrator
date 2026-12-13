import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyToolResult, createObserver, evidenceGate, freshEvidence, isVerificationCommand,
} from '../../src/observer.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const repo = (): string => {
  const dir = join(tempDir('orch-observer-'), 'repo')
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n', 'utf8')
  return dir
}

const active = (patch: Partial<OrchState> = {}): OrchState => ({
  ...defaultState(1), active: true, phase: 'execute', ...patch,
})

test('验证命令识别：测试/类型检查/build 命中，普通命令不命中', () => {
  for (const command of ['pnpm test', 'pnpm run typecheck', 'pnpm check:docs', 'node --test test/a.ts', 'tsc -p tsconfig.json', 'npx vitest']) {
    assert.equal(isVerificationCommand(command), true, command)
  }
  for (const command of ['ls', 'git status', 'pnpm dlx create-x']) {
    assert.equal(isVerificationCommand(command), false, command)
  }
})

test('成功验证在 executor/verifier 下追加证据；失败或无关角色不记录', () => {
  const base = active()
  const verified = applyToolResult(base, { name: 'bash', preset: 'orch-executor', command: 'pnpm test', isError: false, at: 10 })
  assert.equal(verified.evidence.length, 1)
  assert.deepEqual(verified.evidence[0], { command: 'pnpm test', at: 10, exitCode: 0, stale: false })
  assert.equal(applyToolResult(base, { name: 'bash', preset: 'orch-verifier', command: 'pnpm test', isError: true, at: 10 }), base)
  assert.equal(applyToolResult(base, { name: 'bash', preset: 'orch-explorer', command: 'pnpm test', isError: false, at: 10 }), base)
  assert.equal(applyToolResult(base, { name: 'bash', preset: 'orch-executor', command: 'ls', isError: false, at: 10 }), base)
  assert.equal(applyToolResult({ ...base, active: false }, { name: 'bash', preset: 'orch-executor', command: 'pnpm test', isError: false, at: 10 }).evidence.length, 0)
})

test('验证证据只认 exitCode 0：非零退出与超时都不记录', () => {
  const base = active()
  const input = { name: 'pwsh', preset: 'orch-verifier', command: 'node --test a.mjs', isError: false, at: 10 }
  assert.equal(applyToolResult(base, { ...input, exitCode: 1 }).evidence.length, 0)
  assert.equal(applyToolResult(base, { ...input, timedOut: true }).evidence.length, 0)
  assert.equal(applyToolResult(base, { ...input, exitCode: 0 }).evidence.length, 1)
})

test('文件写入让旧证据全部失效并记录 lastWriteAt', () => {
  const withEvidence = active({ evidence: [{ command: 'pnpm test', at: 5, exitCode: 0, stale: false }] })
  const afterWrite = applyToolResult(withEvidence, { name: 'edit', preset: 'orch-executor', isError: false, at: 9 })
  assert.equal(afterWrite.lastWriteAt, 9)
  assert.equal(afterWrite.evidence[0].stale, true)
})

const reasonOf = (state: OrchState): string => {
  const gate = evidenceGate(state)
  assert.equal(gate.ok, false)
  return gate.ok ? '' : gate.reason
}

test('结单门禁：无证据、写入后失效都拒绝；写入后再验证才放行', () => {
  assert.match(reasonOf(active()), /还没有任何验证证据/)
  const stale = active({ evidence: [{ command: 'pnpm test', at: 5, exitCode: 0, stale: true }], lastWriteAt: 9 })
  assert.match(reasonOf(stale), /旧证据已失效/)
  assert.equal(freshEvidence(stale), undefined)
  const fresh = active({ evidence: [{ command: 'pnpm test', at: 10, exitCode: 0, stale: false }], lastWriteAt: 9 })
  const gate = evidenceGate(fresh)
  assert.equal(gate.ok, true)
  assert.equal(freshEvidence(fresh)?.at, 10)
  assert.equal(evidenceGate({ ...fresh, active: false }).ok, false)
})

test('createObserver：tools/result 写回状态并追加 evidence.jsonl，subagent/end 记时间', () => {
  const dir = repo()
  const path = stateFileForRoot(dir)
  writeStateAt(path, active())
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler)
      return () => {}
    },
  }
  const coordinator = { id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: dir } } }
  createObserver({
    ...ctx,
    agents: () => ({ get: (id: string) => id === 'c-1' ? coordinator : undefined }),
  })
  const agent = { id: 'e-1', session: { id: 'e-1', header: { agentPreset: 'orch-executor', cwd: dir } } }
  handlers.get('tools/result')?.({ name: 'bash', arguments: { command: 'pnpm test' }, agent }, { isError: false })
  let state = readStateAt(path)
  assert.equal(state.evidence.length, 1)
  assert.match(readFileSync(join(dir, '.dsh-orch', 'evidence.jsonl'), 'utf8'), /"event":"verify"/)
  handlers.get('tools/result')?.({ name: 'write', arguments: { path: 'src/a.ts' }, agent }, { isError: false })
  state = readStateAt(path)
  assert.equal(state.evidence[0].stale, true)
  assert.ok(Number(state.lastWriteAt) > 0)
  handlers.get('subagent/end')?.({ runId: 'run-1', provider: 'spawn', parentSessionId: 'c-1', id: 'e-1', local: true })
  assert.ok(Number(readStateAt(path).lastSubagentEndAt) > 0)
  assert.equal(existsSync(join(dir, '.dsh-orch', 'state.json')), true)
})

test('createObserver：subagent/end 只认 parentSessionId，查不到父 agent 就不写状态', () => {
  const dir = repo()
  const path = stateFileForRoot(dir)
  writeStateAt(path, active())
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler)
      return () => {}
    },
  }
  createObserver({ ...ctx, agents: () => ({ get: () => undefined }) })
  const before = readStateAt(path)
  handlers.get('subagent/end')?.({ runId: 'run-1', parentSessionId: 'missing', id: 'e-1' })
  assert.equal(readStateAt(path).lastSubagentEndAt, before.lastSubagentEndAt)
  handlers.get('subagent/end')?.({ runId: 'run-1', id: 'e-1' })
  assert.equal(readStateAt(path).lastSubagentEndAt, before.lastSubagentEndAt)
})

test('createObserver：观察器异常只 warn，不向宿主抛出', () => {
  const warnings: string[] = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      if (event === 'tools/result') handler(null, { isError: false })
      return () => {}
    },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  assert.doesNotThrow(() => createObserver(ctx))
  assert.equal(warnings.length, 1)
})

// 自动记忆缺失时的可观察降级：apply 不抛、仍注册 orch_mode、warn 安装命令，并在编排态状态卡里提示。
// 已加载时不应出现任何「记忆能力未启用」文案。loader 未注入/抛错属于未注入能力，只测不崩。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../../src/index.ts'
import type { KernelTool } from '../../src/index.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

interface PromptEntry {
  name: string
  text: (context: { agent?: unknown }) => string
}

const setup = (loader: { entries?: () => unknown } | undefined) => {
  const repo = join(tempDir('orch-auto-memory-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeStateAt(stateFileForRoot(repo), { ...defaultState(1), active: true, phase: 'execute' })
  const prompts: PromptEntry[] = []
  const warnings: string[] = []
  const tools: KernelTool[] = []
  const ctx = {
    tools: {
      register(tool: KernelTool) { tools.push(tool); return () => {} },
      guard: () => () => {},
    },
    systemPrompt: { context: (entry: PromptEntry) => { prompts.push(entry); return () => {} } },
    on: () => () => {},
    effect: (register: () => () => void) => register(),
    logger: { warn: (message: string) => { warnings.push(message) } },
    loader,
  }
  return { repo, prompts, warnings, tools, ctx }
}

const agentOf = (repo: string) => ({
  id: 's-1',
  session: { id: 's-1', header: { agentPreset: 'orch-coordinator', cwd: repo } },
})

const promptText = (entries: PromptEntry[], repo: string): string =>
  entries.map(entry => entry.text({ agent: agentOf(repo) })).join('\n')

test('自动记忆未加载：不抛错、仍注册 orch_mode、warn 安装命令、编排态提示记忆能力未启用', () => {
  const f = setup({ entries: () => [] })
  assert.doesNotThrow(() => apply(f.ctx))
  assert.equal(f.tools.length, 1)
  assert.equal(f.tools[0].name, 'orch_mode')
  assert.match(promptText(f.prompts, f.repo), /记忆能力未启用/)
  const warning = f.warnings.find(message => message.includes('记忆能力未启用'))
  assert.ok(warning !== undefined, '未加载时必须 warn 一条含「记忆能力未启用」的提示')
  assert.match(warning, /dsh plugin --profile <profile> add dsh-auto-memory/)
})

test('自动记忆已加载：不提示缺失', () => {
  const f = setup({ entries: () => [{ options: { id: 'auto-memory', name: 'dsh-auto-memory' } }] })
  apply(f.ctx)
  assert.equal(promptText(f.prompts, f.repo).includes('记忆能力未启用'), false)
  assert.equal(f.warnings.some(message => message.includes('记忆能力未启用')), false)
  assert.equal(f.tools.length, 1)
})

test('loader.entries 返回迭代器（宿主 0.3.0 的 Iterator Helper）：按可迭代对象读取，不误报缺失', () => {
  const f = setup({
    entries: () => (function* () { yield { options: { id: 'auto-memory', name: 'dsh-auto-memory' } } })(),
  })
  apply(f.ctx)
  assert.equal(promptText(f.prompts, f.repo).includes('记忆能力未启用'), false)
  assert.equal(f.warnings.some(message => message.includes('记忆能力未启用')), false)
})

test('loader 未注入或 entries 抛错：apply 不崩，orch_mode 仍注册', () => {
  const missing = setup(undefined)
  assert.doesNotThrow(() => apply(missing.ctx))
  assert.equal(missing.tools.length, 1)
  const broken = setup({ entries: () => { throw new Error('loader unavailable') } })
  assert.doesNotThrow(() => apply(broken.ctx))
  assert.equal(broken.tools.length, 1)
})

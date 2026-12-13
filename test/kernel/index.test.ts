import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, inject, name, kernelConfigSchema } from '../../src/index.ts'
import type { KernelTool } from '../../src/index.ts'
import type { GuardExecution } from '../../src/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const setup = () => {
  const repo = join(tempDir('orch-kernel-entry-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n', 'utf8')
  const tools: KernelTool[] = []
  const judges: Array<(exec: GuardExecution) => string | undefined> = []
  const prompts: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const cleanups: Array<() => void> = []
  const ctx = {
    tools: {
      register(tool: KernelTool) { tools.push(tool); return () => {} },
      guard(judge: (exec: GuardExecution) => string | undefined) { judges.push(judge); return () => {} },
    },
    systemPrompt: { context: (entry: { name: string }) => { prompts.push(entry.name); return () => {} } },
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    effect(register: () => () => void) { cleanups.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  return { repo, tools, judges, prompts, handlers, warnings, cleanups, ctx }
}

const agentOf = (repo: string, preset = 'orch-coordinator'): GuardExecution['agent'] => ({
  id: 's-1', session: { id: 's-1', header: { agentPreset: preset, cwd: repo } },
})

const call = async (tool: KernelTool, repo: string, args: Record<string, unknown>, preset = 'orch-coordinator'): Promise<string> =>
  String(await tool.execute(args, { agent: agentOf(repo, preset) }))

test('入口契约：inject 保持 tools / systemPrompt，注册一个 guard / 一张状态卡 / 一个工具 / 观察器与看门狗', () => {
  assert.equal(name, 'dsh-orchestrator')
  assert.deepEqual(inject, ['tools', 'systemPrompt'])
  const f = setup()
  apply(f.ctx)
  assert.equal(f.judges.length, 1)
  assert.equal(f.tools.length, 1)
  assert.equal(f.tools[0].name, 'orch_mode')
  assert.deepEqual(f.prompts, ['orchestrator:v1-status'])
  assert.equal(f.handlers.has('tools/result'), true)
  assert.equal(f.handlers.has('subagent/end'), true)
  assert.equal(f.cleanups.length, 1)
  assert.deepEqual(f.warnings, [])
})

test('kernelConfigSchema：默认保护主分支并启用看门狗，非法配置回落默认并 warn', () => {
  assert.equal(kernelConfigSchema.parse({}).protectDefaultBranch, true)
  assert.equal(kernelConfigSchema.parse({}).idleWatchdog, true)
  assert.equal(kernelConfigSchema.parse({}).idleWatchdogMinutes, 15)
  assert.equal(kernelConfigSchema.parse({ protectDefaultBranch: false, idleWatchdog: false }).idleWatchdog, false)
  const f = setup()
  apply(f.ctx, { protectDefaultBranch: 'yes' })
  assert.match(f.warnings[0], /内核配置非法/)
})

test('orch_mode：start → phase → scope → 未验证结单拒绝 → 验证后结单通过', async () => {
  const f = setup()
  apply(f.ctx)
  const tool = f.tools[0]
  await call(tool, f.repo, { action: 'start' })
  let state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, true)
  assert.equal(state.phase, 'plan')
  await call(tool, f.repo, { action: 'phase', phase: 'execute' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).phase, 'execute')
  await call(tool, f.repo, { action: 'scope', writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).writeScopes.length, 1)
  assert.match(await call(tool, f.repo, { action: 'complete' }), /拒绝结单/)
  // 写入一次新鲜验证证据（观察器同一份状态文件），再结单。
  writeStateAt(stateFileForRoot(f.repo), {
    ...readStateAt(stateFileForRoot(f.repo)),
    evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }],
  })
  assert.match(await call(tool, f.repo, { action: 'complete' }), /结单通过/)
  state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, false)
  assert.equal(state.phase, 'deliver')
  assert.match(await call(tool, f.repo, { action: 'cancel' }), /已取消/)
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).evidence, [])
  assert.match(await call(tool, f.repo, { action: 'status' }), /"active": false/)
  assert.match(await call(tool, f.repo, { action: 'nope' }), /参数非法/)
})

test('protectDefaultBranch=false：start 后执行者可直接在主分支写入', async () => {
  const f = setup()
  apply(f.ctx, { protectDefaultBranch: false })
  writeFileSync(join(f.repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  await call(f.tools[0], f.repo, { action: 'start' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, false)
  assert.equal(f.judges[0]({
    name: 'write', arguments: { path: 'a.ts' }, agent: agentOf(f.repo, 'orch-executor'),
  }), undefined)
})

test('guard 接线：验收者破坏性命令被拒，名称级边界不在 guard 里重复；judge 内部异常只 warn', () => {
  const f = setup()
  apply(f.ctx)
  const judge = f.judges[0]
  writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), active: true })
  assert.match(String(judge({ name: 'pwsh', arguments: { command: 'git commit -m x' }, agent: agentOf(f.repo, 'orch-verifier') })), /只允许读命令/)
  assert.equal(judge({ name: 'write', agent: agentOf(f.repo) }), undefined)
  assert.equal(judge({ name: 'wait_agent', agent: agentOf(f.repo) }), undefined)
  assert.equal(judge({ name: 'read', agent: agentOf(f.repo) }), undefined)
  const broken = { get name(): string { throw new Error('boom') } } as unknown as GuardExecution
  assert.equal(judge(broken), undefined)
  assert.match(f.warnings.at(-1) ?? '', /guard/)
})

test('缺少 tools.guard 或事件服务时降级：仍注册工具并 warn', () => {
  const f = setup()
  const ctx = { ...f.ctx, tools: { register: f.ctx.tools.register }, on: undefined }
  apply(ctx)
  assert.equal(f.tools.length, 1)
  assert.ok(f.warnings.some(message => /tools\.guard 不可用/.test(message)))
  assert.ok(f.warnings.some(message => /证据观察器未注册/.test(message)))
  assert.ok(f.warnings.some(message => /空闲看门狗未注册/.test(message)))
})

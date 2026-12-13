import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  branchOf, guardExecution, isDestructiveShell, pathWithin, writePathsOf,
} from '../../src/guards.ts'
import type { GuardExecution } from '../../src/guards.ts'
import { defaultState } from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const CONFIG = { protectDefaultBranch: true }

const repoWithBranch = (branch: string): string => {
  const repo = join(tempDir('orch-guard-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8')
  return repo
}

const exec = (preset: string, name: string, args?: unknown, id = 'a-1'): GuardExecution => ({
  name,
  arguments: args,
  agent: { id, session: { id, header: { agentPreset: preset } } },
})

const activeState = (patch: Partial<OrchState> = {}): OrchState => ({
  ...defaultState(1), active: true, phase: 'execute', ...patch,
})

const guard = (execution: GuardExecution, state: OrchState, repo: string, branch = 'feat/x'): string | undefined =>
  guardExecution(execution, CONFIG, { state, root: repo, cwd: repo, branch })

test('协调者：写文件与 Shell 一律拒绝，读工具放行', () => {
  const repo = repoWithBranch('feat/x')
  for (const name of ['write', 'edit', 'apply_patch']) {
    assert.match(String(guard(exec('orch-coordinator', name, { path: 'a.ts' }), activeState(), repo)), /禁止直接写文件/)
  }
  for (const name of ['bash', 'pwsh']) {
    assert.match(String(guard(exec('orch-coordinator', name, { command: 'ls' }), activeState(), repo)), /禁止运行 Shell/)
  }
  assert.equal(guard(exec('orch-coordinator', 'read', { path: 'a.ts' }), activeState(), repo), undefined)
})

test('验收者：拒绝写工具与写仓/破坏性命令，放行只读命令与测试', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState()
  for (const name of ['write', 'edit', 'apply_patch']) {
    assert.match(String(guard(exec('orch-verifier', name, { path: 'a.ts' }), state, repo)), /禁止修改文件/)
  }
  for (const command of ['git commit -m x', 'git push', 'git reset --hard', 'rm -rf src', 'pnpm test > log.txt', 'sed -i s/a/b/ a.ts', 'pnpm install']) {
    assert.match(String(guard(exec('orch-verifier', 'bash', { command }), state, repo)), /只允许读命令/, command)
  }
  for (const command of ['pnpm test', 'pnpm run typecheck', 'node --test test/x.test.ts', 'git status', 'git diff --stat', 'pnpm test 2>&1']) {
    assert.equal(guard(exec('orch-verifier', 'bash', { command }), state, repo), undefined, command)
  }
})

test('执行者主分支保护：开启时拒绝写 main/master，隔离分支与非写工具放行', () => {
  const main = repoWithBranch('main')
  const state = activeState()
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'a.ts' }), state, main, 'main')), /create_worktree/)
  assert.equal(guard(exec('orch-executor', 'read', { path: 'a.ts' }), state, main, 'main'), undefined)
  assert.equal(guard(exec('orch-executor', 'write', { path: 'a.ts' }), state, main, 'feat/x'), undefined)
  const inactive = { ...state, active: false }
  assert.equal(guard(exec('orch-executor', 'write', { path: 'a.ts' }), inactive, main, 'main'), undefined)
  const relaxed = guardExecution(exec('orch-executor', 'write', { path: 'a.ts' }), { protectDefaultBranch: false }, {
    state: { ...state, requireWorktreeOnParallel: false }, root: main, cwd: main, branch: 'main',
  })
  assert.equal(relaxed, undefined)
})

test('执行者：.dsh-orch 里的报告/状态不受主分支保护与写域约束', () => {
  const main = repoWithBranch('main')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(guard(exec('orch-executor', 'write', { path: '.dsh-orch/reports/plan.md' }), state, main, 'main'), undefined)
  assert.equal(guard(exec('orch-executor', 'write', { path: join(main, '.dsh-orch', 'reports', 'plan.md') }), state, main, 'main'), undefined)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'src/a.ts' }), state, main, 'main')), /create_worktree/)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'docs/report.md' }), state, main, 'feat/x')), /写域越界/)
})

test('写域硬拦截：范围内放行、越界拒绝；没有匹配写域时不限制', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(guard(exec('orch-executor', 'write', { path: 'src/a.ts' }), state, repo), undefined)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'docs/b.md' }), state, repo)), /写域越界/)
  assert.equal(guard(exec('orch-executor', 'write', { path: 'docs/b.md', file_path: 'docs/b.md' }), activeState(), repo), undefined)
  assert.equal(guard(exec('orch-verifier', 'write', { path: 'docs/b.md' }), state, repo) === undefined, false)
})

test('写域按仓库根解析：子目录相对路径不越界，跨目录逃逸被拒', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState({ writeScopes: [{ agentId: 'a-1', paths: ['src'] }] })
  const sub = join(repo, 'src')
  mkdirSync(sub, { recursive: true })
  const inScope = guardExecution(exec('orch-executor', 'write', { path: 'a.ts' }), CONFIG, { state, root: repo, cwd: sub, branch: 'feat/x' })
  assert.equal(inScope, undefined)
  const escape = guardExecution(exec('orch-executor', 'write', { path: '../docs/b.md' }), CONFIG, { state, root: repo, cwd: sub, branch: 'feat/x' })
  assert.match(String(escape), /写域越界/)
})

test('apply_patch 从补丁头提取全部目标文件并逐个校验', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: docs/b.md\n*** End Patch'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { patch })), ['src/a.ts', 'docs/b.md'])
  const denied = guard(exec('orch-executor', 'apply_patch', { patch }), state, repo)
  assert.match(String(denied), /docs\/b\.md/)
  assert.match(String(denied), /写域越界/)
})

test('worktree 写入按目标检出判分支：主仓 cwd + 绝对 worktree 路径放行', () => {
  const main = repoWithBranch('main')
  const wt = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(main, '.git', 'worktrees', 'wt-1', 'HEAD'), 'ref: refs/heads/feat/wt\n', 'utf8')
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  const target = join(wt, 'a.ts')
  const denied = guardExecution(exec('orch-executor', 'write', { path: target, file_path: target }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })
  assert.equal(denied, undefined)
})

test('branchOf：普通仓库读 .git/HEAD，worktree 的 gitdir 指针也能解析', () => {
  const repo = repoWithBranch('main')
  assert.equal(branchOf(repo), 'main')
  const wt = join(repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(repo, '.git', 'worktrees', 'wt-1', 'HEAD'), 'ref: refs/heads/feat/wt\n', 'utf8')
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  assert.equal(branchOf(wt), 'feat/wt')
})

test('pathWithin 与破坏性命令判定是纯函数且区分边界', () => {
  assert.equal(pathWithin('/repo/src', '/repo/src/a.ts'), true)
  assert.equal(pathWithin('/repo/src', '/repo/src'), true)
  assert.equal(pathWithin('/repo/src', '/repo/src-other/a.ts'), false)
  assert.equal(pathWithin('/repo/src', '/repo/docs/a.ts'), false)
  assert.equal(isDestructiveShell('pnpm test'), false)
  assert.equal(isDestructiveShell('git log --oneline -3'), false)
  assert.equal(isDestructiveShell('git commit -m x'), true)
  assert.equal(isDestructiveShell('echo x > out.txt'), true)
  assert.equal(isDestructiveShell('node --test 2>&1'), false)
})

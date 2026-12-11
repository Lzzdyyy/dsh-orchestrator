import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { tempDir } from '../helpers.ts'
import { openLedger, setSetting, getSetting } from '../../packages/runtime/src/ledger.ts'
import type { Task } from '../../packages/runtime/src/ledger.ts'
import { redactRemote, scanWorkspaces, saveWorkspaceIndex, loadWorkspaceIndex, registeredWorkspaces } from '../../packages/runtime/src/workspace/scan.ts'
import { createOnboarding, onboardingKey, ONBOARDING_PROMPT } from '../../packages/surfaces/src/onboarding.ts'
import type { OnboardingStartResult } from '../../packages/surfaces/src/onboarding.ts'

/** 测试读 `phase` 前先把「成功」钉住：失败成员没有 phase（回执只给可读 error）。 */
const phaseOf = (result: OnboardingStartResult): 'sent' | 'skipped' => {
  if (result.ok !== true) throw new Error(`期望成功回执，实际失败：${result.error}`)
  return result.phase
}

interface SteerAgent {
  steer(message: { content: Array<{ text: string }> }): void
}

const entries = [{ id: 'ws-1', title: '项目别名', path: '/work/repo' }]
const result = () => ({ entries: [{ ...entries[0], status: 'git', sampledAt: new Date().toISOString(), repoRoot: '/work/repo', branch: 'main', head: 'abc', origin: 'https://user:token@host/repo?token=secret#secret', commonDir: '/work/repo/.git' }] })
const indexTask = (id: string, readOnly = true): Task =>
  ({ id, read_only: readOnly, brief: { workspaceIndexEntries: entries } } as Task)

test('remote 脱敏涵盖 URL、scp、未知格式', () => {
  assert.equal(redactRemote('https://user:password@host/repo?token=secret#key'), 'https://host/repo')
  assert.equal(redactRemote('git@host:team/repo.git'), 'host:team/repo.git')
  assert.equal(redactRemote('token@bad'), '[remote 已隐藏]')
  assert.equal(redactRemote('/local/repo.git'), '/local/repo.git')
})

test('只扫描登记名单，单项非仓库/不存在/无权限继续，git只读无网络', async () => {
  const calls: Array<[string[], string | undefined]> = []
  const list = [...entries, { id: 'plain', path: '/plain' }, { id: 'missing', path: '/missing' }, { id: 'denied', path: '/denied' }]
  const snapshot = await scanWorkspaces(list, {
    isDirectory: path => { if (path === '/missing') throw new Error('ENOENT'); return true },
    git: async (args, options) => {
      calls.push([args, options?.cwd])
      if (options?.cwd === '/plain') return { ok: false, stdout: '', stderr: 'not a git repository', exitCode: 1, spawnError: null, killed: false }
      if (options?.cwd === '/denied') throw new Error('EACCES')
      return { ok: true, stdout: args.includes('remote.origin.url') ? 'https://token@host/repo?secret=x' : '/work/repo', stderr: '', exitCode: 0, spawnError: null, killed: false }
    },
  })
  assert.deepEqual(snapshot.entries.map(entry => entry.status), ['git', 'not_git', 'unavailable', 'unavailable'])
  assert.equal(snapshot.entries[0].origin, 'https://host/repo')
  assert.ok(calls.every(([args]) => !args.some(arg => ['fetch', 'pull', 'status', 'add', 'commit'].includes(arg))))
})

test('spawn blocked (EPERM) falls back to fs and still reports real git state', async () => {
  const root = tempDir('orch-index-fs-')
  const repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@e.st'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init'])
  const plain = join(root, 'plain')
  mkdirSync(plain, { recursive: true })
  const list = [{ id: 'git', title: 'repo', path: repo }, { id: 'p', title: 'plain', path: plain }]
  const blocked = async () => ({ ok: false, spawnError: 'EPERM', stdout: '', stderr: '', exitCode: null, killed: false })
  const snapshot = await scanWorkspaces(list, { git: blocked })
  assert.deepEqual(snapshot.entries.map(e => e.status), ['git', 'not_git'])
  assert.equal(snapshot.entries[0].repoRoot, repo)
  assert.ok(snapshot.entries[0].head && snapshot.entries[0].head.length >= 7)
})

test('名单持久化到 settings：别名/采样保留、验证覆盖/身份、写失败原子回滚、坏 JSON 按没有', async () => {
  const db = await openLedger(tempDir('orch-index-'))
  const task = indexTask('t-index')
  const snapshot = saveWorkspaceIndex(db, task, JSON.stringify(result()))
  assert.deepEqual(loadWorkspaceIndex(db), snapshot)
  assert.equal(snapshot.entries[0].title, '项目别名')
  assert.equal(snapshot.entries[0].origin, 'https://host/repo')
  assert.equal((db.prepare('SELECT count(*) AS n FROM memories').get() as { n: number }).n, 0)
  assert.throws(() => saveWorkspaceIndex(db, task, '{bad'))
  assert.throws(() => saveWorkspaceIndex(db, task, JSON.stringify({ entries: [] })))
  assert.throws(() => saveWorkspaceIndex(db, { ...task, read_only: false }, JSON.stringify(result())))
  assert.throws(() => registeredWorkspaces(undefined))
  // 索引快照与成功标记写入失败时原子回滚。
  setSetting(db, 'workspace_repo_index', 'old')
  const failingDb = {
    exec: (sql: string): void => { db.exec(sql) },
    prepare: (sql: string) => {
      const statement = db.prepare(sql)
      return { run: (...args: Array<string | number>) => {
        if (args[0] === 'workspace_index_saved:t-atomic') throw new Error('disk full')
        return statement.run(...args)
      } }
    },
  } as DatabaseSync
  assert.throws(() => saveWorkspaceIndex(failingDb, indexTask('t-atomic'), JSON.stringify(result())), /disk full/)
  assert.equal(getSetting(db, 'workspace_repo_index'), 'old')
  assert.equal(getSetting(db, 'workspace_index_saved:t-atomic'), undefined)
  // 坏 JSON / 形状不符按没有，读取路径不抛错。
  setSetting(db, 'workspace_repo_index', '{bad')
  assert.equal(loadWorkspaceIndex(db), null)
  // 顶层是对象但 entries 不是数组：旧实现 cast 后直接返回，读取方会在 entries.map / filter 上崩。
  setSetting(db, 'workspace_repo_index', JSON.stringify({ entries: 3 }))
  assert.equal(loadWorkspaceIndex(db), null)
  setSetting(db, 'workspace_repo_index', JSON.stringify({ entries: [1] }))
  assert.equal(loadWorkspaceIndex(db), null)
  // 合法快照原样读回。
  setSetting(db, 'workspace_repo_index', JSON.stringify({ recordedAt: 'x', sourceTaskId: 't-1', entries: [] }))
  assert.deepEqual(loadWorkspaceIndex(db), { recordedAt: 'x', sourceTaskId: 't-1', entries: [] })
  db.close()
})

test('欢迎：等待预设恢复、失败/缺服务不投递、首次一次且失败可重试', async () => {
  const db = await openLedger(tempDir('orch-ready-'))
  let resolve: (value: unknown) => void = () => {}
  const ready = new Promise<unknown>(done => { resolve = done })
  let calls = 0
  const agent: SteerAgent = { steer() { calls += 1 } }
  const onboarding = createOnboarding({ db, resolveAgent: () => agent, ensurePreset: () => ready })
  setSetting(db, onboardingKey('new'), 'pending')
  const a = onboarding.start('new')
  const b = onboarding.start('new')
  assert.equal(calls, 0, '不能以延迟假定预设已就绪')
  resolve(true)
  await Promise.all([a, b])
  assert.equal(calls, 1)
  setSetting(db, onboardingKey('failed'), 'pending')
  const failed = createOnboarding({ db, resolveAgent: () => agent, ensurePreset: async () => false })
  assert.equal((await failed.start('failed')).ok, false)
  assert.equal(calls, 1)
  // 故意不注入 ensurePreset：验证「缺少预设恢复服务」时 start 返回失败而不是抛。
  // 运行时该服务为 undefined，invoke 会抛 TypeError 并被 start 的 catch 收掉——这是被测行为。
  const withoutPreset = createOnboarding as (deps: { db: DatabaseSync, resolveAgent: (id: string) => unknown }) => ReturnType<typeof createOnboarding>
  assert.equal((await withoutPreset({ db, resolveAgent: () => agent }).start('failed')).ok, false)
  // 首次启动一次，老会话重开不欢迎，失败可重试、不并发重复。
  let count = 0
  let fail = true
  const greeter: SteerAgent = { steer(message) { if (fail) throw new Error('not ready'); count += 1; assert.match(message.content[0].text, /介绍后立即调用 task_create/)} }
  const welcome = createOnboarding({ db, resolveAgent: () => greeter, ensurePreset: async () => true })
  assert.equal(phaseOf(await welcome.start('old')), 'skipped')
  setSetting(db, onboardingKey('new'), 'pending')
  assert.equal((await welcome.start('new')).ok, false)
  fail = false
  assert.equal((await welcome.start('new')).ok, true)
  assert.equal(phaseOf(await welcome.start('new')), 'skipped')
  assert.equal(count, 1)
  assert.match(ONBOARDING_PROMPT, /sandbox:'readonly',worktree:false/)
  assert.match(ONBOARDING_PROMPT, /先向用户简短介绍/)
  db.close()
})

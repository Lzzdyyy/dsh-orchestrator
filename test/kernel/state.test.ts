import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultState, findRepoRoot, readStateAt, stateFileForRoot, updateStateAt, writeScopeSchema, writeStateAt,
} from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const makeRepo = (): string => {
  const repo = join(tempDir('orch-kernel-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  return repo
}

test('findRepoRoot：从深层目录向上找到 .git；没有 .git 时退回起始目录', () => {
  const repo = makeRepo()
  const deep = join(repo, 'packages', 'app', 'src')
  mkdirSync(deep, { recursive: true })
  assert.equal(findRepoRoot(deep), repo)
  const bare = tempDir('orch-kernel-bare-')
  assert.equal(findRepoRoot(bare), bare)
})

test('状态读写：缺文件回落默认值，写入后可完整读回', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  const missing = readStateAt(path, 7)
  assert.deepEqual(missing, defaultState(7))
  assert.equal(missing.active, false)
  assert.equal(missing.phase, 'idle')

  const state = { ...defaultState(1), active: true, phase: 'execute' as const }
  writeStateAt(path, state)
  assert.deepEqual(readStateAt(path), state)
  assert.match(readFileSync(path, 'utf8'), /"phase": "execute"/)
})

test('updateStateAt：更新体只改业务字段，version/updatedAt 统一收口', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  const next = updateStateAt(path, state => ({ ...state, active: true, phase: 'verify' }), 42)
  assert.equal(next.version, 1)
  assert.equal(next.updatedAt, 42)
  assert.equal(next.active, true)
  assert.equal(next.phase, 'verify')
  assert.equal(readStateAt(path).phase, 'verify')
})

test('损坏状态：改名留证并回落默认值，不抛错', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
  writeFileSync(path, '{not json', 'utf8')
  const state = readStateAt(path, 99)
  assert.deepEqual(state, defaultState(99))
  const files = readdirSync(join(repo, '.dsh-orch'))
  assert.ok(files.some(file => file.startsWith('state.json.corrupt-99')), files.join(','))
})

test('zod 边界：缺 agent 归属的写域、非法阶段与错误字段类型都被拒绝', () => {
  assert.equal(writeScopeSchema.safeParse({ paths: ['src'] }).success, false)
  assert.equal(writeScopeSchema.safeParse({ agentPreset: 'orch-executor', paths: [] }).success, false)
  assert.equal(writeScopeSchema.safeParse({ agentId: 'a-1', paths: ['src'] }).success, true)
  const poisoned = { ...defaultState(1), active: 'yes' }
  assert.equal(readStateAt((() => {
    const repo = makeRepo()
    const path = stateFileForRoot(repo)
    mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
    writeFileSync(path, JSON.stringify(poisoned), 'utf8')
    return path
  })()).active, false)
})

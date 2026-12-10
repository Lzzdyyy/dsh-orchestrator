import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { collectWorkspaceArtifacts, appendMissingArtifacts, changedEventsOf } from '../../src/artifact/collect.ts'
import { tempDir } from '../helpers.ts'

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

const sessionWith = (events: unknown[]) => ({ id: 'c-1', ownEvents: () => events })
const changeEvent = (seq: number) => ({ type: 'workspace/changes', seq, data: { turn: 1 } })

test('collectWorkspaceArtifacts：跨回合汇总、相对路径按摘要 cwd 解析、同路径去重', () => {
  const cwd = tempDir()
  const first = join(cwd, 'a.md')
  const second = join(cwd, 'b.txt')
  writeFileSync(first, 'a', 'utf8')
  writeFileSync(second, 'b', 'utf8')
  const summaries: Record<number, { cwd: string, files: Array<{ path: string, added: number, deleted: number }> }> = {
    2: { cwd, files: [{ path: 'a.md', added: 1, deleted: 0 }] },
    5: {
      cwd,
      files: [
        { path: 'a.md', added: 3, deleted: 1 },
        { path: 'b.txt', added: 0, deleted: 2 },
        { path: 'gone.txt', added: 1, deleted: 0 },
      ],
    },
  }
  const result = collectWorkspaceArtifacts({
    session: sessionWith([changeEvent(2), { type: 'turn/end', seq: 3 }, changeEvent(5)]),
    workspaceChanges: { summary: (_id, seq) => summaries[seq] },
  })
  assert.equal(result.turns, 2)
  assert.deepEqual(result.artifacts.map(item => item.path), [first, second, join(cwd, 'gone.txt')])
  assert.equal(foundOf(result.artifacts.find(item => item.path === first)).label, '+3/-1')
  assert.equal(foundOf(result.artifacts.find(item => item.path === first)).exists, true)
  assert.equal(foundOf(result.artifacts.find(item => item.path === second)).exists, true)
  assert.equal(foundOf(result.artifacts.find(item => item.path.endsWith('gone.txt'))).exists, false)
})

test('collectWorkspaceArtifacts：无事件 / 无服务 / 摘要已释放都返回空，不抛错', () => {
  assert.deepEqual(collectWorkspaceArtifacts({ session: sessionWith([]), workspaceChanges: { summary: () => undefined } }),
    { artifacts: [], turns: 0, omitted: 0 })
  assert.deepEqual(collectWorkspaceArtifacts({ session: sessionWith([changeEvent(1)]) }),
    { artifacts: [], turns: 0, omitted: 0 })
  assert.deepEqual(collectWorkspaceArtifacts({ session: undefined, workspaceChanges: { summary: () => ({ files: [] }) } }),
    { artifacts: [], turns: 0, omitted: 0 })
})

test('collectWorkspaceArtifacts：超过上限截断并报告 omitted；cwd 缺失时保留绝对路径', () => {
  // 用例要跨平台：POSIX 上 'C:/work' 不是绝对路径，绝对路径按当前平台构造。
  const cwd = resolve('/work')
  const absolutePath = resolve('/abs/out.md')
  const result = collectWorkspaceArtifacts({
    session: sessionWith([changeEvent(1)]),
    workspaceChanges: { summary: () => ({
      cwd,
      files: Array.from({ length: 4 }, (_, index) => ({ path: `f-${index}.txt`, added: index, deleted: 0 })),
    }) },
    max: 3,
  })
  assert.equal(result.artifacts.length, 3)
  assert.equal(result.omitted, 1)
  const absolute = collectWorkspaceArtifacts({
    session: sessionWith([changeEvent(1)]),
    workspaceChanges: { summary: () => ({ files: [{ path: absolutePath, added: 1, deleted: 0 }] }) },
  })
  assert.equal(absolute.artifacts[0].path, absolutePath)
})

test('changedEventsOf 兼容 events 数组；appendMissingArtifacts 不覆盖已有路径', () => {
  assert.equal(changedEventsOf({ events: [changeEvent(1), changeEvent(2)] }).length, 2)
  assert.deepEqual(appendMissingArtifacts([{ path: 'a', label: '显式' }], [
    { path: 'a', label: '自动' }, { path: 'b', label: '自动' },
  ]), [{ path: 'b', label: '自动' }])
})

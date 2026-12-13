import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, cabinPath, inject, name } from '../../src/cabin.ts'

const tempRoot = (): string => mkdtempSync(join(tmpdir(), 'dsh-cabin-'))

test('模块名与注入契约', () => {
  assert.equal(name, 'dsh-orchestrator-cabin')
  assert.deepEqual(inject, ['workspaceRegistry'])
})

test('cabinPath 跟随 DSH_HOME，缺省落到 ~/.dsh', () => {
  assert.equal(cabinPath({ DSH_HOME: 'C:\\dsh-home' }, 'C:\\Users\\x'), join('C:\\dsh-home', 'state', 'orchestrator', 'workspace'))
  assert.equal(cabinPath({}, 'C:\\Users\\x'), join('C:\\Users\\x', '.dsh', 'state', 'orchestrator', 'workspace'))
})

test('apply 建目录并登记指挥舱，重复调用不重复创建', async () => {
  const root = tempRoot()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const rows: Array<{ id: string; title?: string; path: string }> = []
  let creates = 0
  try {
    const registry = {
      async resolveByPath(path: string) {
        return rows.find(row => row.path === path)
      },
      async create(path: string, title?: string) {
        creates += 1
        const workspace = { id: 'ws-cabin', title, path }
        rows.push(workspace)
        return workspace
      },
    }
    await apply({ workspaceRegistry: registry })
    assert.ok(existsSync(join(root, 'state', 'orchestrator', 'workspace')))
    assert.deepEqual(rows, [{ id: 'ws-cabin', title: '指挥舱', path: join(root, 'state', 'orchestrator', 'workspace') }])
    await apply({ workspaceRegistry: registry })
    assert.equal(creates, 1)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply 失败只告警，不抛出', async () => {
  const root = tempRoot()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const warnings: string[] = []
  try {
    await apply({
      workspaceRegistry: {
        async resolveByPath() { return undefined },
        async create() { throw new Error('storage offline') },
      },
      logger: { warn: message => warnings.push(message) },
    })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /storage offline/)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

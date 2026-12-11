// P0/P2 包映射优先级：根文件、文件级覆盖 vs 目录默认、同名 barrel。
// 这些用例是拆包后唯一的“映射说的是不是我们想的那件事”证据。
import test from 'node:test'
import assert from 'node:assert/strict'
import { PACKAGES, PACKAGE_DEPS, packageOf } from '../../scripts/package-map.ts'
import type { PackageName } from '../../scripts/package-map.ts'

const expectPackage = (expected: PackageName | undefined, ...paths: string[]): void => {
  for (const path of paths) assert.equal(packageOf(path), expected, path)
}

test('根文件与发布资产归根包', () => {
  expectPackage('root', 'index.ts', 'preset-tools.ts', 'cordis.patch.yml',
    'skills/grill-me/SKILL.md', 'scripts/check-docs.ts', 'package.json')
})

test('文件级 kernel 覆盖优先于目录默认', () => {
  expectPackage('kernel', 'packages/kernel/src/state.ts', 'packages/kernel/src/role-facts.ts',
    'packages/kernel/src/task/ref.ts', 'packages/kernel/src/task/label.ts',
    'packages/kernel/src/worktree/facts.ts', 'packages/kernel/src/workbench/date.ts')
  // P2 起各包按前缀归属，不看文件名。
  expectPackage('surfaces', 'packages/surfaces/src/workbench/projection.ts')
  expectPackage('runtime', 'packages/runtime/src/worktree/service.ts',
    'packages/runtime/src/task/create.ts', 'packages/runtime/src/state-machine.ts')
})

test('同名 barrel 与目录同包', () => {
  const pairs = [
    ['packages/runtime/src/ledger.ts', 'packages/runtime/src/ledger/tasks.ts'],
    ['packages/runtime/src/dispatch.ts', 'packages/runtime/src/dispatch/parent.ts'],
    ['packages/runtime/src/memory.ts', 'packages/runtime/src/memory/store.ts'],
    ['packages/surfaces/src/workbench.ts', 'packages/surfaces/src/workbench/projection.ts'],
    ['packages/surfaces/src/main-context.ts', 'packages/surfaces/src/main-context/facts.ts'],
    ['packages/surfaces/src/tools.ts', 'packages/surfaces/src/tools/task-create.ts'],
  ] as const
  for (const [barrel, dir] of pairs) assert.equal(packageOf(barrel), packageOf(dir), `${barrel} 与 ${dir} 应同包`)
  expectPackage('runtime', 'packages/runtime/src/ledger.ts', 'packages/runtime/src/dispatch.ts',
    'packages/runtime/src/memory.ts', 'packages/runtime/src/worktree.ts')
  expectPackage('surfaces', 'packages/surfaces/src/workbench.ts',
    'packages/surfaces/src/main-context.ts', 'packages/surfaces/src/tools.ts')
})

test('pack / client / 未知路径', () => {
  expectPackage('pack', 'packages/pack/src/manifest.ts', 'packages/pack/src/skill-bundled.ts')
  expectPackage('client', 'client/src/logic.ts', 'client/src/workbench/schedule.tsx')
  expectPackage(undefined, 'test/helpers.ts')
  expectPackage('runtime', 'packages/runtime/src/unknown.ts')
})

test('包依赖层级单调：依赖只指向更早的包', () => {
  const order = new Map(PACKAGES.map((name, index) => [name, index]))
  for (const name of PACKAGES) {
    for (const dep of PACKAGE_DEPS[name]) {
      assert.ok((order.get(dep) ?? -1) < (order.get(name) ?? -1), `${name} 不得依赖 ${dep}`)
    }
  }
})

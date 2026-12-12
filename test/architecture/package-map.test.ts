// 包映射与依赖方向：拆包后唯一的“映射说的是不是我们想的那件事”证据。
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

test('每个 packages/<name>/ 前缀归自己的包', () => {
  expectPackage('kernel', 'packages/kernel/src/state.ts', 'packages/kernel/src/task/ref.ts')
  expectPackage('pack', 'packages/pack/src/manifest.ts')
  expectPackage('runtime-core', 'packages/runtime-core/src/ledger.ts', 'packages/runtime-core/src/ledger/tasks.ts',
    'packages/runtime-core/src/memory/store.ts', 'packages/runtime-core/src/artifact/store.ts')
  expectPackage('runtime-agents', 'packages/runtime-agents/src/roles.ts')
  expectPackage('runtime-task', 'packages/runtime-task/src/dispatch.ts', 'packages/runtime-task/src/worktree/service.ts')
  expectPackage('runtime-flow', 'packages/runtime-flow/src/delivered.ts')
  expectPackage('surfaces-core', 'packages/surfaces-core/src/shared.ts', 'packages/surfaces-core/src/host-ports.ts')
  expectPackage('surfaces-domain', 'packages/surfaces-domain/src/workbench.ts')
  expectPackage('surfaces-host', 'packages/surfaces-host/src/config.ts', 'packages/surfaces-host/src/wiring/lifecycle.ts')
  expectPackage('surfaces-tools', 'packages/surfaces-tools/src/tools.ts', 'packages/surfaces-tools/src/tools/task-create.ts')
})

test('client / 未知路径', () => {
  expectPackage('client', 'client/src/logic.ts', 'client/src/workbench/schedule.tsx')
  expectPackage(undefined, 'test/helpers.ts', 'packages/unknown/src/x.ts')
  expectPackage('runtime-core', 'packages/runtime-core/src/unknown.ts')
})

test('包依赖层级单调：依赖只指向更早的包', () => {
  const order = new Map(PACKAGES.map((name, index) => [name, index]))
  for (const name of PACKAGES) {
    for (const dep of PACKAGE_DEPS[name]) {
      assert.ok((order.get(dep) ?? -1) < (order.get(name) ?? -1), `${name} 不得依赖 ${dep}`)
    }
  }
})

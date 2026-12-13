// 包映射与依赖方向：v1 只有 kernel（src/**）与 root（入口/资产）两层。
import test from 'node:test'
import assert from 'node:assert/strict'
import { PACKAGES, PACKAGE_DEPS, packageOf } from '../../scripts/package-map.ts'
import type { PackageName } from '../../scripts/package-map.ts'

const expectPackage = (expected: PackageName | undefined, ...paths: string[]): void => {
  for (const path of paths) assert.equal(packageOf(path), expected, path)
}

test('src/** 归内核，入口与发布资产归根包', () => {
  expectPackage('kernel', 'src/index.ts', 'src/state.ts', 'src/guards.ts')
  expectPackage('root', 'preset-tools.ts', 'cordis.patch.yml', 'package.json',
    'skills/coordinator/orch-plan/SKILL.md', 'scripts/check-docs.ts', 'test/kernel/index.test.ts', 'docs/ARCHITECTURE.md')
})

test('未知路径返回 undefined（构建产物、仓库外路径）', () => {
  expectPackage(undefined, 'index.ts', 'packages/kernel/src/state.ts', 'client/src/logic.ts', '../outside.ts')
})

test('包依赖层级单调：依赖只指向更早的包', () => {
  const order = new Map(PACKAGES.map((name, index) => [name, index]))
  for (const name of PACKAGES) {
    for (const dep of PACKAGE_DEPS[name]) {
      assert.ok((order.get(dep) ?? -1) < (order.get(name) ?? -1), `${name} 不得依赖 ${dep}`)
    }
  }
})

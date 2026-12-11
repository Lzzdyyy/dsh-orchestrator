// P1 包图门禁：逐条值级 import 断言层级单调。值级边由 `scripts/check-boundaries.ts` 用 TS AST 生成
//（与边界 lint 同一份解析）；这里只做断言，避免维护第二份手写清单。
import test from 'node:test'
import assert from 'node:assert/strict'
import { collectBoundaries } from '../../scripts/check-boundaries.ts'
import { PACKAGES, PACKAGE_DEPS } from '../../scripts/package-map.ts'
import type { PackageName } from '../../scripts/package-map.ts'

const report = collectBoundaries()
const rank = new Map<PackageName, number>(PACKAGES.map((name, index) => [name, index]))
const packageEdges = report.edges.filter(
  (edge): edge is (typeof report.edges)[number] & { from: PackageName, to: PackageName } =>
    edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to,
)

test('值级 import 约束：层级单调、runtime 不指向 surfaces、roles 不 import config、无 stale', () => {
  assert.ok(packageEdges.length > 0, '扫描不到任何跨包 import，说明项目解析没跑起来')
  for (const edge of packageEdges) {
    assert.ok(
      PACKAGE_DEPS[edge.from].includes(edge.to),
      `${edge.file}:${edge.line} ${edge.from} → ${edge.to}（${edge.specifier}）不在允许依赖里`,
    )
    assert.ok(
      (rank.get(edge.to) ?? -1) < (rank.get(edge.from) ?? -1),
      `${edge.file}:${edge.line} ${edge.from} → ${edge.to} 违反层级顺序`,
    )
  }
  const violations = packageEdges.filter(edge => edge.from === 'runtime' && edge.to === 'surfaces')
  assert.deepEqual(violations, [], `runtime 不得 import surfaces：${violations.map(edge => `${edge.file}:${edge.line}`).join('、')}`)
  // roles.ts 只依赖 kernel 的角色事实，不 import surfaces 的 config.ts。
  const roleEdges = report.edges.filter(edge => edge.file === 'packages/runtime/src/roles.ts')
  assert.ok(roleEdges.length > 0, 'roles.ts 应至少有一条 import')
  for (const edge of roleEdges) {
    assert.notEqual(edge.target, 'packages/surfaces/src/config.ts', `roles.ts 仍 import config.ts（${edge.specifier}）`)
  }
  assert.deepEqual(report.stale, [], '没有解析不到的相对 import 或文件路径')
})

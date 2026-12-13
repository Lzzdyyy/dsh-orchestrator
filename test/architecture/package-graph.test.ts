// 包图门禁：逐条值级 import 断言层级单调。值级边由 `scripts/check-boundaries.ts` 用 TS AST 生成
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

test('值级 import 约束：root → kernel 单向、无越层、无 stale', () => {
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
  const kernelToRoot = packageEdges.filter(edge => edge.from === 'kernel' && edge.to === 'root')
  assert.deepEqual(kernelToRoot, [], `kernel 不得反向依赖 root：${kernelToRoot.map(edge => `${edge.file}:${edge.line}`).join('、')}`)
  assert.deepEqual(report.stale, [], '没有解析不到的相对 import 或文件路径')
})

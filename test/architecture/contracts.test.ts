// 契约脚本自检：删除/改写当前契约后，比较函数必须报错。
// 只测比较逻辑，不重复收集逻辑；真实基线由 `node scripts/check-contracts.ts --update` 冻结。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../../scripts/lib.ts'
import { ContractBaselineSchema, collectContract, compareContracts } from '../../scripts/check-contracts.ts'
import type { ContractBaseline } from '../../scripts/check-contracts.ts'

const baseline = ContractBaselineSchema.parse(
  JSON.parse(readFileSync(join(ROOT, 'test/architecture/contract-baseline.json'), 'utf8')),
)
const current = collectContract()

test('当前契约与基线一致', () => {
  assert.deepEqual(compareContracts(baseline, current), [])
})

test('篡改契约会被逐项检出', () => {
  const cases: Array<[string, ContractBaseline, string[]]> = [
    ['exports 键消失', { ...current, exports: { ...current.exports, keys: current.exports.keys.filter(key => key !== '.') } }, ['exports 键']],
    ['工具名消失', { ...current, tools: { ...current.tools, names: current.tools.names.filter(name => name !== 'task_create') } }, ['工具名']],
    ['plugin inject 与 handoff 字段顺序变化', {
      ...current,
      plugin: { ...current.plugin, inject: [...current.plugin.inject, 'unexpected'] },
      tools: { ...current.tools, handoffFields: [...current.tools.handoffFields].reverse() },
    }, ['plugin.inject', 'handoff 字段顺序']],
    ['必备资产缺失', {
      ...current,
      files: { ...current.files, entries: current.files.entries.filter(entry => entry !== 'icon.svg') },
      assetsMissing: [...current.assetsMissing, 'icon.svg'],
    }, ['必备资产', '不存在']],
  ]
  for (const [label, broken, fragments] of cases) {
    const problems = compareContracts(baseline, broken)
    for (const fragment of fragments) assert.ok(problems.some(problem => problem.includes(fragment)), `${label}：${fragment}`)
  }
})

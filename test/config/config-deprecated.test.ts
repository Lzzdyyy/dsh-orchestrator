// 已删除配置键的处理：静默忽略（不再逐键 warn），值不回填。
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../../packages/surfaces-host/src/config.ts'

const collect = (raw?: unknown) => {
  const warnings: string[] = []
  const config = loadConfig(raw, { onWarn: message => warnings.push(message) })
  return { config, warnings }
}

test('旧键静默忽略：不产告警、不进入配置面', () => {
  const legacy = {
    backend: 'team', mainRotation: 'off', rotateAfterMainLogMiB: 6,
    keepAlive: true, keepAliveMaxRounds: 8, worktreeBranchPrefix: 'feat/',
    mergeWindowMs: 9000, stallRounds: 5, preferencesMaxItems: 30,
  }
  const { config, warnings } = collect(legacy)
  assert.deepEqual(warnings, [])
  for (const key of Object.keys(legacy)) assert.equal(key in config, false, `${key} 值不回填`)
})

test('同一份旧配置多次加载都不告警', () => {
  assert.deepEqual(collect({ backend: 'team' }).warnings, [])
  assert.deepEqual(collect({ backend: 'team' }).warnings, [])
})

test('没有旧键 / 显式 undefined 都不影响合法配置', () => {
  assert.deepEqual(collect({ staleMinutes: 10 }).warnings, [])
  assert.deepEqual(collect().warnings, [])
  assert.equal(collect({ staleMinutes: 10 }).config.staleMinutes, 10)
  assert.equal(collect({ backend: undefined }).config.staleMinutes, 30)
})

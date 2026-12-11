// 已删除配置键的弃用机制（P1-A 起）：读到旧键就 warn 一次、值不回填、拼错的键不误报。
// 配置面 41 → 35（P1-A）→ 28（P2-2）→ 29 → 22（0.25.0 轮换 8 键删除）→ 0.35.0 分支前缀删除，
// 删掉的键还留在老用户 profile 里；静默忽略会让用户以为「我配的阈值还在生效」，所以明确告诉用户哪个键失效、该改什么。
// 去重是**按配置实例**的（`createConfigState` 每个实例一份）：同实例内同键只 warn 一次，两个独立实例互不可见；
// 跨多次 loadConfig 调用要共享去重时，把同一份 state 传进去。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEPRECATED_KEYS, createConfigState, loadConfig } from '../../packages/surfaces/src/config.ts'

const collect = (raw?: unknown, state = createConfigState()) => {
  const warnings: string[] = []
  const config = loadConfig(raw, { onWarn: message => warnings.push(message), state })
  return { config, warnings }
}

test('弃用键清单：P1-A 的 6 个 + P2-2 的 7 个 − 恢复的检查节流键 + 0.25.0 的轮换 8 键 + 0.35.0 的分支前缀键，每个都有迁移提示', () => {
  assert.deepEqual(Object.keys(DEPRECATED_KEYS).sort(), [
    'backend',
    'keepAlive', 'keepAliveMaxRounds', 'keepAliveMode', 'keepAlivePrompt',
    'mainRotation',
    'mergeWindowMs',
    'preferencesMaxItems',
    'rotateAfterContextTokens', 'rotateAfterDiskMiB', 'rotateAfterSessions',
    'rotateAfterTasks', 'rotateAfterDays', 'rotateAfterMainLogMiB', 'rotateArchiveOld',
    'rotateCheckIntervalHours', 'rotateCooldownHours', 'rotateIdleMinutes', 'rotateMinAgeHours',
    'stallRounds',
    'worktreeBranchPrefix',
  ].sort())
  for (const [key, note] of Object.entries(DEPRECATED_KEYS)) {
    assert.equal(typeof note, 'string')
    assert.ok(note.length > 0, `${key} 要有迁移提示`)
  }
})

test('旧键逐组：按序 warn 一次并指向迁移目标；值不回填', () => {
  const cases: Array<[string, Record<string, unknown>, number, Array<[number, RegExp]>, string[]]> = [
    ['0.25.0', { mainRotation: 'off', rotateAfterMainLogMiB: 6 }, 2,
      [[0, /配置键 mainRotation 已删除/], [0, /compaction-basic/], [1, /配置键 rotateAfterMainLogMiB 已删除/]],
      ['mainRotation', 'rotateAfterMainLogMiB']],
    ['0.35.0', { worktreeBranchPrefix: 'feat/' }, 1,
      [[0, /配置键 worktreeBranchPrefix 已删除/], [0, /worktreeBranch/], [0, /<type>\/<slug>/]], ['worktreeBranchPrefix']],
    ['P2-2', { keepAlive: true, keepAliveMaxRounds: 8 }, 2,
      [[0, /配置键 keepAlive 已删除/], [0, /goalRounds/], [1, /配置键 keepAliveMaxRounds 已删除/], [1, /goalRounds/]],
      ['keepAlive', 'goalRounds']],
    // 命中旧键：文案带键名与提示；值不回填
    ['backend/rotateAfterTasks', { backend: 'team', rotateAfterTasks: 60 }, 2,
      [[0, /配置键 backend 已删除/], [1, /配置键 rotateAfterTasks 已删除/], [0, /按默认值运行/], [1, /按默认值运行/]],
      ['backend', 'rotateAfterTasks']],
  ]
  for (const [label, raw, count, matches, absent] of cases) {
    const { config, warnings } = collect(raw)
    assert.equal(warnings.length, count, label)
    for (const [index, pattern] of matches) assert.match(warnings[index], pattern, label)
    for (const key of absent) assert.equal(key in config, false, `${label}：${key} 值不回填`)
  }
})

test('同一实例内同一键只 warn 一次；两个独立实例互不可见', () => {
  const state = createConfigState()
  const first = collect({ backend: 'team' }, state)
  const second = collect({ backend: 'team' }, state)
  assert.equal(first.warnings.length, 1)
  assert.deepEqual(second.warnings, [], '同实例下同键第二次不再重复告警')
  // 另一个实例有自己的去重表：不共享第一个实例的「已 warn」记录。
  const independent = collect({ backend: 'team' }, createConfigState())
  assert.equal(independent.warnings.length, 1, '两个独立配置实例互不可见')
  const other = collect({ rotateCheckIntervalHours: 4 }, state)
  assert.equal(other.warnings.length, 1, '0.25.0 起它也是弃用键')
  assert.equal('rotateCheckIntervalHours' in other.config, false, '值不再生效')
  const another = collect({ mergeWindowMs: 9000 }, state)
  assert.equal(another.warnings.length, 1, '不同键各 warn 一次')
  assert.match(another.warnings[0], /配置键 mergeWindowMs 已删除/)
})

test('没有旧键就一条也不 warn；显式 undefined 也算命中（用户 profile 里可能写着 key: undefined）', () => {
  assert.deepEqual(collect({ staleMinutes: 10 }).warnings, [])
  assert.deepEqual(collect().warnings, [])
  const withUndefined = collect({ backend: undefined })
  assert.equal(withUndefined.warnings.length, 1, 'own property 存在就提示（值是什么不重要）')
})

test('没有 onWarn 时静默（纯函数场景不抛、不写日志）', () => {
  assert.doesNotThrow(() => loadConfig({ backend: 'team' }))
  // 静默调用不该「消耗」去重名额的前提是没 onWarn 就不记；这里只断言不抛（结果仍是默认值）。
})

// 已删除配置键的弃用机制（P1-A 起）：读到旧键就 warn 一次、值不回填、拼错的键不误报。
//
// 为什么需要它：配置面 41 → 35（P1-A）→ 28（P2-2）→ 29（恢复检查节流）→ **22（0.25.0：轮换 8 键删除、
// 提醒阈值 1 键新增）**，删掉的键还留在老用户的 profile 里。
// 静默忽略会让用户以为「我配的阈值还在生效」；这里明确告诉用户哪个键失效了、该改什么。
// 去重是**按配置实例**的（`createConfigState` 每个实例一份）：同一实例内同键只 warn 一次，
// 两个独立实例互不可见。跨多次 loadConfig 调用要共享去重时，把同一份 state 传进去。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEPRECATED_KEYS, createConfigState, loadConfig } from '../../src/config.ts'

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

test('0.25.0 旧键：轮换相关键的提示指向「宿主自压 + 插件只提醒 + 手动 adopt」', () => {
  const { config, warnings } = collect({ mainRotation: 'off', rotateAfterMainLogMiB: 6 })
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /配置键 mainRotation 已删除/)
  assert.match(warnings[0], /compaction-basic/)
  assert.match(warnings[1], /配置键 rotateAfterMainLogMiB 已删除/)
  // 值不回填：旧键不出现在归一化结果里。
  assert.equal('mainRotation' in config, false)
  assert.equal('rotateAfterMainLogMiB' in config, false)
})

test('0.35.0 旧键：分支前缀的提示指向 task_create.worktreeBranch 的 <type>/<slug>', () => {
  const { config, warnings } = collect({ worktreeBranchPrefix: 'feat/' })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /配置键 worktreeBranchPrefix 已删除/)
  assert.match(warnings[0], /worktreeBranch/)
  assert.match(warnings[0], /<type>\/<slug>/)
  // 值不回填：旧前缀不再出现在配置面，也不会悄悄拼回分支名。
  assert.equal('worktreeBranchPrefix' in config, false)
})

test('P2-2 旧键：续跑四键的提示指向 task_create.goalRounds（不是「再打开某个开关」）', () => {
  const { config, warnings } = collect({ keepAlive: true, keepAliveMaxRounds: 8 })
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /配置键 keepAlive 已删除/)
  assert.match(warnings[0], /goalRounds/)
  assert.match(warnings[1], /配置键 keepAliveMaxRounds 已删除/)
  assert.match(warnings[1], /goalRounds/)
  // 值不回填：旧值不会变出新的续跑行为（默认 0 = 不续跑）。
  assert.equal('keepAlive' in config, false)
  assert.equal('goalRounds' in config, false, 'goalRounds 是 task_create 参数，不是配置键')
})

test('命中旧键：各 warn 一次，文案带键名与提示；值不回填', () => {
  const { config, warnings } = collect({ backend: 'team', rotateAfterTasks: 60 })
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /配置键 backend 已删除/)
  assert.match(warnings[1], /配置键 rotateAfterTasks 已删除/)
  for (const warning of warnings) assert.match(warning, /按默认值运行/)
  // 值不回填：旧键不出现在归一化结果里。
  assert.equal('backend' in config, false)
  assert.equal('rotateAfterTasks' in config, false)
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

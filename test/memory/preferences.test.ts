// 偏好机制（preferences）：归一化、预算截断、L1 第 4 段渲染、不双写路由。
//   2. 不双写 → 全局偏好只写 settings，`history_search` 查不到；
//   3. 上限 → 字数为主（2400）+ 条数为安全阀（24），超限**显式告知**；
//   4. v1 不带脚本 → 只有 `memory_note` 一条写入路径（本文件不测脚本）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MAX_CHARS, DEFAULT_MAX_ITEMS, MAX_RULE_CHARS, PREFERENCES_KEY, PREFERENCES_MIGRATED_KEY,
  PRESET_PREFERENCES, WORKER_MAX_CHARS, WORKER_MAX_ITEMS, findCorrectionTarget, findSimilarPreference,
  loadPreferences, loadTaskPreferences, migrateLegacyPreferences, normalizePreferences, preferenceBudgetLine,
  renderPreferenceBlock, renderTaskPreferenceBlock, savePreferences, setPreferenceEnabled, upsertPreference,
} from '../../packages/runtime-agents/src/preferences.ts'
import type { TaskPreferenceItem } from '../../packages/runtime-agents/src/preferences.ts'
import { getSetting, openLedger, setSetting } from '../../packages/runtime-core/src/ledger.ts'
import { addMemory, GLOBAL_PROJECT, projectKeyOf } from '../../packages/runtime-core/src/memory.ts'
import { loadConfig } from '../../packages/surfaces-host/src/config.ts'
import { tempDir } from '../helpers.ts'
const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const rowOf = <T>(value: unknown): T => value as T
const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}
/** 判重/更正回执里的 match 是 unknown：只取 id 做断言。 */
const idOf = (value: unknown): unknown => recordOf(value).id
interface ItemInput {
  id?: string
  category?: string
  rule?: unknown
  priority?: number
  scope?: string
  appliesTo?: string
  enabled?: boolean
  source?: string
  addedAt?: number
  expiresAt?: unknown
  disabledAt?: unknown
}
const item = (overrides: ItemInput = {}): ItemInput & { id: string, category: string, rule: unknown } => ({
  id: 'test-item', category: 'delegation', rule: '派发任务时优先用 worktree 隔离', ...overrides,
})
const taskPref = (overrides: Partial<TaskPreferenceItem> = {}): TaskPreferenceItem => ({
  source: 'project', rule: '项目规则', priority: 50, addedAt: 1, ...overrides,
})

test('normalizePreferences：坏条目逐条丢弃、补默认值、夹取 priority、超长规则截断', () => {
  const normalized = normalizePreferences([
    item({ id: 'ok-1' }),
    item({ id: 'Bad_ID' }),        // 大写 + 下划线：不匹配 /^[a-z0-9][a-z0-9-]{0,39}$/
    item({ id: '-leading' }),      // 不能以连字符开头
    item({ id: 'ok-2', rule: '   ' }), // 空规则
    item({ id: 'ok-3', rule: null }),
    null,
    'not-an-object',
    item({ id: 'ok-4', category: 'weird' }), // 未知 category 回落 general，不丢
  ])
  assert.deepEqual(normalized.map(entry => entry.id), ['ok-1', 'ok-4'])
  assert.equal(normalized[1].category, 'general')
  assert.deepEqual(normalizePreferences(undefined), [])
  assert.deepEqual(normalizePreferences('nope'), [])
  const [entry] = normalizePreferences([item({ id: 'defaults' })])
  assert.deepEqual(
    [entry.scope, entry.appliesTo, entry.priority, entry.enabled, entry.source],
    ['global', 'coordinator', 50, true, 'user'],
  )
  assert.deepEqual([
    normalizePreferences([item({ id: 'p-hi', priority: 99999 })])[0].priority,
    normalizePreferences([item({ id: 'p-lo', priority: -5 })])[0].priority,
  ], [1000, 0])
  // 超长规则截断（保留结尾省略号，不切半句语义）。
  const long = normalizePreferences([item({ id: 'long', rule: 'x'.repeat(500) })])[0]
  assert.equal(long.rule.length, MAX_RULE_CHARS)
  assert.match(long.rule, /…$/)
})

test('normalizePreferences：同 id 后者整体覆盖；旧条目缺 expiresAt/disabledAt 回落 null', () => {
  const normalized = normalizePreferences([
    item({ id: 'dup', rule: '旧规则', priority: 10 }),
    item({ id: 'dup', rule: '新规则', priority: 99 }),
  ])
  assert.deepEqual([normalized.length, normalized[0].rule, normalized[0].priority], [1, '新规则', 99])
  // 兼容旧库：B 方案之前存下来的条目没有这两个字段，读出来必须是 null（永不过期 / 未停用）。
  const [legacy] = normalizePreferences([{
    id: 'legacy', category: 'workflow', rule: '派发前先核对 HEAD', priority: 70, enabled: false, source: 'user', addedAt: 123,
  }])
  assert.deepEqual([legacy.expiresAt, legacy.disabledAt], [null, null])
  assert.deepEqual(
    { id: legacy.id, category: legacy.category, rule: legacy.rule, scope: legacy.scope, appliesTo: legacy.appliesTo,
      priority: legacy.priority, enabled: legacy.enabled, source: legacy.source, addedAt: legacy.addedAt },
    { id: 'legacy', category: 'workflow', rule: '派发前先核对 HEAD', scope: 'global', appliesTo: 'coordinator',
      priority: 70, enabled: false, source: 'user', addedAt: 123 },
  )
  // 非法值回落缺省，不因为新字段丢掉整条。
  const [bad, good] = normalizePreferences([
    item({ id: 'bad-timestamps', expiresAt: 'soon', disabledAt: -1 }),
    item({ id: 'good-timestamps', expiresAt: 1_800_000_000_000.4, disabledAt: 1_700_000_000_000 }),
  ])
  assert.deepEqual([bad.expiresAt, bad.disabledAt, good.expiresAt, good.disabledAt], [null, null, 1_800_000_000_000, 1_700_000_000_000])
})

test('偏好存取：种子 + 用户条目覆盖；savePreferences 覆盖式，setPreferenceEnabled 可停用种子', async () => {
  const db = await openLedger(tempDir())
  const seeded = loadPreferences(db)
  assert.deepEqual(
    [seeded.length, seeded.some(entry => entry.id === 'cli-access-full' && entry.source === 'preset')],
    [PRESET_PREFERENCES.length, true],
  )
  upsertPreference(db, { ...PRESET_PREFERENCES[0], rule: '我自己的 full 规则', source: 'user' })
  const merged = loadPreferences(db)
  const overridden = foundOf(merged.find(entry => entry.id === 'cli-access-full'))
  assert.deepEqual([overridden.rule, overridden.source, merged.length], ['我自己的 full 规则', 'user', PRESET_PREFERENCES.length])
  // 坏 JSON 当没有（不能把协调者提示词搞崩）。
  setSetting(db, PREFERENCES_KEY, '{oops')
  assert.equal(loadPreferences(db).length, PRESET_PREFERENCES.length)
  savePreferences(db, [item({ id: 'only-one' })])
  const saved = loadPreferences(db)
  // 出厂种子仍在（savePreferences 只写用户层，种子是代码里的）。
  assert.ok(saved.some(entry => entry.id === 'cli-access-full'))
  assert.ok(saved.some(entry => entry.id === 'only-one'))
  assert.equal(setPreferenceEnabled(db, 'cli-access-full', false).ok, true)
  const off = foundOf(loadPreferences(db).find(entry => entry.id === 'cli-access-full'))
  assert.equal(off.enabled, false)
  // 停用写 disabledAt（审计用），恢复时清空。
  assert.ok(off.disabledAt !== null && off.disabledAt > 0, '停用后 disabledAt 应落库')
  assert.equal(setPreferenceEnabled(db, 'cli-access-full', true).ok, true)
  const on = foundOf(loadPreferences(db).find(entry => entry.id === 'cli-access-full'))
  assert.deepEqual([on.enabled, on.disabledAt], [true, null])
  setPreferenceEnabled(db, 'cli-access-full', false)
  assert.equal(renderPreferenceBlock(loadPreferences(db)).includes('包管理器'), false)
  assert.equal(setPreferenceEnabled(db, 'nope', true).ok, false)
  db.close()
})

test('renderPreferenceBlock：空/非全局/仅 worker 不注入；段首声明「不覆盖硬规则」', () => {
  assert.equal(renderPreferenceBlock([]), '')
  assert.equal(renderPreferenceBlock([item({ enabled: false })]), '')
  // 非全局范围不注入协调者（项目偏好走 brief / project_context）。
  assert.equal(renderPreferenceBlock([item({ scope: '/repo/a' })]), '')
  assert.equal(renderPreferenceBlock([item({ appliesTo: 'worker' })]), '')
  assert.equal(renderPreferenceBlock([item({ appliesTo: 'both' })]).includes('worktree 隔离'), true)
  const block = renderPreferenceBlock(PRESET_PREFERENCES)
  assert.match(block, /^## 偏好/)
  assert.match(block, /优先级低于上面的硬规则/)
  assert.match(block, /不覆盖/)
  assert.match(block, /硬性规则/)
  assert.match(block, /沙箱与审批门禁/)
  assert.match(block, /AGENTS\.md/)
  assert.match(block, /- \[派发\]/)
})

test('renderPreferenceBlock：按 priority 排序；超条数显式告知；超字数保留完整条目不切半句', () => {
  const items = [
    item({ id: 'low', rule: '低优先级规则', priority: 10 }),
    item({ id: 'high', rule: '高优先级规则', priority: 900 }),
    item({ id: 'mid', rule: '中优先级规则', priority: 100 }),
  ]
  const block = renderPreferenceBlock(items, { maxItems: 2, maxChars: 10000 })
  assert.match(block, /高优先级规则/)
  assert.match(block, /中优先级规则/)
  assert.equal(block.includes('低优先级规则'), false)
  // 被截掉的条数必须写出来——静默丢弃会让用户以为偏好生效了。
  assert.match(block, /另有 1 条偏好因超限未展示/)
  const charBlock = renderPreferenceBlock([
    item({ id: 'a', rule: '短规则', priority: 100 }),
    item({ id: 'b', rule: `这条规则很长${'很'.repeat(60)}`, priority: 90 }),
  ], { maxItems: 10, maxChars: 200 })
  // 第一条一定保留（否则整段可能空）。
  assert.match(charBlock, /短规则/)
  // 被保留的规则必须是完整的一条，不能是前半截。
  for (const line of charBlock.split('\n').filter(row => row.startsWith('- ['))) {
    const rule = line.replace(/^- \[[^\]]+\] /, '')
    assert.ok(!rule.endsWith('很') || rule.length < 60, `规则被切半句：${rule}`)
  }
  assert.match(charBlock, /因超限未展示/)
})

test('偏好预算默认值：字数为主（2400）+ 条数为安全阀（24）', () => {
  assert.deepEqual([DEFAULT_MAX_CHARS, DEFAULT_MAX_ITEMS], [2400, 24])
  const line = preferenceBudgetLine(PRESET_PREFERENCES)
  assert.match(line, /当前 \d+ 条可注入偏好/)
  assert.match(line, /上限 24 条 \/ 2400 字/)
})

// ---- B 方案 ②④：写入查重与冲突回执（评估 §四） -------------------------------------
const NEAR_RULE = '派发子任务时如果验收包含装依赖或跑构建或跑 pnpm 脚本，必须带 access full，'
  + '因为检出目录没有 node_modules 而装依赖要写用户级 HOME 缓存，纯改代码或只读分析不要带'

test('写入查重：空白/全半角/标点视为同句；Jaccard≥0.90 且数字一致才 near', () => {
  const items = normalizePreferences([item({ id: 'p-l0', rule: '派发任务时优先用 worktree 隔离。' })])
  for (const variant of ['派发任务时优先用　worktree 隔离', '派发任务时优先用worktree隔离', '派发任务时优先用 worktree 隔离！']) {
    const result = findSimilarPreference(items, variant)
    assert.equal(result.level, 'exact', variant)
    assert.equal(idOf(result.match), 'p-l0')
  }
  const ascii = normalizePreferences([item({ id: 'p-fw', rule: 'PREFER worktree full' })])
  assert.equal(findSimilarPreference(ascii, 'ｐｒｅｆｅｒ　ｗｏｒｋｔｒｅｅ　ｆｕｌｌ！').level, 'exact')
  assert.equal(findSimilarPreference(items, '汇报时先给结论再给细节').level, null)
  const nearItems = normalizePreferences([item({ id: 'p-near', rule: NEAR_RULE })])
  const near = findSimilarPreference(nearItems, NEAR_RULE.replace('不要带', '不要传'))
  assert.equal(near.level, 'near')
  assert.equal(idOf(near.match), 'p-near')
  // 数字守卫：主题词完全重合，但 0.43.3 / 0.43.4 不是同一条规则（口径单源在 src/fact-text.js）。
  const versioned = normalizePreferences([item({ id: 'p-ver', rule: '当前版本 0.43.3 已发布到 npm' })])
  assert.equal(findSimilarPreference(versioned, '当前版本 0.43.4 已发布到 npm').level, null)
})

test('冲突回执：更正词 + 主题词重合 ≥3 → 返回疑似被改写的条目（纯提示，不阻断）', () => {
  const items = normalizePreferences([item({ id: 'p-old', rule: '汇报时先给结论再给细节，不要先列过程' })])
  assert.equal(idOf(findCorrectionTarget(items, '更正上一条：汇报时先给细节再给结论，不要先列过程')), 'p-old')
  // 没有更正词 → 不提示（避免把每次补充都当成推翻）。
  assert.equal(findCorrectionTarget(items, '汇报时先给结论再给细节，补充：只发给用户'), null)
  assert.equal(findCorrectionTarget(items, '更正：以后都先跑测试'), null)
  assert.equal(findCorrectionTarget(items, ''), null)
})

// ---- 子会话注入（task_detail 派发时快照）：8 条 / 800 码点 ---------------------------

test('loadTaskPreferences：只取按 target 目录匹配的项目偏好，全局偏好不注入', async () => {
  const db = await openLedger(tempDir())
  const project = tempDir()
  const other = tempDir()
  addMemory(db, { projectKey: projectKeyOf(project), kind: 'preference', text: '本项目测试用 vitest 不用 jest' })
  addMemory(db, { projectKey: projectKeyOf(other), kind: 'preference', text: '这个项目用 node --test' })
  savePreferences(db, [
    item({ id: 'global-keep', rule: '派任务优先 worktree 隔离', priority: 80 }),
    item({ id: 'global-off', rule: '这条已停用不该注入', enabled: false }),
  ])
  const items = loadTaskPreferences(db, [project])
  assert.deepEqual(items.map(entry => entry.rule), ['本项目测试用 vitest 不用 jest'])
  assert.equal(items.every(entry => entry.source === 'project'), true)
  // 别的项目的偏好 / 全局偏好都不进来（全局偏好只进协调者 L1）。
  assert.deepEqual([
    items.some(entry => entry.rule === '这个项目用 node --test'),
    items.some(entry => entry.rule === '派任务优先 worktree 隔离'),
    items.some(entry => entry.rule === '这条已停用不该注入'),
  ], [false, false, false])
  // 没有 target 目录时一条都没有（不抛、不误匹配、全局偏好不兜底）。
  assert.deepEqual(loadTaskPreferences(db, []), [])
  db.close()
})

test('renderTaskPreferenceBlock：无候选返回空串；段头只提项目偏好、priority 高优先、同级新近优先', () => {
  assert.equal(renderTaskPreferenceBlock([]), '')
  assert.equal(renderTaskPreferenceBlock(undefined), '')
  assert.equal(renderTaskPreferenceBlock([taskPref({ rule: '   ' })]), '')
  const block = renderTaskPreferenceBlock([
    taskPref({ rule: '本项目用 vitest', addedAt: 10 }),
    taskPref({ rule: '高优先级项目规则', priority: 100, addedAt: 1 }),
    taskPref({ rule: '后写的新项目规则', priority: 50, addedAt: 99 }),
  ])
  assert.match(block, /^【项目偏好】/)
  assert.match(block, /需要完整\/最新偏好可用 context/)
  assert.match(block, /读取项目记忆/)
  assert.match(block, /- \[项目\] 本项目用 vitest/)
  assert.equal(block.includes('[全局]'), false)
  // priority 高优先：100 在最前；同级按 addedAt 新的优先。
  assert.ok(block.indexOf('高优先级项目规则') < block.indexOf('本项目用 vitest'))
  assert.ok(block.indexOf('后写的新项目规则') < block.indexOf('本项目用 vitest'))
})

test('renderTaskPreferenceBlock：最多 8 条、超 800 码点整条跳过并给「另有 N 条未注入」，绝不截断', () => {
  const items = Array.from({ length: 10 }, (_, index) => taskPref({ rule: `规则${index}`, addedAt: index }))
  const block = renderTaskPreferenceBlock(items)
  assert.equal(block.split('\n').filter(line => line.startsWith('- ')).length, WORKER_MAX_ITEMS)
  // 留的是最近写的前 8 条；被跳过的条数必须写出来，不能静默丢弃。
  assert.match(block, /- \[项目\] 规则9/)
  assert.match(block, /另有 2 条未注入/)
  // 810 码点：单条自己就超预算，必须整条跳过（而不是截成「前半句 + 结尾标记」）。
  const long = `这条规则${'长'.repeat(800)}结尾标记`
  const chars = renderTaskPreferenceBlock([
    taskPref({ rule: '短规则', priority: 100 }),
    taskPref({ rule: long, priority: 90 }),
  ])
  assert.equal(chars.includes('结尾标记'), false)
  assert.equal(chars.includes('长'.repeat(50)), false)
  assert.match(chars, /短规则/)
  assert.match(chars, /另有 1 条未注入/)
  assert.ok([...chars].length <= WORKER_MAX_CHARS, `整段超预算：${[...chars].length} 码点`)
  // 单条自己就超预算：整段只剩提示，不注入半句。
  const onlyLong = renderTaskPreferenceBlock([taskPref({ rule: long })])
  assert.match(onlyLong, /另有 1 条未注入/)
  assert.equal(onlyLong.includes('长'.repeat(10)), false)
  assert.ok([...onlyLong].length <= WORKER_MAX_CHARS)
})

test('config：偏好只留 inject 开关与字数上限；偏好存 settings 单键', async () => {
  const defaults = loadConfig({})
  assert.equal(defaults.preferencesInject, true)
  assert.equal(defaults.preferencesMaxChars, DEFAULT_MAX_CHARS)
  assert.equal('preferencesMaxItems' in defaults, false)
  assert.equal(loadConfig({ preferencesInject: false }).preferencesInject, false)
  assert.equal(loadConfig({ preferencesInject: 'no' }).preferencesInject, true)
  assert.deepEqual([
    loadConfig({ preferencesMaxChars: 99999 }).preferencesMaxChars,
    loadConfig({ preferencesMaxChars: 1 }).preferencesMaxChars,
  ], [4000, 200])
  assert.equal(loadConfig({ preferencesMaxChars: 'x' }).preferencesMaxChars, DEFAULT_MAX_CHARS)
  const db = await openLedger(tempDir())
  savePreferences(db, [item({ id: 'stored' })])
  const raw = foundOf(getSetting(db, PREFERENCES_KEY))
  assert.equal(typeof raw, 'string')
  assert.match(raw, /stored/)
  // 旧库兼容：键不存在时 loadPreferences 返回种子（行为等价出厂默认）。
  const fresh = await openLedger(tempDir())
  assert.equal(getSetting(fresh, PREFERENCES_KEY), undefined)
  assert.equal(loadPreferences(fresh).length, PRESET_PREFERENCES.length)
  db.close()
  fresh.close()
})

test('出厂种子只放触发条件明确、不放宽安全边界的规则；含「默认不派独立复核」克制条', () => {
  for (const seed of PRESET_PREFERENCES) {
    // 不许出现「一律/全都/所有任务都传 full」这类泛化授权。
    assert.doesNotMatch(seed.rule, /一律传|全都传|所有任务都/, `${seed.id} 出现泛化授权`)
    // 必须写成前提从句（含「时」或「要…」），不要写成无条件规则。
    assert.match(seed.rule, /时|要/, `${seed.id} 没写成前提从句`)
    assert.equal(seed.source, 'preset')
  }
  const seed = PRESET_PREFERENCES.find(entry => entry.id === 'review-on-evidence')
  assert.ok(seed !== undefined, '出厂预制缺 review-on-evidence（默认不派独立复核）')
  assert.deepEqual([seed.category, seed.source], ['review', 'preset'])
  // 单条 ≤120 字：超了会被写入侧截断，规则就残了。
  assert.ok(seed.rule.length <= MAX_RULE_CHARS, `${seed.rule.length} 字超过单条上限 ${MAX_RULE_CHARS}`)
  // 克制口径 + 三种例外都在。
  assert.match(seed.rule, /默认不派独立复核/)
  assert.match(seed.rule, /自证不足/)
  assert.match(seed.rule, /安全\/权限\/审批\/迁移/)
  assert.match(seed.rule, /上轮复核发现过真问题/)
  // 渲染进 L1 偏好段（新用户装上就带着这条护栏）。
  assert.match(renderPreferenceBlock(PRESET_PREFERENCES), /- \[评审\] .*默认不派独立复核/)
})

// ---- P0 旧偏好迁移（t-3e27f4b4）：memories 的 global preference 搬进 settings ----

test('P0 旧偏好迁移：进 settings、取更正版、不双写、幂等；无旧数据不写 settings', async () => {
  const db = await openLedger(tempDir())
  // 真实形态（11-15 写的 3 条死数据）：present 展示数量先 1–2、后一条明确「更正上一条」为 1–4。
  addMemory(db, { kind: 'preference', text: '任务产生可交付文件后，协调者默认用 present 展示 1–2 个最关键产物（最多 4 个，只展示定稿且真实存在的文件）。' })
  addMemory(db, { kind: 'preference', text: '更正上一条 present 偏好：默认展示数量应为 1–4 个最关键产物（最多 4 个，只展示真实存在的定稿文件，绝对路径），不再用 1–2。' })
  addMemory(db, { kind: 'preference', text: '向用户汇报任务时用任务名（可附编号），不要只甩任务 id；协调者预设里应写明这条汇报习惯。' })
  const result = migrateLegacyPreferences({ db, now: Date.UTC(2026, 10, 21) })
  assert.equal(result.migrated, 2)
  const rules = loadPreferences(db).filter(entry => entry.source === 'user').map(entry => entry.rule)
  assert.equal(rules.length, 2)
  // 取更正后的 1–4 版本，旧条目（present 默认 1–2）不再保留（也不再留在 memories 里当「事实」）。
  assert.equal(rules.some(rule => rule.startsWith('任务产生可交付文件后')), false)
  assert.equal(rules.some(rule => rule.includes('应为 1–4')), true)
  assert.equal(rules.some(rule => rule.includes('任务名')), true)
  assert.equal(rowOf<{ n: number }>(db.prepare("SELECT count(*) AS n FROM memories WHERE project_key = ? AND kind = 'preference'").get(GLOBAL_PROJECT)).n, 0)
  assert.equal(typeof getSetting(db, PREFERENCES_MIGRATED_KEY), 'string')
  const again = migrateLegacyPreferences({ db })
  assert.deepEqual([again.skipped, again.reason], [true, 'already-migrated'])
  assert.equal(loadPreferences(db).filter(entry => entry.source === 'user').length, 2)
  db.close()
  // 没有旧数据时不写 settings（连标记也不写），重复调用仍是无副作用。
  const empty = await openLedger(tempDir())
  const first = migrateLegacyPreferences({ db: empty })
  assert.deepEqual([first.migrated, first.reason], [0, 'no-legacy'])
  assert.equal(getSetting(empty, PREFERENCES_MIGRATED_KEY), undefined)
  assert.equal(migrateLegacyPreferences({ db: empty }).reason, 'no-legacy')
  assert.equal(getSetting(empty, PREFERENCES_MIGRATED_KEY), undefined)
  empty.close()
})

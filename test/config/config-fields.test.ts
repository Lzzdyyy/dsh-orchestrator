import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, unwrapVolatile, configSchemaAvailable } from '../../src/config-schema.ts'
import { loadConfig, DEPRECATED_KEYS } from '../../src/config.ts'
import { CONFIG_FIELDS, FIELD_KEYS, FIELD_BY_KEY, FIELDS_BY_GROUP, FIELD_GROUPS, EDITABLE_KEYS } from '../../src/config-fields.ts'
import type { FieldSpec } from '../../src/config-fields.ts'
import {
  CONTEXT_PRESSURE_THRESHOLD_DEFAULT, CONTEXT_PRESSURE_THRESHOLD_MIN, CONTEXT_PRESSURE_THRESHOLD_MAX,
} from '../../src/main-context.ts'
import { SAME_DIR_GUARD_MODES } from '../../src/write/guard.ts'
import { WORKTREE_POLICIES } from '../../src/worktree/request.ts'
import { serverSource } from '../helpers.ts'

// 宿主侧配置 schema：只守「对外契约」，不测内部实现细节。
// 每条用例都对应一个真实会坏掉的东西；四个 P0 各自有反向验证（见报告）。

/** 宿主 schema 的 `~standard` 校验入口（SchemaNode 类型没声明这个动态键，这里显式收窄）。 */
interface StandardSchemaLike {
  '~standard': { validate: (raw: unknown) => { issues?: unknown; value: Record<string, unknown> } }
}
const standardOf = (schema: unknown): StandardSchemaLike['~standard'] => (schema as StandardSchemaLike)['~standard']

/** 字段表的逐字面量联合在循环里按统一规格看（`readonly` 等可选键只在部分字面量上出现）。 */
const FIELDS: readonly FieldSpec[] = CONFIG_FIELDS
const FIELD_KEYS_ANY: readonly string[] = FIELD_KEYS
const EDITABLE_KEYS_ANY: readonly string[] = EDITABLE_KEYS
const FIELD_BY_KEY_ANY: Readonly<Record<string, FieldSpec>> = FIELD_BY_KEY

interface SchemaJsonNode {
  meta?: { volatile?: unknown }
  dict?: Record<string, SchemaJsonNode | number>
}
interface SchemaJson extends SchemaJsonNode {
  uid?: unknown
  refs?: Record<string, SchemaJsonNode>
}

/** 从 schema 取「顶层字段名 → 是否 volatile」。 */
const volatileMapOf = (schema: unknown): Record<string, boolean> => {
  const json = (schema as { toJSON: () => SchemaJson }).toJSON()
  const refs = json.refs ?? {}
  const root = refs[String(json.uid)] ?? json
  return Object.fromEntries(Object.entries(root.dict ?? {}).map(([key, ref]) => {
    const node = typeof ref === 'number' ? refs[String(ref)] : ref
    return [key, node?.meta?.volatile === true]
  }))
}

// ── P0-1：非法配置不得拒载（Cordis 校验失败 = 插件起不来） ──────────

test('P0-1 非法配置不拒载：垃圾值/非有限数都不产生 issues', () => {
  // 四种字段类型 × 典型垃圾，外加 NaN/Infinity/负值/超界。
  // 反向验证：去掉 .loose() → 本条立刻红。
  const junk = {
    staleMinutes: 'not-a-number',
    maxQueue: Number.NaN,
    autoResumeQueue: 'yes-please',
    sameDirGuard: 'GARBAGE_MODE',
    digestAt: 12345,
    workerPreset: { nested: 'object' },
    watchdogIdleMinutes: Number.POSITIVE_INFINITY,
    memoryLimit: 999999,
  }
  const result = standardOf(Config).validate(junk)
  assert.equal(result.issues, undefined, `垃圾配置不得拒载：${JSON.stringify(result.issues)}`)

  // 合法值必须原样保留（.loose() 只兜底非法值，不能顺手抹掉用户配置）。
  const ok = unwrapVolatile(standardOf(Config).validate({ staleMinutes: 10, autoResumeQueue: true, sameDirGuard: 'warn' }).value)
  assert.deepEqual([ok.staleMinutes, ok.autoResumeQueue, ok.sameDirGuard], [10, true, 'warn'])
})

// ── P0-2：volatile 漏标 = 插件页上静默少一行 ──────────────────────

test('P0-2 volatile 双向比对：字段表与 schema 的 volatile 集合必须完全相同', () => {
  // 反向验证：去掉 .volatile() → 本条立刻红。
  const volatile = volatileMapOf(Config)
  const inSchema = new Set(Object.keys(volatile).filter(key => volatile[key] === true))
  const inTable: ReadonlySet<string> = new Set(FIELD_KEYS)
  assert.deepEqual([...inTable].filter(key => !inSchema.has(key)), [],
    '这些字段没标 volatile，会在插件页上静默消失')
  assert.deepEqual([...inSchema].filter(key => !inTable.has(key)), [],
    '这些字段标了 volatile 但字段表里没有，页面画不出控件')
})

// ── 字段集 / 默认值 / 枚举 / 区间：与运行时单一事实源对齐 ──────────

test('字段表与 loadConfig 双向一致（字段集 / 默认值 / 枚举 / 区间）', () => {
  const defaults = loadConfig({})

  // 字段集双向：多一个 = 页面显示失效项，少一个 = 用户看不到可配项。
  const alive = new Set(Object.keys(defaults))
  const inTable: ReadonlySet<string> = new Set(FIELD_KEYS)
  assert.deepEqual([...inTable].filter(key => !alive.has(key)), [], '字段表有但 loadConfig 已不产出')
  assert.deepEqual([...alive].filter(key => !inTable.has(key)), [], 'loadConfig 有但字段表漏了')

  // 默认值逐项对齐（coordinatorSession 在 loadConfig 里是 undefined，表单用 '' 展示）。
  for (const field of CONFIG_FIELDS) {
    const expected = field.key === 'coordinatorSession' ? undefined : field.default
    assert.deepEqual(defaults[field.key], expected, `${field.key} 默认值不一致`)
  }

  // 枚举与区间跟源码常量走，防常量改了字段表没跟。
  assert.deepEqual([...(FIELD_BY_KEY.sameDirGuard.values ?? [])], [...SAME_DIR_GUARD_MODES])
  assert.deepEqual([...(FIELD_BY_KEY.worktreePolicy.values ?? [])], [...WORKTREE_POLICIES])
  // 0.25.0：提醒阈值的默认/区间与 src/main-context.js 的常量同源。
  assert.equal(FIELD_BY_KEY.contextPressureThreshold.default, CONTEXT_PRESSURE_THRESHOLD_DEFAULT)
  assert.equal(FIELD_BY_KEY.contextPressureThreshold.min, CONTEXT_PRESSURE_THRESHOLD_MIN)
  assert.equal(FIELD_BY_KEY.contextPressureThreshold.max, CONTEXT_PRESSURE_THRESHOLD_MAX)

  // 结构自洽：分组存在、区间合法、只读字段不可编辑。
  const groupIds = new Set(FIELD_GROUPS.map(g => g.id))
  for (const field of FIELDS) {
    assert.ok(groupIds.has(field.group), `${field.key} 分组不存在`)
    if (field.kind === 'number') {
      assert.ok(
        typeof field.min === 'number' && typeof field.max === 'number' && typeof field.default === 'number'
          && field.min <= field.max && field.default >= field.min && field.default <= field.max,
        `${field.key} 区间或默认值非法`,
      )
    }
    if (field.readonly === true) assert.ok(!EDITABLE_KEYS_ANY.includes(field.key), `${field.key} 只读却可编辑`)
    // 双向：可写标记与真实可写性必须一致（漏标 readonly = 用户以为不能改；标了却可写 = 只读是假的）。
    assert.equal(EDITABLE_KEYS_ANY.includes(field.key), field.readonly !== true, `${field.key} 可写标记与 EDITABLE_KEYS 不一致`)
  }
  assert.equal(FIELDS_BY_GROUP.flatMap(g => g.fields).length, CONFIG_FIELDS.length, '分组未覆盖全部字段')
})

test('废弃键不出现在 UI 字段表', () => {
  // 0.25.0：轮换 8 键进 DEPRECATED_KEYS（P1-A 的 6 个 + P2-2 的 7 个 − 恢复的 1 个 + 轮换 8 个）；UI 侧不暴露。
  assert.deepEqual(Object.keys(DEPRECATED_KEYS).sort(), [
    'backend', 'rotateAfterDiskMiB', 'rotateAfterContextTokens',
    'rotateAfterSessions', 'rotateAfterTasks',
    'keepAlive', 'keepAliveMode', 'keepAliveMaxRounds', 'keepAlivePrompt',
    'mergeWindowMs', 'stallRounds', 'preferencesMaxItems',
    'mainRotation', 'rotateAfterMainLogMiB', 'rotateAfterDays', 'rotateCooldownHours',
    'rotateMinAgeHours', 'rotateIdleMinutes', 'rotateCheckIntervalHours', 'rotateArchiveOld',
    'worktreeBranchPrefix',
  ].sort())
  for (const key of Object.keys(DEPRECATED_KEYS)) {
    assert.equal(FIELD_BY_KEY_ANY[key], undefined, `废弃键 ${key} 不得出现在字段表`)
    assert.ok(!FIELD_KEYS_ANY.includes(key) && !EDITABLE_KEYS_ANY.includes(key), `废弃键 ${key} 不得可编辑`)
  }
})

test('语义对齐：字段表只投影 loadConfig({}) 实际产出的全部键', () => {
  // 反向验证：把已删的 7 键任意一个加回 config-fields.js → 本条立刻红。
  const deleted = ['keepAlive', 'keepAliveMode', 'keepAliveMaxRounds', 'keepAlivePrompt', 'mergeWindowMs', 'stallRounds', 'preferencesMaxItems', 'worktreeBranchPrefix']
  for (const key of deleted) {
    assert.equal(FIELD_KEYS_ANY.includes(key), false, `${key} 已删除，不得回到表单`)
  }
  // 0.25.0：轮换 8 键也删了（29 − 8 + 1 提醒阈值 = 22）。
  for (const key of [
    'mainRotation', 'rotateAfterMainLogMiB', 'rotateAfterDays', 'rotateCooldownHours',
    'rotateMinAgeHours', 'rotateIdleMinutes', 'rotateCheckIntervalHours', 'rotateArchiveOld',
  ]) {
    assert.equal(FIELD_KEYS_ANY.includes(key), false, `${key} 已删除（轮换整套下线）`)
  }
  // 续跑只剩「按任务声明」这一条路：不再有续跑分组，也没有任何 keepalive 分组。
  assert.deepEqual((FIELD_GROUPS.map(group => group.id) as string[]).includes('keepalive'), false, '续跑分组应随四个续跑键一起删除')
})

test('上下文压力提醒阈值：默认 0.4、可编辑数字、区间 0.1–0.95（与 loadConfig 同口径）', () => {
  const field = FIELD_BY_KEY.contextPressureThreshold
  assert.equal(field.kind, 'number')
  assert.equal(field.integer, false)
  assert.equal(field.default, 0.4)
  assert.equal(field.min, 0.1)
  assert.equal(field.max, 0.95)
  assert.notEqual(field.readonly, true, '提醒阈值必须可编辑（用户要求阈值能在表单里配）')
  assert.ok(EDITABLE_KEYS.includes('contextPressureThreshold'))
  // help 必须写清「这是插件的提醒阈值，与宿主 compaction-basic 的 0.8 无关」。
  assert.match(field.hint!, /提醒阈值/)
  assert.match(field.hint!, /compaction-basic/)
  assert.match(field.hint!, /0\.8/)
  assert.match(field.hint!, /不会改变宿主压缩行为/)
  // 运行时归一化与字段表一致：默认 0.4，覆盖生效。
  assert.equal(loadConfig({}).contextPressureThreshold, 0.4)
  assert.equal(loadConfig({ contextPressureThreshold: 0.7 }).contextPressureThreshold, 0.7)
})

test('「主会话」分组：2 个字段（提醒阈值可编辑 + 协调者覆盖只读）', () => {
  const group = FIELDS_BY_GROUP.find(item => item.id === 'context')
  assert.ok(group, '要有 context 分组')
  assert.deepEqual(group.fields.map(item => item.key), ['contextPressureThreshold', 'coordinatorSession'])
  assert.equal(group.label, '主会话')
  // 只读两处，理由各自明确：coordinatorSession 填错会让协调者指向不存在的会话（高危误操作）；
  // roles 的唯一写入口是插件页「专家角色」编辑器（roles-save），通用表单不再直写。
  assert.equal(FIELD_BY_KEY.coordinatorSession.readonly, true, 'coordinatorSession 应保持只读')
  assert.equal(EDITABLE_KEYS.includes('coordinatorSession'), false, 'coordinatorSession 不得下发保存')
  assert.equal(EDITABLE_KEYS.length, CONFIG_FIELDS.length - 2, '只读只有 coordinatorSession 与 roles（角色库走专用编辑器）')

  // 卡片保存路径：提醒阈值经 loadConfig 归一化后真读到新值；coordinatorSession 走手改 YAML。
  assert.equal(loadConfig({ contextPressureThreshold: 0.55 }).contextPressureThreshold, 0.55)
  assert.equal(loadConfig({ coordinatorSession: 's-manual' }).coordinatorSession, 's-manual')
  assert.equal(loadConfig({ coordinatorSession: '' }).coordinatorSession, undefined)
  assert.equal(loadConfig({}).coordinatorSession, undefined)
})

// ── P0-3：volatile 到达 apply 是包装对象，不解包 = 用户配置被丢弃 ──

test('P0-3 volatile 必须解包：不解包时 loadConfig 丢弃配置，解包后生效', () => {
  const validated = standardOf(Config).validate({ staleMinutes: 10, maxQueue: 60 })
  // 对照：直接喂校验结果（包装对象）→ 类型判断失效 → 回落默认，用户的 10 被无声丢弃。
  assert.equal(loadConfig(validated.value).staleMinutes, 30, '前置事实：不解包会丢配置')
  // 正确路径：解包后生效。
  const flat = unwrapVolatile(validated.value)
  assert.equal(loadConfig(flat).staleMinutes, 10)
  assert.equal(loadConfig(flat).maxQueue, 60)
  // 解包器本身：非包装值原样、null/undefined 给空对象、不误判「带 get 的普通对象」。
  const lookalike = { get: () => 'x', other: 1 }
  assert.deepEqual(unwrapVolatile({ a: 1 }), { a: 1 })
  assert.deepEqual(unwrapVolatile(null), {})
  assert.equal(unwrapVolatile({ v: lookalike }).v, lookalike)
})

// ── 记忆生命周期（2026-11-29）：1 个新配置键 ──────────────────────

test('记忆生命周期 1 键：memoryStateTtlDays（0–365，默认 7，0=关闭）', () => {
  const ttl = FIELD_BY_KEY.memoryStateTtlDays
  assert.ok(ttl !== undefined, '字段表必须有 memoryStateTtlDays')
  assert.equal(ttl.kind, 'number')
  assert.equal(ttl.integer, true)
  assert.equal(ttl.default, 7)
  assert.equal(ttl.min, 0)
  assert.equal(ttl.max, 365)
  assert.ok(EDITABLE_KEYS.includes('memoryStateTtlDays'))
  assert.match(ttl.hint!, /0 = 关闭/)
  // 运行时归一化与字段表一致：默认 7；0 = 关闭；越界夹取；非数字回落默认。
  assert.equal(loadConfig({}).memoryStateTtlDays, 7)
  assert.equal(loadConfig({ memoryStateTtlDays: 0 }).memoryStateTtlDays, 0)
  assert.equal(loadConfig({ memoryStateTtlDays: 999 }).memoryStateTtlDays, 365)
  assert.equal(loadConfig({ memoryStateTtlDays: -3 }).memoryStateTtlDays, 0)
  assert.equal(loadConfig({ memoryStateTtlDays: 'x' }).memoryStateTtlDays, 7)
  // 分组：键落在「记忆与快照」组，页面上一眼能找到。
  const group = FIELDS_BY_GROUP.find(item => item.id === 'memory')
  assert.ok(group)
  assert.deepEqual(group.fields.map(item => item.key),
    ['memoryInject', 'memoryLimit', 'snapshotRetentionDays', 'memoryStateTtlDays'])
})

// ── P0-4：schemastery 解析失败不得拖垮整个插件 ────────────────────

test('P0-4 schemastery 缺失时降级而非崩溃（Config 可为 undefined）', () => {
  // 静态 import 解析失败 = 模块加载失败 = 任务面板与工具一起消失。
  // 契约：用 createRequire + try/catch 同步降级；宿主 resolveConfig 遇空 Config 跳过校验。
  const source = serverSource()
  assert.ok(!/^import\s+z\s+from\s+['"]@deepseek-ai\/schemastery['"]/m.test(source), '不许静态 import schemastery')
  assert.match(source, /createRequire/)
  assert.match(source, /try\s*\{/)
  // 本环境能解析到 → Config 可用；解析不到时 configSchemaAvailable 为 false 且 Config 为 undefined。
  assert.equal(typeof configSchemaAvailable, 'boolean')
  if (configSchemaAvailable) assert.equal(typeof Config, 'function')
  else assert.equal(Config, undefined)
})

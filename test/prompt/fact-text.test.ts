// 记忆/偏好共用的「事实文本判定」底座（0.44.x）：分词 / 相似度 / 数字守卫 / 近重复 / 归一化全等键 /
// 写入查重判定。为什么单独测：这层被两个域共用——记忆命中后自动软失效，偏好命中后只拒写或提示；
// 口径漂移会两边同时错，而两边的业务测试都不直接锁这些纯函数。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NEAR_DUP_JACCARD, assessDuplicate, exactDuplicateKey, isNearDuplicate, numericTokensOf, overlapOfTokenSets,
  sameNumericTokens, topicTokens,
} from '../../src/fact-text.ts'

// 与 test/memory/preferences.test.js 同一对近重复文本（同一份口径，两处都锁）。
const NEAR_RULE = '派发子任务时如果验收包含装依赖或跑构建或跑 pnpm 脚本，必须带 access full，'
  + '因为检出目录没有 node_modules 而装依赖要写用户级 HOME 缓存，纯改代码或只读分析不要带'
const NEAR_VARIANT = NEAR_RULE.replace('不要带', '不要传')

test('topicTokens：CJK 二元组 + ASCII 词（长度 ≥2）、去重且不截断', () => {
  const tokens = topicTokens('派发任务时传 access:full；派发前先 context 查经验')
  assert.ok(tokens.includes('派发'))
  assert.ok(tokens.includes('任务'))
  assert.ok(tokens.includes('access'))
  assert.ok(tokens.includes('full'))
  assert.ok(tokens.includes('context'))
  assert.equal(tokens.includes('a'), false, '单字符 ASCII 不算 token')
  // 检索用的 memoryTokens 只取前 12 个；主题相似度需要完整词集，不能截断。
  const long = Array.from({ length: 40 }, (_, index) => String.fromCharCode(0x4e00 + index)).join('')
  assert.ok(topicTokens(long).length > 12)
})

test('overlapOfTokenSets：共享词 + Jaccard，空集合不除零', () => {
  const left = new Set(['派发', '任务', 'access'])
  const right = new Set(['派发', '任务', 'review'])
  assert.deepEqual(overlapOfTokenSets(left, right), { shared: 2, jaccard: 2 / 4 })
  assert.deepEqual(overlapOfTokenSets(new Set(), new Set()), { shared: 0, jaccard: 0 })
})

test('数字守卫：版本/计数不同就不是同一条；无数字文本视为一致', () => {
  assert.equal(sameNumericTokens('当前版本 0.35.1 已发布', '当前版本 0.35.2 已发布'), false)
  assert.equal(sameNumericTokens('最多 8 条 / 800 码点', '上限 8 条、800 码点'), true)
  assert.equal(sameNumericTokens('没有数字', '也没有'), true)
  assert.deepEqual([...numericTokensOf('v0.44.0 与 8 条')], ['0.44.0', '8'])
})

test('isNearDuplicate：Jaccard ≥ 阈值且数字全等才算；预分词集合可复用', () => {
  assert.ok(overlapOfTokenSets(new Set(topicTokens(NEAR_RULE)), new Set(topicTokens(NEAR_VARIANT))).jaccard >= NEAR_DUP_JACCARD)
  assert.equal(isNearDuplicate(NEAR_RULE, NEAR_VARIANT), true)
  // 预分词（记忆写时对账 / 启动整理会缓存 token 集合）。
  assert.equal(isNearDuplicate(NEAR_RULE, NEAR_VARIANT, {
    leftTokens: new Set(topicTokens(NEAR_RULE)),
    rightTokens: new Set(topicTokens(NEAR_VARIANT)),
  }), true)
  // 数字守卫优先于相似度：主题词几乎全同、版本不同 → 不是近重复。
  assert.equal(isNearDuplicate('当前版本 0.43.3 已发布到 npm', '当前版本 0.43.4 已发布到 npm'), false)
  assert.equal(isNearDuplicate(NEAR_RULE, '完全无关的另一条规则'), false)
  // 阈值可注入（测试/未来分档用）。
  assert.equal(isNearDuplicate(NEAR_RULE, NEAR_VARIANT, { nearThreshold: 1 }), false)
})

test('exactDuplicateKey：NFKC + 小写 + 去标点空白（只用于比较，不参与持久化）', () => {
  assert.equal(exactDuplicateKey('派发要传 ACCESS：full'), exactDuplicateKey('派发要传 access full'))
  assert.equal(exactDuplicateKey('ＡＢＣ　１２３'), exactDuplicateKey('abc 123'))
  assert.equal(exactDuplicateKey('派发任务时优先用　worktree 隔离'), exactDuplicateKey('派发任务时优先用worktree隔离！'))
  assert.equal(exactDuplicateKey('——'), '', '纯标点得到空串，调用方应跳过全等比较')
})

test('assessDuplicate：exact 优先、near 取 Jaccard 最高一条、不命中与空候选返回 null', () => {
  interface PoolEntry {
    id: string
    rule: string
  }
  const pool: PoolEntry[] = [
    { id: 'p-1', rule: '派发任务时优先用 worktree 隔离' },
    { id: 'p-2', rule: NEAR_RULE },
    { id: 'p-3', rule: '完全无关的另一条规则' },
  ]
  const options = { getText: (entry: PoolEntry) => entry.rule, exactKeyOf: exactDuplicateKey }
  // L0：标点/空白差异仍是同一条（命中即返回，不再看近重复）。
  assert.deepEqual(assessDuplicate('派发任务时优先用 worktree 隔离！', pool, options), { level: 'exact', match: pool[0] })
  // L1：近重复取 Jaccard 最高的一条。
  assert.deepEqual(assessDuplicate(NEAR_VARIANT, pool, options), { level: 'near', match: pool[1] })
  // 不命中 / 空候选。
  assert.deepEqual(assessDuplicate('汇报时先给结论再给细节', pool, options), { level: null, match: null })
  assert.deepEqual(assessDuplicate('   ', pool, options), { level: null, match: null })
  // 不提供 exactKeyOf 时只判近重复（记忆侧靠 memoryHash 幂等，不用这个 L0）。
  const nearOnly = assessDuplicate(NEAR_VARIANT, pool, { getText: (entry: PoolEntry) => entry.rule })
  assert.equal(nearOnly.level, 'near')
  assert.ok(nearOnly.match !== null, 'near 命中必须带 match')
  assert.equal(nearOnly.match.id, 'p-2')
})

// 记忆与偏好共用的「事实文本判定」底座：分词 / 相似度 / 数字守卫 / 近重复 / 归一化全等键。
//
// 为什么单独成文件：`src/memory.ts`（记忆，SQLite 行）与 `src/preferences.js`（偏好，settings
// 单键 JSON）在写入侧都要判「这条是不是和已有的某条重复」。原先两边各写一份 `topicTokens`、
// 各写一份数字 token 守卫、近重复表达式（Jaccard ≥0.90 且数字全等）在仓里出现三遍——同一条口径
// 写三遍，调阈值/改守卫要改三处。这里只放**纯判定**：
//
//   判定共享 —— 什么算「完全重复 / 近重复 / 更正」；
//   动作分支 —— 命中之后是「拒写 + 回执」「自动软失效」还是「只提示」，由各自的域决定：
//     · 记忆（`reconcileOnWrite` / `maintainMemories`）：自动软失效（status=superseded / merged-dup，
//       可审计、可整理），近重复只要求同 kind；
//     · 偏好（`src/tools.ts` 的 memory_note 全局偏好分支）：**只拦截或提示**，不自动取代——
//       偏好是用户取向，误判代价高，覆盖与否由用户显式停用旧条决定。
//
// 不放进这里的（刻意的边界）：
//   - `memoryHash`（`src/memory.ts`）：记忆的**持久化幂等键**，公式已落库；把归一化口径改强会让
//     存量行匹配不上新写法，等于幂等失效。这里的 `exactDuplicateKey` 只用于**比较**，不参与存储。
//   - 更正取代阈值：记忆的 `supersedeRule` 是「同 kind + 共享词 ≥4 + Jaccard ≥0.25 就自动取代」；
//     偏好的 `findCorrectionTarget` 是「共享词 ≥3 只回执提示」。动作与门槛都不同，强行合并会把
//     「提示」变成「自动取代」——那是行为变化，不是复用。

/** 近重复阈值（标定见记忆 v2 计划 §2.1–§2.3：本机 887 行只读复算，采纳值下 0 误伤）。 */
export const NEAR_DUP_JACCARD = 0.9

/**
 * 主题词切分：CJK 二元组 + ASCII 词（长度 ≥2），**不截断**（检索用的 `memoryTokens` 只取前 12 个，
 * 长文本里真正有辨识度的词会被截在窗口外，主题相似度就算不出来）。
 */
export function topicTokens(value: unknown): string[] {
  const raw = String(value ?? '').toLowerCase()
  const tokens: string[] = []
  for (const run of raw.match(/[一-鿿]+/g) ?? []) {
    if (run.length <= 2) tokens.push(run)
    else for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2))
  }
  for (const word of raw.match(/[a-z0-9][a-z0-9_-]*/g) ?? []) {
    if (word.length >= 2) tokens.push(word)
  }
  return [...new Set(tokens)]
}

/** 两个 token 集合的共享词 + Jaccard（整理时预先 token 化，避免逐对重复分词）。 */
export function overlapOfTokenSets(
  leftTokens: ReadonlySet<string> | undefined,
  rightTokens: ReadonlySet<string> | undefined,
): { shared: number; jaccard: number } {
  // 调用方保证两侧都 token 化过（Map 里每条 row 都有）；缺值保持「抛错而不是静默算 0」。
  if (leftTokens === undefined || rightTokens === undefined) {
    throw new TypeError('overlapOfTokenSets: token sets required')
  }
  let shared = 0
  for (const token of leftTokens) if (rightTokens.has(token)) shared += 1
  const union = leftTokens.size + rightTokens.size - shared
  return { shared, jaccard: union === 0 ? 0 : shared / union }
}

/** 数字 token（版本号/计数/提交前缀里的数字段）：近似重复的守卫——数字不同就不是同一条结论。 */
export function numericTokensOf(value: unknown): Set<string> {
  return new Set(String(value ?? '').match(/\d+(?:\.\d+)*/g) ?? [])
}

/** 两条文本的数字 token 是否完全一致（0.35.1 与 0.35.2 不是同一条）。 */
export function sameNumericTokens(left: unknown, right: unknown): boolean {
  const a = numericTokensOf(left)
  const b = numericTokensOf(right)
  if (a.size !== b.size) return false
  for (const token of a) if (!b.has(token)) return false
  return true
}

/** 近重复判定的可选输入（已有 token 集合时传，避免逐对重复分词）。 */
export interface NearDuplicateOptions {
  leftTokens?: ReadonlySet<string>
  rightTokens?: ReadonlySet<string>
  nearThreshold?: number
}

/**
 * 近重复判定（唯一口径）：数字 token 完全一致 **且** 主题词 Jaccard ≥ `NEAR_DUP_JACCARD`。
 *
 * 调用方若已有 token 集合（记忆的写时对账/启动整理会缓存），用 `leftTokens` / `rightTokens` 传入，
 * 避免逐对重复分词；不传就现场分词。**只判「像不像」**，同 kind / 同项目这类前提过滤留在调用方。
 */
export function isNearDuplicate(
  leftText: unknown,
  rightText: unknown,
  { leftTokens, rightTokens, nearThreshold = NEAR_DUP_JACCARD }: NearDuplicateOptions = {},
): boolean {
  if (!sameNumericTokens(leftText, rightText)) return false
  const left = leftTokens ?? new Set(topicTokens(leftText))
  const right = rightTokens ?? new Set(topicTokens(rightText))
  return overlapOfTokenSets(left, right).jaccard >= nearThreshold
}

/**
 * 归一化全等键（偏好写入查重的 L0）：NFKC（全半角归一）+ 小写 + 去掉标点/空白。
 *
 * 只用于**比较**，不参与任何持久化键：记忆的幂等键是 `memoryHash`（公式已落库），两者不能互换。
 */
export function exactDuplicateKey(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 写入查重的选项：从池条目取文本；提供 `exactKeyOf` 才做归一化全等比较。 */
export interface DuplicateOptions<T> {
  getText?: (entry: T) => unknown
  exactKeyOf?: (text: string) => string
}

/** 写入查重结果：`level=null` 表示都不命中。 */
export interface DuplicateMatch<T> {
  level: 'exact' | 'near' | null
  match: T | null
}

/** 默认取文本：记忆行用 `text`（偏好侧会显式传 `getText` 取 `rule`）。 */
const defaultGetText = (entry: unknown): unknown =>
  (entry as { text?: unknown } | null | undefined)?.text

/**
 * 写入查重判定：给定候选文本与候选池，返回「完全重复 / 近重复」的最佳命中（**只判定，不决定动作**）。
 *
 * - 精确（`exactKeyOf` 提供时）：归一化键全等 → `{ level: 'exact', match }`，命中即返回；
 * - 近重复：数字 token 全等且 Jaccard ≥ `NEAR_DUP_JACCARD`，取 Jaccard 最高的一条 → `{ level: 'near', match }`；
 * - 都不命中 → `{ level: null, match: null }`。
 *
 * 偏好侧据此分支：exact → 覆盖同 id；near → 拒绝写入并回执候选；记忆侧不走这里（它需要
 * 「一次写入取代多个旧行」并要求同 kind 过滤，用的是 `isNearDuplicate` 逐对判定，见文件头注释）。
 */
export function assessDuplicate<T>(
  candidateText: unknown,
  pool: readonly T[] | null | undefined,
  { getText = defaultGetText, exactKeyOf }: DuplicateOptions<T> = {},
): DuplicateMatch<T> {
  const candidate = typeof candidateText === 'string' ? candidateText.trim() : ''
  const list = Array.isArray(pool) ? pool : []
  if (candidate === '') return { level: null, match: null }
  if (typeof exactKeyOf === 'function') {
    const key = exactKeyOf(candidate)
    if (key !== '') {
      for (const entry of list) {
        const entryText = getText(entry)
        if (typeof entryText === 'string' && entryText.trim() !== '' && exactKeyOf(entryText) === key) {
          return { level: 'exact', match: entry }
        }
      }
    }
  }
  const tokens = new Set(topicTokens(candidate))
  let best: T | null = null
  let bestJaccard = 0
  for (const entry of list) {
    const entryText = getText(entry)
    if (typeof entryText !== 'string' || entryText.trim() === '') continue
    if (!sameNumericTokens(candidate, entryText)) continue
    const { jaccard } = overlapOfTokenSets(tokens, new Set(topicTokens(entryText)))
    if (jaccard >= NEAR_DUP_JACCARD && jaccard > bestJaccard) {
      best = entry
      bestJaccard = jaccard
    }
  }
  return best === null ? { level: null, match: null } : { level: 'near', match: best }
}

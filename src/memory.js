// 跨项目记忆：task_report done 自动沉淀，协调者可用 context({ mode: 'history' }) / memory_note 读写。
// 存储是台账同库的 memories 表；检索用关键词（CJK 二元组 + ASCII 词）+ 项目过滤，
// 不依赖平台 sessionQuery，sessionQuery 只作为 context({ mode: 'history' }) 的补充来源。
//
// M1 记忆分层（2026-11-15）：
// - 日志层 task-log（旧版本写成 task-done）：任务完成记录，只归档，**永不注入 brief**；
// - 事实层 lesson / decision / preference / note：蒸馏后的原子事实，才允许注入 brief。
// 未知 kind 一律按日志层处理（白名单），避免新 kind 意外把长文本带进 brief。
//
// M2 记忆优化（2026-11-21，审计 §7 最小落地包）：
// - 检索质量门槛：多词查询要求命中 ≥2 个词或 score ≥2，通用词进停用词（不再「永远 3 条、20% 相关」）；
// - 分层配额：decision/preference 一次最多 2 条，其余槽位给 lesson/note；
// - 淘汰分层：只有日志层参与淘汰（单项目 task-log 留最新 200 条），事实层永不删；
// - 多键检索：normalizeProjectKeys 支持单键 / 多键数组 / 'all'（context history 的 project 参数）。
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const GLOBAL_PROJECT = 'global'
export const MAX_MEMORY_BLOCK = 1200
export const MAX_FACT_CHARS = 160
export const MAX_LOG_CHARS = 180
// L1 brief 精简：brief 只留短摘要，完整经验落在 $DSH_HOME/state/orchestrator/lessons/ 下的记忆文件。
export const MAX_LESSON_SUMMARY_CHARS = 64
export const LESSONS_DIRNAME = 'lessons'
export const TASK_LOG_KIND = 'task-log'
export const LESSON_KIND = 'lesson'
export const MEMORY_LAYERS = Object.freeze({ fact: 'fact', log: 'log' })
export const MEMORY_FACT_KINDS = Object.freeze([LESSON_KIND, 'decision', 'preference', 'note'])
const FACT_KIND_SET = new Set(MEMORY_FACT_KINDS)
const FACT_KIND_SQL = MEMORY_FACT_KINDS.map(() => '?').join(', ')
const KIND_LABELS = {
  [LESSON_KIND]: '经验',
  decision: '决策',
  preference: '偏好',
  note: '笔记',
  [TASK_LOG_KIND]: '日志',
}
// 淘汰分层（M2，2026-11-21，审计 §2.5 缺陷 1）：配额只作用于**日志层** task-log，事实层永不淘汰。
// 旧口径「单项目 300 条」把 fact 与 log 混在一起算；日志写入量是事实的 2–3 倍（实测 fact 9–29/天、
// log 21–58/天），项目一活跃就开始按 created_at 删 11-14 手记的 decision/note。
// 现在：fact（lesson/decision/preference/note）不参与淘汰；task-log 单项目 200 条（比旧的 300 更紧）。
// 旧的 300 因此不再保留：它和 200 的日志上限叠加时永远先被 200 触发，留着只会让「口径到底几条」继续含糊。
export const MAX_TASK_LOG_PER_PROJECT = 200
// 子会话写项目记忆的护栏（2026-11-21，用户方向：子会话执行任务时也读到项目背景，应该能沉淀项目经验）：
// - 只允许写**自己任务 target_dir** 那个项目（归属由执行层按台账判定，不认模型自由传的 project）；
// - 单任务最多 3 条（硬护栏，不是提示词约束：到上限直接拒绝写入）；
// - 行上记 `source='worker'` + taskId/sessionId，便于审计与排查（协调者写入 source 为 NULL）。
export const MEMORY_SOURCE_WORKER = 'worker'
export const MAX_WORKER_MEMORIES_PER_TASK = 3

// ---- 记忆生命周期（遗忘与整理，v2 计划 §1–§5）--------------------------------
// 事实层从「只增不减」补上「遗忘 + 整理」：软失效状态 + 状态事实短 TTL + 写时对账 + 启动一轮确定性整理。
//   - 只软失效、不删行（全仓唯一的物理删是 memory_note({action:'forget', hard:true, confirm:true})）；
//   - 只有「状态/快照」类事实设 expires_at（默认 7 天，memoryStateTtlDays=0 关闭）；
//   - 读侧、计数、整理、注入统一用 MEMORY_LIVE_SQL：默认只看 active 且未过期，审计视图显式看失效条。
export const MEMORY_STATUS_ACTIVE = 'active'
export const MEMORY_STATUS_SUPERSEDED = 'superseded'
export const MEMORY_STATUS_ARCHIVED = 'archived'
/**
 * 唯一的「有效记忆」SQL 判据（参数：now）。读侧、计数、整理、注入都必须用它，
 * 避免有的路径只看 status、有的路径又看 expires_at，导致过期行被当成 active 误伤有用记忆。
 */
export const MEMORY_LIVE_SQL = "status = 'active' AND (expires_at IS NULL OR expires_at > ?)"
/** 状态事实默认 TTL：7 天（配置键 memoryStateTtlDays，0 = 关闭）。 */
export const DEFAULT_STATE_TTL_DAYS = 7
export const MAX_STATE_TTL_DAYS = 365
/**
 * 取代阈值（标定见 v2 计划 §2.1–§2.3：本机 887 行只读复算，采纳值下 0 误伤）：
 * - 状态取代：同项目 + 双方状态事实 + 共享主题词 ≥4 且 Jaccard ≥0.20；
 * - 更正取代：同项目 + 同 kind + 新条带更正标记 + 共享词 ≥4 且 Jaccard ≥0.25
 *   （降到 0.12 会把 16 对无关结论标成失效——那是「不同结论只是共用泛词」）；
 * - 近似重复：同 kind + Jaccard ≥0.90 且数字 token 完全一致（否则 0.35.1/0.35.2 会被并掉）。
 */
export const STATE_SUPERSEDE_SHARED = 4
export const STATE_SUPERSEDE_JACCARD = 0.2
export const MARKER_SUPERSEDE_SHARED = 4
export const MARKER_SUPERSEDE_JACCARD = 0.25
export const NEAR_DUP_JACCARD = 0.9
/** 写时对账候选窗：同项目最近 200 条 live 事实（每次写最多比较 200 行）。 */
const SUPERSEDE_WINDOW = 200
const DAY_MS = 86_400_000
const INVALID_REASON_LABEL = Object.freeze({
  superseded: '已失效·被取代',
  'merged-dup': '已失效·重复合并',
  forgot: '已遗忘',
})
/** 更正标记：新条带这些词时，可取代同 kind 的旧事实（只软失效，不删行）。 */
export const FACT_CORRECTION_MARKER = /(更正|修正|纠正|推翻|不再用|不再|作废|取代|改为|废弃|取消)/
/**
 * 状态事实判定（只判「现状断言」，不判「提到版本」）：必须同时有状态词与版本/提交/发行锚点，
 * 并排除过程类文本（配方/步骤/实测：…）。本机标定：命中 19 条 / 88 次引用，7 天 TTL 首启过期 9 条。
 */
export const STATE_FACT_PATTERN = /(?:当前版本|当前状态|现状|最新版本|最新状态|工作区索引快照|索引快照|已(?:完整|正式|确认)?(?:发布|发版|上线)|(?:完成|成功)并?(?:发布|发版))/i
export const STATE_ANCHOR_PATTERN = /(?:v?\d+\.\d+\.\d+|\brc\.\d+\b|\b[0-9a-f]{7,40}\b|\bHEAD\b|dist-?tags?|npm latest)/i
const STATE_HEAD_PATTERN = /^(?:结论[:：]\s*|事实更正[:：]\s*|实测确认[:：]\s*)?(?:当前|目前|现状|最新|工作区索引快照|索引快照|\bHEAD\b|\bnpm latest\b|dist-?tags?\b)/i
const NOT_STATE_PATTERN = /(配方|步骤|做法|流程|清单|脚本|命令|方法|技巧|实测[:：])/

/** 是否「状态/快照」类事实（版本、发布状态、workspace 快照、当前 stable…）。 */
export function isStateFact(text) {
  const value = String(text ?? '')
  if (!STATE_ANCHOR_PATTERN.test(value)) return false
  if (!STATE_HEAD_PATTERN.test(value) && !STATE_FACT_PATTERN.test(value)) return false
  return !NOT_STATE_PATTERN.test(value)
}

/**
 * 主题词切分：CJK 二元组 + ASCII 词（长度 ≥2），**不截断**（检索用的 memoryTokens 只取前 12 个，
 * 长文本里真正有辨识度的词会被截在窗口外，主题相似度就算不出来）。
 */
export function topicTokens(value) {
  const raw = String(value ?? '').toLowerCase()
  const tokens = []
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length <= 2) tokens.push(run)
    else for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2))
  }
  for (const word of raw.match(/[a-z0-9][a-z0-9_-]*/g) ?? []) {
    if (word.length >= 2) tokens.push(word)
  }
  return [...new Set(tokens)]
}

/** 两个 token 集合的共享词 + Jaccard（整理时预先 token 化，避免逐对重复分词）。 */
export function overlapOfTokenSets(leftTokens, rightTokens) {
  let shared = 0
  for (const token of leftTokens) if (rightTokens.has(token)) shared += 1
  const union = leftTokens.size + rightTokens.size - shared
  return { shared, jaccard: union === 0 ? 0 : shared / union }
}

const isStateRow = row => row?.state === true || isStateFact(row?.text ?? '')

/**
 * 取代判定（写时对账与启动整理共用）：
 *   - `state`：新状态事实取代更旧的同项目状态事实；
 *   - `marker`：带更正标记的新事实取代同 kind 旧事实。
 * 只返回命中的规则名，不写库；近似重复由调用方用数字守卫单独兜底。
 */
export function supersedeRule(newer, older, { shared, jaccard }) {
  if (isStateRow(newer) && isStateRow(older)
    && shared >= STATE_SUPERSEDE_SHARED && jaccard >= STATE_SUPERSEDE_JACCARD) return 'state'
  if (FACT_CORRECTION_MARKER.test(String(newer?.text ?? '')) && older?.kind === newer?.kind
    && shared >= MARKER_SUPERSEDE_SHARED && jaccard >= MARKER_SUPERSEDE_JACCARD) return 'marker'
  return undefined
}

/** 数字 token（版本号/计数/提交前缀里的数字段）：近似重复合并的守卫——数字不同就不是同一结论。 */
const numericTokensOf = value => new Set(String(value ?? '').match(/\d+(?:\.\d+)*/g) ?? [])
const sameNumericTokens = (left, right) => {
  const a = numericTokensOf(left)
  const b = numericTokensOf(right)
  if (a.size !== b.size) return false
  for (const token of a) if (!b.has(token)) return false
  return true
}

/** 归一化 TTL：非法值回落默认，越界夹到 0–365（0 = 关闭过期）。 */
export function normalizeStateTtlDays(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_STATE_TTL_DAYS
  return Math.min(MAX_STATE_TTL_DAYS, Math.max(0, Math.floor(value)))
}

/**
 * 状态事实的过期时间：非状态事实 / TTL=0 都返回 null。
 * 写入、续期、复活与存量重算共用这一处，避免几套 TTL 口径漂移。
 */
export function stateExpiryAt(createdAt, isState, ttlDays = DEFAULT_STATE_TTL_DAYS) {
  if (isState !== true) return null
  const base = Number(createdAt)
  const days = normalizeStateTtlDays(ttlDays)
  return Number.isFinite(base) && days > 0 ? base + days * DAY_MS : null
}

/** 行的展示状态：superseded/archived 优先，其次按 expires_at 判过期（兼容原始行与检索映射行）。 */
export function memoryRowState(row, now = Date.now()) {
  const status = String(row?.status ?? MEMORY_STATUS_ACTIVE)
  if (status !== MEMORY_STATUS_ACTIVE) return status
  const expiresAt = Number(row?.expires_at ?? row?.expiresAt)
  return Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now ? 'expired' : MEMORY_STATUS_ACTIVE
}

const optionalTimestamp = value => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** 失效原因的中文标签（审计视图/遗忘回执共用）。 */
export function memoryInvalidLabel(reason) {
  return INVALID_REASON_LABEL[String(reason ?? '')] ?? '已失效'
}

const MAX_TOKENS = 12
// 通用词停用：这些词在几乎任何记忆里都出现，命中它们不构成「相关」（审计 §3.1：首条命中 token
// 重合度均值 20%，多数只共「任务/插件」这类词）。只加**不携带项目语义**的词，别把领域词误杀。
const STOP_TOKENS = new Set([
  '任务', '完成', '用户', '插件', '测试', '实现', '代码', '文件', '项目', '问题', '需要', '可以', '这个', '那个',
  'the', 'and', 'for', 'with', 'this', 'that', 'code', 'file', 'test', 'task', 'user', 'plugin', 'project',
])
// 最低命中（质量门槛，审计 §7 第 2 条）：查询词 ≥2 个时，一条记忆必须命中 ≥2 个词或分数 ≥2
// （分数 ≥2 = 带 kind 权重的 decision，或 2 次词频），把「永远 3 条、20% 相关」改成「少而准」。
// 单词查询沿用「命中即相关」（min = 1）：否则「查一个关键词什么也查不到」比现在还糟。
const MIN_QUERY_HITS = 2
// 分层配额：一个结果集里 decision/preference 最多占 2 条，剩余槽位优先给 lesson/note
// （避免「3 条决策、0 条经验」）。没有其它层可补时按分数补回——不为配额返回更少结果。
const DECISIONISH_QUOTA = 2
const DECISIONISH_KINDS = new Set(['decision', 'preference'])

/** 分层判定：只有事实层白名单注入 brief；task-log / task-done / 未知 kind 都是日志层。 */
export function memoryLayerOf(kind) {
  return FACT_KIND_SET.has(String(kind ?? '')) ? MEMORY_LAYERS.fact : MEMORY_LAYERS.log
}

export const isInjectableKind = kind => memoryLayerOf(kind) === MEMORY_LAYERS.fact

/** 展示用短标签：注入块和 context 检索结果都标出来源层。 */
export function memoryKindLabel(kind) {
  const key = String(kind ?? '')
  return KIND_LABELS[key] ?? (memoryLayerOf(key) === MEMORY_LAYERS.log ? '日志' : '记忆')
}

/** 项目键：规范化绝对路径；没有 target 时归 global。Windows 大小写不敏感。 */
export function projectKeyOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return GLOBAL_PROJECT
  try {
    const path = resolve(value)
    return process.platform === 'win32' ? path.toLowerCase() : path
  } catch {
    return GLOBAL_PROJECT
  }
}

const hashOf = value => createHash('sha256').update(String(value)).digest('hex')
// 调用方可能已经传了 global 常量，不能把它当相对目录解析成 `.../global`。
const normalizeKey = value => value === GLOBAL_PROJECT ? GLOBAL_PROJECT : projectKeyOf(value)
const clip = (value, max) => {
  const text = String(value ?? '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 去重用的 hash；迁移旧行时要按同一公式重算。 */
export function memoryHash(projectKey, kind, text) {
  return hashOf(`${normalizeKey(projectKey)}|${clip(kind, 40) || 'note'}|${String(text ?? '').trim()}`)
}

// ---- 写入即蒸馏 -------------------------------------------------------------
// 日志/verbatim 特征行：shell 提示符、引用原话、测试框架输出、时间戳、堆栈行、diff 头。
const NOISE_LINE = /^(?:[$>]|PS [A-Z]:|\[exit code|\[\d{4}-\d{2}-\d{2}|(?:✓|✔|PASS\b|FAIL\b|not ok \d+|ok \d+)|at [\w.$/\\-]+:\d+|\+\+\+ |--- |@@ )/
// 双字节 bullet / 序号前缀，蒸馏时剥掉，保留事实本体。
const BULLET = /^\s*(?:[-*•]|\d+[.)、]|[（(]\d+[)）])\s*/
const PATHISH = /^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/|\.{1,2}[\\/])/
const looksLikePathDump = piece => {
  if (PATHISH.test(piece)) return true
  if (/[\u4e00-\u9fff]/.test(piece)) return false
  // 纯 ASCII 且只是路径/文件名列表：不是事实，是产物清单。
  return /[\\/]/.test(piece) && /^[\w.\-\\/:~]+$/.test(piece)
}
// 经验/教训类标记：只有带这些词的分句才沉淀成可注入的 lesson。
const LESSON_MARKER = /(经验|教训|注意|避免|以后|今后|下次|结论|踩坑|坑|建议|原则|必须|不要|改用|改为|优先|推荐|根因|原因|定位|偏好|prefer|avoid|must|should|never|always)/i

/** 整块丢掉代码围栏（含围栏内内容），避免「围栏去掉、碎片留下」。 */
function stripFences(source) {
  const kept = []
  let inFence = false
  for (const line of source.split('\n')) {
    const fences = (line.match(/```/g) ?? []).length
    if (fences > 0) {
      if (fences % 2 === 1) inFence = !inFence
      continue
    }
    if (!inFence) kept.push(line)
  }
  return kept.join('\n')
}

/** 超长文本按句读边界截断，避免留下半句。 */
function clipAtBoundary(text, maxChars) {
  if (text.length <= maxChars) return text
  const head = text.slice(0, maxChars)
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf(';'), head.lastIndexOf('，'), head.lastIndexOf(', '))
  return cut >= Math.floor(maxChars * 0.6) ? head.slice(0, cut) : head
}

/** 清洗但不截断：保留完整事实文本，供状态判定/更正标记在截断前使用。 */
function cleanFactText(value) {
  const source = stripFences(String(value ?? '').replace(/\r\n?/g, '\n'))
  const kept = source.split('\n')
    .map(line => line.trim().replace(BULLET, ''))
    .filter(line => line !== '' && !NOISE_LINE.test(line) && !looksLikePathDump(line))
  return kept.join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * 清洗一段要写入的文本，并一并返回是否被截断：边界裁剪**不追加省略号**，
 * 所以「文本里没有省略号 ≠ 没被截断」，截断信号只能由写入侧记进 memories.truncated。
 * @returns {{ text: string, truncated: boolean }}
 */
export function distillFact(value, maxChars = MAX_FACT_CHARS) {
  const text = cleanFactText(value)
  return { text: clipAtBoundary(text, maxChars), truncated: text.length > maxChars }
}

/**
 * 清洗一段要写入的文本：去代码块、命令/日志行、引用原话，折叠空白，按层上限截断。
 * 保证存进 memories 的不是长日志或 verbatim。
 */
export function distillText(value, maxChars = MAX_FACT_CHARS) {
  return distillFact(value, maxChars).text
}

/**
 * 把一段回报文本蒸馏成原子事实：按句读/换行拆句，丢掉日志、verbatim、路径清单和超长分句，
 * 去重后最多返回 max 条。返回的每条都是可直接注入 brief 的短句。
 */
export function distillFacts(value, { max = 3, maxChars = MAX_FACT_CHARS } = {}) {
  const source = stripFences(String(value ?? '').replace(/\r\n?/g, '\n'))
  const facts = []
  const seen = new Set()
  for (const piece of source.split(/[。；;！!？?\n]+/)) {
    const fact = piece.replace(BULLET, '').replace(/\s+/g, ' ').trim().replace(/^[，,、：:\s]+|[，,、：:\s]+$/g, '')
    if (fact === '' || NOISE_LINE.test(fact)) continue
    if (fact.length < 4 || fact.length > maxChars) continue // 超长分句 = 长日志/verbatim，整条丢弃
    if (fact.startsWith('任务「') || fact.startsWith('完成：')) continue // 完成任务记录属于日志层，不是经验
    if (looksLikePathDump(fact)) continue
    const key = fact.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    facts.push(fact)
    if (facts.length >= max) break
  }
  return facts
}

/** 从 done 摘要里抽可注入的经验：只保留带经验/教训标记的原子事实。 */
export function distillLessons(value, { max = 2 } = {}) {
  return distillFacts(value, { max: max * 2 })
    .filter(fact => LESSON_MARKER.test(fact))
    .slice(0, max)
}

/** task-log 行：一行完成任务记录，不拼产物清单、不贴 verbatim；总长受 MAX_LOG_CHARS 约束。 */
export function taskLogText(title, summary) {
  const label = `任务「${String(title ?? '').trim()}」完成`
  const clean = distillText(summary, Math.max(40, MAX_LOG_CHARS - label.length - 1))
  if (clean === '') return label
  return clean.startsWith('任务「') ? clean : `${label}：${clean}`
}
const escapeLike = value => String(value).replace(/[\\%_]/g, match => `\\${match}`)
const countOf = (text, term) => {
  if (term === '') return 0
  let count = 0
  let index = text.indexOf(term)
  while (index !== -1) {
    count += 1
    index = text.indexOf(term, index + term.length)
  }
  return count
}

/** 查询词切分：CJK 用二元组提高召回，ASCII 用长度 >=2 的词。 */
export function memoryTokens(query) {
  const raw = String(query ?? '').toLowerCase()
  const tokens = []
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length <= 2) tokens.push(run)
    else for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2))
  }
  for (const word of raw.match(/[a-z0-9][a-z0-9_-]*/g) ?? []) {
    if (word.length >= 2) tokens.push(word)
  }
  return [...new Set(tokens)]
    .filter(token => token !== '' && !STOP_TOKENS.has(token))
    .slice(0, MAX_TOKENS)
}

/** 统一软失效写入：只改 status/superseded_by/invalid_reason，不删行；对账、整理、遗忘共用。 */
function invalidateRow(db, id, { status, reason, supersededBy = null }) {
  try {
    return Number(db.prepare(`UPDATE memories SET status = ?, superseded_by = ?, invalid_reason = ?
        WHERE id = ? AND status = ?`)
      .run(status, supersededBy, reason, id, MEMORY_STATUS_ACTIVE).changes) > 0
  } catch {
    return null
  }
}

/** 统一写回执：普通写入、复活、续期、重复/被取代都走同一形状，工具层不必逐分支猜字段。 */
const memoryWriteResult = ({
  outcome = 'written', id, projectKey, kind, text, createdAt, confirmedAt, state, expiresAt, truncated,
  superseded = [], ...flags
}) => ({
  outcome,
  id,
  projectKey,
  kind,
  text,
  createdAt: Number(createdAt),
  confirmedAt: Number(confirmedAt ?? createdAt),
  state: state === true,
  expiresAt: expiresAt ?? null,
  truncated: truncated === true || truncated === 1,
  superseded,
  ...flags,
})

/**
 * hash 已存在时的复用策略（同文重写）：
 *   - archived → 复活原行（遗忘是软删，重新声明同一句 = 恢复）；
 *   - active 且已过期 → 按当前 TTL 续期原行（不新增、不改 created_at）；
 *   - active 未过期 → duplicate；
 *   - superseded → 保持失效并回执 superseded（不静默回滚已被取代的结论）。
 * 复活/续期**不改** source/source_task_id：worker 名额仍按原来的任务计（v2 计划 §9 的已知偏差）。
 */
function reuseMemoryOnConflict(db, {
  hash, projectKey, kind, text, layer, state, expiresAt, stateTtlDays, now, truncated,
}) {
  try {
    const existing = db.prepare(`SELECT id, project_key, kind, text, status, created_at, expires_at,
        last_confirmed_at, superseded_by FROM memories WHERE hash = ?`).get(hash)
    if (existing === undefined) return undefined
    const base = {
      id: existing.id,
      projectKey: existing.project_key,
      kind: existing.kind,
      text: existing.text,
      createdAt: existing.created_at,
      state,
      truncated,
    }
    if (existing.status === MEMORY_STATUS_ARCHIVED) {
      db.prepare(`UPDATE memories SET status = ?, invalid_reason = NULL, superseded_by = NULL,
          expires_at = ?, truncated = ?, last_confirmed_at = ? WHERE id = ?`)
        .run(MEMORY_STATUS_ACTIVE, expiresAt, truncated ? 1 : 0, now, existing.id)
      let superseded = []
      if (layer === MEMORY_LAYERS.fact) {
        try {
          superseded = reconcileOnWrite(db, { id: existing.id, projectKey, kind, text, state, createdAt: now })
        } catch { /* 复活成功但没对账也比失败好 */ }
      }
      return memoryWriteResult({
        outcome: 'revived', ...base, confirmedAt: now, expiresAt, superseded, revived: true,
      })
    }
    if (existing.status === MEMORY_STATUS_ACTIVE
      && existing.expires_at !== null && Number(existing.expires_at) <= now) {
      const renewedExpiresAt = stateExpiryAt(now, state, stateTtlDays)
      db.prepare(`UPDATE memories SET expires_at = ?, truncated = ?, last_confirmed_at = ?
          WHERE id = ? AND status = ?`)
        .run(renewedExpiresAt, truncated ? 1 : 0, now, existing.id, MEMORY_STATUS_ACTIVE)
      let superseded = []
      if (layer === MEMORY_LAYERS.fact) {
        try {
          superseded = reconcileOnWrite(db, { id: existing.id, projectKey, kind, text, state, createdAt: now })
        } catch { /* 续期成功但没对账也比失败好 */ }
      }
      return memoryWriteResult({
        outcome: 'renewed', ...base, confirmedAt: now, expiresAt: renewedExpiresAt, superseded, renewed: true,
      })
    }
    if (existing.status === MEMORY_STATUS_ACTIVE) {
      return memoryWriteResult({
        outcome: 'duplicate', ...base,
        confirmedAt: existing.last_confirmed_at ?? existing.created_at, duplicate: true,
      })
    }
    if (existing.status === MEMORY_STATUS_SUPERSEDED) {
      return memoryWriteResult({
        outcome: 'superseded', ...base,
        confirmedAt: existing.last_confirmed_at ?? existing.created_at,
        duplicate: true, supersededBy: existing.superseded_by ?? null,
      })
    }
    return { outcome: 'unknown' }
  } catch {
    return { outcome: 'unknown' }
  }
}

/**
 * 写一条记忆；同 project+kind+text 的 hash 幂等。
 * `source` 记写入方（worker / null=协调者），与 sourceTaskId/sourceSessionId 一起构成审计字段。
 * `stateTtlDays` 来自配置（默认 7，0 = 关闭状态事实过期）；只对状态事实生效。
 * 事实层写入成功后立刻做一次**写时对账**（取代更旧的同主题状态事实 / 带更正标记的旧事实），
 * 只改 status 相关列、不删行；返回 `superseded` 供 memory_note 回执与日志。
 * @returns {object} 至少带 `outcome`：written / revived / renewed / duplicate / superseded / empty / unknown。
 */
export function addMemory(db, {
  projectKey = GLOBAL_PROJECT,
  kind = 'note',
  text,
  sourceTaskId = null,
  sourceSessionId = null,
  source = null,
  stateTtlDays = DEFAULT_STATE_TTL_DAYS,
  now = Date.now(),
} = {}) {
  const key = normalizeKey(projectKey)
  const normalizedKind = clip(kind, 40) || 'note'
  // 写入即蒸馏：按层给上限——日志层一行记录，事实层一条原子事实；两者都不收长日志/verbatim。
  const layer = memoryLayerOf(normalizedKind)
  const cap = layer === MEMORY_LAYERS.log ? MAX_LOG_CHARS : MAX_FACT_CHARS
  // 先清洗完整文本、再做状态/更正判定：截断后再判定会把 160 字之后的版本锚点/更正标记丢掉。
  const cleaned = cleanFactText(text)
  const clipped = clipAtBoundary(cleaned, cap)
  if (clipped === '') return { outcome: 'empty' }
  const truncated = cleaned.length > cap
  const id = `m-${randomUUID().slice(0, 8)}`
  const hash = memoryHash(key, normalizedKind, clipped)
  // 状态/快照类事实给短 TTL；日志层与非状态事实永不设 expires_at。
  const state = layer === MEMORY_LAYERS.fact && isStateFact(cleaned)
  const expiresAt = stateExpiryAt(now, state, stateTtlDays)
  const result = db.prepare(`INSERT INTO memories
    (id, project_key, kind, text, source_task_id, source_session_id, source, hash, created_at,
     status, expires_at, truncated, last_confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hash) DO NOTHING`)
    .run(id, key, normalizedKind, clipped, sourceTaskId ?? null, sourceSessionId ?? null, source ?? null, hash, now,
      MEMORY_STATUS_ACTIVE, expiresAt, truncated ? 1 : 0, now)
  if (Number(result.changes) === 0) {
    return reuseMemoryOnConflict(db, {
      hash, projectKey: key, kind: normalizedKind, text: clipped, layer, state, expiresAt,
      stateTtlDays, now, truncated,
    })
  }
  // 写时对账：事实层才参与（日志层是档案，不做取代）。
  let superseded = []
  if (layer === MEMORY_LAYERS.fact) {
    try {
      superseded = reconcileOnWrite(db, { id, projectKey: key, kind: normalizedKind, text: clipped, state, createdAt: now })
    } catch { /* 对账失败不能回滚已写入的事实：宁可留着两条，也不能丢新写入 */ }
  }
  // 淘汰分层：只有日志层（task-log / 旧 task-done / 未知 kind）参与淘汰，单项目留最新的 200 条；
  // 事实层一条都不删——手记的 decision/note 比自动日志珍贵，不能因为写日志多就被挤掉。
  if (layer === MEMORY_LAYERS.log) {
    try {
      db.prepare(`DELETE FROM memories WHERE id IN (
        SELECT id FROM memories WHERE project_key = ?
          AND kind NOT IN (${FACT_KIND_SQL})
        ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )`).run(key, ...MEMORY_FACT_KINDS, MAX_TASK_LOG_PER_PROJECT)
    } catch { /* 清理失败不影响写入 */ }
  }
  return memoryWriteResult({
    outcome: 'written', id, projectKey: key, kind: normalizedKind, text: clipped,
    createdAt: now, confirmedAt: now, state, expiresAt, truncated, superseded,
  })
}

/**
 * 写时对账：把同项目里被新事实取代的旧行标成 superseded。
 * 规则（顺序即优先级）：
 *   1) 状态取代：双方都是状态事实 + 共享词 ≥4 且 Jaccard ≥0.20 → 新状态快照取代更旧的同主题状态快照；
 *   2) 更正取代：新条带 FACT_CORRECTION_MARKER + 同 kind + 共享词 ≥4 且 Jaccard ≥0.25；
 *   3) 近似重复：同 kind + Jaccard ≥0.90 + 数字 token 完全一致（否则 0.35.1/0.35.2 会被并掉）。
 * 只取代 `created_at` 不晚于新行的 live 行；命中多个就都取代（一次状态写入可以清掉整条发布链）。
 * @returns {string[]} 被取代的行 id
 */
function reconcileOnWrite(db, { id, projectKey, kind, text, state, createdAt }) {
  const candidates = db.prepare(`SELECT id, kind, text, created_at FROM memories
    WHERE project_key = ? AND ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})
    ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(projectKey, createdAt, ...MEMORY_FACT_KINDS, SUPERSEDE_WINDOW)
    .filter(row => row.id !== id)
  if (candidates.length === 0) return []
  const tokens = new Set(topicTokens(text))
  const newer = { kind, text, state }
  const decisions = []
  for (const row of candidates) {
    if (Number(row.created_at) > createdAt) continue
    const { shared, jaccard } = overlapOfTokenSets(tokens, new Set(topicTokens(row.text)))
    // 三组规则共用同一道共享词闸门（与计划 §3.2 一致）。
    if (shared < STATE_SUPERSEDE_SHARED) continue
    const reason = supersedeRule(newer, row, { shared, jaccard }) !== undefined
      ? 'superseded'
      : (row.kind === kind && jaccard >= NEAR_DUP_JACCARD && sameNumericTokens(text, row.text) ? 'merged-dup' : undefined)
    if (reason !== undefined) decisions.push({ id: row.id, reason })
  }
  if (decisions.length === 0) return []
  const applied = []
  for (const decision of decisions) {
    if (invalidateRow(db, decision.id, {
      status: MEMORY_STATUS_SUPERSEDED, reason: decision.reason, supersededBy: id,
    }) === true) applied.push(decision.id)
  }
  return applied
}

/**
 * 项目键归一（P0-b）：`'all'`（或数组里含 'all'）→ `null`，表示「不按项目过滤」；
 * 字符串/数组 → 去重后的键列表（自动补 `global`，与旧行为一致：项目检索总能召回跨项目记忆）。
 */
export function normalizeProjectKeys(value) {
  const raw = Array.isArray(value) ? value : [value]
  const keys = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '') continue
    if (text.toLowerCase() === 'all') return null
    const key = normalizeKey(text)
    if (!keys.includes(key)) keys.push(key)
  }
  if (keys.length === 0) return [GLOBAL_PROJECT]
  if (!keys.includes(GLOBAL_PROJECT)) keys.push(GLOBAL_PROJECT)
  return keys
}

/**
 * 分层配额：decision/preference 优先占满 `decisionQuota` 个槽位，其余槽位按分数留给 lesson/note。
 * 所有候选都是 decision/preference 时按分数补回（不为多样性少返回结果）。
 */
function pickLayered(scored, cap, { decisionQuota = DECISIONISH_QUOTA } = {}) {
  const picked = []
  const deferred = []
  let decisionish = 0
  for (const item of scored) {
    if (picked.length >= cap) break
    if (DECISIONISH_KINDS.has(item.row.kind)) {
      if (decisionish >= decisionQuota) {
        deferred.push(item)
        continue
      }
      decisionish += 1
    }
    picked.push(item)
  }
  for (const item of deferred) {
    if (picked.length >= cap) break
    picked.push(item)
  }
  return picked
}

/**
 * 按项目 + 关键词检索；无关键词时返回最近记忆。
 * kinds 可限定分层（brief 注入只取事实层）；不传则各层都查（context 检索要能翻日志）。
 * projectKey / projectKeys 支持单键、多键数组与 `'all'`（P0-b：多键合并后统一按分数截 limit）。
 * 结果过质量门槛（最低命中 / 停用词）与分层配额后，按分数、时间排序，并更新 last_used/use_count。
 *
 * 记忆生命周期：默认只返回 `status='active'` 且未过期（MEMORY_LIVE_SQL）的行。
 * 审计视图用两个**独立**查询（各自窗口，互不占位）：
 *   - `invalidOnly:true`：只查已失效/已过期行（`context` 的【已失效/过期记忆】块）；
 *   - `includeInvalid:true`：两种都返回（active 在前），给需要「一次看全」的调用方。
 */
export function searchMemories(db, {
  projectKey = GLOBAL_PROJECT, projectKeys, query = '', limit = 5, kinds,
  includeInvalid = false, invalidOnly = false,
} = {}) {
  // 注意别用 `projectKeys ?? projectKey`：`'all'` 归一成 null（不过滤），null 会被 ?? 吃掉又变回单键。
  const keys = projectKeys === undefined ? normalizeProjectKeys(projectKey) : normalizeProjectKeys(projectKeys)
  const cap = Number.isFinite(limit) ? Math.min(10, Math.max(1, Math.floor(limit))) : 5
  const terms = memoryTokens(query)
  const kindList = Array.isArray(kinds) ? kinds.filter(item => typeof item === 'string' && item !== '') : []
  const kindSql = kindList.length > 0 ? ` AND kind IN (${kindList.map(() => '?').join(', ')})` : ''
  const kindArgs = kindList
  // keys === null（'all'）时不加项目过滤：跨项目检索，用来回答「哪个项目记过这件事」。
  const keySql = keys === null ? '' : ` AND project_key IN (${keys.map(() => '?').join(', ')})`
  const keyArgs = keys ?? []
  const now = Date.now()
  const invalidSql = " AND (status != 'active' OR (expires_at IS NOT NULL AND expires_at <= ?))"
  const liveSql = invalidOnly === true
    ? invalidSql
    : (includeInvalid === true ? '' : ` AND ${MEMORY_LIVE_SQL}`)
  const liveArgs = liveSql === '' ? [] : [now]
  // 多键合并时行数会成倍增加：取回窗口按键数放大，避免「按时间截断」把某个键的命中整个切掉。
  // 审计视图要多取一些失效行，否则「被隐藏的旧说法」永远排在窗口外。
  const window = includeInvalid === true || invalidOnly === true ? cap * 10 : cap * 6
  let rows
  if (terms.length === 0) {
    rows = db.prepare(`SELECT * FROM memories
      WHERE 1 = 1${keySql}${liveSql}${kindSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...keyArgs, ...liveArgs, ...kindArgs, window)
  } else {
    const where = terms.map(() => "lower(text) LIKE ? ESCAPE '\\'").join(' OR ')
    rows = db.prepare(`SELECT * FROM memories
      WHERE 1 = 1${keySql}${liveSql} AND (${where})${kindSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...keyArgs, ...liveArgs, ...terms.map(term => `%${escapeLike(term)}%`), ...kindArgs, window)
  }
  const scored = []
  for (const row of rows) {
    const text = row.text.toLowerCase()
    let score = 0
    let hits = 0
    for (const term of terms) {
      const count = countOf(text, term)
      if (count > 0) hits += 1
      score += count
    }
    if (row.kind === 'decision') score += 2
    if (row.kind === 'preference' || row.kind === LESSON_KIND) score += 1
    // 质量门槛：多词查询要命中 ≥2 个词（或分数 ≥2）；单词查询命中即算（min = 1）。
    if (terms.length > 0 && hits < Math.min(MIN_QUERY_HITS, terms.length) && score < 2) continue
    scored.push({ row, score })
  }
  scored.sort((left, right) => right.score - left.score || right.row.created_at - left.row.created_at)
  // 审计视图（invalidOnly）**不参与 pickLayered 的分层配额**（v2 §4.2 的 F1 要求）：
  // 失效块是「历史证据」，decision/preference 配额会把它压到 2 条，正好丢掉要复核的旧结论。
  // 这里按 created_at DESC 的稳定顺序直接截窗口；active 结果仍走配额（行为不变）。
  const picked = invalidOnly === true
    ? [...scored]
      .sort((left, right) => right.row.created_at - left.row.created_at)
      .slice(0, cap)
      .map(item => item.row)
    : pickLayered(scored, cap).map(item => item.row)
  // 审计视图：active 排前面（失效的是「历史证据」，不该抢 active 的位置）。
  if (includeInvalid === true) {
    picked.sort((left, right) => (memoryRowState(left, now) === MEMORY_STATUS_ACTIVE ? 0 : 1)
      - (memoryRowState(right, now) === MEMORY_STATUS_ACTIVE ? 0 : 1))
  }
  const bump = db.prepare('UPDATE memories SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
  for (const row of picked) {
    if (memoryRowState(row, now) !== MEMORY_STATUS_ACTIVE) continue
    try { bump.run(now, row.id) } catch { /* 检索不能因统计失败而失败 */ }
  }
  return picked.map(row => ({
    id: row.id,
    projectKey: row.project_key,
    kind: row.kind,
    text: row.text,
    sourceTaskId: row.source_task_id,
    sourceSessionId: row.source_session_id,
    source: row.source ?? null,
    createdAt: row.created_at,
    confirmedAt: optionalTimestamp(row.last_confirmed_at),
    useCount: row.use_count,
    status: row.status ?? MEMORY_STATUS_ACTIVE,
    expiresAt: optionalTimestamp(row.expires_at),
    supersededBy: row.superseded_by ?? null,
    invalidReason: row.invalid_reason ?? null,
    truncated: Number(row.truncated) === 1,
  }))
}

/**
 * 失效/过期记忆计数（`context({mode:'history'})` 的「隐藏了几条」）：
 * 按项目范围统计，不按 query 过滤——否则同一个关键词的计数会随查询漂移。
 * 过期只数**仍 active** 的行（已取代/已归档的行单独计数，避免重复）。
 * @returns {{ superseded:number, archived:number, expired:number, total:number }}
 */
export function memoryHiddenCounts(db, { projectKeys, now = Date.now() } = {}) {
  const empty = { superseded: 0, archived: 0, expired: 0, total: 0 }
  try {
    const keys = projectKeys === undefined ? normalizeProjectKeys(GLOBAL_PROJECT) : normalizeProjectKeys(projectKeys)
    const keySql = keys === null ? '' : ` AND project_key IN (${keys.map(() => '?').join(', ')})`
    const keyArgs = keys ?? []
    const rows = db.prepare(`SELECT status,
        CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END AS expired,
        count(*) AS n
      FROM memories WHERE 1 = 1${keySql}
        AND (status != 'active' OR (expires_at IS NOT NULL AND expires_at <= ?))
      GROUP BY status, expired`).all(now, ...keyArgs, now)
    const counts = { ...empty }
    for (const row of rows) {
      const n = Number(row.n) || 0
      if (row.status === MEMORY_STATUS_SUPERSEDED) counts.superseded += n
      else if (row.status === MEMORY_STATUS_ARCHIVED) counts.archived += n
      else if (Number(row.expired) === 1) counts.expired += n
    }
    counts.total = counts.superseded + counts.archived + counts.expired
    return counts
  } catch {
    return empty
  }
}

/**
 * 单任务 worker 写入条数（护栏用）：按 `source='worker'` + `source_task_id` 统计。
 * 不用 hash 去重口径：重复写入本来就不落库，这里数的是「这个任务已经沉淀了几条」。
 */
export function countWorkerMemories(db, taskId) {
  const id = typeof taskId === 'string' ? taskId.trim() : ''
  if (id === '') return 0
  try {
    // 过期/失效的 worker 记忆不再占本任务 3 条名额：隐藏事实不该阻止新的有效沉淀。
    const row = db.prepare(`SELECT count(*) AS n FROM memories
      WHERE source = ? AND source_task_id = ? AND ${MEMORY_LIVE_SQL}`)
      .get(MEMORY_SOURCE_WORKER, id, Date.now())
    return Number(row?.n ?? 0)
  } catch {
    // 旧库还没补 source 列时按 0 处理：护栏不能把写入整个打死。
    return 0
  }
}

const dayOf = createdAt => {
  const date = new Date(createdAt)
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} `
}
/** 注入块用的短日期（MM-DD）：省预算，同时保留「哪天写的」。 */
const shortDayOf = createdAt => {
  const date = new Date(createdAt)
  return Number.isNaN(date.getTime())
    ? ''
    : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
const ageDaysOf = (createdAt, now = Date.now()) => {
  const time = new Date(createdAt).getTime()
  if (Number.isNaN(time)) return null
  return Math.max(0, Math.floor((now - time) / DAY_MS))
}
/** 年龄标注：今天 / N 天前（检索与注入都要让人看见「这条多旧」）。 */
export function memoryAgeLabel(createdAt, now = Date.now()) {
  const days = ageDaysOf(createdAt, now)
  if (days === null) return ''
  return days <= 0 ? '今天' : `${days} 天前`
}
/** 行标签：状态/快照类事实统一显示「现状」，其余沿用 kind 标签（日志层不参与状态判定）。 */
export function memoryLineLabel(row) {
  const isFact = memoryLayerOf(row?.kind) === MEMORY_LAYERS.fact
  return isFact && isStateFact(String(row?.text ?? '')) ? '现状' : memoryKindLabel(row?.kind)
}
const truncatedOf = row => Number(row?.truncated) === 1 || row?.truncated === true
const truncationSuffix = row => (truncatedOf(row) ? '（写入时截断）' : '')
/** 「用前核对」页脚：注入块与指针块都带一句（体积 ≈26 字，仍受 maxChars 约束）。 */
export const MEMORY_AGE_HINT = '（涉及版本/状态/进度的记忆可能已过时，用前先核对）'
const inlineMemoryLine = (row, now = Date.now()) => {
  const age = memoryAgeLabel(row.createdAt, now)
  return `- ${shortDayOf(row.createdAt)}${age === '' ? '' : `（${age}）`}[${memoryLineLabel(row)}] ${clip(row.text, 300)}${truncationSuffix(row)}`
}

/** 内联记忆块（context 的项目背景 / 降级路径用）：每条一行，总长受 maxChars 约束。 */
export function memoryBlockFromRows(rows, { maxChars = MAX_MEMORY_BLOCK, now = Date.now() } = {}) {
  const list = Array.isArray(rows) ? rows : []
  if (list.length === 0) return ''
  let block = `【历史经验】\n${list.map(row => inlineMemoryLine(row, now)).join('\n')}\n${MEMORY_AGE_HINT}`
  if (block.length > maxChars) block = `${block.slice(0, maxChars - 1)}…`
  return block
}

/**
 * brief 注入用的紧凑块；没有命中返回空串。
 * 只取事实层（lesson/decision/preference/note）：任务日志 task-log 不注入，避免 brief 被完成记录灌水。
 */
export function buildMemoryBlock(db, {
  projectKey = GLOBAL_PROJECT,
  query = '',
  limit = 3,
  maxChars = MAX_MEMORY_BLOCK,
  kinds = MEMORY_FACT_KINDS,
} = {}) {
  const injectable = (Array.isArray(kinds) ? kinds : MEMORY_FACT_KINDS).filter(isInjectableKind)
  if (injectable.length === 0) return ''
  let rows
  try {
    rows = searchMemories(db, { projectKey, query, limit, kinds: injectable })
  } catch {
    return ''
  }
  return memoryBlockFromRows(rows, { maxChars })
}

// ---- 经验文件（L1 brief 精简） -------------------------------------------------
// brief 里只放「短摘要 + 文件指针」，完整经验写进 $DSH_HOME/state/orchestrator/lessons/，
// 子会话用 worker 预设自带的 read 就能读全文，brief 不再背整块记忆。

/** 项目目录名（可读）+ 项目键短 hash（唯一），例如 dsh-orchestrator-1a2b3c4d.md。 */
const projectSlug = projectKey => {
  const key = normalizeKey(projectKey)
  if (key === GLOBAL_PROJECT) return 'global'
  const base = key.split(/[\\/]+/).filter(Boolean).pop() ?? ''
  const ascii = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return ascii === '' ? 'project' : ascii.slice(0, 32)
}

/** 记忆文件路径：同一项目始终落到同一个文件（每次派发覆盖为最新快照）。 */
export function lessonFilePath(stateDir, projectKey = GLOBAL_PROJECT) {
  const key = normalizeKey(projectKey)
  return join(resolve(String(stateDir)), LESSONS_DIRNAME, `${projectSlug(key)}-${hashOf(key).slice(0, 8)}.md`)
}

/** 记忆文件正文：markdown，含完整事实文本与来源，便于子会话直接 read。 */
export function renderLessonFile({ projectKey = GLOBAL_PROJECT, rows = [], now = Date.now() } = {}) {
  const key = normalizeKey(projectKey)
  const generated = new Date(now)
  const stamp = Number.isNaN(generated.getTime()) ? '' : generated.toISOString()
  const head = [
    `# 项目经验：${key === GLOBAL_PROJECT ? '全局（跨项目）' : key}`,
    '',
    '> 由 dsh-orchestrator 自动生成（台账 memories 事实层）。brief 里只给摘要和本文件路径，',
    '> 这里才是完整内容；要改记忆请用 memory_note / context({ mode: \'history\' })，手改会在下次派发时被覆盖。',
    ...(stamp === '' ? [] : [`> 生成时间：${stamp}`]),
    '',
  ]
  const list = Array.isArray(rows) ? rows : []
  const body = list.map((row, index) => {
    const meta = [
      `id：${row.id ?? '-'}`,
      row.sourceTaskId === null || row.sourceTaskId === undefined ? '' : `来源任务：${row.sourceTaskId}`,
      row.sourceSessionId === null || row.sourceSessionId === undefined ? '' : `来源会话：${row.sourceSessionId}`,
    ].filter(Boolean).join('｜')
    return [
      `## ${index + 1}. [${memoryLineLabel(row)}]${dayOf(row.createdAt).trim() === '' ? '' : ` ${dayOf(row.createdAt).trim()}`}`,
      '',
      `${String(row.text ?? '')}${truncationSuffix(row)}`,
      '',
      `- ${meta}`,
      '',
    ].join('\n')
  })
  return [...head, ...body].join('\n')
}

/** 写记忆文件；stateDir 缺失或写失败返回 undefined（调用方退回内联块）。 */
export function writeLessonFile({ stateDir, projectKey = GLOBAL_PROJECT, rows = [], now = Date.now() } = {}) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') return undefined
  if (!Array.isArray(rows) || rows.length === 0) return undefined
  try {
    mkdirSync(resolve(String(stateDir), LESSONS_DIRNAME), { recursive: true })
    const path = lessonFilePath(stateDir, projectKey)
    writeFileSync(path, renderLessonFile({ projectKey, rows, now }), 'utf8')
    return path
  } catch {
    return undefined
  }
}

/** brief 里的指针块：条数 + 每条一句短摘要 + 文件路径。路径行永不截断。 */
export function lessonPointerBlock(rows, path, { maxChars = MAX_MEMORY_BLOCK, now = Date.now() } = {}) {
  const list = Array.isArray(rows) ? rows : []
  if (list.length === 0 || typeof path !== 'string' || path.trim() === '') return ''
  const header = `【历史经验】${list.length} 条｜完整内容见经验文件（可 read 全文）`
  const pathLine = `完整经验：${path.trim()}`
  let lines = list.map(row => {
    const age = memoryAgeLabel(row.createdAt, now)
    return `- ${shortDayOf(row.createdAt)}${age === '' ? '' : `（${age}）`}[${memoryLineLabel(row)}] ${clip(row.text, MAX_LESSON_SUMMARY_CHARS)}`
  })
  const render = () => [header, ...lines, pathLine, MEMORY_AGE_HINT].join('\n')
  let block = render()
  // 超上限先丢摘要行，路径保留：拿不到摘要还能去文件里看，丢了路径就什么都看不到了。
  while (block.length > maxChars && lines.length > 0) {
    lines = lines.slice(0, -1)
    block = render()
  }
  return block
}

/**
 * brief 用的记忆块（L1）：完整经验写记忆文件，brief 只给短摘要 + 指针。
 * 降级（mode='inline'）：stateDir 缺失 / 写文件失败 / 无命中时退回旧的内联块或无块。
 * @returns {{ block: string, path?: string, count: number, mode: 'pointer'|'inline' }}
 */
export function buildLessonBlock(db, {
  stateDir,
  projectKey = GLOBAL_PROJECT,
  query = '',
  limit = 3,
  maxChars = MAX_MEMORY_BLOCK,
  kinds = MEMORY_FACT_KINDS,
  now = Date.now(),
} = {}) {
  const injectable = (Array.isArray(kinds) ? kinds : MEMORY_FACT_KINDS).filter(isInjectableKind)
  if (injectable.length === 0) return { block: '', count: 0, mode: 'inline' }
  let rows
  try {
    rows = searchMemories(db, { projectKey, query, limit, kinds: injectable })
  } catch {
    rows = []
  }
  if (rows.length === 0) return { block: '', count: 0, mode: 'inline' }
  const path = writeLessonFile({ stateDir, projectKey, rows, now })
  if (path === undefined) {
    return { block: memoryBlockFromRows(rows, { maxChars, now }), count: rows.length, mode: 'inline' }
  }
  return { block: lessonPointerBlock(rows, path, { maxChars, now }), path, count: rows.length, mode: 'pointer' }
}

// ---- 启动整理（无定时器、无 LLM） --------------------------------------------

/** 项目的 live 事实（排除已过期状态事实）：整理只用 id/kind/文本/时间。 */
function activeFactsOfProject(db, projectKey, now = Date.now()) {
  return db.prepare(`SELECT id, kind, text, created_at FROM memories
    WHERE project_key = ? AND ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})
    ORDER BY created_at DESC, rowid DESC`)
    .all(projectKey, now, ...MEMORY_FACT_KINDS)
}

function activeFactProjects(db, now = Date.now()) {
  return db.prepare(`SELECT DISTINCT project_key FROM memories
    WHERE ${MEMORY_LIVE_SQL} AND kind IN (${FACT_KIND_SQL})`)
    .all(now, ...MEMORY_FACT_KINDS)
    .map(row => row.project_key)
}

/**
 * 启动时一轮确定性整理（只在 index.js 启动时跑，无定时器、无 LLM）：
 *   - 状态取代 / 更正取代 / 近似重复（与写时对账共用 supersedeRule 与数字守卫）；
 *   - 过期只计数（读侧判定，不写 status）；
 * 幂等：只处理 live 行，第二轮写步必须为 0；只软失效、不删行、不碰经验文件。
 * @returns {{ supersededState:number, supersededMarker:number, mergedDup:number, supersededTotal:number,
 *   expired:number, durationMs:number }}
 */
export function maintainMemories(db, { now = Date.now(), log = () => {}, onWarn = () => {} } = {}) {
  const startedAt = Date.now()
  const counts = { supersededState: 0, supersededMarker: 0, mergedDup: 0, supersededTotal: 0, expired: 0 }
  if (db === undefined || db === null) return { ...counts, durationMs: 0 }

  try {
    for (const projectKey of activeFactProjects(db, now)) {
      const rows = activeFactsOfProject(db, projectKey, now)
      if (rows.length === 0) continue
      const tokensOf = new Map(rows.map(row => [row.id, new Set(topicTokens(row.text))]))
      const stateOf = new Map(rows.map(row => [row.id, isStateFact(row.text)]))
      const superseded = new Set()
      for (let index = 0; index < rows.length; index += 1) {
        const newer = rows[index]
        if (superseded.has(newer.id)) continue
        for (let olderIndex = index + 1; olderIndex < rows.length; olderIndex += 1) {
          const older = rows[olderIndex]
          if (superseded.has(older.id)) continue
          const overlap = overlapOfTokenSets(tokensOf.get(newer.id), tokensOf.get(older.id))
          if (overlap.shared < STATE_SUPERSEDE_SHARED) continue
          const rule = supersedeRule(
            { kind: newer.kind, text: newer.text, state: stateOf.get(newer.id) },
            { kind: older.kind, text: older.text, state: stateOf.get(older.id) },
            overlap,
          )
          const nearDup = rule === undefined
            && older.kind === newer.kind
            && overlap.jaccard >= NEAR_DUP_JACCARD
            && sameNumericTokens(newer.text, older.text)
          if (rule === undefined && !nearDup) continue
          const changed = invalidateRow(db, older.id, {
            status: MEMORY_STATUS_SUPERSEDED,
            reason: nearDup && rule === undefined ? 'merged-dup' : 'superseded',
            supersededBy: newer.id,
          })
          if (changed !== true) continue
          superseded.add(older.id)
          counts.supersededTotal += 1
          if (rule === 'state') counts.supersededState += 1
          else if (rule === 'marker') counts.supersededMarker += 1
          else counts.mergedDup += 1
        }
      }
    }
  } catch (error) {
    onWarn(`dsh-orchestrator: 记忆整理（取代）失败：${error?.message ?? error}`)
  }

  try {
    counts.expired = Number(db.prepare(`SELECT count(*) AS n FROM memories
      WHERE status = ? AND expires_at IS NOT NULL AND expires_at <= ? AND kind IN (${FACT_KIND_SQL})`)
      .get(MEMORY_STATUS_ACTIVE, now, ...MEMORY_FACT_KINDS).n ?? 0)
  } catch (error) {
    onWarn(`dsh-orchestrator: 记忆整理（过期统计）失败：${error?.message ?? error}`)
  }

  const durationMs = Date.now() - startedAt
  try {
    log('memory.maintenance', { detail: { ...counts, durationMs } })
  } catch { /* 日志失败不影响整理结果 */ }
  return { ...counts, durationMs }
}

/**
 * 存量回填 + 按当前配置重算（启动一次、可重复执行；v2 把两步合成一遍扫描）：
 *   1) 给缺最后确认时间的旧行补 `last_confirmed_at = created_at`；
 *   2) 按 `isStateFact(text)` 与当前 TTL 重算 active 行的 `expires_at`（同值不写 → 幂等；
 *      TTL 7→30 延长、→0 清空），基线取 `COALESCE(last_confirmed_at, created_at)`；
 *   3) 按文本长度近似回填 `truncated`（旧行写入时已被裁到 160 但没标记）。
 * 不删行、不改 text/created_at/use_count/hash，不碰 superseded/archived 行。
 * @returns {{ ttlDays:number, scanned:number, backfilled:number, changed:number, expired:number,
 *   truncated:number }}
 */
export function reconcileStateExpiry(db, { ttlDays = DEFAULT_STATE_TTL_DAYS, now = Date.now(), log = () => {} } = {}) {
  const days = normalizeStateTtlDays(ttlDays)
  const result = { ttlDays: days, scanned: 0, backfilled: 0, changed: 0, expired: 0, truncated: 0 }
  // 1) 回填写入/续期基线：没有它，改配置只能从 created_at 重算，会把「续期过」的行打回原形。
  try {
    result.backfilled = Math.max(0, Number(db.prepare(
      'UPDATE memories SET last_confirmed_at = created_at WHERE last_confirmed_at IS NULL',
    ).run().changes) || 0)
  } catch { /* 单步失败不影响其余步骤 */ }
  // 2) 按当前配置重算 active **事实层**行的 expires_at（同值不写，保证幂等）；
  //    日志层（task-log 等）永不参与 TTL：历史/异常写入留下的 expires_at 一律清掉。
  try {
    db.prepare(`UPDATE memories SET expires_at = NULL
      WHERE expires_at IS NOT NULL AND kind NOT IN (${FACT_KIND_SQL})`).run(...MEMORY_FACT_KINDS)
    const rows = db.prepare(`SELECT id, text, expires_at, COALESCE(last_confirmed_at, created_at) AS confirmed_at
      FROM memories WHERE status = ? AND kind IN (${FACT_KIND_SQL})`)
      .all(MEMORY_STATUS_ACTIVE, ...MEMORY_FACT_KINDS)
    const update = db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?')
    result.scanned = rows.length
    for (const row of rows) {
      const expiresAt = stateExpiryAt(row.confirmed_at, isStateFact(row.text), days)
      const current = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at)
      if (current !== expiresAt) {
        update.run(expiresAt, row.id)
        result.changed += 1
      }
      if (expiresAt !== null && expiresAt <= now) result.expired += 1
    }
  } catch { /* 单步失败不影响其余步骤 */ }
  // 3) 截断标记近似回填：旧行写入时已被裁到上限但没标记，事后无法从文本判断。
  try {
    result.truncated = Math.max(0, Number(db.prepare(
      'UPDATE memories SET truncated = 1 WHERE truncated = 0 AND length(text) >= ?',
    ).run(MAX_FACT_CHARS).changes) || 0)
  } catch { /* 单步失败不影响其余步骤 */ }
  try {
    log('memory.lifecycle.reconciled', { detail: { ...result } })
  } catch { /* 日志失败不影响结果 */ }
  return result
}

/**
 * 手工遗忘（`memory_note({ action: 'forget' })`）：默认**软删**
 * （status=archived + invalid_reason=forgot，可审计可恢复）；物理删除必须 `hard:true` 且 `confirm:true`。
 * 找不到 / 非法 id 不写库。
 * @returns {{ ok:boolean, reason?:string, hard:boolean, row?:object, already?:boolean, changes?:number }}
 */
export function forgetMemory(db, { id, reason = '', hard = false, confirm = false } = {}) {
  const target = typeof id === 'string' ? id.trim() : ''
  if (!/^m-[0-9a-z]{1,32}$/i.test(target)) return { ok: false, reason: 'invalid-id', hard: hard === true }
  let row
  try {
    row = db.prepare('SELECT * FROM memories WHERE id = ?').get(target)
  } catch {
    return { ok: false, reason: 'unavailable', hard: hard === true }
  }
  if (row === undefined) return { ok: false, reason: 'not-found', hard: hard === true }
  if (hard === true) {
    if (confirm !== true) return { ok: false, reason: 'confirm-required', hard: true, row }
    try {
      const changes = Number(db.prepare('DELETE FROM memories WHERE id = ?').run(target).changes)
      return { ok: changes > 0, reason: changes > 0 ? undefined : 'not-found', hard: true, row, changes }
    } catch {
      return { ok: false, reason: 'delete-failed', hard: true, row }
    }
  }
  const changed = invalidateRow(db, target, { status: MEMORY_STATUS_ARCHIVED, reason: 'forgot' })
  if (changed === null) return { ok: false, reason: 'unavailable', hard: false, row }
  return { ok: true, hard: false, row, already: changed === false }
}

/**
 * 迁移：早期版本把 done 摘要写成 kind='task-done'（属于日志层）。
 * 迁到 TASK_LOG_KIND 并按新公式重算 hash（hash 含 kind）；内容重复时删掉旧行，保证幂等。
 * @returns {number} 迁移条数
 */
export function migrateLegacyTaskDone(db) {
  const legacy = db.prepare("SELECT id, project_key, text FROM memories WHERE kind = 'task-done'").all()
  let migrated = 0
  for (const row of legacy) {
    try {
      db.prepare('UPDATE memories SET kind = ?, hash = ? WHERE id = ?')
        .run(TASK_LOG_KIND, memoryHash(row.project_key, TASK_LOG_KIND, row.text), row.id)
      migrated += 1
    } catch {
      // hash 冲突说明已有同内容 task-log：旧行是重复，直接删。
      try { db.prepare('DELETE FROM memories WHERE id = ?').run(row.id) } catch { /* 删不掉就保留旧行 */ }
    }
  }
  return migrated
}

/** 显式记一条（memory_note 工具）；kind 只做自由字符串截断；source 记写入方（worker / null）。 */
export function remember(db, {
  text, projectKey = GLOBAL_PROJECT, kind = 'note', sourceTaskId = null, sourceSessionId = null, source = null,
  stateTtlDays = DEFAULT_STATE_TTL_DAYS, now = Date.now(),
} = {}) {
  return addMemory(db, { text, projectKey, kind, sourceTaskId, sourceSessionId, source, stateTtlDays, now })
}

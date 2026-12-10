// 记忆的纯判定底座：常量、状态事实判定、取代规则、蒸馏、查询词切分、项目键与 hash。
// 不碰台账——写库/读库在 store.ts，注入渲染在 render.js / lessons.js，整理与遗忘在 maintenance.js。
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

// ── 记忆模型（跨项目存储） ────────────────────────────────────────────────────
// 分层是有限取值；kind 保留自由字符串（未知 kind 一律按日志层处理），事实层的白名单单独列出。
export type MemoryLayer = 'fact' | 'log'
export type MemoryFactKind = 'lesson' | 'decision' | 'preference' | 'note'
export type MemoryStatus = 'active' | 'superseded' | 'archived'
/** 行在读出时的展示状态：superseded/archived 之外还可能是「已过期」。 */
export type MemoryRowState = MemoryStatus | 'expired'
/** 写入来源：协调者写入为 null，子会话写入记为 worker（便于审计与名额统计）。 */
export type MemorySource = 'worker'
/** 取代规则：状态快照取代 / 更正标记取代。 */
export type SupersedeRule = 'state' | 'marker'

/** `memories` 表的一行（字段由 schema 保证，按列收窄）。 */
export interface MemoryRow {
  id: string
  project_key: string
  kind: string
  text: string
  status: string | null
  created_at: number
  last_confirmed_at: number | null
  expires_at: number | null
  superseded_by: string | null
  invalid_reason: string | null
  use_count: number
  source_task_id: string | null
  source_session_id: string | null
  source: string | null
  truncated: boolean
}

/** 检索结果里的一条记忆（对外的稳定形状，不再暴露原始列名）。 */
export interface MemoryEntry {
  id: string
  projectKey: string
  kind: string
  text: string
  sourceTaskId: string | null
  sourceSessionId: string | null
  source: string | null
  createdAt: number
  confirmedAt: number | null
  useCount: number
  status: MemoryStatus
  expiresAt: number | null
  supersededBy: string | null
  invalidReason: string | null
  truncated: boolean
}

/** `memoryRowState` 的入参：兼容原始行、检索映射行与调用方的宽松对象。 */
export interface MemoryStateRow {
  status?: unknown
  expires_at?: unknown
  expiresAt?: unknown
}

/** `memoryLineLabel` 的入参：只读 kind/text。 */
export interface MemoryLabelRow {
  kind?: unknown
  text?: unknown
}

/** 取代判定用的候选（新条与旧条同一形状）。 */
export interface MemoryCandidate {
  kind?: unknown
  text?: unknown
  state?: unknown
}

/** 蒸馏结果：清洗后的文本 + 写入时是否被截断。 */
export interface DistillResult {
  text: string
  truncated: boolean
}

export const GLOBAL_PROJECT = 'global'
export const MAX_MEMORY_BLOCK = 1200
export const MAX_FACT_CHARS = 160
export const MAX_LOG_CHARS = 180
// L1 brief 精简：brief 只留短摘要，完整经验落在 $DSH_HOME/state/orchestrator/lessons/ 下的记忆文件。
export const MAX_LESSON_SUMMARY_CHARS = 64
export const LESSONS_DIRNAME = 'lessons'
export const TASK_LOG_KIND = 'task-log'
export const LESSON_KIND = 'lesson'
export const MEMORY_LAYERS = Object.freeze({ fact: 'fact', log: 'log' } as const)
export const MEMORY_FACT_KINDS = Object.freeze([LESSON_KIND, 'decision', 'preference', 'note'] as const)
const FACT_KIND_SET: ReadonlySet<string> = new Set(MEMORY_FACT_KINDS)
export const FACT_KIND_SQL = MEMORY_FACT_KINDS.map(() => '?').join(', ')
const KIND_LABELS: Readonly<Record<string, string>> = {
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
 * - 近似重复：同 kind + 数字 token 完全一致 + Jaccard ≥0.90（口径单源在 `src/fact-text.js` 的
 *   `isNearDuplicate`；否则 0.35.1/0.35.2 会被并掉）。
 */
export const STATE_SUPERSEDE_SHARED = 4
export const STATE_SUPERSEDE_JACCARD = 0.2
export const MARKER_SUPERSEDE_SHARED = 4
export const MARKER_SUPERSEDE_JACCARD = 0.25
/** 写时对账候选窗：同项目最近 200 条 live 事实（每次写最多比较 200 行）。 */
export const SUPERSEDE_WINDOW = 200
export const DAY_MS = 86_400_000
const INVALID_REASON_LABEL: Readonly<Record<string, string>> = Object.freeze({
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
export function isStateFact(text: unknown): boolean {
  const value = String(text ?? '')
  if (!STATE_ANCHOR_PATTERN.test(value)) return false
  if (!STATE_HEAD_PATTERN.test(value) && !STATE_FACT_PATTERN.test(value)) return false
  return !NOT_STATE_PATTERN.test(value)
}

// 主题词切分 / 集合相似度 / 数字守卫 / 近重复判定：与偏好共用的纯判定底座在 `src/fact-text.js`
// （判定共享、动作分支——记忆命中后自动软失效，偏好只拦截/提示）。

const isStateRow = (row?: MemoryCandidate): boolean => row?.state === true || isStateFact(row?.text ?? '')

/**
 * 取代判定（写时对账与启动整理共用）：
 *   - `state`：新状态事实取代更旧的同项目状态事实；
 *   - `marker`：带更正标记的新事实取代同 kind 旧事实。
 * 只返回命中的规则名，不写库；近似重复由调用方用数字守卫单独兜底。
 */
export function supersedeRule(
  newer: MemoryCandidate,
  older: MemoryCandidate,
  { shared, jaccard }: { shared: number; jaccard: number },
): SupersedeRule | undefined {
  if (isStateRow(newer) && isStateRow(older)
    && shared >= STATE_SUPERSEDE_SHARED && jaccard >= STATE_SUPERSEDE_JACCARD) return 'state'
  if (FACT_CORRECTION_MARKER.test(String(newer?.text ?? '')) && older?.kind === newer?.kind
    && shared >= MARKER_SUPERSEDE_SHARED && jaccard >= MARKER_SUPERSEDE_JACCARD) return 'marker'
  return undefined
}

/** 归一化 TTL：非法值回落默认，越界夹到 0–365（0 = 关闭过期）。 */
export function normalizeStateTtlDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_STATE_TTL_DAYS
  return Math.min(MAX_STATE_TTL_DAYS, Math.max(0, Math.floor(value)))
}

/**
 * 状态事实的过期时间：非状态事实 / TTL=0 都返回 null。
 * 写入、续期、复活与存量重算共用这一处，避免几套 TTL 口径漂移。
 */
export function stateExpiryAt(createdAt: unknown, isState: boolean, ttlDays: number = DEFAULT_STATE_TTL_DAYS): number | null {
  if (isState !== true) return null
  const base = Number(createdAt)
  const days = normalizeStateTtlDays(ttlDays)
  return Number.isFinite(base) && days > 0 ? base + days * DAY_MS : null
}

/** 行的展示状态：superseded/archived 优先，其次按 expires_at 判过期（兼容原始行与检索映射行）。 */
export function memoryRowState(row: MemoryStateRow | undefined, now: number = Date.now()): MemoryRowState {
  const status = String(row?.status ?? MEMORY_STATUS_ACTIVE)
  if (status !== MEMORY_STATUS_ACTIVE) return status as MemoryRowState
  const expiresAt = Number(row?.expires_at ?? row?.expiresAt)
  return Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now ? 'expired' : MEMORY_STATUS_ACTIVE
}

export const optionalTimestamp = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** 失效原因的中文标签（审计视图/遗忘回执共用）。 */
export function memoryInvalidLabel(reason: unknown): string {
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
export const MIN_QUERY_HITS = 2
// 分层配额：一个结果集里 decision/preference 最多占 2 条，剩余槽位优先给 lesson/note
// （避免「3 条决策、0 条经验」）。没有其它层可补时按分数补回——不为配额返回更少结果。
export const DECISIONISH_QUOTA = 2
export const DECISIONISH_KINDS: ReadonlySet<string> = new Set(['decision', 'preference'])

/** 分层判定：只有事实层白名单注入 brief；task-log / task-done / 未知 kind 都是日志层。 */
export function memoryLayerOf(kind: unknown): MemoryLayer {
  return FACT_KIND_SET.has(String(kind ?? '')) ? MEMORY_LAYERS.fact : MEMORY_LAYERS.log
}

export const isInjectableKind = (kind: unknown): boolean => memoryLayerOf(kind) === MEMORY_LAYERS.fact

/** 展示用短标签：注入块和 context 检索结果都标出来源层。 */
export function memoryKindLabel(kind: unknown): string {
  const key = String(kind ?? '')
  return KIND_LABELS[key] ?? (memoryLayerOf(key) === MEMORY_LAYERS.log ? '日志' : '记忆')
}

/** 项目键：规范化绝对路径；没有 target 时归 global。Windows 大小写不敏感。 */
export function projectKeyOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return GLOBAL_PROJECT
  try {
    const path = resolve(value)
    return process.platform === 'win32' ? path.toLowerCase() : path
  } catch {
    return GLOBAL_PROJECT
  }
}

export const hashOf = (value: unknown): string => createHash('sha256').update(String(value)).digest('hex')
// 调用方可能已经传了 global 常量，不能把它当相对目录解析成 `.../global`。
export const normalizeKey = (value: unknown): string => value === GLOBAL_PROJECT ? GLOBAL_PROJECT : projectKeyOf(value)
export const clip = (value: unknown, max: number): string => {
  const text = String(value ?? '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 去重用的 hash；迁移旧行时要按同一公式重算。 */
export function memoryHash(projectKey: unknown, kind: unknown, text: unknown): string {
  return hashOf(`${normalizeKey(projectKey)}|${clip(kind, 40) || 'note'}|${String(text ?? '').trim()}`)
}

// ---- 写入即蒸馏 -------------------------------------------------------------
// 日志/verbatim 特征行：shell 提示符、引用原话、测试框架输出、时间戳、堆栈行、diff 头。
const NOISE_LINE = /^(?:[$>]|PS [A-Z]:|\[exit code|\[\d{4}-\d{2}-\d{2}|(?:✓|✔|PASS\b|FAIL\b|not ok \d+|ok \d+)|at [\w.$/\\-]+:\d+|\+\+\+ |--- |@@ )/
// 双字节 bullet / 序号前缀，蒸馏时剥掉，保留事实本体。
const BULLET = /^\s*(?:[-*•]|\d+[.)、]|[（(]\d+[)）])\s*/
const PATHISH = /^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/|\.{1,2}[\\/])/
const looksLikePathDump = (piece: string): boolean => {
  if (PATHISH.test(piece)) return true
  if (/[\u4e00-\u9fff]/.test(piece)) return false
  // 纯 ASCII 且只是路径/文件名列表：不是事实，是产物清单。
  return /[\\/]/.test(piece) && /^[\w.\-\\/:~]+$/.test(piece)
}
// 经验/教训类标记：只有带这些词的分句才沉淀成可注入的 lesson。
const LESSON_MARKER = /(经验|教训|注意|避免|以后|今后|下次|结论|踩坑|坑|建议|原则|必须|不要|改用|改为|优先|推荐|根因|原因|定位|偏好|prefer|avoid|must|should|never|always)/i

/** 整块丢掉代码围栏（含围栏内内容），避免「围栏去掉、碎片留下」。 */
function stripFences(source: string): string {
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
export function clipAtBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = text.slice(0, maxChars)
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf(';'), head.lastIndexOf('，'), head.lastIndexOf(', '))
  return cut >= Math.floor(maxChars * 0.6) ? head.slice(0, cut) : head
}

/** 清洗但不截断：保留完整事实文本，供状态判定/更正标记在截断前使用。 */
export function cleanFactText(value: unknown): string {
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
export function distillFact(value: unknown, maxChars: number = MAX_FACT_CHARS): DistillResult {
  const text = cleanFactText(value)
  return { text: clipAtBoundary(text, maxChars), truncated: text.length > maxChars }
}

/**
 * 清洗一段要写入的文本：去代码块、命令/日志行、引用原话，折叠空白，按层上限截断。
 * 保证存进 memories 的不是长日志或 verbatim。
 */
export function distillText(value: unknown, maxChars: number = MAX_FACT_CHARS): string {
  return distillFact(value, maxChars).text
}

/**
 * 把一段回报文本蒸馏成原子事实：按句读/换行拆句，丢掉日志、verbatim、路径清单和超长分句，
 * 去重后最多返回 max 条。返回的每条都是可直接注入 brief 的短句。
 */
export function distillFacts(value: unknown, { max = 3, maxChars = MAX_FACT_CHARS }: { max?: number; maxChars?: number } = {}): string[] {
  const source = stripFences(String(value ?? '').replace(/\r\n?/g, '\n'))
  const facts: string[] = []
  const seen = new Set<string>()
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
export function distillLessons(value: unknown, { max = 2 }: { max?: number } = {}): string[] {
  return distillFacts(value, { max: max * 2 })
    .filter(fact => LESSON_MARKER.test(fact))
    .slice(0, max)
}

/** task-log 行：一行完成任务记录，不拼产物清单、不贴 verbatim；总长受 MAX_LOG_CHARS 约束。 */
export function taskLogText(title: unknown, summary: unknown): string {
  const label = `任务「${String(title ?? '').trim()}」完成`
  const clean = distillText(summary, Math.max(40, MAX_LOG_CHARS - label.length - 1))
  if (clean === '') return label
  return clean.startsWith('任务「') ? clean : `${label}：${clean}`
}
export const escapeLike = (value: unknown): string => String(value).replace(/[\\%_]/g, match => `\\${match}`)
export const countOf = (text: string, term: string): number => {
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
export function memoryTokens(query: unknown): string[] {
  const raw = String(query ?? '').toLowerCase()
  const tokens: string[] = []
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

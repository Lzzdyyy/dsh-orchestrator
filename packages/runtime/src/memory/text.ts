// 记忆的纯判定底座：常量、memories 行形状、状态事实判定、取代规则、蒸馏、查询词切分、项目键与 hash。
// 不碰台账——写库/读库在 store.ts，注入渲染在 render.ts / lessons.ts，整理与遗忘在 maintenance.ts。
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { isNearDuplicate, overlapOfTokenSets, topicTokens } from '../../../kernel/src/fact-text.ts'
import { column, counter, flag, nullableText, number, text } from '../ledger/sql.ts'

// ── 记忆模型（跨项目存储） ────────────────────────────────────────────────────
// 分层是有限取值；kind 保留自由字符串（未知 kind 一律按日志层处理），事实层的白名单单独列出。
export const GLOBAL_PROJECT = 'global', MAX_MEMORY_BLOCK = 1200, MAX_FACT_CHARS = 160, MAX_LOG_CHARS = 180,
  // L1 brief 精简：brief 只留短摘要，完整经验落在 $DSH_HOME/state/orchestrator/lessons/ 下的记忆文件。
  MAX_LESSON_SUMMARY_CHARS = 64, LESSONS_DIRNAME = 'lessons', TASK_LOG_KIND = 'task-log', LESSON_KIND = 'lesson'
export const MEMORY_LAYERS = Object.freeze({ fact: 'fact', log: 'log' } as const)
export const MEMORY_FACT_KINDS = Object.freeze([LESSON_KIND, 'decision', 'preference', 'note'] as const)
export const FACT_KIND_SQL = MEMORY_FACT_KINDS.map(() => '?').join(', ')
const FACT_KIND_SET: ReadonlySet<string> = new Set(MEMORY_FACT_KINDS)
const KIND_LABELS: Readonly<Record<string, string>> = {
  [LESSON_KIND]: '经验', decision: '决策', preference: '偏好', note: '笔记', [TASK_LOG_KIND]: '日志',
}
// 淘汰分层（M2，2026-11-21，审计 §2.5 缺陷 1）：配额只作用于**日志层** task-log，事实层永不淘汰。
// 日志写入量是事实的 2–3 倍；旧的「单项目 300 条」按 created_at 混删，项目一活跃就开始删手记的 decision/note。
export const MAX_TASK_LOG_PER_PROJECT = 200
// 子会话写项目记忆的护栏（2026-11-21）：只允许写自己任务 target_dir 的项目；单任务最多 3 条；
// 行上记 `source='worker'` + taskId/sessionId，便于审计与排查（协调者写入 source 为 NULL）。
export const MEMORY_SOURCE_WORKER = 'worker', MAX_WORKER_MEMORIES_PER_TASK = 3

// ---- 记忆生命周期（遗忘与整理，v2 计划 §1–§5）--------------------------------
// 事实层从「只增不减」补上「遗忘 + 整理」：软失效状态 + 状态事实短 TTL + 写时对账 + 启动一轮确定性整理。
//   - 只软失效、不删行（全仓唯一的物理删是 memory_note({action:'forget', hard:true, confirm:true})）；
//   - 只有「状态/快照」类事实设 expires_at（默认 7 天，memoryStateTtlDays=0 关闭）；
//   - 读侧、计数、整理、注入统一用 MEMORY_LIVE_SQL：默认只看 active 且未过期，审计视图显式看失效条。
export const MEMORY_STATUS_ACTIVE = 'active', MEMORY_STATUS_SUPERSEDED = 'superseded', MEMORY_STATUS_ARCHIVED = 'archived'
/**
 * 唯一的「有效记忆」SQL 判据（参数：now）。读侧、计数、整理、注入都必须用它，
 * 避免有的路径只看 status、有的路径又看 expires_at，导致过期行被当成 active 误伤有用记忆。
 */
export const MEMORY_LIVE_SQL = "status = 'active' AND (expires_at IS NULL OR expires_at > ?)"
/** 状态事实默认 TTL：7 天（配置键 memoryStateTtlDays，0 = 关闭）。 */
export const DEFAULT_STATE_TTL_DAYS = 7, MAX_STATE_TTL_DAYS = 365
/**
 * 取代阈值（标定见 v2 计划 §2.1–§2.3：本机 887 行只读复算，采纳值下 0 误伤）：
 * - 状态取代：同项目 + 双方状态事实 + 共享主题词 ≥4 且 Jaccard ≥0.20；
 * - 更正取代：同项目 + 同 kind + 新条带更正标记 + 共享词 ≥4 且 Jaccard ≥0.25
 *   （降到 0.12 会把 16 对无关结论标成失效——那是「不同结论只是共用泛词」）；
 * - 近似重复：同 kind + 数字 token 完全一致 + Jaccard ≥0.90（口径单源在 `src/fact-text.ts`）。
 */
const STATE_SUPERSEDE_SHARED = 4, STATE_SUPERSEDE_JACCARD = 0.2, MARKER_SUPERSEDE_SHARED = 4, MARKER_SUPERSEDE_JACCARD = 0.25
/** 写时对账候选窗：同项目最近 200 条 live 事实（每次写最多比较 200 行）。 */
export const SUPERSEDE_WINDOW = 200, DAY_MS = 86_400_000
const INVALID_REASON_LABEL: Readonly<Record<string, string>> = Object.freeze({
  superseded: '已失效·被取代', 'merged-dup': '已失效·重复合并', forgot: '已遗忘',
})
/** 更正标记：新条带这些词时，可取代同 kind 的旧事实（只软失效，不删行）。 */
export const FACT_CORRECTION_MARKER = /(更正|修正|纠正|推翻|不再用|不再|作废|取代|改为|废弃|取消)/
/**
 * 状态事实判定（只判「现状断言」，不判「提到版本」）：必须同时有状态词与版本/提交/发行锚点，
 * 并排除过程类文本（配方/步骤/实测：…）。本机标定：命中 19 条 / 88 次引用，7 天 TTL 首启过期 9 条。
 */
const STATE_FACT_PATTERN = /(?:当前版本|当前状态|现状|最新版本|最新状态|工作区索引快照|索引快照|已(?:完整|正式|确认)?(?:发布|发版|上线)|(?:完成|成功)并?(?:发布|发版))/i
const STATE_ANCHOR_PATTERN = /(?:v?\d+\.\d+\.\d+|\brc\.\d+\b|\b[0-9a-f]{7,40}\b|\bHEAD\b|dist-?tags?|npm latest)/i
const STATE_HEAD_PATTERN = /^(?:结论[:：]\s*|事实更正[:：]\s*|实测确认[:：]\s*)?(?:当前|目前|现状|最新|工作区索引快照|索引快照|\bHEAD\b|\bnpm latest\b|dist-?tags?\b)/i
const NOT_STATE_PATTERN = /(配方|步骤|做法|流程|清单|脚本|命令|方法|技巧|实测[:：])/

// ---- 对外类型（zod 真源；类型一律 z.infer）----------------------------------
const memoryLayerShape = z.enum([MEMORY_LAYERS.fact, MEMORY_LAYERS.log]), factKindShape = z.enum(MEMORY_FACT_KINDS),
  memoryStatusShape = z.enum([MEMORY_STATUS_ACTIVE, MEMORY_STATUS_SUPERSEDED, MEMORY_STATUS_ARCHIVED]),
  memoryRowStateShape = z.enum([MEMORY_STATUS_ACTIVE, MEMORY_STATUS_SUPERSEDED, MEMORY_STATUS_ARCHIVED, 'expired']),
  memorySourceShape = z.enum([MEMORY_SOURCE_WORKER]), supersedeRuleShape = z.enum(['state', 'marker'])
export type MemoryLayer = z.infer<typeof memoryLayerShape>
export type MemoryFactKind = z.infer<typeof factKindShape>
export type MemoryStatus = z.infer<typeof memoryStatusShape>
/** 行在读出时的展示状态：superseded/archived 之外还可能是「已过期」。 */
export type MemoryRowState = z.infer<typeof memoryRowStateShape>
/** 写入来源：协调者写入为 null，子会话写入记为 worker（便于审计与名额统计）。 */
export type MemorySource = z.infer<typeof memorySourceShape>
/** 取代规则：状态快照取代 / 更正标记取代。 */
export type SupersedeRule = z.infer<typeof supersedeRuleShape>

/** 兼容原始行、检索映射行与调用方的宽松对象。 */
const stateRowShape = z.object({ status: z.unknown().optional(), expires_at: z.unknown().optional(), expiresAt: z.unknown().optional() }),
  labelRowShape = z.object({ kind: z.unknown().optional(), text: z.unknown().optional() }),
  candidateShape = z.object({ kind: z.unknown().optional(), text: z.unknown().optional(), state: z.unknown().optional() }),
  distillResultShape = z.object({ text: z.string(), truncated: z.boolean() })
export type MemoryStateRow = z.infer<typeof stateRowShape>
/** 只读 kind/text 的宽松行（行标签用）。 */
export type MemoryLabelRow = z.infer<typeof labelRowShape>
/** 取代判定用的候选（新条与旧条同一形状）。 */
export type MemoryCandidate = z.infer<typeof candidateShape>
/** 蒸馏结果：清洗后的文本 + 写入时是否被截断。 */
export type DistillResult = z.infer<typeof distillResultShape>

/** 可空时间戳：null/undefined/空串/非有限数一律 null（原始列与派生字段共用）。 */
const optionalTimestamp = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** `memories` 表的一行（字段由 schema 保证，按列收窄）。 */
const memoryRowShape = z.object({
  id: text, project_key: text, kind: text, text: text, status: nullableText, created_at: number,
  last_confirmed_at: column(optionalTimestamp), expires_at: column(optionalTimestamp), superseded_by: nullableText,
  invalid_reason: nullableText, use_count: counter, source_task_id: nullableText, source_session_id: nullableText,
  source: nullableText, truncated: flag,
})
export type MemoryRow = z.infer<typeof memoryRowShape>

/** 检索结果里的一条记忆（对外的稳定形状，不再暴露原始列名）。 */
const memoryEntryShape = memoryRowShape.transform(row => ({
  id: row.id, projectKey: row.project_key, kind: row.kind, text: row.text, sourceTaskId: row.source_task_id,
  sourceSessionId: row.source_session_id, source: row.source, createdAt: row.created_at,
  confirmedAt: row.last_confirmed_at, useCount: row.use_count,
  // schema 只允许三种状态；旧库/手改值原样保留（只收窄类型，不做运行时归一）。
  status: z.custom<MemoryStatus>().parse(row.status ?? MEMORY_STATUS_ACTIVE),
  expiresAt: row.expires_at, supersededBy: row.superseded_by, invalidReason: row.invalid_reason, truncated: row.truncated,
}))
export type MemoryEntry = z.infer<typeof memoryEntryShape>

export const memoryRowOf = (row: Record<string, SQLOutputValue>): MemoryRow => memoryRowShape.parse(row)
/** 原始行 → 检索视图（同一份 schema 的第二次投影；字段不改值）。 */
export const entryOf = (row: MemoryRow): MemoryEntry => memoryEntryShape.parse(row)

/** 是否「状态/快照」类事实（版本、发布状态、workspace 快照、当前 stable…）。 */
export function isStateFact(text: unknown): boolean {
  const value = String(text ?? '')
  if (!STATE_ANCHOR_PATTERN.test(value) || (!STATE_HEAD_PATTERN.test(value) && !STATE_FACT_PATTERN.test(value))) return false
  return !NOT_STATE_PATTERN.test(value)
}

// 主题词切分 / 集合相似度 / 数字守卫 / 近重复判定：与偏好共用的纯判定底座在 `src/fact-text.ts`
// （判定共享、动作分支——记忆命中后自动软失效，偏好只拦截/提示）。
const isStateRow = (row?: MemoryCandidate): boolean => row?.state === true || isStateFact(row?.text ?? '')

/**
 * 取代规则（写时对账与启动整理共用）：`state` = 新状态事实取代更旧的同项目状态事实；
 * `marker` = 带更正标记的新事实取代同 kind 旧事实。只返回命中的规则名，不写库。
 */
function supersedeRule(newer: MemoryCandidate, older: MemoryCandidate, { shared, jaccard }: { shared: number; jaccard: number }): SupersedeRule | undefined {
  if (isStateRow(newer) && isStateRow(older) && shared >= STATE_SUPERSEDE_SHARED && jaccard >= STATE_SUPERSEDE_JACCARD) return 'state'
  if (FACT_CORRECTION_MARKER.test(String(newer?.text ?? '')) && older?.kind === newer?.kind
    && shared >= MARKER_SUPERSEDE_SHARED && jaccard >= MARKER_SUPERSEDE_JACCARD) return 'marker'
  return undefined
}

/**
 * 取代判定的单一实现（写时对账与启动整理共用）：先过共享词闸门，再按规则名 / 近似重复给结论。
 * 调用方传入已分好的 token 集合（窗口内逐对比较，避免重复分词）。
 */
export function supersedeReason(
  newer: MemoryCandidate, older: MemoryCandidate, tokens: ReadonlySet<string>, otherTokens: ReadonlySet<string>,
): SupersedeRule | 'merged-dup' | undefined {
  const overlap = overlapOfTokenSets(tokens, otherTokens)
  if (overlap.shared < STATE_SUPERSEDE_SHARED) return undefined
  const rule = supersedeRule(newer, older, overlap)
  if (rule !== undefined) return rule
  return older.kind === newer.kind && isNearDuplicate(newer.text, older.text, { leftTokens: tokens, rightTokens: otherTokens })
    ? 'merged-dup' : undefined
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
  const base = Number(createdAt), days = normalizeStateTtlDays(ttlDays)
  return isState === true && Number.isFinite(base) && days > 0 ? base + days * DAY_MS : null
}

/** 行的展示状态：superseded/archived 优先，其次按 expires_at 判过期（兼容原始行与检索映射行）。 */
export function memoryRowState(row: MemoryStateRow | undefined, now: number = Date.now()): MemoryRowState {
  const status = String(row?.status ?? MEMORY_STATUS_ACTIVE)
  if (status !== MEMORY_STATUS_ACTIVE) return z.custom<MemoryRowState>().parse(status)
  const expiresAt = Number(row?.expires_at ?? row?.expiresAt)
  return Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now ? 'expired' : MEMORY_STATUS_ACTIVE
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
export const DECISIONISH_QUOTA = 2, DECISIONISH_KINDS: ReadonlySet<string> = new Set(['decision', 'preference'])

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
  } catch { return GLOBAL_PROJECT }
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
const BULLET = /^\s*(?:[-*•]|\d+[.)、]|[（(]\d+[)）])\s*/, PATHISH = /^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/|\.{1,2}[\\/])/
const looksLikePathDump = (piece: string): boolean => {
  if (PATHISH.test(piece) || /[一-鿿]/.test(piece)) return PATHISH.test(piece)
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
    if (fences > 0) { if (fences % 2 === 1) inFence = !inFence; continue }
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
  return source.split('\n').map(line => line.trim().replace(BULLET, ''))
    .filter(line => line !== '' && !NOISE_LINE.test(line) && !looksLikePathDump(line))
    .join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * 清洗一段要写入的文本，并一并返回是否被截断：边界裁剪**不追加省略号**，
 * 所以「文本里没有省略号 ≠ 没被截断」，截断信号只能由写入侧记进 memories.truncated。
 */
function distillFact(value: unknown, maxChars: number = MAX_FACT_CHARS): DistillResult {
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
  const facts: string[] = [], seen = new Set<string>()
  for (const piece of source.split(/[。；;！!？?\n]+/)) {
    const fact = piece.replace(BULLET, '').replace(/\s+/g, ' ').trim().replace(/^[，,、：:\s]+|[，,、：:\s]+$/g, '')
    const key = fact.toLowerCase()
    if (fact === '' || NOISE_LINE.test(fact) || fact.length < 4 || fact.length > maxChars || seen.has(key)) continue
    if (fact.startsWith('任务「') || fact.startsWith('完成：') || looksLikePathDump(fact)) continue // 日志/产物清单不是经验
    seen.add(key)
    facts.push(fact)
    if (facts.length >= max) break
  }
  return facts
}

/** 从 done 摘要里抽可注入的经验：只保留带经验/教训标记的原子事实。 */
export function distillLessons(value: unknown, { max = 2 }: { max?: number } = {}): string[] {
  return distillFacts(value, { max: max * 2 }).filter(fact => LESSON_MARKER.test(fact)).slice(0, max)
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
  for (let index = text.indexOf(term); index !== -1; index = text.indexOf(term, index + term.length)) count += 1
  return count
}

/** 查询词切分：CJK 用二元组提高召回，ASCII 用长度 >=2 的词。 */
export function memoryTokens(query: unknown): string[] {
  return topicTokens(query).filter(token => token !== '' && !STOP_TOKENS.has(token)).slice(0, MAX_TOKENS)
}

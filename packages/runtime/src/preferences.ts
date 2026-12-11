// 偏好（预制种子 + 用户保存）：L1 协调者 policy 的第 4 段。
//
// 偏好是协调者的行为取向（不是权限通道）：只落 `settings.orchestrator_preferences` 一个键，
// 不进 config、不改 dispatch、不碰 sandboxPolicy；出厂种子里不放任何「放宽安全边界」的条目。
// 项目偏好（memories 的 preference 行）只随 task_detail 注入子会话，不进协调者提示词。
//
// 形状真源：条目 / 种子 / 迁移回执都是 zod schema；归一化 = 一次逐条 parse（坏条目丢弃、缺省由 `.catch` 补）。
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { assessDuplicate, exactDuplicateKey, overlapOfTokenSets, topicTokens } from '../../kernel/src/fact-text.ts'
import { getSetting, setSetting } from './ledger.ts'
import { FACT_CORRECTION_MARKER, GLOBAL_PROJECT, MEMORY_LIVE_SQL, projectKeyOf } from './memory.ts'
import { parseJsonValue, recordOf } from '../../kernel/src/util.ts'

/** settings 键（单键 JSON）。 */
export const PREFERENCES_KEY = 'orchestrator_preferences'

/** 渲染预算：字数为主约束，条数为安全阀；单条规则写入侧截断。 */
export const DEFAULT_MAX_CHARS = 2400
export const DEFAULT_MAX_ITEMS = 24
export const MAX_RULE_CHARS = 120

const CategorySchema = z.enum(['delegation', 'workflow', 'review', 'collab', 'style', 'general'])
export type PreferenceCategory = z.infer<typeof CategorySchema>
const SourceSchema = z.enum(['preset', 'user', 'learned'])
export type PreferenceSource = z.infer<typeof SourceSchema>
const AppliesToSchema = z.enum(['coordinator', 'worker', 'both'])
export type PreferenceAppliesTo = z.infer<typeof AppliesToSchema>

const CATEGORY_LABEL = Object.freeze({
  delegation: '派发', workflow: '流程', review: '评审', collab: '协作', style: '风格', general: '通用',
} satisfies Record<PreferenceCategory, string>)

/** 偏好 id：小写字母/数字/连字符，最长 40。 */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

const RuleSchema = z.string().trim().min(1)
  .transform(rule => (rule.length > MAX_RULE_CHARS ? `${rule.slice(0, MAX_RULE_CHARS - 1)}…` : rule))

/** 时间戳字段：正数取整；缺省/0/负数/坏值一律 null（新字段不丢整条）。 */
const TimestampField = z.number().positive().transform(value => Math.round(value)).nullable().catch(null)

/** 归一化后的偏好条目（缺省字段由 `.catch` 补齐）。 */
const PreferenceEntrySchema = z.object({
  id: z.string().trim().regex(ID_PATTERN), category: CategorySchema.catch('general'), rule: RuleSchema,
  scope: z.string().trim().catch('').transform(value => (value === '' ? 'global' : value)),
  appliesTo: AppliesToSchema.catch('coordinator'),
  priority: z.number().transform(value => Math.min(1000, Math.max(0, Math.round(value)))).catch(50),
  enabled: z.boolean().catch(true), source: SourceSchema.catch('user'), addedAt: z.number().catch(0),
  expiresAt: TimestampField, disabledAt: TimestampField,
})
export type PreferenceEntry = z.infer<typeof PreferenceEntrySchema>

/** 出厂种子（只写必要字段；其余由归一化补默认值）。 */
export interface PresetPreference { id: string; category: PreferenceCategory; priority: number; source: 'preset'; rule: string }

export interface PreferenceBudgetOptions { maxItems?: number; maxChars?: number }

/** 出厂种子：随版本分发的通用偏好（id 一旦发布不要改语义）。 */
const PRESET_PREFERENCE_DATA = [
  {
    id: 'cli-access-full', category: 'delegation', priority: 100, source: 'preset',
    rule: '子会话要跑包管理器（pnpm/npm/uv/npx）、写仓库外的用户级缓存或做 --global 安装时，派任务传 access:\'full\'；纯改代码/分析/评审不要传。',
  },
  {
    id: 'worktree-build-access-full', category: 'delegation', priority: 90, source: 'preset',
    rule: 'worktree 隔离任务的验收含「装依赖/跑测试/跑构建」时，派发就带 access:\'full\'：检出目录没有 node_modules，装依赖必须写 HOME 缓存。',
  },
  {
    id: 'review-on-evidence', category: 'review', priority: 80, source: 'preset',
    rule: '交付报告自证充分（有命令输出/CI run id/哈希/断言原文）时，默认不派独立复核、直接采信；只有报告自证不足、改动涉及安全/权限/审批/迁移、或同处上轮复核发现过真问题时，才派只读复核。',
  },
] as const satisfies readonly PresetPreference[]

export const PRESET_PREFERENCES: readonly PresetPreference[] = Object.freeze(
  PRESET_PREFERENCE_DATA.map(item => Object.freeze(item)),
)

const IdField = z.string().trim().catch('')

/** 归一化偏好条目：坏数据丢弃单条；同 id 后者整体覆盖前者（保持首次出现的位置）。 */
export function normalizePreferences(input: unknown): PreferenceEntry[] {
  const byId = new Map<string, PreferenceEntry>()
  for (const item of z.array(z.unknown()).catch([]).parse(input)) {
    const parsed = PreferenceEntrySchema.safeParse(item)
    if (parsed.success) byId.set(parsed.data.id, parsed.data)
  }
  return [...byId.values()]
}

/** PREFERENCES_KEY 的 JSON：顶层数组或 `{ items: [] }`；坏 JSON / 其它形状都当没有。 */
const parsePreferencesJson = (raw: string): unknown[] => {
  const parsed = parseJsonValue(raw)
  const direct = z.array(z.unknown()).safeParse(parsed)
  return direct.success ? direct.data : z.looseObject({ items: z.array(z.unknown()).optional() }).catch({}).parse(parsed).items ?? []
}

/** 读偏好：settings 用户条目整体覆盖同 id 的内置条目（不是字段级合并）。 */
export function loadPreferences(db: DatabaseSync): PreferenceEntry[] {
  const raw = getSetting(db, PREFERENCES_KEY)
  const stored = normalizePreferences(typeof raw === 'string' && raw !== '' ? parsePreferencesJson(raw) : [])
  const overridden = new Set(stored.map(item => item.id))
  return normalizePreferences([...PRESET_PREFERENCES.filter(item => !overridden.has(item.id)), ...stored])
}

/** 写偏好（覆盖式）。 */
export function savePreferences(db: DatabaseSync, items: unknown): PreferenceEntry[] {
  const normalized = normalizePreferences(items)
  setSetting(db, PREFERENCES_KEY, JSON.stringify(normalized))
  return normalized
}

/** upsert 单条（同 id 覆盖）；返回写入后的全量。 */
export function upsertPreference(db: DatabaseSync, item: unknown): PreferenceEntry[] {
  const id = IdField.parse(recordOf(item)?.id)
  return savePreferences(db, [...loadPreferences(db).filter(entry => entry.id !== id), item])
}

export type SetPreferenceEnabledResult =
  | { ok: false; reason: 'not_found'; items: PreferenceEntry[] }
  | { ok: true; items: PreferenceEntry[] }

/** 开关单条偏好；停用/恢复同时维护 `disabledAt`（只做审计，不参与注入判定）。 */
export function setPreferenceEnabled(db: DatabaseSync, id: unknown, enabled: unknown): SetPreferenceEnabledResult {
  const target = IdField.parse(id); const current = loadPreferences(db)
  if (!current.some(entry => entry.id === target)) return { ok: false, reason: 'not_found', items: current }
  const on = z.boolean().catch(false).parse(enabled)
  return {
    ok: true,
    items: savePreferences(db, current.map(entry => (entry.id === target
      ? { ...entry, enabled: on, disabledAt: on ? null : Date.now() }
      : entry))),
  }
}

/** 可注入的条目：全局 + 启用 + 适用于协调者。 */
const injectableOf = (items: readonly PreferenceEntry[]): PreferenceEntry[] => items.filter(entry => entry.enabled !== false
  && entry.scope === 'global'
  && (entry.appliesTo === 'coordinator' || entry.appliesTo === 'both'))

/** 预算：非数回落默认，其余取整并至少 1。 */
const budgetOf = (value: unknown, fallback: number): number => (
  z.number().transform(item => Math.max(1, Math.floor(item))).catch(fallback).parse(value)
)

const byPriority = (left: PreferenceEntry, right: PreferenceEntry): number =>
  right.priority - left.priority || right.addedAt - left.addedAt

/** 预算装箱：逐条整条收下（条数 + 字数/码点），第一条可选强制保留。 */
function fitLines<T>(
  candidates: readonly T[], cap: number, budget: number, lengthOf: (text: string) => number, lineOf: (entry: T) => string, headChars: number, forceFirst = false,
): { kept: string[]; omitted: number } {
  const kept: string[] = []
  let chars = headChars
  for (const entry of candidates) {
    if (kept.length >= cap) break
    const line = lineOf(entry)
    if ((forceFirst === false || kept.length > 0) && chars + 1 + lengthOf(line) > budget) break
    kept.push(line)
    chars += 1 + lengthOf(line)
  }
  return { kept, omitted: candidates.length - kept.length }
}

/** 渲染偏好段（L1 第 4 段）：超限保留完整条目，段尾写明被截掉几条。 */
export function renderPreferenceBlock(
  items: unknown,
  { maxItems = DEFAULT_MAX_ITEMS, maxChars = DEFAULT_MAX_CHARS }: PreferenceBudgetOptions = {},
): string {
  const candidates = injectableOf(normalizePreferences(items)).sort(byPriority)
  if (candidates.length === 0) return ''
  const itemCap = budgetOf(maxItems, DEFAULT_MAX_ITEMS)
  const charCap = budgetOf(maxChars, DEFAULT_MAX_CHARS)
  const head = ['## 偏好（预制 + 用户保存，优先级低于上面的硬规则）', '',
    '以下是出厂预制或用户保存的默认取向，用来省掉重复交代；它们**不覆盖**上面的硬性规则、平台沙箱与审批门禁、',
    '工具可用性，也不覆盖 AGENTS.md 或用户当场的明确要求——冲突时以更硬、更具体的那条为准，并在回复里说明你按哪条做。']
  const { kept, omitted } = fitLines(candidates, itemCap, charCap, value => value.length,
    entry => `- [${CATEGORY_LABEL[entry.category] ?? '通用'}] ${entry.rule}`, head.join('\n').length, true)
  const lines = [...head, '', ...kept]
  if (omitted > 0) lines.push('', `（另有 ${omitted} 条偏好因超限未展示：提高 preferencesMaxChars 或停用部分条目）`)
  return lines.join('\n')
}

// ---- 子会话注入（task_detail）：派发时项目偏好快照 ----------------------------------------
export const WORKER_MAX_ITEMS = 8
export const WORKER_MAX_CHARS = 800
const PROJECT_PREFERENCE_PRIORITY = 50

/** 预算按码点算（不是 UTF-16 单元）。 */
const codePoints = (value: unknown): number => [...String(value ?? '')].length
const ruleKeyOf = (rule: unknown): string => String(rule ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

const TaskPreferenceItemSchema = z.object({ source: z.literal('project'), rule: z.string(), priority: z.number(), addedAt: z.number() })
export type TaskPreferenceItem = z.infer<typeof TaskPreferenceItemSchema>

const MemoryRowSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).transform(String).catch(''), text: z.string().trim().catch(''), created_at: z.coerce.number().catch(0),
})

/** 派发时的偏好候选：只有项目偏好（全局偏好只进 L1）。 */
export function loadTaskPreferences(db: DatabaseSync, projectDirs: unknown = [], now = Date.now()): TaskPreferenceItem[] {
  const keys = [...new Set((Array.isArray(projectDirs) ? projectDirs : [projectDirs])
    .map(value => z.string().trim().catch('').parse(value))
    .filter(value => value !== '')
    .map(value => projectKeyOf(value)))]
  if (keys.length === 0) return []
  const seen = new Set<string>()
  const items: TaskPreferenceItem[] = []
  try {
    const rows = db.prepare(`SELECT text, created_at FROM memories
      WHERE project_key IN (${keys.map(() => '?').join(', ')}) AND kind = 'preference' AND ${MEMORY_LIVE_SQL}
      ORDER BY created_at DESC, rowid DESC`).all(...keys, now)
    for (const row of z.array(z.unknown()).catch([]).parse(rows)) {
      const parsed = MemoryRowSchema.safeParse(row)
      if (!parsed.success) continue
      const key = ruleKeyOf(parsed.data.text)
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      items.push({ source: 'project', rule: parsed.data.text, priority: PROJECT_PREFERENCE_PRIORITY, addedAt: parsed.data.created_at })
    }
  } catch { /* 台账暂时不可用：少一段偏好，不影响详情其它字段 */ }
  return items
}

/** 渲染 task_detail 的「项目偏好」段：单条整条注入或整条跳过，绝不截断。 */
export function renderTaskPreferenceBlock(
  items: unknown,
  { maxItems = WORKER_MAX_ITEMS, maxChars = WORKER_MAX_CHARS }: PreferenceBudgetOptions = {},
): string {
  const candidates = z.array(z.unknown()).catch([]).parse(items).flatMap(value => {
    const parsed = z.looseObject({ rule: z.string().trim().min(1), priority: z.number().catch(0), addedAt: z.number().catch(0) }).safeParse(value)
    return parsed.success ? [parsed.data] : []
  }).sort((left, right) => right.priority - left.priority || right.addedAt - left.addedAt)
  if (candidates.length === 0) return ''
  const itemCap = budgetOf(maxItems, WORKER_MAX_ITEMS)
  const charCap = budgetOf(maxChars, WORKER_MAX_CHARS)
  const head = `【项目偏好】派发时快照（最多 ${itemCap} 条 / ${charCap} 码点，按 priority 高优先、同级新近优先）`
    + '：单条整条注入、不截断；需要完整/最新偏好可用 context({ mode: \'project\' }) 读取项目记忆。'
  const render = (kept: readonly string[], omitted: number): string => [
    head, ...kept, ...(omitted > 0 ? [`（另有 ${omitted} 条未注入：超出 ${itemCap} 条 / ${charCap} 码点预算，整条跳过）`] : []),
  ].join('\n')
  const { kept, omitted: initial } = fitLines(candidates, itemCap, charCap, codePoints, entry => `- [项目] ${entry.rule}`, codePoints(head))
  let omitted = initial
  while (omitted > 0 && codePoints(render(kept, omitted)) > charCap && kept.length > 0) {
    kept.pop()
    omitted = candidates.length - kept.length
  }
  return render(kept, omitted)
}

/** `memory_note` 的返回文案。 */
export const preferenceSavedHint = (title: unknown): string => `已保存为协调者偏好（${title ?? '全局'}）：`
  + '每回合注入协调者提示词，改完下一回合生效；它不进 memories（context 检索查不到，避免两份真相）。'
  + `注入预算：最多 ${DEFAULT_MAX_ITEMS} 条 / ${DEFAULT_MAX_CHARS} 字（超出部分不注入，界面上仍保留）；`
  + '要停用请 memory_note({ action: \'forget\', id: \'<偏好 id>\' })（软停用、可恢复；重写同一句即恢复注入）。'

/** 项目偏好的返回文案。 */
export const projectPreferenceSavedHint = (title: unknown): string => `已保存为项目偏好（${title ?? '本项目'}）：`
  + `派发到该目录的任务会在 task_detail 里看到它（最多 ${WORKER_MAX_ITEMS} 条 / ${WORKER_MAX_CHARS} 码点快照）；`
  + '不进协调者提示词（协调者没有单一项目上下文）。'

/** 偏好条数/字数的生效预算摘要。 */
export function preferenceBudgetLine(
  items: unknown,
  { maxItems = DEFAULT_MAX_ITEMS, maxChars = DEFAULT_MAX_CHARS }: PreferenceBudgetOptions = {},
): string {
  return `当前 ${injectableOf(normalizePreferences(items)).length} 条可注入偏好（上限 ${maxItems} 条 / ${maxChars} 字）`
}

// ---- 写入查重与冲突回执 ---------------------------------------------------------------
export type PreferenceDuplicateMatch = { level: 'exact' | 'near' | null; match: unknown }

/** 写入查重：L0 归一化全等 / L1 高相似（判定口径单源在 fact-text）。 */
export function findSimilarPreference(items: unknown, rule: unknown): PreferenceDuplicateMatch {
  const candidate = z.string().trim().catch('').parse(rule)
  if (candidate === '') return { level: null, match: null }
  return assessDuplicate(candidate, z.array(z.unknown()).catch([]).parse(items), {
    getText: (entry: unknown) => z.string().trim().catch('').parse(recordOf(entry)?.rule),
    exactKeyOf: exactDuplicateKey,
  })
}

const CORRECTION_MARKER = /(更正|修正|纠正|推翻|不再用)/

const sharedTokenCount = (left: unknown, right: unknown): number => (
  overlapOfTokenSets(new Set(topicTokens(left)), new Set(topicTokens(right))).shared
)

function bestCorrectionTarget(entries: readonly unknown[], rule: string): number {
  let best = -1
  let bestShared = 0
  entries.forEach((entry, index) => {
    const shared = sharedTokenCount(rule, recordOf(entry)?.rule)
    if (shared > bestShared) {
      bestShared = shared
      best = index
    }
  })
  return bestShared >= 3 ? best : -1
}

/** 冲突回执：新条带更正词、且与某条既有偏好共享主题词 ≥3 → 返回该条（只提示、不阻断）。 */
export function findCorrectionTarget(items: unknown, rule: unknown): unknown {
  const candidate = z.string().trim().catch('').parse(rule)
  if (candidate === '' || (!CORRECTION_MARKER.test(candidate) && !FACT_CORRECTION_MARKER.test(candidate))) return null
  const list = z.array(z.unknown()).catch([]).parse(items); const index = bestCorrectionTarget(list, candidate)
  return index >= 0 ? list[index] : null
}

// ---- 旧全局偏好迁移（memories 的 global preference → settings，一次性、幂等） -----------------
export const PREFERENCES_MIGRATED_KEY = 'orchestrator_preferences_migrated'

export interface MigrateLegacyPreferencesOptions {
  db?: DatabaseSync; log?: (event: string, fields?: { detail?: Record<string, unknown> }) => void; now?: number
}

export type MigrateLegacyPreferencesResult = {
  migrated: number; skipped: boolean; reason?: string; rules?: string[]; deletedMemories?: number; superseded?: string[]
}

/** 迁移中的旧偏好候选（memories 的 global preference 行）。 */
const LegacyCandidateSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).catch(''), text: z.string().trim().min(1), created_at: z.number().catch(0),
}).transform(row => ({ id: row.id, rule: row.text, createdAt: row.created_at }))
type LegacyPreferenceCandidate = z.infer<typeof LegacyCandidateSchema>

/** 去重 + 更正合并：同一文本只留最新一条；带更正标记的替换掉它指向的旧条目。 */
function mergeLegacyCandidates(candidates: readonly LegacyPreferenceCandidate[]): { kept: LegacyPreferenceCandidate[]; superseded: LegacyPreferenceCandidate[] } {
  const kept: LegacyPreferenceCandidate[] = []
  const superseded: LegacyPreferenceCandidate[] = []
  for (const item of candidates) {
    if (CORRECTION_MARKER.test(item.rule)) {
      const target = bestCorrectionTarget(kept, item.rule)
      if (target >= 0) superseded.push(kept.splice(target, 1)[0]!)
    }
    const duplicate = kept.findIndex(entry => entry.rule === item.rule || exactDuplicateKey(entry.rule) === exactDuplicateKey(item.rule))
    if (duplicate < 0) kept.push(item)
    else if (item.createdAt >= kept[duplicate]!.createdAt) kept[duplicate] = item
  }
  return { kept, superseded }
}

/** 把 memories 里的 global preference 一次性迁进 settings（幂等标记保证只跑一次）。 */
export function migrateLegacyPreferences({
  db, log = () => {}, now = Date.now(),
}: MigrateLegacyPreferencesOptions = {}): MigrateLegacyPreferencesResult {
  if (db === undefined) return { migrated: 0, skipped: true, reason: 'settings-unavailable' }
  let marker = ''
  try {
    marker = IdField.parse(getSetting(db, PREFERENCES_MIGRATED_KEY))
  } catch {
    return { migrated: 0, skipped: true, reason: 'settings-unavailable' }
  }
  if (marker !== '') return { migrated: 0, skipped: true, reason: 'already-migrated' }
  let rows: unknown[] = []
  try {
    rows = db.prepare("SELECT id, text, created_at FROM memories WHERE project_key = ? AND kind = 'preference' ORDER BY created_at ASC, rowid ASC")
      .all(GLOBAL_PROJECT)
  } catch {
    rows = []
  }
  const candidates = z.array(z.unknown()).catch([]).parse(rows).flatMap(row => {
    const parsed = LegacyCandidateSchema.safeParse(row)
    return parsed.success ? [parsed.data] : []
  })
  // 没有旧数据就什么都不写（连标记也不写）：加载插件不该为了「扫了一遍」去动 settings。
  if (candidates.length === 0) return { migrated: 0, skipped: false, reason: 'no-legacy', rules: [] }
  const { kept, superseded } = mergeLegacyCandidates(candidates)
  const keptRules = kept.map(item => item.rule)
  const supersededRules = superseded.map(item => item.rule)
  let migrated = 0
  for (const item of kept) {
    try {
      upsertPreference(db, {
        id: `p-${createHash('sha256').update(item.rule).digest('hex').slice(0, 8)}`,
        category: 'general', rule: item.rule, scope: 'global', appliesTo: 'coordinator',
        priority: 50, source: 'user', addedAt: item.createdAt || now,
      })
      migrated += 1
    } catch { /* 单条写失败：不写标记，下次重试 */ }
  }
  if (migrated !== kept.length) return { migrated, skipped: false, reason: 'partial', rules: keptRules }
  let deletedMemories = 0
  try {
    const remove = db.prepare('DELETE FROM memories WHERE id = ?')
    for (const item of candidates) deletedMemories += Number(remove.run(item.id).changes) || 0
  } catch { /* 删不掉就留着：settings 已生效，下次启动标记已在 */ }
  log('memory.preferences.migrated', { detail: { migrated, deletedMemories, rules: keptRules, superseded: supersededRules } })
  try { setSetting(db, PREFERENCES_MIGRATED_KEY, new Date(now).toISOString()) } catch { /* 标记写不进去就下次再跑（幂等） */ }
  return { migrated, skipped: false, rules: keptRules, deletedMemories, superseded: supersededRules }
}

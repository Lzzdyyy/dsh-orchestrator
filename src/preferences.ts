// 偏好（预制种子 + 用户保存）：L1 协调者 policy 的第 4 段。
//
// 定位（审计 §5.2 / §5.3，方案稿 reports/preference-mechanism-plan.md §4.3）：
//   - 偏好是**协调者的行为取向**（「派任务要传 access:full」是协调者的决定，不是子会话的），
//     所以归 L1 policy，不进 brief / task_detail / onboarding；
//   - L1 的 `systemPrompt.context` 回调**每回合重渲染**，所以改完偏好下一回合就生效，
//     不用重启、不用重开主会话；这也是它不能放 onboarding（一次性、轮换会被跳过）的原因；
//   - 偏好是 policy 的**最后一段**：阅读顺序即优先级顺序，末尾天然表达「低于硬规则」。
//
// 与 memories 的关系（审计 §5.3 待定项 2 的结论）：**不双写**。
//   `memory_note(kind:'preference')` 仍然只写 memories（供 context 检索），
//   渲染侧只读 `settings.orchestrator_preferences` 这一个键。理由：双写 = 两份真相，
//   而「渲染侧从不读 memories」只是让它们不打架、不是单一事实源。
//   代价是「记一条偏好 ≠ 偏好生效」，所以 `memory_note` 的返回文案必须说清这件事。
//
// 结构性保证：偏好**不是权限通道**。它只是提示词文本，落库在 settings，不进 config、
// 不改 dispatch、不碰 sandboxPolicy；内置种子里不放任何「放宽安全边界」的条目（维护约束）。
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { assessDuplicate, exactDuplicateKey, overlapOfTokenSets, topicTokens } from './fact-text.ts'
import { getSetting, setSetting } from './ledger.ts'
import { FACT_CORRECTION_MARKER, GLOBAL_PROJECT, MEMORY_LIVE_SQL, projectKeyOf } from './memory.ts'
import { text } from './util.ts'

/** settings 键（单键 JSON，与 workspace_repo_index 同一种存法）。 */
export const PREFERENCES_KEY = 'orchestrator_preferences'

/** 渲染预算：字数为主约束（防「一条 2000 字」），条数为安全阀（防「100 条各 10 字」）。
 *  P2-2：条数上限固定成常量（配置键 preferencesMaxItems 已删），只有字数仍可配。
 *  C3：1200/12 → 2400/24。旧口径下「后半条偏好被静默截掉」是 bug（用户存了却不生效、界面上还显示已保存），
 *  2400 字按单条 ≤120 字算可容 24 条，正好和条数安全阀对齐。 */
export const DEFAULT_MAX_CHARS = 2400
export const DEFAULT_MAX_ITEMS = 24
/** 单条规则的字数上限（写入侧截断，渲染侧不再二次切半句）。 */
export const MAX_RULE_CHARS = 120

/** 偏好分类（未知值回落 `general`）。 */
export type PreferenceCategory = 'delegation' | 'workflow' | 'review' | 'collab' | 'style' | 'general'
/** 偏好来源（未知值回落 `user`）。 */
export type PreferenceSource = 'preset' | 'user' | 'learned'
/** 适用对象（未知值回落 `coordinator`）。 */
export type PreferenceAppliesTo = 'coordinator' | 'worker' | 'both'

/** 归一化后的偏好条目（`normalizePreferences` 的产物）。 */
export interface PreferenceEntry {
  id: string
  category: PreferenceCategory
  rule: string
  scope: string
  appliesTo: PreferenceAppliesTo
  priority: number
  enabled: boolean
  source: PreferenceSource
  addedAt: number
  expiresAt: number | null
  disabledAt: number | null
}

/** 出厂种子（只写必要字段；scope/appliesTo/enabled 由归一化补默认值）。 */
export interface PresetPreference {
  id: string
  category: PreferenceCategory
  priority: number
  source: 'preset'
  rule: string
}

/** 渲染预算（字数/条数上限）。 */
export interface PreferenceBudgetOptions {
  maxItems?: number
  maxChars?: number
}

const PREFERENCE_CATEGORIES = Object.freeze(['delegation', 'workflow', 'review', 'collab', 'style', 'general'] as const)
const APPLIES_TO_VALUES = Object.freeze(['coordinator', 'worker', 'both'] as const)
const SOURCE_VALUES = Object.freeze(['preset', 'user', 'learned'] as const)

const CATEGORY_LABEL = Object.freeze({
  delegation: '派发', workflow: '流程', review: '评审', collab: '协作', style: '风格', general: '通用',
}) satisfies Record<PreferenceCategory, string>

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

/**
 * 出厂种子：**随版本分发**的通用偏好。
 *
 * 维护约束（写在这里而不是文档里，改的人一定会看到）：
 * 1. 只放「触发条件明确、不放宽安全边界」的规则；
 * 2. 每条写成前提从句（「当…时」），不要写成「凡是…都…」；
 * 3. 同 id 的用户条目会**整体覆盖**这里，所以 id 一旦发布就不要改语义。
 */
const PRESET_PREFERENCE_DATA = [
  {
    id: 'cli-access-full',
    category: 'delegation',
    priority: 100,
    source: 'preset',
    rule: '子会话要跑包管理器（pnpm/npm/uv/npx）、写仓库外的用户级缓存或做 --global 安装时，派任务传 access:\'full\'；纯改代码/分析/评审不要传。',
  },
  {
    id: 'worktree-build-access-full',
    category: 'delegation',
    priority: 90,
    source: 'preset',
    rule: 'worktree 隔离任务的验收含「装依赖/跑测试/跑构建」时，派发就带 access:\'full\'：检出目录没有 node_modules，装依赖必须写 HOME 缓存。',
  },
  {
    id: 'review-on-evidence',
    category: 'review',
    priority: 80,
    source: 'preset',
    rule: '交付报告自证充分（有命令输出/CI run id/哈希/断言原文）时，默认不派独立复核、直接采信；只有报告自证不足、改动涉及安全/权限/审批/迁移、或同处上轮复核发现过真问题时，才派只读复核。',
  },
] as const satisfies readonly PresetPreference[]

export const PRESET_PREFERENCES: readonly PresetPreference[] = Object.freeze(
  PRESET_PREFERENCE_DATA.map(item => Object.freeze(item)),
)

/** 外部值 → 普通对象视图（数组/null/原始值不算）。 */
const recordOf = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
)

/** 有限数字判定并保留原值（`Number.isFinite` 不窄化 unknown）。 */
const finiteOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

const isPreferenceCategory = (value: unknown): value is PreferenceCategory => (
  typeof value === 'string' && PREFERENCE_CATEGORIES.some(category => category === value)
)
const isAppliesTo = (value: unknown): value is PreferenceAppliesTo => (
  typeof value === 'string' && APPLIES_TO_VALUES.some(item => item === value)
)
const isSource = (value: unknown): value is PreferenceSource => (
  typeof value === 'string' && SOURCE_VALUES.some(item => item === value)
)

/**
 * 归一化偏好条目：坏数据一律**丢弃单条**，不炸整体（与 config 归一化同一种取向）。
 *
 * @param input 任意来源的条目（settings 里的、内置的、测试塞的）
 * @returns 合法条目；同 id 后者覆盖前者
 */
export function normalizePreferences(input: unknown): PreferenceEntry[] {
  const byIndex = new Map<string, number>()
  const entries: PreferenceEntry[] = []
  for (const raw of Array.isArray(input) ? input : []) {
    const record = recordOf(raw)
    if (record === undefined) continue
    const id = text(record.id)
    if (!ID_PATTERN.test(id)) continue
    const rule = text(record.rule)
    if (rule === '') continue
    const category = isPreferenceCategory(record.category) ? record.category : 'general'
    const scope = text(record.scope) === '' ? 'global' : text(record.scope)
    const appliesTo = isAppliesTo(record.appliesTo) ? record.appliesTo : 'coordinator'
    const rawPriority = finiteOf(record.priority)
    const priority = rawPriority === undefined ? 50 : Math.min(1000, Math.max(0, Math.round(rawPriority)))
    const source = isSource(record.source) ? record.source : 'user'
    const addedAt = finiteOf(record.addedAt) ?? 0
    const rawExpiresAt = finiteOf(record.expiresAt)
    const rawDisabledAt = finiteOf(record.disabledAt)
    const entry: PreferenceEntry = {
      id,
      category,
      rule: rule.length > MAX_RULE_CHARS ? `${rule.slice(0, MAX_RULE_CHARS - 1)}…` : rule,
      scope,
      appliesTo,
      priority,
      enabled: record.enabled !== false,
      source,
      addedAt,
      // B 方案（评估 §三）：两个时间戳只做「有就解析、没有就 null」，解析失败回落缺省、
      // 绝不因为新字段丢掉整条。`enabled` 仍是唯一的注入开关（过期逻辑不在本批）。
      expiresAt: rawExpiresAt !== undefined && rawExpiresAt > 0 ? Math.round(rawExpiresAt) : null,
      disabledAt: rawDisabledAt !== undefined && rawDisabledAt > 0 ? Math.round(rawDisabledAt) : null,
    }
    const existing = byIndex.get(id)
    if (existing === undefined) {
      byIndex.set(id, entries.length)
      entries.push(entry)
    } else {
      entries[existing] = entry
    }
  }
  return entries
}

/** 读偏好：settings 里的用户条目**整体覆盖**同 id 的内置条目（不是字段级合并）。 */
export function loadPreferences(db: DatabaseSync): PreferenceEntry[] {
  let stored: unknown = []
  try {
    const raw = getSetting(db, PREFERENCES_KEY)
    if (typeof raw === 'string' && raw !== '') {
      const parsed: unknown = JSON.parse(raw)
      const items = recordOf(parsed)?.items
      stored = Array.isArray(parsed) ? parsed : (Array.isArray(items) ? items : [])
    }
  } catch {
    stored = [] // 坏 JSON 当没有：偏好不能把协调者提示词搞崩。
  }
  const normalized = normalizePreferences(stored)
  const overridden = new Set(normalized.map(item => item.id))
  const seeds = PRESET_PREFERENCES.filter(item => !overridden.has(item.id))
  return normalizePreferences([...seeds, ...normalized])
}

/** 写偏好（覆盖式，与 plan_save 一致：一版、无版本对比/审批流）。 */
export function savePreferences(db: DatabaseSync, items: unknown): PreferenceEntry[] {
  const normalized = normalizePreferences(items)
  setSetting(db, PREFERENCES_KEY, JSON.stringify(normalized))
  return normalized
}

/** upsert 单条（同 id 覆盖）；返回写入后的全量。 */
export function upsertPreference(db: DatabaseSync, item: unknown): PreferenceEntry[] {
  const current = loadPreferences(db).filter(entry => entry.id !== text(recordOf(item)?.id))
  return savePreferences(db, [...current, item])
}

/** `setPreferenceEnabled` 的回执。 */
export type SetPreferenceEnabledResult =
  | { ok: false, reason: 'not_found', items: PreferenceEntry[] }
  | { ok: true, items: PreferenceEntry[] }

/** 开关单条内置偏好（用户条目也可以，语义一致）；停用/恢复同时维护 `disabledAt`（只做审计，不参与注入判定）。 */
export function setPreferenceEnabled(db: DatabaseSync, id: unknown, enabled: unknown): SetPreferenceEnabledResult {
  const target = text(id)
  const current = loadPreferences(db)
  const found = current.find(entry => entry.id === target)
  if (found === undefined) return { ok: false, reason: 'not_found', items: current }
  const on = enabled === true
  return {
    ok: true,
    items: savePreferences(db, current.map(entry => (entry.id === target
      ? { ...entry, enabled: on, disabledAt: on ? null : Date.now() }
      : entry))),
  }
}

/** 可注入的条目：全局 + 启用 + 适用于协调者（项目级偏好属于项目约定，按任务 target 匹配后随 task_detail 注入）。 */
const injectableOf = (items: readonly PreferenceEntry[]): PreferenceEntry[] => items
  .filter(entry => entry.enabled !== false)
  .filter(entry => text(entry.scope) === 'global')
  .filter(entry => entry.appliesTo === 'coordinator' || entry.appliesTo === 'both')

/**
 * 渲染偏好段（L1 第 4 段）。空则返回 `''`（整段消失，不留空标题）。
 *
 * 超限处理：按 priority 降序、同级按 addedAt 新的优先，**保留完整条目**（不切半句），
 * 并在段尾明确写出被截掉几条——「静默丢弃」会让用户以为偏好生效了。
 *
 * @param items `loadPreferences` 的结果
 */
export function renderPreferenceBlock(
  items: unknown,
  { maxItems = DEFAULT_MAX_ITEMS, maxChars = DEFAULT_MAX_CHARS }: PreferenceBudgetOptions = {},
): string {
  // 先归一化：出厂种子只写必要字段（id/category/priority/source/rule），scope/appliesTo/enabled
  // 走默认值；不归一化就会因为「scope 缺失」把整段种子筛掉（静默空段最难排）。
  const candidates = injectableOf(normalizePreferences(items))
    .slice()
    .sort((left, right) => right.priority - left.priority || right.addedAt - left.addedAt)
  if (candidates.length === 0) return ''
  const itemCap = Math.max(1, Math.floor(Number.isFinite(maxItems) ? maxItems : DEFAULT_MAX_ITEMS))
  const charCap = Math.max(1, Math.floor(Number.isFinite(maxChars) ? maxChars : DEFAULT_MAX_CHARS))
  const head = [
    '## 偏好（预制 + 用户保存，优先级低于上面的硬规则）',
    '',
    '以下是出厂预制或用户保存的默认取向，用来省掉重复交代；它们**不覆盖**上面的硬性规则、平台沙箱与审批门禁、',
    '工具可用性，也不覆盖 AGENTS.md 或用户当场的明确要求——冲突时以更硬、更具体的那条为准，并在回复里说明你按哪条做。',
  ]
  const kept: string[] = []
  let chars = head.join('\n').length
  for (const entry of candidates) {
    if (kept.length >= itemCap) break
    const line = `- [${CATEGORY_LABEL[entry.category] ?? '通用'}] ${entry.rule}`
    if (kept.length > 0 && chars + line.length + 1 > charCap) break
    // 第一条无论多长都要留下（否则整段可能因为一条超长规则变成空段）。
    kept.push(line)
    chars += line.length + 1
  }
  const omitted = candidates.length - kept.length
  const lines = [...head, '', ...kept]
  if (omitted > 0) lines.push('', `（另有 ${omitted} 条偏好因超限未展示：提高 preferencesMaxChars 或停用部分条目）`)
  return lines.join('\n')
}

// ---- 子会话注入（task_detail）：派发时偏好快照 --------------------------------------------
//
// 背景（2026-11-29）：偏好原来只进协调者 L1（每回合重渲染），子会话一条都看不到——派发之后的
// 回合里没有「谁来遵守」的通道。这里在 task_detail 里直接给一份**派发时快照**：
// 只取**项目偏好**（memories 里 target 目录的 `preference` 行）；全局偏好是协调者的行为取向，
// 只进 L1、不注入子会话（实测注入 worker 会误导子会话，2026-11-29 收窄）。
// 预算比 L1 小一档（详情不是 policy），口径仍是「单条整条注入或整条跳过」。
/** 子会话注入预算：条数安全阀（8）+ 码点为主约束（800）。 */
export const WORKER_MAX_ITEMS = 8
export const WORKER_MAX_CHARS = 800
/** 项目偏好行只有 `created_at`：优先级取归一化默认值（50），实际排序由 `addedAt`（新近优先）决定。 */
const PROJECT_PREFERENCE_PRIORITY = 50

/** 预算按**码点**算（不是 UTF-16 单元）：一条带 emoji 的规则不该按 2 字吃预算。 */
const codePoints = (value: unknown): number => [...String(value ?? '')].length

/** 去重键：多个目录键 / 历史重复行可能给出同一条文字，按文字归一后只留先到的那条。 */
const ruleKeyOf = (rule: unknown): string => String(rule ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

/** 派发时的一条项目偏好快照。 */
export interface TaskPreferenceItem {
  source: 'project'
  rule: string
  priority: number
  addedAt: number
}

/**
 * 派发时的偏好候选：**只有项目偏好**（memories 里这些目录的 live `preference` 行）。
 *
 * 全局偏好（settings 里的条目）不进这里：它是协调者的行为取向，只注入 L1 提示词；
 * 实测把它注入 worker 会让子会话按协调者的派发口径行动，反而不是它该看的。
 * @param db 台账
 * @param projectDirs 任务的工作目录（`target_dir` / `brief.target`，可多个）
 */
export function loadTaskPreferences(db: DatabaseSync, projectDirs: unknown = [], now = Date.now()): TaskPreferenceItem[] {
  const keys = [...new Set((Array.isArray(projectDirs) ? projectDirs : [projectDirs])
    .map(value => text(value))
    .filter(value => value !== '')
    .map(value => projectKeyOf(value)))]
  const items: TaskPreferenceItem[] = []
  const seen = new Set<string>()
  const push = (entry: TaskPreferenceItem): void => {
    const key = ruleKeyOf(entry.rule)
    if (key === '' || seen.has(key)) return
    seen.add(key)
    items.push(entry)
  }
  if (keys.length > 0) {
    try {
      const rows = db.prepare(`SELECT text, created_at FROM memories
        WHERE project_key IN (${keys.map(() => '?').join(', ')}) AND kind = 'preference' AND ${MEMORY_LIVE_SQL}
        ORDER BY created_at DESC, rowid DESC`).all(...keys, now)
      for (const row of rows) {
        const record = recordOf(row)
        if (record === undefined) continue
        push({
          source: 'project',
          rule: text(record.text),
          priority: PROJECT_PREFERENCE_PRIORITY,
          addedAt: Number(record.created_at) || 0,
        })
      }
    } catch { /* 台账暂时不可用：少一段偏好，不影响详情其它字段 */ }
  }
  return items
}

/**
 * 渲染 task_detail 的「项目偏好」段（派发时快照）。
 *
 * - 无候选 → `''`（整段消失，不留空标题/空行）；
 * - 按 priority 降序、同级 `addedAt` 新的优先；
 * - 预算按条目累加：最多 `maxItems` 条且整段（含省略提示）≤ `maxChars` 码点；
 * - **单条整条注入或整条跳过**，绝不截断单条文字；放不下的条数在段尾写清「另有 N 条未注入」。
 * @param items `loadTaskPreferences` 的结果
 */
export function renderTaskPreferenceBlock(
  items: unknown,
  { maxItems = WORKER_MAX_ITEMS, maxChars = WORKER_MAX_CHARS }: PreferenceBudgetOptions = {},
): string {
  const candidates = (Array.isArray(items) ? items : [])
    .map(item => recordOf(item))
    .filter((record): record is Record<string, unknown> => record !== undefined && text(record.rule) !== '')
    .sort((left, right) => Number(right.priority ?? 0) - Number(left.priority ?? 0)
      || Number(right.addedAt ?? 0) - Number(left.addedAt ?? 0))
  if (candidates.length === 0) return ''
  const itemCap = Math.max(1, Math.floor(Number.isFinite(maxItems) ? maxItems : WORKER_MAX_ITEMS))
  const charCap = Math.max(1, Math.floor(Number.isFinite(maxChars) ? maxChars : WORKER_MAX_CHARS))
  // 首行自带「整条注入」与「需要完整/最新偏好可用 context 读取项目记忆」两句：段在提示就在，不另起提示行。
  const head = `【项目偏好】派发时快照（最多 ${itemCap} 条 / ${charCap} 码点，按 priority 高优先、同级新近优先）`
    + '：单条整条注入、不截断；需要完整/最新偏好可用 context({ mode: \'project\' }) 读取项目记忆。'
  const footer = (omitted: number): string => `（另有 ${omitted} 条未注入：超出 ${itemCap} 条 / ${charCap} 码点预算，整条跳过）`
  const render = (kept: readonly string[], omitted: number): string => (
    [head, ...kept, ...(omitted > 0 ? [footer(omitted)] : [])].join('\n')
  )
  const kept: string[] = []
  let chars = codePoints(head)
  for (const entry of candidates) {
    if (kept.length >= itemCap) break
    // 快照只含项目偏好（全局偏好只进 L1），标签固定写「项目」。
    const line = `- [项目] ${text(entry.rule)}`
    // 第一条也不破预算：单条自己就超过预算时整条跳过（宁可不注入，也不截半句）。
    if (chars + 1 + codePoints(line) > charCap) break
    kept.push(line)
    chars += 1 + codePoints(line)
  }
  let omitted = candidates.length - kept.length
  // 省略提示也要在预算内：放不下就再整条丢最后一条（不放宽上限、不截断文字）。
  while (omitted > 0 && codePoints(render(kept, omitted)) > charCap && kept.length > 0) {
    kept.pop()
    omitted = candidates.length - kept.length
  }
  return render(kept, omitted)
}

/** `memory_note` 的返回文案：说清这条偏好去了哪儿、会不会生效、预算多少，别让人以为「记了就生效」。 */
export const preferenceSavedHint = (title: unknown): string => `已保存为协调者偏好（${title ?? '全局'}）：`
  + '每回合注入协调者提示词，改完下一回合生效；它不进 memories（context 检索查不到，避免两份真相）。'
  + `注入预算：最多 ${DEFAULT_MAX_ITEMS} 条 / ${DEFAULT_MAX_CHARS} 字（超出部分不注入，界面上仍保留）；`
  + '要停用请 memory_note({ action: \'forget\', id: \'<偏好 id>\' })（软停用、可恢复；重写同一句即恢复注入）。'

/** 项目偏好的返回文案：走 memories，按任务 target 目录匹配后随 task_detail 注入，不进协调者提示词。 */
export const projectPreferenceSavedHint = (title: unknown): string => `已保存为项目偏好（${title ?? '本项目'}）：`
  + `派发到该目录的任务会在 task_detail 里看到它（最多 ${WORKER_MAX_ITEMS} 条 / ${WORKER_MAX_CHARS} 码点快照）；`
  + '不进协调者提示词（协调者没有单一项目上下文）。'

/** 偏好条数/字数的生效预算摘要（返回给协调者，让「超限被截」可见）。 */
export function preferenceBudgetLine(
  items: unknown,
  { maxItems = DEFAULT_MAX_ITEMS, maxChars = DEFAULT_MAX_CHARS }: PreferenceBudgetOptions = {},
): string {
  const injectable = injectableOf(normalizePreferences(items))
  return `当前 ${injectable.length} 条可注入偏好（上限 ${maxItems} 条 / ${maxChars} 字）`
}

// ---- 旧全局偏好迁移（审计 §2.5 缺陷 3 + §7 第 7 条） --------------------------------
//
// 背景：0.19.0 之前 `memory_note(kind:'preference', 不传 project)` 写的是 memories 的 global 行，
// 渲染侧却只读 `settings.orchestrator_preferences` → 那 3 条「记了却永不生效」的死数据（实测 11-15 写的
// present 展示数量 / 汇报用任务名）。这里启动时一次性搬进 settings，并用幂等标记保证只跑一次。
//
// 两个细节（都是审计点名的）：
//   1. **取更正后的版本**：旧数据里 present 有两条（1–2 与后来的「更正上一条…1–4」）。迁移时把带更正
//      标记的那条视为旧条目的替代（共享关键 token ≥3 判同主题），设置里只留更正版。
//   2. **不双写**：写到 settings 成功后把这些 global preference 行从 memories 删掉（否则 context 检索
//      会同时看到 1–2 和 1–4 两条互相打架的「事实」）。删了什么写进日志，可回查。
export const PREFERENCES_MIGRATED_KEY = 'orchestrator_preferences_migrated'
/** 更正标记：出现这些词的那条视为对前面某条规则的修订。 */
const CORRECTION_MARKER = /(更正|修正|纠正|推翻|不再用)/

// 主题分词/相似度口径单源在 `src/fact-text.js`（与记忆共用）；这里只留偏好侧「共享词计数」：
const sharedTokenCount = (left: unknown, right: unknown): number => (
  overlapOfTokenSets(new Set(topicTokens(left)), new Set(topicTokens(right))).shared
)

// ---- 写入查重与冲突回执（B 方案 ②④，评估 §四） ---------------------------------------------
//
// 钩子只挂在 `memory_note` 的**唯一写入点**（`src/tools.ts` 的全局偏好分支），不进读路径：
// 存量重复不能因为一次读就静默消失（与 `renderPreferenceBlock` 的 omitted 提示同一取向）。

/** `findSimilarPreference` 的判定结果（只判定，动作由调用方决定）。 */
export interface PreferenceDuplicateMatch {
  level: 'exact' | 'near' | null
  match: unknown
}

/**
 * 写入查重（②）：L0 归一化全等 / L1 高相似（Jaccard ≥ 0.90 且数字 token 全等）。
 *
 * 判定口径单源在 `src/fact-text.js` 的 `assessDuplicate`（与记忆共用分词、数字守卫与近重复阈值）；
 * 这里只绑定偏好条目的取文本方式，**动作**由调用方分支：
 * - L0 命中：调用方**覆盖原条目**（保留原 id，不新增）；
 * - L1 命中：调用方**拒绝新增**，回执候选（id + 首 30 字），要覆盖先 `memory_note({action:'forget', id})`。
 * @param items 判重范围：`loadPreferences(db)` 全量（含出厂种子与已停用条）
 * @param rule 待写入的规则
 */
export function findSimilarPreference(items: unknown, rule: unknown): PreferenceDuplicateMatch {
  const candidate = text(rule)
  if (candidate === '') return { level: null, match: null }
  return assessDuplicate(candidate, Array.isArray(items) ? items : [], {
    getText: (entry: { rule?: unknown } | null | undefined) => text(entry?.rule),
    exactKeyOf: exactDuplicateKey,
  })
}

/**
 * 冲突回执（④）：新条带更正词、且与某条既有偏好共享主题词 ≥3 → 返回该条（**只提示、不阻断、不自动取代**）。
 *
 * 不建 L1 硬规则指纹库：维护成本高且漂移无门禁；自动取代在分词误判时不可逆。
 * @param items 既有偏好（`loadPreferences(db)` 全量，调用方负责排除自身）
 * @param rule 待写入的规则
 * @returns 疑似被改写/推翻的条目
 */
export function findCorrectionTarget(items: unknown, rule: unknown): unknown {
  const candidate = text(rule)
  if (candidate === '') return null
  if (!CORRECTION_MARKER.test(candidate) && !FACT_CORRECTION_MARKER.test(candidate)) return null
  const list = Array.isArray(items) ? items : []
  const index = bestCorrectionTarget(list, candidate)
  return index >= 0 ? list[index] : null
}

/** 在已保留条目里找「最像被更正」的那条：共享关键词 ≥3 才认。 */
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

/** `migrateLegacyPreferences` 的可注入依赖。 */
export interface MigrateLegacyPreferencesOptions {
  db?: DatabaseSync
  log?: (event: string, fields?: { detail?: Record<string, unknown> }) => void
  now?: number
}

/** `migrateLegacyPreferences` 的回执。 */
export interface MigrateLegacyPreferencesResult {
  migrated: number
  skipped: boolean
  reason?: string
  rules?: string[]
  deletedMemories?: number
  superseded?: string[]
}

/** 迁移中的旧偏好候选（memories 的 global preference 行）。 */
interface LegacyPreferenceCandidate {
  id: string
  rule: string
  createdAt: number
}

/**
 * 把 memories 里的 global preference 一次性迁进 settings（幂等：`settings.orchestrator_preferences_migrated`）。
 */
export function migrateLegacyPreferences({
  db,
  log = () => {},
  now = Date.now(),
}: MigrateLegacyPreferencesOptions = {}): MigrateLegacyPreferencesResult {
  if (db === undefined) return { migrated: 0, skipped: true, reason: 'settings-unavailable' }
  let marker = ''
  try {
    marker = text(getSetting(db, PREFERENCES_MIGRATED_KEY))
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
  const candidates: LegacyPreferenceCandidate[] = rows
    .map(row => {
      const record = recordOf(row)
      return {
        id: String(record?.id ?? ''),
        rule: text(record?.text),
        createdAt: Number(record?.created_at) || 0,
      }
    })
    .filter(item => item.rule !== '')
  const stamp = new Date(now).toISOString()
  const finish = (result: MigrateLegacyPreferencesResult): MigrateLegacyPreferencesResult => {
    try { setSetting(db, PREFERENCES_MIGRATED_KEY, stamp) } catch { /* 标记写不进去就下次再跑（迁移是幂等的） */ }
    return result
  }
  // 没有旧数据就**什么都不写**（连标记也不写）：加载插件不该为了「扫了一遍」去动 settings。
  // 没有旧行时再跑一次也只是同一条 SELECT，代价可忽略。
  if (candidates.length === 0) return { migrated: 0, skipped: false, reason: 'no-legacy', rules: [] }

  // 1) 去重 + 更正合并：同一文本只留最新一条；带更正标记的替换掉它指向的旧条目。
  const kept: LegacyPreferenceCandidate[] = []
  const superseded: LegacyPreferenceCandidate[] = []
  for (const item of candidates) {
    if (CORRECTION_MARKER.test(item.rule)) {
      const target = bestCorrectionTarget(kept, item.rule)
      if (target >= 0) {
        // bestCorrectionTarget 返回 kept 的有效下标，splice 必然取出元素。
        superseded.push(kept.splice(target, 1)[0]!)
      }
    }
    const duplicate = kept.findIndex(entry => entry.rule === item.rule || exactDuplicateKey(entry.rule) === exactDuplicateKey(item.rule))
    if (duplicate >= 0) {
      // findIndex 命中的下标必然存在。
      if (item.createdAt >= kept[duplicate]!.createdAt) kept[duplicate] = item
      continue
    }
    kept.push(item)
  }

  // 2) 写 settings（一条失败不拦其它条；有失败就不写标记、不删 memories，下次启动重试）。
  let migrated = 0
  for (const item of kept) {
    try {
      upsertPreference(db, {
        id: `p-${createHash('sha256').update(item.rule).digest('hex').slice(0, 8)}`,
        category: 'general',
        rule: item.rule,
        scope: 'global',
        appliesTo: 'coordinator',
        priority: 50,
        source: 'user',
        addedAt: item.createdAt || now,
      })
      migrated += 1
    } catch { /* 单条写失败：不写标记，下次重试 */ }
  }
  if (migrated !== kept.length) {
    return { migrated, skipped: false, reason: 'partial', rules: kept.map(item => item.rule) }
  }

  // 3) 搬走后的旧行从 memories 删掉（含被更正掉的旧版）：settings 是唯一事实源，不留两份真相。
  let deletedMemories = 0
  try {
    const remove = db.prepare('DELETE FROM memories WHERE id = ?')
    for (const item of candidates) deletedMemories += Number(remove.run(item.id).changes) || 0
  } catch { /* 删不掉就留着：settings 已生效，下次启动标记已在，不会再迁一次 */ }

  log('memory.preferences.migrated', {
    detail: {
      migrated,
      deletedMemories,
      rules: kept.map(item => item.rule),
      superseded: superseded.map(item => item.rule),
    },
  })
  return finish({
    migrated,
    skipped: false,
    rules: kept.map(item => item.rule),
    deletedMemories,
    superseded: superseded.map(item => item.rule),
  })
}

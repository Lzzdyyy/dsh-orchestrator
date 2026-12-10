// 工作区推断：按任务标题/目标匹配已注册工作区的显示名与路径末段。
// 规则（增量计划）：精确名优先；只在最高命中层里取结果；唯一命中才用，多命中列候选，绝不猜。

/** 任务侧输入（标题/目标，字段按 unknown 收窄）。 */
export interface WorkspaceMatchBrief {
  title?: unknown
  goal?: unknown
}

/** 一个已注册工作区（`workspaceRegistry.list()` 的行；这里只读 id/title/path）。 */
export interface WorkspaceRecord {
  id?: string
  title?: string
  path?: string
}

/** 多命中时下发的候选（字段与 `InferredWorkspace` 一致）。 */
export interface WorkspaceCandidate {
  id?: string
  title?: string
  path?: string
}

/** 推断结果：唯一命中给 workspace（可能是 undefined），多命中给 candidates。 */
export type WorkspaceTarget =
  | { ok: true; workspace: WorkspaceRecord | undefined }
  | { ok: false; candidates: WorkspaceCandidate[] }

const normalize = (value: unknown): string => typeof value === 'string' ? value.trim().toLowerCase() : ''
const compact = (value: string): string => value.replace(/[^a-z0-9]+/g, '')
// 显式用中文排序，避免 Linux runner 的默认 locale（en-US）把「项目甲/项目乙」排反。
const titleCollator = new Intl.Collator('zh-CN', { sensitivity: 'base' })

/** 纯 ASCII 键要求至少 3 个字母数字，CJK 等键至少 2 个字，避免 `ai`/`main` 这类短词误命中。 */
const isMatchable = (key: string): boolean => {
  if (key === '') return false
  if (/^[\x00-\x7f]+$/.test(key)) return compact(key).length >= 3
  return key.length >= 2
}

/** 跨平台取路径末段：`C:\a\b` 与 `/a/b` 都返回 `b`。 */
export function pathTail(path: unknown): string {
  return String(path ?? '').split(/[\\/]+/).filter(Boolean).at(-1) ?? ''
}

// 通用词末段不参与「路径末段」匹配（显示名照常参与），否则 `...\workspace` 的 workspace
// 会把任何提到 workspace 的任务都算命中。按归一化后的末段**全等**判断，不误伤 `default-workspace`。
const GENERIC_TAILS = new Set(['workspace', 'documents', 'document', 'desktop', 'default', 'src', 'app', 'tmp'])

// 全等匹配用全部非空键（2 字 title 全等也应命中）；子串匹配才用长度过滤防误伤。
const keysOf = (workspace: WorkspaceRecord): Set<string> => {
  const keys = new Set<string>()
  const titleKey = normalize(workspace?.title)
  if (titleKey !== '') keys.add(titleKey)
  const tailKey = normalize(pathTail(workspace?.path))
  if (tailKey !== '' && !GENERIC_TAILS.has(tailKey)) keys.add(tailKey)
  return keys
}

/** 命中条目（工作区 + 命中的键集合）。 */
interface MatchEntry {
  workspace: WorkspaceRecord
  keys: Set<string>
}

/** 带命中集合的候选条目（子串层消歧用）。 */
interface HitEntry extends MatchEntry {
  hits: Set<string>
}

export function inferWorkspaceTarget(
  brief: WorkspaceMatchBrief = {},
  workspaces: readonly WorkspaceRecord[] = [],
): WorkspaceTarget {
  const fields = [normalize(brief.title), normalize(brief.goal)].filter(Boolean)
  const hay = fields.join('\n')
  const entries: MatchEntry[] = []
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (workspace === null || typeof workspace !== 'object' || workspace.id === undefined) continue
    const keys = keysOf(workspace)
    if (keys.size === 0) continue
    entries.push({ workspace, keys })
  }

  const exact: HitEntry[] = []
  const substring: HitEntry[] = []
  for (const entry of entries) {
    const equal = fields.filter(field => entry.keys.has(field))
    if (equal.length > 0) {
      exact.push({ ...entry, hits: new Set(equal) })
      continue
    }
    if (hay === '') continue
    const hits = new Set([...entry.keys].filter(key => isMatchable(key) && hay.includes(key)))
    if (hits.size > 0) substring.push({ ...entry, hits })
  }

  // 包含消歧（只在子串层）：某个命中的**全部**匹配文本都被另一命中的某个文本严格包含 → 它是更泛的那条，丢掉。
  // 严格包含要求 key 不相等，所以两个同名工作区（key 相同）都保留、仍走候选。
  const strictlyContainedIn = (entry: HitEntry, other: HitEntry): boolean => [...entry.hits].every(key =>
    [...other.hits].some(otherKey => otherKey !== key && otherKey.includes(key)))
  const pick: HitEntry[] = exact.length > 0
    ? exact
    : substring.filter((entry, index) => !substring.some((other, otherIndex) =>
      otherIndex !== index && strictlyContainedIn(entry, other)))
  if (pick.length === 0) return { ok: true, workspace: undefined }
  if (pick.length === 1) return { ok: true, workspace: pick[0]!.workspace }
  const candidates = pick
    .map(({ workspace }) => ({
      id: workspace.id,
      title: typeof workspace.title === 'string' ? workspace.title : pathTail(workspace.path),
      path: workspace.path,
    }))
    .sort((a, b) => titleCollator.compare(String(a.title), String(b.title)))
  return { ok: false, candidates }
}

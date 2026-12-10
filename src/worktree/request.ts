// worktree 结构化请求：`task_create` 的 worktree* 字段 → 校验 + 机械映射（纯函数，不读文件、不跑 git）。
//
// v2 口径（master-plan §4）：声明只有两处 —— profile 配置 `worktreePolicy`（用户级默认）与
// `task_create.worktree*` 字段（任务级决定）。插件**不读** AGENTS.md、**不解析**自然语言、**不缓存**指令文件；
// 「要不要建 / 基线 / 分支名」由协调者判断（DSH 负责把用户指引注入给它），插件只做校验与执行。
//
// 本模块只放纯映射与文案，交给 tools.ts（创建期）与 queue/worktree（派发期）共用，
// 避免「工具层一套、派发层一套」两处口径（R11/R19 的来源）。
import { branchNameLooksValid } from './service.ts'
import { text as trim } from '../util.ts'
// 状态事实源在叶子模块（无依赖），这里 re-export 保持既有 import 路径可用。
export {
  WORKTREE_STATES, WORKTREE_STATE_CAPS, WORKTREE_CAP_KEYS, WORKTREE_TRANSITIONS,
  canWorktreeTransition, nextWorktreeState, worktreeHasCap, worktreeStatesWith, worktreeStatesWithout,
} from './facts.ts'
import {
  WORKTREE_STATES, worktreeHasCap, type WorktreeState,
} from './facts.ts'

/** 有限取值的隔离来源：协调者传字段 / 配置兜底 / 都没说。 */
export type WorktreeSource = 'task' | 'config' | 'default'

/** worktreeMode 的两值。 */
export type WorktreeMode = 'new' | 'continue'

/** worktreeCleanup 的三档。 */
export type WorktreeCleanup = 'off' | 'checkout-only' | 'full'

/** 校验后的结构化请求（交给创建期/派发期共用）。 */
export interface WorktreeRequest {
  worktree: boolean | undefined
  worktreeBase: string | undefined
  worktreeBranch: string | undefined
  mode: WorktreeMode
  cleanup: WorktreeCleanup
  implicit: boolean
}

/** `parseWorktreeRequest` 的结果：接受（带请求）或拒绝（带原因）。 */
export type ParseWorktreeRequestResult =
  | { ok: true; request: WorktreeRequest }
  | { ok: false; error: string }

/** 任意台账行/工具入参的 worktree 相关键（字段按读取处收窄）。 */
export interface WorktreeTaskLike {
  id?: unknown
  worktree_state?: unknown
  worktree_base?: unknown
  worktree_branch?: unknown
  worktree_path?: unknown
  worktree_mode?: unknown
  worktree_source?: unknown
  repo_root?: unknown
  group_id?: unknown
  error?: unknown
  brief?: { worktreeCleanup?: unknown; [key: string]: unknown } | null
}

/** `decideWorktreeIntent` 的四种动作（判别联合）。 */
export type WorktreeIntentResult =
  | { action: 'reject'; code: string; source: WorktreeSource; error: string }
  | { action: 'reuse'; source: WorktreeSource; path: string; branch: string; repoRoot: string | null; reuseTaskId: string | null; hint: string }
  | { action: 'none'; source: WorktreeSource; hint: string }
  | { action: 'resolve'; source: WorktreeSource; hint: string; base: string | undefined; branch: string | undefined; mode: WorktreeMode | undefined }

/** `decideWorktreeFacts` 的四种动作（判别联合）。 */
export type WorktreeFactsResult =
  | { action: 'degrade'; source: string; code: unknown; hint: string }
  | { action: 'reject'; code: string; source: string; candidates: Array<string | undefined>; defaultBranch: string | undefined; error: string }
  | { action: 'ask'; source: string; defaultBranch: string | undefined; n: number; candidates: Array<string | undefined>; hint: string }
  | { action: 'create'; source: string; base: string; branch: string | undefined }

/** 通知条目里的 worktree 块。 */
export interface WorktreeNotice {
  state: unknown
  branch: unknown
  path: unknown
  error: unknown
}

/** 状态文案（面板 / task_status / 通知共用）。 */
export const WORKTREE_STATE_LABEL: Readonly<Record<WorktreeState, string>> = Object.freeze({
  none: '未隔离',
  requested: '待建检出',
  created: '已隔离',
  reused: '复用已有检出',
  degraded: '已降级（不是 git 仓库）',
  rejected: '隔离被拒绝',
  failed: '隔离创建失败',
  cleaned: '检出已清理',
})

/** 约定式分支名的 type 白名单（11 个）：第二段 slug 由协调者按任务内容取，插件不猜、不写死。 */
export const BRANCH_TYPES: readonly string[] = Object.freeze([
  'feat', 'fix', 'docs', 'refactor', 'chore', 'test', 'perf', 'build', 'ci', 'style', 'revert',
])
/** slug：小写 ASCII kebab（单词间单个连字符，不许大写/下划线/点/首尾或连续连字符）。 */
const BRANCH_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const BRANCH_SLUG_MAX = 40
// 全名长度不用单独设限：type 最长 7（refactor）+ '/' + slug ≤40 → 最坏 49 字符，天然低于 git 的实用上限。

/**
 * 命名规则说明：错误文案与协调者 L1 提示词共用同一批事实（类型清单只有这一处）。
 * 不带句末句号——工具层返回时会补一个「。」。
 */
const BRANCH_FORMAT_HINT = '隔离任务的分支名由你按 <type>/<slug> 传入（插件不再默认 orch/<taskId>、不猜名字、不自动改名）。'
  + `type 白名单：${BRANCH_TYPES.join(' | ')}；`
  + `slug：小写 ASCII kebab（1–${BRANCH_SLUG_MAX} 字符，如 login-retry）。`
  + '正例：worktreeBranch: "fix/mirror-poll-cache"；反例：worktreeBranch: "orch/t-1a2b3c4d"（旧默认，不再接受）'

export const WORKTREE_POLICIES: readonly string[] = Object.freeze(['required', 'auto', 'off'])
const WORKTREE_MODES: readonly WorktreeMode[] = Object.freeze(['new', 'continue'])
const WORKTREE_CLEANUPS: readonly WorktreeCleanup[] = Object.freeze(['off', 'checkout-only', 'full'])

export const REQUIRED_SKIP_HINT = '配置声明 required，但本次未隔离（协调者判断）；若属漏传请重派'
export const OFF_BUILD_HINT = '配置声明 off，按协调者要求建了隔离（不拦截）'
export const IMPLICIT_HINT = '按 worktree 相关字段推定要隔离（未显式传 worktree:true）'
export const DEGRADE_HINT = '目标不是 git 仓库，隔离已降级为普通模式；产物落在你当前工作树'
const NO_CHECKOUT_HINT = '没有可复用的检出：改 worktreeMode="new" 或先派一个任务'
export const CLEANUP_HINT = 'worktreeCleanup 默认 "off"（检出与分支都保留）；"checkout-only" 只删检出、保留分支；"full" 连分支一起删'
/** 缺 worktreeBranch 的拒绝文案（worktreePolicy=required 兜底时同样适用：配置不包办名字）。 */
export const BRANCH_REQUIRED_HINT = `worktreeBranch 必填：${BRANCH_FORMAT_HINT}`

/** 多分支时给协调者的引导（天数来自 config.worktreeRecentDays）。 */
export const askBranchHint = (days: unknown): string => `仓库里近 ${days} 天有多个活跃分支：请 ask_user_question 让用户选基线，再带 worktreeBase 重调 task_create（本次未创建任务）`

/** 面板 / 任务卡小标：只有真的隔离了才出现。 */
const WORKTREE_LIST_MARKER = '隔离'

/** 状态收窄。 */
const isWorktreeState = (value: unknown): value is WorktreeState =>
  typeof value === 'string' && (WORKTREE_STATES as readonly string[]).includes(value)

/**
 * 约定式分支名校验：返回 `''`（合法）或一句原因。
 * 先过 git 词法（`branchNameLooksValid`），再判 type 白名单 + kebab slug + 长度。
 * 只作用于 `task_create` 入参；台账里既有的 `orch/*` 分支名不回扫、不影响复用与清理。
 */
export function branchNameProblem(name: unknown): string {
  if (typeof name !== 'string') return '必须是字符串'
  if (name.trim() === '') return '不能为空'
  if (name !== name.trim()) return '两侧不能有空白'
  if (!branchNameLooksValid(name)) {
    return '不能含空格/~^:?*[\\、不能以 - 或 / 开头、不能以 / 或 . 结尾、不能出现 .. 或 .lock'
  }
  const slash = name.indexOf('/')
  if (slash === -1) return `缺少 <type>/ 前缀（type 白名单：${BRANCH_TYPES.join(' | ')}）`
  const type = name.slice(0, slash)
  const slug = name.slice(slash + 1)
  if (!BRANCH_TYPES.includes(type)) {
    return `type "${type}" 不在白名单（${BRANCH_TYPES.join(' | ')}）；旧默认 orch/<taskId> 不再接受`
  }
  if (slug === '') return 'slug 不能为空'
  if (!BRANCH_SLUG_RE.test(slug)) return 'slug 只能是小写 ASCII 字母/数字与单个连字符（如 login-retry）'
  if (slug.length > BRANCH_SLUG_MAX) return `slug 最长 ${BRANCH_SLUG_MAX} 字符（当前 ${slug.length}）`
  return ''
}

/** `task_create` 的 worktree* 参数 → 结构化请求（类型错立刻拒绝，不猜）。 */
export function parseWorktreeRequest(args: {
  worktree?: unknown
  worktreeBase?: unknown
  worktreeBranch?: unknown
  worktreeMode?: unknown
  worktreeCleanup?: unknown
} = {}): ParseWorktreeRequestResult {
  const raw = args?.worktree
  let worktree: boolean | undefined
  if (raw === undefined || raw === null) worktree = undefined
  else if (typeof raw === 'boolean') worktree = raw
  else {
    return {
      ok: false,
      error: 'worktree 只接受布尔值 true/false：字符串 "true" 不生效，v1 的 "auto" 已取消（要不要隔离由你按用户指引判断后显式传）',
    }
  }
  const baseRaw = args?.worktreeBase
  let base: string | undefined
  if (baseRaw === undefined || baseRaw === null || baseRaw === '') base = undefined
  else if (typeof baseRaw === 'string') base = baseRaw.trim()
  else return { ok: false, error: 'worktreeBase 必须是分支名/commit-ish 字符串（缺省 "default"）' }

  const branchRaw = args?.worktreeBranch
  let branch: string | undefined
  if (branchRaw === undefined || branchRaw === null || branchRaw === '') branch = undefined
  else if (typeof branchRaw === 'string') {
    const problem = branchNameProblem(branchRaw.trim())
    if (problem !== '') {
      return { ok: false, error: `worktreeBranch 不合法：${branchRaw}（${problem}）。${BRANCH_FORMAT_HINT}` }
    }
    branch = branchRaw.trim()
  } else return { ok: false, error: `worktreeBranch 必须是字符串（形如 <type>/<slug>）。${BRANCH_FORMAT_HINT}` }

  const modeRaw = args?.worktreeMode
  let mode: WorktreeMode = 'new'
  if (modeRaw !== undefined && modeRaw !== null && modeRaw !== '') {
    if (typeof modeRaw !== 'string' || !WORKTREE_MODES.includes(modeRaw as WorktreeMode)) {
      return { ok: false, error: `worktreeMode 只接受 ${WORKTREE_MODES.join(' / ')}` }
    }
    mode = modeRaw as WorktreeMode
  }

  const cleanupRaw = args?.worktreeCleanup
  let cleanup: WorktreeCleanup = 'off'
  if (cleanupRaw !== undefined && cleanupRaw !== null && cleanupRaw !== '') {
    if (typeof cleanupRaw !== 'string' || !WORKTREE_CLEANUPS.includes(cleanupRaw as WorktreeCleanup)) {
      return { ok: false, error: `worktreeCleanup 只接受 ${WORKTREE_CLEANUPS.join(' / ')}` }
    }
    cleanup = cleanupRaw as WorktreeCleanup
  }

  // 只给了 worktreeBase/Branch/Mode:continue 没传 worktree：按「要隔离」处理（防模型漏传把意图吃掉）。
  const implicit = worktree === undefined
    && (base !== undefined || branch !== undefined || mode === 'continue' || cleanup !== 'off')

  return { ok: true, request: { worktree, worktreeBase: base, worktreeBranch: branch, mode, cleanup, implicit } }
}

/** 台账行 → 请求快照（重派/面板复述用）。 */
export function requestOfTask(task: WorktreeTaskLike = {}): WorktreeRequest {
  const brief = task.brief ?? {}
  const cleanupRaw = trim(brief.worktreeCleanup)
  const cleanup: WorktreeCleanup = cleanupRaw === 'checkout-only' || cleanupRaw === 'full' ? cleanupRaw : 'off'
  return {
    worktree: typeof task.worktree_state === 'string' && task.worktree_state !== 'none' ? true : undefined,
    worktreeBase: trim(task.worktree_base) || undefined,
    worktreeBranch: trim(task.worktree_branch) || undefined,
    mode: task.worktree_mode === 'continue' ? 'continue' : 'new',
    cleanup,
    implicit: false,
  }
}

/** 是否隔离任务（台账列是唯一真相）。 */
export const isWorktreeTask = (task: WorktreeTaskLike | null | undefined): boolean => worktreeHasCap(task?.worktree_state, 'isolationTracked')

/**
 * 第一步机械映射：只看结构化字段 + 配置 + 互斥规则 + 台账里的可复用检出。
 * 不碰 git、不碰文件；返回 none / reuse / reject / resolve（resolve 还要物理事实）。
 */
export function decideWorktreeIntent({
  request = {},
  policy = 'auto',
  readOnly = false,
  planFirst = false,
  existingCheckout,
}: {
  request?: Partial<WorktreeRequest>
  policy?: string
  readOnly?: boolean
  planFirst?: boolean
  existingCheckout?: { taskId?: string; path?: string | null; branch?: string; repoRoot?: string | null }
} = {}): WorktreeIntentResult {
  const explicitTrue = request.worktree === true || request.implicit === true
  const source: WorktreeSource = request.worktree !== undefined || request.implicit === true
    ? 'task'
    : (policy === 'required' ? 'config' : 'default')

  // #6 只读任务不写文件，隔离没有意义；显式要隔离直接拒绝（不静默吞掉）。
  if (explicitTrue && readOnly === true) {
    return { action: 'reject', code: 'READONLY_CONFLICT', source, error: '只读任务（readOnly:true）不写文件，worktree 与 readOnly 互斥：要隔离就派可写任务。' }
  }
  // #7 计划阶段本来就只读：建了也写不进；批准后要隔离请重新派发。
  if (explicitTrue && planFirst === true) {
    return { action: 'reject', code: 'PLAN_CONFLICT', source, error: '计划阶段不建隔离（planFirst + worktree 互斥）；批准后如需隔离，请带 worktree:true 重新派发。' }
  }
  // #8 / #9 复用已有检出。
  if (request.mode === 'continue') {
    if (existingCheckout !== undefined && trim(existingCheckout.path) !== '') {
      return {
        action: 'reuse',
        source,
        path: trim(existingCheckout.path),
        branch: trim(existingCheckout.branch),
        repoRoot: typeof existingCheckout.repoRoot === 'string' && existingCheckout.repoRoot !== '' ? existingCheckout.repoRoot : null,
        reuseTaskId: existingCheckout.taskId ?? null,
        hint: `复用已有检出 ${trim(existingCheckout.path)}（分支 ${trim(existingCheckout.branch) || '未知'}）`,
      }
    }
    return { action: 'reject', code: 'NO_CHECKOUT', source, error: `${NO_CHECKOUT_HINT}。` }
  }
  // #1 / #2 / #3 / #4 缺省兜底：不传 → 按配置；显式 false 但配置 required → 只给 hint 不拦。
  if (!explicitTrue && request.worktree === undefined && policy !== 'required') {
    return { action: 'none', source: 'default', hint: '' }
  }
  if (request.worktree === false) {
    return { action: 'none', source: 'task', hint: policy === 'required' ? REQUIRED_SKIP_HINT : '' }
  }
  // #5 分支名必填：走到这里就是「真要建检出」（continue 复用已在上面返回）。
  // 名字归协调者（模型按任务内容取 `<type>/<slug>`）：插件不猜、不写死、不自动改名；
  // 配置 worktreePolicy=required 只决定「默认要不要隔离」，不包办名字，漏传同样拒绝。
  if (trim(request.worktreeBranch) === '') {
    return { action: 'reject', code: 'BRANCH_REQUIRED', source, error: BRANCH_REQUIRED_HINT }
  }
  const hint = policy === 'off' && request.worktree === true
    ? OFF_BUILD_HINT
    : (request.implicit === true ? IMPLICIT_HINT : '')
  return {
    action: 'resolve',
    source,
    hint,
    base: request.worktreeBase,
    branch: request.worktreeBranch,
    mode: request.mode,
  }
}

/**
 * 第二步机械映射：把物理事实（isRepo / 近 N 天分支数 / 基线是否存在）折成动作。
 * 结果：degrade / ask / reject(BASE_NOT_FOUND) / create。
 */
export function decideWorktreeFacts({
  intent = {},
  facts = {},
  baseExists,
  recentDays = 7,
}: {
  intent?: { source?: string; base?: string; branch?: string }
  facts?: {
    isRepo?: boolean
    reason?: unknown
    recentBranches?: Array<{ name?: string }>
    defaultBranch?: string
    needsBranchChoice?: boolean
    n?: number
    suggestedBase?: string
  }
  baseExists?: boolean
  recentDays?: number
} = {}): WorktreeFactsResult {
  if (facts.isRepo !== true) {
    return {
      action: 'degrade',
      source: intent.source ?? 'default',
      code: facts.reason ?? 'NOT_A_REPO',
      hint: DEGRADE_HINT,
    }
  }
  if (baseExists === false) {
    return {
      action: 'reject',
      code: 'BASE_NOT_FOUND',
      source: intent.source ?? 'default',
      candidates: (facts.recentBranches ?? []).map(item => item.name),
      defaultBranch: facts.defaultBranch,
      error: `worktreeBase 不存在：${intent.base ?? ''}；候选：${(facts.recentBranches ?? []).map(item => item.name).join('、') || facts.defaultBranch}`,
    }
  }
  if (trim(intent.base) === '' && facts.needsBranchChoice === true) {
    return {
      action: 'ask',
      source: intent.source ?? 'default',
      defaultBranch: facts.defaultBranch,
      n: facts.n ?? 0,
      candidates: (facts.recentBranches ?? []).map(item => item.name),
      hint: askBranchHint(recentDays),
    }
  }
  const base = trim(intent.base) !== '' ? trim(intent.base) : (trim(facts.suggestedBase) || trim(facts.defaultBranch) || 'default')
  return { action: 'create', source: intent.source ?? 'default', base, branch: intent.branch }
}

/**
 * 候选检出（同 group / 同 dependsOn 链上已建好且还在的），按「dependsOn 链 → 同 group」排序、去重。
 * 只做「哪些检出可复用」；「有没有被活跃任务占着」由调用方用 write/guard 的 `occupiesCheckout` 过滤
 * （同路径并发写的判定与 task_create/追问共用一组谓词，见 src/write/guard.ts）。
 */
export function reusableCheckoutCandidates<T extends WorktreeTaskLike>({
  tasks = [],
  groupId = null,
  dependsOn = [],
}: {
  tasks?: T[]
  groupId?: string | null
  dependsOn?: unknown
} = {}): T[] {
  const deps = new Set(Array.isArray(dependsOn) ? dependsOn : [])
  // 可复用的检出必须是「目录真的还在」的两种状态（cleaned 的目录已删，复用会拿到空目录）。
  const usable = (Array.isArray(tasks) ? tasks : []).filter(task => task?.worktree_path
    && worktreeHasCap(task.worktree_state, 'liveCheckout'))
  const upstream = usable.filter(task => deps.has(task.id))
  const sameGroup = groupId === null || groupId === undefined ? [] : usable.filter(task => task.group_id === groupId)
  const seen = new Set<unknown>()
  return [...upstream, ...sameGroup].filter(task => {
    if (seen.has(task.id)) return false
    seen.add(task.id)
    return true
  })
}

/** 第一个可复用的检出（`worktreeMode:'continue'` 的兼容入口；占用过滤在 tools.ts 做）。 */
export function findReusableCheckout({
  tasks = [],
  groupId = null,
  dependsOn = [],
}: {
  tasks?: WorktreeTaskLike[]
  groupId?: string | null
  dependsOn?: unknown
} = {}): { taskId: unknown; path: unknown; branch: string; repoRoot: unknown } | undefined {
  const pick = reusableCheckoutCandidates({ tasks, groupId, dependsOn })[0]
  if (pick === undefined) return undefined
  return {
    taskId: pick.id,
    path: pick.worktree_path,
    branch: typeof pick.worktree_branch === 'string' ? pick.worktree_branch : '',
    // 源仓库根：复用任务的 target 偏移要靠它换算（检出目录里同一个子目录）。
    repoRoot: pick.repo_root ?? null,
  }
}

/** 多分支候选清单（协调者 ask_user_question 用；插件不弹问、不落库）。 */
export function branchChoiceText({ decision = {}, title = '', days = 7 }: {
  decision?: { candidates?: unknown; n?: number; defaultBranch?: string }
  title?: string
  days?: number
} = {}): string {
  const candidates = Array.isArray(decision.candidates) ? decision.candidates : []
  const lines = [
    `「${title}」要建 worktree，但仓库里近 ${days} 天有 ${decision.n ?? candidates.length} 个活跃分支，基线需要你定：`,
    ...candidates.map(name => `- ${name}`),
    `- 用默认分支 ${decision.defaultBranch ?? '(未知)'}`,
  ]
  lines.push('请让用户选一个基线，再带 worktreeBase 重调 task_create（本次未创建任务、没占并发位）。')
  lines.push('要跳过隔离就直接传 worktree:false。')
  return lines.join('\n')
}

/** `task_create` 返回给协调者的隔离说明（一行一条，普通任务返回空数组）。 */
export function worktreeNoteLines(worktree: {
  state?: unknown
  branch?: unknown
  path?: unknown
  base?: unknown
  error?: unknown
  hint?: unknown
} = {}): string[] {
  const state = worktree.state
  const lines: string[] = []
  if (state === 'requested') {
    lines.push(`隔离：派发时新建分支 ${worktree.branch ?? '(待定)'}，检出 ${worktree.path ?? '(待定)'}，基线 ${worktree.base ?? 'default'}；产物在检出目录里，合并由你决定（插件不合并、不 push）。`)
  } else if (state === 'created') {
    lines.push(`隔离：新分支 ${worktree.branch}，检出 ${worktree.path}，基线 ${worktree.base ?? 'default'}。合并到你的工作树由你/用户决定（插件不合并、不 push）。`)
  } else if (state === 'reused') {
    lines.push(`隔离：复用已有检出 ${worktree.path}（分支 ${worktree.branch || '未知'}）。同一检出上的任务请用 dependsOn 串行，避免两个子会话写同一目录。`)
  } else if (state === 'degraded') {
    // 降级说明的唯一来源就是这一行（`decideWorktreeFacts` 给的 `hint` 是同一句 `DEGRADE_HINT`）。
    lines.push(`${DEGRADE_HINT}。`)
  } else if (state === 'failed') {
    lines.push(`隔离创建失败：${worktree.error ?? '未知原因'}。任务按失败处理，没有静默降级。`)
  } else if (state === 'cleaned') {
    lines.push(`隔离：检出已清理（${worktree.path ?? '-'}）。`)
  }
  // `hint` 只补充状态行没说的别的事实；degraded 已在上面的状态行说完，再追加就是同一句出现两次。
  if (state !== 'degraded' && typeof worktree.hint === 'string' && worktree.hint !== '') lines.push(`${worktree.hint}。`)
  return lines
}

/** `task_status` 的隔离行；非 worktree 任务返回 undefined（不追加，普通任务零字样）。 */
export function worktreeStatusLine(task: WorktreeTaskLike = {}): string | undefined {
  const state = task.worktree_state
  if (!isWorktreeState(state) || state === 'none') return undefined
  const sourceRaw = trim(task.worktree_source)
  const source: WorktreeSource = sourceRaw === 'task' || sourceRaw === 'config' ? sourceRaw : 'default'
  const sourceText = source === 'task' ? '协调者传字段' : (source === 'config' ? '配置兜底' : '都没说')
  const branch = trim(task.worktree_branch)
  const path = trim(task.worktree_path)
  const base = trim(task.worktree_base)
  if (worktreeHasCap(state, 'hasCheckout')) {
    const parts = [
      `隔离：${WORKTREE_STATE_LABEL[state]}`,
      branch === '' ? '分支 -' : `分支 ${branch}`,
      path === '' ? '检出 -' : `检出 ${path}`,
      base === '' ? '' : `基线 ${base}`,
      `决定 ${sourceText}`,
    ].filter(Boolean)
    if (state !== 'cleaned') parts.push('产物在检出目录里，合并由你决定')
    return parts.join('｜')
  }
  if (state === 'degraded') return `隔离：否（已降级：不是 git 仓库）｜决定 ${sourceText}`
  if (state === 'failed') return `隔离：创建失败｜原因 ${task.error ?? '未知'}｜决定 ${sourceText}`
  if (state === 'requested') return `隔离：待建检出（派发时建）｜基线 ${base || 'default'}｜分支 ${branch || '默认'}｜决定 ${sourceText}`
  return `隔离：${WORKTREE_STATE_LABEL[state]}｜决定 ${sourceText}`
}

/** `task_list` 行尾标记：只有检出还在才加「·隔离」（`liveCheckout` 能力；已清理的目录没了，不标）。 */
export function worktreeListMarker(task: WorktreeTaskLike = {}): string {
  const state = task.worktree_state
  return worktreeHasCap(state, 'liveCheckout') ? `·${WORKTREE_LIST_MARKER}` : ''
}

/** 通知条目里的 worktree 块（tools.task_report 与结算通知共用同一口径）。 */
export const notifyWorktreeOf = (task: WorktreeTaskLike | null | undefined): WorktreeNotice | undefined => (isWorktreeTask(task)
  ? {
    state: task?.worktree_state,
    branch: task?.worktree_branch ?? null,
    path: task?.worktree_path ?? null,
    error: task?.error ?? null,
  }
  : undefined)

/** `task_detail` 给子会话的隔离说明（只需知道「在哪个目录、在哪个分支」，不要它碰分支）。 */
export function worktreeDetailLines(task: WorktreeTaskLike = {}): string[] {
  // 只有「检出真的可写」的两个状态给这段说明；cleaned 的目录已经没了，说了会误导。
  if (!worktreeHasCap(task.worktree_state, 'liveCheckout')) return []
  const path = trim(task.worktree_path)
  const branch = trim(task.worktree_branch)
  return [
    `【worktree 隔离】检出目录 ${path || '(未知)'}｜分支 ${branch || '(未知)'}｜基线 ${trim(task.worktree_base) || 'default'}`,
    '- 你就在这份检出目录里干活：产物路径都落在它下面，用户的工作树里没有这些改动；合并/提交到主线由用户决定（除非任务目标或协调者明确授权，否则不切分支、不合并、不 push）。',
  ]
}

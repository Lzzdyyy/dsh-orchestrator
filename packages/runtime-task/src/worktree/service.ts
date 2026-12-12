// 子任务 worktree 隔离：宿主侧 git 能力 + 检出目录生命周期（实现体；对外走 src/worktree.ts 门面）。
//
// 判定「要不要建 / 基线 / 分支名」在协调者（结构化声明在 config.worktreePolicy + task_create.worktree*）；
// 本模块只做「校验 + 执行」：探测仓库事实、建/删检出、写 `.git/info/exclude`、把 target 换算到检出目录。
// 全部 git 调用走 execFile（参数数组、不经 shell），失败按 7 类落 `code`，让协调者能读懂原因。
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { setTaskWorktree } from '../../../runtime-core/src/ledger.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { worktreeHasCap, worktreeStateOf, worktreeStatesWith, type WorktreeState } from '../../../kernel/src/worktree/facts.ts'
import { errorMessage, text as trim } from '../../../kernel/src/util.ts'
import { LooseText } from '../../../runtime-core/src/write/boundary.ts'

const GIT_TIMEOUT_MS = 5000
const WORKTREES_DIR = join('.agents', 'worktrees')
const EXCLUDE_ENTRY = '.agents/'

/** 日志回调（事件体是边界：载荷由 WorktreeEventSchema 收口）。 */
type LogFn = (event: string, fields?: Record<string, unknown>) => void
const WorktreeEventSchema = z.object({ taskId: z.string().optional(), repoRoot: z.string().optional(), detail: z.record(z.string(), z.unknown()) })
const eventSink = (sink: LogFn) => (event: string, fields: z.input<typeof WorktreeEventSchema>): void => sink(event, WorktreeEventSchema.parse(fields))

/** 一条 git 命令的执行选项 / 结果（永不抛：缺失/超时/非零退出都归一成同一形状）。 */
export interface GitRunOptions { cwd?: string, signal?: AbortSignal, timeout?: number }
const GitRunResultSchema = z.object({ ok: z.boolean(), stdout: z.string(), stderr: z.string(), exitCode: z.number().nullable(), spawnError: z.string().nullable(), killed: z.boolean() })
export type GitRunResult = z.infer<typeof GitRunResultSchema>
export type GitRunner = (args: string[], options?: GitRunOptions) => Promise<GitRunResult>

/** 归一化的失败形状（7 类 `code` 之一）。 */
export interface GitFailure { ok: false, code: string, message: string, [key: string]: unknown }

/** 仓库事实（probeRepo 的结果）：不是仓库时只带分类码与文案；是仓库时探测字段全部必填。 */
const RepoFactsSchema = z.discriminatedUnion('isRepo', [
  z.object({ isRepo: z.literal(false), code: z.string(), message: z.string() }),
  z.object({
    isRepo: z.literal(true), repoRoot: z.string(), head: z.string().nullable(), defaultBranch: z.string(), n: z.number(),
    recentBranches: z.array(z.object({ name: z.string(), committerdate: z.number(), subject: z.string() })),
    suggestedBase: z.string().optional(), needsBranchChoice: z.boolean().optional(),
  }),
])
export type RepoFacts = z.infer<typeof RepoFactsSchema>

/** 建检出 / 清检出 / exclude / 重派快照的结果形状。 */
export type CreateResult = GitFailure | { ok: true, path: string, branch: string, base: string, baseCommit: string | null }
export type RemoveResult =
  | { outcome: 'removed', checkout: true, branch: boolean, unmerged: number, hint?: string } | { outcome: 'skipped', reason: 'off' | 'no-checkout' }
  | { outcome: 'present', checkout: true, branch: false, alreadyGone: true } | { outcome: 'failed', code: string, message: string }
export type EnsureExcludedResult =
  | { outcome: 'added', path: string } | { outcome: 'present', path: string | null }
  | { outcome: 'failed', reason: string, message?: string }
export interface RetryWorktree {
  path: string | null, branch: string | null, repoRoot: string | null, base: string | null,
  mode: 'new', source: string, state: 'reused' | 'requested',
}

/** 派发前准备 / 终态清理 / 重派共用的台账行形状（Task 可结构赋值进来）。 */
const WorktreeTaskRowSchema = z.object({
  id: z.string(), worktree_state: z.string().nullish(), target_dir: z.string().nullish(), worktree_path: z.string().nullish(),
  worktree_branch: z.string().nullish(), worktree_base: z.string().nullish(), worktree_source: z.string().nullish(),
  repo_root: z.string().nullish(), brief: z.object({ target: z.string().optional(), worktreeCleanup: z.unknown().optional() }).nullish(),
  delivery_pending: z.unknown().optional(), artifact_stage: z.object({ complete: z.unknown().optional() }).nullish(),
})
export type WorktreeTaskRow = z.input<typeof WorktreeTaskRowSchema>

/** 派发前准备 / 终态清理结果。 */
export type PrepareResult =
  | { ok: true, origin: 'created', state: 'created', cwd: string, branch: string, path: string, base: string }
  | { ok: true, origin: 'reused', state: 'reused', cwd?: string, branch?: string | null, path?: string | null }
  | { ok: true, origin: 'ledger', state: Exclude<WorktreeState, 'requested' | 'reused'>, cwd?: string }
  | { ok: false, origin: 'failed', state: 'failed', failure: GitFailure }
export type CleanupResult =
  | { outcome: 'cleaned', branch: boolean, unmerged: number, hint: string | null }
  | { outcome: 'skipped', reason: 'not-requested' | 'no-checkout' }
  | { outcome: 'incomplete', code: 'ARTIFACTS_INCOMPLETE' }
  | { outcome: 'failed', code: string | null, message: string | null }

/** 失败分类（与 master-plan §4.5 一致）：协调者据此给用户可读解释。 */
const WORKTREE_FAILURE_TEXT: Readonly<Record<string, string>> = Object.freeze({
  NOT_A_REPO: '目标目录不是 git 仓库', BASE_NOT_FOUND: '基线分支/提交不存在', BRANCH_INVALID: '分支名不合法（git check-ref-format 不通过）',
  BRANCH_EXISTS: '分支已存在（不自动改名）', PATH_EXISTS: '检出目录已存在',
  GIT_MISSING: '宿主没有可用的 git（不在 PATH 或不可执行）', FAILED: 'git 命令失败',
})
// 未知 code 回落 FAILED；FAILED 键恒存在，第三段只为下标类型收口。
export const failureText = (code: string): string => WORKTREE_FAILURE_TEXT[code] ?? WORKTREE_FAILURE_TEXT.FAILED ?? code
const failure = (code: string, message?: string, extra: Record<string, unknown> = {}): GitFailure => ({ ok: false, code, message: message ?? failureText(code), ...extra })
/** GitFailure 的 code/message 投影成 remove 的失败成员（remove 不自带 ok 信封）。 */
const removeFailure = (value: GitFailure): RemoveResult => ({ outcome: 'failed', code: value.code, message: value.message })
/** remove 结果 → 清理结果：只有 cleaned/failed 两支会写状态与日志，其余按已清理收口。 */
const cleanupResultOf = (value: RemoveResult | undefined): CleanupResult => {
  if (value === undefined) return { outcome: 'failed', code: null, message: null }
  switch (value.outcome) {
    case 'removed': return { outcome: 'cleaned', branch: value.branch === true, unmerged: value.unmerged ?? 0, hint: value.hint ?? null }
    case 'present': case 'skipped': return { outcome: 'cleaned', branch: false, unmerged: 0, hint: null }
    case 'failed': return { outcome: 'failed', code: value.code, message: value.message }
    default: return assertNever(value)
  }
}

/**
 * 一行 exclude 内容是否等价于「忽略 `.agents/`」。
 * 只认整行等价写法（`.agents`、`.agents/`、`/.agents/`、`.agents/**`），容忍行尾空白/CRLF/首行 BOM；
 * 近似名字（`.agents-notes/`）与 `!.agents`（反选）不算已忽略。
 */
function isAgentsExcludeLine(line: unknown): boolean {
  const value = String(line ?? '').replace(/^﻿/, '').trim()
  if (value === '' || value.startsWith('#') || value.startsWith('!')) return false
  const normalized = value.replace(/^\/+/, '').replace(/\/+$/, '')
  return normalized === '.agents' || normalized === '.agents/**'
}
/** 追加行沿用文件既有行尾（CRLF 文件继续 CRLF；空文件/纯 LF 用 LF），不混入另一种换行。 */
function newlineOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : text.includes('\n') ? '\n' : text.includes('\r') ? '\r' : '\n'
}
const EXCLUDE_LINE_SPLIT = /\r\n|\r|\n/
const ENDS_WITH_NEWLINE = /(?:\r\n|\r|\n)$/

/** 跑一条 git 命令，永不抛：把「git 缺失 / 超时 / 非零退出」都归一成同一形状。 */
export function runGit(args: string[], { cwd, signal, timeout = GIT_TIMEOUT_MS }: GitRunOptions = {}): Promise<GitRunResult> {
  return new Promise<GitRunResult>(done => {
    let settled = false
    const finish = (value: GitRunResult): void => {
      if (settled) return
      settled = true
      done(value)
    }
    const base: Omit<GitRunResult, 'ok'> = { stdout: '', stderr: '', exitCode: null, spawnError: null, killed: false }
    try {
      // 只关可选锁（status/diff 的 index 刷新），不关 commit/add 等写操作必需的锁。
      const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
      execFile('git', args, { cwd, env, signal, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        const output = { ...base, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
        if (error === null || error === undefined) return finish(GitRunResultSchema.parse({ ...output, ok: true, exitCode: 0 }))
        // ENOENT/EACCES 这类「根本没跑起来」的 spawn 错误是字符串 code；退出码是数字。
        finish(GitRunResultSchema.parse({
          ...output, ok: false, exitCode: typeof error.code === 'number' ? error.code : null,
          spawnError: typeof error.code === 'string' ? error.code : null, killed: error.killed === true,
        }))
      })
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
      finish(GitRunResultSchema.parse({ ok: false, ...base, spawnError: typeof code === 'string' ? code : 'EPERM' }))
    }
  })
}

/** git 文本 → 失败分类（顺序即优先级：先判分支再判路径，否则 BRANCH_EXISTS 会被误报成 PATH_EXISTS）。 */
const TEXT_FAILURES: ReadonlyArray<{ test: RegExp, code: string, message?: string }> = [
  { test: /not a git repository/i, code: 'NOT_A_REPO' },
  { test: /a branch named .* already exists|branch named .* already exists/i, code: 'BRANCH_EXISTS', message: '分支已存在（不静默改名：换名或改用 worktreeMode="continue" 复用）' },
  { test: /is already checked out at/i, code: 'FAILED', message: '基线分支已在别的工作树检出（应以 -b 新分支为基线）' },
  { test: /already exists and is not an empty directory|already exists/i, code: 'PATH_EXISTS' },
  { test: /invalid reference|unknown revision|not a valid object name|ambiguous argument|Needed a single revision|bad revision/i, code: 'BASE_NOT_FOUND' },
  { test: /invalid branch name|not a valid branch name|not a valid ref name/i, code: 'BRANCH_INVALID' },
]
/** 把一次 git 失败映射成 7 类里的一个。 */
export function classifyGitFailure(result: GitRunResult | undefined): GitFailure {
  if (result?.spawnError === 'ENOENT') return failure('GIT_MISSING', '宿主没装 git（或不在 PATH）')
  if (result?.spawnError !== null && result?.spawnError !== undefined) return failure('FAILED', `git 无法启动：${result.spawnError}`)
  if (result?.killed === true) return failure('FAILED', `git 超时（${GIT_TIMEOUT_MS}ms）`)
  const text = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`
  const hit = TEXT_FAILURES.find(rule => rule.test.test(text))
  if (hit !== undefined) return failure(hit.code, hit.message)
  const detail = trim(result?.stderr) || trim(result?.stdout)
  return failure('FAILED', detail === '' ? failureText('FAILED') : detail.slice(0, 300))
}

/** 校验分支名（本地同步版，纯词法；最终仍以 git check-ref-format 为准）。 */
export function branchNameLooksValid(name: unknown): boolean {
  if (typeof name !== 'string') return false
  const value = name.trim()
  if (value === '' || value !== name || /[\s~^:?*[\\]/.test(value)) return false
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false
  return !(value.includes('..') || value.includes('//') || value.includes('@{') || value === '@')
}

/** 检出目录绝对路径（只用 taskId，分支名不进路径：不受盘符/长路径影响）。 */
export const checkoutPathFor = (repoRoot: unknown, taskId: unknown): string => join(String(repoRoot), WORKTREES_DIR, String(taskId))
/**
 * 把「用户 target 相对仓库根的偏移」算出来：worktree 任务的子会话 cwd = 检出目录 + 同偏移。
 * target 在仓库外（或没有 target）时返回 ''（子会话直接在检出目录里跑）。
 */
export function targetOffset(repoRoot: unknown, target: unknown): string {
  const from = trim(repoRoot)
  const to = trim(target)
  if (from === '' || to === '') return ''
  const rel = relative(resolve(from), resolve(to))
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? '' : rel
}
/** 检出目录 + 偏移 → 子会话目标目录（偏移为空就是检出目录本身）。 */
export function targetInCheckout(checkout: unknown, offset: unknown): string {
  const base = trim(checkout)
  const tail = trim(offset)
  return base === '' ? '' : (tail === '' ? base : join(base, tail))
}
const CreateArgsSchema = z.object({
  repoRoot: z.string().nullish(), path: z.string().nullish(), branch: z.string().nullish(), base: z.string().nullish(), signal: z.custom<AbortSignal>().optional(),
})
const RemoveArgsSchema = CreateArgsSchema.extend({ mode: z.string().optional(), confirm: z.boolean().optional() })
type CreateArgs = z.input<typeof CreateArgsSchema>
type RemoveArgs = z.input<typeof RemoveArgsSchema>

/** 服务实例的运行期依赖：git runner、时钟与事件出口（建树/删树共用）。 */
interface WorktreeRuntime {
  run: GitRunner; now: () => number; recentDays: number
  logEvent: (event: string, fields: z.input<typeof WorktreeEventSchema>) => void
}

const resolveDefaultBranch = async ({ run }: WorktreeRuntime, repoRoot: string, signal?: AbortSignal): Promise<string> => {
  const symbolic = await run(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: repoRoot, signal })
  if (symbolic.ok && trim(symbolic.stdout) !== '') return trim(symbolic.stdout).replace(/^origin\//, '')
  const current = await run(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, signal })
  const value = current.ok ? trim(current.stdout) : ''
  return value !== '' && value !== 'HEAD' ? value : 'main'
}

/** 近 N 天 tip commit 的本地分支（按 committerdate 倒序）；n 是全量计数，返回最多 5 条。 */
const recentBranches = async ({ run, now, recentDays }: WorktreeRuntime, repoRoot: string, signal?: AbortSignal): Promise<{ ok: boolean, code?: string, branches: Array<{ name: string, committerdate: number, subject: string }>, n: number }> => {
  const out = await run(['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%00%(committerdate:unix)%00%(subject)', 'refs/heads'], { cwd: repoRoot, signal })
  const since = Math.floor(now() / 1000) - Math.max(1, recentDays) * 86400
  const branches: Array<{ name: string, committerdate: number, subject: string }> = []
  if (!out.ok) return { ok: false, code: classifyGitFailure(out).code, branches, n: 0 }
  for (const line of out.stdout.split('\n')) {
    if (line.trim() === '') continue
    const [name, seconds, subject] = line.split('\0')
    const committed = Number.parseInt(seconds ?? '', 10)
    if (Number.isFinite(committed) && committed >= since) branches.push({ name: trim(name), committerdate: committed, subject: trim(subject).slice(0, 120) })
  }
  return { ok: true, branches, n: branches.length }
}

/** 仓库事实（只在 worktree:true / continue 时探测；普通任务一次 git 都不调）。 */
const probeRepo = async (runtime: WorktreeRuntime, dir: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<RepoFacts> => {
  const start = trim(dir)
  if (start === '') return { isRepo: false, code: 'NOT_A_REPO', message: '没有可探测的目标目录' }
  const top = await runtime.run(['rev-parse', '--show-toplevel'], { cwd: start, signal })
  if (!top.ok) {
    const classified = classifyGitFailure(top)
    return { isRepo: false, code: classified.code, message: classified.message }
  }
  const repoRoot = trim(top.stdout)
  if (repoRoot === '') return { isRepo: false, code: 'NOT_A_REPO', message: failureText('NOT_A_REPO') }
  const [head, defaultBranch, recent] = await Promise.all([
    runtime.run(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, signal }),
    resolveDefaultBranch(runtime, repoRoot, signal), recentBranches(runtime, repoRoot, signal),
  ])
  const candidates = recent.branches.slice(0, 5)
  // n=0 → 用默认分支；n=1 → 直接用那条；n≥2 → 交给协调者 ask_user_question（不落库）。
  return RepoFactsSchema.parse({
    isRepo: true, repoRoot, head: head.ok ? trim(head.stdout) : null, defaultBranch, n: recent.n, recentBranches: candidates,
    suggestedBase: recent.n === 1 ? candidates[0]?.name : (recent.n === 0 ? defaultBranch : undefined), needsBranchChoice: recent.n >= 2,
  })
}

const branchExists = async (run: GitRunner, repoRoot: unknown, name: unknown): Promise<boolean> =>
  (await run(['show-ref', '--verify', '--quiet', `refs/heads/${String(name)}`], { cwd: typeof repoRoot === 'string' ? repoRoot : undefined })).ok
const refExists = async (run: GitRunner, repoRoot: unknown, ref: unknown): Promise<boolean> => {
  if (typeof ref !== 'string' || ref.trim() === '') return false
  return (await run(['rev-parse', '--verify', '--quiet', `${ref.trim()}^{commit}`], { cwd: typeof repoRoot === 'string' ? repoRoot : undefined })).ok
}

/**
 * 建检出：`git worktree add -b <branch> <path> <base>`。
 * 「以某分支为基线」必须配 -b 新分支——直接检出已检出的基线会被 git 拒绝（§4.4.3）。
 */
const createCheckout = async (runtime: WorktreeRuntime, raw: CreateArgs = {}): Promise<CreateResult> => {
  const { run, logEvent } = runtime
  const { repoRoot, path, branch, base, signal } = CreateArgsSchema.parse(raw)
  const root = trim(repoRoot)
  const checkout = trim(path)
  const name = trim(branch)
  if (root === '') return failure('NOT_A_REPO', '缺少源仓库根')
  if (checkout === '') return failure('FAILED', '缺少检出目录')
  if (name === '') return failure('BRANCH_INVALID', '缺少分支名')
  if (existsSync(checkout)) return failure('PATH_EXISTS', `检出目录已存在：${checkout}`)
  const nameCheck = await run(['check-ref-format', '--branch', name], { cwd: root })
  if (!nameCheck.ok) {
    const classified = classifyGitFailure(nameCheck)
    return classified.code === 'BRANCH_INVALID' ? { ...classified, message: `分支名不合法：${name}` } : classified
  }
  if (await branchExists(run, root, name)) return failure('BRANCH_EXISTS', `分支已存在：${name}（不自动改名：换名或改用 worktreeMode="continue"）`)
  const baseRef = trim(base) === '' || base === 'default' ? await resolveDefaultBranch(runtime, root, signal) : String(base).trim()
  if (!(await refExists(run, root, baseRef))) return failure('BASE_NOT_FOUND', `基线不存在：${baseRef}`)
  try { mkdirSync(dirname(checkout), { recursive: true }) } catch (error) { return failure('FAILED', `创建检出父目录失败：${errorMessage(error)}`) }
  const added = await run(['worktree', 'add', '-b', name, checkout, baseRef], { cwd: root, signal })
  if (!added.ok) return classifyGitFailure(added)
  logEvent('worktree.created', { repoRoot: root, detail: { path: checkout, branch: name, base: baseRef } })
  const commit = await run(['rev-parse', '--short', `${baseRef}^{commit}`], { cwd: root, signal })
  return { ok: true, path: checkout, branch: name, base: baseRef, baseCommit: commit.ok ? trim(commit.stdout) : null }
}

/**
 * 清理三档：`checkout-only` 只删检出（分支保留，推荐）；`full` 连分支一起删。
 * `full` 遇到未合并提交且没有显式确认时**保留分支**并返回提示（不静默丢提交）。
 */
const removeCheckout = async (runtime: WorktreeRuntime, raw: RemoveArgs = {}): Promise<RemoveResult> => {
  const { run, logEvent } = runtime
  const { repoRoot, path, branch, mode = 'checkout-only', confirm = false, signal } = RemoveArgsSchema.parse(raw)
  if (mode === 'off') return { outcome: 'skipped', reason: 'off' }
  const root = trim(repoRoot)
  const checkout = trim(path)
  const name = trim(branch)
  if (root === '') return removeFailure(failure('NOT_A_REPO', '缺少源仓库根（台账 repo_root 为空）'))
  if (checkout === '') return { outcome: 'skipped', reason: 'no-checkout' }
  // 未归档/无法核验的检出一律保留：绝不丢用户未提交的工作。
  if (existsSync(checkout)) {
    const dirty = await run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored'], { cwd: checkout, signal })
    if (!dirty.ok || dirty.stdout.trim() !== '') return removeFailure(failure('UNARCHIVED', '检出存在未归档内容或无法核验，已保留检出'))
  }
  if (mode === 'full' && name !== '') {
    const merged = await run(['merge-base', '--is-ancestor', name, await resolveDefaultBranch(runtime, root, signal)], { cwd: root, signal })
    if (!merged.ok) return removeFailure(failure('UNARCHIVED', '分支尚未合并或无法核验，已保留检出和分支'))
  }
  const removed = await run(['worktree', 'remove', '--force', checkout], { cwd: root, signal })
  await run(['worktree', 'prune'], { cwd: root, signal })    // 目录本来就不在了：按已清理处理（幂等），不把它当失败。
  if (!removed.ok) return existsSync(checkout) ? removeFailure(classifyGitFailure(removed)) : { outcome: 'present', checkout: true, branch: false, alreadyGone: true }
  if (mode !== 'full' || name === '') return { outcome: 'removed', checkout: true, branch: false, unmerged: 0 }
  // 分支上有多少提交没进默认分支（`full` 档要提醒用户别丢未合并提交）。
  const defaultBranch = await resolveDefaultBranch(runtime, root, signal)
  const count = await run(['rev-list', '--count', `${defaultBranch}..${name}`], { cwd: root, signal })
  const parsed = Number.parseInt(trim(count.ok ? count.stdout : ''), 10)
  const unmerged = Number.isFinite(parsed) ? parsed : 0
  if (unmerged > 0 && confirm !== true) return { outcome: 'removed', checkout: true, branch: false, unmerged, hint: `分支 ${name} 有 ${unmerged} 个未合并提交，按未确认处理：只删检出，分支保留。` }
  const deleted = await run(['branch', '-D', name], { cwd: root, signal })
  if (!deleted.ok) return { outcome: 'removed', checkout: true, branch: false, unmerged, hint: `检出已删，分支 ${name} 删除失败：${classifyGitFailure(deleted).message}` }
  logEvent('worktree.removed', { repoRoot: root, detail: { path: checkout, branch: name, mode, unmerged } })
  return { outcome: 'removed', checkout: true, branch: true, unmerged }
}

/**
 * 幂等确保 `.git/info/exclude` 含一行 `.agents/`（只检查 + 必要追加，绝不重写整个文件）。
 * 行尾跟着文件走；末行没换行先补；已有等效行不写；**失败不抛**，由调用方降级成告警。
 */
const ensureExcluded = async (run: GitRunner, repoRoot: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<EnsureExcludedResult> => {
  const root = LooseText.parse(repoRoot)
  if (root === '') return { outcome: 'failed', reason: 'NOT_A_REPO' }
  const gitPath = await run(['rev-parse', '--git-path', 'info/exclude'], { cwd: root, signal })
  if (!gitPath.ok) return { outcome: 'failed', reason: classifyGitFailure(gitPath).code }
  const relativePath = trim(gitPath.stdout)
  if (relativePath === '') return { outcome: 'failed', reason: 'EXCLUDE_UNWRITABLE', message: 'git 没给出 info/exclude 路径' }
  const file = resolve(root, relativePath)
  let current = ''
  try { current = readFileSync(file, 'utf8') } catch (error) {
    // 文件不存在是正常情况（有些仓库没有 info/exclude），按空文件处理；其余（EACCES/EISDIR/EPERM…）是降级信号。
    const code = error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code !== 'ENOENT') return { outcome: 'failed', reason: 'EXCLUDE_UNWRITABLE', message: errorMessage(error) }
  }
  if (current.split(EXCLUDE_LINE_SPLIT).some(isAgentsExcludeLine)) return { outcome: 'present', path: file }
  const eol = newlineOf(current)
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${current === '' || ENDS_WITH_NEWLINE.test(current) ? '' : eol}${EXCLUDE_ENTRY}${eol}`)
  } catch (error) { return { outcome: 'failed', reason: 'EXCLUDE_UNWRITABLE', message: errorMessage(error) } }
  return { outcome: 'added', path: file }
}

/** git 能力服务。`exec` 可注入（测试用 fake，不碰真 git）；所有方法都返回普通对象，不抛。 */
export function createWorktreeService({
  exec = runGit, now = Date.now, recentDays = 7, log = () => {},
}: { exec?: GitRunner, now?: () => number, recentDays?: number, log?: LogFn } = {}) {
  const runtime: WorktreeRuntime = { run: (args, options) => exec(args, options), now, recentDays, logEvent: eventSink(log) }
  return {
    probeRepo: (dir: unknown, options?: { signal?: AbortSignal }) => probeRepo(runtime, dir, options),
    branchExists: (repoRoot: unknown, name: unknown) => branchExists(runtime.run, repoRoot, name),
    refExists: (repoRoot: unknown, ref: unknown) => refExists(runtime.run, repoRoot, ref),
    create: (raw?: CreateArgs) => createCheckout(runtime, raw),
    remove: (raw?: RemoveArgs) => removeCheckout(runtime, raw),
    ensureExcluded: (repoRoot: unknown, options?: { signal?: AbortSignal }) => ensureExcluded(runtime.run, repoRoot, options),
  }
}

export type WorktreeService = ReturnType<typeof createWorktreeService>

/** 台账里「要不要走派发前准备」的状态：`requested`（真建检出）+ `reused`（只换算 target_dir）。 */
export const WORKTREE_DISPATCH_STATES: readonly WorktreeState[] = Object.freeze([...worktreeStatesWith('needsCreate'), 'reused'])

/** 重派时的行形状（Task 可结构赋值进来）。 */
const RetryRowSchema = z.object({
  worktree_state: z.string().nullish(), worktree_path: z.string().nullish(), repo_root: z.string().nullish(),
  worktree_branch: z.string().nullish(), worktree_base: z.string().nullish(), worktree_source: z.string().nullish(),
})
export type WorktreeRetryRow = z.input<typeof RetryRowSchema>
/**
 * 重派时的隔离快照（§4.7）：原台账有检出且目录还在 → 复用；被清理/目录不见了 → 按原基线重建。
 * 普通任务返回 null（零变化）。分支名沿用台账原值（重派不再另起名字）。
 */
export function retryWorktreeOf(raw: WorktreeRetryRow | null | undefined): RetryWorktree | null {
  const task = RetryRowSchema.parse(raw ?? {})
  if (!worktreeHasCap(task.worktree_state, 'retryable')) return null
  const checkout = trim(task.worktree_path)
  const root = trim(task.repo_root)
  if (checkout === '' && root === '') return null
  const carried = { branch: task.worktree_branch ?? null, repoRoot: root === '' ? null : root, base: task.worktree_base ?? null, mode: 'new' as const, source: task.worktree_source ?? 'task' }
  return checkout !== '' && task.worktree_state !== 'cleaned' && existsSync(checkout)
    ? { ...carried, path: checkout, state: 'reused' }
    : { ...carried, path: null, state: 'requested' }
}

/** 台账回退态：`requested`/`reused` 已由派发分支处理，这里只可能是其余六态；未知按 `none`。 */
const ledgerStateOf = (state: unknown): Exclude<WorktreeState, 'requested' | 'reused'> => {
  const key = worktreeStateOf(state)
  return key === 'requested' || key === 'reused' ? 'none' : key
}

/** 派发前准备 / 终态清理共用的入参形状。 */
export interface TaskWorktreeInput { db: DatabaseSync, task: WorktreeTaskRow, service: WorktreeService, log?: LogFn }

/**
 * 派发前准备（queue.pump 在 spawn 之前调用）：
 * - `requested` → 先幂等写 exclude（写不动只 warn），再真建检出，target_dir 换成「检出目录 + 原偏移」；
 * - `reused` → 只换算 target_dir，不调任何 git；
 * - 失败不静默降级：状态落 `failed`，调用方把任务标失败并写明原因。
 */
export async function prepareTaskWorktree({ db, task: raw, service, log = () => {} }: TaskWorktreeInput): Promise<PrepareResult> {
  const task = WorktreeTaskRowSchema.parse(raw)
  const logEvent = eventSink(log)
  const state = task.worktree_state
  if (!(WORKTREE_DISPATCH_STATES as readonly unknown[]).includes(state)) return { ok: true, origin: 'ledger', state: ledgerStateOf(state), cwd: task.target_dir ?? undefined }
  const root = trim(task.repo_root)
  const offset = targetOffset(root, task.brief?.target ?? task.target_dir)
  if (state === 'reused') {
    const cwd = targetInCheckout(task.worktree_path, offset)
    if (cwd !== '' && cwd !== task.target_dir) setTaskWorktree(db, task.id, { targetDir: cwd })
    logEvent('worktree.reused', { taskId: task.id, detail: { path: task.worktree_path ?? null, branch: task.worktree_branch ?? null } })
    return { ok: true, origin: 'reused', state: 'reused', cwd: cwd === '' ? (task.target_dir ?? undefined) : cwd, branch: task.worktree_branch, path: task.worktree_path }
  }
  const checkout = trim(task.worktree_path) || checkoutPathFor(root, task.id)
  // legacy 兜底：只服务 0.34 及更早台账里 branch 为空的行（新任务创建期已强制 <type>/<slug>）。
  const branch = trim(task.worktree_branch) || `orch/${task.id}`
  // 建树之前就幂等确保 exclude：建树失败时父目录已留在仓库里，使用者不该在 git status 看到它。
  let excluded: EnsureExcludedResult = { outcome: 'present', path: null }
  if (root !== '') {
    try { excluded = await service.ensureExcluded(root) } catch (error) { excluded = { outcome: 'failed', reason: 'EXCLUDE_UNWRITABLE', message: errorMessage(error) } }
    if (excluded.outcome === 'failed') logEvent('worktree.exclude-failed', { taskId: task.id, detail: { reason: excluded.reason, message: excluded.message ?? null } })
  }
  const created = await service.create({ repoRoot: root, path: checkout, branch, base: trim(task.worktree_base) || 'default' })
  if (created.ok !== true) {
    setTaskWorktree(db, task.id, { state: 'failed' })
    logEvent('worktree.failed', { taskId: task.id, detail: { code: created.code ?? 'FAILED', message: created.message ?? null } })
    return { ok: false, origin: 'failed', state: 'failed', failure: created }
  }
  const cwd = targetInCheckout(created.path, offset) || created.path  // 偏移目录建不出来就用检出根，不让它挡派发。
  try { if (cwd !== created.path) mkdirSync(cwd, { recursive: true }) } catch { /* 同上 */ }
  setTaskWorktree(db, task.id, { state: 'created', path: created.path, branch: created.branch, base: created.base, targetDir: cwd })
  logEvent('worktree.prepared', { taskId: task.id, detail: { path: created.path, branch: created.branch, base: created.base, baseCommit: created.baseCommit ?? null, cwd, excluded: excluded.outcome === 'added' } })
  return { ok: true, origin: 'created', state: 'created', cwd, branch: created.branch, path: created.path, base: created.base }
}

/**
 * 终态清理（三档，默认 off 什么都不做）。只清台账里有记录的那份检出；失败只记日志，不影响任务终态。
 * `full` 档传 confirm=true：`worktreeCleanup:'full'` 本身就是协调者/用户的显式选择。
 */
export async function cleanupTaskWorktree({ db, task: raw, service, log = () => {} }: TaskWorktreeInput): Promise<CleanupResult> {
  const task = WorktreeTaskRowSchema.parse(raw)
  const logEvent = eventSink(log)
  if (task.delivery_pending || task.artifact_stage?.complete === false) {
    logEvent('worktree.cleanup-deferred', { taskId: task.id, detail: { reason: 'artifacts-pending-or-incomplete' } })
    return { outcome: 'incomplete', code: 'ARTIFACTS_INCOMPLETE' }
  }
  const mode = task.brief?.worktreeCleanup
  if (mode !== 'checkout-only' && mode !== 'full') return { outcome: 'skipped', reason: 'not-requested' }
  // 清理前置：只有「有检出」的状态才谈得上清（created/reused；cleaned 已经清过了，幂等跳过）。
  if (!worktreeHasCap(task.worktree_state, 'liveCheckout') || trim(task.worktree_path) === '') return { outcome: 'skipped', reason: 'no-checkout' }
  let removed: RemoveResult
  try { removed = await service.remove({ repoRoot: task.repo_root, path: task.worktree_path, branch: mode === 'full' ? task.worktree_branch : undefined, mode, confirm: mode === 'full' }) } catch (error) {
    removed = { outcome: 'failed', code: 'FAILED', message: errorMessage(error) }
  }
  const result = cleanupResultOf(removed)
  if (result.outcome === 'cleaned') {
    setTaskWorktree(db, task.id, { state: 'cleaned' })
    logEvent('worktree.cleaned', {
      taskId: task.id,
      detail: { path: task.worktree_path, branch: task.worktree_branch ?? null, mode, branchDeleted: result.branch === true, unmerged: result.unmerged ?? 0, hint: result.hint ?? null },
    })
  } else if (result.outcome === 'failed') {
    logEvent('worktree.cleanup-failed', { taskId: task.id, detail: { path: task.worktree_path, mode, reason: result.code ?? null, message: result.message ?? null } })
  }
  return result
}

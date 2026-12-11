// Registered-workspace read-only index: worker scan, task_report persists to settings; no user memory writes.
// When the git child process cannot start (spawnError EPERM/EACCES/ENOENT, e.g. a restricted shell),
// fall back to plain fs reads of .git metadata instead of silently marking every entry unavailable.
import { statSync, readFileSync, existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { runGit } from '../worktree.ts'
import { getSetting, setSetting, type Task } from '../ledger.ts'
import { parseJsonValue, recordOf } from '../../../kernel/src/util.ts'

const WORKSPACE_INDEX_KEY = 'workspace_repo_index'
export const INDEX_TITLE = '工作区与仓库索引'

/** 一条已登记工作区（scan 输入）：路径必填，其余字段原样带出。 */
const workspaceSchema = z.looseObject({ id: z.string().optional(), title: z.string().optional(), path: z.string() })
export type WorkspaceLike = z.input<typeof workspaceSchema>

/** 一条索引快照条目（scan 输出，逐字段可追溯）。 */
export interface WorkspaceIndexEntry {
  id?: string
  title?: string
  path: string
  sampledAt: string
  status: string
  repoRoot?: string
  branch?: string | null
  head?: string | null
  origin?: string | null
  commonDir?: string | null
  [key: string]: unknown
}

/** 落盘的索引快照（`workspace_repo_index`）。 */
export interface WorkspaceIndexSnapshot {
  recordedAt: string
  sourceTaskId: string
  entries: WorkspaceIndexEntry[]
}

/** 一条 git 命令的结果（与 worktree/runGit 同形）。 */
interface GitRunResult {
  ok: boolean
  stdout: string
  stderr: string
  spawnError: string | null
}

type GitRunner = (args: string[], options?: { cwd?: string }) => Promise<GitRunResult>

/** 扫描时回填的 git 字段名。 */
type WorkspaceField = 'branch' | 'head' | 'origin' | 'commonDir'

const PROBES: ReadonlyArray<readonly [WorkspaceField, string[]]> = [
  ['branch', ['branch', '--show-current']],
  ['head', ['rev-parse', '--verify', 'HEAD']],
  ['origin', ['config', '--get', 'remote.origin.url']],
  ['commonDir', ['rev-parse', '--path-format=absolute', '--git-common-dir']],
]

export const workspaceIndexSavedKey = (taskId: string): string => `workspace_index_saved:${taskId}`

export function redactRemote(value: unknown): string {
  const text = String(value ?? '').trim()
  if (text.includes('://')) {
    try {
      const url = new URL(text)
      url.username = ''; url.password = ''; url.search = ''; url.hash = ''
      return url.toString()
    } catch { return '[remote 已隐藏]' }
  }
  if (/^[^/@\s]+@[^:\s]+:/.test(text)) return text.replace(/^[^@]+@/, '').split(/[?#]/)[0] ?? ''
  return text.includes('@') ? '[remote 已隐藏]' : (text.split(/[?#]/)[0] ?? '')
}

export function registeredWorkspaces(service?: { list?: () => unknown }): Array<{ id: string; title: string; path: string }> {
  const list = z.array(z.unknown(), { error: 'workspaceRegistry.list 不可用，请稍后重试' }).safeParse(service?.list?.())
  if (!list.success) throw new Error(list.error.issues[0]?.message ?? 'workspaceRegistry.list 不可用，请稍后重试')
  const itemSchema = z.looseObject({ id: z.string(), title: z.unknown().optional(), path: z.string().refine(isAbsolute) })
  return list.data.flatMap((item) => {
    const parsed = itemSchema.safeParse(item)
    return parsed.success ? [{ id: parsed.data.id, title: typeof parsed.data.title === 'string' ? parsed.data.title : '', path: parsed.data.path }] : []
  })
}

// ---------- FS_FALLBACK_PATCH_v1 起始 ----------
const fsTrim = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const fsIsDir = (p: string): boolean => { try { return statSync(p).isDirectory() } catch { return false } }
const fsRead = (p: string): string | null => { try { return readFileSync(p, 'utf8') } catch { return null } }

/** 找到最近的 `.git`（目录或 worktree 的 gitdir 指针文件）。 */
function gitDirOf(dir: string): { gitdir: string, worktree: boolean } | null {
  let cur = resolve(dir)
  for (;;) {
    const dotgit = resolve(cur, '.git')
    if (existsSync(dotgit)) {
      if (fsIsDir(dotgit)) return { gitdir: dotgit, worktree: false }
      const tail = fsTrim(fsRead(dotgit) ?? '').match(/^gitdir:\s*(.+)$/m)?.[1]
      if (tail !== undefined) return { gitdir: resolve(cur, tail), worktree: true }
    }
    const parent = resolve(cur, '..')
    if (parent === cur) return null
    cur = parent
  }
}

/** 严格：.git 内必须有 HEAD 与 config，排除 C:\.git 空目录伪影。 */
const isRealRepo = (gitdir: string): boolean => existsSync(resolve(gitdir, 'HEAD')) && existsSync(resolve(gitdir, 'config'))

function headOf(gitdir: string): { branch?: string; headSha?: string | null } {
  const head = fsTrim(fsRead(resolve(gitdir, 'HEAD')) ?? '')
  if (head === '') return {}
  if (!head.startsWith('ref:')) return { branch: 'HEAD', headSha: head.slice(0, 40) }
  const ref = fsTrim(head.slice(4))
  let sha = fsTrim(fsRead(resolve(gitdir, ...ref.split('/'))) ?? '')
  if (sha === '') {
    const line = fsTrim(fsRead(resolve(gitdir, 'packed-refs')) ?? '').split(/\r?\n/)
      .find(l => l && !l.startsWith('#') && !l.startsWith('^') && l.endsWith(` ${ref}`))
    sha = line ? (line.split(' ')[0] ?? '') : ''
  }
  return { branch: ref.replace(/^refs\/heads\//, ''), headSha: sha || null }
}

function originOf(gitdir: string): string | null {
  let inOrigin = false
  for (const line of (fsRead(resolve(gitdir, 'config')) ?? '').split(/\r?\n/)) {
    const t = line.trim()
    if (/^\[remote\s+["'][^"']+["']\]$/.test(t)) { inOrigin = /["']origin["']/.test(t); continue }
    if (/^\[/.test(t)) { inOrigin = false; continue }
    const url = inOrigin ? t.match(/^url\s*=\s*(.+)$/) : null
    if (url) return redactRemote(url[1])
  }
  return null
}

/** 纯 fs 读一个工作区；返回与 git 路径同形的字段集，status 只可能是 git/not_git/unavailable。 */
function fromFs(workspace: WorkspaceLike): Record<string, unknown> {
  const found = gitDirOf(workspace.path)
  if (!found || !isRealRepo(found.gitdir)) return { status: 'not_git' }
  const commonDir = fsTrim(fsRead(resolve(found.gitdir, 'commondir')) ?? '')
  const { branch, headSha } = headOf(found.gitdir)
  return {
    status: 'git',
    repoRoot: resolve(found.gitdir, '..'),
    branch: branch ?? null,
    head: headSha,
    origin: originOf(found.gitdir),
    commonDir: commonDir === '' ? found.gitdir : resolve(found.gitdir, commonDir),
  }
}

/** 判定是否是「子进程根本起不来」的 spawn 错误（沙箱 EPERM / 缺 git 等）。 */
const isSpawnBlocked = (result: GitRunResult): boolean =>
  result.spawnError === 'EPERM' || result.spawnError === 'EACCES' || result.spawnError === 'ENOENT'
// ---------- FS_FALLBACK_PATCH_v1 结束 ----------

/** `scanWorkspaces` 的可注入依赖（缺省由 schema 给）。 */
const scanOptionsSchema = z.object({
  git: z.custom<GitRunner>().default(() => runGit),
  isDirectory: z.custom<(path: string) => boolean>().default(() => (path: string) => statSync(path).isDirectory()),
})

export async function scanWorkspaces(workspaces: WorkspaceLike[], options: z.input<typeof scanOptionsSchema> = {}): Promise<{ entries: WorkspaceIndexEntry[] }> {
  const { git, isDirectory } = scanOptionsSchema.parse(options)
  const entries: WorkspaceIndexEntry[] = []
  for (const workspace of workspaces) {
    const entry: WorkspaceIndexEntry = { ...workspace, sampledAt: new Date().toISOString(), status: 'unavailable' }
    entries.push(entry)
    try {
      if (!isDirectory(workspace.path)) continue
      const root = await git(['rev-parse', '--show-toplevel'], { cwd: workspace.path })
      if (!root.ok) {
        // FS_FALLBACK_PATCH_v1：子进程被沙箱拒绝时改走纯 fs，不再静默 unavailable。
        if (isSpawnBlocked(root)) Object.assign(entry, fromFs(workspace))
        else entry.status = /not a git repository/i.test(root.stderr ?? '') ? 'not_git' : 'unavailable'
        continue
      }
      entry.status = 'git'
      entry.repoRoot = root.stdout.trim()
      // FS_FALLBACK_PATCH_v1：后续四查若 spawn 被拒，整体改用 fs 重算，避免半截数据。
      let blocked = false
      for (const [field, args] of PROBES) {
        const result = await git(args, { cwd: workspace.path })
        if (isSpawnBlocked(result)) { blocked = true; break }
        entry[field] = result.ok ? (field === 'origin' ? redactRemote(result.stdout) : result.stdout.trim()) : null
      }
      if (blocked) Object.assign(entry, fromFs(workspace))
    } catch { entry.status = 'unavailable' }
  }
  return { entries }
}

/** 快照形状：落盘自写，但读取侧仍逐字段校验（旧库/手改库不能让 entries.map/filter 崩）。 */
const workspaceIndexShape = z.object({
  recordedAt: z.string(),
  sourceTaskId: z.string(),
  entries: z.array(z.object({ path: z.string(), sampledAt: z.string(), status: z.string() }).loose()),
}).loose()

export function loadWorkspaceIndex(db: DatabaseSync): WorkspaceIndexSnapshot | null {
  const raw = getSetting(db, WORKSPACE_INDEX_KEY)
  if (raw === undefined || raw === '') return null
  const parsed = workspaceIndexShape.safeParse(parseJsonValue(raw))
  return parsed.success ? parsed.data : null
}

/** 回报载荷：JSON 对象、entries 是数组（issue 文案就是既有拒绝文案）。 */
const payloadSchema = z.unknown()
  .refine(value => typeof value === 'string' && value.length <= 500_000, { error: 'workspace_index 必须是至多 500000 字的 JSON' })
  .refine(value => recordOf(parseJsonValue(value)) !== undefined, { error: 'workspace_index 必须是合法 JSON' })
  .transform(value => z.array(z.unknown()).safeParse(recordOf(parseJsonValue(value))?.entries).data)
const reportedEntrySchema = z.looseObject({
  id: z.unknown().optional(),
  path: z.unknown().optional(),
  status: z.enum(['git', 'not_git', 'unavailable'], { error: '索引状态不合法' }),
  sampledAt: z.unknown().refine(value => Number.isFinite(Date.parse(String(value))), { error: '索引缺少采样时间' }).transform(value => String(value)),
  repoRoot: z.string().refine(isAbsolute, { error: '仓库根必须为绝对路径' }).optional(),
  branch: z.unknown().optional(),
  head: z.unknown().optional(),
  origin: z.unknown().optional(),
  commonDir: z.unknown().optional(),
})
const expectedWorkspaceSchema = z.array(z.looseObject({ id: z.string().optional(), title: z.string().optional(), path: z.string() }))

export function saveWorkspaceIndex(db: DatabaseSync, task: Task, value: unknown): WorkspaceIndexSnapshot {
  const expected = expectedWorkspaceSchema.safeParse(task.brief?.workspaceIndexEntries)
  if (!task.read_only || !expected.success) throw new Error('只有只读工作区索引任务可回报索引')
  const payload = payloadSchema.safeParse(value)
  if (!payload.success) throw new Error(payload.error.issues[0]?.message ?? 'workspace_index 必须是合法 JSON')
  if (payload.data === undefined || payload.data.length !== expected.data.length) throw new Error('索引必须逐项覆盖创建时工作区名单')
  const entries: WorkspaceIndexEntry[] = expected.data.map((workspace) => {
    const exact = (payload.data ?? []).filter(entry => recordOf(entry)?.id === workspace.id && recordOf(entry)?.path === workspace.path)
    if (exact.length !== 1) throw new Error('索引工作区不匹配或重复')
    const reported = reportedEntrySchema.safeParse(exact[0])
    if (!reported.success) throw new Error(reported.error.issues[0]?.message ?? '索引状态不合法')
    const entry: WorkspaceIndexEntry = { ...workspace, sampledAt: reported.data.sampledAt, status: reported.data.status }
    if (reported.data.status !== 'git') return entry
    if (reported.data.repoRoot === undefined) throw new Error('仓库根必须为绝对路径')
    entry.repoRoot = reported.data.repoRoot
    for (const field of ['branch', 'head', 'origin', 'commonDir'] as const) {
      const v = reported.data[field]
      entry[field] = typeof v === 'string' ? v.slice(0, 4096) : null
    }
    entry.origin = entry.origin === null ? null : redactRemote(entry.origin)
    return entry
  })
  const snapshot: WorkspaceIndexSnapshot = { recordedAt: new Date().toISOString(), sourceTaskId: task.id, entries }
  db.exec('SAVEPOINT workspace_index_save')
  try {
    setSetting(db, WORKSPACE_INDEX_KEY, JSON.stringify(snapshot))
    setSetting(db, workspaceIndexSavedKey(task.id), snapshot.recordedAt)
    db.exec('RELEASE workspace_index_save')
  } catch (error) {
    db.exec('ROLLBACK TO workspace_index_save')
    db.exec('RELEASE workspace_index_save')
    throw error
  }
  return snapshot
}

export function workspaceIndexText(snapshot: WorkspaceIndexSnapshot | null, path?: string): string {
  if (!snapshot) return ''
  const entries = path === undefined ? snapshot.entries : snapshot.entries.filter(entry => entry.path === path)
  return `【工作区与仓库索引】采样快照（非实时，使用前核对；歧义列候选）\n${entries.map(entry => JSON.stringify(entry)).join('\n')}`
}

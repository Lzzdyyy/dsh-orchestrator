// Registered-workspace read-only index: worker scan, task_report persists to settings; no user memory writes.
// When the git child process cannot start (spawnError EPERM/EACCES/ENOENT, e.g. a restricted shell),
// fall back to plain fs reads of .git metadata instead of silently marking every entry unavailable.
// Status semantics and persistence logic are otherwise unchanged.
import { statSync, readFileSync, existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { runGit } from '../worktree.ts'
import { z } from 'zod'
import { getSetting, setSetting, type Task } from '../ledger.ts'
import { parseJsonValue, recordOf } from '../../../kernel/src/util.ts'

const WORKSPACE_INDEX_KEY = 'workspace_repo_index'
export const INDEX_TITLE = '工作区与仓库索引'

/** 一条已登记工作区（scan 输入）。 */
export interface WorkspaceLike {
  id?: string
  title?: string
  path: string
  [key: string]: unknown
}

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
  exitCode: number | null
  spawnError: string | null
  killed: boolean
}

type GitRunner = (args: string[], options?: { cwd?: string; signal?: AbortSignal; timeout?: number }) => Promise<GitRunResult>

/** 扫描时回填的 git 字段名。 */
type WorkspaceField = 'branch' | 'head' | 'origin' | 'commonDir'

/** 纯 fs 兜底读出的工作区事实。 */
interface FsFacts {
  status: string
  repoRoot?: string
  branch?: string | null
  head?: string | null
  origin?: string | null
  commonDir?: string
}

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
  const list = service?.list?.()
  if (!Array.isArray(list)) throw new Error('workspaceRegistry.list 不可用，请稍后重试')
  return list.filter(item => typeof item?.id === 'string' && typeof item?.path === 'string' && isAbsolute(item.path))
    .map((item: { id: string; title?: unknown; path: string }) => ({ id: item.id, title: typeof item.title === 'string' ? item.title : '', path: item.path }))
}

// ---------- FS_FALLBACK_PATCH_v1 起始 ----------
const fsTrim = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const fsIsDir = (p: string): boolean => { try { return statSync(p).isDirectory() } catch { return false } }
const fsRead = (p: string): string | null => { try { return readFileSync(p, 'utf8') } catch { return null } }

/** 找到最近的 `.git`（目录或 worktree 的 gitdir 指针文件）。 */
interface GitDir {
  gitdir: string
  worktree: boolean
}

function gitDirOf(dir: string): GitDir | null {
  let cur = resolve(dir)
  for (;;) {
    const dotgit = resolve(cur, '.git')
    if (existsSync(dotgit)) {
      if (fsIsDir(dotgit)) return { gitdir: dotgit, worktree: false }
      const m = fsTrim(fsRead(dotgit) ?? '').match(/^gitdir:\s*(.+)$/m)
      // 正则含 (.+)，匹配成功时第一捕获组必然存在。
      const tail = m?.[1]
      if (tail !== undefined) return { gitdir: resolve(cur, tail), worktree: true }
    }
    const parent = resolve(cur, '..')
    if (parent === cur) return null
    cur = parent
  }
}

// 严格：.git 内必须有 HEAD 与 config，排除 C:\.git 空目录伪影。
function isRealRepo(gitdir: string): boolean {
  return existsSync(resolve(gitdir, 'HEAD')) && existsSync(resolve(gitdir, 'config'))
}

function headOf(gitdir: string): { branch?: string; headSha?: string | null } {
  const head = fsTrim(fsRead(resolve(gitdir, 'HEAD')) ?? '')
  if (head === '') return {}
  if (head.startsWith('ref:')) {
    const ref = fsTrim(head.slice(4))
    const branch = ref.replace(/^refs\/heads\//, '')
    let sha = fsTrim(fsRead(resolve(gitdir, ...ref.split('/'))) ?? '')
    if (sha === '') {
      const packed = fsTrim(fsRead(resolve(gitdir, 'packed-refs')) ?? '')
      const line = packed.split(/\r?\n/).find(l => l && !l.startsWith('#') && !l.startsWith('^') && l.endsWith(` ${ref}`))
      sha = line ? (line.split(' ')[0] ?? '') : ''
    }
    return { branch, headSha: sha || null }
  }
  return { branch: 'HEAD', headSha: head.slice(0, 40) }
}

function originOf(gitdir: string): string | null {
  const config = fsRead(resolve(gitdir, 'config')) ?? ''
  let inOrigin = false
  for (const line of config.split(/\r?\n/)) {
    const t = line.trim()
    if (/^\[remote\s+["'][^"']+["']\]$/.test(t)) { inOrigin = /["']origin["']/.test(t); continue }
    if (/^\[/.test(t)) { inOrigin = false; continue }
    if (inOrigin) { const m = t.match(/^url\s*=\s*(.+)$/); if (m) return redactRemote(m[1]) }
  }
  return null
}

function commonDirOf(gitdir: string): string {
  const cd = fsTrim(fsRead(resolve(gitdir, 'commondir')) ?? '')
  return cd === '' ? gitdir : resolve(gitdir, cd)
}

/** 纯 fs 读一个工作区；返回与 git 路径同形的字段集，status 只可能是 git/not_git/unavailable。 */
function fromFs(workspace: WorkspaceLike): FsFacts {
  const found = gitDirOf(workspace.path)
  if (!found || !isRealRepo(found.gitdir)) return { status: 'not_git' }
  const { branch, headSha } = headOf(found.gitdir)
  return {
    status: 'git',
    repoRoot: resolve(found.gitdir, '..'),
    branch: branch ?? null,
    head: headSha,
    origin: originOf(found.gitdir),
    commonDir: commonDirOf(found.gitdir),
  }
}

/** 判定是否是「子进程根本起不来」的 spawn 错误（沙箱 EPERM / 缺 git 等）。 */
function isSpawnBlocked(result: GitRunResult): boolean {
  const code = result?.spawnError
  return code === 'EPERM' || code === 'EACCES' || code === 'ENOENT'
}
// ---------- FS_FALLBACK_PATCH_v1 结束 ----------

export async function scanWorkspaces(
  workspaces: WorkspaceLike[],
  { git = runGit, isDirectory = (path: string) => statSync(path).isDirectory() }: { git?: GitRunner; isDirectory?: (path: string) => boolean } = {},
): Promise<{ entries: WorkspaceIndexEntry[] }> {
  const entries: WorkspaceIndexEntry[] = []
  for (const workspace of workspaces) {
    const entry: WorkspaceIndexEntry = { ...workspace, sampledAt: new Date().toISOString(), status: 'unavailable' }
    entries.push(entry)
    try {
      if (!isDirectory(workspace.path)) continue
      const root = await git(['rev-parse', '--show-toplevel'], { cwd: workspace.path })
      if (!root.ok) {
        // FS_FALLBACK_PATCH_v1：子进程被沙箱拒绝时改走纯 fs，不再静默 unavailable。
        if (isSpawnBlocked(root)) {
          Object.assign(entry, fromFs(workspace))
          continue
        }
        entry.status = /not a git repository/i.test(root.stderr ?? '') ? 'not_git' : 'unavailable'
        continue
      }
      entry.status = 'git'
      entry.repoRoot = root.stdout.trim()
      // FS_FALLBACK_PATCH_v1：后续四查若 spawn 被拒，整体改用 fs 重算，避免半截数据。
      let blocked = false
      const probes: Array<[WorkspaceField, string[]]> = [
        ['branch', ['branch', '--show-current']],
        ['head', ['rev-parse', '--verify', 'HEAD']],
        ['origin', ['config', '--get', 'remote.origin.url']],
        ['commonDir', ['rev-parse', '--path-format=absolute', '--git-common-dir']],
      ]
      for (const [field, args] of probes) {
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

function parseWorkspaceIndex(raw: string): WorkspaceIndexSnapshot | null {
  const parsed = workspaceIndexShape.safeParse(parseJsonValue(raw))
  return parsed.success ? parsed.data : null
}

/** `saveWorkspaceIndex` 的入参 JSON（条目形状由随后逐项覆盖校验继续收紧）。 */
function parseWorkspaceIndexPayload(value: string): { entries?: unknown } {
  const parsed = recordOf(parseJsonValue(value))
  if (parsed === undefined) throw new Error('workspace_index 必须是合法 JSON')
  return parsed
}

export function loadWorkspaceIndex(db: DatabaseSync): WorkspaceIndexSnapshot | null {
  const raw = getSetting(db, WORKSPACE_INDEX_KEY)
  return raw === undefined || raw === '' ? null : parseWorkspaceIndex(raw)
}

export function saveWorkspaceIndex(db: DatabaseSync, task: Task, value: unknown): WorkspaceIndexSnapshot {
  const expected = task.brief?.workspaceIndexEntries
  if (!task.read_only || !Array.isArray(expected)) throw new Error('只有只读工作区索引任务可回报索引')
  if (typeof value !== 'string' || value.length > 500_000) throw new Error('workspace_index 必须是至多 500000 字的 JSON')
  const parsed = parseWorkspaceIndexPayload(value)
  if (!Array.isArray(parsed?.entries) || parsed.entries.length !== expected.length) throw new Error('索引必须逐项覆盖创建时工作区名单')
  const entries: WorkspaceIndexEntry[] = expected.map((workspace: { id?: string; title?: string; path: string }) => {
    const matches = parsed.entries as Array<{ id?: unknown; path?: unknown } | null | undefined>
    const exact = matches.filter(entry => entry?.id === workspace.id && entry?.path === workspace.path)
    if (exact.length !== 1) throw new Error('索引工作区不匹配或重复')
    const result = exact[0] as {
      status?: unknown; sampledAt?: unknown; repoRoot?: unknown
      branch?: unknown; head?: unknown; origin?: unknown; commonDir?: unknown
    }
    if (!['git', 'not_git', 'unavailable'].includes(String(result.status))) throw new Error('索引状态不合法')
    if (!Number.isFinite(Date.parse(String(result.sampledAt)))) throw new Error('索引缺少采样时间')
    const entry: WorkspaceIndexEntry = { ...workspace, sampledAt: String(result.sampledAt), status: String(result.status) }
    if (result.status === 'git') {
      if (typeof result.repoRoot !== 'string' || !isAbsolute(result.repoRoot)) throw new Error('仓库根必须为绝对路径')
      entry.repoRoot = result.repoRoot
      for (const field of ['branch', 'head', 'origin', 'commonDir']) {
        const v = result[field as keyof typeof result]
        entry[field] = typeof v === 'string' ? v.slice(0, 4096) : null
      }
      entry.origin = entry.origin === null ? null : redactRemote(entry.origin)
    }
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

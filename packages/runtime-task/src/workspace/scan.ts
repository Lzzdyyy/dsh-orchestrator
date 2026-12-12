// Registered-workspace read-only index: worker scan, task_report persists to settings; no user memory writes.
// When git cannot run at all (sandbox EPERM/EACCES/ENOENT) the entry is marked unavailable with a reason —
// there is no fs reimplementation of git probing to disagree with the real thing.
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { runGit, type GitRunner } from '../worktree.ts'
import { getSetting, setSetting, type Task } from '../../../runtime-core/src/ledger.ts'
import { parseJsonValue, recordOf } from '../../../kernel/src/util.ts'

const WORKSPACE_INDEX_KEY = 'workspace_repo_index'
export const INDEX_TITLE = '工作区与仓库索引'

/** 一条已登记工作区（scan 输入）：路径必填，其余字段原样带出。 */
const workspaceSchema = z.looseObject({ id: z.string().optional(), title: z.string().optional(), path: z.string() })
export type WorkspaceLike = z.input<typeof workspaceSchema>

/** 一条索引快照条目（scan 输出，逐字段可追溯）。 */
export interface WorkspaceIndexEntry {
  id?: string; title?: string; path: string; sampledAt: string; status: string
  repoRoot?: string; branch?: string | null; head?: string | null; origin?: string | null; commonDir?: string | null
  [key: string]: unknown
}

/** 落盘的索引快照（`workspace_repo_index`）。 */
export interface WorkspaceIndexSnapshot { recordedAt: string; sourceTaskId: string; entries: WorkspaceIndexEntry[] }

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
        // 子进程根本起不来（沙箱拒绝/缺 git）：不猜仓库事实，标注原因保持 unavailable。
        if (root.spawnError !== null) entry.reason = `git 探测不可用：子进程无法启动（${root.spawnError}）`
        else entry.status = /not a git repository/i.test(root.stderr ?? '') ? 'not_git' : 'unavailable'
        continue
      }
      entry.status = 'git'
      entry.repoRoot = root.stdout.trim()
      for (const [field, args] of PROBES) {
        const result = await git(args, { cwd: workspace.path })
        entry[field] = result.ok ? (field === 'origin' ? redactRemote(result.stdout) : result.stdout.trim()) : null
      }
    } catch { entry.status = 'unavailable' }
  }
  return { entries }
}

/** 快照形状：落盘自写，但读取侧仍逐字段校验（旧库/手改库不能让 entries.map/filter 崩）。 */
const workspaceIndexShape = z.object({
  recordedAt: z.string(), sourceTaskId: z.string(),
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
  id: z.unknown().optional(), path: z.unknown().optional(), status: z.enum(['git', 'not_git', 'unavailable'], { error: '索引状态不合法' }),
  sampledAt: z.unknown().refine(value => Number.isFinite(Date.parse(String(value))), { error: '索引缺少采样时间' }).transform(value => String(value)),
  repoRoot: z.string().refine(isAbsolute, { error: '仓库根必须为绝对路径' }).optional(),
  branch: z.unknown().optional(), head: z.unknown().optional(), origin: z.unknown().optional(), commonDir: z.unknown().optional(),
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

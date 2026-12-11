// 宿主受限产物写入口 + 产物位置/可读性/保护判据（原 artifact/store.ts + location.ts + protection.ts）。
//
// 为什么合成一个模块：三条判据（能不能写、能不能读、会不会被工作写根覆盖）本来就在同一份路径事实上做判断，
// 拆开后每一步都要跨文件确认「你用的 realpath 口径和我的是不是同一个」。原路径保留 re-export shim。
//
// 位置判据（审计 §2.1 / §2.5 / §4.3.2）：把**已登记产物**提升为唯一合法性判据，四条读取路径同源：
//   - `read_workspace`：工作区包含性 **OR** 已登记产物；
//   - `preview` / 右侧栏：本来就是登记表；
//   - `present`：可交付性用 `deliverableOf`。
// 三条边界（安全语义）：
//   1. 登记表**不扩大**读取面：只有被任务显式/自动登记过的路径才可读；
//   2. 登记表**不借符号链接**：已登记的链接只留词法路径，不放行真实路径；
//   3. 已登记的**目录**放开它的子树，已登记的文件只放开它自己。
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { isAbsolute, dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
// 直接取台账的域模块（不走 ../ledger.ts 门面）：ledger/create.ts 要调本模块的 ensureArtifactDirectory，
// 走门面会形成 ledger.ts ↔ artifact/store.ts 的环。
import { artifactStoreRootOf } from '../ledger/db.ts'
import { getSetting, setSetting } from '../ledger/settings.ts'
import { getTask, setTaskArtifacts } from '../ledger/tasks.ts'
import type { Task } from '../ledger/tasks.ts'
import { errorCodeOf } from '../../../kernel/src/cause.ts'
import { parseJsonValue, text } from '../../../kernel/src/util.ts'
import { sanitizePlanStem, MAX_PLAN_CHARS } from '../plan-doc.ts'

const NAME_ERROR = '文档名必须是文件名，不能包含路径'
const CONTENT_ERROR = `文档正文不能为空，且不得超过 ${MAX_PLAN_CHARS} 字`

// ── 产物位置与可读性（原 location.ts） ───────────────────────────────────────

/** 可交付性分类（present 口径）。 */
const deliverableSchema = z.enum(['file', 'directory', 'symlink', 'missing', 'relative', 'other'])
export type DeliverableKind = z.infer<typeof deliverableSchema>

/** 登记某条产物的任务信息（渲染头与拒绝文案用）。 */
export interface ArtifactOwner { taskId?: string, ref?: string, label?: string }
/** 已登记产物索引。 */
export interface RegisteredArtifacts { files: Set<string>; dirs: string[]; owners: Map<string, ArtifactOwner>; missing: Set<string> }
/** 命中登记表的结果（目录命中时带 `viaDir`）。 */
export interface RegisteredMatch extends ArtifactOwner { viaDir?: string }

/** 台账行里的一条登记产物（`tasks.artifacts_json` 边界）：只有绝对路径可登记，其余字段原样带出。 */
const artifactSchema = z.looseObject({ path: z.string().trim().min(1).refine(isAbsolute).catch(''), label: z.unknown().optional() })

/** 包含性判定：`path` 等于 `root` 或在 `root` 之下（两边都应是真实路径）。 */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

const realPathOf = (value: string): string | undefined => {
  try {
    return realpathSync(value)
  } catch {
    return undefined
  }
}

/** lstat 判 type：不存在（ENOENT）单独成类，其余异常按「不可交付」。 */
const classifyPath = (raw: string): string => {
  if (raw === '') return 'other'
  if (!isAbsolute(raw)) return 'relative'
  let stats
  try {
    stats = lstatSync(raw)
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? 'missing' : 'other'
  }
  return stats.isFile() ? 'file' : stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'directory' : 'other'
}

/** 可交付性分类（与「能不能读」共用一套类型判定）。 */
export function deliverableOf(path: unknown): DeliverableKind {
  return deliverableSchema.parse(classifyPath(text(path)))
}

/**
 * 台账 → 已登记产物索引。
 * `files`：已登记产物的真实路径；`dirs`：已登记目录的真实路径（放开子树）；
 * `owners`：真实路径 → 登记它的任务；`missing`：登记过但已不在的路径（只用于把错误从「越界」纠正成「不存在」）。
 */
export function registeredArtifacts(tasks: unknown = []): RegisteredArtifacts {
  const files = new Set<string>()
  const dirs: string[] = []
  const owners = new Map<string, ArtifactOwner>()
  // 登记过但文件已不在的路径：**不可读**（不进 files），但保留下来是为了给准确的错误。
  const missing = new Set<string>()
  const rows = z.array(z.looseObject({
    id: z.unknown().optional(),
    ref: z.unknown().optional(),
    artifacts: z.array(artifactSchema).catch([]).default([]),
  }).catch({ artifacts: [] })).catch([]).parse(tasks)
  for (const task of rows) {
    for (const artifact of task.artifacts) {
      const raw = artifact.path
      if (raw === '') continue
      let stats
      try {
        stats = lstatSync(raw)
      } catch {
        missing.add(resolve(raw))
        continue
      }
      // 登记表不借符号链接放行：链接本身只留词法路径，真实路径不登记。
      const real = stats.isSymbolicLink() ? undefined : realPathOf(raw)
      if (real === undefined) continue
      if (!files.has(real)) {
        files.add(real)
        owners.set(real, { taskId: String(task.id ?? ''), ref: text(task.ref), label: text(artifact.label) })
      }
      if (stats.isDirectory() && !dirs.includes(real)) dirs.push(real)
    }
  }
  return { files, dirs, owners, missing }
}

/** 这条路径是否**登记过**（含已缺失的登记项）；只用于区分错误文案，不构成可读授权。 */
export const isRegisteredPath = (realPath: unknown, registered: RegisteredArtifacts | null | undefined): boolean => {
  const raw = text(realPath)
  if (raw === '' || registered === null || registered === undefined) return false
  return isRegisteredArtifact(raw, registered) || registered.missing.has(resolve(raw))
}

const NO_OWNER: ArtifactOwner = { taskId: '', ref: '', label: '' }

/**
 * 真实路径是否命中登记表。
 * @param options `alreadyReal`：调用方已解析过真实路径，跳过重复的 `realpathSync`
 * @returns 命中返回登记信息
 */
export function registeredMatch(
  realPath: unknown,
  registered: RegisteredArtifacts | null | undefined,
  options: { alreadyReal?: boolean } = {},
): RegisteredMatch | undefined {
  const { alreadyReal } = z.object({ alreadyReal: z.boolean().catch(false).default(false) }).parse(options)
  const raw = text(realPath)
  if (raw === '' || registered === null || registered === undefined || registered.files.size === 0) return undefined
  // 输入按真实路径归一：登记表里是真实路径（`/private/var/…`），调用方可能给词法路径（`/var/…`）。
  const absolute = alreadyReal ? raw : (realPathOf(raw) ?? resolve(raw))
  if (registered.files.has(absolute)) return registered.owners.get(absolute) ?? NO_OWNER
  for (const dir of registered.dirs) {
    if (isInside(dir, absolute)) return { ...(registered.owners.get(dir) ?? NO_OWNER), viaDir: dir }
  }
  return undefined
}

/** 是否是可读的已登记产物（`registeredMatch` 的布尔版）。 */
export const isRegisteredArtifact = (realPath: unknown, registered: RegisteredArtifacts | null | undefined): boolean =>
  registeredMatch(realPath, registered) !== undefined

// ── 覆盖检查（原 protection.ts） ─────────────────────────────────────────────
// DSH 已解析写根的覆盖检查；不自建沙箱，不把私有目录 chmod 当安全边界。

/** 覆盖检查需要的策略字段（外部策略对象在边界按 schema 收窄；未知 mode 回落 workspace-write）。 */
const policySchema = z.object({
  mode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).catch('workspace-write'),
  workspaceRoot: z.string().optional(),
  additionalWritableRoots: z.array(z.string()).catch([]).default([]),
})
export type ProtectionPolicy = z.input<typeof policySchema>

/** `artifactProtection` 的入参（可选参数缺省由 schema 给）。 */
const protectionOptionsSchema = z.object({
  store: z.string().nullish(),
  policy: z.unknown().nullish(),
  target: z.string().nullish(),
  temporaryRoots: z.array(z.string()).default(() => ['/tmp', tmpdir()]),
})

/** 覆盖检查结果。 */
export interface ArtifactProtectionResult { ok: boolean; protected?: boolean; reason?: string }

function canonical(path: string): string {
  let cursor = resolve(path)
  while (!existsSync(cursor) && dirname(cursor) !== cursor) cursor = dirname(cursor)
  return join(realpathSync(cursor), relative(cursor, resolve(path)))
}

const UNVERIFIABLE = '无法核验宿主产物存储保护边界'

export function artifactProtection(options: unknown = {}): ArtifactProtectionResult {
  const { store, policy: raw, target, temporaryRoots } = protectionOptionsSchema.parse(options)
  const policy = policySchema.safeParse(raw)
  if (!store || !policy.success) return { ok: false, reason: UNVERIFIABLE }
  if (policy.data.mode === 'danger-full-access') return { ok: true, protected: false, reason: '完整访问不保证产物防覆盖' }
  if (policy.data.mode === 'read-only') return { ok: true, protected: true }
  try {
    const privatePath = canonical(store)
    const roots = [
      ...(policy.data.workspaceRoot !== undefined ? [policy.data.workspaceRoot] : []),
      ...policy.data.additionalWritableRoots,
      ...(target !== null && target !== undefined ? [target] : []),
      ...temporaryRoots,
    ]
    if (roots.some(root => isInside(canonical(root), privatePath) || isInside(privatePath, canonical(root)))) {
      return { ok: false, reason: '工作写根覆盖宿主产物库；请缩小工作范围或使用库外工作目录' }
    }
    return { ok: true, protected: true }
  } catch { return { ok: false, reason: '无法核验宿主产物存储真实路径' } }
}

// ── 受限写入口（原 store.ts） ────────────────────────────────────────────────

/** 已保存文档的持久记录（回放键下的 settings JSON）。 */
const documentRecordSchema = z.object({ path: z.string(), digest: z.string() })
type DocumentRecord = z.infer<typeof documentRecordSchema>

/** `saveArtifactDocument` 的入参（schema 真源）：issue 文案就是既有拒绝文案，按字段顺序短路。 */
const saveOptionsSchema = z.object({
  name: z.string({ error: NAME_ERROR }).trim().min(1, NAME_ERROR)
    .refine(value => !/[\\/\u0000-\u001f]/.test(value) && value !== '.' && value !== '..', NAME_ERROR),
  content: z.string({ error: CONTENT_ERROR }).trim().min(1, CONTENT_ERROR).max(MAX_PLAN_CHARS, CONTENT_ERROR),
  callId: z.unknown().optional(),
  label: z.unknown().optional(),
  mainDir: z.string().optional(),
  db: z.custom<DatabaseSync>().optional(),
  task: z.custom<Task>().optional(),
}).refine(value => value.db !== undefined && value.task !== undefined, { error: '缺少台账或任务，不能保存产物文档', path: ['db'] })

/** 单段安全判定：不是符号链接；（requireDirectory 时）还必须是普通目录。 */
function assertSafeSegment(part: string, { requireDirectory = false, message = 'symlink' }: { requireDirectory?: boolean, message?: string } = {}): Stats {
  const stat = lstatSync(part)
  if (stat.isSymbolicLink() || (requireDirectory && !stat.isDirectory())) throw new Error(message)
  return stat
}

/** 祖先链不许有符号链接：从 path 上溯到 root（不含 root），逐段判。写侧唯一判据。 */
export function assertNoSymlinkChain(root: string, path: string): void {
  const base = resolve(root)
  for (let cursor = resolve(path); cursor !== base; cursor = dirname(cursor)) {
    if (cursor === dirname(cursor)) break // 防御：不变量被破坏时也别死循环
    assertSafeSegment(cursor)
  }
}

/** 不允许路径链上的软链接；系统级 /var → /private/var 在入口 realpath 后归一。 */
export function secureDirectory(root: string, path: string): string {
  const base = realpathSync(root)
  const target = resolve(path)
  if (!isInside(base, target)) throw new Error('产物路径越界')
  const parts: string[] = []
  for (let cursor = target; cursor !== base; cursor = dirname(cursor)) parts.unshift(cursor)
  for (const part of parts) {
    if (!existsSync(part)) mkdirSync(part)
    assertSafeSegment(part, { requireDirectory: true, message: '产物目录不是安全的普通目录' })
  }
  return target
}

export function ensureArtifactDirectory(db: DatabaseSync, task: Task | undefined, mainDir: string | undefined): string {
  if (task === undefined) throw new Error('没有任务，不能初始化产物目录')
  const latest = getTask(db, task.id) ?? task
  let display = latest.artifact_dir
  if (!display) {
    if (!mainDir) throw new Error('没有主会话工作区，不能初始化产物目录')
    mkdirSync(mainDir, { recursive: true })
    const main = realpathSync(mainDir)
    display = secureDirectory(main, join(main, 'artifacts', task.id))
  } else secureDirectory(dirname(dirname(display)), display)
  secureDirectory(display, join(display, 'staging'))
  const privateBase = artifactStoreRootOf(db)
  if (!privateBase) throw new Error('没有宿主产物存储目录')
  mkdirSync(privateBase, { recursive: true })
  const base = realpathSync(privateBase)
  const store = latest.artifact_store_dir ?? join(base, task.id)
  secureDirectory(base, store)
  const identity = { taskId: task.id, title: task.title, coordinatorSession: task.coordinator_session, store, display }
  if (!existsSync(join(store, 'task.json'))) writeFileSync(join(store, 'task.json'), JSON.stringify(identity), { flag: 'wx', mode: 0o600 })
  // 引用被改写不会改变台账真源，也不经软链接开放宿主私有库。
  const reference = join(display, 'storage.json')
  if (!existsSync(reference)) writeFileSync(reference, JSON.stringify(identity), { flag: 'wx', mode: 0o600 })
  db.prepare('UPDATE tasks SET artifact_dir = ?, artifact_store_dir = ? WHERE id = ?').run(display, store, task.id)
  return store
}

export function saveArtifactDocument(options: unknown = {}): DocumentRecord & { chars: number, bytes: number } {
  const parsed = saveOptionsSchema.safeParse(options)
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? NAME_ERROR)
  const { db, task, mainDir, name, content, callId, label } = parsed.data
  if (db === undefined || task === undefined) throw new Error('缺少台账或任务，不能保存产物文档')
  const root = ensureArtifactDirectory(db, task, mainDir)
  const docs = secureDirectory(root, join(root, 'docs'))
  const key = callId ? `artifact.document:${task.id}:${createHash('sha256').update(String(callId)).digest('hex')}` : null
  const digest = createHash('sha256').update(`${name}\0${content}`).digest('hex')
  const stored = key === null ? undefined : getSetting(db, key)
  const replay = stored === undefined || stored === '' ? undefined : documentRecordSchema.safeParse(parseJsonValue(stored))
  if (replay !== undefined && !replay.success) throw new Error('已保存文档记录无效')
  if (replay?.data.digest !== undefined && replay.data.digest !== digest) throw new Error('同一调用不能改变文档内容')
  if (replay !== undefined && dirname(replay.data.path) !== docs) throw new Error('已保存文档路径不安全')
  let record = replay?.data
  if (record === undefined) {
    const stem = sanitizePlanStem(name).replace(/\.md$/, '')
    let version = 1
    while (existsSync(join(docs, `${stem}-${version}.md`))) version += 1
    record = { path: join(docs, `${stem}-${version}.md`), digest }
    // 先持久保留调用对应版本；保存后登记前崩溃也不会另生成版本。
    if (key) setSetting(db, key, JSON.stringify(record))
  }
  const { path } = record
  if (!existsSync(path)) {
    const pending = `${path}.pending`
    // 中断的临时文件可重写；最终版本只在完整写入后出现。
    const fd = openSync(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600)
    try { writeFileSync(fd, content, 'utf8') } finally { closeSync(fd) }
    renameSync(pending, path)
  }
  if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile() || readFileSync(path, 'utf8') !== content) throw new Error('已保存文档缺失、内容改变或不安全')
  setTaskArtifacts(db, task.id, [{ path, label: typeof label === 'string' && label.trim() !== '' ? label : name, exists: true }], { reread: false })
  return { ...record, chars: content.length, bytes: Buffer.byteLength(content) }
}

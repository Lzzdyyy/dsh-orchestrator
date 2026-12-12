// 一个阶段一次保存：工作文件候选 != 用户显式交付文档；Git 不复制代码。
// 入参（装配参数）与清单（manifest.json 回放）都在边界按 schema 收窄。
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { runGit } from '../../../runtime-task/src/worktree.ts'
import type { GitRunner } from '../../../runtime-task/src/worktree.ts'
import { collectWorkspaceArtifacts, changedEventsOf } from './collect.ts'
import type { CollectArtifactsResult, WorkspaceChangesService } from './collect.ts'
import { assertNoSymlinkChain, ensureArtifactDirectory, secureDirectory } from '../../../runtime-core/src/artifact/store.ts'
import { errorCodeOf } from '../../../kernel/src/cause.ts'
import { isInside } from '../../../runtime-core/src/artifact/location.ts'
import { getTask, setTaskArtifactStage, setTaskArtifacts } from '../../../runtime-core/src/ledger.ts'
import type { Task, TaskArtifact } from '../../../runtime-core/src/ledger/tasks.ts'
import { idOf, messageFieldOf, parseJsonValue, recordOf } from '../../../kernel/src/util.ts'

/** git 探测的三种模式。 */
export type GitMode = 'git' | 'non-git' | 'unknown'

/** `inspectGit` 的结果（判别联合：git 支才有 root/head/branch/checked；非 git 支 changes 恒为空）。 */
export type GitState =
  | { mode: 'git', root: string, head: string | null, branch: string | null, checked: boolean, unarchived: boolean, changes: string[], ignoreProbe?: 'failed' }
  | { mode: 'non-git' | 'unknown', unarchived: true, changes: readonly string[] }

/** 清单里一条文件记录的落盘状态（生产值只有这几个，见 materializeFiles / materializeDocuments）。 */
export type StageFileStatus = 'git-reference' | 'unknown' | 'saved' | 'unstable' | 'missing-or-deleted' | 'rejected'

/** 阶段清单里的一条工作文件记录。 */
export interface StageFileRecord { source: string, origin: string, path: string | null, status: StageFileStatus, reason?: unknown }

/** 阶段清单里的一条产物（显式文档或快照文件）。 */
export interface StageArtifact { path?: unknown, label?: unknown, exists?: unknown, [key: string]: unknown }

/** 一次阶段快照（manifest.json 的内容）。 */
export interface StageSnapshot {
  taskId: string, title: string, attempt: number, key?: unknown, cwd?: string, createdAt: number,
  mode: GitMode, git: GitState, interrupted: boolean, protection: string, complete: boolean, coverage: string,
  omitted: number, documentsOmitted: number, eventSeq: number | null, missingSummarySeqs: number[],
  files: StageFileRecord[], artifacts: StageArtifact[], path: string,
  excluded?: Array<{ source: string, origin: string, reason: string }>
}

/** `collectArtifactStage` 的入参（可选参数缺省由 schema 给）。 */
const stageOptionsSchema = z.object({
  db: z.custom<DatabaseSync>(), task: z.custom<Task>(), cwd: z.string(), mainDir: z.string().nullish(),
  session: z.unknown().optional(), workspaceChanges: z.unknown().optional(),
  changedFiles: z.array(z.unknown()).default([]), artifacts: z.array(z.unknown()).default([]),
  key: z.unknown().optional(), eventSeq: z.unknown().optional(),
  artifactsOmitted: z.number().finite().catch(0).default(0), interrupted: z.boolean().catch(false).default(false),
  run: z.custom<GitRunner>().default(() => runGit),
})
export type CollectArtifactStageOptions = z.input<typeof stageOptionsSchema>

const errorReasonOf = (error: unknown): unknown => errorCodeOf(error) ?? messageFieldOf(error)

/** 宿主摘要服务收窄（外部注入，形状不定）：只认可调用的 `summary`，并保持它原来的 this。 */
function changesOf(value: unknown): WorkspaceChangesService | undefined {
  const summary = recordOf(value)?.summary
  return typeof summary === 'function' ? { summary: (sessionId, seq) => summary.call(value, sessionId, seq) } : undefined
}

export async function inspectGit(cwd: string, run: GitRunner = runGit): Promise<GitState> {
  const repo = await run(['rev-parse', '--show-toplevel'], { cwd })
  if (!repo.ok) {
    return {
      mode: !repo.spawnError && /not a git repository/i.test(repo.stderr ?? '') ? 'non-git' : 'unknown',
      unarchived: true,
      changes: [],
    }
  }
  const root = repo.stdout.trim()
  // 三个探测互不依赖（都不读对方输出），并发不改变结果；`--show-toplevel` 仍是前置（决定 mode）。
  const [head, branch, status] = await Promise.all([
    run(['rev-parse', 'HEAD'], { cwd }),
    run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd }),
    // 不要 `--ignored`：manifest 只记人写的代码，`node_modules/`、`.pnpm/`、`dist/` 这类被 ignore 的
    // 路径既不该进 `changes`，也不该把「只有 ignore 文件在工作」的仓库标成未归档。
    run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd }),
  ])
  return {
    mode: 'git', root, head: head.ok ? head.stdout.trim() : null,
    branch: branch.ok ? branch.stdout.trim() : null,
    checked: status.ok && head.ok,
    unarchived: !status.ok || !head.ok || status.stdout.length > 0,
    changes: status.ok ? status.stdout.split('\0').filter(Boolean) : [],
  }
}

// 一次问一批候选；批量上限只是防命令行过长，50 条远低于任何平台的 argv 上限。
const LIST_BATCH = 50

/**
 * 批量问 git「这些路径里哪些是 Git 视野内的」——即 tracked 或「未跟踪且未被 ignore」。
 *
 * 为什么不用 `git status --ignored`：那会把整个 ignore 树都吐出来（正是本次要修的问题）。
 * 为什么不用 `git check-ignore`：它要 `-z` 就必须 `--stdin`，而 `runGit` 没有 stdin 面；
 * `ls-files --cached --others --exclude-standard` 一次就能给出精确 keep 集合，
 * `-z` 直接可用，而且用 `:(literal)` 关掉 pathspec 的通配语义。
 *
 * @returns 值为 repo 根相对、`/` 分隔的路径；`verified=false` 表示核验失败（不假装过滤过）。
 */
async function keptPaths(root: string, rels: string[], run: GitRunner): Promise<{ listed: Set<string>, verified: boolean }> {
  const listed = new Set<string>()
  let verified = true
  for (let index = 0; index < rels.length; index += LIST_BATCH) {
    const result = await run(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
      ...rels.slice(index, index + LIST_BATCH).map(rel => `:(literal)${rel}`)], { cwd: root })
    if (!result.ok) { verified = false; continue }
    for (const path of String(result.stdout ?? '').split('\0')) if (path !== '') listed.add(path)
  }
  return { listed, verified }
}

/**
 * Git 模式的候选过滤：`files[]` 只留 tracked 与「未跟踪且未被 ignore」的路径。
 * `.git` 内、repo 外、被 ignore 的候选一律排除，原因（`inside-git-dir` / `outside-repo` /
 * `ignored` / `missing-or-deleted`）随 `stage.excluded` 落盘——能看出为什么没进清单。
 * 非 Git / unknown 分支不调用这里，行为保持原样。
 */
async function excludedGitCandidates(git: GitState, candidates: Map<string, string>, run: GitRunner): Promise<Map<string, string>> {
  const excluded = new Map<string, string>()
  if (git.mode !== 'git' || git.root === '') return excluded
  const repoRoot = resolve(git.root)
  const relById = new Map<string, string>()
  for (const source of candidates.keys()) {
    const absolute = resolve(source)
    if (!isInside(repoRoot, absolute)) { excluded.set(absolute, 'outside-repo'); continue }
    const rel = relative(repoRoot, absolute).split(sep).join('/')
    if (rel === '.git' || rel.startsWith('.git/')) { excluded.set(absolute, 'inside-git-dir'); continue }
    relById.set(absolute, rel)
  }
  if (relById.size === 0) return excluded
  const { listed, verified } = await keptPaths(repoRoot, [...new Set(relById.values())], run)
  if (!verified) {
    git.ignoreProbe = 'failed'
    return excluded
  }
  const list = [...listed]
  for (const [absolute, rel] of relById) {
    // 目录候选：git 列的是它下面的文件，前缀命中同样算「在 Git 视野里」。
    if (listed.has(rel) || list.some(path => path.startsWith(`${rel}/`))) continue
    // 不在 Git 视野里：文件还在就是被 ignore（tracked 不会走到这里），否则已经不在工作区。
    excluded.set(absolute, existsSync(absolute) ? 'ignored' : 'missing-or-deleted')
  }
  return excluded
}

const readFileChunk = (fd: number, buffer: Buffer): number => readSync(fd, buffer, 0, buffer.length, null)

function copyOrdinaryFile(cwd: string, source: string, destination: string, storeRoot: string): 'saved' | 'unstable' {
  const rawRoot = resolve(cwd)
  if (!isInside(rawRoot, source)) throw new Error('outside-workspace')
  // 检查父路径及文件本身，不借软链接扩大宿主读取面。
  assertNoSymlinkChain(rawRoot, source)
  if (!isInside(realpathSync(rawRoot), realpathSync(source))) throw new Error('outside-workspace')
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) throw new Error('not-file')
    secureDirectory(storeRoot, dirname(destination))
    const output = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      // 流式复制，文件大小不受内存上限影响；同步 I/O 保持复制期间本插件不会让出给另一任务。
      const buffer = Buffer.alloc(64 * 1024)
      let read
      while ((read = readFileChunk(fd, buffer)) > 0) writeFileSync(output, buffer.subarray(0, read))
    } finally { closeSync(output) }
    const after = fstatSync(fd)
    const current = lstatSync(source)
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== current.ino || before.mtimeMs !== current.mtimeMs) return 'unstable'
    return 'saved'
  } finally { closeSync(fd) }
}

/**
 * manifest.json 的形状校验（replay 入口）：git 状态按 `mode` 判别联合解析（三种探测结果载荷不同），
 * register 会把 path / complete / artifacts 写进台账，坏清单不能带病落库。
 * 只校验被消费的字段，旧版本缺新字段仍可 replay。
 */
const gitStateSchema = z.discriminatedUnion('mode', [
  z.looseObject({ mode: z.literal('git'), root: z.string(), head: z.string().nullable(), branch: z.string().nullable(), checked: z.boolean(), unarchived: z.boolean(), changes: z.array(z.string()) }),
  z.looseObject({ mode: z.literal('non-git'), unarchived: z.literal(true), changes: z.array(z.string()) }),
  z.looseObject({ mode: z.literal('unknown'), unarchived: z.literal(true), changes: z.array(z.string()) }),
])
const stageSnapshotSchema = z.looseObject({
  path: z.string(), complete: z.boolean(), artifacts: z.array(z.looseObject({})),
  mode: z.enum(['git', 'non-git', 'unknown']), git: gitStateSchema, files: z.array(z.looseObject({})).catch([]).default([]),
})

function parseStageSnapshot(raw: string): StageSnapshot {
  const parsed = stageSnapshotSchema.safeParse(parseJsonValue(raw))
  if (!parsed.success) throw new Error('invalid-stage-manifest')
  return parsed.data as unknown as StageSnapshot
}

/**
 * 收集一次产物阶段快照（台账写入 + 快照目录 + 清单）。
 */
export async function collectArtifactStage(options: CollectArtifactStageOptions): Promise<StageSnapshot> {
  const parsed = stageOptionsSchema.parse(options)
  const { db, task, cwd, mainDir, session, workspaceChanges, changedFiles, artifacts, key, eventSeq, artifactsOmitted, run } = parsed
  let { interrupted } = parsed
  const root = ensureArtifactDirectory(db, task, mainDir ?? undefined)
  const id = createHash('sha256').update(String(key ?? `${task.attempts ?? 0}:${Date.now()}`)).digest('hex').slice(0, 24)
  const snapshots = secureDirectory(root, join(root, 'snapshots'))
  const finalDir = join(snapshots, id)
  const manifestPath = join(finalDir, 'manifest.json')
  const register = (stage: StageSnapshot): StageSnapshot => {
    // 始终保留本阶段清单，超过面板容量的文件仍在清单里完整可追溯。
    const incoming: TaskArtifact[] = [{ path: stage.path, label: stage.complete ? '阶段快照' : '阶段快照（不完整）', exists: true }, ...stage.artifacts] as TaskArtifact[]
    // 本阶段清单排在最前；收集动作不刷 updated_at/last_event_at，也不回读台账。
    setTaskArtifacts(db, task.id, incoming, { position: 'front', touch: false, reread: false })
    setTaskArtifactStage(db, task.id, stage)
    return stage
  }
  if (existsSync(manifestPath)) {
    secureDirectory(root, finalDir)
    if (lstatSync(manifestPath).isSymbolicLink()) throw new Error('unsafe-manifest')
    return register(parseStageSnapshot(readFileSync(manifestPath, 'utf8')))
  }
  const temp = secureDirectory(root, join(snapshots, `${id}.${Date.now()}.pending`))
  const coverage = stageCoverage(session, workspaceChanges, cwd, eventSeq)
  const git = await inspectGit(cwd, run)
  if (task.status === 'running' && getTask(db, task.id)?.status !== 'running') interrupted = true
  const stage: StageSnapshot = {
    taskId: task.id, title: task.title, attempt: task.attempts ?? 0, key, cwd,
    createdAt: Date.now(), mode: git.mode, git, interrupted,
    protection: task.access === 'full' ? 'unprotected-full-access' : 'private-store',
    // complete 先占位，等文件落盘后由 stageComplete 一次判定（见下）。
    complete: false, coverage: coverage.available ? 'host-captured' : 'explicit-only',
    omitted: coverage.auto.omitted, documentsOmitted: artifactsOmitted, eventSeq: coverage.required ?? null,
    missingSummarySeqs: coverage.missingSummarySeqs, files: [], artifacts: [], path: manifestPath,
  }
  await materializeFiles(stage, coverage.auto, changedFiles, git, cwd, root, task, temp, finalDir, run)
  materializeDocuments(stage, artifacts, cwd, root, task, id)
  stage.complete = stageComplete(interrupted, git, coverage, artifactsOmitted, stage.files)
  publishStage(temp, finalDir, stage)
  return register(stage)
}

/** 阶段覆盖率（自动收集结果 + 摘要缺口）。 */
interface StageCoverage { auto: CollectArtifactsResult, required: number | undefined, missingSummarySeqs: number[], available: boolean }

/** 落成状态：这三种表示「没有失败证据」，其余（unstable / missing-or-deleted / rejected）都算不完整。 */
const SAVED_STATUSES: ReadonlySet<StageFileStatus> = new Set(['saved', 'git-reference', 'unknown'])

/**
 * 阶段是否完整（唯一判定点）：探测可信 + 覆盖率完整 + 每个文件都落成。
 * 不完整时禁止据此清理来源目录，所以这里只读事实、由同一条表达式给出结论。
 */
const stageComplete = (interrupted: boolean, git: GitState, coverage: StageCoverage, artifactsOmitted: number, files: readonly StageFileRecord[]): boolean =>
  !interrupted
  && git.mode !== 'unknown'
  && (git.mode !== 'git' || git.checked === true)
  && !(git.mode !== 'git' && !coverage.available)
  && coverage.auto.omitted === 0
  && artifactsOmitted === 0
  && files.every(file => SAVED_STATUSES.has(file.status))

/** 覆盖率与摘要：同一批事件只取一次；summary 按 seq 记忆化，自动收集与缺口判定共用。 */
function stageCoverage(session: unknown, workspaceChanges: unknown, fallbackCwd: string, eventSeq: unknown): StageCoverage {
  const events = changedEventsOf(session)
  const changes = changesOf(workspaceChanges)
  const summaries = new Map<number, unknown>()
  const summaryFor = (seq: number): unknown => {
    if (!summaries.has(seq)) {
      let value: unknown
      try {
        value = changes?.summary?.(idOf(session), seq)
      } catch {
        value = undefined
      }
      summaries.set(seq, value)
    }
    return summaries.get(seq)
  }
  const auto = collectWorkspaceArtifacts({ session, workspaceChanges: changes, fallbackCwd, events, summaryFor })
  const required = Number.isFinite(eventSeq) ? eventSeq as number : events.at(-1)?.seq
  const missingSummarySeqs: number[] = []
  for (const seq of new Set<number>([...events.map(event => event.seq), ...(Number.isFinite(required) ? [required as number] : [])])) {
    if (!summaryFor(seq)) missingSummarySeqs.push(seq)
  }
  return {
    auto, required, missingSummarySeqs,
    available: Number.isFinite(required) && auto.turns > 0 && missingSummarySeqs.length === 0,
  }
}

/**
 * 一条工作文件候选的初始落盘状态（纯判定）：git 只记引用，unknown 不复制也不判死，non-git 去复制。
 * 复制结果（saved / unstable / rejected）随后覆写。
 */
const initialStatus = (mode: GitMode): StageFileStatus => mode === 'git' ? 'git-reference' : mode === 'unknown' ? 'unknown' : 'saved'

/** 工作文件候选 → 真实文件：files/excluded/artifacts 与 complete 置位逐字沿用原语义。 */
async function materializeFiles(stage: StageSnapshot, auto: CollectArtifactsResult, changedFiles: unknown[], git: GitState, cwd: string, root: string, task: Task, temp: string, finalDir: string, run: GitRunner): Promise<void> {
  const candidates = new Map<string, string>()
  for (const a of auto.artifacts) candidates.set(resolve(a.path), 'host')
  for (const path of changedFiles) if (typeof path === 'string' && path.trim()) candidates.set(resolve(cwd, path), 'explicit')
  // 产物库里的文件不是工作文件候选：先剔掉，再只为真正的工作文件问一次 ignore。
  const workCandidates = [...candidates].filter(([source]) =>
    !isInside(root, source) && !(task.artifact_dir && isInside(task.artifact_dir, source)))
  const excluded = git.mode === 'git' && workCandidates.length > 0
    ? await excludedGitCandidates(git, new Map(workCandidates), run)
    : new Map()
  for (const [source, origin] of workCandidates) {
    const reason = excluded.get(source)
    if (reason !== undefined) {
      stage.excluded ??= []
      stage.excluded.push({ source, origin, reason })
      continue
    }
    const record: StageFileRecord = { source, origin, path: null, status: initialStatus(git.mode) }
    stage.files.push(record)
    if (git.mode !== 'non-git') continue
    try {
      const rel = relative(resolve(cwd), source)
      if (!isInside(resolve(cwd), source)) throw new Error('outside-workspace')
      const target = join(temp, 'files', rel)
      record.status = copyOrdinaryFile(cwd, source, target, root)
      record.path = join(finalDir, relative(temp, target))
      if (record.status === 'saved') stage.artifacts.push({ path: record.path, label: basename(source), exists: true })
    } catch (error) {
      record.status = errorCodeOf(error) === 'ENOENT' ? 'missing-or-deleted' : 'rejected'
      record.reason = errorReasonOf(error)
    }
  }
}

/** 显式交付文档：产物库内的文档校验后登记，库外/任务产物库的复制进 docs/<id>。 */
function materializeDocuments(stage: StageSnapshot, artifacts: unknown[], cwd: string, root: string, task: Task, id: string): void {
  for (const artifact of artifacts) {
    const record = recordOf(artifact) ?? {}
    const source = resolve(cwd, record.path as string)
    try {
      if (isInside(root, source)) {
        if (!isInside(join(root, 'docs'), source)) throw new Error('not-document')
        copyValidation(root, source)
        stage.artifacts.push({ ...record, path: source, exists: true })
        continue
      }
      // 任务产物库内的文档先校验；其余（库外 / 任务产物库外）都复制进 docs/<id>，
      // 复制用来源根做越界判定：任务产物库内用 artifact_dir，库外用 cwd。
      const base = task.artifact_dir && isInside(task.artifact_dir, source) ? task.artifact_dir : cwd
      if (base === task.artifact_dir) copyValidation(base, source)
      const imported = secureDirectory(root, join(root, 'docs', id))
      const dest = join(imported, `${stage.artifacts.length}-${basename(source)}`)
      if (copyOrdinaryFile(base, source, dest, root) !== 'saved') throw new Error('unstable')
      stage.artifacts.push({ ...record, path: dest, exists: true })
    } catch (error) {
      stage.files.push({ source, origin: 'document', status: 'rejected', reason: errorReasonOf(error), path: null })
    }
  }
}

/** 落盘：manifest 独占创建（wx/0o600）后原子改名；失败向上抛，由 artifact-delivery 降级。 */
function publishStage(temp: string, finalDir: string, stage: StageSnapshot): void {
  writeFileSync(join(temp, 'manifest.json'), JSON.stringify(stage, null, 2), { flag: 'wx', mode: 0o600 })
  renameSync(temp, finalDir)
}

function copyValidation(root: string, path: string): void {
  assertNoSymlinkChain(root, path)
  if (!lstatSync(path).isFile()) throw new Error('not-file')
}

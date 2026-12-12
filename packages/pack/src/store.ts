// 能力包存储：唯一写入根 `$DSH_HOME/state/orchestrator/capability-packs`（计划 §2.2）。
//
// 三条硬约束：
//   1. **原子写**：所有 JSON 先写 `.tmp-*` 再 rename；包目录先写 `.tmp-<id>-*` 再整体 rename。
//      半截文件比「没写」更坏——registry 读坏一次，面板会把所有包当成丢失。
//   2. **路径不越界**：包 id / 相对路径都先校验，`packs/<id>` 必须落在 packsDir 内；
//      删除与移动前再 resolve 一次做前缀检查（测试锁住 `../` 与盘符）。
//   3. **删除可回退**：包目录进 `.trash/<id>.<epoch>/` 保留 24h，tools 目录直接删（可重装）；
//      内置包只读，store 不提供写内置包的入口。
//
// 本模块不注册预设、不跑安装器、不碰网络。registry 的写入时机由调用方控制
// （create 是「包落盘 → 预设注册 → 健康 → registry」，所以 writePack 只写目录，registry 单独写）。

import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  PACK_ID, normalizeRelativePath, relativePathProblem, validateManifest, validateSkillMarkdown,
  type ManifestResult, type PackManifest,
} from './manifest.ts'
import {
  emptyRegistry, normalizeRegistry, touchOpened, upsertEntry, type PackRegistry, type RegistryEntry,
} from './registry.ts'
import { errorMessage, isObject, text } from '../../kernel/src/util.ts'
import { errorCodeOf } from '../../kernel/src/cause.ts'
import { attempt, valueOr } from '../../kernel/src/result.ts'

/** 状态目录的磁盘布局。 */
export interface PackPaths { root: string; packsDir: string; toolsDir: string; trashDir: string; registryPath: string }

/** 读 manifest 的结果（成功带归一化 manifest，失败只带可读错误）。 */
export type ManifestReadResult = { ok: true; errors: string[]; manifest: PackManifest; dir?: string; raw: unknown } | { ok: false; errors: string[]; dir?: string; raw?: unknown }

/** 本机包目录列表项。 */
export type LocalPackEntry = { id: string; dir: string; manifest: PackManifest } | { id: string; dir: string; error: string }

/** 写包结果。 */
export type WritePackResult = { ok: true; dir: string; replaced: boolean; previousTrash?: string } | { ok: false; errors: string[] }

/** 删除包结果（三支互斥：目录进 trash / 被 watcher 占用延后清理 / 失败）。 */
export type RemovePackResult = { outcome: 'removed'; trashPath?: string } | { outcome: 'deferred' } | { outcome: 'failed'; error: string }

/** 读 registry / 状态文件的结果。 */
export interface RegistryRead { registry: PackRegistry; error?: string }
export interface StateRead { value: unknown; error?: string }

/** 恢复旧版本的结果（`missing`：trash 里没有旧版本，或搬回失败）。 */
export type RestoreResult = { outcome: 'restored' } | { outcome: 'missing'; error: string }

/** 包存储的公开接口。 */
export interface PackStore {
  paths: PackPaths; ensureRoot: () => PackPaths; readRegistry: () => RegistryRead; writeRegistry: (registry: unknown) => PackRegistry
  recordPack: (manifest: PackManifest, options?: { previous?: RegistryEntry }) => PackRegistry; forgetPack: (id: string) => PackRegistry
  readManifest: (id: string) => ManifestReadResult; listLocalPacks: () => LocalPackEntry[]
  writePack: (manifest: unknown, files: unknown) => WritePackResult; removePack: (id: string) => RemovePackResult
  purgeUnregistered: () => { moved: string[]; deferred: string[] }; restoreTrash: (id: string, trashPath: string) => RestoreResult
  touchPack: (id: string) => PackRegistry | undefined; purgeTrash: (options?: { olderThanMs?: number }) => string[]
  packDir: (id: string) => string; toolsDir: (id: string) => string
  readInstall: (id: string) => unknown; writeInstall: (id: string, value: unknown) => unknown
  readHealth: (id: string) => unknown; writeHealth: (id: string, value: unknown) => unknown
  installStatePath: (id: string) => string; healthStatePath: (id: string) => string; stateDirOf: (id: string) => string
}

/** 包状态目录布局（append-only：只加字段，不改已有字段含义）。 */
export function packPaths(stateDir: string): PackPaths {
  const root = join(stateDir, 'capability-packs')
  return { root, packsDir: join(root, 'packs'), toolsDir: join(root, 'tools'), trashDir: join(root, '.trash'), registryPath: join(root, 'registry.json') }
}

/** 校验「目标确实在 base 之内」，防 ../ 造成的越界（返回绝对路径）。 */
function assertInside(base: string, target: string): string {
  const root = resolve(base)
  const full = resolve(target)
  const rel = relative(root, full)
  if (rel === '') return full
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(root, rel) !== full) throw new Error(`路径越界：${full} 不在 ${root} 内`)
  return full
}

/** 原子写文本：同目录 `.tmp-*` → rename。rename 失败时清掉临时文件并抛原错。 */
function atomicWriteFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, content, 'utf8')
  try {
    renameSync(tmp, file)
  } catch (error) {
    void attempt(() => rmSync(tmp, { force: true }))
    throw error
  }
}

/** 原子写 JSON（格式化 + 末尾换行；人类可读，方便用户手改/排障）。 */
function atomicWriteJson(file: string, value: unknown): void {
  atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

/** 同步小睡（Windows 上杀毒/索引器会短暂占用刚写完的目录，rename 会 transient EPERM）。 */
const sleepSync = (ms: number): void => {
  void attempt(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms))
}

/**
 * rename 重试：Windows 上「刚写完/刚删」的目录可能被索引器或技能 watcher 短暂占用（EPERM/EBUSY）。
 * 退避重试最多约 10 秒（20 × 50ms 递增）仍失败才交给调用方回滚。
 */
function renameWithRetry(from: string, to: string, { attempts = 20, delayMs = 50 }: { attempts?: number; delayMs?: number } = {}): void {
  const step = (index: number): void => {
    const renamed = attempt(() => renameSync(from, to))
    if (renamed.ok) return
    const code = errorCodeOf(renamed.error)
    const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
    if (!transient || index >= attempts - 1) throw renamed.error
    sleepSync(delayMs * (index + 1))
    step(index + 1)
  }
  step(0)
}

/** 是否目录（stat 抛错按 false）。 */
const isDirectory = (path: string): boolean => valueOr(attempt(() => statSync(path).isDirectory()), false)

/** 状态文件的合法名字（install / health 两个）。 */
const STATE_FILES = ['install.json', 'health.json'] as const
type StateFileName = (typeof STATE_FILES)[number]

export function createPackStore({ stateDir, now = Date.now, log = () => {} }: {
  stateDir: string; now?: () => number; log?: (event: string, fields?: object) => void
}): PackStore {
  if (text(stateDir) === '') throw new Error('createPackStore 需要 stateDir')
  const paths = packPaths(stateDir)

  const ensureRoot = (): PackPaths => {
    mkdirSync(paths.packsDir, { recursive: true })
    mkdirSync(paths.toolsDir, { recursive: true })
    mkdirSync(paths.trashDir, { recursive: true })
    return paths
  }

  // 包目录与 tools 目录同一道 id 校验：delete 时 `tools/<id>` 会被 rmSync，绝不允许 `../`。
  const subDirOf = (base: string, id: string): string => {
    const value = text(id)
    if (!PACK_ID.test(value)) throw new Error(`包 id 不合法：${JSON.stringify(id ?? null)}`)
    return assertInside(base, join(base, value))
  }
  const idDir = (id: string): string => subDirOf(paths.packsDir, id)
  const toolsDir = (id: string): string => subDirOf(paths.toolsDir, id)

  // ── registry ────────────────────────────────────────────────
  const parseRegistry = (): RegistryRead => {
    const read = attempt(() => readFileSync(paths.registryPath, 'utf8'))
    if (!read.ok) {
      return errorCodeOf(read.error) === 'ENOENT'
        ? { registry: emptyRegistry(), error: undefined }
        : { registry: emptyRegistry(), error: `registry 读取失败：${errorMessage(read.error)}` }
    }
    const parsed = attempt(() => normalizeRegistry(JSON.parse(read.value)))
    return parsed.ok
      ? { registry: parsed.value, error: undefined }
      : { registry: emptyRegistry(), error: `registry 不是合法 JSON（按空表处理，下一次写入会覆盖）：${errorMessage(parsed.error)}` }
  }
  const writeRegistry = (registry: unknown): PackRegistry => {
    ensureRoot()
    const normalized = normalizeRegistry(registry)
    atomicWriteJson(paths.registryPath, normalized)
    return normalized
  }

  const recordPack = (manifest: PackManifest, { previous }: { previous?: RegistryEntry } = {}): PackRegistry => {
    const { registry } = parseRegistry()
    return writeRegistry(upsertEntry(registry, {
      id: manifest.id,
      name: manifest.name,
      publisher: manifest.publisher === 'builtin' ? 'builtin' : 'factory',
      version: manifest.version,
      presetId: manifest.preset.id,
      dir: idDir(manifest.id),
      createdAt: Number.isFinite(previous?.createdAt) ? previous?.createdAt as number : now(),
      updatedAt: now(),
      lastOpenedAt: Number.isFinite(previous?.lastOpenedAt) ? previous?.lastOpenedAt as number : null,
    }))
  }

  const forgetPack = (id: string): PackRegistry => {
    const { registry } = parseRegistry()
    if (registry.packages[id] === undefined) return registry
    const packages = { ...registry.packages }
    delete packages[id]
    return writeRegistry({ ...registry, packages })
  }

  /** 记一次「打开包会话」的时间（面板排序/提示用；不凭空造条目）。 */
  const touchPack = (id: string): PackRegistry | undefined => {
    const { registry } = parseRegistry()
    const next = touchOpened(registry, id, now())
    return next === undefined ? undefined : writeRegistry(next)
  }

  /** 更新失败回滚：把 `.trash` 里的旧目录搬回来（先删当前失败版本）。 */
  const restoreTrash = (id: string, trashPath: string): RestoreResult => {
    const target = idDir(id)
    if (!existsSync(trashPath)) return { outcome: 'missing', error: `trash 里找不到旧版本：${trashPath}` }
    const restored = attempt(() => {
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
      renameWithRetry(trashPath, target)
    })
    if (!restored.ok) return { outcome: 'missing', error: `回滚旧版本失败：${errorMessage(restored.error)}` }
    log('pack.restore', { detail: { id } })
    return { outcome: 'restored' }
  }

  // ── manifest ────────────────────────────────────────────────
  const parseManifest = (id: string): ManifestReadResult => {
    const dir = attempt(() => idDir(id))
    if (!dir.ok) return { ok: false, dir: undefined, errors: [errorMessage(dir.error)] }
    const raw = attempt(() => readFileSync(join(dir.value, 'pack.json'), 'utf8'))
    if (!raw.ok) return { ok: false, dir: dir.value, errors: [`读不到 pack.json：${errorMessage(raw.error)}`] }
    const parsed = attempt((): unknown => JSON.parse(raw.value))
    if (!parsed.ok) return { ok: false, dir: dir.value, errors: [`pack.json 不是合法 JSON：${errorMessage(parsed.error)}`] }
    const result: ManifestResult = validateManifest(parsed.value)
    return { ...result, dir: dir.value, raw: parsed.value }
  }

  const listLocalPacks = (): LocalPackEntry[] => {
    ensureRoot()
    return readdirSync(paths.packsDir)
      .filter(name => !name.startsWith('.'))
      .filter(name => isDirectory(join(paths.packsDir, name)))
      .map<LocalPackEntry>(name => {
        const read = parseManifest(name)
        return read.ok ? { id: name, dir: read.dir ?? '', manifest: read.manifest } : { id: name, dir: read.dir ?? '', error: read.errors.join('；') }
      })
      .sort((left, right) => left.id.localeCompare(right.id))
  }
  // ── 写包（原子目录替换） ──────────────────────────────────────
  /**
   * 写一个包目录。`pack.json` 由归一化 manifest 统一生成（调用方给的会被忽略）。
   * @param manifest - 已归一化的 manifest（这里再做一次防御性校验）
   * @param files - 相对包根路径 → 文本内容
   */
  const writePack = (manifest: unknown, files: unknown): WritePackResult => {
    const check = validateManifest(manifest)
    if (check.ok !== true) return { ok: false, errors: check.errors }
    const normalized = check.manifest
    if (!isObject(files)) return { ok: false, errors: ['files 必须是「相对路径 → 文本」的对象'] }

    // 1) 文件清单：路径安全 + 技能正文校验（工厂生成与内置包共用同一道闸）。
    const entries: Array<[string, string]> = []
    for (const [rawPath, content] of Object.entries(files as Record<string, unknown>)) {
      const problem = relativePathProblem(rawPath)
      if (problem !== undefined) return { ok: false, errors: [`文件 ${rawPath}：${problem}`] }
      if (typeof content !== 'string') return { ok: false, errors: [`文件 ${rawPath} 的内容必须是字符串`] }
      const rel = normalizeRelativePath(rawPath)
      // `pack.json` 由 store 统一从归一化 manifest 生成：不允许调用方塞一份与 manifest 不一致的。
      if (rel !== 'pack.json') entries.push([rel, content])
    }
    // manifest 是唯一真源：落盘的 pack.json 永远是归一化结果（手改/生成器漏字段都不会漂移）。
    entries.push(['pack.json', `${JSON.stringify(normalized, null, 2)}\n`])
    for (const skill of normalized.skills) {
      const rel = `${normalized.skillsDir}/${skill.name}/SKILL.md`
      const hit = entries.find(([path]) => path === rel)
      if (hit === undefined) return { ok: false, errors: [`缺少技能文件：${rel}`] }
      const skillCheck = validateSkillMarkdown(hit[1], { file: rel, expectedName: skill.name })
      if (skillCheck.ok !== true) return { ok: false, errors: skillCheck.errors }
    }

    // 2) 先写临时目录，再整体 rename；失败删临时目录（不留半截包）。
    ensureRoot()
    const target = idDir(normalized.id)
    const tmp = join(paths.packsDir, `.tmp-${normalized.id}-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(tmp, { recursive: false })
    try {
      for (const [rel, content] of entries) {
        const file = assertInside(tmp, join(tmp, rel))
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content, 'utf8')
      }
      // 3) 旧版本进 .trash（保留 24h，删除/升级都可回退）。
      let trashPath: string | undefined
      if (existsSync(target)) {
        trashPath = join(paths.trashDir, `${normalized.id}.${now()}`)
        mkdirSync(paths.trashDir, { recursive: true })
        renameWithRetry(target, trashPath)
      }
      try {
        renameWithRetry(tmp, target)
      } catch (error) {
        // rename 失败：把旧版本搬回来（能恢复多少恢复多少），临时目录清掉。
        if (trashPath !== undefined && !existsSync(target)) {
          try { renameWithRetry(trashPath, target) } catch { /* 恢复失败：保留 trash 供人工恢复 */ }
        }
        throw error
      }
      log('pack.write', { detail: { id: normalized.id, files: entries.length, replaced: trashPath !== undefined } })
      return { ok: true, dir: target, replaced: trashPath !== undefined, previousTrash: trashPath }
    } catch (error) {
      try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不掩盖原错 */ }
      return { ok: false, errors: [`写包失败：${errorMessage(error)}`] }
    }
  }

  // ── 删除（包目录进 trash、tools 删除） ────────────────────────
  /**
   * 删除包目录。
   * Windows 上**运行中的包会话**的 skill-filesystem watcher 可能一直占着 `skills/` 目录，
   * 导致整目录 rename 恒 EPERM（不是瞬时占用，重试无效）。这时不能假装删掉，也不能硬删
   * （硬删会让还开着的会话中途丢技能）：改为「撤预设 + 删 registry + 删 tools + 目录延后清理」，
   * 返回 `deferred:true`；下次启动 `purgeUnregistered()` 在没人持有 watcher 时把目录搬进 .trash。
   */
  const removePack = (id: string): RemovePackResult => {
    const target = idDir(id)
    ensureRoot()
    const trashPath = join(paths.trashDir, `${id}.${now()}`)
    const move = existsSync(target) ? attempt(() => renameWithRetry(target, trashPath)) : undefined
    const moveCode = move !== undefined && !move.ok ? errorCodeOf(move.error) : undefined
    const deferred = move !== undefined && !move.ok && (moveCode === 'EPERM' || moveCode === 'EBUSY' || moveCode === 'EACCES')
    if (move !== undefined && !move.ok && !deferred) {
      return { outcome: 'failed', error: `删除包失败：${errorMessage(move.error)}` }
    }
    if (deferred) log('pack.remove.deferred', { detail: { id, reason: moveCode } })
    const cleaned = attempt(() => {
      rmSync(toolsDir(id), { recursive: true, force: true })
      forgetPack(id)
      return existsSync(trashPath)
    })
    if (!cleaned.ok) return { outcome: 'failed', error: `删除包失败：${errorMessage(cleaned.error)}` }
    log('pack.remove', { detail: { id, trash: cleaned.value, deferred } })
    return deferred ? { outcome: 'deferred' } : (cleaned.value ? { outcome: 'removed', trashPath } : { outcome: 'removed' })
  }

  /**
   * 清理「目录还在、registry 里已经没有」的包（启动时调用；删包被 watcher 挡住时的兜底）。
   * 只动 `packs/` 下非 `.tmp-*` 的目录；能搬进 `.trash` 就搬，失败就留着下次再试（不硬删）。
   */
  const purgeUnregistered = (): { moved: string[]; deferred: string[] } => {
    ensureRoot()
    const known = new Set(Object.keys(parseRegistry().registry.packages))
    const outcomes = readdirSync(paths.packsDir).flatMap(name => {
      if (name.startsWith('.') || known.has(name) || !isDirectory(join(paths.packsDir, name))) return []
      const move = attempt(() => renameWithRetry(join(paths.packsDir, name), join(paths.trashDir, `${name}.${now()}`)))
      return [{ name, moved: move.ok }]
    })
    const moved = outcomes.filter(item => item.moved).map(item => item.name)
    const deferred = outcomes.filter(item => !item.moved).map(item => item.name)
    if (moved.length > 0 || deferred.length > 0) log('pack.purge-unregistered', { detail: { moved: moved.length, deferred: deferred.length } })
    return { moved, deferred }
  }

  /** 清理超过 24h 的 trash（启动/面板刷新时顺手调用；失败只记日志）。 */
  const purgeTrash = ({ olderThanMs = 24 * 60 * 60 * 1000 }: { olderThanMs?: number } = {}): string[] => {
    if (!existsSync(paths.trashDir)) return []
    const cutoff = now() - olderThanMs
    const removed = readdirSync(paths.trashDir).flatMap(name => {
      const full = join(paths.trashDir, name)
      const stat = attempt(() => statSync(full).mtimeMs)
      if ((stat.ok ? stat.value : 0) >= cutoff) return []
      return attempt(() => rmSync(full, { recursive: true, force: true })).ok ? [name] : []
    })
    if (removed.length > 0) log('pack.trash.purge', { detail: { removed: removed.length } })
    return removed
  }

  // ── 包内运行期状态（install / health） ────────────────────────
  // 用户包：`packs/<id>/.state/`（随包目录一起进 trash/删除）。
  // 内置包：插件安装目录只读，状态落到 `capability-packs/.state/<id>/`（同 id 一份，删插件即失效）。
  const stateDirOf = (id: string): string => {
    const packDir = idDir(id)
    return existsSync(packDir) ? join(packDir, '.state') : join(paths.root, '.state', id)
  }

  const stateFile = (id: string, name: StateFileName): string => join(stateDirOf(id), name)

  const parseState = (id: string, name: StateFileName): StateRead => {
    const read = attempt((): unknown => JSON.parse(readFileSync(stateFile(id, name), 'utf8')))
    if (read.ok) return { value: read.value }
    return errorCodeOf(read.error) === 'ENOENT'
      ? { value: undefined }
      : { value: undefined, error: `读取 ${name} 失败：${errorMessage(read.error)}` }
  }

  const writeState = (id: string, name: StateFileName, value: unknown): unknown => {
    ensureRoot()
    atomicWriteJson(stateFile(id, name), value)
    return value
  }

  return {
    paths,
    ensureRoot,
    readRegistry: parseRegistry,
    writeRegistry,
    recordPack,
    forgetPack,
    readManifest: parseManifest,
    listLocalPacks,
    writePack,
    removePack,
    purgeUnregistered,
    restoreTrash,
    touchPack,
    purgeTrash,
    packDir: idDir,
    toolsDir,
    readInstall: id => parseState(id, 'install.json').value,
    writeInstall: (id, value) => writeState(id, 'install.json', value),
    readHealth: id => parseState(id, 'health.json').value,
    writeHealth: (id, value) => writeState(id, 'health.json', value),
    installStatePath: id => stateFile(id, 'install.json'),
    healthStatePath: id => stateFile(id, 'health.json'),
    stateDirOf,
  }
}

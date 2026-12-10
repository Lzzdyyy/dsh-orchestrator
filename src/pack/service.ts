// 能力包服务（P3 的「大脑」）：把 store / 预设注册 / 安装器 / 健康检查 / 会话创建收在一处。
//
// 为什么要有 service 而不是让工具和 HTTP 路由各调一套：
//   1. **同源**：工具返回的安装确认卡、面板显示的 argv/体积、实际执行的 argv 必须逐字一致；
//   2. **闸门唯一**：create/update/delete/install 的 confirm、dryRun、幂等键只在这里判一次；
//   3. **回滚集中**：update 失败把旧目录从 .trash 搬回来、create 失败不留半截包，都在这里收口；
//   4. **可测试**：宿主服务、spawn、时钟、env 全部注入，单测不需要真宿主、不联网、不装包。
//
// 边界（计划 §6.6）：
//   - 只改 `$DSH_HOME/state/orchestrator/capability-packs` 与运行时预设；不碰 profile、不写 PATH；
//   - 不读凭据值（env 只查布尔存在性）；写入环境变量（win: setx / mac: launchctl setenv）只回 `{ok, code}`；
//   - 内置包只读：update/delete 一律拒绝；
//   - 能力包会话是普通根会话：open 只调 `sessionController.create`，不写台账、不进队列。

import { join } from 'node:path'
import { injectNotification } from '../inject.ts'
import { buildPackFromDraft, renderDryRun } from './generate.ts'
import { buildPresetDefinition, type PresetDefinition } from './preset-template.ts'
import { capabilityPacksUsable, type PackUsableResult } from './platform.ts'
import {
  envCommand, envSummary, executeSetx, hydrateDeclaredEnv, type EnvCommand, type EnvSummaryItem, type SetxResult,
} from './env.ts'
import { isObject, text } from '../util.ts'
import { checkPackHealth, healthLine, healthView, type PackHealth, type PackHealthView } from './health.ts'
import {
  MEASURED_INSTALL, type InstallOutcome, type InstallPlan, type InstallRecord, type InstallStatus, type MeasuredInstall, type PackInstaller, type RenderSmoke,
} from './install.ts'
import { renderSmoke as renderSmokeCli } from './wenyan.ts'
import type { BuiltinPack, PresetRegisterResult } from './preset-registry.ts'
import type { PackEnvDecl, PackManifest, PackSkill } from './manifest.ts'
import type { RegistryEntry } from './registry.ts'
import type { PackStore } from './store.ts'

/** 环境映射。 */
type EnvMap = Record<string, string | undefined>

/** 宿主 sessionController 的窄口。 */
export interface SessionControllerLike {
  create?: (input: { cwd?: string; workspaceId?: string; agentPreset?: string }) => unknown
}

/** 活 agent 的窄口（开场提示词补投用）。 */
export interface AgentLike {
  id?: unknown
  steer?: (input: { text: string }) => unknown
}

/** 宿主 workspaceRegistry 的窄口。 */
export interface WorkspaceRegistryLike {
  resolveByPath?: (path: string) => unknown
}

/** 预设注册表的窄口（createPresetRegistry 的返回值）。 */
export interface PresetRegistry {
  register: (definition: PresetDefinition) => Promise<PresetRegisterResult>
  unregister: (id: string) => Promise<boolean>
  isRegistered: (id: string) => boolean
  runtimeAvailable: () => boolean
  staticFallback: (definition: PresetDefinition) => string
}

/** 服务依赖。 */
export interface PackServiceOptions {
  store: PackStore
  presets: PresetRegistry
  installer?: PackInstaller
  config?: { capabilityPacks?: unknown; capabilityPacksAllowOnWeb?: unknown }
  hostInfo?: { desktop?: boolean; profileName?: string }
  /** 内置包条目；装配层会附带已建好的 definition 与 mode（保留它们避免按协调者 cwd 重建）。 */
  builtin?: Array<BuiltinPack & { definition?: PresetDefinition; mode?: string }>
  sessionController?: () => SessionControllerLike | undefined
  resolveAgent?: (sessionId: string) => AgentLike | undefined
  onAgentCreated?: (handler: (agent: AgentLike) => void) => void
  workspaces?: WorkspaceRegistryLike | (() => WorkspaceRegistryLike | undefined)
  workspaceDir?: () => string | undefined
  env?: EnvMap
  persistedEnv?: (ref: string) => boolean
  hydrateEnv?: typeof hydrateDeclaredEnv
  now?: () => number
  log?: (event: string, fields?: object) => void
  onWarn?: (message: string) => void
  setx?: (input: { ref?: string; value?: string; confirm?: boolean; allowedRefs?: string[] }) => Promise<SetxResult>
}

/** 一条包条目（内置或用户包；`broken:true` 表示 manifest 缺失、包不可用）。 */
export type PackEntry =
  | {
      kind: 'builtin'
      id: string
      packRoot: string
      broken?: false
      manifest: PackManifest
      /** 装配层建好的预设定义与注册方式：内置包专用（保留它们避免按协调者 cwd 重建）。 */
      definition?: PresetDefinition
      mode?: string
    }
  | {
      kind: 'factory'
      id: string
      packRoot: string
      broken?: false
      manifest: PackManifest
      registryEntry?: RegistryEntry
    }
  | { kind: 'builtin'; id: string; packRoot: string; broken: true; error: string }
  | { kind: 'factory'; id: string; packRoot: string; broken: true; error: string; registryEntry?: RegistryEntry }

type PackEntryWithManifest = Extract<PackEntry, { broken?: false }>

const hasManifest = (entry: PackEntry): entry is PackEntryWithManifest => entry.broken !== true

/** CLI 状态的载荷（与 InstallStatus 同构；状态里的 version 只用于 outdated 比较）。 */
type CliStatusPayload =
  | { status: 'installed'; record: InstallRecord }
  | { status: 'not-installed' }
  | { status: 'outdated'; installedVersion: string | undefined }
  | { status: 'broken'; reason: string }
  | { status: 'failed'; tail: string; at: number | null }
  | { status: 'unknown'; error?: string }

/** 一条 CLI 的列表投影（`version` 恒取清单锁定版本；面板 JSON 键集合逐字固定）。 */
export type CliStatusView = CliStatusPayload & {
  id: string
  package: string
  version: string
  purpose: string
  license: string
  plan?: InstallPlan
}

/** InstallStatus → 列表投影的状态载荷（各状态只带自己的字段）。 */
const installStatusView = (status: InstallStatus): CliStatusPayload => {
  switch (status.status) {
    case 'installed':
      return { status: 'installed', record: status.record }
    case 'not-installed':
      return { status: 'not-installed' }
    case 'outdated':
      return { status: 'outdated', installedVersion: status.installedVersion }
    case 'broken':
      return { status: 'broken', reason: status.reason }
    case 'failed':
      return { status: 'failed', tail: status.tail, at: status.at }
    case 'unknown':
      return status.error === undefined ? { status: 'unknown' } : { status: 'unknown', error: status.error }
  }
}

/** 包的列表投影。 */
export interface PackView {
  id: string
  kind: 'builtin' | 'factory'
  name: string
  description: string
  version: string
  publisher: string
  presetId: string
  presetRegistered: boolean
  skills: PackSkill[]
  cli: CliStatusView[]
  env: EnvSummaryItem[]
  health: PackHealthView
  healthLine: string
  dir: string
  deletable: boolean
  updatable: boolean
  lastOpenedAt: number | null
  error?: string
  presetMode?: string
}

/** 列表里损坏包的条目。 */
export interface PackBrokenEntry {
  id: string
  kind: 'builtin' | 'factory'
  dir: string
  error?: string
}

/** 通用失败结果。 */
export interface PackFailure {
  ok: false
  code?: string
  error: string
  errors?: string[]
  staticYaml?: string
}

/** list 结果。 */
export type PackListResult =
  | { ok: true; usable: true; packs: Array<PackView | PackBrokenEntry> }
  | { ok: false; code: string; error: string; usable: false; packs: [] }

/** describe 结果。 */
export interface DescribeOk {
  ok: true
  pack: PackView
  manifest: PackManifest
  preset: { id: string; registered: boolean; runtimeAvailable: boolean; staticYaml: string }
  installPlans: InstallPlan[]
  measured: MeasuredInstall
}

/** dry-run 计划卡。 */
export interface PackPlan {
  files: Array<{ path: string; chars: number }>
  manifest: PackManifest
  text: string
  cliPlans: InstallPlan[]
  env: PackEnvDecl[]
}

export interface PackDryRunSuccess {
  ok: true
  dryRun: true
  id: string
  plan: PackPlan
  duplicate?: boolean
}

export interface PackWriteSuccess {
  ok: true
  id: string
  dryRun: false
  presetId: string
  mode: 'runtime' | 'static'
  warning?: string
  staticYaml?: string
  health: PackHealthView
  healthLine: string
  files: string[]
  previousTrash?: string
  duplicate?: boolean
}

/** 写包结果：dry-run 计划 / 已写入 / 失败（三支互斥）。 */
export type PackWriteResult = PackDryRunSuccess | PackWriteSuccess | PackFailure

/** 删除结果。 */
export interface PackDeleteResult {
  ok: true
  id: string
  deleted: true
  deferred: boolean
  trashPath: string | null
  presetUnregistered: true
  note?: string
  duplicate?: boolean
}

/** install 结果（安装结果 + 回填后的健康）。 */
export type PackInstallResult = (InstallOutcome & { health: PackHealthView; healthLine: string }) | PackFailure

/** uninstall 结果。 */
export interface PackUninstallResult {
  ok: true
  id: string
  cliId: string | undefined
  health: PackHealthView
  healthLine: string
}

/** health 结果。 */
export interface PackHealthResult {
  ok: true
  id: string
  health: PackHealthView
  healthLine: string
}

/** open 结果。 */
export interface PackOpenResult {
  ok: true
  sessionId: string
  presetId: string
  cwd: string
  workspaceId?: string
  envHydrated?: string[]
  opening?: string
}

/** export-static 结果。 */
export interface PackExportStaticResult {
  ok: true
  id: string
  presetId: string
  yaml: string
  hint: string
}

/** env-list 结果。 */
export interface PackEnvListResult {
  ok: true
  id: string
  env: EnvSummaryItem[]
  platform: NodeJS.Platform
}

/** env-copy 结果。 */
export type PackEnvCopyResult = ({ ok: true; id: string; ref: string } & EnvCommand) | PackFailure

/** env-set 结果。 */
export type PackEnvSetResult = (SetxResult & { id: string; ref: string; restartRequired: boolean }) | PackFailure

/** 服务公开接口。 */
export interface PackService {
  usable: () => PackUsableResult
  list: (options?: { persist?: boolean }) => PackListResult
  describe: (id: string) => DescribeOk | PackFailure
  create: (draft: unknown, options?: { dryRun?: boolean; confirm?: boolean; clientRequestId?: string }) => Promise<PackWriteResult>
  update: (id: string, draft: unknown, options?: { dryRun?: boolean; confirm?: boolean; clientRequestId?: string }) => Promise<PackWriteResult>
  delete: (id: string, options?: { confirm?: boolean; clientRequestId?: string }) => Promise<PackDeleteResult | PackFailure>
  install: (id: string, cliId: string, options?: { confirm?: boolean; expectedPlanHash?: string }) => Promise<PackInstallResult>
  uninstall: (id: string, cliId: string | undefined) => PackUninstallResult | PackFailure
  health: (id: string) => PackHealthResult | PackFailure
  open: (id: string, options?: { cwd?: string }) => Promise<PackOpenResult | PackFailure>
  exportStatic: (id: string) => PackExportStaticResult | PackFailure
  envList: (id: string) => PackEnvListResult | PackFailure
  envCopy: (id: string, ref: string) => PackEnvCopyResult
  envSet: (id: string, ref: string, value: string, options?: { confirm?: boolean }) => Promise<PackEnvSetResult>
  findEntry: (id: string) => PackEntry | undefined
  viewOf: (entry: PackEntryWithManifest, options?: { detailed?: boolean; persist?: boolean }) => PackView
}

/** 把任意 payload 归一成稳定字符串（幂等键比对用；不参与落盘）。 */
const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isObject(value)) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/** 错误转可读文本（catch 变量是 unknown）。 */
function errorTextOf(error: unknown): string {
  return error !== null && typeof error === 'object' && 'message' in error
    ? String((error as { message?: unknown }).message)
    : String(error)
}

/**
 * 造能力包服务。
 * @param options.store - createPackStore()
 * @param options.presets - createPresetRegistry()
 * @param options.installer - createInstaller()
 * @param options.config - loadConfig()
 */
export function createPackService({
  store,
  presets,
  installer,
  config = {},
  hostInfo = { desktop: false },
  builtin = [],
  sessionController = () => undefined,
  resolveAgent = () => undefined,
  onAgentCreated,
  workspaces = () => undefined,
  workspaceDir = () => undefined,
  env = process.env,
  persistedEnv,
  hydrateEnv = hydrateDeclaredEnv,
  now = Date.now,
  log = () => {},
  onWarn = () => {},
  setx = executeSetx,
}: PackServiceOptions): PackService {
  if (store === undefined) throw new Error('createPackService 需要 store')
  if (presets === undefined) throw new Error('createPackService 需要 presets')
  const idempotent = new Map<string, { hash: string; result: unknown }>()
  const stateDir = store.paths.root.replace(/[\\/]capability-packs$/, '')

  const usable = (): PackUsableResult => capabilityPacksUsable(config, hostInfo)

  const requireUsable = (): PackFailure | undefined => {
    const check = usable()
    return check.ok === true ? undefined : { ok: false, code: check.code, error: check.message }
  }

  /** 幂等执行：同 clientRequestId + 同 payload 只执行一次，重复调用回 cached 结果。 */
  const idempotentRun = async <T extends { ok: boolean }>(key: string | undefined, payload: unknown, run: () => Promise<T>): Promise<T | PackFailure> => {
    if (text(key) === '') return await run()
    const cacheKey = key as string
    const hash = stableStringify(payload)
    const hit = idempotent.get(cacheKey)
    if (hit !== undefined) {
      if (hit.hash === hash) return { ...(hit.result as T), duplicate: true }
      return { ok: false, code: 'IDEMPOTENCY_CONFLICT', error: '同一个 clientRequestId 被用于不同请求：换一个新 id 再试' }
    }
    const result = await run()
    if (result?.ok === true) idempotent.set(cacheKey, { hash, result })
    return result
  }

  // ── 包目录/条目 ──────────────────────────────────────────────
  const builtinEntries = (): PackEntry[] => {
    const out: PackEntry[] = []
    for (const item of builtin) {
      const manifest = item?.manifest
      if (manifest === undefined) continue
      out.push({
        kind: 'builtin',
        id: item.id ?? manifest.id,
        packRoot: item.packRoot,
        manifest,
        definition: item.definition,
        mode: item.mode ?? 'runtime',
      })
    }
    return out
  }

  const userEntries = (): PackEntry[] => {
    const { registry } = store.readRegistry()
    return store.listLocalPacks().map(item => {
      const registryEntry = registry.packages[item.id]
      if ('manifest' in item) return { kind: 'factory', id: item.id, packRoot: item.dir, manifest: item.manifest, registryEntry }
      return { kind: 'factory', id: item.id, packRoot: item.dir, broken: true, error: item.error, registryEntry }
    })
  }

  const findEntry = (id: string): PackEntry | undefined => {
    const value = text(id)
    if (value === '') return undefined
    return [...builtinEntries(), ...userEntries()].find(item => item.id === value)
  }

  const definitionOf = (entry: PackEntryWithManifest): PresetDefinition => {
    const saved = entry.kind === 'builtin' ? entry.definition : undefined
    if (saved !== undefined) return saved
    return buildPresetDefinition({
      manifest: entry.manifest,
      packRoot: entry.packRoot,
      installStatePath: store.installStatePath(entry.id),
      stateDir,
      workspaceDir: workspaceDir() ?? '',
    })
  }

  const healthOf = (entry: PackEntryWithManifest, { persist = true }: { persist?: boolean } = {}): PackHealth => {
    const health = checkPackHealth({
      manifest: entry.manifest,
      packRoot: entry.packRoot,
      id: entry.id,
      installer,
      env,
      persistedEnv,
      now,
    })
    if (persist === true && entry.kind === 'factory') {
      try { store.writeHealth(entry.id, healthView(health)) } catch { /* 状态写失败不影响展示 */ }
    }
    return health
  }

  const viewOf = (entry: PackEntryWithManifest, { detailed: _detailed = false, persist = true }: { detailed?: boolean; persist?: boolean } = {}): PackView => {
    const manifest = entry.manifest
    const presetId = manifest.preset.id
    const installStatus: CliStatusView[] = manifest.cli.map(cli => {
      const status: InstallStatus = installer === undefined ? { status: 'unknown' } : installer.statusOf(manifest, cli.id)
      return {
        id: cli.id,
        package: cli.install.package,
        version: cli.install.version,
        purpose: cli.purpose,
        license: cli.install.license,
        ...installStatusView(status),
        // 确认卡与面板同源：列表面板点「安装」时直接用它渲染，不必再请求一次。
        ...(installer === undefined ? {} : { plan: installer.plan(manifest, cli.id) }),
      }
    })
    const health = healthOf(entry, { persist })
    return {
      id: entry.id,
      kind: entry.kind,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      publisher: manifest.publisher,
      presetId,
      presetRegistered: presets.isRegistered(presetId),
      skills: manifest.skills,
      cli: installStatus,
      env: envSummary(manifest, env, { persistedEnv }),
      health: healthView(health),
      healthLine: healthLine(health),
      dir: entry.packRoot,
      deletable: entry.kind === 'factory',
      updatable: entry.kind === 'factory',
      lastOpenedAt: entry.kind === 'factory' ? entry.registryEntry?.lastOpenedAt ?? null : null,
      ...(entry.kind === 'builtin' && entry.mode !== undefined ? { presetMode: entry.mode } : {}),
    }
  }

  /** 面板/工具列表：可用性 + 全部包视图（内置在前）。`persist:false` = 严格只读投影（不写 health/不清理 trash）。 */
  const list = ({ persist = true }: { persist?: boolean } = {}): PackListResult => {
    const check = usable()
    if (check.ok !== true) return { ok: false, code: check.code, error: check.message, usable: false, packs: [] }
    if (persist === true) {
      try { store.purgeTrash() } catch { /* 清理失败不影响列表 */ }
    }
    const packs: Array<PackView | PackBrokenEntry> = [...builtinEntries(), ...userEntries()]
      .map(entry => (hasManifest(entry) ? viewOf(entry, { persist }) : { id: entry.id, kind: entry.kind, dir: entry.packRoot, error: entry.error }))
    return { ok: true, usable: true, packs }
  }

  const describe = (id: string): DescribeOk | PackFailure => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包的 pack.json 不可读' }
    const view = viewOf(entry, { detailed: true })
    const definition = definitionOf(entry)
    return {
      ok: true,
      pack: view,
      manifest: entry.manifest,
      preset: {
        id: definition.id,
        registered: presets.isRegistered(definition.id),
        runtimeAvailable: presets.runtimeAvailable(),
        staticYaml: presets.staticFallback(definition),
      },
      installPlans: entry.manifest.cli.map(cli => installer === undefined ? { ok: false, error: '安装器不可用' } : installer.plan(entry.manifest, cli.id)),
      measured: { ...MEASURED_INSTALL },
    }
  }

  // ── create / update / delete ─────────────────────────────────
  const create = async (draft: unknown, { dryRun = false, confirm = false, clientRequestId }: { dryRun?: boolean; confirm?: boolean; clientRequestId?: string } = {}): Promise<PackWriteResult> => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    return await idempotentRun(clientRequestId, { action: 'create', draft, dryRun, confirm }, async () => {
      const built = buildPackFromDraft(draft, { now })
      if (built.ok !== true) return { ok: false, code: 'DRAFT_INVALID', error: built.errors.join('；'), errors: built.errors } as const
      const existing = store.readManifest(built.manifest.id)
      if (existing.ok === true) {
        return { ok: false, code: 'PACK_EXISTS', error: `能力包 ${built.manifest.id} 已存在；要改内容请用 action:'update'` } as const
      }
      const plan: PackPlan = {
        // 键来自 Object.keys(built.files)，下标必然命中。
        files: Object.keys(built.files).sort().map(path => ({ path, chars: built.files[path]!.length })),
        manifest: built.manifest,
        text: renderDryRun(built),
        cliPlans: installer === undefined ? [] : built.manifest.cli.map(cli => installer.plan(built.manifest, cli.id)),
        env: built.manifest.env,
      }
      if (dryRun === true || confirm !== true) {
        return { ok: true, dryRun: true, id: built.manifest.id, plan } as const
      }
      return await writeAndRegister({ manifest: built.manifest, files: built.files, action: 'create' })
    })
  }

  const writeAndRegister = async ({ manifest, files, action, previous }: {
    manifest: PackManifest
    files: Record<string, string>
    action: string
    previous?: RegistryEntry
  }): Promise<PackWriteResult> => {
    const written = store.writePack(manifest, files)
    if (written.ok !== true) return { ok: false, code: 'WRITE_FAILED', error: written.errors.join('；'), errors: written.errors }
    const packRoot = store.packDir(manifest.id)
    const definition = buildPresetDefinition({
      manifest,
      packRoot,
      installStatePath: store.installStatePath(manifest.id),
      stateDir,
      workspaceDir: workspaceDir() ?? '',
    })
    const registered = await presets.register(definition)
    if (registered.ok !== true) {
      // 运行时注册失败：**保留包**（技能/文件可用），返回静态兜底；更新时把旧目录搬回来更危险，
      // 因为用户的新内容已经写好了——所以这里只提示，不回滚内容。
      onWarn(`dsh-orchestrator: 能力包 ${manifest.id} 的预设未运行时注册：${registered.error}`)
    }
    const health = healthOf({ kind: 'factory', id: manifest.id, packRoot, manifest })
    try {
      store.recordPack(manifest, { previous })
    } catch (error) {
      onWarn(`dsh-orchestrator: 能力包 ${manifest.id} 写入 registry 失败（包本身可用）：${errorTextOf(error)}`)
    }
    log('pack.action', { detail: { action, id: manifest.id, presetMode: registered.mode, healthOk: health.ok } })
    return {
      ok: true,
      id: manifest.id,
      dryRun: false,
      presetId: definition.id,
      mode: registered.mode,
      ...(registered.ok === true ? {} : { warning: registered.error, staticYaml: presets.staticFallback(definition) }),
      health: healthView(health),
      healthLine: healthLine(health),
      files: Object.keys(files).sort(),
      ...(written.replaced === true ? { previousTrash: written.previousTrash } : {}),
    }
  }

  const update = async (id: string, draft: unknown, { dryRun = false, confirm = false, clientRequestId }: { dryRun?: boolean; confirm?: boolean; clientRequestId?: string } = {}): Promise<PackWriteResult> => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (entry.kind !== 'factory') return { ok: false, code: 'BUILTIN_READONLY', error: '内置包只读，随插件版本升级；不能在这里改' }
    return await idempotentRun(clientRequestId, { action: 'update', id, draft, dryRun, confirm }, async () => {
      const merged = Object.assign({}, draft, { id, publisher: 'factory' })
      const built = buildPackFromDraft(merged, { now })
      if (built.ok !== true) return { ok: false, code: 'DRAFT_INVALID', error: built.errors.join('；'), errors: built.errors } as const
      const plan: PackPlan = {
        // 键来自 Object.keys(built.files)，下标必然命中。
        files: Object.keys(built.files).sort().map(path => ({ path, chars: built.files[path]!.length })),
        manifest: built.manifest,
        text: renderDryRun(built),
        cliPlans: installer === undefined ? [] : built.manifest.cli.map(cli => installer.plan(built.manifest, cli.id)),
        env: built.manifest.env,
      }
      if (dryRun === true || confirm !== true) return { ok: true, dryRun: true, id, plan } as const
      const previous = entry.registryEntry
      const result = await writeAndRegister({ manifest: built.manifest, files: built.files, action: 'update', previous })
      if (result.ok !== true) return result
      return result
    })
  }

  const remove = async (id: string, { confirm = false, clientRequestId }: { confirm?: boolean; clientRequestId?: string } = {}): Promise<PackDeleteResult | PackFailure> => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (entry.kind !== 'factory') return { ok: false, code: 'BUILTIN_READONLY', error: '内置包不可删除（随插件版本升级）' }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    const manifest = entry.manifest
    if (confirm !== true) {
      return {
        ok: false,
        code: 'CONFIRM_REQUIRED',
        error: `删除「${manifest.name}」需要确认：会撤销预设、把包目录移进 .trash（保留 24h）、删除 tools/${id}。确认后再调 confirm:true`,
      }
    }
    return await idempotentRun(clientRequestId, { action: 'delete', id, confirm }, async () => {
      await presets.unregister(manifest.preset.id)
      const removed = store.removePack(id)
      if (removed.outcome === 'failed') return { ok: false, code: 'DELETE_FAILED', error: removed.error } as const
      const deferred = removed.outcome === 'deferred'
      log('pack.action', { detail: { action: 'delete', id, deferred } })
      return {
        ok: true,
        id,
        deleted: true,
        deferred,
        trashPath: removed.outcome === 'removed' ? removed.trashPath ?? null : null,
        presetUnregistered: true,
        ...(deferred
          ? { note: '包会话仍在运行：预设与 registry 已撤销，目录将在下次启动 DSH 时移入 .trash（避免硬删让运行中会话丢技能）。' }
          : {}),
      } as const
    })
  }

  // ── install / uninstall ──────────────────────────────────────
  const install = async (id: string, cliId: string, { confirm = false, expectedPlanHash }: { confirm?: boolean; expectedPlanHash?: string } = {}): Promise<PackInstallResult> => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    if (installer === undefined) return { ok: false, code: 'INSTALLER_UNAVAILABLE', error: '安装器不可用（宿主侧未装配）' }
    // 装后 render 冒烟：包内 references/smoke.md（文颜包有；其它包没有就跳过）。
    const smokeFile = join(entry.packRoot, 'references', 'smoke.md')
    const result = await installer.install({
      manifest: entry.manifest,
      cliId,
      confirm,
      expectedPlanHash,
      smokeFile,
      renderSmoke: renderSmokeCli as RenderSmoke,
    })
    const health = healthOf(entry)
    const code = result.ok === true ? ('code' in result ? result.code : null) : result.code
    const reused = result.ok === true && 'reused' in result
    log('pack.install.result', { detail: { id, cliId, ok: result.ok, code, reused } })
    return { ...result, health: healthView(health), healthLine: healthLine(health) }
  }

  const uninstall = (id: string, cliId: string | undefined): PackUninstallResult | PackFailure => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    if (installer === undefined) return { ok: false, code: 'INSTALLER_UNAVAILABLE', error: '安装器不可用' }
    const result = installer.uninstall(id)
    if (result.ok !== true) return { ok: false, code: 'UNINSTALL_FAILED', error: result.error as string }
    const health = healthOf(entry)
    return { ok: true, id, cliId, health: healthView(health), healthLine: healthLine(health) }
  }

  const health = (id: string): PackHealthResult | PackFailure => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    const result = healthOf(entry)
    return { ok: true, id, health: healthView(result), healthLine: healthLine(result) }
  }

  // ── 开包会话 ────────────────────────────────────────────────
  /**
   * 目标目录 → 宿主已登记的工作区 id（找不到/服务缺失/抛错都返回 undefined）。
   *
   * 为什么要这一步：`sessionController.create` 只给 `cwd` 时宿主**不会** `workspace.attachSession`
   * （只有 `workspaceId` 分支才 attach，宿主 `commands.ts` 的 create）。不挂工作区的会话在 UI 里
   * 落在「未分组」，会话视图只显示「选择一个工作区开始」——真机复现过（reports/pack-open-fix.md）。
   * 这里**不自动建工作区**（那是主会话「指挥舱」的语义）：目录不是工作区就退回旧的 cwd 创建。
   */
  const workspaceIdFor = async (target: string): Promise<string | undefined> => {
    if (text(target) === '') return undefined
    try {
      const services = typeof workspaces === 'function' ? workspaces() : workspaces
      const found = await services?.resolveByPath?.(target)
      const id = (found as { id?: unknown } | undefined)?.id
      return typeof id === 'string' && id !== '' ? id : undefined
    } catch {
      return undefined
    }
  }

  // ── 开场提示词（pack.json.opening） ─────────────────────────
  // 包会话是普通根会话、不在协调者名单：`sessionController.create` 只回 sessionId，agent 可能还没建好。
  // 所以按 sessionId 记一份 pending，`agent/created` 到达（或同一次 open 里 agent 已就绪）时补投；
  // 投递失败只 warn，**不让 open 失败**——开场白丢一条也胜过开不了会话。
  const pendingOpenings = new Map<string, string>()
  const agentOf = (sessionId: string): AgentLike | undefined => {
    try {
      return typeof resolveAgent === 'function' ? resolveAgent(sessionId) : undefined
    } catch {
      return undefined
    }
  }
  /** 返回 'none'（包没写 opening）/ 'sent' / 'pending'（agent 未就绪，等补投）/ 'failed'。 */
  const deliverOpening = (sessionId: string, agent: AgentLike | undefined = agentOf(sessionId)): string => {
    const opening = pendingOpenings.get(sessionId)
    if (opening === undefined) return 'none'
    if (typeof agent?.steer !== 'function') return 'pending'
    try {
      injectNotification(agent, { text: opening, senderId: undefined })
    } catch (error) {
      // 不保留 pending：steer 抛错后重试可能给会话重复塞开场白，宁可少一条。
      pendingOpenings.delete(sessionId)
      onWarn(`dsh-orchestrator: 能力包开场提示词投递失败：${errorTextOf(error)}`)
      return 'failed'
    }
    pendingOpenings.delete(sessionId)
    return 'sent'
  }
  const flushOpenings = (agent: AgentLike): void => {
    const sessionId = typeof agent?.id === 'string' ? agent.id : ''
    if (sessionId === '' || !pendingOpenings.has(sessionId)) return
    const status = deliverOpening(sessionId, agent)
    if (status !== 'none') log('pack.opening', { detail: { sessionId, status } })
  }
  if (typeof onAgentCreated === 'function') onAgentCreated(agent => flushOpenings(agent))

  const open = async (id: string, { cwd }: { cwd?: string } = {}): Promise<PackOpenResult | PackFailure> => {
    const denied = requireUsable()
    if (denied !== undefined) return denied
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    const definition = definitionOf(entry)
    const registered = presets.isRegistered(definition.id)
    if (!registered) {
      return {
        ok: false,
        code: 'PRESET_NOT_REGISTERED',
        error: `预设 ${definition.id} 未运行时注册（静态兜底模式下需改 profile 并彻底重启 DSH）：${presets.runtimeAvailable() ? '注册失败，见日志' : '宿主缺 agentPresets 服务'}`,
        staticYaml: presets.staticFallback(definition),
      }
    }
    const controller = sessionController()
    if (controller === undefined || typeof controller.create !== 'function') {
      return { ok: false, code: 'SESSION_UNAVAILABLE', error: '宿主未提供 sessionController，无法开包会话' }
    }
    const target = text(cwd) !== '' ? cwd : workspaceDir()
    if (text(target) === '') return { ok: false, code: 'CWD_REQUIRED', error: '缺少 cwd：请给包会话工作目录（默认取主会话目录）' }
    const targetDir = target as string
    // 宿主进程的环境快照是启动时固定的：用户之后用面板 setx 写入的变量，本进程读不到（要重启 DSH 才继承）。
    // 校验都通过后才把 manifest 声明过、进程里还缺的凭据从平台用户环境补进本进程 env（只填空位、只在内存）：
    // 开会话失败（预设未注册 / 缺 cwd）不留副作用，成功时包会话里的 CLI 子进程才能继承到。
    let envHydrated: string[] = []
    try {
      envHydrated = hydrateEnv(entry.manifest, { env })?.filled ?? []
    } catch { /* 解析失败只影响「能否免重启」，不影响开会话 */ }
    try {
      const workspaceId = await workspaceIdFor(targetDir)
      // workspaceId 与 cwd 不能同时传（宿主 create 会拒）；工作区分支的 cwd 就是工作区路径。
      const created = workspaceId === undefined
        ? await controller.create({ cwd: targetDir, agentPreset: definition.id })
        : await controller.create({ workspaceId, agentPreset: definition.id })
      const sessionId = (created as { sessionId?: unknown } | undefined)?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false, code: 'SESSION_CREATE_FAILED', error: 'sessionController.create 未返回 sessionId' }
      }
      // 开包开场白：先登记再尝试投递（agent/created 可能已在 create 期间触发，直接试一次就不靠补投）。
      // 上限只是防「反复开包又永远等不到 agent」把 Map 撑大。
      let openingStatus = 'none'
      if (text(entry.manifest.opening) !== '') {
        if (pendingOpenings.size >= 50) pendingOpenings.delete(pendingOpenings.keys().next().value as string)
        pendingOpenings.set(sessionId, entry.manifest.opening as string)
        openingStatus = deliverOpening(sessionId)
      }
      try { store.touchPack(entry.id) } catch { /* 打开时间写失败不影响会话 */ }
      log('pack.open', { detail: { id, sessionId, workspaceId: workspaceId ?? null, envHydrated, opening: openingStatus } })
      return {
        ok: true,
        sessionId,
        presetId: definition.id,
        cwd: targetDir,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(envHydrated.length === 0 ? {} : { envHydrated }),
        ...(openingStatus === 'none' ? {} : { opening: openingStatus }),
      }
    } catch (error) {
      return { ok: false, code: 'SESSION_CREATE_FAILED', error: `开包会话失败：${errorTextOf(error)}` }
    }
  }

  // ── 静态兜底 ────────────────────────────────────────────────
  const exportStatic = (id: string): PackExportStaticResult | PackFailure => {
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    const definition = definitionOf(entry)
    return {
      ok: true,
      id,
      presetId: definition.id,
      yaml: presets.staticFallback(definition),
      hint: '把 yaml 粘进当前 profile 的 cordis.patch.yml 顶层，然后彻底退出 DSH 再启动；静态预设不热加载。',
    }
  }

  // ── 环境变量 ────────────────────────────────────────────────
  const envList = (id: string): PackEnvListResult | PackFailure => {
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    if (!hasManifest(entry)) return { ok: false, code: 'PACK_BROKEN', error: entry.error ?? '包不可读' }
    return { ok: true, id, env: envSummary(entry.manifest, env, { persistedEnv }), platform: process.platform }
  }

  const envCopy = (id: string, ref: string): PackEnvCopyResult => {
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    const declared = (hasManifest(entry) ? entry.manifest.env : undefined)?.find(item => item.ref === ref)
    if (declared === undefined) return { ok: false, code: 'ENV_NOT_DECLARED', error: `包没有声明环境变量 ${JSON.stringify(ref)}` }
    const command = envCommand(ref, { platform: process.platform })
    if (command.ok !== true) return command
    log('pack.env.copy', { detail: { id, ref } })
    return Object.assign({ ok: true, id, ref }, command)
  }

  const envSet = async (id: string, ref: string, value: string, { confirm = false }: { confirm?: boolean } = {}): Promise<PackEnvSetResult> => {
    const entry = findEntry(id)
    if (entry === undefined) return { ok: false, code: 'PACK_NOT_FOUND', error: `没有能力包 ${JSON.stringify(id)}` }
    const allowed = (hasManifest(entry) ? entry.manifest.env ?? [] : []).map(item => item.ref)
    const result = await setx({ ref, value, confirm, allowedRefs: allowed })
    // 审计只记 ref/mode/result——**绝不**记 value。
    const mode = process.platform === 'win32' ? 'setx' : process.platform === 'darwin' ? 'launchctl' : 'manual'
    log('pack.env.set', { detail: { id, ref, mode, result: result.ok === true ? 'ok' : result.code } })
    return { ...result, id, ref, restartRequired: result.ok === true }
  }

  return {
    usable,
    list,
    describe,
    create,
    update,
    delete: remove,
    install,
    uninstall,
    health,
    open,
    exportStatic,
    envList,
    envCopy,
    envSet,
    findEntry,
    viewOf,
  }
}

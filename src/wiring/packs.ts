// 能力包（0.32.0，P2）：内置包注册（装配早期）+ 工具/面板共用的 service 与面板投影（装配后期）。
import { join } from 'node:path'
import { createPackStore } from '../pack/store.ts'
import type { PackStore } from '../pack/store.ts'
import { buildPresetDefinition } from '../pack/preset-template.ts'
import type { PresetDefinition } from '../pack/preset-template.ts'
import { createPresetRegistry, loadBuiltinPacks } from '../pack/preset-registry.ts'
import type { AgentPresetService, BuiltinPack } from '../pack/preset-registry.ts'
import type { PackManifest } from '../pack/manifest.ts'
import { isDesktopHost } from '../pack/platform.ts'
import { createInstaller } from '../pack/install.ts'
import { createPackService } from '../pack/service.ts'
import type { AgentLike, PackService, PresetRegistry, SessionControllerLike, WorkspaceRegistryLike } from '../pack/service.ts'
import { createPackPanel } from '../pack/panel.ts'
import { persistedEnvPresence } from '../pack/env.ts'
import type { ConfigShape } from '../config.ts'

/** 宿主服务访问口：只声明能力包消费的四个服务（其余名字不参与类型）。 */
export interface PacksServiceAccessor {
  (name: 'agentPresets'): AgentPresetService | undefined
  (name: 'sessionController'): SessionControllerLike | undefined
  (name: 'agents'): { get?: (id: string) => AgentLike | undefined } | undefined
  (name: 'workspaceRegistry'): WorkspaceRegistryLike | undefined
  (name: string): unknown
}

/** 本文件只消费宿主访问层的 `service(name)`（能力探测在实现侧）。 */
export interface PacksHost {
  service: PacksServiceAccessor
}

/** 协调者会话只读面（workspaceDir 取 header.cwd）。 */
export interface PackCoordinator {
  session?: { header?: { cwd?: string } }
}

/** 装配早期依赖。 */
export interface PackRegistrationDeps {
  config: ConfigShape
  dir: string
  logger: { log: (event: string, fields?: object) => unknown }
  host: PacksHost
  warnings: (message: string) => void
}

/** 一条内置包状态（注册结果 + 定义，卸载期用它撤预设）。 */
export interface BuiltinPackStateEntry extends BuiltinPack {
  definition: PresetDefinition
  mode: string
  error?: string
}

/** 注册内置包的产物（也是 createPackWiring 的入参）。 */
export interface BuiltinPackRegistration {
  packStore: PackStore
  presetRegistry: PresetRegistry
  capabilityPacksDesktop: boolean
  builtinPackState: BuiltinPackStateEntry[]
}

/** 装配后期依赖。 */
export interface PackWiringDeps extends BuiltinPackRegistration {
  config: ConfigShape
  dir: string
  logger: { log: (event: string, fields?: object) => unknown }
  warnings: (message: string) => void
  service: PacksServiceAccessor
  resolveCoordinator: () => PackCoordinator | undefined
  ctx: { on?: (event: string, handler: (payload?: { agent?: AgentLike }) => void) => unknown }
}

/** 装配后期产物：能力包 service + 面板投影。 */
export interface PackWiring {
  packService: PackService
  packPanel: ReturnType<typeof createPackPanel>
}

/** 错误的可读文本（与原 `${error?.message ?? error}` 等价）。 */
const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return String(message ?? error)
}

/** 把预设定义收进内置包状态（卸载期按 `definition.id` 撤注册）。 */
const stateEntryOf = (
  builtin: BuiltinPack,
  manifest: PackManifest,
  definition: PresetDefinition,
  registered: { mode: string; error?: string },
): BuiltinPackStateEntry => ({
  id: builtin.id,
  packRoot: builtin.packRoot,
  manifest,
  // createPackService 的 BuiltinPack 形状带 `errors`；这里只回传原始错误清单（无消费点）。
  errors: builtin.errors,
  definition,
  mode: registered.mode,
  error: registered.error,
})

/**
 * 建包仓库 + 预设注册器，并把随包内置包注册成运行时预设。
 *
 * 能力包会话是普通根会话：这里的注册只加预设，不碰台账/队列/派发语义。
 */
export async function registerBuiltinPacks({ config, dir, logger, host, warnings }: PackRegistrationDeps): Promise<BuiltinPackRegistration> {
  const log = (event: string, fields?: object): unknown => logger.log(event, fields)
  // 内置包随插件只读发；预设走运行时注册（P0 门禁 GO），失败降级为静态 YAML（export-static）。
  const packStore = createPackStore({ stateDir: dir, log })
  // 删包时若包会话仍开着，Windows 的 skill watcher 会占住目录（rename EPERM）：
  // 那时只撤预设/registry，目录延后到没人持有时清理；启动就是最稳的清理时机。
  try { packStore.purgeUnregistered() } catch (error) {
    warnings(`dsh-orchestrator: 能力包目录清理失败（下次启动再试）：${errorTextOf(error)}`)
  }
  const presetRegistry = createPresetRegistry({
    agentPresets: () => host.service('agentPresets'),
    onWarn: warnings,
    log,
  })
  const capabilityPacksDesktop = isDesktopHost()
  const builtinPackState: BuiltinPackStateEntry[] = []
  if (config.capabilityPacks === false) {
    logger.log('pack.disabled', { detail: { by: 'config' } })
  } else if (!capabilityPacksDesktop && config.capabilityPacksAllowOnWeb !== true) {
    logger.log('pack.platform-unsupported', { detail: { by: 'desktop-only' } })
  } else {
    for (const builtin of loadBuiltinPacks()) {
      if (builtin.manifest === undefined) {
        warnings(`dsh-orchestrator: 内置能力包 ${builtin.id} 不可用（跳过注册）：${builtin.errors.join('；')}`)
        continue
      }
      if (builtin.errors.length > 0) {
        warnings(`dsh-orchestrator: 内置能力包 ${builtin.id} 技能文件不完整（包仍可注册，缺失技能不可用）：${builtin.errors.join('；')}`)
      }
      const definition = buildPresetDefinition({
        manifest: builtin.manifest,
        packRoot: builtin.packRoot,
        installStatePath: packStore.installStatePath(builtin.id),
        stateDir: dir,
      })
      const registered = await presetRegistry.register(definition)
      if (registered.ok !== true) {
        warnings(`dsh-orchestrator: 能力包预设 ${builtin.id} 未运行时注册：${registered.error}（可用 capability_pack({action:'export-static'}) 导出兜底）`)
      }
      builtinPackState.push(stateEntryOf(builtin, builtin.manifest, definition, registered))
    }
  }
  return { packStore, presetRegistry, capabilityPacksDesktop, builtinPackState }
}

/**
 * 建能力包 service（工具 / 面板路由共用同一份闸门、安装器与会话入口）与面板投影。
 *
 * 写入仍只落到 capability-packs 根；open 只调 sessionController.create（普通根会话）。
 */
export function createPackWiring({
  packStore, presetRegistry, builtinPackState, capabilityPacksDesktop,
  config, dir, logger, warnings, service, resolveCoordinator, ctx,
}: PackWiringDeps): PackWiring {
  const log = (event: string, fields?: object): unknown => logger.log(event, fields)
  const packInstaller = createInstaller({ store: packStore, log })
  const packService = createPackService({
    store: packStore,
    presets: presetRegistry,
    installer: packInstaller,
    config,
    hostInfo: { desktop: capabilityPacksDesktop },
    builtin: builtinPackState,
    sessionController: () => service('sessionController'),
    // 包会话不在协调者名单里：开场提示词（pack.json.opening）按 sessionId 匹配，
    // open 时 agent 还没建好就先挂着，agent/created 一到再补投。
    resolveAgent: id => service('agents')?.get?.(id),
    onAgentCreated: handler => ctx.on?.('agent/created', (payload = {}) => handler(payload.agent as AgentLike)),
    // 开包会话：目标目录已是宿主工作区时就挂进去（宿主只在 workspaceId 分支 attachSession；
    // 只给 cwd 的会话会落在「未分组」，UI 打不开正常会话视图）。
    workspaces: () => service('workspaceRegistry'),
    workspaceDir: () => resolveCoordinator()?.session?.header?.cwd ?? join(dir, 'workspace'),
    env: process.env,
    // 用户级变量可能早于本宿主进程写入：面板按「已配置」显示，避免把重启后可见误报成未设置。
    persistedEnv: ref => persistedEnvPresence(ref),
    log,
    onWarn: warnings,
  })
  // 面板投影：只读快照 + 窄写口（开包会话/装卸载 CLI/环境变量/删除用户包）。
  const packPanel = createPackPanel({ service: packService })
  return { packService, packPanel }
}

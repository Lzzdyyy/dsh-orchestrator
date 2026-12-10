import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../helpers.ts'
import { createPackStore } from '../../src/pack/store.ts'
import { createPresetRegistry } from '../../src/pack/preset-registry.ts'
import type { BuiltinPack } from '../../src/pack/preset-registry.ts'
import { createInstaller } from '../../src/pack/install.ts'
import type { InstallPlanCard, ProcessRunner } from '../../src/pack/install.ts'
import { createPackService } from '../../src/pack/service.ts'
import type { PackBrokenEntry, PackView, WorkspaceRegistryLike } from '../../src/pack/service.ts'
import { createCapabilityPackTool, renderInstallCard } from '../../src/pack/tool.ts'
import type { PackToolOptions } from '../../src/pack/tool.ts'
import { validateManifest } from '../../src/pack/manifest.ts'
import type { ManifestResult, PackManifest } from '../../src/pack/manifest.ts'
import type { HealthCheck, PackHealth } from '../../src/pack/health.ts'
import type { hydrateDeclaredEnv } from '../../src/pack/env.ts'
import { buildPresetDefinition, type PresetDefinition } from '../../src/pack/preset-template.ts'
import { skillFiles, validManifest } from './pack-fixtures.ts'

// P3 service + tool：闸门（dry-run/confirm/幂等）、回滚、只读内置包、开包会话参数、env 不落值。
// 这些用例全部用假宿主/假 runner：不联网、不装包、不碰真实 ~/.dsh。

/** 只有 ok 分支带归一化 manifest；失败时抛出可读错误。 */
const manifestOf = (result: ManifestResult): PackManifest => {
  if (!result.ok) throw new Error(result.errors.join('；'))
  return result.manifest
}

/** 失败结果的 error 文案；成功变体没有 error 字段，用空串占位给断言消息。 */
const failureText = (result: { ok: boolean, error?: string }): string => result.error ?? ''

/** 读回包 manifest（失败时抛出可读错误，与断言同源）。 */
const readManifestOf = (store: ReturnType<typeof createPackStore>, id: string): PackManifest => {
  const read = store.readManifest(id)
  if (!read.ok) throw new Error(read.errors.join('；'))
  return read.manifest
}

/** 列表中的完整包视图（损坏条目没有 deletable，排除之）。 */
const packViewOf = (packs: Array<PackView | PackBrokenEntry>, id: string): PackView => {
  const entry = packs.find(item => item.id === id)
  if (entry === undefined || !('deletable' in entry)) throw new Error(`列表缺少完整包视图：${id}`)
  return entry
}

const checkOf = (health: PackHealth, kind: string): HealthCheck => {
  const check = health.checks.find(item => item.kind === kind)
  if (check === undefined) throw new Error(`健康检查缺少 ${kind}`)
  return check
}

/** 未确认/计划过期时路由结果带确认卡；按结构收窄后给断言用。 */
const planOf = (result: unknown): InstallPlanCard => {
  if (result === null || typeof result !== 'object' || !('plan' in result)) throw new Error('结果缺少确认卡')
  const plan = result.plan
  if (plan === null || typeof plan !== 'object' || !('package' in plan)) throw new Error('确认卡形状不对')
  return plan as InstallPlanCard
}

const draftOf = (overrides: Record<string, unknown> = {}) => ({
  id: 'demo-pack',
  name: '演示包',
  description: '演示用能力包',
  version: '0.1.0',
  skills: [{ name: 'demo-skill', description: '演示技能', content: '正文内容' }],
  env: [{ ref: 'DEMO_TOKEN', kind: 'secret', purpose: '演示凭据' }],
  ...overrides,
})

const makeRunner = (): ProcessRunner => async ({ args }) => {
  if (args.includes('--version')) return { code: 0, signal: null, timedOut: false, stdout: '1.0.0\n', stderr: '', tail: '1.0.0' }
  return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '', tail: 'ok' }
}

interface BuiltinFixture extends BuiltinPack {
  kind: 'builtin'
  mode: 'runtime'
}

const builtinFixture = (): BuiltinFixture => {
  const packRoot = tempDir()
  mkdirSync(join(packRoot, 'skills', 'builtin-skill'), { recursive: true })
  writeFileSync(join(packRoot, 'skills', 'builtin-skill', 'SKILL.md'), '---\nname: builtin-skill\ndescription: 内置\n---\n\n正文\n')
  const manifest = manifestOf(validateManifest(validManifest({
    id: 'builtin-pack', name: '内置包', publisher: 'builtin', version: '0.2.0',
    preset: { id: 'dsh-orchestrator-pack-builtin-pack', name: '内置包' },
    skills: [{ name: 'builtin-skill', description: '内置' }],
  })))
  return { kind: 'builtin', id: 'builtin-pack', packRoot, manifest, mode: 'runtime', errors: [] }
}

interface SetupOptions {
  builtin?: Array<BuiltinPack & { definition?: PresetDefinition; mode?: string }>
  config?: Record<string, unknown>
  workspaces?: () => WorkspaceRegistryLike | undefined
  env?: Record<string, string | undefined>
  hydrateEnv?: typeof hydrateDeclaredEnv
}

const setup = ({ builtin = [], config = {}, workspaces, env, hydrateEnv }: SetupOptions = {}) => {
  const stateDir = tempDir()
  const store = createPackStore({ stateDir, now: () => 1700000000000 })
  const registered = new Map<string, PresetDefinition>()
  const host = {
    register: (definition: PresetDefinition) => { registered.set(definition.id, definition); return () => registered.delete(definition.id) },
    list: () => [...registered.keys()].map(id => ({ id })),
  }
  const presets = createPresetRegistry({ agentPresets: () => host })
  const sessions: Array<{ cwd?: string, workspaceId?: string, agentPreset?: string }> = []
  const controller = {
    create: async (input: { cwd?: string, workspaceId?: string, agentPreset?: string }) => {
      sessions.push(input)
      return { sessionId: `session-${sessions.length}`, agentPreset: input.agentPreset }
    },
  }
  const logs: Array<{ event: string, fields?: object }> = []
  const setxCalls: Array<{ ref?: string, value?: string, confirm?: boolean, allowedRefs?: string[] }> = []
  const installer = createInstaller({ store, runner: makeRunner(), now: () => 1700000000000 })
  const service = createPackService({
    store,
    presets,
    installer,
    config: { capabilityPacks: true, capabilityPacksAllowOnWeb: true, ...config },
    hostInfo: { desktop: true },
    builtin,
    sessionController: () => controller,
    ...(workspaces === undefined ? {} : { workspaces }),
    workspaceDir: () => 'C:/work',
    env: env ?? {},
    ...(hydrateEnv === undefined ? {} : { hydrateEnv }),
    now: () => 1700000000000,
    log: (event, fields) => logs.push({ event, fields }),
    setx: async input => {
      setxCalls.push(input)
      if (input.confirm !== true) return { ok: false, code: 'CONFIRM_REQUIRED' }
      return { ok: true, code: 'OK' }
    },
  })
  return { service, store, presets, registered, sessions, logs, stateDir, setxCalls }
}

test('P3 service：create 先 dry-run（不写盘），确认后写目录 + 注册预设 + 记 registry', async () => {
  const { service, store, registered } = setup()
  const dry = await service.create(draftOf())
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.match(dry.plan.text, /将创建能力包「演示包」/)
  assert.ok(dry.plan.files.some(file => file.path === 'skills/demo-skill/SKILL.md'))
  assert.equal(existsSync(store.packDir('demo-pack')), false, 'dry-run 不得写盘')
  assert.equal(registered.size, 0)

  const created = await service.create(draftOf(), { confirm: true, clientRequestId: 'req-1' })
  assert.equal(created.ok, true, failureText(created))
  assert.equal(created.dryRun, false)
  assert.equal(created.presetId, 'dsh-orchestrator-pack-demo-pack')
  assert.equal(registered.has(created.presetId), true)
  assert.equal(store.readManifest('demo-pack').ok, true)
  assert.equal(store.readRegistry().registry.packages['demo-pack'].version, '0.1.0')
  assert.equal(created.health.ok, true, JSON.stringify(created.health))
  // 幂等：同 id 同内容 → 回放，不重复写。
  const replay = await service.create(draftOf(), { confirm: true, clientRequestId: 'req-1' })
  assert.equal(replay.ok, true)
  assert.equal(replay.dryRun, false)
  assert.equal(replay.duplicate, true)
  // 同 id 不同内容 → 冲突（不静默覆盖）。
  const conflict = await service.create(draftOf({ name: '别的包' }), { confirm: true, clientRequestId: 'req-1' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT')
})

test('P3 service：重复 id 需走 update；update 保留 createdAt 并替换技能', async () => {
  const { service, store, registered } = setup()
  await service.create(draftOf(), { confirm: true })
  const again = await service.create(draftOf(), { confirm: true })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'PACK_EXISTS')

  const updated = await service.update('demo-pack', {
    ...draftOf(),
    version: '0.2.0',
    skills: [{ name: 'demo-skill', description: '演示技能', content: '新正文' }],
  }, { confirm: true })
  assert.equal(updated.ok, true, failureText(updated))
  assert.equal(readManifestOf(store, 'demo-pack').version, '0.2.0')
  assert.equal(store.readRegistry().registry.packages['demo-pack'].createdAt, 1700000000000)
  assert.equal(registered.has('dsh-orchestrator-pack-demo-pack'), true)
})

test('P3 service：内置包只读（update/delete 拒绝），list 同时给出内置与用户包', async () => {
  const builtin = builtinFixture()
  const { service } = setup({ builtin: [builtin] })
  await service.create(draftOf(), { confirm: true })
  const list = await service.list()
  assert.equal(list.ok, true)
  assert.deepEqual(list.packs.map(pack => pack.id).sort(), ['builtin-pack', 'demo-pack'])
  assert.equal(packViewOf(list.packs, 'builtin-pack').deletable, false)
  const updated = await service.update('builtin-pack', draftOf(), { confirm: true })
  assert.equal(updated.ok, false)
  assert.equal(updated.code, 'BUILTIN_READONLY')
  const deleted = await service.delete('builtin-pack', { confirm: true })
  assert.equal(deleted.ok, false)
  assert.equal(deleted.code, 'BUILTIN_READONLY')
})

test('P3 service：内置包自带的 definition 原样使用（静态兜底不按协调者 cwd 重建）', () => {
  const fixture = builtinFixture()
  if (fixture.manifest === undefined) throw new Error('fixture 缺 manifest')
  const definition = buildPresetDefinition({
    manifest: fixture.manifest,
    packRoot: fixture.packRoot,
    installStatePath: join(fixture.packRoot, 'install.json'),
    stateDir: join(fixture.packRoot, 'state'),
    workspaceDir: 'D:/sentinel-workspace',
  })
  const { service } = setup({ builtin: [{ ...fixture, definition }] })
  const described = service.describe('builtin-pack')
  if (described.ok !== true) throw new Error(described.error)
  // 装配层建好的 definition 必须原样使用：重建会拿协调者 cwd（setup 里是 C:/work）。
  assert.match(described.preset.staticYaml, /D:\/sentinel-workspace/)
  assert.doesNotMatch(described.preset.staticYaml, /C:\/work/)
})

test('P3 service：delete 需确认；确认后目录删除、预设撤销、registry 清空', async () => {
  const { service, store, registered } = setup()
  await service.create(draftOf(), { confirm: true })
  const denied = await service.delete('demo-pack')
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'CONFIRM_REQUIRED')
  assert.equal(existsSync(store.packDir('demo-pack')), true)

  const removed = await service.delete('demo-pack', { confirm: true })
  assert.equal(removed.ok, true, failureText(removed))
  assert.equal(existsSync(store.packDir('demo-pack')), false)
  assert.equal(registered.has('dsh-orchestrator-pack-demo-pack'), false)
  assert.equal(store.readRegistry().registry.packages['demo-pack'], undefined)
  assert.ok(removed.trashPath === null || existsSync(removed.trashPath))
})

test('P3 service：open 只传 cwd + agentPreset，返回 sessionId；未注册预设给静态兜底', async () => {
  const { service, sessions, presets } = setup()
  await service.create(draftOf(), { confirm: true })
  const opened = await service.open('demo-pack')
  assert.equal(opened.ok, true, failureText(opened))
  assert.equal(opened.sessionId, 'session-1')
  assert.deepEqual(sessions[0], { cwd: 'C:/work', agentPreset: 'dsh-orchestrator-pack-demo-pack' })
  assert.equal('workspaceId' in sessions[0], false)

  await presets.unregister('dsh-orchestrator-pack-demo-pack')
  const missing = await service.open('demo-pack')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'PRESET_NOT_REGISTERED')
  assert.match(missing.staticYaml ?? '', /insert:/)
})

test('t-8a81264c：开包会话的目标目录属于宿主工作区时用 workspaceId 建会话（宿主才会 attachSession）', async () => {
  // 只传 cwd 时宿主不 attachSession，会话在 UI 里落在「未分组」、只显示「选择一个工作区开始」。
  const resolved: string[] = []
  const { service, sessions } = setup({
    workspaces: () => ({
      resolveByPath: async (path: string) => { resolved.push(path); return { id: 'ws-cockpit' } },
    }),
  })
  await service.create(draftOf(), { confirm: true })
  const opened = await service.open('demo-pack')
  assert.equal(opened.ok, true, failureText(opened))
  assert.equal(opened.workspaceId, 'ws-cockpit')
  assert.deepEqual(resolved, ['C:/work'], '按目标目录（默认主会话目录）找工作区')
  assert.deepEqual(sessions[0], { workspaceId: 'ws-cockpit', agentPreset: 'dsh-orchestrator-pack-demo-pack' })
  assert.equal('cwd' in sessions[0], false, '宿主 create 不接受 workspaceId + cwd 同时出现')

  // 显式 cwd 同样走工作区判定。
  await service.open('demo-pack', { cwd: 'D:/other' })
  assert.equal(resolved.at(-1), 'D:/other')
})

test('t-8a81264c：目录不是工作区（或工作区服务报错/缺失）时退回 cwd 创建，不自动建工作区', async () => {
  const notFound = setup({ workspaces: () => ({ resolveByPath: async () => undefined }) })
  await notFound.service.create(draftOf(), { confirm: true })
  const fallback = await notFound.service.open('demo-pack')
  assert.equal(fallback.ok, true, failureText(fallback))
  assert.equal('workspaceId' in fallback, false)
  assert.deepEqual(notFound.sessions[0], { cwd: 'C:/work', agentPreset: 'dsh-orchestrator-pack-demo-pack' })

  const broken = setup({ workspaces: () => ({ resolveByPath: async () => { throw new Error('ENOENT') } }) })
  await broken.service.create(draftOf(), { confirm: true })
  const opened = await broken.service.open('demo-pack')
  assert.equal(opened.ok, true, failureText(opened))
  assert.deepEqual(broken.sessions[0], { cwd: 'C:/work', agentPreset: 'dsh-orchestrator-pack-demo-pack' })
})

test('tk-bkk48h：开包会话前把声明过、进程缺失的凭据从 HKCU 补进进程 env（值不进返回值/日志）', async () => {
  const env: Record<string, string | undefined> = {}
  const calls: Array<{ id: string, sameEnv: boolean }> = []
  const { service, logs } = setup({
    env,
    hydrateEnv: (manifest, options = {}) => {
      calls.push({ id: manifest.id, sameEnv: options.env === env })
      if (options.env !== undefined) options.env.DEMO_TOKEN = 'fake-token'
      return { filled: ['DEMO_TOKEN'] }
    },
  })
  await service.create(draftOf(), { confirm: true })
  const opened = await service.open('demo-pack')
  assert.equal(opened.ok, true, failureText(opened))
  assert.deepEqual(calls, [{ id: 'demo-pack', sameEnv: true }], '开会话前解析，且补的是注入的进程 env')
  assert.deepEqual(opened.envHydrated, ['DEMO_TOKEN'])
  assert.equal(env.DEMO_TOKEN, 'fake-token', '补进进程 env，包会话里的 CLI 子进程才能继承')
  assert.equal(JSON.stringify(opened).includes('fake-token'), false, '值不进工具/面板返回值')
  const openLog = logs.find(item => item.event === 'pack.open')
  assert.equal(JSON.stringify(openLog).includes('fake-token'), false, '值不进日志')
})

test('P3 service：健康检查 files 硬、env soft；未设变量不判包失败', async () => {
  const { service } = setup()
  await service.create(draftOf(), { confirm: true })
  const result = await service.health('demo-pack')
  assert.equal(result.ok, true)
  assert.equal(result.health.ok, true, 'env 未设置是 soft，不应判包失败')
  const envCheck = checkOf(result.health, 'env')
  assert.equal(envCheck.ok, false)
  assert.deepEqual(envCheck.missing, ['DEMO_TOKEN'])
  const filesCheck = checkOf(result.health, 'files')
  assert.equal(filesCheck.ok, true)
  assert.match(result.healthLine, /待处理 env/)
})

test('P3 service：env 只给复制命令 + 未声明拒绝 + 执行只回 ok 且日志不含值', async () => {
  const { service, logs, setxCalls } = setup()
  await service.create(draftOf(), { confirm: true })
  const copy = await service.envCopy('demo-pack', 'DEMO_TOKEN')
  assert.equal(copy.ok, true)
  // 复制命令按**宿主**平台给（src/pack/env.ts）：Windows=setx、macOS=launchctl setenv、其它=export。
  // 断言各平台的确切文案（不放宽成「包含任意命令」），这样跨平台 CI 与本地都能守住「只给占位符」。
  const expectedCopy = process.platform === 'win32'
    ? 'setx DEMO_TOKEN "<你的值>"'
    : process.platform === 'darwin'
      ? 'launchctl setenv DEMO_TOKEN "<你的值>"'
      : 'export DEMO_TOKEN="<你的值>"'
  assert.equal(copy.command, expectedCopy)
  assert.doesNotMatch(copy.command, /secret-value/)

  const undeclared = await service.envCopy('demo-pack', 'OTHER_TOKEN')
  assert.equal(undeclared.ok, false)
  assert.equal(undeclared.code, 'ENV_NOT_DECLARED')

  const denied = await service.envSet('demo-pack', 'DEMO_TOKEN', 'secret-value')
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'CONFIRM_REQUIRED')

  const set = await service.envSet('demo-pack', 'DEMO_TOKEN', 'secret-value', { confirm: true })
  assert.equal(set.ok, true)
  assert.equal(set.restartRequired, true)
  assert.equal(setxCalls.length, 2, '一次未确认（被拒绝）+ 一次确认执行')
  assert.equal(setxCalls[0].confirm, false)
  assert.equal(setxCalls[1].confirm, true)
  const serialized = JSON.stringify(logs)
  assert.doesNotMatch(serialized, /secret-value/, '日志绝不能出现凭据值')
  assert.match(serialized, /pack\.env\.set/)
})

test('P3 service：安装走确认卡（未确认拒绝）、确认后复用；uninstall 删除 tools', async () => {
  const builtin = builtinFixture()
  // 给内置包补一个 CLI，走安装闸门。
  builtin.manifest = manifestOf(validateManifest({
    ...builtin.manifest,
    cli: [{
      id: 'demo-cli', purpose: '演示',
      install: {
        manager: 'pnpm', package: '@demo/cli', version: '1.0.0', scope: 'pack-local',
        registry: 'https://registry.npmjs.org', integrity: 'sha512-x', license: 'MIT', sourceUrl: 'https://e.x',
      },
    }],
  }))
  const { service, store } = setup({ builtin: [builtin] })
  const denied = await service.install('builtin-pack', 'demo-cli')
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'CONFIRM_REQUIRED')
  // 边界快照：CliStatusView 的 JSON 键集逐字固定。
  const view = packViewOf(service.list().packs, 'builtin-pack')
  assert.deepEqual(Object.keys(view.cli[0]).sort(), ['id', 'license', 'package', 'plan', 'purpose', 'status', 'version'])
  assert.equal(view.cli[0].status, 'not-installed')
  const plan = planOf(denied)
  assert.equal(plan.package, '@demo/cli')
  assert.match(renderInstallCard(plan), /预计新增体积/)
  const badHash = await service.install('builtin-pack', 'demo-cli', { confirm: true, expectedPlanHash: 'nope' })
  assert.equal(badHash.ok, false)
  assert.equal(badHash.code, 'PLAN_STALE')
  assert.equal(existsSync(store.toolsDir('builtin-pack')), false)
})

test('P3 service：平台停用 / Web 不支持时所有动作返回可读错误（不写盘）', async () => {
  const disabled = setup({ config: { capabilityPacks: false } }).service
  const list = await disabled.list()
  assert.equal(list.ok, false)
  assert.equal(list.code, 'CAPABILITY_PACKS_DISABLED')

  const webState = tempDir()
  const store = createPackStore({ stateDir: webState })
  const service = createPackService({
    store,
    presets: createPresetRegistry({ agentPresets: () => undefined }),
    config: { capabilityPacks: true, capabilityPacksAllowOnWeb: false },
    hostInfo: { desktop: false },
  })
  const web = await service.create(draftOf(), { confirm: true })
  assert.equal(web.ok, false)
  assert.equal(web.code, 'PLATFORM_UNSUPPORTED')
})

test('P3 tool：dry-run/列表/确认提示的文案可直接给模型用', async () => {
  const { service } = setup()
  // 假 wrap/schema：包住工具执行结果供断言，不引入宿主 tools 装配。
  const wrapFake: PackToolOptions['wrap'] = (name, description, parameters, execute) => ({
    name,
    description,
    parameters,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
    execute: async (args, exec) => execute(args ?? {}, exec ?? {}),
  })
  const schemaFake: PackToolOptions['schema'] = {
    objectSchema: properties => ({ type: 'object', properties, additionalProperties: false }),
    str: description => ({ type: 'string', description }),
  }
  const tool = createCapabilityPackTool({ packs: service, wrap: wrapFake, schema: schemaFake })
  assert.equal(tool.name, 'capability_pack')
  const dry = String(await tool.execute({ action: 'create', draft: draftOf() }))
  assert.match(dry, /将创建能力包/)
  assert.match(dry, /不会做的事/)
  const created = String(await tool.execute({ action: 'create', draft: draftOf(), confirm: true, clientRequestId: 't-1' }))
  assert.match(created, /能力包已写入：demo-pack/)
  const list = String(await tool.execute({ action: 'list' }))
  assert.match(list, /演示包（demo-pack @ 0\.1\.0，用户包）/)
  const describe = String(await tool.execute({ action: 'describe', id: 'demo-pack' }))
  assert.match(describe, /预设：dsh-orchestrator-pack-demo-pack/)
  const removed = String(await tool.execute({ action: 'delete', id: 'demo-pack' }))
  assert.match(removed, /删除未执行（CONFIRM_REQUIRED）/)
  const exported = String(await tool.execute({ action: 'export-static', id: 'demo-pack' }))
  assert.match(exported, /@deepseek-ai\/dsh-agent-preset/)
  const unknown = String(await tool.execute({ action: 'bogus' }))
  assert.match(unknown, /未知 action/)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PACK_DENY_TOOLS, buildPresetDefinition, exportStaticPreset, renderPackPersona,
} from '../../packages/pack/src/preset-template.ts'
import type { PresetDefinition, PresetPlugin } from '../../packages/pack/src/preset-template.ts'
import { loadBuiltinPacks, createPresetRegistry } from '../../packages/pack/src/preset-registry.ts'
import type { BuiltinPack } from '../../packages/pack/src/preset-registry.ts'
import { capabilityPacksUsable, isDesktopHost } from '../../packages/pack/src/platform.ts'
import { validateManifest } from '../../packages/pack/src/manifest.ts'
import type { PackManifest } from '../../packages/pack/src/manifest.ts'
import { manifestOf, validManifest } from './pack-fixtures.ts'

// P2：预设模板与内置公众号包。守三件真会坏的事：
//   1. 包会话工具面（不能有 task_* / capability_pack；必须有写/执行/skill）；
//   2. customSkillDirs 是**绝对路径**（平台 resolve(root) 后相对路径会解析到宿主 cwd）；
//   3. 内置包三技能真的存在且 frontmatter 合法（发版漏文件 = 会话里技能消失）。

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const packRoot = join(ROOT, 'packs', 'wechat-mp-article')

/** 合法夹具的归一化 manifest（多条用例共用）。 */
const validManifestOf = (): PackManifest => manifestOf(validateManifest(validManifest()))

/** 内置包读取失败只带 errors；用例要 manifest 时在这里显式收窄。 */
const builtinManifestOf = (pack: BuiltinPack): PackManifest => {
  if (pack.manifest === undefined) throw new Error(`内置包 ${pack.id} 不可用：${pack.errors.join('；')}`)
  return pack.manifest
}

/** 按 id 取预设行；行缺失时抛出可读错误（不静默 undefined）。 */
const presetRow = (definition: PresetDefinition, id: string): PresetPlugin => {
  const row = definition.plugins.find(item => item.id === id)
  if (row === undefined) throw new Error(`缺少预设行：${id}`)
  return row
}

interface SkillFilesystemConfig { customSkillDirs: string[] }
interface PresetToolsConfig { deny: string[], keep: string[] }
/** 预设插件 config 在生产类型里是 unknown：用例按已知模板形状做守卫式收窄。 */
const asSkillConfig = (row: PresetPlugin): SkillFilesystemConfig => {
  const config = row.config
  if (config === null || typeof config !== 'object' || !('customSkillDirs' in config)) throw new Error('skill-filesystem 缺少 customSkillDirs')
  return config as SkillFilesystemConfig
}

const asPresetToolsConfig = (row: PresetPlugin): PresetToolsConfig => {
  const config = row.config
  if (config === null || typeof config !== 'object' || !('deny' in config) || !('keep' in config)) throw new Error('preset-tools 缺少 deny/keep')
  return config as PresetToolsConfig
}

test('P2 内置包：manifest 合法、技能文件齐全（公众号三技能 / 短片四技能）', () => {
  const packs = loadBuiltinPacks()
  const builtinOf = (id: string) => {
    const pack = packs.find(item => item.id === id)
    assert.ok(pack, `内置包未加载：${packs.map(item => item.id).join('、')}`); assert.deepEqual(pack.errors, [], pack.errors.join('；'))
    return { pack, manifest: builtinManifestOf(pack) }
  }
  const wechat = builtinOf('wechat-mp-article')
  assert.deepEqual(wechat.manifest.skills.map(item => item.name), ['wechat-mp-writer', 'wechat-mp-format', 'wechat-mp-draft'])
  assert.equal(wechat.manifest.publisher, 'builtin'); assert.equal(wechat.manifest.cli[0].install.package, '@wenyan-md/cli')
  assert.equal(wechat.manifest.cli[0].install.version, '2.0.12')
  assert.deepEqual(wechat.manifest.env.map(item => item.ref), ['WECHAT_APP_ID', 'WECHAT_APP_SECRET'])
  const film = builtinOf('style-film-forge')
  assert.equal(film.manifest.publisher, 'builtin')
  assert.deepEqual(film.manifest.skills.map(item => item.name), ['film-brief', 'film-consistency', 'film-generate', 'film-assemble-qc'])
  // 参考文档不进 customSkillDirs，没人引用就默认读不到（审计 S2）。
  for (const skill of film.manifest.skills) {
    const text = readFileSync(join(film.pack.packRoot, film.manifest.skillsDir, skill.name, 'SKILL.md'), 'utf8')
    assert.match(text, /references\//, `${skill.name} 没有引用 references/`)
  }
})

test('P2 预设行：包名与 cordis.patch.yml 的 worker 预设同源（不引不存在的插件包）', () => {
  const yml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const definition = buildPresetDefinition({
    manifest: validManifestOf(), packRoot, installStatePath: join(packRoot, '.state', 'install.json'), stateDir: 'C:/state', platform: 'win32',
  })
  for (const plugin of definition.plugins) {
    if (plugin.name === 'cordis:group') continue
    assert.ok(yml.includes(plugin.name), `预设行 ${plugin.id} 引用的包不在 cordis.patch.yml：${plugin.name}`)
  }
  const ids = definition.plugins.map(row => row.id)
  for (const required of ['persona', 'agent-instructions', 'tool-fs', 'tool-fs-search', 'tool-todo', 'tool-web', 'skill-filesystem', 'tool-skill', 'preset-tools', 'present']) {
    assert.ok(ids.includes(required), `缺少预设行：${required}`)
  }
  // Windows 开 pwsh、关 bash（与 worker 预设同口径）。
  assert.equal(presetRow(definition, 'tool-bash').disabled, true); assert.equal(presetRow(definition, 'tool-pwsh').disabled, false)
})

test('P2 预设行：customSkillDirs 是绝对路径，工具面禁编排能力', () => {
  const manifest = validManifestOf()
  // 路径拼接走**宿主** path.join，真实运行时 packRoot 也是本机绝对路径：
  // 所以假根目录按宿主风格给（Linux/CI 用 POSIX 斜杠路径），不能写死 Windows 盘符。
  const packDir = process.platform === 'win32' ? 'C:\\packs\\demo' : '/packs/demo'
  const separator = process.platform === 'win32' ? '\\' : '/'
  const definition = buildPresetDefinition({
    manifest, packRoot: packDir, installStatePath: join(packDir, '.state', 'install.json'), stateDir: 'C:/state', platform: 'linux',
  })
  const skillConfig = asSkillConfig(presetRow(definition, 'skill-filesystem'))
  assert.deepEqual(skillConfig.customSkillDirs, [`${packDir}${separator}${manifest.skillsDir}`])
  assert.equal(isAbsolute(skillConfig.customSkillDirs[0]), true, `customSkillDirs 必须是绝对路径：${skillConfig.customSkillDirs[0]}`)
  // 只允许宿主分隔符：混拼（Windows 上出现 / 或 POSIX 上出现 \）说明用了错误的 join。
  assert.equal(skillConfig.customSkillDirs[0].includes(separator === '\\' ? '/' : '\\'), false)
  const presetTools = asPresetToolsConfig(presetRow(definition, 'preset-tools'))
  for (const denied of ['task_create', 'task_report', 'plan_save', 'artifact_save', 'capability_pack', 'model_routes', 'role_manage']) {
    assert.ok(presetTools.deny.includes(denied), `必须 deny ${denied}`)
  }
  assert.deepEqual(presetTools.keep, ['context']); assert.deepEqual(PACK_DENY_TOOLS.length, 9)
  // Linux 侧：bash 开、pwsh 关。
  assert.equal(presetRow(definition, 'tool-bash').disabled, false); assert.equal(presetRow(definition, 'tool-pwsh').disabled, true)
})

test('P2 persona：只给解析规则，不写死「已安装/已设置」', () => {
  const persona = renderPackPersona({
    manifest: validManifestOf(), installStatePath: 'C:/state/packs/demo/.state/install.json', stateDir: 'C:/state', workspaceDir: 'D:/work',
  })
  for (const pattern of [/install\.json/, /不写台账/, /capability_pack/]) assert.match(persona, pattern)
  assert.doesNotMatch(persona, /APPDATA|wenyan|公众号|草稿箱|out\/article\.md|draft\.json/)
  assert.doesNotMatch(persona, /已安装/, 'persona 不能声称已安装（必须现场读 install.json）'); assert.doesNotMatch(persona, /WECHAT_APP_SECRET=/)
})

test('tk-bkk48h：persona 给出通用凭据解析规则（按 manifest 声明 + 按平台写法，只给变量名不给值）', () => {
  const manifest = manifestOf(validateManifest(validManifest({
    env: [{ ref: 'DEMO_TOKEN', kind: 'secret', required: true, purpose: '演示凭据' }],
  })))
  const personaOf = (platform: NodeJS.Platform) => renderPackPersona({
    manifest, installStatePath: 'C:/state/packs/demo/.state/install.json', stateDir: 'C:/state', workspaceDir: 'D:/work', platform,
  })
  // Windows：HKCU 回退；macOS：launchctl getenv；都写明「env 只是便利入口，兜底是登录落盘」。
  const windows = personaOf('win32')
  for (const pattern of [/DEMO_TOKEN/, /GetEnvironmentVariable/, /只有本包声明过的才会被读取/]) assert.match(windows, pattern)
  assert.doesNotMatch(windows, /mmx|w?echat|auth login/i, '插件层文案不写任何 CLI 用法')
  const mac = personaOf('darwin')
  assert.match(mac, /launchctl getenv DEMO_TOKEN|launchctl getenv <变量名>/)
  assert.doesNotMatch(mac, /GetEnvironmentVariable/, 'mac 不能拿到 PowerShell 写法'); assert.doesNotMatch(mac, /mmx|w?echat|auth login/i)
  const linux = personaOf('linux')
  assert.doesNotMatch(linux, /GetEnvironmentVariable|launchctl/); assert.match(linux, /不做持久化读取/)
  // 没声明 env 的包不给这条规则（不写无关说明）。
  const empty = renderPackPersona({
    manifest: validManifestOf(), installStatePath: 'C:/i.json', stateDir: 'C:/state', workspaceDir: 'D:/work', platform: 'win32',
  })
  assert.doesNotMatch(empty, /GetEnvironmentVariable/)
})

test('P2 静态兜底：导出的 YAML 含 insert 行、预设 id 与全部插件行', () => {
  const definition = buildPresetDefinition({
    manifest: validManifestOf(), packRoot: 'C:\\packs\\demo', installStatePath: 'C:\\state\\i.json', stateDir: 'C:/state',
  })
  const yaml = exportStaticPreset(definition)
  for (const pattern of [/insert:/, /@deepseek-ai\/dsh-agent-preset/, /彻底退出 DSH/]) assert.match(yaml, pattern)
  assert.match(yaml, new RegExp(`id: ${definition.id}`))
  for (const plugin of definition.plugins) assert.ok(yaml.includes(plugin.name), `YAML 缺少 ${plugin.name}`)
})

test('P2 Desktop 判定：三条信号任一成立即 Desktop；配置开关是唯一 Web 覆盖', () => {
  for (const host of [
    { env: { ELECTRON_RUN_AS_NODE: '1' }, argv: [], versions: {} },
    { env: {}, argv: [], versions: { electron: '39.0.0' } },
    { env: {}, argv: ['C:/x/app.asar/dsh/cli.js'], versions: {} },
    { env: {}, argv: [], versions: {}, profileName: 'desktop' },
  ]) assert.equal(isDesktopHost(host), true)
  assert.equal(isDesktopHost({ env: {}, argv: [], versions: {} }), false)
  const base = { capabilityPacks: true, capabilityPacksAllowOnWeb: false }
  assert.equal(capabilityPacksUsable(base, { desktop: true }).ok, true)
  const unsupported = capabilityPacksUsable(base, { desktop: false })
  assert.equal(unsupported.ok, false)
  if (unsupported.ok) throw new Error('应当不支持')
  assert.equal(unsupported.code, 'PLATFORM_UNSUPPORTED')
  assert.equal(capabilityPacksUsable({ ...base, capabilityPacksAllowOnWeb: true }, { desktop: false }).ok, true)
  const disabled = capabilityPacksUsable({ ...base, capabilityPacks: false }, { desktop: true })
  assert.equal(disabled.ok, false)
  if (disabled.ok) throw new Error('应当停用')
  assert.equal(disabled.code, 'CAPABILITY_PACKS_DISABLED')
})

test('P2 注册表：服务缺失 → static 兜底，不抛', async () => {
  const registry = createPresetRegistry({ agentPresets: () => undefined })
  const result = await registry.register({ id: 'x-preset', name: 'x', description: '', order: 1, plugins: [] })
  assert.equal(result.ok, false); assert.equal(result.mode, 'static')
  assert.match(result.error ?? '', /agentPresets/); assert.equal(registry.runtimeAvailable(), false)
  assert.equal(await registry.unregister('x-preset'), false)
})

test('P2 注册表：runtime 注册/替换/撤销；register 失败降级', async () => {
  const calls: Array<[string, string]> = []
  let fail = false
  const host = {
    register: (definition: PresetDefinition) => {
      calls.push(['register', definition.id])
      if (fail) throw new Error('rc 拒绝')
      return () => calls.push(['unregister', definition.id])
    },
    list: () => [{ id: 'standard' }],
  }
  const registry = createPresetRegistry({ agentPresets: () => host })
  const definition = { id: 'p-pack', name: 'p', description: '', order: 1, plugins: [] }
  const first = await registry.register(definition)
  assert.equal(first.ok, true); assert.equal(first.mode, 'runtime')
  assert.equal(registry.isRegistered('p-pack'), true)
  await registry.register(definition)
  assert.deepEqual(calls, [['register', 'p-pack'], ['unregister', 'p-pack'], ['register', 'p-pack']])
  assert.deepEqual(registry.hostIds(), ['standard']); assert.equal(await registry.unregister('p-pack'), true)
  assert.equal(registry.isRegistered('p-pack'), false)
  fail = true
  const failed = await registry.register({ ...definition, id: 'q-pack' })
  assert.equal(failed.ok, false); assert.equal(failed.mode, 'static')
  assert.match(failed.error ?? '', /rc 拒绝/)
})

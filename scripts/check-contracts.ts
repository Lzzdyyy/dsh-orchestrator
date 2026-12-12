// P0 发布面契约快照：锁 specifier、导出形状、必备资产、plugin/cordis 与工具面集合。
//
// 分层：`test/scenarios/contract-snapshot.test.ts` 继续锁 task_* 参数 schema 与回执行结构；
// 这里只锁“包发出去以后外部看到的东西”，不重复 task 参数/回执 schema。
//
// 失败条件：exports 键消失、导出目标不存在、必备资产缺失、plugin/presetTools 形状变化、
// 工具名/错误码/事件/配置键/技能名集合变化、handoff wire 字段顺序变化。
// 允许：内部导出目标路径迁移（只要键还在且目标存在），`files` 增量（但必备资产不能少）。
//
// 可修订面：工具名/错误码/事件/配置键/技能名/handoff wire/必备资产/cordis 挂载。修订这些面时在
// `test/architecture/contract-migrations.json` 登记一条 {label, reason}，门禁放行并打印该记录；
// 其余面（包名、入口、exports、plugin/presetTools 形状、资产存在性）不可登记豁免。
//
// 用法：
//   node scripts/check-contracts.ts            # 与基线比较（pretest，build:server 之后）
//   node scripts/check-contracts.ts --update   # 冻结/更新基线
import { existsSync, readdirSync, readFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { apply as pluginApply, Config, inject as pluginInject, name as pluginName } from '../index.ts'
import { apply as presetApply, inject as presetInject, name as presetName } from '../preset-tools.ts'
import { ACTION_ERRORS, WRITE_DOMAIN_DENIED } from '../packages/kernel/src/action-errors.ts'
import { CONFIG_FIELDS } from '../packages/kernel/src/config-fields.ts'
import { loadConfig } from '../packages/surfaces-host/src/config.ts'
import { ACCEPTED_BY, HANDOFF_CONTRACT_VERSION, HANDOFF_EVENT, HANDOFF_FIELDS } from '../packages/runtime-agents/src/handoff.ts'
import { BUNDLED_SKILL_NAMES } from '../packages/pack/src/skill-bundled.ts'
import { createTools } from '../packages/surfaces-tools/src/tools.ts'
import { ROOT, isMainModule } from './lib.ts'

const BASELINE_PATH = join(ROOT, 'test/architecture/contract-baseline.json')
const MIGRATIONS_PATH = join(ROOT, 'test/architecture/contract-migrations.json')

/** 可登记修订的契约面（问题文本以 `label ` 开头）。 */
const WAIVABLE_LABELS = [
  '工具名', '错误码', '事件名', '配置键', 'handoff 字段顺序', 'handoff contract version',
  'acceptedBy 取值', '随包技能名', 'files 必备资产', 'cordis 插件名', 'cordis id', 'cordis 工具挂载',
] as const

const MigrationsSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.object({ label: z.string(), reason: z.string().min(8) })),
})
export type ContractMigration = z.infer<typeof MigrationsSchema>['entries'][number]

/** 校验修订记录；标签不在可修订面内直接报错（不能靠登记豁免包名/入口/导出）。 */
export function parseContractMigrations(raw: unknown): ContractMigration[] {
  const parsed = MigrationsSchema.parse(raw)
  const unknown = parsed.entries.filter(entry => !(WAIVABLE_LABELS as readonly string[]).includes(entry.label))
  if (unknown.length > 0) {
    throw new Error(`contract-migrations 含不可修订的契约面：${unknown.map(entry => entry.label).join('、')}`)
  }
  return parsed.entries
}

/** 读取已登记的契约修订。 */
export function loadContractMigrations(): ContractMigration[] {
  if (!existsSync(MIGRATIONS_PATH)) return []
  return parseContractMigrations(JSON.parse(readFileSync(MIGRATIONS_PATH, 'utf8')))
}

/** 把比较结果拆成「仍报错」与「已登记修订」。 */
export function partitionWaived(
  problems: readonly string[],
  migrations: readonly ContractMigration[],
): { problems: string[]; waived: Array<{ label: string; reason: string; problem: string }> } {
  const byLabel = new Map(migrations.map(entry => [entry.label, entry.reason]))
  const waived: Array<{ label: string; reason: string; problem: string }> = []
  const rest: string[] = []
  for (const problem of problems) {
    const label = [...byLabel.keys()].find(name => problem.startsWith(`${name} `))
    if (label === undefined) {
      rest.push(problem)
      continue
    }
    waived.push({ label, reason: byLabel.get(label) ?? '', problem })
  }
  return { problems: rest, waived }
}

const ExportTargets = z.object({
  keys: z.array(z.string()),
  localeTargets: z.array(z.string()),
})
const PackageContract = z.object({
  name: z.string(),
  main: z.string(),
  enginesDsh: z.string(),
  peerDependencies: z.record(z.string(), z.string()),
  bundlePatch: z.string(),
  clientPlatform: z.string(),
  clientInject: z.array(z.string()),
})
const FilesContract = z.object({
  entries: z.array(z.string()),
  requiredAssets: z.array(z.string()),
})
const PluginContract = z.object({
  name: z.string(),
  inject: z.array(z.string()),
  apply: z.boolean(),
  configExport: z.enum(['function', 'object', 'missing']),
})
const PresetContract = z.object({
  name: z.string(),
  inject: z.array(z.string()),
  apply: z.boolean(),
})
const CordisContract = z.object({
  pluginNames: z.array(z.string()),
  ids: z.array(z.string()),
  toolMentions: z.array(z.string()),
})
const ToolsContract = z.object({
  names: z.array(z.string()),
  errorCodes: z.array(z.string()),
  events: z.array(z.string()),
  configKeys: z.array(z.string()),
  handoffFields: z.array(z.string()),
  handoffContractVersion: z.number(),
  acceptedBy: z.array(z.string()),
})
export const ContractBaselineSchema = z.object({
  version: z.literal(1),
  frozenAt: z.string(),
  package: PackageContract,
  exports: ExportTargets,
  files: FilesContract,
  plugin: PluginContract,
  presetTools: PresetContract,
  cordis: CordisContract,
  tools: ToolsContract,
  skills: z.object({ names: z.array(z.string()) }),
  assetsMissing: z.array(z.string()),
})
export type ContractBaseline = z.infer<typeof ContractBaselineSchema>

const REQUIRED_ASSETS = [
  'lib/',
  'dist/',
  'packs/',
  'skills/',
  'packages/',
  '.dsh-package-root',
  'scripts/',
  'cordis.patch.yml',
  'locale/*.json',
  'icon.svg',
  'README.md',
  'CHANGELOG.md',
  'docs/CONFIG.md',
  'docs/TOOLS.md',
  'docs/testing.md',
  'docs/ARCHITECTURE.md',
  'docs/compat.md',
  'docs/LIMITATIONS.md',
  'docs/CONTRIBUTING.md',
] as const

const NATIVE_TOOL_MENTIONS = [
  'read_workspace', 'skill', 'present', 'ask_user_question',
  'subagent', 'subagent_fork', 'list_agents', 'send_message',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
] as const

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? { ...value } : {}

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function walkTs(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTs(path))
    else if (entry.name.endsWith('.ts')) out.push(path)
  }
  return out
}

function eventNames(): string[] {
  const names = new Set<string>(Object.values(HANDOFF_EVENT))
  const roots = ['packages/kernel/src','packages/pack/src','packages/runtime-core/src','packages/runtime-agents/src','packages/runtime-task/src','packages/runtime-flow/src','packages/surfaces-core/src','packages/surfaces-domain/src','packages/surfaces-host/src','packages/surfaces-tools/src']
  for (const root of roots) {
    const dir = join(ROOT, root)
    if (!existsSync(dir)) continue
    for (const file of walkTs(dir)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.includes('emit(')) continue
        for (const match of line.matchAll(/'([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+)'/g)) {
          if (match[1] !== undefined) names.add(match[1])
        }
      }
    }
  }
  return [...names].sort()
}

function expandAsset(asset: string): string[] {
  if (!asset.includes('*')) return [asset]
  const dir = dirname(asset)
  const pattern = asset.slice(dir.length + 1)
  const prefix = pattern.slice(0, pattern.indexOf('*'))
  const suffix = pattern.slice(pattern.indexOf('*') + 1)
  if (!existsSync(join(ROOT, dir))) return []
  return readdirSync(join(ROOT, dir))
    .filter(name => name.startsWith(prefix) && name.endsWith(suffix))
    .map(name => `${dir}/${name}`)
}

function assetExists(asset: string): boolean {
  const expanded = expandAsset(asset)
  if (expanded.length === 0) return false
  return expanded.every(item => existsSync(join(ROOT, item)))
}

function collectedFiles(pkgFiles: string[]): { present: string[]; missing: string[] } {
  const present: string[] = []
  const missing: string[] = []
  for (const entry of pkgFiles) {
    if (entry.includes('*')) {
      const expanded = expandAsset(entry)
      if (expanded.length === 0) missing.push(entry)
      else present.push(...expanded)
      continue
    }
    const path = join(ROOT, entry)
    if (existsSync(path)) present.push(entry)
    else missing.push(entry)
  }
  return { present, missing }
}

export function collectContract(): ContractBaseline {
  const pkg = asRecord(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')))
  const pkgFiles = stringArray(pkg.files)
  const pkgExports = asRecord(pkg.exports)
  const engines = asRecord(pkg.engines)
  const peers = asRecord(pkg.peerDependencies)
  const dsh = asRecord(pkg.dsh)
  const bundle = asRecord(dsh.bundle)
  const client = asRecord(dsh.client)

  const exportKeys = Object.keys(pkgExports).sort()
  const localeTargets = ['zh.json', 'en.json']
  const assets = collectedFiles(pkgFiles)
  const assetsMissing = new Set(assets.missing)
  for (const asset of REQUIRED_ASSETS) {
    if (!assetExists(asset)) assetsMissing.add(asset)
  }

  const tools = createTools({ db: {} as DatabaseSync, config: loadConfig({}) })
  const toolNames = tools.map(tool => tool.name)
  const errorCodes = [...new Set([...Object.keys(ACTION_ERRORS), WRITE_DOMAIN_DENIED])].sort()

  const cordisText = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const pluginNames = [...new Set(
    [...cordisText.matchAll(/^\s*(?:-\s*)?name:\s*'?([^'\s#]+)'?/gm)]
      .map(match => match[1] ?? '')
      .filter(name => name.includes('/') || name.startsWith('cordis:')),
  )].sort()
  const ids = [...new Set(
    [...cordisText.matchAll(/^\s*(?:-\s*)?id:\s*'?([^'\s#]+)'?/gm)].map(match => match[1] ?? ''),
  )].sort()
  const toolUniverse = [...toolNames, ...NATIVE_TOOL_MENTIONS]
  const toolMentions = [...new Set(toolUniverse.filter(name => new RegExp(`\\b${name}\\b`).test(cordisText)))].sort()

  return {
    version: 1,
    frozenAt: '2026-12-11',
    package: {
      name: typeof pkg.name === 'string' ? pkg.name : '',
      main: typeof pkg.main === 'string' ? pkg.main : '',
      enginesDsh: typeof engines.dsh === 'string' ? engines.dsh : '',
      peerDependencies: Object.fromEntries(
        Object.entries(peers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      ),
      bundlePatch: typeof bundle.patch === 'string' ? bundle.patch : '',
      clientPlatform: typeof client.platform === 'string' ? client.platform : '',
      clientInject: stringArray(client.inject),
    },
    exports: { keys: exportKeys, localeTargets },
    files: { entries: pkgFiles, requiredAssets: [...REQUIRED_ASSETS] },
    plugin: {
      name: pluginName,
      inject: pluginInject,
      apply: typeof pluginApply === 'function',
      configExport: Config === undefined ? 'missing' : typeof Config === 'function' ? 'function' : 'object',
    },
    presetTools: {
      name: presetName,
      inject: presetInject,
      apply: typeof presetApply === 'function',
    },
    cordis: { pluginNames, ids, toolMentions },
    tools: {
      names: toolNames,
      errorCodes,
      events: eventNames(),
      configKeys: CONFIG_FIELDS.map(field => field.key),
      handoffFields: [...HANDOFF_FIELDS],
      handoffContractVersion: HANDOFF_CONTRACT_VERSION,
      acceptedBy: Object.values(ACCEPTED_BY).sort(),
    },
    skills: { names: [...BUNDLED_SKILL_NAMES] },
    assetsMissing: [...assetsMissing].sort(),
  }
}

const same = (problems: string[], label: string, baseline: string | number | boolean, current: string | number | boolean): void => {
  if (baseline !== current) problems.push(`${label} 从 ${String(baseline)} 变成 ${String(current)}`)
}

const sameArray = (problems: string[], label: string, baseline: readonly string[], current: readonly string[]): void => {
  if (baseline.length !== current.length || baseline.some((item, index) => item !== current[index])) {
    problems.push(`${label} 变化：${JSON.stringify(baseline)} → ${JSON.stringify(current)}`)
  }
}

const includesAll = (problems: string[], label: string, baseline: readonly string[], current: readonly string[]): void => {
  const now = new Set(current)
  const missing = baseline.filter(item => !now.has(item))
  if (missing.length > 0) problems.push(`${label} 缺失：${missing.join('、')}`)
}

export function compareContracts(baseline: ContractBaseline, current: ContractBaseline): string[] {
  const problems: string[] = []
  same(problems, 'package.name', baseline.package.name, current.package.name)
  same(problems, 'package.main', baseline.package.main, current.package.main)
  same(problems, 'engines.dsh', baseline.package.enginesDsh, current.package.enginesDsh)
  same(problems, 'dsh.bundle.patch', baseline.package.bundlePatch, current.package.bundlePatch)
  same(problems, 'dsh.client.platform', baseline.package.clientPlatform, current.package.clientPlatform)
  sameArray(problems, 'dsh.client.inject', baseline.package.clientInject, current.package.clientInject)
  sameArray(problems, 'peerDependencies keys', Object.keys(baseline.package.peerDependencies).sort(), Object.keys(current.package.peerDependencies).sort())
  for (const [name, range] of Object.entries(baseline.package.peerDependencies)) {
    same(problems, `peerDependencies.${name}`, range, current.package.peerDependencies[name] ?? '')
  }

  sameArray(problems, 'exports 键', baseline.exports.keys, current.exports.keys)
  sameArray(problems, 'locale 目标', baseline.exports.localeTargets, current.exports.localeTargets)
  includesAll(problems, 'files 必备资产', baseline.files.requiredAssets, current.files.entries)
  if (current.assetsMissing.length > 0) problems.push(`files 条目/必备资产不存在：${current.assetsMissing.join('、')}`)

  same(problems, 'plugin.name', baseline.plugin.name, current.plugin.name)
  sameArray(problems, 'plugin.inject', baseline.plugin.inject, current.plugin.inject)
  same(problems, 'plugin.apply', baseline.plugin.apply, current.plugin.apply)
  same(problems, 'plugin.Config', baseline.plugin.configExport, current.plugin.configExport)
  same(problems, 'presetTools.name', baseline.presetTools.name, current.presetTools.name)
  sameArray(problems, 'presetTools.inject', baseline.presetTools.inject, current.presetTools.inject)
  same(problems, 'presetTools.apply', baseline.presetTools.apply, current.presetTools.apply)

  includesAll(problems, 'cordis 插件名', baseline.cordis.pluginNames, current.cordis.pluginNames)
  includesAll(problems, 'cordis id', baseline.cordis.ids, current.cordis.ids)
  includesAll(problems, 'cordis 工具挂载', baseline.cordis.toolMentions, current.cordis.toolMentions)

  sameArray(problems, '工具名', baseline.tools.names, current.tools.names)
  sameArray(problems, '错误码', baseline.tools.errorCodes, current.tools.errorCodes)
  sameArray(problems, '事件名', baseline.tools.events, current.tools.events)
  sameArray(problems, '配置键', baseline.tools.configKeys, current.tools.configKeys)
  sameArray(problems, 'handoff 字段顺序', baseline.tools.handoffFields, current.tools.handoffFields)
  same(problems, 'handoff contract version', baseline.tools.handoffContractVersion, current.tools.handoffContractVersion)
  sameArray(problems, 'acceptedBy 取值', baseline.tools.acceptedBy, current.tools.acceptedBy)
  sameArray(problems, '随包技能名', baseline.skills.names, current.skills.names)
  return problems
}

function inspectExportTargets(): string[] {
  const pkg = asRecord(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')))
  const exports = asRecord(pkg.exports)
  const problems: string[] = []
  for (const [key, raw] of Object.entries(exports)) {
    if (key === './locale/*.json') {
      for (const locale of ['zh.json', 'en.json']) {
        if (!existsSync(join(ROOT, 'locale', locale))) problems.push(`exports[${key}] 缺少 locale/${locale}`)
      }
      continue
    }
    const target = typeof raw === 'string' ? raw : null
    if (target === null) {
      problems.push(`exports[${key}] 不是字符串目标（P0 只支持单目标）`)
      continue
    }
    if (!existsSync(join(ROOT, target))) problems.push(`exports[${key}] 指向不存在的文件 ${target}`)
  }
  return problems
}

function skillFilesMissing(names: readonly string[]): string[] {
  return names.filter(name => {
    const path = join(ROOT, 'skills', name, 'SKILL.md')
    return !existsSync(path) || !statSync(path).isFile()
  })
}

function printSummary(contract: ContractBaseline): void {
  console.log(
    `check-contracts: exports ${contract.exports.keys.length}、files 必备 ${contract.files.requiredAssets.length}、`
    + `plugin ${contract.plugin.name}、cordis ${contract.cordis.pluginNames.length}、`
    + `工具 ${contract.tools.names.length}、错误码 ${contract.tools.errorCodes.length}、`
    + `事件 ${contract.tools.events.length}、配置键 ${contract.tools.configKeys.length}、`
    + `技能 ${contract.skills.names.length}`,
  )
}

function main(): void {
  const args = new Set(process.argv.slice(2))
  const current = collectContract()
  const missingSkills = skillFilesMissing(current.skills.names)
  if (missingSkills.length > 0) {
    console.error(`check-contracts: 随包技能缺少 SKILL.md：${missingSkills.join('、')}`)
    process.exitCode = 1
    return
  }
  const targetProblems = inspectExportTargets()
  if (args.has('--update')) {
    if (targetProblems.length > 0) {
      console.error('check-contracts: 导出目标不完整，拒绝冻结基线：')
      for (const problem of targetProblems) console.error(`  - ${problem}`)
      process.exitCode = 1
      return
    }
    mkdirSync(dirname(BASELINE_PATH), { recursive: true })
    writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`)
    printSummary(current)
    console.log('check-contracts: 基线已写入 test/architecture/contract-baseline.json')
    return
  }
  if (!existsSync(BASELINE_PATH)) {
    console.error('check-contracts: 缺少 test/architecture/contract-baseline.json；先运行 node scripts/check-contracts.ts --update')
    process.exitCode = 1
    return
  }
  const baseline = ContractBaselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, 'utf8')))
  const { problems: compared, waived } = partitionWaived(compareContracts(baseline, current), loadContractMigrations())
  for (const entry of waived) console.log(`check-contracts: 已登记修订 ${entry.label}（${entry.reason}）`)
  const problems = [...compared, ...targetProblems]
  if (problems.length > 0) {
    console.error(`check-contracts: ${problems.length} 项契约变化：`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exitCode = 1
    return
  }
  printSummary(current)
}

if (isMainModule(import.meta.url)) main()

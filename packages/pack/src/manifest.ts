// 能力包 manifest（schemaVersion 2）：唯一真源是 `pack.json`，形状与语义校验都收在下面这一份 zod schema。
//
// 三个写入方（内置包随包发、工厂生成、用户手改）共用一个消费者（store / 预设 / 安装器 / 面板）；
// 校验散在生成器里，手改出来的包就能绕过「精确版本 / registry 白名单 / 路径不越界」这些硬约束。
// 因此这里只声明一次：字段形状、默认值、正则与中文错误文案都由 zod 给，类型由 `z.infer` 派生。
//
// 硬约束（测试锁住）：
//   1. 任何路径字段都是**相对包根**的相对路径，拒绝绝对路径 / 盘符 / `..` / NUL；
//   2. CLI 只认 pnpm、精确 semver、registry 白名单（npm 官方）、license/sourceUrl/integrity 必填；
//   3. env 只声明变量名与用途，**不带任何值**（插件不落盘、不读值）；
//   4. 技能名 kebab-case 且不重复；health 只认 files / command / env 三种。
//
// 返回值统一 `{ ok, errors, manifest }`：`ok === false` 时 `manifest` 是 undefined，
// 调用方只需把 `errors` 原样展示（中文、可操作），不要自行猜哪条能忽略。

import { z } from 'zod'
import { parseSkillMarkdown } from '../../kernel/src/skill-markdown.ts'
import { isObject as isRecord, text } from '../../kernel/src/util.ts'
import { PRESET_ID } from '../../kernel/src/role-facts.ts'
import type { ParsedSkillMarkdown } from '../../kernel/src/skill-markdown.ts'

export const PACK_SCHEMA_VERSION = 2

/** 包 id / 技能名 / env 名 / 精确版本 / npm 包名（含 scope）的语法；预设 id 见 kernel `role-facts`。 */
export const PACK_ID = /^[a-z0-9][a-z0-9-]{1,63}$/
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ENV_REF = /^[A-Z_][A-Z0-9_]*$/
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const NPM_PACKAGE = /^(@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/

/** 允许的 registry（供应链白名单）：只有 npm 官方；装包时再以 `--registry` 显式覆盖。 */
const REGISTRY_ALLOWLIST = ['https://registry.npmjs.org'] as const

/** 内置公众号包的 CLI 标识（技能正文与安装器共用，避免两处写死字符串）。 */
export const WENYAN_CLI_ID = 'wenyan'

const trimmed = z.string().trim()
const emptyAsUndefined = (schema: z.ZodType<string>) => schema.transform(value => (value === '' ? undefined : value)).optional()

/** 相对路径校验：返回中文问题描述，合法时 undefined。 */
export function relativePathProblem(value: unknown, { allowEmpty = false }: { allowEmpty?: boolean } = {}): string | undefined {
  const raw = text(value)
  if (raw === '') return allowEmpty ? undefined : '路径不能为空'
  if (raw.includes('\u0000')) return `路径含非法字符：${JSON.stringify(raw)}`
  const normalized = raw.replaceAll('\\', '/')
  if (/^[A-Za-z]:/.test(normalized)) return `必须是相对包根的路径，不接受盘符：${raw}`
  if (normalized.startsWith('/') || normalized.startsWith('~')) return `必须是相对包根的路径，不接受绝对路径：${raw}`
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) return `路径不允许包含 ..：${raw}`
  if (segments.some(segment => segment === '')) return `路径含空段（//）：${raw}`
  return undefined
}

/** 归一化相对路径：统一 `/`、去掉前导 `./`。调用前先用 {@link relativePathProblem} 校验。 */
export function normalizeRelativePath(value: unknown): string {
  return text(value).replaceAll('\\', '/').replace(/^\.\//, '')
}

/** 版本必须是精确版本：禁止 `latest` / `^` / `~` / 范围（自动跟随补丁 = 供应链失控）。 */
export function exactVersionProblem(value: unknown): string | undefined {
  const raw = text(value)
  if (raw === '') return '版本不能为空'
  if (raw === 'latest') return '禁止 latest：必须写精确版本（如 2.0.12）'
  if (/^[\^~<>=\s]/.test(raw) || /\s/.test(raw) || /\*/.test(raw) || /^[xX]$/.test(raw)) {
    return `必须是精确版本，禁止范围/latest/tag：${raw}`
  }
  if (!EXACT_VERSION.test(raw)) return `版本格式不合法（应为 x.y.z）：${raw}`
  return undefined
}

const relPath = (label: string) => trimmed
  .superRefine((value, ctx) => {
    const problem = relativePathProblem(value, { allowEmpty: label !== 'skillsDir' })
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: `${label} ${problem}` })
  })
  .transform(normalizeRelativePath)

const skillItem = z.object({
  name: trimmed.regex(SKILL_NAME, 'skills 里的 name 不是 kebab-case'),
  description: trimmed.min(1, 'skills 里的 description 不能为空'),
})

const cliInstall = z.object({
  manager: z.enum(['pnpm'], 'install.manager 只支持 pnpm'),
  package: trimmed.regex(NPM_PACKAGE, 'install.package 不是合法 npm 包名'),
  version: trimmed.superRefine((value, ctx) => {
    const problem = exactVersionProblem(value)
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: `install.version ${problem}` })
  }),
  scope: z.enum(['pack-local'], 'install.scope 只支持 pack-local（不写全局、不改 PATH）'),
  registry: z.enum(REGISTRY_ALLOWLIST, 'registry 不在白名单（只允许 https://registry.npmjs.org）'),
  integrity: trimmed.min(1, 'integrity 必填（钉死 tarball 摘要）'),
  license: trimmed.min(1, 'license 必填（跟随包许可与 NOTICE 要求）'),
  sourceUrl: trimmed.min(1, 'sourceUrl 必填（可追溯来源）'),
  provenance: emptyAsUndefined(trimmed),
})

const cliItem = z.object({
  id: trimmed.regex(SKILL_NAME, 'cli 的 id 不合法（kebab-case）'),
  purpose: trimmed.min(1, 'cli 的 purpose 不能为空'),
  optional: z.preprocess(value => value !== false, z.boolean()),
  install: cliInstall,
  env: z.array(trimmed.regex(ENV_REF, 'cli.env 里的变量名不合法'), 'cli.env 必须是数组').default([]),
  docs: emptyAsUndefined(trimmed),
  notes: emptyAsUndefined(trimmed),
})

const ENV_FORBIDDEN = ['value', 'default', 'secret', 'token'] as const
const envItem = z.looseObject({
  ref: trimmed.regex(ENV_REF, 'ref 不合法（大写字母/数字/下划线，且不以数字开头）'),
  kind: z.enum(['secret', 'plain'], 'kind 只能是 secret / plain').default('secret'),
  required: z.preprocess(value => value !== false, z.boolean()),
  purpose: trimmed.min(1, 'purpose 不能为空（UI 要显示用途）'),
  consumers: z.preprocess(
    value => (Array.isArray(value) ? value.map(item => text(item)).filter(item => item !== '') : []),
    z.array(z.string()),
  ),
  docs: emptyAsUndefined(trimmed),
}).superRefine((value, ctx) => {
  for (const field of ENV_FORBIDDEN) {
    if (Object.hasOwn(value, field)) {
      ctx.addIssue({ code: 'custom', message: `不得包含 ${field} 字段：manifest 只声明变量名，不落盘任何值` })
    }
  }
}).transform(({ ref, kind, required, purpose, consumers, docs }) => ({
  ref, kind, required, purpose, consumers, ...(docs === undefined ? {} : { docs }),
}))

const healthItem = z.object({
  id: trimmed.regex(SKILL_NAME, 'health 的 id 不合法'),
  kind: z.enum(['files', 'command', 'env'], 'kind 只能是 files / command / env'),
  spec: z.record(z.string(), z.unknown()).default({}),
  soft: z.preprocess(value => value !== false, z.boolean()),
})

const researchItem = z.looseObject({
  url: z.string(),
  title: z.string().default(''),
  fetchedAt: z.string().optional(),
  note: z.string().optional(),
})

const manifestShape = z.object({
  schemaVersion: z.literal(PACK_SCHEMA_VERSION, `schemaVersion 必须是 ${PACK_SCHEMA_VERSION}`),
  id: trimmed.regex(PACK_ID, 'id 不合法（小写字母/数字/连字符，2–64 位）'),
  name: trimmed.min(1, 'name 不能为空').max(80, 'name 太长（≤80 字）'),
  description: trimmed.max(300, 'description 太长（≤300 字）').default(''),
  publisher: z.enum(['builtin', 'factory'], 'publisher 只能是 builtin / factory'),
  version: trimmed.superRefine((value, ctx) => {
    const problem = exactVersionProblem(value)
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: `version ${problem}` })
  }),
  platforms: z.array(z.enum(['desktop'], '不支持的 platform（只支持 desktop）'), 'platforms 不能为空（第一版只支持 desktop）')
    .min(1, 'platforms 不能为空（第一版只支持 desktop）'),
  hostBaseline: emptyAsUndefined(trimmed),
  preset: z.object({
    id: trimmed.regex(PRESET_ID, 'preset.id 不合法（小写字母/数字/连字符）'),
    name: trimmed.min(1, 'preset.name 不能为空'),
    description: trimmed.default(''),
    order: z.number().int('preset.order 必须是整数').default(200),
  }, 'preset 必须是对象（id/name/description/order）'),
  skillsDir: relPath('skillsDir').default('skills'),
  skills: z.array(skillItem, 'skills 必须是非空数组（至少一个技能）')
    .min(1, 'skills 必须是非空数组（至少一个技能）')
    .superRefine((items, ctx) => {
      const seen = new Set<string>()
      for (const skill of items) {
        if (seen.has(skill.name)) ctx.addIssue({ code: 'custom', message: `技能名重复：${skill.name}` })
        seen.add(skill.name)
      }
    }),
  cli: z.array(cliItem, 'cli 必须是数组').default([]),
  env: z.array(envItem, 'env 必须是数组').default([])
    .superRefine((items, ctx) => {
      const seen = new Set<string>()
      for (const item of items) {
        if (seen.has(item.ref)) ctx.addIssue({ code: 'custom', message: `env 变量名重复：${item.ref}` })
        seen.add(item.ref)
      }
    }),
  health: z.array(healthItem, 'health 必须是数组').default([])
    .superRefine((items, ctx) => {
      for (const [index, item] of items.entries()) {
        const label = `health[${index}]`
        if (item.kind === 'files') {
          const paths = Array.isArray(item.spec.paths) ? item.spec.paths : []
          if (paths.length === 0) ctx.addIssue({ code: 'custom', message: `${label}.spec.paths 不能为空` })
          for (const file of paths) {
            const problem = relativePathProblem(file)
            if (problem !== undefined) ctx.addIssue({ code: 'custom', message: `${label}.spec.paths 里的 ${problem}` })
          }
        } else if (item.kind === 'env') {
          const refs = Array.isArray(item.spec.refs) ? item.spec.refs : []
          if (refs.length === 0) ctx.addIssue({ code: 'custom', message: `${label}.spec.refs 不能为空` })
          for (const ref of refs) {
            if (!ENV_REF.test(text(ref))) ctx.addIssue({ code: 'custom', message: `${label}.spec.refs 里的变量名不合法` })
          }
        }
      }
    }),
  opening: trimmed.max(1000, 'opening 太长（≤1000 字）').optional().transform(value => (value === '' ? undefined : value)),
  research: z.array(researchItem).default([]).transform(items => items
    .filter(item => text(item.url) !== '')
    .map(item => ({
      url: text(item.url),
      title: text(item.title),
      ...(text(item.fetchedAt) === '' ? {} : { fetchedAt: text(item.fetchedAt) }),
      ...(text(item.note) === '' ? {} : { note: text(item.note) }),
    }))),
  createdAt: emptyAsUndefined(trimmed),
  updatedAt: emptyAsUndefined(trimmed),
})

/** 归一化后的能力包 manifest（`pack.json` 的唯一合法形状）。 */
export type PackManifest = z.infer<typeof manifestShape>
export type PackPreset = PackManifest['preset']
export type PackSkill = PackManifest['skills'][number]
export type PackCli = PackManifest['cli'][number]
export type PackCliInstall = PackCli['install']
export type PackEnvDecl = PackManifest['env'][number]
export type PackHealthDecl = PackManifest['health'][number]
export type PackResearch = PackManifest['research'][number]

/** 校验结果：成功带归一化 manifest，失败只带可读错误。 */
export type ManifestResult =
  | { ok: true; errors: string[]; manifest: PackManifest }
  | { ok: false; errors: string[] }

const issuePath = (path: readonly PropertyKey[]): string =>
  path.reduce<string>((acc, segment) => typeof segment === 'number'
    ? `${acc}[${segment}]`
    : (acc === '' ? String(segment) : `${acc}.${String(segment)}`), '')

const issueText = (issue: z.core.$ZodIssue): string =>
  issue.path.length === 0 ? issue.message : `${issuePath(issue.path)}：${issue.message}`

/**
 * 校验并归一化一个 manifest。**不读取磁盘**，纯函数（测试与生成器共用）。
 * @param raw - `pack.json` 解析后的对象（或工厂 draft 的 manifest 部分）。
 */
export function validateManifest(raw: unknown): ManifestResult {
  if (!isRecord(raw)) return { ok: false, errors: ['manifest 必须是对象'] }
  const parsed = manifestShape.safeParse(raw)
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map(issueText) }
  return { ok: true, errors: [], manifest: parsed.data }
}

/** 技能文件校验结果：成功带解析出的技能。 */
export type SkillMarkdownResult =
  | { ok: true; errors: string[]; skill: ParsedSkillMarkdown }
  | { ok: false; errors: string[] }

/** 校验一份技能文件：frontmatter 合法、name 与清单一致、description 非空。 */
export function validateSkillMarkdown(source: string, { file = 'SKILL.md', expectedName }: { file?: string; expectedName?: string } = {}): SkillMarkdownResult {
  try {
    const skill = parseSkillMarkdown(source, { file })
    if (expectedName !== undefined && skill.name !== expectedName) {
      return { ok: false, errors: [`${file}：frontmatter name 是「${skill.name}」，与清单里的「${expectedName}」不一致`] }
    }
    return { ok: true, errors: [], skill }
  } catch (error) {
    const message = error !== null && typeof error === 'object' && 'message' in error ? String((error as { message?: unknown }).message) : String(error)
    return { ok: false, errors: [`${file}：${message}`] }
  }
}

/** 从 manifest 生成健康检查的默认声明（没有 health 时补一份最小集）。 */
export function defaultHealth(manifest: PackManifest): PackHealthDecl[] {
  const health: PackHealthDecl[] = [
    { id: 'skills', kind: 'files', spec: { paths: manifest.skills.map(skill => `${manifest.skillsDir}/${skill.name}/SKILL.md`) }, soft: false },
  ]
  if (manifest.cli.length > 0) {
    health.push({ id: 'cli', kind: 'command', spec: { command: [...manifest.cli.map(item => `cli:${item.id}`), '--version'], expectExit: 0 }, soft: true })
  }
  if (manifest.env.length > 0) {
    health.push({ id: 'env', kind: 'env', spec: { refs: manifest.env.map(item => item.ref) }, soft: true })
  }
  return health
}

/** 包根下技能文件的相对路径（store / 生成器 / 健康检查共用一处拼法）。 */
export function skillRelPath(manifest: PackManifest, skillName: string): string {
  return `${manifest.skillsDir}/${skillName}/SKILL.md`
}

// 随包技能的统一注册器：一份清单 → 逐个读 `skills/<name>/SKILL.md` → 注册进**调用方 context 的作用域层**。
//
// 为什么是独立模块而不是 index.js 里的 apply：`ctx.skills.register()` 把技能登记进**调用方 context 的
// 作用域**（dsh-skill 的 SkillRegistry 分层：预设挂载的插件进该预设层，unscoped 插件进全局层）。
// 所以挂到哪个预设，技能就只对哪个预设的会话可见——`cordis.patch.yml` 里协调者挂默认全量，
// worker 用 `config.skills` 只取子集，不需要靠工具收窄去「遮」。
//
// 为什么运行时注册而不是 customSkillDirs 指目录：patch 里的 `!!js` 表达式在磁盘上求值，
// `createRequire(baseUrl)` 在 bundle 里会 MODULE_NOT_FOUND（test/config/config.test.js 锁了这条）。
// 运行时注册只需要 SKILL.md 文本，路径用 `import.meta.url` 解析，安装目录在哪都成立。
//
// 0.44.0 把单技能（原 skill-grill-me.js）与批量（原 src/skill-orch-guides.js）两个注册器合并：
// 两者 read/apply 逻辑重复，「分开注册、分开失败」用下面的逐项 try/catch 等价保留。现在
// **加一个随包技能 = 这里加一行 + skills/<name>/SKILL.md**，不再需要新模块、新导出、新补丁行。
//
// 失败形态：单项 SKILL.md 缺失/格式不合法时只 warn 并跳过该项——技能是增强项，不能因为它让预设挂载失败；
// 坏一个，其余照常注册（单文件失败不互相拖累）。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { packageRootUrl } from './package-root.ts'
import { parseSkillMarkdown } from './skill-markdown.ts'
import type { ParsedSkillMarkdown } from './skill-markdown.ts'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'dsh-orchestrator-skill-bundled'

/** 需要 skills 注册表服务（宿主 plane 提供，与 web-app 的预设开关无关）。 */
export const inject = ['skills']

/**
 * 随包技能清单（技能名 = `skills/<name>/SKILL.md` 的目录名）。
 *
 * 协调者预设挂默认全量；worker 预设用 `config.skills` 只取子集。顺序只影响注册顺序
 * （技能目录按名字排序，与这里无关）。
 */
export const BUNDLED_SKILL_NAMES = Object.freeze([
  'grill-me', 'orch-worktree', 'orch-task-chain', 'orch-parallel', 'dispatch-gates', 'approval-flow',
  'plan-protocol', 'karpathy-guidelines', 'refactor',
] as const)

/** 随包技能名联合类型（清单即真源，新增技能先加清单）。 */
export type BundledSkillName = (typeof BUNDLED_SKILL_NAMES)[number]

/** 注册器读出的技能（解析产物 + 文件路径，路径只用于诊断）。 */
export interface BundledSkill extends ParsedSkillMarkdown {
  path: string
}

/** `ctx.skills.register()` 的入参形状（只声明本模块用到的字段）。 */
export interface SkillRegistration {
  name: string
  description: string
  whenToUse?: string
  content: string
  source: 'bundled'
  path: string
}

/** 宿主 skills 注册表服务的最小结构化类型。 */
export interface SkillRegistryLike {
  register(skill: SkillRegistration): unknown
}

/** 预设作用域上下文（`inject: ['skills']` 已保证 `ctx.skills` 可用）。 */
export interface SkillBundledContext {
  logger?: { warn?: (message: string) => void }
  skills: SkillRegistryLike
}

/** 注册配置：`skills` 是可见性子集，`skillPaths` 供测试覆盖技能文件路径。 */
export interface SkillBundledConfig {
  skills?: readonly string[]
  skillPaths?: Record<string, string>
}

/** 错误信息取文本：保持原 `error?.message ?? error` 口径，对 unknown 收窄。 */
const reasonOf = (error: unknown): unknown => (
  error !== null && typeof error === 'object' && 'message' in error ? error.message : error
)

/** 技能文件位置（`files` 白名单里有 `skills/`；按包根解析，`src/` 与 `lib/src/` 产物同源）。 */
function skillUrl(skillName: string): URL {
  return new URL(`skills/${skillName}/SKILL.md`, packageRootUrl())
}

/**
 * 读并解析一个随包技能。
 * @param skillName - 技能名（也是目录名）
 * @param file - 覆盖技能文件路径（测试用）
 */
export function readBundledSkill(skillName: string, file: string = fileURLToPath(skillUrl(skillName))): BundledSkill {
  const skill = parseSkillMarkdown(readFileSync(file, 'utf8'), { file })
  if (skill.name !== skillName) {
    throw new Error(`${file}：frontmatter name 是「${skill.name}」，应为「${skillName}」`)
  }
  return { ...skill, path: file }
}

/**
 * 注册随包技能（预设作用域）。
 *
 * @param ctx - 预设作用域上下文（`inject: ['skills']` 已保证 `ctx.skills` 可用）
 * @param config - `skills`：只注册这份子集（缺省 = `BUNDLED_SKILL_NAMES` 全量）；
 *   `skillPaths`：测试可覆盖技能文件路径
 * @returns 注册/失败清单（测试与诊断用）
 */
export function apply(ctx: SkillBundledContext, config: SkillBundledConfig = {}): { registered: string[], failed: string[] } {
  const warn = (message: string): void => { ctx.logger?.warn?.(`dsh-orchestrator: ${message}`) }
  const names: readonly string[] = Array.isArray(config?.skills) && config.skills.length > 0 ? config.skills : BUNDLED_SKILL_NAMES
  const overrides: Record<string, string> = config?.skillPaths ?? {}
  const registered: string[] = []
  const failed: string[] = []
  for (const skillName of names) {
    let skill: BundledSkill
    try {
      const override = overrides[skillName]
      skill = readBundledSkill(skillName, typeof override === 'string' && override !== '' ? override : undefined)
    } catch (error) {
      failed.push(skillName)
      warn(`${skillName} 技能加载失败（预设照常可用，只是没有该技能）：${reasonOf(error)}`)
      continue
    }
    try {
      // source: 'bundled' = 随包发的只读技能；provider 省略 → 注册表内置的 runtime provider。
      // path 只用于诊断（技能目录渲染不会把正文塞进系统提示，正文由 skill({name}) 按需加载）。
      ctx.skills.register({
        name: skill.name,
        description: skill.description,
        ...skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse },
        content: skill.content,
        source: 'bundled',
        path: skill.path,
      })
      registered.push(skill.name)
    } catch (error) {
      failed.push(skillName)
      warn(`${skillName} 技能注册失败（预设照常可用）：${reasonOf(error)}`)
    }
  }
  return { registered, failed }
}

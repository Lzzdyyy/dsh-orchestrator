// 随包技能 SKILL.md 的最小解析器：取 YAML frontmatter 的 name / description / whenToUse，正文作为技能内容。
//
// 为什么单独成文件：注册器（`src/skill-bundled.js`）与能力包清单（`src/pack/manifest.js`）都要解析
// skill Markdown，解析规则必须只有一份——两处各写一遍就会对「什么算合规技能」给出不同答案。
//
// 只认顶层标量（`key: value`），够本插件自己的技能用；复杂 YAML（嵌套对象、数组、块标量）不解析，
// 也不该出现在我们自己的技能文件里——有复杂需求时改用 `skill-filesystem` 的 provider 解析。

/** 平台技能名语法（与 @deepseek-ai/dsh-skill 的 SKILL_NAME 同形）。 */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 解析一份 SKILL.md：取 YAML frontmatter 的 name / description / whenToUse，正文作为技能内容。
 * @param {string} text - SKILL.md 原文
 * @param {{ file?: string }} [options] - 报错信息里展示的文件名
 * @returns {{ name: string, description: string, whenToUse?: string, content: string }}
 */
export function parseSkillMarkdown(text, options = {}) {
  const label = options.file ?? 'SKILL.md'
  if (typeof text !== 'string') throw new Error(`${label}：内容不是字符串`)
  const source = text.replaceAll('\r\n', '\n')
  if (!source.startsWith('---\n')) throw new Error(`${label}：缺少 YAML frontmatter（首行必须是 ---）`)
  const end = source.indexOf('\n---\n', 3)
  if (end === -1) throw new Error(`${label}：frontmatter 没有结束的 ---`)
  const front = source.slice(4, end)
  const content = source.slice(end + 5).replace(/^\n+/, '').trimEnd()
  if (content === '') throw new Error(`${label}：frontmatter 之后没有正文`)

  const meta = {}
  for (const line of front.split('\n')) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    // 只支持顶层标量：缩进行（嵌套对象/数组）与块标量一律报错，别把子键悄悄读成顶层键。
    if (/^\s/.test(line)) throw new Error(`${label}：不支持嵌套/缩进的 frontmatter（只认顶层 key: value）：「${line.trim()}」`)
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim())
    if (match === null) throw new Error(`${label}：无法解析 frontmatter 行「${line.trim()}」（只支持顶层 key: value）`)
    const [, key, rawValue] = match
    const value = stripQuotes(rawValue.trim())
    if (value !== '') meta[key] = value
  }

  const skillName = meta.name
  const description = meta.description
  if (typeof skillName !== 'string' || skillName === '') throw new Error(`${label}：frontmatter 缺少 name`)
  if (!SKILL_NAME.test(skillName)) throw new Error(`${label}：name「${skillName}」不是 kebab-case（小写字母/数字/连字符）`)
  if (typeof description !== 'string' || description === '') throw new Error(`${label}：frontmatter 缺少 description`)
  return {
    name: skillName,
    description,
    ...typeof meta.whenToUse === 'string' ? { whenToUse: meta.whenToUse } : {},
    content,
  }
}

/** 去掉 YAML 单/双引号（只在首尾成对时）。 */
function stripQuotes(value) {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1)
  }
  return value
}

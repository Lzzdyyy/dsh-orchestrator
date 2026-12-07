// 计划结构门禁（阶段 1）：只校验最终计划正文的小节结构，不判断分析质量。
//
// 适用面：**计划角色**（brief.role.id === 'plan'）创建的计划任务。计划角色一定带着
// plan:policy 的计划模式提示（3–5 小节口径）；其他角色 / 旧任务 / 直接写台账的调用方
// 保持自由正文，既有调用方行为不变。
//
// 这里只做两件事：
//   1. `planStructureOf(content)`：从 Markdown 标题里识别必需小节（纯函数）；
//   2. `validatePlanFile(path)`：批准前重新读落盘文件复核（防止 plan_save 之后被改坏）。
// 分析是否正确、证据是否充分不在这里判断——那是独立复核与用户批准的事。
import { existsSync, readFileSync } from 'node:fs'
import {
  PLAN_EVIDENCE_NAME, PLAN_OPTIONAL_SECTIONS, PLAN_REQUIRED_SECTIONS, planMissingSectionsText,
} from './copy.js'
import { isPlanTask } from './plan-mode.js'

const ALL_SECTIONS = [...PLAN_REQUIRED_SECTIONS, ...PLAN_OPTIONAL_SECTIONS]
const VERIFIED_MARKER = /\[verified\]/i

/** 标题归一：去掉 `1. ` / `一、` 编号、强调符号与结尾冒号，只留可比较的名字。 */
const headingOf = line => {
  const match = /^\s{0,3}#{1,2}\s+(.*?)\s*#*\s*$/.exec(line)
  if (match === null) return ''
  return match[1]
    .replace(/^\s*(?:\d+[.、)]|\d+\s+|[一二三四五六七八九十]+[、.)])\s*/, '')
    .replace(/[*_`~]/g, '')
    .replace(/[：:]\s*$/, '')
    .trim()
}

/**
 * 识别计划正文里的必需 / 可选小节。
 *
 * 只认一二级标题（一句话标题与正文小标题），`###` 以下不算小节；标题名以规范名开头即可
 * （如「关键改动：删除第二份判据」「验证与门禁」）。未识别的小节不参与判定，避免把
 * 计划里的普通分组误判成违规。
 *
 * @param {string} content 计划正文
 * @returns {{ok: boolean, sections: string[], missing: string[]}}
 */
export function planStructureOf(content) {
  const sections = []
  for (const line of String(content ?? '').split(/\r?\n/)) {
    const heading = headingOf(line)
    if (heading === '') continue
    const section = ALL_SECTIONS.find(name => heading === name || heading.startsWith(name))
    if (section !== undefined && !sections.includes(section)) sections.push(section)
  }
  const missing = PLAN_REQUIRED_SECTIONS.filter(name => !sections.includes(name))
  return { ok: missing.length === 0, sections, missing }
}

const roleIdOf = task => {
  const role = task?.brief?.role
  if (typeof role === 'string') return role.trim()
  return typeof role?.id === 'string' ? role.id.trim() : ''
}

/** 只有计划角色的计划任务走结构门禁；其余任务保持既有自由正文。 */
export const requiresPlanStructure = task =>
  isPlanTask(task) === true && roleIdOf(task) === 'plan'

/** 计划含 [verified] 证据时，必须同时有可用的证据产物。 */
export const planNeedsEvidence = content => VERIFIED_MARKER.test(String(content ?? ''))

/**
 * 可用的证据产物：固定名 `plan-evidence`，且文件此刻真实存在。
 * 不只看台账里的 `exists` 标记——批准距离 artifact_save 可能已经很久，文件可能已被删。
 */
export const planEvidenceOf = task => {
  const items = Array.isArray(task?.artifacts) ? task.artifacts : []
  return items.find(item => item?.label === PLAN_EVIDENCE_NAME
    && typeof item.path === 'string' && item.path !== '' && existsSync(item.path))
}

/**
 * 批准前复核落盘文件：文件缺失 / 不可读 / 结构不合规都返回 `ok:false`。
 * 计划文档由 plan_save 写入；这里重读是为了防「落盘后文件被改坏」，不信任缓存。
 */
export function validatePlanFile(path) {
  if (typeof path !== 'string' || path.trim() === '') {
    return { ok: false, sections: [], missing: [], reason: '计划文档路径为空' }
  }
  let content
  try {
    content = readFileSync(path, 'utf8')
  } catch {
    return { ok: false, sections: [], missing: [], reason: '计划文档不存在或不可读' }
  }
  return { ...planStructureOf(content), content }
}

/** 拒绝文案里的「问题」短语（plan_save 的缺项与批准前复核的错误共用）。 */
export const planStructureProblem = result => (Array.isArray(result?.missing) && result.missing.length > 0
  ? planMissingSectionsText(result.missing)
  : (typeof result?.reason === 'string' && result.reason !== '' ? result.reason : '正文不符合结构口径'))

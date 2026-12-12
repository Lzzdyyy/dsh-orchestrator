// 文档预算与一致性断言（P1-D，P2-6 收紧预算并加首屏结构；0.32.x 参考表下沉 docs/）。
//
// 为什么需要它：P1 把文档砍掉一半以后，「再加一篇 / 再抄一张表」没有任何阻力，
// 半年后又会回到 3,000 行；参考表也曾一直靠人工同步（已经漂移过：漏了 3 个 preferences* 键）。
// 这里把四件事变成 CI 断言：
//   1. README + 顶层 docs/*.md 总行数 ≤ DOC_LINE_BUDGET（超了直接说改哪篇）；
//   2. README 首屏（前 60 行）必须能「3 分钟看懂 + 跑通」，并清掉已删除的配置键；
//   3. 参考表（docs/CONFIG.md 的配置表、docs/TOOLS.md 的工具表）与代码逐项一致；
//      README 只列常用项，但列出的键必须是真键，且必须链到这两份参考；
//   4. package.json.files 里的 docs 都存在，文档内相对链接（含锚点）都可达。
//
// 口径：预算只算 README.md + docs/ 顶层 *.md。docs/superpowers/（历史计划/规格）与
// docs/probes/（探针脚本与说明）是维护档案，不进预算——它们只增不改，收进去等于逼人删证据。
//
// 用法：`node scripts/check-docs.ts`（有问题退出码 1）；`pnpm run check:docs`（pretest 会跑）。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'

import { ROOT, isMainScript, readPackageJsonSync } from './lib.ts'
import { loadConfig } from '../packages/surfaces-host/src/config.ts'
import { createTools } from '../packages/surfaces-tools/src/tools.ts'
// P2-3 交接契约 v1：文档里的字段表 / 事件名必须与代码同源（防止「发布即契约」的字段漂移）。
import { HANDOFF_EVENT, HANDOFF_FIELDS } from '../packages/runtime-agents/src/handoff.ts'

/**
 * 文档总行数预算（P2-6 从 2,250 收到 1,800；减码重构收尾再收到 1,550）。
 *
 * 为什么再收：1,800 是「用户要看的 + 维护者必须查的」真实体量；减码重构收尾删掉
 * 重复段落、过期重构流水与过时说明后，实际基线降到 1,550。再多就该先删重复或下沉到 docs/superpowers/。
 *
 * 2026-12-11：1830 → 1550（减码重构收尾，基线见 docs/testing.md §3.3）。
 */
const DOC_LINE_BUDGET = 1550

/** README 首屏（前 60 行）必须能独立回答「这是什么、能不能装、怎么跑通」。 */
const README_FIRST_SCREEN_LINES = 60

/** 文档行数统计项。 */
export interface DocLineCount {
  file: string
  lines: number
}

/** 参与预算的文件：README.md + docs 顶层 *.md（按文件名排序，输出稳定）。 */
function budgetFiles(root: string = ROOT): string[] {
  const docs = readdirSync(join(root, 'docs'))
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(name => `docs/${name}`)
  return ['README.md', ...docs]
}

/** 行数口径与 `wc -l` 对齐：末尾无换行也算最后一行。 */
function lineCount(text: string): number {
  if (text === '') return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** 取某个 `## 标题` 小节正文（到下一个同级或更高级标题为止）。 */
function sectionOf(markdown: string, title: string): string {
  const lines = markdown.split('\n')
  const start = lines.findIndex(line => new RegExp(`^##\\s+${title}\\s*$`).test(line))
  if (start === -1) return ''
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line !== undefined && /^##\s+/.test(line)) { end = index; break }
  }
  return lines.slice(start + 1, end).join('\n')
}

/** 取某个 `### 标题` 小节正文（到下一个同级或更高级标题为止）。 */
function subsectionOf(markdown: string, title: string): string {
  const lines = markdown.split('\n')
  const start = lines.findIndex(line => new RegExp(`^###\\s+${title}\\s*$`).test(line))
  if (start === -1) return ''
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line !== undefined && /^#{1,3}\s+/.test(line)) { end = index; break }
  }
  return lines.slice(start + 1, end).join('\n')
}

/** 配置表里的键（表格第一列的反引号标识符）：配置参考文档与 README 的「常用项」都按这条解析。 */
function configKeysOf(markdown: string): string[] {
  const section = sectionOf(markdown, '配置')
  return [...section.matchAll(/^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|/gm)].map(match => match[1] ?? '')
}

/** 工具清单里的工具名（只看「协调者 / 子任务」两张表；后面的迁移映射表是旧名，不算工具面）。 */
export function toolNamesOf(markdown: string): string[] {
  const section = sectionOf(markdown, '工具清单').split('\n### ')[0] ?? ''
  return [...section.matchAll(/^\|\s*`([a-z][a-z0-9_]*)`\s*\|/gm)].map(match => match[1] ?? '')
}

function codeConfigKeys(): string[] {
  return Object.keys(loadConfig({}))
}

function codeToolNames(): string[] {
  // 与生产同源：createTools 只需要 config 就能列出 schema（工具执行才用 db/dispatcher）。
  return createTools({ db: {} as DatabaseSync, config: loadConfig({}) }).map(tool => tool.name)
}

/** GitHub 风格锚点：小写、去标点、空格转连字符（CJK 保留）。 */
function slugOf(heading: string): string {
  return heading
    .replace(/^#+\s*/, '')
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
}

/** 文件里所有可用锚点（`## 标题` 的 slug）。 */
function anchorsOf(markdown: string): Set<string> {
  return new Set(markdown.split('\n').filter(line => /^#{1,6}\s+/.test(line)).map(slugOf))
}

/** 文档里的一个相对链接。 */
export interface RelativeLink {
  target: string
  line: number
}

/** 收集相对链接（跳过 http(s)/mailto/协议链接与纯代码块外的东西——这里只做粗粒度扫描）。 */
function relativeLinks(markdown: string): RelativeLink[] {
  const links: RelativeLink[] = []
  markdown.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1] ?? ''
      if (/^(?:https?:|mailto:|tel:|data:|#)/.test(target)) {
        if (target.startsWith('#')) links.push({ target, line: index + 1 })
        continue
      }
      if (/^[a-z]+:/i.test(target)) continue
      links.push({ target, line: index + 1 })
    }
  })
  return links
}

/** 文档检查结果。 */
export interface DocProblems {
  problems: string[]
  total: number
  counts: DocLineCount[]
}

/** 主流程：返回问题清单（空数组 = 通过）。 */
function collectProblems(root: string = ROOT): DocProblems {
  const problems: string[] = []
  const read = (file: string): string => readFileSync(join(root, file), 'utf8')

  // —— 1. 行数预算 ——
  const files = budgetFiles(root)
  const counts = files.map(file => ({ file, lines: lineCount(read(file)) }))
  const total = counts.reduce((sum, item) => sum + item.lines, 0)
  if (total > DOC_LINE_BUDGET) {
    const over = total - DOC_LINE_BUDGET
    const heaviest = [...counts].sort((a, b) => b.lines - a.lines).slice(0, 4)
      .map(item => `${item.file}（${item.lines} 行）`).join('、')
    problems.push(
      `文档总行数 ${total} 超过预算 ${DOC_LINE_BUDGET}（多 ${over} 行）——先删/并重复段，再把维护细节下沉到 docs/superpowers/，别抬预算；`
      + `最大的几篇：${heaviest}`,
    )
  }

  // —— 1.5 README 首屏结构（P2-6） ——
  // 首屏曾长期是「安装手册」：npm 首页前三屏都在讲怎么装，「这是什么、怎么跑通」要翻到最后。
  // 四要素都必须在首屏，防止它慢慢长回原样；已删除的配置键也不许在 README 里教。
  const firstScreen = read('README.md').split('\n').slice(0, README_FIRST_SCREEN_LINES).join('\n')
  const firstScreenChecks: Array<[string, RegExp]> = [
    ['一句话定位', /一句话定位/],
    ['兼容基线（点名 rc.5）', /兼容基线[\s\S]{0,80}rc\.5/],
    ['带版本号的安装命令', /@wjj865-code\/dsh-orchestrator@\d+\.\d+\.\d+/],
    ['demo 入口（三分钟看懂 / 跑通）', /三分钟(?:看懂|跑通)/],
  ]
  for (const [label, pattern] of firstScreenChecks) {
    if (!pattern.test(firstScreen)) {
      problems.push(`README 首屏（前 ${README_FIRST_SCREEN_LINES} 行）缺少${label}：首屏要能 3 分钟看懂 + 跑通，维护细节下沉到 docs/`)
    }
  }

  // —— 2. 参考表（docs/CONFIG.md、docs/TOOLS.md）与代码一致；README 只列常用项 ——
  // README 是用户上手指南：完整配置表与工具清单在 docs/ 里维护，这里断言「参考表 == 代码」，
  // 再断言 README 列的常用项都是真键、且两份参考都有链接（否则用户找不到完整版）。
  const readme = read('README.md')
  const configDoc = read('docs/CONFIG.md')
  const toolsDoc = read('docs/TOOLS.md')
  const tableKeys = configKeysOf(configDoc)
  const configKeys = codeConfigKeys()
  const missingConfig = configKeys.filter(key => !tableKeys.includes(key))
  const extraConfig = tableKeys.filter(key => !configKeys.includes(key))
  if (missingConfig.length > 0) {
    problems.push(`docs/CONFIG.md 配置表缺少 ${missingConfig.length} 个键：${missingConfig.join('、')}（loadConfig({}) 有 ${configKeys.length} 个）`)
  }
  if (extraConfig.length > 0) {
    problems.push(`docs/CONFIG.md 配置表多出 ${extraConfig.length} 个不存在的键：${extraConfig.join('、')}（要么删行，要么加进 src/config.ts）`)
  }
  const dupConfig = tableKeys.filter((key, index) => tableKeys.indexOf(key) !== index)
  if (dupConfig.length > 0) problems.push(`docs/CONFIG.md 配置表重复行：${[...new Set(dupConfig)].join('、')}`)

  const readmeKeys = configKeysOf(readme)
  if (readmeKeys.length === 0) problems.push('README 的「配置」一节没有常用项表：至少列出用户最常改的几项并链接 docs/CONFIG.md')
  const phantomKeys = readmeKeys.filter(key => !configKeys.includes(key))
  if (phantomKeys.length > 0) problems.push(`README 常用配置表出现不存在的键：${phantomKeys.join('、')}（完整表在 docs/CONFIG.md，这里只能列真键）`)
  if (!/\[[^\]]*\]\(docs\/CONFIG\.md/.test(readme)) problems.push('README 缺少 docs/CONFIG.md 链接：完整配置表下沉后必须给入口')

  const tableTools = toolNamesOf(toolsDoc)
  const toolNames = codeToolNames()
  const missingTools = toolNames.filter(name => !tableTools.includes(name))
  const extraTools = tableTools.filter(name => !toolNames.includes(name))
  if (missingTools.length > 0) problems.push(`docs/TOOLS.md 工具表缺少：${missingTools.join('、')}（createTools() 有 ${toolNames.length} 个）`)
  if (extraTools.length > 0) problems.push(`docs/TOOLS.md 工具表多出：${extraTools.join('、')}（代码里没有这些工具）`)
  if (!/\[[^\]]*\]\(docs\/TOOLS\.md/.test(readme)) problems.push('README 缺少 docs/TOOLS.md 链接：工具清单下沉后必须给入口')

  // README 不教已删除的配置键：`keepAlive*` 四键 P2-2 起失效，迁移只在 CHANGELOG / LIMITATIONS 里讲。
  // 反例是「排障表里顺手写一句旧键名」——用户照着改也改不回来，只会以为还能用。
  if (/keepAlive/.test(readme)) {
    problems.push('README 仍出现已删除的 keepAlive 配置键：迁移说明放 CHANGELOG / LIMITATIONS，README 不教失效配置')
  }

  // —— 3. package.json.files 里的 docs 都在 ——
  const pkg = readPackageJsonSync(root)
  for (const file of pkg !== undefined && Array.isArray(pkg.files) ? pkg.files : []) {
    if (!file.startsWith('docs/')) continue
    if (file.includes('*')) continue
    if (!existsSync(join(root, file))) problems.push(`package.json.files 指向不存在的文档：${file}（发出去就是 404）`)
  }

  // —— 4. 交接契约 v1 的字段表 / 事件名与代码同源（P2-3） ——
  // 字段名一旦发布就是对外承诺：只允许「代码加字段同时改文档」，不允许文档自己长字段。
  const architecture = read('docs/ARCHITECTURE.md')
  const documentedFields = [...subsectionOf(architecture, '契约字段')
    .matchAll(/^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|/gm)].map(match => match[1] ?? '')
  const missingFields = HANDOFF_FIELDS.filter(name => !documentedFields.includes(name))
  const extraFields = documentedFields.filter(name => !HANDOFF_FIELDS.includes(name))
  if (documentedFields.length === 0) {
    problems.push('docs/ARCHITECTURE.md 缺少「### 契约字段」小节：交接契约 v1 的字段表是唯一真源，不能只写在代码里')
  }
  if (missingFields.length > 0) {
    problems.push(`docs/ARCHITECTURE.md 交接契约字段表缺少：${missingFields.join('、')}（src/handoff.ts 的 HANDOFF_FIELDS 有 ${HANDOFF_FIELDS.length} 个）`)
  }
  if (extraFields.length > 0) {
    problems.push(`docs/ARCHITECTURE.md 交接契约字段表多出：${extraFields.join('、')}（代码里没有这些字段）`)
  }
  for (const event of Object.values(HANDOFF_EVENT)) {
    if (!architecture.includes(event)) problems.push(`docs/ARCHITECTURE.md 缺少交接事件名 ${event}（src/handoff.ts 的 HANDOFF_EVENT 有它）`)
  }

  // —— 5. 相对链接与锚点可达 ——
  for (const file of files) {
    const text = read(file)
    for (const link of relativeLinks(text)) {
      const [rawPath = '', ...rest] = link.target.split('#')
      const anchor = rest.join('#')
      const targetFile = rawPath === '' ? file : resolve(dirname(join(root, file)), rawPath)
      if (!existsSync(targetFile)) {
        problems.push(`${file}:${link.line} 链接指向不存在的文件：${link.target}`)
        continue
      }
      if (anchor === '' || !targetFile.endsWith('.md')) continue
      const anchors = anchorsOf(readFileSync(targetFile, 'utf8'))
      if (!anchors.has(anchor)) {
        problems.push(`${file}:${link.line} 锚点在目标文档里不存在：${link.target}（检查标题是否改过）`)
      }
    }
  }

  return { problems, total, counts }
}

function main(): void {
  const { problems, total, counts } = collectProblems(ROOT)
  const detail = counts.map(item => `${item.file}=${item.lines}`).join('，')
  if (problems.length > 0) {
    console.error(`文档检查未通过（${problems.length} 处）：`)
    for (const problem of problems) console.error(`- ${problem}`)
    console.error(`\n当前行数：${total} / 预算 ${DOC_LINE_BUDGET}｜${detail}`)
    process.exitCode = 1
    return
  }
  console.log(`文档检查通过：总行数 ${total} / 预算 ${DOC_LINE_BUDGET}；配置参考 ${codeConfigKeys().length} 键、工具参考 ${codeToolNames().length} 个、README 常用项与入口齐全、包内文档与内链均可达。`)
}

if (isMainScript('check-docs.ts')) main()

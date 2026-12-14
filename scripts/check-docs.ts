// 文档预算与可达性断言（v1 收敛后只保留与代码无耦合的结构检查）。
//
// 为什么需要它：文档砍掉一半以后，「再加一篇」没有任何阻力，半年后又会回到 3,000 行。
// 这里把三件事变成 CI 断言：
//   1. README + 顶层 docs/*.md 总行数 ≤ DOC_LINE_BUDGET（超了直接说改哪篇）；
//   2. README 首屏（前 60 行）必须能「3 分钟看懂 + 跑通」；
//   3. package.json.files 里的 docs 都存在，文档内相对链接（含锚点）都可达。
//
// 口径：预算只算 README.md + docs/ 顶层 *.md。docs/superpowers/（历史计划/规格）与
// docs/probes/（探针脚本与说明）是维护档案，不进预算——它们只增不改，收进去等于逼人删证据。
//
// 用法：`node scripts/check-docs.ts`（有问题退出码 1）；`pnpm run check:docs`（pretest 会跑）。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { ROOT, isMainScript, readPackageJsonSync } from './lib.ts'

/**
 * 文档总行数预算：README.md + docs 顶层 *.md 的唯一上限。
 *
 * 历史：P2-6 从 2,250 收到 1,800；减码重构收尾收到 1,550。
 * 2026-12-14：预算定为 1,200，并删掉 check-metrics 里「文档行只降不升」的棘轮——
 * 那条实际卡在 759 行，正常补文档都要先删行。文档预算只留这一处；代码行棘轮仍在 check-metrics。
 */
const DOC_LINE_BUDGET = 1200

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

/** 只检查首个章节前有没有介绍正文，不规定标签或句式。 */
function hasIntroduction(firstScreen: string): boolean {
  let fence = ''
  for (const line of firstScreen.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split('\n')) {
    const body = line.trim().replace(/^>\s*/, '')
    if (fence) {
      if (body.startsWith(fence)) fence = ''
      continue
    }
    if (body.startsWith('```') || body.startsWith('~~~')) {
      fence = body.slice(0, 3)
      continue
    }
    if (/^#{2,6}\s/.test(body)) break
    if (/^(?:#\s|[-*+]\s|\d+\.\s|\||<)/.test(body)) continue
    const prose = body
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`]/g, '').trim()
    if (/\p{L}/u.test(prose) && !/[:：]$/.test(prose)) return true
  }
  return false
}

/** 主流程：返回问题清单（空数组 = 通过）。 */
export function collectProblems(root: string = ROOT): DocProblems {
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
  if (!hasIntroduction(firstScreen)) {
    problems.push(`README 首屏（前 ${README_FIRST_SCREEN_LINES} 行）缺少开头简介：请在首个章节前简要说明插件能做什么。`)
  }
  const firstScreenChecks: Array<[string, RegExp]> = [
    ['兼容基线（点名 rc.5）', /兼容基线[\s\S]{0,80}rc\.5/],
    ['带版本号的安装命令', /@wjj865-code\/dsh-orchestrator@\d+\.\d+\.\d+/],
    ['demo 入口（三分钟看懂 / 跑通）', /三分钟(?:看懂|跑通)/],
  ]
  for (const [label, pattern] of firstScreenChecks) {
    if (!pattern.test(firstScreen)) {
      problems.push(`README 首屏（前 ${README_FIRST_SCREEN_LINES} 行）缺少${label}：首屏要能 3 分钟看懂 + 跑通，维护细节下沉到 docs/`)
    }
  }

  // —— 2. package.json.files 里的 docs 都在 ——
  const pkg = readPackageJsonSync(root)
  for (const file of pkg !== undefined && Array.isArray(pkg.files) ? pkg.files : []) {
    if (!file.startsWith('docs/')) continue
    if (file.includes('*')) continue
    if (!existsSync(join(root, file))) problems.push(`package.json.files 指向不存在的文档：${file}（发出去就是 404）`)
  }

  // —— 3. 相对链接与锚点可达 ——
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
  console.log(`文档检查通过：总行数 ${total} / 预算 ${DOC_LINE_BUDGET}；README 首屏齐全、包内文档与内链均可达。`)
}

if (isMainScript('check-docs.ts')) main()

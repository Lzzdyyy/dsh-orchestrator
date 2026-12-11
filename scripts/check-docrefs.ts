// 文档源码路径门禁：当前态文档里的 `.js`/`.mjs` 引用必须真实存在。
//
// 为什么 check-docs 不够：它只查 package.json.files 里点名的 docs 与相对链接，
// 正文内联路径（`src/foo.js`、`test/x.test.js`、`scripts/x.mjs`）完全在盲区。
//
// 规则：
//   - 扫描 README.md、AGENTS.md 与 docs/**/*.md（docs/superpowers/** 是带日期的历史档案，跳过）；
//   - 反引号路径、markdown 链接、裸 `src/...js` 都算引用；
//   - `dist/`、`lib/` 是构建产物，不要求当前存在；
//   - 历史叙述用固定段落标记豁免（不做整文件豁免）：
//       <!-- docrefs:history:start -->
//       ...
//       <!-- docrefs:history:end -->
//   - `src/**/*.ts` 注释里的 `.js` 提及只报告（`--comments`），不阻塞；P0 用它做注释盘点。
//
// 用法：node scripts/check-docrefs.ts [--json] [--comments]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { ROOT, isMainModule } from './lib.ts'

interface RefFailure {
  doc: string
  line: number
  ref: string
  tried: string[]
}

const HISTORY_START = /<!--\s*docrefs:history:start\s*-->/
const HISTORY_END = /<!--\s*docrefs:history:end\s*-->/
const GENERATED_PREFIXES = ['dist/', 'lib/'] as const

function walkMarkdown(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'superpowers' || entry.isSymbolicLink()) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walkMarkdown(path, out)
    else if (entry.name.endsWith('.md')) out.push(path)
  }
}

function markdownFiles(): string[] {
  const docs: string[] = []
  walkMarkdown(join(ROOT, 'docs'), docs)
  const files = ['README.md', 'AGENTS.md', ...docs.map(path => path.slice(ROOT.length).replaceAll('\\', '/'))]
  return [...new Set(files)].sort()
}

function cleanRef(raw: string): string | null {
  let ref = raw.trim()
  if (ref.startsWith('<') && ref.endsWith('>')) ref = ref.slice(1, -1)
  ref = ref.split('#')[0] ?? ''
  ref = ref.split('?')[0] ?? ''
  ref = ref.replace(/:\d+(?:[-/]\d+)*$/, '')
  if (ref === '' || ref.includes('*') || ref.includes('://') || ref.startsWith('node:') || ref.includes('${')) return null
  // 路由/绝对路径（`/plugins/<id>/client.js`）与外部包（含省略号）不是仓库文件。
  if (ref.startsWith('/') || ref.startsWith('@') || ref.startsWith('...') || ref.includes('node_modules/')) return null
  return ref
}

function refsInLine(line: string): string[] {
  const refs = new Set<string>()
  for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const raw = match[1] ?? ''
    if (/\.(?:js|mjs)(?:[#?:]|$)/.test(raw)) {
      const ref = cleanRef(raw)
      if (ref !== null) refs.add(ref)
    }
  }
  for (const code of line.matchAll(/`([^`\n]+)`/g)) {
    const text = code[1] ?? ''
    // 通配路径（`reports/*/harness/cdp.mjs`）里的片段不是可解析引用。
    if (text.includes('*')) continue
    for (const match of text.matchAll(/[\w./@-]+\.(?:js|mjs)\b/g)) {
      const ref = cleanRef(match[0])
      if (ref !== null) refs.add(ref)
    }
  }
  return [...refs]
}

function candidates(doc: string, ref: string): string[] {
  const docDir = posix.dirname(doc)
  const list = [posix.normalize(ref), posix.normalize(posix.join(docDir, ref))]
  return [...new Set(list.map(item => item.replace(/^\.\//, '')))]
}

function findDeadRefs(): RefFailure[] {
  const failures: RefFailure[] = []
  for (const doc of markdownFiles()) {
    const text = readFileSync(join(ROOT, doc), 'utf8')
    let inHistory = false
    let historyStart = 0
    text.split('\n').forEach((line, index) => {
      const hasStart = HISTORY_START.test(line)
      const hasEnd = HISTORY_END.test(line)
      // 同一行的内联标记只豁免这一行，不改变后续行的历史状态。
      if (hasStart && hasEnd) return
      if (hasStart) {
        inHistory = true
        historyStart = index + 1
        return
      }
      if (hasEnd) {
        inHistory = false
        return
      }
      if (inHistory) return
      for (const ref of refsInLine(line)) {
        if (GENERATED_PREFIXES.some(prefix => ref.startsWith(prefix))) continue
        const tried = candidates(doc, ref)
        if (tried.some(path => existsSync(join(ROOT, path)))) continue
        failures.push({ doc, line: index + 1, ref, tried })
      }
    })
    // 未闭合的历史段不得静默豁免文件剩余部分。
    if (inHistory) {
      failures.push({ doc, line: historyStart, ref: 'docrefs:history:start', tried: ['缺少 docrefs:history:end'] })
    }
  }
  return failures
}

/** 源码注释里的 `.js`/`.mjs` 提及：只报告，用于 P0 注释盘点。 */
function commentRefs(): Array<{ file: string; line: number; ref: string }> {
  const out: Array<{ file: string; line: number; ref: string }> = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.ts')) {
        const rel = path.slice(ROOT.length).replaceAll('\\', '/')
        readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
          const trimmed = line.trim()
          if (!trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')) return
          for (const match of line.matchAll(/[\w./@-]+\.(?:js|mjs)\b/g)) {
            out.push({ file: rel, line: index + 1, ref: match[0] })
          }
        })
      }
    }
  }
  walk(join(ROOT, 'src'))
  return out
}

function main(): void {
  const args = new Set(process.argv.slice(2))
  if (args.has('--comments')) {
    const refs = commentRefs()
    for (const item of refs) console.log(`${item.file}:${item.line} ${item.ref}`)
    console.log(`check-docrefs: src 注释提及 ${refs.length} 处（只报告，不阻塞）`)
    return
  }
  const failures = findDeadRefs()
  if (args.has('--json')) {
    console.log(JSON.stringify(failures, null, 2))
  } else if (failures.length > 0) {
    console.error(`check-docrefs: ${failures.length} 处失效路径：`)
    for (const failure of failures) {
      console.error(`  - ${failure.doc}:${failure.line} \`${failure.ref}\`（试过：${failure.tried.join('、')}）`)
    }
  } else {
    console.log(`check-docrefs: ${markdownFiles().length} 篇当前态文档无失效 .js/.mjs 路径`)
  }
  if (failures.length > 0) process.exitCode = 1
}

if (isMainModule(import.meta.url)) main()

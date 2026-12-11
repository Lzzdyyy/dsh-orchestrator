// P0 度量冻结：把重构目标变成可复跑的 AST/行数口径，而不是手写估计。
//
// 口径（与 .omc/plans/refactor-monorepo-first.md 附录 A 一致）：
//   - 代码行 = `src/**` 与 `packages/**` 中非空、且去掉行首空白后不以 `//` / `/*` / `*` 开头的行；
//     注释行 = 余下非空行里以这三种标记开头的行；空行 = 纯空白行。
//     这三类互斥且相加等于物理行数（去掉末尾换行造成的第 0 行）。
//   - AST 指标用 typescript 7.0.2 的 `typescript/unstable/sync` + `unstable/ast`；
//     不引入第二个 TS 版本，也不用正则代替 AST 做类型面统计。
//   - `assertionCount` 只算 `test/**/*.test.ts` 里非 skip 的 assert 调用；
//     调整值按 `test/assertion-ledger.json` 扣减：实现锁直接扣，
//     重复场景只有在给出真实替代 assert 时才扣，且 credit ≤ removed。
//   - dead export 以“导出名是否被任何文件 import”为准；包对外入口文件除外。
//     这是保守口径：同名导出可能互相掩护，宁可少报也不误删。
//
// 用法：
//   node scripts/check-metrics.ts            # 与基线比较（pretest）
//   node scripts/check-metrics.ts --json     # 只打印当前值
//   node scripts/check-metrics.ts --update   # 冻结/更新基线
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { z } from 'zod'
import { API } from 'typescript/unstable/sync'
import type { Project } from 'typescript/unstable/sync'
import type { Node, SourceFile } from 'typescript/unstable/ast'
import {
  ModifierFlags, SyntaxKind,
  isArrowFunction, isAsExpression, isCallExpression, isCatchClause, isClassDeclaration,
  isConditionalExpression, isConstructorDeclaration, isEnumDeclaration, isExportAssignment,
  isExportDeclaration, isFunctionDeclaration, isFunctionExpression, isFunctionLikeDeclaration,
  isGetAccessorDeclaration, isIdentifier, isImportDeclaration, isInterfaceDeclaration,
  isMethodDeclaration, isNamedExports, isNamedImports, isNamespaceExport, isNamespaceImport,
  isObjectLiteralExpression, isPropertyAccessExpression, isPropertyAssignment, isQuestionToken,
  isRegularExpressionLiteral, isSetAccessorDeclaration, isStatement, isStringLiteral,
  isTypeAliasDeclaration, isVariableDeclaration, isVariableStatement,
} from 'typescript/unstable/ast'
import { ROOT, isMainModule } from './lib.ts'

const BASELINE_PATH = join(ROOT, 'test/architecture/metrics-baseline.json')
const LEDGER_PATH = join(ROOT, 'test/assertion-ledger.json')
const LONG_FUNCTION_LINES = 120

const Classification = z.enum(['validated', 'checked-cast', 'unvalidated', 'best-effort', 'unclassified'])
type Classification = z.infer<typeof Classification>

const LongFunction = z.object({
  file: z.string(),
  name: z.string(),
  line: z.number(),
  lines: z.number(),
})
const JsonSite = z.object({
  file: z.string(),
  line: z.number(),
  classification: Classification,
  reason: z.string(),
})
const RegexSite = z.object({ file: z.string(), line: z.number(), text: z.string() })
const ExportSite = z.object({ file: z.string(), name: z.string(), line: z.number(), kind: z.enum(['value', 'type']) })

const BaselineSchema = z.object({
  version: z.literal(1),
  frozenAt: z.string(),
  definition: z.object({
    codeLines: z.string(),
    assertions: z.string(),
    deadExports: z.string(),
  }),
  code: z.object({
    files: z.number(),
    totalLines: z.number(),
    codeLines: z.number(),
    commentLines: z.number(),
    blankLines: z.number(),
    astStatements: z.number(),
  }),
  type: z.object({
    asExpressions: z.number(),
    asConst: z.number(),
    questionTokens: z.number(),
    conditionalExpressions: z.number(),
    catchClauses: z.number(),
    anyKeywords: z.number(),
    tsIgnore: z.number(),
    longFunctionCount: z.number(),
    longFunctions: z.array(LongFunction),
  }),
  jsonParse: z.object({
    sites: z.array(JsonSite),
    unvalidatedCount: z.number(),
  }),
  helpers: z.record(z.string(), z.object({ declarations: z.number(), calls: z.number() })),
  roleId: z.object({
    identifierOccurrences: z.number(),
    regexLiterals: z.array(RegexSite),
  }),
  deadExports: z.array(ExportSite),
  assertions: z.object({
    raw: z.number(),
    adjusted: z.number(),
    implementationLock: z.number(),
    duplicateScenario: z.number(),
    rewriteRemoved: z.number().default(0),
    ledgerEntries: z.number(),
    skipped: z.number(),
  }),
  tests: z.object({ files: z.number(), lines: z.number() }),
  docs: z.object({ files: z.number(), lines: z.number() }),
})
type Baseline = z.infer<typeof BaselineSchema>

const LedgerSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.object({
    removed: z.object({
      file: z.string(),
      line: z.number(),
      count: z.number(),
      kind: z.enum(['implementation-lock', 'duplicate-scenario', 'rewrite-removed']),
    }),
    replacements: z.array(z.object({ file: z.string(), line: z.number() })),
    reason: z.string().min(1),
  })),
})
type Ledger = z.infer<typeof LedgerSchema>

const EMPTY_LEDGER: Ledger = { version: 1, entries: [] }
const HELPER_FAMILIES = ['recordOf', 'messageOf', 'errorText', 'errorTextOf', 'labelOf'] as const
const RATIO_FAMILY = /\[a-z\]\[a-z0-9-\]|\[a-z0-9-\]\{0,\d+\}/

interface Metrics {
  baseline: Baseline
  assertLines: Map<string, Map<number, number>>
}

const toRepo = (absolute: string): string => relative(ROOT, absolute).split(sep).join('/')

const isRepoSource = (absolute: string): boolean => {
  const rel = toRepo(absolute)
  return !rel.startsWith('../') && !rel.includes('/node_modules/') && rel.endsWith('.ts') && !rel.endsWith('.d.ts')
}

function projectFiles(project: Project | undefined): SourceFile[] {
  if (project === undefined) return []
  const files: SourceFile[] = []
  for (const name of project.program.getSourceFileNames()) {
    if (!isRepoSource(name)) continue
    const rel = toRepo(name)
    const source = project.program.getSourceFile(rel)
    if (source !== undefined) files.push(source)
  }
  return files
}

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node)
  node.forEachChild(child => {
    walk(child, visit)
    return undefined
  })
}

const lineOf = (source: SourceFile, node: Node): number =>
  source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1

const physicalLines = (text: string): number => text.replace(/\n$/, '').split('\n').length

function lineCounts(text: string): { total: number; code: number; comment: number; blank: number } {
  let code = 0
  let comment = 0
  let blank = 0
  const lines = text.replace(/\n$/, '').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') blank += 1
    else if (/^(\/\/|\/\*|\*)/.test(trimmed)) comment += 1
    else code += 1
  }
  return { total: lines.length, code, comment, blank }
}

const hasExportModifier = (node: Node): boolean => {
  if (!('modifierFlags' in node) || typeof node.modifierFlags !== 'number') return false
  return (node.modifierFlags & ModifierFlags.Export) !== 0
}

const identifierText = (name: Node): string | null => (isIdentifier(name) ? name.text : null)

interface ExportSiteInternal { file: string; name: string; line: number; kind: 'value' | 'type' }

function exportsOf(source: SourceFile): ExportSiteInternal[] {
  const rel = toRepo(source.fileName)
  const out: ExportSiteInternal[] = []
  for (const statement of source.statements) {
    if (isVariableStatement(statement) && hasExportModifier(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const name = identifierText(declaration.name)
        if (name !== null) out.push({ file: rel, name, line: lineOf(source, declaration), kind: 'value' })
      }
      continue
    }
    if (hasExportModifier(statement)) {
      if (isFunctionDeclaration(statement) || isClassDeclaration(statement) || isEnumDeclaration(statement)) {
        const name = statement.name === undefined ? null : identifierText(statement.name)
        if (name !== null) out.push({ file: rel, name, line: lineOf(source, statement), kind: 'value' })
      } else if (isInterfaceDeclaration(statement) || isTypeAliasDeclaration(statement)) {
        const name = statement.name === undefined ? null : identifierText(statement.name)
        if (name !== null) out.push({ file: rel, name, line: lineOf(source, statement), kind: 'type' })
      }
    }
    if (isExportAssignment(statement)) out.push({ file: rel, name: 'default', line: lineOf(source, statement), kind: 'value' })
    if (isExportDeclaration(statement) && statement.exportClause !== undefined) {
      if (isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          const kind = statement.isTypeOnly || element.isTypeOnly ? 'type' : 'value'
          out.push({ file: rel, name: element.name.text, line: lineOf(source, element), kind })
        }
      } else if (isNamespaceExport(statement.exportClause)) {
        out.push({ file: rel, name: statement.exportClause.name.text, line: lineOf(source, statement), kind: 'value' })
      }
    }
  }
  return out
}

interface ImportUse { target: string | null; names: string[]; star: boolean }

function resolveSpecifier(fromRel: string, specifier: string, known: ReadonlySet<string>): string | null {
  if (!specifier.startsWith('.')) return null
  const base = posix.normalize(posix.join(posix.dirname(fromRel), specifier))
  const candidates = [base, `${base}.ts`, base.replace(/\.js$/, '.ts'), `${base}/index.ts`]
  for (const candidate of candidates) if (known.has(candidate)) return candidate
  return null
}

function importsOf(source: SourceFile, known: ReadonlySet<string>): ImportUse[] {
  const rel = toRepo(source.fileName)
  const out: ImportUse[] = []
  const add = (specifierNode: Node | undefined, names: string[], star: boolean): void => {
    if (specifierNode === undefined || !isStringLiteral(specifierNode)) return
    out.push({ target: resolveSpecifier(rel, specifierNode.text, known), names, star })
  }
  for (const statement of source.statements) {
    if (isImportDeclaration(statement)) {
      const clause = statement.importClause
      if (clause === undefined) continue
      const names: string[] = []
      let star = false
      if (clause.name !== undefined) names.push('default')
      if (clause.namedBindings !== undefined) {
        if (isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            const imported = element.propertyName ?? element.name
            names.push(imported.text)
          }
        } else if (isNamespaceImport(clause.namedBindings)) star = true
      }
      add(statement.moduleSpecifier, names, star)
    }
    if (isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
      const names: string[] = []
      let star = false
      if (statement.exportClause === undefined) star = true
      else if (isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) names.push((element.propertyName ?? element.name).text)
      } else if (isNamespaceExport(statement.exportClause)) names.push(statement.exportClause.name.text)
      add(statement.moduleSpecifier, names, star)
    }
  }
  return out
}

function functionName(source: SourceFile, node: Node): string {
  if (isConstructorDeclaration(node)) return '<constructor>'
  if (isFunctionDeclaration(node) || isMethodDeclaration(node) || isFunctionExpression(node)
    || isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node)) {
    const name = node.name
    if (name !== undefined) return isIdentifier(name) ? name.text : name.getText(source)
  }
  const parent = node.parent
  if (isVariableDeclaration(parent)) return identifierText(parent.name) ?? `<anonymous@${lineOf(source, node)}>`
  if (isPropertyAssignment(parent)) return identifierText(parent.name) ?? `<anonymous@${lineOf(source, node)}>`
  if (isArrowFunction(node)) return `<arrow@${lineOf(source, node)}>`
  return `<anonymous@${lineOf(source, node)}>`
}

function hasBody(node: Node): boolean {
  return 'body' in node && node.body !== undefined
}

function isSkipRegistration(call: Node): boolean {
  if (!isCallExpression(call)) return false
  const callee = call.expression
  if (isPropertyAccessExpression(callee) && isIdentifier(callee.expression)) {
    const owner = callee.expression.text
    if ((owner === 'test' || owner === 'it' || owner === 'describe')
      && (callee.name.text === 'skip' || callee.name.text === 'todo')) return true
  }
  if (!isIdentifier(callee) || (callee.text !== 'test' && callee.text !== 'it' && callee.text !== 'describe')) return false
  for (const argument of call.arguments) {
    if (!isObjectLiteralExpression(argument)) continue
    for (const property of argument.properties) {
      if (!isPropertyAssignment(property) || !isIdentifier(property.name)) continue
      if ((property.name.text === 'skip' || property.name.text === 'todo')
        && property.initializer.kind === SyntaxKind.TrueKeyword) return true
    }
  }
  return false
}

function insideSkippedTest(node: Node): boolean {
  let current: Node | undefined = node.parent
  while (current !== undefined) {
    if (isSkipRegistration(current)) return true
    current = current.parent
  }
  return false
}

function isAssertCall(node: Node): boolean {
  if (!isCallExpression(node)) return false
  const callee = node.expression
  if (isIdentifier(callee)) return callee.text === 'assert'
  if (!isPropertyAccessExpression(callee)) return false
  if (isIdentifier(callee.expression) && callee.expression.text === 'assert') return true
  if (isPropertyAccessExpression(callee.expression)
    && isIdentifier(callee.expression.expression)
    && (callee.expression.expression.text === 't' || callee.expression.expression.text === 'ctx')
    && callee.expression.name.text === 'assert') return true
  return false
}

function readLedger(): Ledger {
  if (!existsSync(LEDGER_PATH)) return EMPTY_LEDGER
  return LedgerSchema.parse(JSON.parse(readFileSync(LEDGER_PATH, 'utf8')))
}

function previousJsonClassification(file: string, line: number): { classification: Classification; reason: string } | null {
  if (!existsSync(BASELINE_PATH)) return null
  try {
    const previous = BaselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, 'utf8')))
    const site = previous.jsonParse.sites.find(item => item.file === file && item.line === line)
    return site === undefined ? null : { classification: site.classification, reason: site.reason }
  } catch {
    return null
  }
}

function collectMetrics(): Metrics {
  const api = new API()
  const snapshot = api.updateSnapshot({
    openProjects: ['tsconfig.json', 'tsconfig.test.json', 'tsconfig.client.json', 'tsconfig.scripts.json'],
  })
  try {
    const main = projectFiles(snapshot.getProject('tsconfig.json'))
    const test = projectFiles(snapshot.getProject('tsconfig.test.json'))
    const client = projectFiles(snapshot.getProject('tsconfig.client.json'))
    const scripts = projectFiles(snapshot.getProject('tsconfig.scripts.json'))
    const all = [...main, ...test, ...client, ...scripts]
    const known = new Set(all.map(file => toRepo(file.fileName)))
    const src = main.filter(file => {
      const rel = toRepo(file.fileName)
      return rel.startsWith('src/') || rel.startsWith('packages/')
    })
    const testOnly = test.filter(file => toRepo(file.fileName).startsWith('test/'))

    const counts = src.reduce((sum, file) => {
      const one = lineCounts(file.text)
      return {
        files: sum.files + 1,
        total: sum.total + one.total,
        code: sum.code + one.code,
        comment: sum.comment + one.comment,
        blank: sum.blank + one.blank,
      }
    }, { files: 0, total: 0, code: 0, comment: 0, blank: 0 })

    let astStatements = 0
    let asExpressions = 0
    let asConst = 0
    let questionTokens = 0
    let conditionalExpressions = 0
    let catchClauses = 0
    let anyKeywords = 0
    let tsIgnore = 0
    const longFunctions: Array<z.infer<typeof LongFunction>> = []
    const helpers: Record<string, { declarations: number; calls: number }> = Object.fromEntries(
      HELPER_FAMILIES.map(name => [name, { declarations: 0, calls: 0 }]),
    )
    let roleIdentifierOccurrences = 0
    const roleRegexLiterals: Array<z.infer<typeof RegexSite>> = []
    const jsonSites: Array<z.infer<typeof JsonSite>> = []
    const exported = new Map<string, ExportSiteInternal[]>()
    const usedByFile = new Map<string, Set<string>>()
    const starUsed = new Set<string>()
    const unresolvedNames = new Set<string>()

    for (const file of src) {
      const rel = toRepo(file.fileName)
      exported.set(rel, exportsOf(file))
      tsIgnore += (file.text.match(/@ts-(ignore|nocheck)/g) ?? []).length
      walk(file, node => {
        if (isStatement(node)) astStatements += 1
        if (isAsExpression(node)) {
          const text = node.type.getText(file).trim()
          if (text === 'const') asConst += 1
          else asExpressions += 1
        }
        if (isQuestionToken(node)) questionTokens += 1
        if (isConditionalExpression(node)) conditionalExpressions += 1
        if (isCatchClause(node)) catchClauses += 1
        if (node.kind === SyntaxKind.AnyKeyword) anyKeywords += 1
        if (isFunctionLikeDeclaration(node) && hasBody(node)) {
          const start = lineOf(file, node)
          const end = file.getLineAndCharacterOfPosition(node.getEnd()).line + 1
          const lines = end - start + 1
          if (lines >= LONG_FUNCTION_LINES) {
            longFunctions.push({ file: rel, name: functionName(file, node), line: start, lines })
          }
        }
        if (isIdentifier(node)) {
          if (node.text === 'ROLE_ID_PATTERN') roleIdentifierOccurrences += 1
        }
        if (isCallExpression(node) && isIdentifier(node.expression)) {
          const callee = node.expression.text
          if (HELPER_FAMILIES.some(helper => helper === callee)) {
            helpers[callee] = { declarations: helpers[callee]?.declarations ?? 0, calls: (helpers[callee]?.calls ?? 0) + 1 }
          }
        }
        if (isFunctionDeclaration(node) || isFunctionExpression(node) || isMethodDeclaration(node)
          || isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node) || isConstructorDeclaration(node)) {
          const name = functionName(file, node)
          if (HELPER_FAMILIES.some(helper => helper === name)) {
            helpers[name] = { declarations: (helpers[name]?.declarations ?? 0) + 1, calls: helpers[name]?.calls ?? 0 }
          }
        }
        if (isVariableDeclaration(node) && isIdentifier(node.name)) {
          const name = node.name.text
          if (HELPER_FAMILIES.some(helper => helper === name)) {
            helpers[name] = { declarations: (helpers[name]?.declarations ?? 0) + 1, calls: helpers[name]?.calls ?? 0 }
          }
        }
        if (isRegularExpressionLiteral(node)) {
          const text = node.getText(file)
          if (RATIO_FAMILY.test(text)) roleRegexLiterals.push({ file: rel, line: lineOf(file, node), text })
        }
        if (isCallExpression(node) && isPropertyAccessExpression(node.expression)
          && isIdentifier(node.expression.expression)
          && node.expression.expression.text === 'JSON'
          && node.expression.name.text === 'parse') {
          const line = lineOf(file, node)
          const previous = previousJsonClassification(rel, line)
          jsonSites.push({
            file: rel,
            line,
            classification: previous?.classification ?? 'unclassified',
            reason: previous?.reason ?? 'P0 待分类',
          })
        }
      })
    }

    for (const file of all) {
      for (const use of importsOf(file, known)) {
        if (use.target === null) {
          for (const name of use.names) unresolvedNames.add(name)
          continue
        }
        if (use.star) starUsed.add(use.target)
        const bucket = usedByFile.get(use.target) ?? new Set<string>()
        for (const name of use.names) bucket.add(name)
        usedByFile.set(use.target, bucket)
      }
    }

    const deadExports: Array<z.infer<typeof ExportSite>> = []
    for (const [file, sites] of exported) {
      if (file === 'packages/pack/src/skill-bundled.ts') continue
      const used = usedByFile.get(file) ?? new Set<string>()
      if (starUsed.has(file)) continue
      for (const site of sites) {
        if (site.kind !== 'value') continue
        if (used.has(site.name) || unresolvedNames.has(site.name)) continue
        deadExports.push(site)
      }
    }
    deadExports.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)

    const testFiles = testOnly.filter(file => file.fileName.endsWith('.test.ts'))
    let rawAssertions = 0
    let skippedAssertions = 0
    const assertLines = new Map<string, Map<number, number>>()
    for (const file of testFiles) {
      const rel = toRepo(file.fileName)
      const byLine = new Map<number, number>()
      walk(file, node => {
        if (!isAssertCall(node)) return
        if (insideSkippedTest(node)) {
          skippedAssertions += 1
          return
        }
        rawAssertions += 1
        const line = lineOf(file, node)
        byLine.set(line, (byLine.get(line) ?? 0) + 1)
      })
      assertLines.set(rel, byLine)
    }

    const ledger = readLedger()
    let implementationLock = 0
    let duplicateScenario = 0
    let rewriteRemoved = 0
    const ledgerProblems: string[] = []
    for (const [index, entry] of ledger.entries.entries()) {
      let credit = 0
      if (entry.removed.kind === 'implementation-lock') credit = entry.removed.count
      else if (entry.replacements.length > 0) credit = entry.removed.count
      if (credit > entry.removed.count) {
        ledgerProblems.push(`ledger[${index}] credit ${credit} > removed ${entry.removed.count}`)
      }
      for (const replacement of entry.replacements) {
        const lines = assertLines.get(replacement.file.split(sep).join('/'))
        const count = lines?.get(replacement.line) ?? 0
        if (count === 0) {
          ledgerProblems.push(`ledger[${index}] replacement ${replacement.file}:${replacement.line} 不是非 skip 测试里的真实 assert 调用`)
        }
      }
      if (entry.removed.kind === 'implementation-lock') implementationLock += credit
      else if (entry.removed.kind === 'duplicate-scenario') duplicateScenario += credit
      // rewrite-removed 不扣减 adjusted：它是一张「允许少掉的断言」欠条，每条都要有理由。
      else rewriteRemoved += entry.removed.count
    }
    const adjusted = Math.max(0, rawAssertions - implementationLock - duplicateScenario)

    const docsFiles = ['README.md', ...readdirSync(join(ROOT, 'docs')).filter(name => name.endsWith('.md')).sort().map(name => `docs/${name}`)]
    const docsLines = docsFiles.reduce((sum, file) => sum + physicalLines(readFileSync(join(ROOT, file), 'utf8')), 0)
    const testLines = testFiles.reduce((sum, file) => sum + physicalLines(file.text), 0)
    const unvalidatedCount = jsonSites.filter(site => site.classification === 'unvalidated' || site.classification === 'unclassified').length

    if (ledgerProblems.length > 0) throw new Error(`assertion ledger 无效：\n${ledgerProblems.join('\n')}`)

    return {
      baseline: {
        version: 1,
        frozenAt: '2026-12-11',
        definition: {
          codeLines: 'src/** 与 packages/** 非空且行首不以 //、/*、* 开头',
          assertions: 'test/**/*.test.ts 非 skip 的 assert 调用，按 assertion-ledger 扣减',
          deadExports: '导出名未被任何 repo 文件 import（packages/pack/src/skill-bundled.ts 与包入口除外）',
        },
        code: {
          files: counts.files,
          totalLines: counts.total,
          codeLines: counts.code,
          commentLines: counts.comment,
          blankLines: counts.blank,
          astStatements,
        },
        type: {
          asExpressions,
          asConst,
          questionTokens,
          conditionalExpressions,
          catchClauses,
          anyKeywords,
          tsIgnore,
          longFunctionCount: longFunctions.length,
          longFunctions: longFunctions.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
        },
        jsonParse: { sites: jsonSites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line), unvalidatedCount },
        helpers,
        roleId: { identifierOccurrences: roleIdentifierOccurrences, regexLiterals: roleRegexLiterals },
        deadExports,
        assertions: {
          raw: rawAssertions,
          adjusted,
          implementationLock,
          duplicateScenario,
          rewriteRemoved,
          ledgerEntries: ledger.entries.length,
          skipped: skippedAssertions,
        },
        tests: { files: testFiles.length, lines: testLines },
        docs: { files: docsFiles.length, lines: docsLines },
      },
      assertLines,
    }
  } finally {
    api.close()
  }
}

const longFunctionKey = (item: { file: string; name: string }): string => `${item.file}:${item.name}`
const exportKey = (item: { file: string; name: string }): string => `${item.file}:${item.name}`

function checkAgainstBaseline(current: Baseline, baseline: Baseline): string[] {
  const problems: string[] = []
  const atMost = (label: string, now: number, frozen: number): void => {
    if (now > frozen) problems.push(`${label} 从 ${frozen} 增到 ${now}（棘轮只允许下降）`)
  }
  atMost('src 代码行', current.code.codeLines, baseline.code.codeLines)
  atMost('AST 语句', current.code.astStatements, baseline.code.astStatements)
  atMost('非 as const 的 as', current.type.asExpressions, baseline.type.asExpressions)
  atMost('?: token', current.type.questionTokens, baseline.type.questionTokens)
  atMost('catch', current.type.catchClauses, baseline.type.catchClauses)
  atMost('any', current.type.anyKeywords, baseline.type.anyKeywords)
  atMost('@ts-ignore/@ts-nocheck', current.type.tsIgnore, baseline.type.tsIgnore)
  atMost('未校验 JSON.parse', current.jsonParse.unvalidatedCount, baseline.jsonParse.unvalidatedCount)
  atMost('角色 id 正则数量', current.roleId.regexLiterals.length, baseline.roleId.regexLiterals.length)
  // 测试行数不再设上限：重写波次先删旧测试再写新测试，行数上下波动属正常；断言下限仍由 ledger 管。
  atMost('文档行数', current.docs.lines, baseline.docs.lines)
  // 断言下限：每少一条 effective 断言，必须有一条 ledger `rewrite-removed` 记录（带理由）顶上。
  const assertionFloor = baseline.assertions.adjusted
  const assertionNow = current.assertions.adjusted + current.assertions.rewriteRemoved
  if (assertionNow < assertionFloor) {
    problems.push(`断言下限从 ${assertionFloor} 降到 ${assertionNow}（每条删除需 ledger rewrite-removed 记录）`)
  }

  const frozenLong = new Set(baseline.type.longFunctions.map(longFunctionKey))
  for (const item of current.type.longFunctions) {
    if (!frozenLong.has(longFunctionKey(item))) problems.push(`新增 ≥${LONG_FUNCTION_LINES} 行函数：${item.file}:${item.line} ${item.name}（${item.lines} 行）`)
  }
  const frozenDead = new Set(baseline.deadExports.map(exportKey))
  for (const item of current.deadExports) {
    if (!frozenDead.has(exportKey(item))) problems.push(`新增死导出：${item.file}:${item.line} ${item.name}`)
  }
  for (const [family, value] of Object.entries(current.helpers)) {
    const frozen = baseline.helpers[family]
    if (frozen === undefined) {
      problems.push(`新增 helper 族：${family}`)
      continue
    }
    atMost(`helper ${family} 声明`, value.declarations, frozen.declarations)
  }
  for (const site of current.jsonParse.sites) {
    if (site.classification === 'unclassified') problems.push(`JSON.parse 未分类：${site.file}:${site.line}`)
  }
  return problems
}

function printSummary(baseline: Baseline): void {
  console.log(
    `check-metrics: src ${baseline.code.files} 文件 / 代码 ${baseline.code.codeLines} 行；`
    + `as ${baseline.type.asExpressions}、?: ${baseline.type.questionTokens}、catch ${baseline.type.catchClauses}、`
    + `≥${LONG_FUNCTION_LINES} 行函数 ${baseline.type.longFunctionCount}；`
    + `JSON.parse ${baseline.jsonParse.sites.length}（未校验 ${baseline.jsonParse.unvalidatedCount}）；`
    + `死导出 ${baseline.deadExports.length}；`
    + `assert ${baseline.assertions.raw}/${baseline.assertions.adjusted}；`
    + `测试 ${baseline.tests.lines} 行、文档 ${baseline.docs.lines} 行`,
  )
}

function main(): void {
  const args = new Set(process.argv.slice(2))
  const current = collectMetrics().baseline
  if (args.has('--json')) {
    console.log(JSON.stringify(current, null, 2))
    return
  }
  if (args.has('--update')) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true })
    writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`)
    printSummary(current)
    console.log(`check-metrics: 基线已写入 ${toRepo(BASELINE_PATH)}`)
    return
  }
  if (!existsSync(BASELINE_PATH)) {
    console.error(`check-metrics: 缺少基线 ${toRepo(BASELINE_PATH)}；先运行 node scripts/check-metrics.ts --update`)
    process.exitCode = 1
    return
  }
  const baseline = BaselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, 'utf8')))
  const problems = checkAgainstBaseline(current, baseline)
  if (problems.length > 0) {
    console.error(`check-metrics: ${problems.length} 项退化：`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exitCode = 1
    return
  }
  printSummary(current)
}

if (isMainModule(import.meta.url)) main()

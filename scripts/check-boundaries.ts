// P1 边界门禁：按 `scripts/package-map.ts` 的包映射检查值级 import 的层级单调性，
// 并生成三类迁移清单：跨包 import、`new URL`/读目录里的 `src/` 路径、根入口 import。
//
// 失败条件：
//   - 已知包之间的值级 import 违反 PACKAGE_DEPS（如 runtime-task → surfaces-*，或 surfaces-core → surfaces-domain）；
//   - 相对 import / `src/` 路径解析不到真实文件（文件搬走后未更新）。
// 允许：同包 import、root 指向任意包、test/scripts 等未归属路径（只进清单）。
//
// 用法：node scripts/check-boundaries.ts [--json] [--inventory]
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'
import { API } from 'typescript/unstable/sync'
import type { Project } from 'typescript/unstable/sync'
import type { Node, SourceFile } from 'typescript/unstable/ast'
import {
  SyntaxKind, isCallExpression, isExportDeclaration, isIdentifier, isImportDeclaration, isImportTypeNode,
  isLiteralTypeNode, isNamedImports, isNamespaceImport, isNewExpression, isPropertyAccessExpression, isStringLiteral,
} from 'typescript/unstable/ast'
import type { ImportDeclaration } from 'typescript/unstable/ast'
import { PACKAGE_DEPS, packageOf } from './package-map.ts'
import type { PackageName } from './package-map.ts'
import { ROOT, isMainModule } from './lib.ts'

interface Edge {
  file: string
  line: number
  specifier: string
  from: PackageName | undefined
  to: PackageName | undefined
  target: string | undefined
}

interface PathRef {
  file: string
  line: number
  text: string
  target: string | undefined
}

const toRepo = (absolute: string): string => relative(ROOT, absolute).split(sep).join('/')
const lineAt = (text: string, position: number): number => text.slice(0, position).split('\n').length
const isProbeSource = (rel: string): boolean =>
  !rel.startsWith('../') && !rel.includes('/node_modules/') && rel.endsWith('.ts') && !rel.endsWith('.d.ts')
const isTsSpecifier = (specifier: string): boolean =>
  !/\.[a-z0-9]+(?:[?#].*)?$/i.test(specifier) || /\.(?:ts|tsx)(?:[?#].*)?$/i.test(specifier)
const isValueImport = (declaration: ImportDeclaration): boolean => {
  const clause = declaration.importClause
  if (clause === undefined) return true
  if (clause.phaseModifier === SyntaxKind.TypeKeyword) return false
  if (clause.name !== undefined) return true
  const bindings = clause.namedBindings
  if (bindings === undefined) return false
  if (isNamespaceImport(bindings)) return true
  return isNamedImports(bindings) && bindings.elements.some(element => !element.isTypeOnly)
}

function projectFiles(project: Project | undefined): SourceFile[] {
  if (project === undefined) return []
  const files: SourceFile[] = []
  for (const name of project.program.getSourceFileNames()) {
    if (!isProbeSource(toRepo(name))) continue
    const source = project.program.getSourceFile(toRepo(name))
    if (source !== undefined) files.push(source)
  }
  return files
}

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node)
  node.forEachChild(child => { walk(child, visit); return undefined })
}

function resolveTarget(importer: string, specifier: string): string | undefined {
  const base = posix.normalize(posix.join(posix.dirname(importer), specifier))
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
  return candidates.find(candidate => existsSync(join(ROOT, candidate)))
}

function edgeAllowed(edge: Edge): boolean {
  if (edge.from === undefined || edge.to === undefined) return true
  if (edge.from === edge.to) return true
  return PACKAGE_DEPS[edge.from].includes(edge.to)
}

function moduleSpecifier(node: Node): { text: string; line: number; typeOnly: boolean } | undefined {
  if (!isImportDeclaration(node) && !isExportDeclaration(node)) return undefined
  const typeOnly = isExportDeclaration(node) ? node.isTypeOnly : !isValueImport(node)
  const module = node.moduleSpecifier
  if (module === undefined || !isStringLiteral(module)) return undefined
  return { text: module.text, line: module.getStart(), typeOnly }
}

function stringArg(node: Node): { text: string; line: number } | undefined {
  if (isNewExpression(node)) {
    const callee = node.expression
    if (!isIdentifier(callee) || callee.text !== 'URL') return undefined
    const first = (node.arguments ?? [])[0]
    if (first === undefined || !isStringLiteral(first)) return undefined
    return { text: first.text, line: first.getStart() }
  }
  if (isCallExpression(node)) {
    const callee = node.expression
    const name = isIdentifier(callee) ? callee.text : isPropertyAccessExpression(callee) ? callee.name.text : ''
    if (!['readdirSync', 'readFileSync', 'readFile', 'existsSync', 'statSync', 'join', 'resolve'].includes(name)) return undefined
    const first = (node.arguments ?? []).find(argument => isStringLiteral(argument))
    if (first === undefined || !isStringLiteral(first) || !first.text.includes('src/')) return undefined
    return { text: first.text, line: first.getStart() }
  }
  return undefined
}

/** 一次扫描的完整结果；package-graph 测试直接复用同一份值级边，不另写解析器。 */
export interface BoundaryReport {
  edges: Edge[]
  typeEdges: Edge[]
  pathRefs: PathRef[]
  violations: string[]
  stale: string[]
}

export function collectBoundaries(): BoundaryReport {
  const api = new API()
  const snapshot = api.updateSnapshot({ openProjects: ['tsconfig.json', 'tsconfig.test.json', 'tsconfig.scripts.json'] })
  const files = [
    ...projectFiles(snapshot.getProject('tsconfig.json')),
    ...projectFiles(snapshot.getProject('tsconfig.test.json')),
    ...projectFiles(snapshot.getProject('tsconfig.scripts.json')),
  ]
  const edges: Edge[] = []
  const typeEdges: Edge[] = []
  const pathRefs: PathRef[] = []
  const violations: string[] = []
  const stale: string[] = []

  for (const source of files) {
    const file = toRepo(source.fileName)
    const from = packageOf(file)
    const record = (kind: 'value' | 'type', text: string, position: number): void => {
      if (!text.startsWith('.') || !isTsSpecifier(text)) return
      const line = lineAt(source.text, position)
      const target = resolveTarget(file, text)
      const edge: Edge = { file, line, specifier: text, from, to: target === undefined ? undefined : packageOf(target), target }
      if (kind === 'value') edges.push(edge)
      else typeEdges.push(edge)
      if (target === undefined) stale.push(`${file}:${line} import ${text} 解析不到文件`)
      else if (!edgeAllowed(edge)) violations.push(`${file}:${line} ${from} → ${edge.to}（${text}）`)
    }
    walk(source, node => {
      const spec = moduleSpecifier(node)
      if (spec !== undefined) {
        record(spec.typeOnly ? 'type' : 'value', spec.text, spec.line)
        return
      }
      if (isImportTypeNode(node)) {
        const argument = node.argument
        const literal = isLiteralTypeNode(argument) ? argument.literal : argument
        if (isStringLiteral(literal)) record('type', literal.text, literal.getStart())
        return
      }
      const ref = stringArg(node)
      if (ref === undefined) return
      const line = lineAt(source.text, ref.line)
      const candidates = [posix.normalize(ref.text), posix.normalize(posix.join(posix.dirname(file), ref.text))]
      const target = candidates.find(candidate => existsSync(join(ROOT, candidate)))
      pathRefs.push({ file, line, text: ref.text, target })
      if (target === undefined) stale.push(`${file}:${line} 路径 ${ref.text} 解析不到文件`)
    })
  }
  return { edges, typeEdges, pathRefs, violations, stale }
}

function main(): void {
  const args = new Set(process.argv.slice(2))
  const { edges, typeEdges, pathRefs, violations, stale } = collectBoundaries()
  const crossPackage = edges.filter(edge => edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to)
  const typeCross = typeEdges.filter(edge => edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to)
  const outside = edges.filter(edge => edge.from === undefined && edge.to !== undefined)
  if (args.has('--json')) {
    console.log(JSON.stringify({ violations, stale, crossPackage, typeCross, outside, pathRefs }, null, 2))
  } else {
    if (args.has('--inventory')) {
      for (const edge of crossPackage) console.log(`cross ${edge.file}:${edge.line} ${edge.from} → ${edge.to} ${edge.specifier}`)
      for (const edge of typeCross) console.log(`ctype ${edge.file}:${edge.line} ${edge.from} → ${edge.to} ${edge.specifier}`)
      for (const edge of outside) console.log(`outside ${edge.file}:${edge.line} → ${edge.to} ${edge.specifier}`)
      for (const ref of pathRefs) console.log(`path ${ref.file}:${ref.line} ${ref.text} → ${ref.target ?? 'MISSING'}`)
    }
    console.log(
      `check-boundaries: 跨包 import ${crossPackage.length}、类型级 ${typeCross.length}、未归属路径 import ${outside.length}、`
      + `路径引用 ${pathRefs.length}、越层 ${violations.length}、失效 ${stale.length}`,
    )
    for (const problem of violations) console.error(`  - 越层：${problem}`)
    for (const problem of stale) console.error(`  - 失效：${problem}`)
  }
  if (violations.length > 0 || stale.length > 0) process.exitCode = 1
}

if (isMainModule(import.meta.url)) main()

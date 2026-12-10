#!/usr/bin/env node
// 生成 GitHub Release 的标题 / notes / 发版核对报告，并在上传后做哈希回读。
//
// 为什么需要它：release workflow 在 `npm publish` 与 npmmirror 同步之后，还要把 tag 触发的
// GitHub Release 补齐成和手工版同形（v0.43.0 是最后一版手工补的，字段与措辞就是这里的模板）：
//   - 标题 `v<ver> — <CHANGELOG 版本段首句>`；
//   - notes = README 链接 + CHANGELOG 对应版本段原文 + 「发布产物」段（tarball 的 registry
//     shasum / sha256 / 大小有据可查）；
//   - 外加两个资产：registry 上那个官方 tarball，与这份核对报告。
//
// 用法（在仓库根目录跑）：
//   node scripts/release-assets.ts --dist release-dist
//       生成 release-notes.md（Release 正文）、release-title.txt（标题）、v<ver>-release-report.md（资产）
//       前置：先 `npm pack <name>@<version> --pack-destination release-dist`，拿到 registry 上的官方 tarball；
//       本脚本会核对 tarball 的 sha1/sha512 与 registry 的 dist.shasum / dist.integrity 逐项一致。
//   node scripts/release-assets.ts --verify --dist release-dist
//       上传后用 `gh release view --json assets` 回读 GitHub 记录的 digest / size，与本地 sha256 比对；
//       资产缺失、大小不一致、哈希不一致分别报不同原因（区分「资产问题」与「Release 不存在」）。
//   node scripts/release-assets.ts --version 0.43.0     # 查/生成指定版本（默认取 package.json）
//   node scripts/release-assets.ts --dist out --package @scope/name
//
// 退出码：0 = 生成/校验通过；1 = 前置缺失、registry 与本地 tarball 不一致、Release 读不到或资产回读不一致。
// 所有失败都打印可读原因，不抛栈。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { BinaryToTextEncoding } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { ROOT, parseFlags, readPackageJsonSync } from './lib.ts'
import type { FlagEntry, PackageManifest } from './lib.ts'

const REGISTRY = 'https://registry.npmjs.org'
const MIRROR = 'https://registry.npmmirror.com'
const USAGE =
  '用法：node scripts/release-assets.ts [--dist <目录>] [--version <x.y.z>] [--package <name>] [--verify]'

// 镜像与上游都走 CDN：读版本端点时带 no-cache 与打散缓存键的时间戳，
// 否则刚同步好的版本可能读到旧内容（同 scripts/mirror-sync.ts 的理由）。
const NO_CACHE_HEADERS = { 'cache-control': 'no-cache', pragma: 'no-cache' }

const root = ROOT

function fail(message: string): never {
  console.error(`release-assets：${message}`)
  process.exit(1)
}

/** 错误的读取面（Node 的 fs / 子进程错误字段都按需取值）。 */
interface ErrorFields {
  code?: string
  status?: number
  stderr?: string
  message: string
}

function errorFieldsOf(error: unknown): ErrorFields {
  const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {}
  return {
    code: typeof record.code === 'string' ? record.code : undefined,
    status: typeof record.status === 'number' ? record.status : undefined,
    stderr: typeof record.stderr === 'string' ? record.stderr : undefined,
    message: typeof record.message === 'string' ? record.message : String(error),
  }
}

/** 解析后的命令行参数。 */
export interface ReleaseArgs {
  dist: string
  verify: boolean
  version?: string
  name?: string
  help: boolean
  [key: string]: unknown
}

const FLAG_SPEC: Record<string, FlagEntry> = {
  '--verify': { key: 'verify', value: true },
  '--dist': { key: 'dist' },
  '--version': { key: 'version' },
  '--package': { key: 'name' },
  '--help': { key: 'help', value: true, then: () => { console.log(USAGE); process.exit(0) } },
  '-h': { key: 'help', value: true, then: () => { console.log(USAGE); process.exit(0) } },
}

function parseArgs(argv: string[]): ReleaseArgs {
  const options = parseFlags<ReleaseArgs>(argv, FLAG_SPEC, {
    dist: 'release-dist', verify: false, version: undefined, name: undefined, help: false,
  }, arg => fail(`未知参数 ${arg}\n${USAGE}`))
  if (!options.dist) fail(`--dist 需要一个目录\n${USAGE}`)
  return options
}

// npm pack 的产物命名：去掉作用域开头的 @，斜杠换成短横线（@a/b → a-b-<ver>.tgz）。
// Release 资产沿用这个文件名（v0.38.0 起的手工口径），这里只做校验，不改名。
function packFileName(name: string, version: string): string {
  return `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`
}

function sha(file: string, algorithm: string, encoding: BinaryToTextEncoding): string {
  return createHash(algorithm).update(readFileSync(file)).digest(encoding)
}

function humanSize(bytes: number): string {
  return `${Number(bytes).toLocaleString('en-US')} B`
}

// 仓库 owner/repo：CI 里直接用 GITHUB_REPOSITORY，本地预演从 package.json 的 repository 推。
function repoSlug(pkg: PackageManifest): string {
  const fromEnv = process.env.GITHUB_REPOSITORY
  if (fromEnv) return fromEnv
  const url = pkg.repository?.url ?? ''
  const match = /github\.com[/:]([^/]+\/[^/.]+)/.exec(url)
  return match === null ? '' : match[1] ?? ''
}

/** CHANGELOG 里某版本的段与 Release 标题。 */
export interface ChangelogSection {
  section: string
  title: string
}

// CHANGELOG 里该版本的段：首行 `## 0.43.0（2026-11-29）—— …` 到下一个 `## ` 之前。
// 标题取段首句（版本号与（日期）之后的部分），notes 原样搬整段——手工版就是这么拼的。
function changelogSection(text: string, version: string): ChangelogSection | undefined {
  const lines = text.split('\n')
  const start = lines.findIndex(line => new RegExp(`^## ${version.replace(/\./g, '\\.')}(?:[（(\\s]|$)`).test(line))
  if (start < 0) return undefined
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line !== undefined && line.startsWith('## ')) {
      end = i
      break
    }
  }
  const section = lines.slice(start, end).join('\n').replace(/\s+$/, '')
  const heading = (lines[start] ?? '').replace(/^##\s+/, '')
  const rest = heading
    .slice(version.length)
    .replace(/^（[^）]*）/, '')
    .replace(/^[\s—–-]+/, '')
    .trim()
  return { section, title: rest ? `v${version} — ${rest}` : `v${version}` }
}

/** registry 版本端点里的 dist 元数据（只声明本脚本读到的字段）。 */
export interface RegistryDist {
  shasum?: string
  integrity?: string
  fileCount?: number
  attestations?: { provenance?: { predicateType?: string } }
}

/** registry 版本端点的文档面。 */
export interface RegistryDoc {
  dist?: RegistryDist
  gitHead?: string
}

/** 版本端点读取结果。 */
type VersionDoc =
  | { ok: true; status: number; doc: RegistryDoc; url: string }
  | { ok: false; status: number; reason?: string; url: string }

async function fetchVersionDoc(name: string, version: string, endpoint: string): Promise<VersionDoc> {
  const url = `${endpoint}/${name.replace('/', '%2F')}/${encodeURIComponent(version)}?t=${Date.now()}`
  try {
    const response = await fetch(url, { headers: { accept: 'application/json', ...NO_CACHE_HEADERS } })
    if (!response.ok) return { ok: false, status: response.status, url }
    const doc: unknown = await response.json()
    // 200 也可能来自坏 CDN/代理（body 解析成 null/标量）：这里当「查不到」，交给可读的失败行。
    if (doc === null || typeof doc !== 'object') {
      return { ok: false, status: response.status, reason: '响应不是对象', url }
    }
    return { ok: true, status: response.status, doc: doc as RegistryDoc, url }
  } catch (error) {
    return { ok: false, status: 0, reason: errorFieldsOf(error).message, url }
  }
}

/** 本次发版的包标识。 */
export interface ReleasePackage {
  pkg: PackageManifest
  name: string
  version: string
  tag: string
}

function loadPackage(options: ReleaseArgs): ReleasePackage {
  const pkg = readPackageJsonSync(root)
  const name = options.name ?? pkg.name
  const version = options.version ?? pkg.version
  if (name === undefined || version === undefined) fail('读不到包名/版本：请用 --package / --version 指定')
  return { pkg, name, version, tag: `v${version}` }
}

function findTarball(dist: string, name: string, version: string): string {
  const expected = packFileName(name, version)
  const tarballs = readdirSync(dist).filter(file => file.endsWith('.tgz'))
  if (tarballs.length === 0) {
    fail(`--dist ${dist} 里没有 tarball：先跑 npm pack ${name}@${version} --pack-destination ${dist}（资产要 registry 上的官方包，不要本地重新打包）`)
  }
  if (tarballs.length > 1) {
    fail(`--dist ${dist} 里有多个 tarball（${tarballs.join('、')}）：一次发版只该有一个`)
  }
  const first = tarballs[0]
  if (first === undefined) fail(`--dist ${dist} 里没有 tarball`)
  if (first !== expected) {
    fail(`tarball 文件名与资产惯例不一致：实际 ${first}，期望 ${expected}`)
  }
  return join(dist, first)
}

function npmmirrorLine(mirror: VersionDoc, registryDocs: RegistryDoc): string {
  if (mirror.ok) {
    const shasum = mirror.doc.dist?.shasum
    if (shasum && registryDocs.dist?.shasum && shasum !== registryDocs.dist.shasum) {
      return `可下载，但 \`dist.shasum\` 与上游不一致（镜像 \`${shasum}\` / 上游 \`${registryDocs.dist.shasum}\`）`
    }
    return `可下载（\`dist.shasum\` 与上游一致）`
  }
  if (mirror.status === 404) return '尚未可下载（HTTP 404；镜像同步步骤只告警不阻断发布，镜像会继续后台回源）'
  if (mirror.status) return `查询失败（HTTP ${mirror.status}）`
  return `查询失败（${mirror.reason ?? '未知错误'}）`
}

function runUrl(): string | undefined {
  const slug = process.env.GITHUB_REPOSITORY
  const id = process.env.GITHUB_RUN_ID
  if (!slug || !id) return undefined
  return `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${slug}/actions/runs/${id}`
}

function today(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

/** tarball 的本地事实（sha1 与 registry 的 dist.shasum 对照、sha512 与 dist.integrity 对照）。 */
export interface TarballInfo {
  name: string
  size: number
  sha256: string
  sha1: string
  sha512: string
  shasumMatches?: boolean
  integrityMatches?: boolean
}

/** `buildNotes` 的入参。 */
export interface NotesInput {
  version: string
  tag: string
  slug: string
  section: string
  tarball: { name: string }
  tarballInfo: TarballInfo
  registryDoc: RegistryDoc
  mirrorLine: string
}

// 生成 notes：README 链接 + CHANGELOG 段原文 + 发布产物段（与手工版同形）。
function buildNotes({ version, tag, slug, section, tarball, tarballInfo, registryDoc, mirrorLine }: NotesInput): string {
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com'
  const readme = slug ? `安装与用法见 [README](${server}/${slug}/blob/${tag}/README.md)。\n\n` : ''
  const run = runUrl()
  const files = registryDoc.dist?.fileCount ? ` / ${registryDoc.dist.fileCount} 个文件` : ''
  const bullets = [
    `- \`${tarball.name}\` —— npm 上 ${version} 的官方 tarball，${humanSize(tarballInfo.size)}${files}，sha256 \`${tarballInfo.sha256}\`（registry 记录的 shasum 为 \`${registryDoc.dist?.shasum}\`，sha512 integrity 与 \`dist.integrity\` ${tarballInfo.integrityMatches ? '一致' : '不一致'}）。`,
    `- \`${tag}-release-report.md\` —— 发版核对报告：版本与提交、npm registry 的 \`gitHead\` / \`dist.shasum\` / \`dist.integrity\`、npmmirror 镜像核对、两个资产的 sha256 与上传后回读。`,
    `- 发布核对：${run ? `[release 工作流 run ${process.env.GITHUB_RUN_ID}](${run})（本 Release 由同一条 run 的 \`release\` job 在 \`publish\` job 成功后创建）` : 'release 工作流（本 Release 由同一条 run 的 `release` job 在 `publish` job 成功后创建）'}；npmmirror ${mirrorLine}。`,
    '- 说明：本 Release 由 `.github/workflows/release.yml` 在 `npm publish` + npmmirror 同步之后自动创建并上传资产；标题、notes 与核对报告由 `scripts/release-assets.ts` 按 CHANGELOG 与 registry 记录生成，不再手工补。',
  ]
  return `${readme}${section}\n\n## 发布产物\n\n${bullets.join('\n')}\n`
}

/** `buildReport` 的入参。 */
export interface ReportInput {
  name: string
  version: string
  tag: string
  slug: string
  tarball: { name: string }
  tarballInfo: TarballInfo
  registryDoc: RegistryDoc
  mirrorLine: string
  declared: string
}

function buildReport({ name, version, tag, slug, tarball, tarballInfo, registryDoc, mirrorLine, declared }: ReportInput): string {
  const distMeta = registryDoc.dist ?? {}
  const headSha = process.env.GITHUB_SHA
  const provenance = distMeta.attestations?.provenance?.predicateType
  const gitHead = registryDoc.gitHead
  const rows = [
    ['`' + tarball.name + '`', `${humanSize(tarballInfo.size)}${distMeta.fileCount ? ` / ${distMeta.fileCount} 个文件` : ''}`, '`' + tarballInfo.sha256 + '`'],
    ['`' + tag + '-release-report.md`', '本文件', '上传后由「资产回读」步骤比对 GitHub digest（见第 4 节）'],
  ].map(cells => `| ${cells.join(' | ')} |`)
  const lines = [
    `# ${tag} 发版核对报告`,
    '',
    `- 日期：${today()}（Asia/Shanghai）`,
    `- 仓库：${slug ? `<https://github.com/${slug}>` : '（未提供）'}`,
    `- 发布提交：${declared}`,
    `- tag：\`${tag}\`（由 release workflow 的 \`release\` job 检出；\`gh release create --verify-tag\` 校验远端已有该 tag）`,
    `- npm：\`${name}@${version}\``,
    '',
    '## 1. 版本与提交',
    '',
    `- \`package.json\`：\`"version": "${version}"\``,
    `- registry \`gitHead\`：\`${gitHead ?? '（registry 未记录）'}\`${gitHead && headSha ? `（与工作流检出提交 \`${headSha}\` ${gitHead === headSha ? '一致' : '不一致，注意 tag 是否指向发布提交'}）` : ''}`,
    `- 版本口径（package.json / README 点位 / CHANGELOG 首条）由 \`publish\` job 的 \`pnpm run check:version\` 校验`,
    ...(runUrl() ? [`- workflow run：<${runUrl()}>`] : []),
    '',
    '## 2. 资产',
    '',
    '| 资产 | 大小 | sha256 |',
    '|---|---|---|',
    ...rows,
    '',
    '## 3. npm registry 与镜像',
    '',
    `- \`dist.shasum\`（sha1）：\`${distMeta.shasum}\``,
    `- \`dist.integrity\`（sha512）：\`${distMeta.integrity}\`${tarballInfo.integrityMatches ? '' : '（与本地 tarball 计算值不一致！）'}`,
    ...(distMeta.fileCount ? [`- \`dist.fileCount\`：${distMeta.fileCount}`] : []),
    ...(provenance ? [`- \`dist.attestations.provenance.predicateType\`：\`${provenance}\`（provenance 已签名）`] : []),
    `- 本地 tarball 一致性：sha1 \`${tarballInfo.sha1}\` ${tarballInfo.shasumMatches ? '=' : '≠'} \`dist.shasum\`；sha512 ${tarballInfo.integrityMatches ? '=' : '≠'} \`dist.integrity\`（不一致时本脚本在生成阶段直接失败，不会走到上传）`,
    `- npmmirror：${mirrorLine}`,
    '',
    '## 4. 上传回读',
    '',
    '- 上传后由同一 job 执行 `node scripts/release-assets.ts --verify`：用 `gh release view --json assets` 读 GitHub 记录的 `digest` 与 `size`，与本地两个资产的 sha256 逐项比对；资产缺失、大小不一致、哈希不一致分别判失败，便于区分「资产问题」与「Release 不存在」。',
    '',
  ]
  return lines.join('\n')
}

async function generate(options: ReleaseArgs): Promise<void> {
  const { pkg, name, version, tag } = loadPackage(options)
  const dist = resolve(process.cwd(), options.dist)
  const section = changelogSection(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version)
  if (!section) fail(`CHANGELOG.md 里找不到 \`## ${version}\` 段：notes 直接取该段，缺了就不发`)

  const tarballPath = findTarball(dist, name, version)
  const tarball: TarballInfo = {
    name: packFileName(name, version),
    size: readFileSync(tarballPath).length,
    sha256: sha(tarballPath, 'sha256', 'hex'),
    sha1: sha(tarballPath, 'sha1', 'hex'),
    sha512: `sha512-${sha(tarballPath, 'sha512', 'base64')}`,
  }

  const registry = await fetchVersionDoc(name, version, REGISTRY)
  if (!registry.ok) {
    fail(
      `registry 上拿不到 ${name}@${version} 的版本元数据（${registry.status ? `HTTP ${registry.status}` : registry.reason}）：notes 里的 shasum、tarball 一致性校验都要它；确认 npm publish 已成功、版本端点可下载后再跑`,
    )
  }
  const registryDoc = registry.doc
  tarball.shasumMatches = tarball.sha1 === registryDoc.dist?.shasum
  tarball.integrityMatches = tarball.sha512 === registryDoc.dist?.integrity
  if (!tarball.shasumMatches) {
    fail(`本地 tarball 与 registry 记录不一致：sha1 ${tarball.sha1} ≠ dist.shasum ${registryDoc.dist?.shasum}（资产应为 registry 上的官方包）`)
  }
  if (!tarball.integrityMatches) {
    fail(`本地 tarball 与 registry 记录不一致：sha512 ${tarball.sha512} ≠ dist.integrity ${registryDoc.dist?.integrity}`)
  }

  const mirror = await fetchVersionDoc(name, version, MIRROR)
  const mirrorLine = npmmirrorLine(mirror, registryDoc)
  const slug = repoSlug(pkg)
  const declared = process.env.GITHUB_SHA ? `\`${process.env.GITHUB_SHA}\`` : '（本地预演，无 GITHUB_SHA）'
  const notes = buildNotes({ version, tag, slug, section: section.section, tarball, tarballInfo: tarball, registryDoc, mirrorLine })

  const notesFile = join(dist, 'release-notes.md')
  const titleFile = join(dist, 'release-title.txt')
  const reportFile = join(dist, `${tag}-release-report.md`)
  writeFileSync(notesFile, notes)
  writeFileSync(titleFile, `${section.title}\n`)
  writeFileSync(reportFile, buildReport({ name, version, tag, slug, tarball, tarballInfo: tarball, registryDoc, mirrorLine, declared }))

  const relative = (file: string): string => file.slice(dist.length + 1)
  console.log(`release-assets：标题 ${section.title}`)
  console.log(
    `release-assets：${tarball.name}（${humanSize(tarball.size)}，sha256 ${tarball.sha256}）与 registry 的 dist.shasum / dist.integrity 一致`,
  )
  console.log(`release-assets：npmmirror ${mirrorLine}`)
  console.log(`release-assets：已写 ${relative(notesFile)}、${relative(titleFile)}、${relative(reportFile)}`)
}

function firstLine(text: string | undefined): string {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)[0] ?? ''
}

/** GitHub Release 资产（`gh release view --json assets` 的读取面）。 */
interface ReleaseAsset {
  name?: string
  digest?: string
  size?: number
  state?: string
}

function verify(options: ReleaseArgs): void {
  const { name, version, tag } = loadPackage(options)
  const dist = resolve(process.cwd(), options.dist)
  const expected = [packFileName(name, version), `${tag}-release-report.md`]
  const local = expected.map(file => {
    const path = join(dist, file)
    let size: number
    try {
      size = readFileSync(path).length
    } catch (error) {
      const fields = errorFieldsOf(error)
      fail(`本地缺少待回读的资产 ${path}（${fields.code ?? fields.message}）：--verify 要在同一个 --dist 目录上跑`)
    }
    return { name: file, size, sha256: sha(path, 'sha256', 'hex') }
  })

  let raw: string
  try {
    raw = execFileSync('gh', ['release', 'view', tag, '--json', 'tagName,assets'], { encoding: 'utf8', env: process.env })
  } catch (error) {
    const fields = errorFieldsOf(error)
    fail(`读不到 GitHub Release ${tag}（gh release view 退出码 ${fields.status ?? '?'}）：${firstLine(fields.stderr)}——这是 Release 侧问题，不是资产内容问题`)
  }
  const remote = (JSON.parse(raw) as { assets?: ReleaseAsset[] }).assets ?? []
  const problems: string[] = []
  const lines = ['| 资产 | 大小 | 本地 sha256 | GitHub digest |', '|---|---|---|---|']
  for (const asset of local) {
    const found = remote.find(item => item.name === asset.name)
    if (!found) {
      problems.push(`资产缺失：${asset.name}（Release 上只有 ${remote.map(item => item.name).join('、') || '无资产'}）`)
      continue
    }
    lines.push(`| \`${asset.name}\` | ${humanSize(asset.size)} | \`${asset.sha256}\` | \`${found.digest ?? '—'}\` |`)
    if (found.state && found.state !== 'uploaded') problems.push(`资产未处于 uploaded 状态：${asset.name}（state=${found.state}）`)
    if (found.size !== asset.size) problems.push(`资产大小不一致：${asset.name}（GitHub ${found.size} B / 本地 ${asset.size} B）`)
    const digest = String(found.digest ?? '').replace(/^sha256:/, '')
    if (digest && digest !== asset.sha256) problems.push(`资产 sha256 不一致：${asset.name}（GitHub ${digest} / 本地 ${asset.sha256}）`)
    if (!digest) problems.push(`GitHub 没有返回 ${asset.name} 的 digest，无法回读校验`)
  }
  console.log(lines.join('\n'))
  if (problems.length > 0) fail(`回读校验失败：\n- ${problems.join('\n- ')}`)
  console.log(`release-assets：回读校验通过——${tag} 的两个资产 digest 与本地 sha256 一致`)
}

const options = parseArgs(process.argv.slice(2))
if (options.verify) verify(options)
else await generate(options)

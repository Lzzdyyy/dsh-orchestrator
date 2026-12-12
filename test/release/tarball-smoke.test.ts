// P2 发布冒烟：把当前工作树按 `files` 真实打包，解包后验证「安装态」——不是验证源码树。
//
// 为什么必须打 tarball 而不是直接读仓库：workspace 拆包后最容易坏的是**发布闭包**——
//   - `lib/**` 的相对 import 指向没进包的文件；
//   - 随包 `scripts/workspace-index.ts` 依赖 `packages/**` 源码，而 `files` 漏了它；
//   - `exports`/`main`/`dsh` 指向的目标没被打进 tarball；
//   - 依赖里混进 `workspace:` 协议（安装方无法解析）。
// 这些在仓库里跑测试全绿也可能照样发不出去（P1 评审的 HIGH 级发现就是这么来的）。
//
// 闭包验证方式：解包到 `<repo>/node_modules/.pack-smoke-*`，让裸依赖（zod/ts-pattern）沿目录向上
// 解析到仓库 node_modules；再真正 `import()` 入口、调用配置归一化、跑旧的 workspace-index 绝对路径。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../../scripts/lib.ts'

interface PackedFile { path: string; size: number }
interface PackResult { filename: string; files: PackedFile[] }

/** 解包后的发布面（一次打包、多个用例共享，避免每个用例都跑 npm pack）。 */
interface Unpacked {
  dir: string
  pkg: Record<string, unknown>
  paths: Set<string>
  cleanup: () => void
}

/** `files` 白名单下必须真实出现在 tarball 里的路径（`.dsh-package-root` 是 workspace 源码态根标记）。 */
const REQUIRED_PACKED = [
  'package.json', '.dsh-package-root', 'lib/index.js', 'lib/preset-tools.js', 'lib/scripts/workspace-index.js',
  'lib/packages/pack/src/skill-bundled.js', 'dist/client.js', 'cordis.patch.yml', 'scripts/workspace-index.ts',
  'packages/runtime-task/src/workspace/scan.ts', 'locale/zh.json', 'locale/en.json', 'icon.svg',
] as const

const TEMP_PARENT = join(ROOT, 'node_modules')

function packAndUnpack(): Unpacked {
  assert.ok(existsSync(join(ROOT, 'lib/index.js')), '缺少 lib/：先跑 pnpm run build:server 再跑发布冒烟')
  const work = mkdtempSync(join(TEMP_PARENT, '.pack-smoke-'))
  const tarballDir = join(work, 'tarball')
  const extractDir = join(work, 'unpacked')
  mkdirSync(tarballDir, { recursive: true }); mkdirSync(extractDir, { recursive: true })
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tarballDir], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' })
  assert.equal(packed.status, 0, `npm pack 失败：${packed.stderr}`)
  const results: unknown = JSON.parse(packed.stdout)
  assert.ok(Array.isArray(results) && results.length === 1, 'npm pack --json 应只产出一个 tarball')
  const result = results[0] as PackResult
  assert.equal(typeof result.filename, 'string')
  // 用相对路径 + cwd：Windows 的 GNU tar 会把 `C:\...` 当成 `host:path` 远程归档（Cannot connect to C:）。
  execFileSync('tar', ['-xzf', join('tarball', result.filename), '-C', 'unpacked'], { cwd: work })
  const dir = join(extractDir, 'package')
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
  const paths = new Set(result.files.map(file => file.path))
  return { dir, pkg, paths, cleanup: () => rmSync(work, { recursive: true, force: true }) }
}

/** tarball 内某个相对路径的文件全文。 */
function readPacked(unpacked: Unpacked, path: string): string {
  return readFileSync(join(unpacked.dir, path), 'utf8')
}

/** 递归列出包内相对路径（跳过依赖目录；tarball 里不会出现 node_modules）。 */
function walk(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`])
}

const unpacked = packAndUnpack()
test.after(() => unpacked.cleanup())

test('tarball 必备资产齐全（`files` 白名单真正生效）', () => {
  for (const path of REQUIRED_PACKED) {
    assert.ok(unpacked.paths.has(path), `tarball 缺少 ${path}`)
  }
  assert.ok(!unpacked.paths.has('src/index.ts'), '源码 src/ 不应直接随包发布（只发编译产物 lib/src/）')
  assert.ok(unpacked.paths.has('lib/src/index.js'), 'v1 内核随包发布（exports[./kernel] 指向它）')
})

test('`exports`/`main` 目标都在 tarball 里，且 9 个键不变', () => {
  const pkg = unpacked.pkg
  assert.equal(pkg.main, './lib/index.js')
  const exportsField = pkg.exports as Record<string, unknown>
  assert.deepEqual(Object.keys(exportsField).sort(), [
    '.', './client', './cordis.patch.yml', './icon', './kernel', './locale/*.json', './package.json', './preset-tools', './skill-bundled',
  ])
  for (const [key, target] of Object.entries(exportsField)) {
    if (key === './locale/*.json') {
      for (const locale of ['zh.json', 'en.json']) {
        assert.ok(unpacked.paths.has(`locale/${locale}`), `locale 目标缺失：locale/${locale}`)
      }
      continue
    }
    assert.equal(typeof target, 'string', `exports[${key}] 应是字符串目标`)
    const path = String(target).replace(/^\.\//, '')
    assert.ok(unpacked.paths.has(path), `exports[${key}] 指向未打包文件：${path}`)
  }
  const dsh = pkg.dsh as { bundle?: { patch?: string }; client?: { platform?: string; inject?: string[] } }
  assert.ok(dsh.bundle?.patch !== undefined && unpacked.paths.has(dsh.bundle.patch.replace(/^\.\//, '')))
  assert.equal(dsh.client?.platform, 'web'); assert.ok((dsh.client?.inject?.length ?? 0) > 0)
})

test('`files` 必备资产与根标记进包，依赖里没有 workspace 协议', () => {
  const files = unpacked.pkg.files as string[]
  for (const required of ['lib/', 'dist/', 'packs/', 'skills/', 'packages/', 'scripts/', '.dsh-package-root', 'cordis.patch.yml']) {
    assert.ok(files.includes(required), `files 白名单缺少 ${required}`)
  }
  const deps = {
    ...(unpacked.pkg.dependencies as Record<string, string> | undefined),
    ...(unpacked.pkg.devDependencies as Record<string, string> | undefined),
  }
  const workspaceProtocol = Object.entries(deps).filter(([, range]) => typeof range === 'string' && range.startsWith('workspace:'))
  assert.deepEqual(workspaceProtocol, [], '发布包不能依赖 workspace: 协议')
})

test('随包 `lib/**` 的相对 import 全部在包内闭合', () => {
  const missing: string[] = []
  // 去掉注释再扫：源码注释里出现过 `from './deps.ts'` 的示例，不能当成真实 import。
  const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const path of unpacked.paths) {
    if (!path.startsWith('lib/') || !path.endsWith('.js')) continue
    const source = code(readPacked(unpacked, path))
    for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
      const specifier = match[1]
      if (specifier === undefined) continue
      const resolved = resolve(unpacked.dir, path, '..', specifier)
      if (!resolved.startsWith(resolve(unpacked.dir)) || !existsSync(resolved)) missing.push(`${path} → ${specifier}`)
    }
  }
  assert.deepEqual(missing, [], `发布闭包断裂：${missing.join('、')}`)
})

test('安装态入口 / 配置页 / 工具注册表都可加载', async () => {
  const load = async (path: string): Promise<unknown> => import(pathToFileURL(join(unpacked.dir, path)).href)
  const main = await load('lib/index.js') as Record<string, unknown>
  assert.equal(typeof main.apply, 'function'); assert.equal(typeof main.name, 'string')
  assert.ok(Array.isArray(main.inject))
  const preset = await load('lib/preset-tools.js') as Record<string, unknown>
  assert.equal(typeof preset.apply, 'function')
  const bundled = await load('lib/packages/pack/src/skill-bundled.js') as { BUNDLED_SKILL_NAMES?: unknown }
  assert.ok(Array.isArray(bundled.BUNDLED_SKILL_NAMES) && bundled.BUNDLED_SKILL_NAMES.length > 0, '随包技能清单应非空')
  // 配置页加载覆盖 config-schema 的 createRequire 锚点。
  const config = await load('lib/packages/surfaces-host/src/config.js') as { loadConfig: (raw: unknown) => Record<string, unknown> }
  assert.equal(typeof config.loadConfig, 'function')
  const normalized = config.loadConfig({})
  assert.equal(normalized.workerPreset, 'dsh-orchestrator-worker'); assert.equal(typeof normalized.staleMinutes, 'number')
  const tools = await load('lib/packages/surfaces-tools/src/tools.js') as { createTools?: unknown }
  assert.equal(typeof tools.createTools, 'function')
  const registry = (tools.createTools as (deps: unknown) => Array<{ name: string }>)({ db: {}, config: config.loadConfig({}) })
  assert.equal(registry.length, 12); assert.ok(registry.map(tool => tool.name).includes('task_query'))
})

test('安装态执行 workspace-index（旧 brief 的 .ts 绝对路径在 link 安装下仍可跑）', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pack-home-'))
  try {
    const run = (script: string): unknown =>
      // 用参数数组交给子进程，避免 shell 拼接引号（Windows 下旧 brief 的绝对路径含反斜杠）。
      JSON.parse(execFileSync(process.execPath, [script, '[]'], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home } }))
    // 新入口：编译产物，位于 node_modules 下也能直接跑（Node 不允许对 node_modules 里的 .ts 做类型擦除）。
    assert.deepEqual(run(join(unpacked.dir, 'lib/scripts/workspace-index.js')), { entries: [] })
    // 旧 brief：link 安装时绝对路径指向源码树（不在 node_modules 下），.ts 仍可执行。
    assert.deepEqual(run(join(ROOT, 'scripts/workspace-index.ts')), { entries: [] })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('随包技能/能力包目录非空、源码子树完整（运行时读磁盘）', () => {
  const skills = readdirSync(join(unpacked.dir, 'skills'))
  assert.ok(skills.length > 0)
  // v1 新布局：skills/coordinator 与 skills/worker 是 skill-filesystem 的 customSkillDirs 根，
  // 根下再按技能分目录；旧布局的技能仍是一级 <name>/SKILL.md。
  const grouped = new Set(['coordinator', 'worker'])
  for (const name of skills) {
    if (grouped.has(name)) {
      const nested = readdirSync(join(unpacked.dir, 'skills', name))
      assert.ok(nested.length > 0, `技能组 ${name} 不能为空`)
      for (const child of nested) {
        assert.ok(statSync(join(unpacked.dir, 'skills', name, child, 'SKILL.md')).isFile(), `技能 ${name}/${child} 缺 SKILL.md`)
      }
      continue
    }
    assert.ok(statSync(join(unpacked.dir, 'skills', name, 'SKILL.md')).isFile(), `技能 ${name} 缺 SKILL.md`)
  }
  assert.ok(readdirSync(join(unpacked.dir, 'packs')).length > 0)
  // workspace-index 依赖 packages/** 源码。
  const packed = walk(unpacked.dir)
  assert.ok(packed.includes('packages/kernel/src/package-root.ts')); assert.ok(packed.includes('packages/runtime-core/src/ledger.ts'))
  assert.ok(packed.includes('packages/surfaces-host/src/config.ts'))
})

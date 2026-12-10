import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { CLIENT_SIZE_LIMIT, collectClientSizeProblems, formatSize } from '../../scripts/check-client-size.mjs'
import { canSpawnWithPipes, PIPE_SPAWN_SKIP_REASON } from '../helpers.ts'

// P7 构建契约：只断言「vite 产出的 dist/client.js 符合平台契约」。
// T7.1 立契约（空壳产物）；T7.2 搬完源码后同一批断言继续成立，另加「产物里真有 UI」与
// 「apply 注册 4 个槽位」「__test 出口保留」三条，防止搬完只留下空壳。
// UI 行为的不变量仍由 test/client/client.test.js 覆盖（T7.3 才拆成 client-source.test.js）。
const root = new URL('../../', import.meta.url)
const distPath = new URL('../../dist/client.js', import.meta.url)
const mapPath = new URL('../../dist/client.js.map', import.meta.url)
const entryPath = new URL('../../client/src/index.ts', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const artifact = readFileSync(distPath, 'utf8')

// 与 test/client/client.test.js 同款的 loader 垫片：只够让产物在 vm 里注册一次 factory。
interface LoadedFactory {
  id: string
  inject: string[]
  apply: (ctx: unknown) => void
  __test: Record<string, unknown>
}

const loadArtifact = (): { loadedIds: string[]; loaded: LoadedFactory } => {
  const loadedIds: string[] = []
  let loaded: LoadedFactory | undefined
  // 产物里的 `require` 是宿主注入的模块表查找：react / react/jsx-runtime 都走它（external）。
  const requireFn = (spec: string): Record<string, unknown> => (spec === 'react/jsx-runtime'
    ? { jsx: () => ({}), jsxs: () => ({}), Fragment: 'Fragment' }
    : {
      createElement: () => ({}),
      useState: (initial: unknown) => [initial, () => {}],
      useRef: (initial: unknown) => ({ current: initial }),
      useCallback: (fn: unknown) => fn,
      useEffect: () => {},
      useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
      useDebugValue: () => {},
    })
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ id, factory }: { id: string; factory: (require: typeof requireFn) => Omit<LoadedFactory, 'id'> }) => { loadedIds.push(id); loaded = { id, ...factory(requireFn) } },
      },
    },
  }
  vm.runInNewContext(artifact, sandbox)
  assert.ok(loaded, '产物应注册一次 factory')
  return { loadedIds, loaded }
}

test('构建脚本：vite 是 pin 住的 devDependency，build/pretest/check:client 都指向产物', () => {
  assert.match(pkg.devDependencies?.vite ?? '', /^\d+\.\d+\.\d+$/, 'vite 必须 pin 精确版本（不用 ^ / ~），避免产物漂移')
  assert.equal(pkg.scripts.build, 'vite build --config vite.client.config.mjs')
  // pretest 先类型门禁、再构建（否则契约测试读的是旧产物），再过体积闸门（工作台 v1：dist ≤ 148 KiB），最后跑文档预算。
  assert.equal(pkg.scripts.pretest, 'pnpm run typecheck && pnpm run build && pnpm run build:server && node scripts/check-client-size.mjs && pnpm run check:docs',
    'pnpm test 前必须类型检查 + 构建（客户端与服务端产物）+ 体积闸门 + 检查文档')
  assert.equal(pkg.scripts['check:docs'], 'node scripts/check-docs.mjs')
  assert.equal(pkg.scripts['check:client'], 'node --check dist/client.js')
  assert.equal(pkg.scripts['check:client-size'], 'node scripts/check-client-size.mjs')
  // 发布前把四个闸门都跑一遍（体积闸门也在其中，不能只靠 pretest）。
  assert.match(pkg.scripts.prepublishOnly, /check:client-size/)
  // dist/ 不入库：构建产物只活在本地/CI 工作区，避免 500 KB 的 sourcemap 进每次 diff 与评审。
  // 因此「需要产物」的场景必须现建——测试靠 pretest，npm pack / npm publish 靠 prepack。
  assert.match(readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8'), /^\/dist\/$/m,
    'dist/ 必须被 .gitignore 忽略（构建产物不入库）')
  assert.match(readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8'), /^\/lib\/$/m,
    'lib/ 必须被 .gitignore 忽略（服务端构建产物不入库）')
  assert.equal(pkg.scripts.prepack, 'pnpm run build && pnpm run build:server',
    'npm pack / publish 前必须现建客户端与服务端产物（仓库里没有 dist/、lib/）')
})

test('P2-5 体积预算：dist/client.js ≤ 228 KiB（工作台 v1 148 KiB，0.32.0 能力包 160 KiB，0.35.0 引用 chip 164 KiB，关系图两轮 168 → 172 → 176 KiB，0.37.0 界面系统重做 200 KiB，0.52.0 角色编辑器 212 KiB，结构收敛重构 214 KiB，React 走宿主模块表 + zustand + 面板按视图拆分 228 KiB），闸门脚本可单独执行且给可读结论', () => {
  // 机器可判定：228 KiB 预算写死在脚本里，产物超了 CI 直接红（不是「看着差不多」）。
  assert.equal(CLIENT_SIZE_LIMIT, 228 * 1024)
  const size = statSync(distPath).size
  assert.ok(size <= CLIENT_SIZE_LIMIT, `dist/client.js ${formatSize(size)} 超出预算 ${formatSize(CLIENT_SIZE_LIMIT)}`)
  // 纯函数口径：预算内空数组、超预算给两条（超了多少 + 怎么回去）、产物缺失也算问题。
  assert.deepEqual(Array.from(collectClientSizeProblems({ bytes: CLIENT_SIZE_LIMIT })), [])
  const over = collectClientSizeProblems({ bytes: CLIENT_SIZE_LIMIT + 1 })
  assert.equal(over.length, 2)
  assert.match(over[0], /超出预算/)
  assert.match(over[1], /删重复渲染/)
  assert.match(collectClientSizeProblems({ bytes: 0 })[0], /先跑/)
  // 构建配置真的开了 minify（默认 esbuild），且留了 CLIENT_MINIFY=0 的可读产物旁路。
  const viteConfig = readFileSync(new URL('../../vite.client.config.mjs', import.meta.url), 'utf8')
  assert.match(viteConfig, /minify: process\.env\.CLIENT_MINIFY === '0' \? false : 'esbuild'/)
  assert.match(viteConfig, /sourcemap: true/, 'minify 后必须保留 sourcemap（线上排查靠它）')
})

test('包管理器：固定 pnpm 版本，提交 pnpm 锁文件且不再有 package-lock.json', () => {
  // 迁移 npm → pnpm 的契约：packageManager 是唯一真源（corepack / pnpm/action-setup 都读它），
  // 必须 pin 精确版本，否则不同机器装出不同依赖树。
  assert.match(pkg.packageManager ?? '', /^pnpm@\d+\.\d+\.\d+$/, 'packageManager 必须是 pnpm@<精确版本>')
  assert.ok(existsSync(new URL('../../pnpm-lock.yaml', import.meta.url)), 'pnpm-lock.yaml 必须入库（CI 用 --frozen-lockfile）')
  assert.ok(!existsSync(new URL('../../package-lock.json', import.meta.url)), 'package-lock.json 已废弃，不要再提交')
})

test('产物落盘：dist/client.js 与 dist/client.js.map 都存在且非空', () => {
  assert.ok(existsSync(distPath), 'dist/client.js 不存在：先跑 pnpm run build')
  assert.ok(existsSync(mapPath), 'dist/client.js.map 不存在：sourcemap 必须成对产出')
  assert.ok(statSync(distPath).size > 0)
  assert.ok(statSync(mapPath).size > 0)
  assert.match(artifact, /\/\/# sourceMappingURL=client\.js\.map\s*$/, '产物末尾应指向同名 sourcemap')
})

test('产物是 classic script：顶层没有 import/export（平台用 <script> 直接加载）', () => {
  assert.doesNotMatch(artifact, /^\s*(?:import|export)\s/m)
  // vm.runInNewContext 按 script 解析；产物若有顶层 import/export 会在这里直接抛 SyntaxError。
  assert.doesNotThrow(() => new vm.Script(artifact))
})

test('产物语法：node --check 通过', t => {
  // 这条断言必须真起子进程（`node --check` 才是发布闸门 `check:client` 的口径），
  // 但受限沙箱禁止带管道 spawn 子进程（EPERM）——那是环境限制，不是产物问题。
  // 能力探测不过就显式 skip 并写清原因；能力可用（本地全权 / CI）时照常真跑，覆盖不减。
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  execFileSync(process.execPath, ['--check', fileURLToPath(distPath)], { stdio: 'pipe' })
})

test('产物注册 factory：__ModuleLoader__.load 恰好一次，id 等于 package.json 的 name', () => {
  assert.match(artifact, /__ModuleLoader__\.load\(/)
  const { loadedIds } = loadArtifact()
  assert.equal(loadedIds.length, 1, '客户端应只调用一次 window.__ModuleLoader__.load')
  assert.equal(loadedIds[0], pkg.name, '模块 id 必须等于包名（平台 client-modules 按包名索引）')
})

test('产物工厂形状：factory 返回 { inject, apply }，inject 覆盖三个客户端服务', () => {
  const { loaded } = loadArtifact()
  assert.ok(Array.isArray(loaded.inject))
  for (const service of ['slots', 'layout', 'uiWorkspace']) {
    assert.ok(loaded.inject.includes(service), `inject 缺 ${service}`)
  }
  assert.equal(typeof loaded.apply, 'function')
  // T7.2 起 apply 会注册真实 UI：给最小 ctx 应能跑完，且任务面板/启动器/能力包入口都注册上。
  const registered: Array<{ spec: { name: string; key?: string }; component: unknown }> = []
  const ctx = {
    slots: {
      inject: (_name: string, factory: () => unknown) => { factory(); return () => {} },
      register: (spec: { name: string; key?: string }, component: unknown) => { registered.push({ spec, component }); return () => {} },
    },
    layout: { selectPanel: () => {} },
    uiWorkspace: { openSession: () => {} },
    get: () => undefined,
    effect: (callback: () => unknown) => { const dispose = callback(); if (typeof dispose === 'function') dispose() },
  }
  assert.doesNotThrow(() => loaded.apply(ctx))
  const slots = registered.map(row => row.spec.name)
  assert.deepEqual(slots, [
    'main', 'main', 'sidebar.panellist', 'main', 'sidebar.panellist', 'main', 'sidebar.panellist',
    'conversation.header.leading', 'conversation.chat.turnTail',
  ])
  assert.deepEqual(registered.filter(row => row.spec.name === 'main').map(row => row.spec.key).sort(),
    ['capability-packs', 'expert-roles', 'orchestrator', 'orchestrator-launcher'])
})

test('产物不是空壳：UI、样式表与 __test 出口都真的打进了 dist/client.js', () => {
  // 空壳产物 341 B；P2-5 开 minify 前 129.9 KB，之后 77.6 KB。这条阈值只是「别把 UI 弄丢」的粗护栏，
  // 精确预算由上面的 check-client-size（工作台 v1 起 148 KiB）守；minify 会压掉空白但不改字符串字面量。
  assert.ok(statSync(distPath).size > 35_000, `产物只有 ${statSync(distPath).size} B，像是空壳`)
  for (const marker of ['orch-shell', 'orch-drawer', 'orch-skeleton', 'createMainViewGate', 'open-main', 'orch-wb-nav']) {
    assert.ok(artifact.includes(marker), `产物缺少 UI 标记 ${marker}`)
  }
  // CSS 走 ?inline 内联：构建后整张表以字符串形式出现在产物里（minify 会把 `.orch-shell {` 压成 `.orch-shell{`）。
  assert.ok(artifact.includes('.orch-shell{') || artifact.includes('.orch-shell {'), '样式表未内联进产物（?inline 失效？）')
  assert.ok(artifact.includes('@keyframes orch-shimmer'))
  // __test 出口保留（T7.2 验收点：单测经它验纯逻辑与闸门）。
  const { loaded } = loadArtifact()
  assert.deepEqual(Object.keys(loaded.__test).sort(), [
    'AutomationsPage', 'Dock', 'GroupPage', 'GroupsPage', 'OverviewPage', 'PageNav', 'ReviewPage',
    'STYLE_TEXT', 'SchedulePage', 'TONE_COLOR', 'WORKBENCH_PAGES', 'artifactDate', 'artifactProject', 'automationStateLabel',
    'chipOpenTargetOf', 'chipStateOf', 'chipTooltipOf', 'chipViewOf', 'chipVisibleTitle', 'coordinatorSummaryOf', 'countTasks',
    'createFocusRequest', 'createMainNavPoller', 'createMainViewGate', 'createNavNotice', 'createTaskFeed',
    'dateKeyOf',
    'fileAddressOf', 'fileAddressProblem', 'groupArtifacts', 'groupTasksOf', 'initialPanelState', 'isLatestTurn',
    'matchesFilter', 'matchesQuery', 'monthGrid', 'mostActiveCoordinatorOf', 'nextPlannedTask', 'panelJumpTargetOf',
    'panelStore', 'planStampOnDay', 'plannedOnDay', 'refDisplayOf',
    'refSegmentsOf', 'selectTaskChips', 'splitTaskRefs',
  ])
})

test('React 单源：源码直接 import react，构建把它留给宿主平台模块表（产物里不打包第二份 React）', () => {
  const files = readdirSync(new URL('../../client/src/', import.meta.url), { recursive: true })
    .filter(file => String(file).endsWith('.ts') || String(file).endsWith('.tsx'))
  assert.ok(files.length > 0, 'client/src/** 里应有 TS 源码')
  // T7.2 的模块边界：入口 / 装配 / 视图 / 展示件 / 样式 / 纯逻辑 / API / 闸门 / 常量。
  for (const expected of [
    'index.ts', 'client.tsx', 'views.ts', 'workbench.ts', 'ui.tsx', 'styles.ts', 'styles.css',
    'logic.ts', 'api.ts', 'gate.ts', 'nav.ts', 'constants.ts',
  ]) {
    assert.ok(existsSync(new URL(`../../client/src/${expected}`, import.meta.url)), `缺少源码文件 client/src/${expected}`)
  }
  // 源码像本地依赖一样 import react（与 dsh-context / 官方 UI 包同款），不再有运行时单源模块。
  assert.ok(!existsSync(new URL('../../client/src/runtime.js', import.meta.url)), 'runtime.js 已随宿主模块表方案删除')
  const viteConfig = readFileSync(new URL('../../vite.client.config.mjs', import.meta.url), 'utf8')
  assert.match(viteConfig, /external: PLATFORM_MODULES/, 'react / react\/jsx-runtime 必须是 external')
  assert.match(viteConfig, /'react', 'react\/jsx-runtime'/)
  // 产物里必须留着对注入 require 的两次请求：宿主那份 React 才是唯一一份（双 React 会废掉 hooks）。
  assert.match(artifact, /\("react"\)/, '产物应通过注入的 require 取 react')
  assert.match(artifact, /\("react\/jsx-runtime"\)/, '产物应通过注入的 require 取 react/jsx-runtime')
  assert.doesNotMatch(artifact, /Symbol\.for\("react\.element"\)/, '产物里不应出现被打包进来的第二份 React')
  // 入口只导出插件模块本体；`__ModuleLoader__.load({ id, factory })` 那层壳由构建的 banner / footer 生成。
  const entry = readFileSync(entryPath, 'utf8')
  assert.match(entry, /export \{ apply, inject, __test \} from '\.\/client\.tsx'/)
  assert.match(viteConfig, /banner: `window\.__ModuleLoader__\.load\(/)
  assert.match(viteConfig, /footer: 'return module\.exports; \} \}\);'/)
})

test('旧约束已作废：源码不再需要 runtime 单源，也不再由 factory 参数透传 React', () => {
  const files = readdirSync(new URL('../../client/src/', import.meta.url), { recursive: true })
    .filter(file => String(file).endsWith('.ts') || String(file).endsWith('.tsx'))
  for (const file of files) {
    const text = readFileSync(new URL(`../../client/src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /from\s*['"]\.\.?\/runtime\.js['"]/, `${file} 不应再 import runtime 单源`)
    assert.doesNotMatch(text, /provideRuntime/, `${file} 不应再写运行时单源`)
  }
})

test('生效路径不悬空：exports["./client"] 指向的文件必须真实存在于仓库', () => {
  const entry = pkg.exports['./client']
  assert.equal(typeof entry, 'string')
  const relative = entry.replace(/^\.\//, '')
  assert.ok(existsSync(new URL(relative, root)), `package.json exports["./client"] = ${entry}，但该文件不存在`)
  // 产物必须随包发布（dist/ 不入库，所以要靠 files 白名单 + prepack 现建把产物打进 tarball）：
  // 条目切到 dist 后 files 必须包含它。
  if (relative.startsWith('dist/')) {
    assert.ok(pkg.files.includes('dist/'), 'exports 指向 dist 后，files 必须包含 "dist/"')
  }
})

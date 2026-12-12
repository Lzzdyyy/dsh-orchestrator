import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { loadConfig, parseRoles } from '../../packages/surfaces-host/src/config.ts'

/** 单键归一化矩阵：同一键喂入若干输入，断言产出（用宽类型索引，键名仍是真实配置键）。 */
const expectConfig = (key: string, cases: Array<[unknown, unknown]>): void => {
  for (const [input, expected] of cases) {
    const actual = (loadConfig({ [key]: input }) as unknown as Record<string, unknown>)[key]
    assert.deepEqual(actual, expected, `${key} ← ${JSON.stringify(input)}`)
  }
}

test('loadConfig 填默认值', () => {
  const config = loadConfig({})
  assert.deepEqual([
    config.staleMinutes, config.spawnProvider, config.workerPreset, config.coordinatorSession,
    config.memoryInject, config.memoryLimit, config.snapshotRetentionDays, config.digestAt, config.digestTimeZone,
  ], [30, 'spawn', 'dsh-orchestrator-worker', undefined, true, 3, 7, '', ''])
  assert.equal(({ ...config } as Record<string, unknown>).maxActive, undefined)
})

test('记忆/快照配置合法覆盖，非法值回落', () => {
  const config = loadConfig({ memoryInject: false, memoryLimit: 7, snapshotRetentionDays: 3 })
  assert.deepEqual([config.memoryInject, config.memoryLimit, config.snapshotRetentionDays], [false, 7, 3])
  // 越下界（0 / 负数 / (0,1)）夹到下界 1，与其余数值键同一口径；非有限数仍回落默认。
  const low = loadConfig({ memoryLimit: 0, snapshotRetentionDays: -3 })
  assert.deepEqual([low.memoryLimit, low.snapshotRetentionDays], [1, 1])
  const bad = loadConfig({ memoryLimit: Number.NaN, snapshotRetentionDays: Number.NaN })
  assert.deepEqual([bad.memoryLimit, bad.snapshotRetentionDays], [3, 7])
  assert.deepEqual([loadConfig({ memoryInject: 'no' }).memoryInject, loadConfig({ memoryInject: true }).memoryInject], [true, true])
})

test('digestAt 只接受 HH:MM，非法值关闭；时区可空', () => {
  const cases: Array<[unknown, string]> = [['09:30', '09:30'], ['24:00', ''], ['9:30', ''], [930, '']]
  for (const [input, expected] of cases) assert.equal(loadConfig({ digestAt: input }).digestAt, expected, JSON.stringify(input))
  assert.equal(loadConfig({ digestAt: '09:30', digestTimeZone: 'Asia/Shanghai' }).digestTimeZone, 'Asia/Shanghai')
})

test('专家角色库 parseRoles：合法项规范成 {id,name,responsibility,worker?}，非法项丢弃', () => {
  const role = (extra = {}) => ({ id: 'review', responsibility: '只找缺陷', ...extra })
  // 空串 / 坏 JSON / 非数组 → 没有角色（不抛错）。
  assert.deepEqual(parseRoles(''), [])
  assert.deepEqual(parseRoles('{'), [])
  assert.deepEqual(parseRoles('{"id":"review"}'), [])
  // name 缺省 = id；合法 worker 只保留三键。
  const [review] = parseRoles(JSON.stringify([role({
    name: '代码审查',
    worker: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  })]))
  assert.deepEqual(review, {
    id: 'review', name: '代码审查', responsibility: '只找缺陷',
    worker: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  })
  assert.equal(parseRoles(JSON.stringify([role()]))[0].name, 'review')
  // 重复 id 只留首个。
  const duplicated = parseRoles(JSON.stringify([role({ name: '第一个' }), role({ name: '第二个' })]))
  assert.equal(duplicated.length, 1)
  assert.equal(duplicated[0].name, '第一个')
  // 非对象 / id 不合法 / 职责为空 → 整项丢弃。
  assert.deepEqual(parseRoles(JSON.stringify([
    null, 'x', [], { id: 'Bad Id', responsibility: 'x' }, { id: 'no-body', responsibility: '   ' },
  ])), [])
  // worker 缺 model → 该项没有默认路由（保留职责）。
  const noRoute = parseRoles(JSON.stringify([role({ worker: { provider: 'deepseek' } })]))[0]
  assert.equal('worker' in noRoute, false)
  assert.equal(noRoute.responsibility, '只找缺陷')
  // 配置面：空白串归一成 ''；坏串按原样保留（不阻载，解析为空）。
  assert.equal(loadConfig({ roles: '   ' }).roles, '')
  assert.equal(loadConfig({}).roles, '')
  assert.equal(loadConfig({ roles: '[bad' }).roles, '[bad')
})

test('专家角色库：配置了但 worker 形状非法的角色逐个 warn（带角色名 + 原因），保留职责只丢默认路由', () => {
  const roles = JSON.stringify([
    { id: 'review', name: '代码审查', responsibility: '只找缺陷', worker: { provider: 'deepseek' } },
    { id: 'arch', name: '架构设计', responsibility: '只做架构', worker: { provider: 'fixture', model: 'm' } },
  ])
  const warnings: string[] = []
  const config = loadConfig({ roles }, { onWarn: message => warnings.push(message) })
  // 逐角色 warn：只有 review 的 worker 非法 → 1 条，带角色名与具体原因（缺 model）。
  assert.equal(warnings.length, 1, `应只 warn 一次：${warnings.join(' / ')}`)
  assert.match(warnings[0], /代码审查/)
  assert.match(warnings[0], /缺 model/)
  // ① 该角色职责仍在 ② 该角色无默认路由 ③ 另一个合法角色不受影响。
  const [review, arch] = parseRoles(config.roles)
  assert.equal(review.responsibility, '只找缺陷')
  assert.equal('worker' in review, false)
  assert.equal(arch.responsibility, '只做架构')
  assert.deepEqual(arch.worker, { provider: 'fixture', model: 'm' })
  // 两个角色都非法 → 两条 warn（与「整串解析失败只 warn 一次」可区分：warn 次数 = 非法角色数）。
  const twoBad = JSON.stringify([
    { id: 'a', name: '甲', responsibility: 'x', worker: { provider: '', model: 'm' } },
    { id: 'b', name: '乙', responsibility: 'y', worker: { provider: 'p', model: 'm', junk: 1 } },
  ])
  const twoWarnings: string[] = []
  loadConfig({ roles: twoBad }, { onWarn: message => twoWarnings.push(message) })
  assert.equal(twoWarnings.length, 2)
  assert.match(twoWarnings[0], /「甲」/)
  assert.match(twoWarnings[0], /provider 必须是非空且无首尾空白的字符串/)
  assert.match(twoWarnings[1], /「乙」/)
  assert.match(twoWarnings[1], /不认识的键 junk/)
  // 整串 JSON 坏：仍只 warn 一次（没有角色可逐个报）。
  const broken: string[] = []
  loadConfig({ roles: '{' }, { onWarn: message => broken.push(message) })
  assert.equal(broken.length, 1)
  assert.match(broken[0], /没有解析出任何专家角色/)
  // 非字符串（如 YAML 列表）不静默归空：warn 一次并说明期望 JSON 字符串。
  const wrongType: string[] = []
  const listRoles = loadConfig({ roles: [{ id: 'review', responsibility: 'x' }] }, { onWarn: message => wrongType.push(message) })
  assert.equal(listRoles.roles, '')
  assert.equal(wrongType.length, 1)
  assert.match(wrongType[0], /期望是 JSON 字符串/)
  assert.match(wrongType[0], /array/)
})

test('loadConfig 无参/NaN/Infinity/字符串一律回落默认；标量键合法覆盖与越界夹取', () => {
  const noArg = loadConfig()
  assert.deepEqual([noArg.staleMinutes, noArg.memoryLimit], [30, 3])
  // 越下界夹到下界 1（与其余数值键同口径）；非有限数才回落默认。
  assert.equal(loadConfig({ staleMinutes: 10, memoryLimit: 0 }).staleMinutes, 10)
  const bad = loadConfig({ staleMinutes: Number.NaN, memoryLimit: Infinity, snapshotRetentionDays: '30' })
  assert.deepEqual([bad.staleMinutes, bad.memoryLimit, bad.snapshotRetentionDays], [30, 3, 7])
  expectConfig('coordinatorSession', [['s-1', 's-1'], ['', undefined], [42, undefined]])
  expectConfig('spawnProvider', [['fork', 'fork'], ['', 'spawn'], [42, 'spawn']])
  expectConfig('workerPreset', [
    ['orch-debug', 'orch-debug'], ['  orch-debug  ', 'orch-debug'],
    ['', 'dsh-orchestrator-worker'], [42, 'dsh-orchestrator-worker'],
    // 平台要求 preset id 是小写字母/数字/连字符：大写、空格、下划线、前缀连字符都不接受。
    ['Orch-Debug', 'dsh-orchestrator-worker'], ['orch debug', 'dsh-orchestrator-worker'],
    ['orch_debug', 'dsh-orchestrator-worker'], ['-orch', 'dsh-orchestrator-worker'],
  ])
  // 越界夹到边界（1–10000，与字段表同源）；非数字/非有限数回落默认。
  expectConfig('maxQueue', [[3, 3], [0, 1], [99999, 10000], ['x', 50]])
  // 越界夹到 0.1–0.95（它只是提醒阈值，和宿主压缩阈值无关）。
  expectConfig('contextPressureThreshold', [
    [0.75, 0.75], [2, 0.95], [0.01, 0.1],
    ...['0.5', 0, -1, Number.NaN, undefined, null, {}].map(badValue => [badValue, 0.4] as [unknown, unknown]),
  ])
  assert.deepEqual([loadConfig({}).maxQueue, loadConfig({}).autoResumeQueue, loadConfig({ autoResumeQueue: false }).autoResumeQueue], [50, true, false])
})

test('空闲看门狗：默认开启、巡检 5 分钟、空闲阈值 15 分钟，均可配；越界夹到 1–1440', () => {
  const config = loadConfig({})
  assert.deepEqual([config.idleWatchdog, config.watchdogIntervalMinutes, config.watchdogIdleMinutes], [true, 5, 15])
  const custom = loadConfig({ idleWatchdog: false, watchdogIntervalMinutes: 2, watchdogIdleMinutes: 45 })
  assert.deepEqual([custom.idleWatchdog, custom.watchdogIntervalMinutes, custom.watchdogIdleMinutes], [false, 2, 45])
  // 只有显式 false 才关；不传/其它值保持开。
  assert.deepEqual([loadConfig({ idleWatchdog: 'no' }).idleWatchdog, loadConfig({ idleWatchdog: true }).idleWatchdog], [true, true])
  const bad = loadConfig({ watchdogIntervalMinutes: 0, watchdogIdleMinutes: Number.NaN })
  assert.deepEqual([bad.watchdogIntervalMinutes, bad.watchdogIdleMinutes], [5, 15])
  assert.equal(loadConfig({ watchdogIntervalMinutes: '5' }).watchdogIntervalMinutes, 5)
  const clamped = loadConfig({ watchdogIntervalMinutes: 99999, watchdogIdleMinutes: 0.5 })
  assert.deepEqual([clamped.watchdogIntervalMinutes, clamped.watchdogIdleMinutes], [1440, 1])
})

test('配置面：loadConfig 不泄漏未声明的键（0.25.0：轮换 8 键删除、提醒阈值 1 键新增；0.32.0：能力包 3 键；0.35.0：worktreeBranchPrefix 删除；C3：policyMaxChars/promptProfile 2 键；2026-11-29：记忆生命周期 1 键）', () => {
  const config = loadConfig({ foo: 1 })
  assert.equal('worktreeBranchPrefix' in config, false, '分支前缀键已删除（分支名改由 task_create.worktreeBranch 传）')
  assert.equal('backend' in config, false, 'backend 键已删除（team 后端先于它删除）')
  for (const key of [
    'rotateAfterTasks', 'rotateAfterSessions', 'rotateAfterContextTokens', 'rotateAfterDiskMiB',
    'mainRotation', 'rotateAfterMainLogMiB', 'rotateAfterDays', 'rotateCooldownHours',
    'rotateMinAgeHours', 'rotateIdleMinutes', 'rotateCheckIntervalHours', 'rotateArchiveOld',
  ]) {
    assert.equal(key in config, false, `${key} 已删除（轮换整套下线）`)
  }
  assert.equal(config.contextPressureThreshold, 0.4, '压力提醒阈值默认 0.4')
  for (const key of ['keepAlive', 'keepAliveMode', 'keepAliveMaxRounds', 'keepAlivePrompt']) {
    assert.equal(key in config, false, `${key} 已删除（续跑改 task_create.goalRounds）`)
  }
  for (const key of ['mergeWindowMs', 'stallRounds', 'preferencesMaxItems']) {
    assert.equal(key in config, false, `${key} 已固定成常量`)
  }
  assert.equal('foo' in config, false, '未声明的原始键不泄漏')
})

test('package.json 导出 preset-tools 与插件展示元数据', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, '@wjj865-code/dsh-orchestrator')
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.publishConfig.access, 'public')
  assert.equal(pkg.main, './lib/index.js')
  assert.equal(pkg.exports['.'], './lib/index.js')
  assert.equal(pkg.exports['./preset-tools'], './lib/preset-tools.js')
  assert.ok(pkg.files.includes('lib/'), 'files 白名单要带 lib/（发布产物）')
  assert.equal(pkg.exports['./skill-bundled'], './lib/packages/pack/src/skill-bundled.js')
  // 运行时只加载 lib/ 产物；packages/ 随包发是因为 scripts/ 里的校验/索引脚本直接 import `../packages/*/src/*.ts`。
  assert.ok(pkg.files.includes('packages/'), 'files 白名单要带 packages/（check-docs / workspace-index 脚本读它）')
  assert.ok(pkg.files.includes('skills/'), 'files 白名单要带 skills/，否则技能文件不发货')
  assert.equal(pkg.exports['./skill-grill-me'], undefined, '旧单技能导出让位给 skill-bundled')
  assert.equal(pkg.exports['./skill-orch-guides'], undefined, '旧批量导出让位给 skill-bundled')
  assert.ok(existsSync(new URL('../../skills/grill-me/SKILL.md', import.meta.url)), 'skills/grill-me/SKILL.md 必须在')
  assert.ok(existsSync(new URL('../../packages/pack/src/skill-bundled.ts', import.meta.url)))
  assert.ok(pkg.files.includes('scripts/'))
  assert.equal(pkg.files.includes('docs/DEBUG-PRESET.md'), false)
  assert.equal(pkg.scripts['preset:debug'], undefined)
  assert.equal(pkg.scripts['preset:debug:check'], undefined)
  assert.equal(pkg.files.some((entry: string) => entry.startsWith('tools/')), false, 'files 白名单不能把 tools/ 带进包')
  for (const file of [
    'tools/debug-preset/cli.ts',
    'tools/debug-preset/src/debug-preset.ts',
    'tools/debug-preset/README.md',
    'tools/debug-preset/package.json',
    'tools/debug-preset/test/debug-preset.test.ts',
  ]) {
    assert.ok(existsSync(new URL(`../../${file}`, import.meta.url)), `外移工具缺文件：${file}`)
  }
  const toolsPkg = JSON.parse(readFileSync(new URL('../../tools/debug-preset/package.json', import.meta.url), 'utf8'))
  assert.equal(toolsPkg.private, true)
  assert.equal(toolsPkg.scripts.generate, 'node cli.ts')
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.match(readme, /`workerPreset`/)
  assert.match(readme, /tools\/debug-preset\/README\.md/, 'README 必须给出调试预设的新位置')
  // 展示元数据：locale/icon/docs 都在文件与 exports 里。
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  for (const file of ['icon.svg', 'locale/zh.json', 'locale/en.json', 'docs/testing.md', 'docs/ARCHITECTURE.md', 'docs/LIMITATIONS.md']) {
    assert.ok(existsSync(new URL(`../../${file}`, import.meta.url)), file)
  }
  for (const asset of ['locale/*.json', 'docs/testing.md', 'docs/ARCHITECTURE.md', 'docs/LIMITATIONS.md', 'icon.svg']) {
    assert.ok(pkg.files.includes(asset), asset)
  }
  const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'))
  assert.equal(typeof zh.meta.title, 'string')
  assert.equal(typeof zh.meta.description, 'string')
  assert.equal(zh.meta.detail, 'README.md')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { loadConfig, parseRoles } from '../../src/config.ts'
import { BUNDLED_SKILL_NAMES } from '../../src/skill-bundled.ts'
import { pluginSource } from '../helpers.ts'

test('loadConfig 填默认值', () => {
  const config = loadConfig({})
  assert.equal(config.staleMinutes, 30)
  assert.equal(({ ...config } as Record<string, unknown>).maxActive, undefined)
  assert.equal(config.spawnProvider, 'spawn')
  assert.equal(config.workerPreset, 'dsh-orchestrator-worker')
  assert.equal(config.coordinatorSession, undefined)
  assert.equal(config.memoryInject, true)
  assert.equal(config.memoryLimit, 3)
  assert.equal(config.snapshotRetentionDays, 7)
  assert.equal(config.digestAt, '')
  assert.equal(config.digestTimeZone, '')
})

test('记忆/快照配置合法覆盖，非法值回落', () => {
  const config = loadConfig({ memoryInject: false, memoryLimit: 7, snapshotRetentionDays: 3 })
  assert.equal(config.memoryInject, false)
  assert.equal(config.memoryLimit, 7)
  assert.equal(config.snapshotRetentionDays, 3)
  // 越下界（0 / 负数 / (0,1)）夹到下界 1，与其余数值键同一口径；非有限数仍回落默认。
  const low = loadConfig({ memoryLimit: 0, snapshotRetentionDays: -3 })
  assert.equal(low.memoryLimit, 1)
  assert.equal(low.snapshotRetentionDays, 1)
  const bad = loadConfig({ memoryLimit: Number.NaN, snapshotRetentionDays: Number.NaN })
  assert.equal(bad.memoryLimit, 3)
  assert.equal(bad.snapshotRetentionDays, 7)
  assert.equal(loadConfig({ memoryInject: 'no' }).memoryInject, true)
  assert.equal(loadConfig({ memoryInject: true }).memoryInject, true)
})

test('digestAt 只接受 HH:MM，非法值关闭；时区可空', () => {
  assert.equal(loadConfig({ digestAt: '09:30' }).digestAt, '09:30')
  assert.equal(loadConfig({ digestAt: '24:00' }).digestAt, '')
  assert.equal(loadConfig({ digestAt: '9:30' }).digestAt, '')
  assert.equal(loadConfig({ digestAt: 930 }).digestAt, '')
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

test('loadConfig 覆盖合法值、忽略非法值', () => {
  const config = loadConfig({ staleMinutes: 10, memoryLimit: 0 })
  assert.equal(config.staleMinutes, 10)
  // 越下界夹到下界 1（与其余数值键同口径）；非有限数才回落默认。
  assert.equal(config.memoryLimit, 1)
  assert.equal(loadConfig({ memoryLimit: Number.NaN }).memoryLimit, 3)
})

test('loadConfig 无参调用返回默认值', () => {
  const config = loadConfig()
  assert.equal(config.staleMinutes, 30)
  assert.equal(config.memoryLimit, 3)
})

test('loadConfig 对 NaN / Infinity / null / 字符串 / 零一律回落', () => {
  const config = loadConfig({
    staleMinutes: Number.NaN,
    memoryLimit: Infinity,
    snapshotRetentionDays: '30',
  })
  assert.equal(config.staleMinutes, 30)
  assert.equal(config.memoryLimit, 3)
  assert.equal(config.snapshotRetentionDays, 7)
})

test('coordinatorSession 只接受非空字符串', () => {
  assert.equal(loadConfig({ coordinatorSession: 's-1' }).coordinatorSession, 's-1')
  assert.equal(loadConfig({ coordinatorSession: '' }).coordinatorSession, undefined)
  assert.equal(loadConfig({ coordinatorSession: 42 }).coordinatorSession, undefined)
})

test('spawnProvider 可覆盖，空值/非字符串回落 spawn', () => {
  assert.equal(loadConfig({ spawnProvider: 'fork' }).spawnProvider, 'fork')
  assert.equal(loadConfig({ spawnProvider: '' }).spawnProvider, 'spawn')
  assert.equal(loadConfig({ spawnProvider: 42 }).spawnProvider, 'spawn')
})

test('workerPreset 默认 worker 预设；合法覆盖去空格；非法 id 回落', () => {
  assert.equal(loadConfig({}).workerPreset, 'dsh-orchestrator-worker')
  assert.equal(loadConfig({ workerPreset: 'orch-debug' }).workerPreset, 'orch-debug')
  assert.equal(loadConfig({ workerPreset: '  orch-debug  ' }).workerPreset, 'orch-debug')
  assert.equal(loadConfig({ workerPreset: '' }).workerPreset, 'dsh-orchestrator-worker')
  assert.equal(loadConfig({ workerPreset: 42 }).workerPreset, 'dsh-orchestrator-worker')
  // 平台要求 preset id 是小写字母/数字/连字符：大写、空格、下划线、前缀连字符都不接受。
  assert.equal(loadConfig({ workerPreset: 'Orch-Debug' }).workerPreset, 'dsh-orchestrator-worker')
  assert.equal(loadConfig({ workerPreset: 'orch debug' }).workerPreset, 'dsh-orchestrator-worker')
  assert.equal(loadConfig({ workerPreset: 'orch_debug' }).workerPreset, 'dsh-orchestrator-worker')
  assert.equal(loadConfig({ workerPreset: '-orch' }).workerPreset, 'dsh-orchestrator-worker')
})

test('maxQueue 默认 50，非法回落；autoResumeQueue 默认开', () => {
  assert.equal(loadConfig({}).maxQueue, 50)
  assert.equal(loadConfig({ maxQueue: 3 }).maxQueue, 3)
  // 越界夹到边界（1–10000，与字段表同源）；非数字/非有限数回落默认。
  assert.equal(loadConfig({ maxQueue: 0 }).maxQueue, 1)
  assert.equal(loadConfig({ maxQueue: 99999 }).maxQueue, 10000)
  assert.equal(loadConfig({ maxQueue: 'x' }).maxQueue, 50)
  assert.equal(loadConfig({}).autoResumeQueue, true)
  assert.equal(loadConfig({ autoResumeQueue: false }).autoResumeQueue, false)
})

test('空闲看门狗：默认开启、巡检 5 分钟、空闲阈值 15 分钟，均可配', () => {
  const config = loadConfig({})
  assert.equal(config.idleWatchdog, true)
  assert.equal(config.watchdogIntervalMinutes, 5)
  assert.equal(config.watchdogIdleMinutes, 15)
  const custom = loadConfig({ idleWatchdog: false, watchdogIntervalMinutes: 2, watchdogIdleMinutes: 45 })
  assert.equal(custom.idleWatchdog, false)
  assert.equal(custom.watchdogIntervalMinutes, 2)
  assert.equal(custom.watchdogIdleMinutes, 45)
  // 只有显式 false 才关；不传/其它值保持开。
  assert.equal(loadConfig({ idleWatchdog: 'no' }).idleWatchdog, true)
  assert.equal(loadConfig({ idleWatchdog: true }).idleWatchdog, true)
})

test('空闲看门狗：非法分钟数回落默认，超界夹到 1–1440', () => {
  const bad = loadConfig({ watchdogIntervalMinutes: 0, watchdogIdleMinutes: Number.NaN })
  assert.equal(bad.watchdogIntervalMinutes, 5)
  assert.equal(bad.watchdogIdleMinutes, 15)
  assert.equal(loadConfig({ watchdogIntervalMinutes: '5' }).watchdogIntervalMinutes, 5)
  const clamped = loadConfig({ watchdogIntervalMinutes: 99999, watchdogIdleMinutes: 0.5 })
  assert.equal(clamped.watchdogIntervalMinutes, 1440)
  assert.equal(clamped.watchdogIdleMinutes, 1)
})

test('配置面：loadConfig 不泄漏未声明的键（0.25.0：轮换 8 键删除、提醒阈值 1 键新增；0.32.0：能力包 3 键；0.35.0：worktreeBranchPrefix 删除；C3：policyMaxChars/promptProfile 2 键；2026-11-29：记忆生命周期 1 键）', () => {
  const config = loadConfig({})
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
  // P2-2：自建续跑器删除 + 三个阈值固定成常量后，这 7 个键不再出现在配置面上。
  for (const key of ['keepAlive', 'keepAliveMode', 'keepAliveMaxRounds', 'keepAlivePrompt']) {
    assert.equal(key in config, false, `${key} 已删除（续跑改 task_create.goalRounds）`)
  }
  for (const key of ['mergeWindowMs', 'stallRounds', 'preferencesMaxItems']) {
    assert.equal(key in config, false, `${key} 已固定成常量`)
  }
})

test('上下文压力提醒阈值：默认 0.4、合法覆盖生效、越界夹边界、非数字回落', () => {
  assert.equal(loadConfig({}).contextPressureThreshold, 0.4)
  assert.equal(loadConfig({ contextPressureThreshold: 0.75 }).contextPressureThreshold, 0.75)
  // 越界夹到 0.1–0.95（它只是提醒阈值，和宿主压缩阈值无关）。
  assert.equal(loadConfig({ contextPressureThreshold: 2 }).contextPressureThreshold, 0.95)
  assert.equal(loadConfig({ contextPressureThreshold: 0.01 }).contextPressureThreshold, 0.1)
  for (const bad of ['0.5', 0, -1, Number.NaN, undefined, null, {}]) {
    assert.equal(loadConfig({ contextPressureThreshold: bad }).contextPressureThreshold, 0.4, JSON.stringify(bad))
  }
})

test('不泄漏未声明的原始键', () => {
  const config = loadConfig({ foo: 1, coordinatorSession: 's-1' })
  assert.equal('foo' in config, false)
})


test('cordis.patch.yml 注册协调者与 worker 两个预设行', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(source, /dsh-orchestrator-coordinator/)
  assert.match(source, /dsh-orchestrator-worker/)
  assert.match(source, /@wjj865-code\/dsh-orchestrator\/preset-tools/)
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  // 0.26.0：协调者改为遮挡式（deny + keep），7 个全局任务工具在 keep 里正向声明「出生即可用」。
  for (const tool of ['task_create', 'task_list', 'task_status', 'task_message', 'context', 'memory_note', 'read_workspace']) {
    assert.match(coordinator.text, new RegExp(`^\\s+- ${tool}\\s*$`, 'm'), `协调者 keep 名单应包含 ${tool}`)
  }
  // P1-B：被合并掉的 6 个旧名必须从名单里消失（模型面 12 → 7）。
  for (const removed of ['task_stop', 'task_retry', 'task_close', 'task_inbox', 'history_search', 'project_context']) {
    assert.doesNotMatch(coordinator.text, new RegExp(`^\\s+- ${removed}\\s*$`, 'm'), `协调者名单不应再列 ${removed}`)
  }
  assert.match(source, /'@deepseek-ai\/dsh-tool-present'/)
  assert.equal((source.match(/'@deepseek-ai\/dsh-tool-present'/g) ?? []).length, 2, '协调者与 worker 预设各挂一行 present')
  assert.doesNotMatch(source, /dsh-present/)
  assert.match(source, /isolate:\s*\n\s+compaction: true/)
  assert.equal((source.match(/compaction: true/g) ?? []).length, 2)
  assert.equal((source.match(/id: tool-result-pruner/g) ?? []).length, 2)
  assert.match(source, /tool-jobs/)
  assert.match(source, /prefix:/)
  assert.doesNotMatch(source, /createRequire\(baseUrl\)/, 'bundle 在磁盘求值会 MODULE_NOT_FOUND')
})

/** 从补丁文本里抠出某个预设（按 config.id）的 plugins 块，返回行对象与原文。 */
function presetPlugins(source: string, presetId: string) {
  const lines = source.split(/\r?\n/)
  const idRe = new RegExp(`^(\\s*)id:\\s*${presetId}\\s*$`)
  const start = lines.findIndex(line => idRe.test(line))
  assert.ok(start >= 0, `cordis.patch.yml 里应有 config.id: ${presetId}`)
  const configIndent = /^(\s*)/.exec(lines[start])![1].length
  const keyRe = new RegExp(`^${' '.repeat(configIndent)}plugins:\\s*$`)
  const keyIndex = lines.findIndex((line, index) => index > start && keyRe.test(line))
  assert.ok(keyIndex >= 0, `${presetId} 应有 plugins: 键`)
  const body = []
  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() !== '' && line.length - line.trimStart().length <= configIndent) break
    body.push(line)
  }
  // 只认 `- id:` 开头的行；组内子行（含 `- id:` 的子分组）随父行的缩进保留。
  const rowIndent = Math.min(...body.filter(line => line.trim() !== '').map(line => line.length - line.trimStart().length))
  const rows = []
  for (const line of body) {
    const rowMatch = new RegExp(`^${' '.repeat(rowIndent)}- id:\\s*(\\S+)\\s*$`).exec(line)
    if (rowMatch !== null) rows.push({ id: rowMatch[1], lines: [line] })
    else if (rows.length > 0) rows[rows.length - 1].lines.push(line)
  }
  return { rows, text: body.join('\n'), header: lines.slice(start, keyIndex).join('\n') }
}

test('worker 预设挂 tool-goal：子会话才有 get_goal 可读自己的任务目标', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const worker = presetPlugins(source, 'dsh-orchestrator-worker')
  const goalRows = worker.rows.filter(row => row.id === 'tool-goal')
  assert.equal(goalRows.length, 1, 'worker 预设应恰好有一行 tool-goal（host plane 的 tool-goal 被 web-app 关掉了）')
  const rowText = goalRows[0].lines.join('\n')
  assert.match(rowText, /name:\s*'@deepseek-ai\/dsh-tool-goal'/)
  // 纯行：goal 工具没有配置项，也不按平台条件禁用（read-only 任务是沙箱层面的事）。
  assert.doesNotMatch(rowText, /^\s+(config|disabled):/m)
  // 只挂一次：同一个预设里重复行会让 loader 报重复 id。
  assert.equal((source.match(/id: tool-goal/g) ?? []).length, 1, '整份补丁只应出现一行 tool-goal')
  // 协调者只做协调（preset-tools 白名单），不给自己挂 goal 工具。
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  assert.equal(coordinator.rows.some(row => row.id === 'tool-goal'), false)
})

test('worker 预设不再遮 memory_note（keep-only）：context/task_detail/task_report/memory_note 出生即可用', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const worker = presetPlugins(source, 'dsh-orchestrator-worker')
  // 挂载链：index.js 的 createTools(...).map(tool => ctx.tools.register(tool)) 把 task_detail 注册成
  // host plane 的**全局**工具，子会话继承它们；worker 预设的 preset-tools 用 deny（点名遮挡）而不是 allow 补集——
  // allow 补集要把平台所有全局工具名抄全，漏一个就把 task_report/task_detail 一起遮掉。
  const rows = worker.rows.filter(row => row.id === 'preset-tools')
  assert.equal(rows.length, 1, 'worker 预设应恰好挂一行 preset-tools（遮挡式）')
  const rowText = rows[0].lines.join('\n')
  assert.match(rowText, /name:\s*'@wjj865-code\/dsh-orchestrator\/preset-tools'/)
  // 0.29.x（2026-11-21 用户方向）：子会话也能写项目记忆 → 不再遮 memory_note。
  // 0.32.0：能力包工厂只属于协调者 → worker 只点名遮 capability_pack（其余仍全开，仍是遮挡式）。
  assert.match(rowText, /^\s+deny:\s*$/m, 'worker 预设用遮挡式 deny 点掉 capability_pack')
  assert.doesNotMatch(rowText, /- memory_note\s*\n\s+keep:/, 'deny 名单里不应出现 memory_note')
  assert.match(rowText, /- capability_pack\s*$/m, 'worker 预设应遮住 capability_pack')
  assert.match(rowText, /- role_manage\s*$/m, 'worker 预设应遮住角色库管理（写入是授权面）')
  assert.doesNotMatch(rowText, /^\s+allow:/m, 'worker 预设不能用 allow 补集（会把全局工具全遮掉）')
  // 正向声明：这些全局工具必须对子会话出生即可用（preset-tools 挂载后校验并写 preset.keep 审计）。
  for (const tool of ['context', 'task_detail', 'task_report', 'memory_note']) {
    assert.match(rowText, new RegExp(`- ${tool}\\s*$`, 'm'), `worker 预设 keep 应声明 ${tool}`)
  }
  assert.match(worker.text, /task_report \/ task_detail \/ plan_save \/ context/, 'worker 预设应保留全局工具挂载链的说明')
  // 协调者那一侧同形：keep 里仍保留 memory_note（写记忆仍在主会话）。
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  const coordinatorTools = coordinator.rows.find(row => row.id === 'preset-tools')
  assert.match(coordinatorTools!.lines.join('\n'), /^\s+- memory_note\s*$/m)
  const index = pluginSource()
  // 窗口只保证「同一段装配里跟着注册」；不锁具体行数（类型注解会让装配块变长）。
  assert.match(index, /createTools\(\{[\s\S]{0,2000}?\.map\(tool => ctx\.tools\.register\(tool\)\)/,
    'task_detail 与其它 task_* 一样走全局注册')
  // 归属解析复用 W1 的同一份（首回合台账 session_id 还没回写也能认出子会话的任务）。
  assert.match(index, /taskOfAgent:\s*workerTaskOf/, 'memory_note 的归属解析要复用 workerTaskOf')
})

test('协调者预设挂 present 交付工具：主会话可交付子会话产物', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  const presentRows = coordinator.rows.filter(row => row.id === 'present')
  assert.equal(presentRows.length, 1, '协调者预设应恰好有一行 present（避免 loader 重复 id）')
  const rowText = presentRows[0].lines.join('\n')
  assert.match(rowText, /name:\s*'@deepseek-ai\/dsh-tool-present'/, '要用标准包名 @deepseek-ai/dsh-tool-present')
  // 纯行：present 默认 maxFiles=8，不需要配置项，也不按平台禁用。
  assert.doesNotMatch(rowText, /^\s+(config|disabled):/m)
  // present 是预设自有（own）工具，遮挡式 deny 遮不到它，所以不写进任何名单。
  assert.doesNotMatch(coordinator.text, /^\s+- present\s*$/m, 'present 是 own 工具，不需进 keep/deny 名单')
  // 协调者与 worker 各一行：整份补丁恰好 2 行。
  assert.equal((source.match(/id: present/g) ?? []).length, 2, '整份补丁应有协调者、worker 两行 present')
})

test('协调者不挂整机读/搜工具：tool-fs / tool-fs-search 整行移除，worker 原样保留', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  const worker = presetPlugins(source, 'dsh-orchestrator-worker')
  // 0.39.x（用户拍板「直接关闭，开关也不需要了」）：协调者唯一的文件读取入口是 read_workspace（全局工具），
  // 预设不再挂 tool-fs / tool-fs-search —— 工具表里没有 read / glob / grep。
  assert.equal(coordinator.rows.some(row => row.id === 'tool-fs'), false, '协调者预设不应再挂 tool-fs')
  assert.equal(coordinator.rows.some(row => row.id === 'tool-fs-search'), false, '协调者预设不应再挂 tool-fs-search')
  assert.doesNotMatch(coordinator.text, /@deepseek-ai\/dsh-tool-fs/, '协调者预设不应出现 tool-fs 包名')
  // 写/执行类工具**不挂行**：bash/pwsh 只有 worker 挂，协调者只在只读层收口。
  for (const rowId of ['tool-bash', 'tool-pwsh']) {
    assert.equal(coordinator.rows.some(row => row.id === rowId), false, `协调者预设不应挂 ${rowId}`)
  }
  // worker 的工具面不变：文件（可写）与检索都还在，子会话要能自己定位与改文件。
  const workerFs = worker.rows.filter(row => row.id === 'tool-fs')
  assert.equal(workerFs.length, 1, 'worker 仍挂 tool-fs（可写）')
  assert.match(workerFs[0].lines.join('\n'), /applyPatch: true/, 'worker 的 tool-fs 仍可打补丁')
  const workerSearch = worker.rows.filter(row => row.id === 'tool-fs-search')
  assert.equal(workerSearch.length, 1, 'worker 仍挂 tool-fs-search（子会话要能检索）')
  assert.match(workerSearch[0].lines.join('\n'), /name:\s*'@deepseek-ai\/dsh-tool-fs-search'/)
  // 预设描述与 persona 指向 read_workspace + 派只读子任务，不再声称能 read/glob/grep。
  assert.match(coordinator.header, /^\s*description:.*read_workspace/m, '预设 description 应说明 read_workspace')
  assert.doesNotMatch(coordinator.header, /glob|grep/, '预设 description 不应再提 glob/grep')
  const personaLine = coordinator.text.split('\n').find(line => /^\s*prefix:/.test(line))
  assert.match(personaLine!, /read_workspace/, 'persona 应说明 read_workspace')
  assert.match(personaLine!, /只读子任务/, 'persona 应说明需要读文件时派只读子任务')
  assert.doesNotMatch(personaLine!, /glob|grep/, 'persona 不应再提 glob/grep')
})

test('协调者挂随包技能全量 + 本地技能发现：skill-filesystem / skill-bundled / tool-skill 各一行，worker 取写码/重包子集', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  const worker = presetPlugins(source, 'dsh-orchestrator-worker')
  const register = coordinator.rows.filter(row => row.id === 'skill-bundled')
  assert.equal(register.length, 1, '协调者预设应恰好一行 skill-bundled')
  const registerText = register[0].lines.join('\n')
  assert.match(registerText, /name:\s*'@wjj865-code\/dsh-orchestrator\/skill-bundled'/)
  // 协调者不带 config → 注册 BUNDLED_SKILL_NAMES 全量（含 grill-me 与编排指引）。
  assert.doesNotMatch(registerText, /^\s+config:/m, '协调者用默认全量清单，不写 config.skills')
  // 0.35.0（P0，用户拍板）：宿主把本地技能发现下放给预设（base 补丁里 skill-filesystem / tool-skill
  // 都 disabled，web-app 补丁注释是「presets own local discovery」），所以协调者预设不自己挂这一行，
  // 主会话目录里就只有宿主内置技能 + 随包技能 —— 用户本地全局技能（~/.agents/skills、
  // ~/.dsh/skills）进不了主会话目录，协调者也就判断不了「这项可以走 X 技能」。
  const filesystem = coordinator.rows.filter(row => row.id === 'skill-filesystem')
  assert.equal(filesystem.length, 1, '协调者预设应恰好一行 skill-filesystem（否则看不到用户本地全局技能）')
  const filesystemText = filesystem[0].lines.join('\n')
  assert.match(filesystemText, /name:\s*'@deepseek-ai\/dsh-skill-filesystem'/)
  // 纯行：不写 customSkillDirs（写了就只扫那几个目录，用户/项目默认根会一起关掉），也不按平台禁用。
  assert.doesNotMatch(filesystemText, /^\s+(config|disabled):/m, 'skill-filesystem 用默认根，不能带 config/disabled')
  const skillTool = coordinator.rows.filter(row => row.id === 'tool-skill')
  assert.equal(skillTool.length, 1, '协调者预设应恰好一行 tool-skill（模型面 skill 工具 + 技能目录）')
  assert.match(skillTool[0].lines.join('\n'), /name:\s*'@deepseek-ai\/dsh-tool-skill'/)
  // 位置与 worker 预设一致：技能来源（skill-filesystem）排在 tool-skill 之前（先有 provider，再注入目录）。
  const ids = coordinator.rows.map(row => row.id)
  assert.ok(ids.indexOf('skill-filesystem') < ids.indexOf('tool-skill'),
    'skill-filesystem 应挂在 tool-skill 之前（与 worker 预设同序）')
  const workerIds = worker.rows.map(row => row.id)
  assert.ok(workerIds.indexOf('skill-filesystem') < workerIds.indexOf('tool-skill'), 'worker 预设两行同序（对照）')
  // 随包技能下放给 worker 的只有通用子集：编排指引（grill-me / orch-* / dispatch-gates / approval-flow）
  // 是协调者专属，子会话拿到会以为自己也该拆任务、派子会话。
  const workerRegister = worker.rows.filter(row => row.id === 'skill-bundled')
  assert.equal(workerRegister.length, 1, 'worker 预设应恰好一行 skill-bundled（只注册子集）')
  const workerRegisterText = workerRegister[0].lines.join('\n')
  assert.match(workerRegisterText, /name:\s*'@wjj865-code\/dsh-orchestrator\/skill-bundled'/)
  // 路由口径：计划/重构/找 bug 先走 plan-protocol，重构实现阶段走 refactor，其余走 karpathy-guidelines；都必须下放给子会话。
  assert.match(workerRegisterText, /skills:\s*\n\s+- karpathy-guidelines\n\s+- plan-protocol\n\s+- refactor/, 'worker 注册 karpathy-guidelines + plan-protocol + refactor')
  assert.doesNotMatch(workerRegisterText, /grill-me|orch-|dispatch-gates|approval-flow/, '编排指引不得下放给子会话')
  // 两份预设都可见：协调者不带 config = BUNDLED_SKILL_NAMES 全量，清单里必须有 refactor 且 karpathy 未移除。
  assert.ok(BUNDLED_SKILL_NAMES.includes('refactor'), '协调者全量清单缺 refactor：只 warn 跳过 = 协调者看不到该技能')
  assert.ok(BUNDLED_SKILL_NAMES.includes('karpathy-guidelines'), 'karpathy-guidelines 不得从随包清单移除')
  assert.equal((source.match(/id: skill-bundled/g) ?? []).length, 2, '整份补丁应有协调者、worker 两行 skill-bundled')
  // 两行 skill-filesystem：协调者 + worker 各一行（重复行会让 loader 报重复 id）。
  assert.equal((source.match(/id: skill-filesystem/g) ?? []).length, 2, '整份补丁应有协调者、worker 两行 skill-filesystem')
  // 只加技能**来源**、不加工具：协调者的写/执行工具面照旧是空的（技能发现不是工具面变更）。
  for (const rowId of ['tool-bash', 'tool-pwsh', 'tool-web', 'tool-todo']) {
    assert.equal(coordinator.rows.some(row => row.id === rowId), false, `技能发现不应给协调者带来 ${rowId}`)
  }
})


test('原生自动化只挂协调者预设，四工具显式保留', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  const worker = presetPlugins(source, 'dsh-orchestrator-worker')
  const rows = coordinator.rows.filter(row => row.id === 'tool-schedule')
  assert.equal(rows.length, 1)
  assert.match(rows[0].lines.join('\n'), /name:\s*'@deepseek-ai\/dsh-tool-schedule'/)
  assert.doesNotMatch(rows[0].lines.join('\n'), /^\s+(config|disabled):/m)
  assert.equal(worker.rows.some(row => row.id === 'tool-schedule'), false)
  assert.equal((source.match(/name: '@deepseek-ai\/dsh-tool-schedule'/g) ?? []).length, 1)
  // 四个 schedule 工具是预设自有行注册的（own），不写在 keep/deny 名单里，也不该被遮。
  for (const name of ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']) {
    assert.doesNotMatch(coordinator.text, new RegExp(`^\\s+- ${name}\\s*$`, 'm'))
    assert.doesNotMatch(worker.text, new RegExp(`^\\s+- ${name}\\s*$`, 'm'))
  }
})

test('协调者 preset-tools：遮挡式 deny 只列编排正确性 + 角色专属工具，keep 声明 8 个任务工具', () => {
  const source = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const coordinator = presetPlugins(source, 'dsh-orchestrator-coordinator')
  const worker = presetPlugins(source, 'dsh-orchestrator-worker')
  const rows = coordinator.rows.filter(row => row.id === 'preset-tools')
  assert.equal(rows.length, 1, '协调者预设应恰好一行 preset-tools')
  const text = rows[0].lines.join('\n')
  assert.doesNotMatch(text, /^\s+allow:/m, '协调者改用遮挡式 deny，不再用 allow 补集')
  // 编排正确性：派队友 / 团队板 / 直连子代理 / 插件 / 密钥 / IM 一律遮掉（执行层 COORDINATOR_DENY 同一份口径）。
  for (const name of [
    'wait_agent', 'spawn_teammate', 'send_message', 'list_agents', 'interrupt_agent',
    'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
    'subagent_codex', 'subagent_claude_code',
    'plugin_manager', 'request_secret', 'request_connector',
    'list_bots', 'message_bot', 'post_to_group', 'create_bot', 'create_group', 'delete_group', 'update_group', 'update_bot',
  ]) {
    assert.match(text, new RegExp(`^\\s+- ${name}\\s*$`, 'm'), `协调者 deny 缺少 ${name}`)
  }
  // 角色专属：三个子会话工具遮在预设层，协调者工具表里才不会冒出它们。
  for (const name of ['task_report', 'task_detail', 'plan_save']) {
    assert.match(text, new RegExp(`^\\s+- ${name}\\s*$`, 'm'), `协调者 deny 应遮住角色专属工具 ${name}`)
  }
  // 宿主导航工具：0.26.0 发版前真机复验发现它漏在协调者工具表里（改 cwd = 改指挥锚）。
  assert.match(text, /^\s+- working_directory\s*$/m, '协调者 deny 应遮住宿主全局 working_directory（会改会话 cwd）')
  // 直连子代理只允许子会话用：协调者预设遮掉，worker 预设必须不遮（子会话仍可调用）。
  const workerTools = worker.rows.find(row => row.id === 'preset-tools')
  assert.doesNotMatch(workerTools!.lines.join('\n'), /subagent_(?:codex|claude_code)/,
    'worker 预设不得遮直连子代理（子会话保持可用）')
  // 只读工具与技能不靠名单：own 工具不受 restrict 影响；read/glob/grep 已随预设行一起移除，更不该进名单。
  for (const name of ['read', 'glob', 'grep', 'skill', 'present', 'ask_user_question']) {
    assert.doesNotMatch(text, new RegExp(`^\\s+- ${name}\\s*$`, 'm'), `${name} 是预设自有工具，不应进 deny/keep 名单`)
  }
  // keep：8 个全局任务工具正向声明「出生即可用」（挂载后校验并写 preset.keep 审计）。
  const keepBlock = text.split(/^\s+keep:\s*$/m)[1] ?? ''
  for (const name of ['task_create', 'task_list', 'task_status', 'task_message', 'context', 'memory_note', 'read_workspace', 'role_manage']) {
    assert.match(keepBlock, new RegExp(`^\\s+- ${name}\\s*$`, 'm'), `协调者 keep 缺少 ${name}`)
  }
  assert.doesNotMatch(keepBlock, /^\s+- working_directory\s*$/m, 'working_directory 不能进 keep（deny 与 keep 冲突会被 preset-tools 直接抛错）')
})

test('package.json 导出 preset-tools', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, '@wjj865-code/dsh-orchestrator')
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.publishConfig.access, 'public')
  assert.equal(pkg.main, './lib/index.js')
  assert.equal(pkg.exports['.'], './lib/index.js')
  assert.equal(pkg.exports['./preset-tools'], './lib/preset-tools.js')
  assert.ok(pkg.files.includes('lib/'), 'files 白名单要带 lib/（发布产物）')
  // 0.44.0：单技能/批量注册器合并——随包技能只有一个子路径导出，技能文件在 files 白名单里。
  assert.equal(pkg.exports['./skill-bundled'], './lib/src/skill-bundled.js')
  // 运行时只加载 lib/ 产物；src/ 仍随包发是因为 scripts/ 里的校验/索引脚本直接 import `../src/*.ts`。
  assert.ok(pkg.files.includes('src/'), 'files 白名单要带 src/（check-docs / workspace-index 脚本读它）')
  assert.ok(pkg.files.includes('skills/'), 'files 白名单要带 skills/，否则技能文件不发货')
  assert.equal(pkg.exports['./skill-grill-me'], undefined, '旧单技能导出让位给 skill-bundled')
  assert.equal(pkg.exports['./skill-orch-guides'], undefined, '旧批量导出让位给 skill-bundled')
  assert.equal(existsSync(new URL('../../skills/grill-me/SKILL.md', import.meta.url)), true, 'skills/grill-me/SKILL.md 必须在')
  assert.equal(existsSync(new URL('../../src/skill-bundled.ts', import.meta.url)), true)
  // P1-E：调试预设生成器已外移到开发仓库 tools/debug-preset/，不随 npm 包发货。
  assert.ok(pkg.files.includes('scripts/'))
  assert.equal(pkg.files.includes('docs/DEBUG-PRESET.md'), false)
  assert.equal(pkg.scripts['preset:debug'], undefined)
  assert.equal(pkg.scripts['preset:debug:check'], undefined)
  assert.equal(pkg.files.some((entry: string) => entry.startsWith('tools/')), false, 'files 白名单不能把 tools/ 带进包')
  for (const file of [
    'tools/debug-preset/cli.mjs',
    'tools/debug-preset/src/debug-preset.js',
    'tools/debug-preset/README.md',
    'tools/debug-preset/package.json',
    'tools/debug-preset/test/debug-preset.test.js',
  ]) {
    assert.equal(existsSync(new URL(`../../${file}`, import.meta.url)), true, `外移工具缺文件：${file}`)
  }
  const toolsPkg = JSON.parse(readFileSync(new URL('../../tools/debug-preset/package.json', import.meta.url), 'utf8'))
  assert.equal(toolsPkg.private, true)
  assert.equal(toolsPkg.scripts.generate, 'node cli.mjs')
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.match(readme, /`workerPreset`/)
  assert.match(readme, /tools\/debug-preset\/README\.md/, 'README 必须给出调试预设的新位置')
})

test('插件展示元数据：locale/icon/docs 都在文件与 exports 里', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  for (const file of ['icon.svg', 'locale/zh.json', 'locale/en.json', 'docs/testing.md', 'docs/ARCHITECTURE.md', 'docs/LIMITATIONS.md']) {
    assert.equal(existsSync(new URL(`../../${file}`, import.meta.url)), true, file)
  }
  assert.ok(pkg.files.includes('locale/*.json'))
  assert.ok(pkg.files.includes('docs/testing.md'))
  assert.ok(pkg.files.includes('docs/ARCHITECTURE.md'))
  assert.ok(pkg.files.includes('docs/LIMITATIONS.md'))
  assert.ok(pkg.files.includes('icon.svg'))
  const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'))
  assert.equal(typeof zh.meta.title, 'string')
  assert.equal(typeof zh.meta.description, 'string')
  assert.equal(zh.meta.detail, 'README.md')
})

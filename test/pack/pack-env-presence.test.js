import test from 'node:test'
import assert from 'node:assert/strict'
import {
  envCommand, envPresence, envSummary, executeSetx, hydrateDeclaredEnv, persistedEnvPresence, persistedEnvValue, resolveEnvValue,
} from '../../src/pack/env.js'
import { checkPackHealth } from '../../src/pack/health.js'

// 环境变量存在性：进程环境优先；宿主要素没加载时再看用户级持久变量（Windows）。
// 两个入口都只回答布尔，不返回/记录值。

test('envPresence：进程环境有非空值即已设置，空值不算', () => {
  assert.equal(envPresence('DEMO_TOKEN', { DEMO_TOKEN: 'secret-value' }).set, true)
  assert.equal(envPresence('DEMO_TOKEN', { DEMO_TOKEN: '' }).set, false)
  assert.equal(envPresence('DEMO_TOKEN', {}).set, false)
  assert.equal(envPresence('bad-ref', { 'bad-ref': 'x' }).valid, false)
})

test('envPresence：进程环境缺失时回退到用户级持久变量，且不回传值', () => {
  const stored = envPresence('DEMO_TOKEN', {}, { persistedEnv: ref => ref === 'DEMO_TOKEN' })
  assert.equal(stored.set, true)
  assert.deepEqual(Object.keys(stored).sort(), ['ref', 'set', 'valid'])
  assert.equal(envPresence('DEMO_TOKEN', {}, { persistedEnv: () => false }).set, false)
})

test('envSummary：用户级持久变量也算已设置，值不进入投影', () => {
  const manifest = {
    env: [{ ref: 'DEMO_TOKEN', kind: 'secret', required: true, purpose: '演示' }],
  }
  const [item] = envSummary(manifest, {}, { persistedEnv: ref => ref === 'DEMO_TOKEN' })
  assert.equal(item.set, true)
  assert.equal(JSON.stringify(item).includes('secret-value'), false)
})

test('persistedEnvPresence：只看 reg query 退出码，只查用户级 Environment', () => {
  const calls = []
  const ok = persistedEnvPresence('DEMO_TOKEN', {
    platform: 'win32',
    execFile: (command, args, options) => {
      calls.push({ command, args, options })
    },
  })
  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'reg')
  assert.deepEqual(calls[0].args, ['query', 'HKCU\\Environment', '/v', 'DEMO_TOKEN'])
  assert.equal(calls[0].options.stdio, 'ignore')

  const missing = persistedEnvPresence('DEMO_TOKEN', {
    platform: 'win32',
    execFile: () => { throw new Error('not found') },
  })
  assert.equal(missing, false)
  assert.equal(persistedEnvPresence('DEMO_TOKEN', { platform: 'darwin', execFile: () => {} }), false)
  assert.equal(persistedEnvPresence('bad-ref', { platform: 'win32', execFile: () => { throw new Error('invalid') } }), false)
})

test('checkPackHealth：用户级持久变量已配置时 env 检查通过，不再误报待处理', () => {
  const manifest = {
    env: [{ ref: 'DEMO_TOKEN', kind: 'secret', required: true, purpose: '演示' }],
    cli: [],
    health: [{ id: 'env', kind: 'env', soft: true, spec: { refs: ['DEMO_TOKEN'] } }],
  }
  const health = checkPackHealth({
    manifest,
    packRoot: '.',
    id: 'demo',
    env: {},
    persistedEnv: ref => ref === 'DEMO_TOKEN',
  })
  assert.deepEqual(health.checks.map(check => [check.id, check.ok]), [['env', true]])
})

// 通用解析：能力包声明的 env 在进程环境缺失时回退 HKCU\Environment（只用假值，绝不读真实 key）。

test('resolveEnvValue：进程有值优先 / 进程无值回退 HKCU / 都没有返回空', () => {
  const declaredRefs = ['DEMO_TOKEN']
  const reads = []
  const readPersisted = ref => { reads.push(ref); return 'fake-from-hkcu' }

  // 1. 进程有值：直接用，且不读注册表。
  assert.equal(resolveEnvValue('DEMO_TOKEN', { env: { DEMO_TOKEN: 'fake-from-process' }, declaredRefs, readPersisted }), 'fake-from-process')
  assert.deepEqual(reads, [], '进程有值时不读注册表')
  // 2. 进程无值（含空值）：回退 HKCU。
  assert.equal(resolveEnvValue('DEMO_TOKEN', { env: {}, declaredRefs, platform: 'win32', readPersisted }), 'fake-from-hkcu')
  assert.equal(resolveEnvValue('DEMO_TOKEN', { env: { DEMO_TOKEN: '' }, declaredRefs, platform: 'win32', readPersisted }), 'fake-from-hkcu')
  // 3. 都没有：空。
  assert.equal(resolveEnvValue('DEMO_TOKEN', { env: {}, declaredRefs, platform: 'win32', readPersisted: () => undefined }), undefined)
})

test('resolveEnvValue：非声明 ref 一律返回空且不触发读取', () => {
  const reads = []
  const readPersisted = ref => { reads.push(ref); return 'fake-from-hkcu' }
  assert.equal(resolveEnvValue('OTHER_TOKEN', { env: {}, declaredRefs: ['DEMO_TOKEN'], readPersisted }), undefined)
  assert.equal(resolveEnvValue('bad-ref', { env: { 'bad-ref': 'x' }, declaredRefs: ['bad-ref'], readPersisted }), undefined)
  assert.deepEqual(reads, [], '未声明的变量不得去读注册表')
})

test('persistedEnvValue：只解析 reg query 的同一行值；非 Windows / 读不到返回空', () => {
  const calls = []
  const execFile = (command, args, options) => {
    calls.push({ command, args, options })
    return '\r\nHKEY_CURRENT_USER\\Environment\r\n    DEMO_TOKEN    REG_SZ    fake-value-123\r\n\r\n'
  }
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'win32', execFile }), 'fake-value-123')
  assert.equal(calls[0].command, 'reg')
  assert.deepEqual(calls[0].args, ['query', 'HKCU\\Environment', '/v', 'DEMO_TOKEN'])
  assert.equal(calls[0].options.encoding, 'utf8')
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'win32', execFile, key: 'HKCU\\Software\\demo' }) !== undefined, true)
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'linux', execFile }), undefined)
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'win32', execFile: () => { throw new Error('not found') } }), undefined)
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'win32', execFile: () => '    DEMO_TOKEN    REG_SZ    \r\n' }), undefined)
})

test('hydrateDeclaredEnv：只补进程里缺失的声明 ref，返回 ref 名（不含值）', () => {
  const env = { DEMO_SET: 'fake-set' }
  const manifest = { env: [{ ref: 'DEMO_SET' }, { ref: 'DEMO_TOKEN' }, { ref: 'OTHER_TOKEN' }, { ref: 'bad-ref' }] }
  const reads = []
  const result = hydrateDeclaredEnv(manifest, {
    env,
    platform: 'win32',
    readPersisted: ref => { reads.push(ref); return ref === 'OTHER_TOKEN' ? 'fake-other' : undefined },
  })
  assert.deepEqual(result.filled, ['OTHER_TOKEN'])
  assert.deepEqual(Object.keys(result), ['filled'], '返回值不带值')
  assert.equal(env.DEMO_SET, 'fake-set', '已有进程值不覆盖')
  assert.equal(env.OTHER_TOKEN, 'fake-other', '缺失的声明 ref 补进进程 env')
  assert.equal('DEMO_TOKEN' in env, false, '注册表里没有的不补空值')
  assert.deepEqual(reads, ['DEMO_TOKEN', 'OTHER_TOKEN'], '只读声明过的合法 ref；非法 ref 不读')
})

// 平台矩阵：读取 win32=HKCU / darwin=launchctl getenv / 其它=空（不抛错）；写入 win32=setx / darwin=launchctl setenv。

test('persistedEnvValue：macOS 走 launchctl getenv，其它平台返回空且不抛错', () => {
  const calls = []
  const execFile = (command, args, options) => {
    calls.push({ command, args, options })
    return 'fake-launchctl-value\n'
  }
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'darwin', execFile }), 'fake-launchctl-value')
  assert.equal(calls[0].command, 'launchctl')
  assert.deepEqual(calls[0].args, ['getenv', 'DEMO_TOKEN'])
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'darwin', execFile: () => '' }), undefined)
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'darwin', execFile: () => { throw new Error('no launchctl') } }), undefined)
  // 其它平台：不读、不抛。
  let called = false
  assert.equal(persistedEnvValue('DEMO_TOKEN', { platform: 'linux', execFile: () => { called = true } }), undefined)
  assert.equal(called, false, '不支持的平台不得执行任何读取命令')
  assert.equal(resolveEnvValue('DEMO_TOKEN', { env: {}, declaredRefs: ['DEMO_TOKEN'], platform: 'linux' }), undefined)
  assert.deepEqual(hydrateDeclaredEnv({ env: [{ ref: 'DEMO_TOKEN' }] }, { env: {}, platform: 'linux' }), { filled: [] })
})

test('persistedEnvPresence：macOS 看 launchctl getenv 输出是否非空', () => {
  const calls = []
  const execFile = (command, args) => { calls.push({ command, args }); return 'fake-value\n' }
  assert.equal(persistedEnvPresence('DEMO_TOKEN', { platform: 'darwin', execFile }), true)
  assert.deepEqual(calls[0], { command: 'launchctl', args: ['getenv', 'DEMO_TOKEN'] })
  assert.equal(persistedEnvPresence('DEMO_TOKEN', { platform: 'darwin', execFile: () => '\n' }), false)
  assert.equal(persistedEnvPresence('DEMO_TOKEN', { platform: 'linux', execFile: () => 'fake-value' }), false)
})

test('envCommand：按平台生成可复制命令（mac 不给 setx；其它平台给手动说明）', () => {
  const windows = envCommand('DEMO_TOKEN', { platform: 'win32' })
  assert.equal(windows.command, 'setx DEMO_TOKEN "<你的值>"')
  assert.ok(windows.notes.some(note => /彻底退出并重启 DSH/.test(note)))
  const mac = envCommand('DEMO_TOKEN', { platform: 'darwin' })
  assert.equal(mac.command, 'launchctl setenv DEMO_TOKEN "<你的值>"')
  assert.equal(mac.notes.some(note => /setx/.test(note)), false, 'mac 文案里不能出现 setx')
  assert.ok(mac.notes.some(note => /同用户|其它进程/.test(note)), 'mac 要点明 launchctl 的暴露面')
  assert.ok(mac.notes.some(note => /彻底退出并重启 DSH/.test(note)))
  const other = envCommand('DEMO_TOKEN', { platform: 'linux' })
  assert.equal(other.command, 'export DEMO_TOKEN="<你的值>"')
  assert.ok(other.notes.some(note => /不支持自动写入/.test(note)))
  assert.equal(envCommand('bad-ref', { platform: 'win32' }).ok, false)
})

test('executeSetx：win32 用 setx、darwin 用 launchctl setenv、其它平台不执行且给手动说明', async () => {
  const spawnOf = calls => (command, args, options) => {
    calls.push({ command, args, options })
    return { on: (event, handler) => { if (event === 'exit') handler(0) }, kill: () => {} }
  }
  const winCalls = []
  const win = await executeSetx({
    ref: 'DEMO_TOKEN', value: 'fake-value', confirm: true, allowedRefs: ['DEMO_TOKEN'], platform: 'win32', spawnFn: spawnOf(winCalls),
  })
  assert.deepEqual(win, { ok: true, code: 'OK' })
  assert.equal(winCalls[0].command, 'setx')
  assert.deepEqual(winCalls[0].args, ['DEMO_TOKEN', 'fake-value'])

  const macCalls = []
  const mac = await executeSetx({
    ref: 'DEMO_TOKEN', value: 'fake-value', confirm: true, allowedRefs: ['DEMO_TOKEN'], platform: 'darwin', spawnFn: spawnOf(macCalls),
  })
  assert.deepEqual(mac, { ok: true, code: 'OK' })
  assert.equal(macCalls[0].command, 'launchctl')
  assert.deepEqual(macCalls[0].args, ['setenv', 'DEMO_TOKEN', 'fake-value'])

  const linuxCalls = []
  const linux = await executeSetx({
    ref: 'DEMO_TOKEN', value: 'fake-value', confirm: true, allowedRefs: ['DEMO_TOKEN'], platform: 'linux', spawnFn: spawnOf(linuxCalls),
  })
  assert.equal(linux.ok, false)
  assert.equal(linux.code, 'PLATFORM_UNSUPPORTED')
  assert.match(linux.error, /手动设置/)
  assert.equal(linuxCalls.length, 0, '不支持的平台不得起子进程')

  // 闸门对两个平台同样生效：未声明 / 未确认 / 空值。
  const denied = await executeSetx({ ref: 'OTHER_TOKEN', value: 'x', confirm: true, allowedRefs: ['DEMO_TOKEN'], platform: 'darwin', spawnFn: spawnOf([]) })
  assert.equal(denied.code, 'ENV_NOT_DECLARED')
  const unconfirmed = await executeSetx({ ref: 'DEMO_TOKEN', value: 'x', allowedRefs: ['DEMO_TOKEN'], platform: 'darwin', spawnFn: spawnOf([]) })
  assert.equal(unconfirmed.code, 'CONFIRM_REQUIRED')
  const empty = await executeSetx({ ref: 'DEMO_TOKEN', value: '', confirm: true, allowedRefs: ['DEMO_TOKEN'], platform: 'darwin', spawnFn: spawnOf([]) })
  assert.equal(empty.code, 'ENV_VALUE_EMPTY')
})

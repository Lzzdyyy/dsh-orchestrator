import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { Readable } from 'node:stream'
import {
  MAX_CHECKS, MAX_OUTPUT_BYTES, acceptanceCountText, acceptanceDetailBlock, acceptanceFailureText,
  acceptanceGapOf, acceptancePassText, acceptanceStatusLines, checksOf, commandText, executionDirOf, normalizeChecks, runChecks,
} from '../../src/acceptance.ts'
import type { Check } from '../../src/acceptance.ts'
import { canSpawnWithPipes, PIPE_SPAWN_SKIP_REASON, tempDir } from '../helpers.ts'

const dir = () => tempDir('orch-accept-')

/** 假子进程只实现 runChecks 真正用到的成员（形状与 ChildProcess 的对应成员一致）。 */
interface FakeChild extends EventEmitter {
  stdout: Readable
  stderr: Readable
  exitCode: number | null
  killed: boolean
  kill: (signal?: NodeJS.Signals | number) => boolean
}

/** 注入用的 spawn 形状：测试只关心传参，返回一个可控的假子进程。 */
type SpawnImpl = (command: string, args: readonly string[], options: Record<string, unknown>) => FakeChild
type SpawnOption = NonNullable<Parameters<typeof runChecks>[0]>['spawnImpl']
/** 生产注入点是完整的 node spawn 重载；测试夹具在边界处收窄成最小形状。 */
const asSpawnImpl = (impl: SpawnImpl): SpawnOption => impl as SpawnOption

interface FakeChildOptions { stdout?: string, stderr?: string, code?: number, error?: boolean, hang?: boolean }

// 假子进程：只实现 runChecks 真正用到的接口（stdout/stderr/on/kill/exitCode）。
const fakeChild = ({ stdout = '', stderr = '', code = 0, error = false, hang = false }: FakeChildOptions = {}): FakeChild => {
  const child = new EventEmitter() as FakeChild
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.killed = false
  child.kill = signal => {
    child.killed = true
    if (hang) queueMicrotask(() => { child.exitCode = null; child.emit('close', null, signal ?? 'SIGTERM') })
    return true
  }
  if (hang) return child
  process.nextTick(() => {
    if (error === true) {
      child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
      return
    }
    if (stdout !== '') child.stdout?.emit('data', Buffer.from(stdout))
    if (stderr !== '') child.stderr?.emit('data', Buffer.from(stderr))
    child.exitCode = code
    child.emit('close', code, null)
  })
  return child
}

const check = (name: string, argv: string[], extra: Partial<Check> = {}): Check =>
  ({ name, argv, timeoutMs: 120_000, skipIfMissing: false, ...extra })

test('normalizeChecks：缺省/空数组 = 没有检查；缺省 name 与 timeout 归一', () => {
  assert.deepEqual(normalizeChecks(undefined), { ok: true, checks: [] })
  assert.deepEqual(normalizeChecks(null), { ok: true, checks: [] })
  assert.deepEqual(normalizeChecks([]), { ok: true, checks: [] })
  const normalized = normalizeChecks([{ command: ['node', '--test'] }, { name: '类型检查', command: ['pnpm', 'typecheck'], timeoutMs: 600000, skipIfMissing: true }])
  assert.equal(normalized.ok, true)
  assert.deepEqual(normalized.checks[0], { name: 'check-1', argv: ['node', '--test'], timeoutMs: 120_000, skipIfMissing: false })
  assert.deepEqual(normalized.checks[1], { name: '类型检查', argv: ['pnpm', 'typecheck'], timeoutMs: 600000, skipIfMissing: true })
})

test('normalizeChecks：拒绝 shell 字符串 / 空命令 / 超限 / 非法 timeout / 未知字段 / 重名', () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ command: 'pnpm test' }, /argv 数组/],
    [{ command: [] }, /不能是空数组/],
    [{ command: ['node', ''] }, /不能为空/],
    [{ command: [123] }, /必须是字符串/],
    [{ command: ['node', 'a\u0000b'] }, /NUL/],
    [{ command: ['node'], timeoutMs: 999 }, /timeoutMs 必须在/],
    [{ command: ['node'], timeoutMs: 600001 }, /timeoutMs 必须在/],
    [{ command: ['node'], timeoutMs: 1000.5 }, /timeoutMs 必须在/],
    [{ command: ['node'], timeoutMs: '1000' }, /必须是数字/],
    [{ command: ['node'], skipIfMissing: 'yes' }, /必须是布尔值/],
    [{ command: ['node'], shell: true }, /不认识的字段/],
    [{ command: ['x'.repeat(2001)] }, /太长/],
  ]
  for (const [input, pattern] of cases) {
    const result = normalizeChecks([input])
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(input)}`)
    assert.match(result.error, pattern)
  }
  assert.equal(normalizeChecks([{ name: 'a', command: ['node'] }, { name: 'a', command: ['node'] }]).ok, false)
  assert.equal(normalizeChecks(Array.from({ length: MAX_CHECKS + 1 }, () => ({ command: ['node'] }))).ok, false)
  assert.equal(normalizeChecks('node --test').ok, false)
})

test('展示辅助：commandText 会引号包住含空白的参数；checksOf 只认 brief 快照', () => {
  assert.equal(commandText(['node', '-e', 'process.exit(0)']), 'node -e "process.exit(0)"')
  const task = { brief: { checks: [{ name: 'c1', command: ['node', '--test'] }] } }
  assert.deepEqual(checksOf(task).map(item => item.argv), [['node', '--test']])
  // 坏数据（旧版字符串命令/手工改库）当没有检查，不让交付流程崩。
  assert.deepEqual(checksOf({ brief: { checks: [{ command: 'pnpm test' }] } }), [])
  assert.deepEqual(checksOf({ brief: { checks: 'oops' } }), [])
  // 执行目录：worktree 检出优先，其次 target_dir，绝不回落到主会话目录。
  assert.equal(executionDirOf({ worktree_path: 'C:/wt', target_dir: 'C:/repo' }), 'C:/wt')
  assert.equal(executionDirOf({ worktree_path: null, target_dir: 'C:/repo' }), 'C:/repo')
  assert.equal(executionDirOf({}), '')
})

test('acceptanceGapOf（P0-1）：没配放行；本轮通过放行；本轮失败/上一轮证据/坏配置一律 failed', () => {
  const check = { name: 'c1', argv: ['node', '--test'], timeoutMs: 120_000, skipIfMissing: false }
  // 没配检查（brief 里没有 checks、也没跑过验收）→ 放行，行为与旧版一致。
  assert.equal(acceptanceGapOf({ attempts: 0, brief: {} }), undefined)
  assert.equal(acceptanceGapOf({ attempts: 0, brief: { checks: [] } }), undefined)

  // 本轮通过：证据成立 → 放行（防御性分支：今天只有 task_report done 会写这条记录）。
  const pass = {
    attempts: 2,
    brief: { checks: [{ name: 'c1', command: ['node', '--test'] }] },
    acceptance: { ok: true, attempts: 2, total: 1, passed: 1, skipped: 0, failed: 0, results: [] },
  }
  assert.equal(acceptanceGapOf(pass), undefined)

  // 本轮验收失败：不得交付，死因点名未通过项与两条出口。
  const failed = {
    ...pass,
    acceptance: { ...pass.acceptance, ok: false, total: 2, passed: 1, failed: 1, results: [{ name: 'c2', ok: false }] },
  }
  const failedGap = acceptanceGapOf(failed)
  assert.ok(failedGap, '本轮验收失败应给出 gap')
  assert.equal(failedGap.status, 'failed')
  assert.match(failedGap.reason, /本轮验收未通过/)
  assert.match(failedGap.reason, /c2/)
  assert.match(failedGap.reason, /resume/)
  assert.match(failedGap.reason, /retry/)

  // 上一轮通过的记录（attempts 不同）+ 本轮没报 done → 证据失效，不得交付。
  const stale = { ...pass, attempts: 3 }
  const staleGap = acceptanceGapOf(stale)
  assert.ok(staleGap, '旧记录应给出 gap')
  assert.equal(staleGap.status, 'failed')
  assert.match(staleGap.reason, /没有通过验收的记录/)
  assert.match(staleGap.reason, /task_report/)
  assert.match(staleGap.reason, /c1/, '没跑验收时要点名配置了哪些检查')

  // 旧记录没有 attempts（升级前跑的）→ 当无证据（fail-closed）。
  const legacy = { attempts: 0, brief: pass.brief, acceptance: { ok: true, total: 1, passed: 1, failed: 0 } }
  const legacyGap = acceptanceGapOf(legacy)
  assert.ok(legacyGap, '无 attempts 的旧记录应给出 gap')
  assert.equal(legacyGap.status, 'failed')

  // 配置坏了：不当「没配检查」，fail-closed。
  const broken = acceptanceGapOf({ attempts: 0, brief: { checks: [{ command: 'pnpm test' }] } })
  assert.ok(broken, '坏配置应给出 gap')
  assert.equal(broken.status, 'failed')
  assert.match(broken.reason, /验收配置不可解析/)
})

test('runChecks：全通过；argv 原样传参、shell:false、cwd=任务目录', async () => {
  const cwd = dir()
  interface SpawnCall { command: string, args: readonly string[], options: Record<string, unknown> }
  const calls: SpawnCall[] = []
  const result = await runChecks({
    checks: [check('测试', ['node', '--test']), check('类型', ['pnpm', 'typecheck'])],
    cwd,
    // 用 linux 平台锁「非 Windows 原样 spawn argv」这条契约；Windows 的解析/ComSpec 分支见下面的专测。
    platform: 'linux',
    spawnImpl: asSpawnImpl((command, args, options) => {
      calls.push({ command, args, options })
      return fakeChild({ stdout: `ok ${command}\n` })
    }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.total, 2)
  assert.equal(result.passed, 2)
  assert.equal(result.skipped, 0)
  assert.equal(result.failed, 0)
  assert.equal(result.cwd, cwd)
  assert.equal(result.results[0].ok, true)
  assert.equal(result.results[0].exitCode, 0)
  assert.equal(result.results[0].outputTail, 'ok node\n')
  assert.equal(calls.length, 2)
  // 安全边界：命令拆成 argv、shell 关闭、cwd 固定——这三点是「不能注入 shell」的全部依据。
  assert.equal(calls[0].command, 'node')
  assert.deepEqual(calls[0].args, ['--test'])
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.cwd, cwd)
  assert.equal(acceptanceCountText(result), '验收：2/2 通过')
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：非零退出 → 失败并带输出尾部；失败文案点名检查', async () => {
  const cwd = dir()
  const result = await runChecks({
    checks: [check('单测', ['node', '-e', 'process.exit(3)'])],
    cwd,
    spawnImpl: asSpawnImpl(() => fakeChild({ code: 3, stderr: 'boom\n' })),
  })
  assert.equal(result.ok, false)
  assert.equal(result.failed, 1)
  assert.equal(result.results[0].exitCode, 3)
  assert.match(result.results[0].outputTail, /\[stderr\]\nboom/)
  assert.equal(acceptanceCountText(result), '验收：0/1 通过（未通过 单测）')
  const failure = acceptanceFailureText(result)
  assert.match(failure, /验收未通过/)
  assert.match(failure, /单测/)
  assert.match(failure, /退出码 3/)
  assert.match(failure, /boom/)
  assert.match(failure, /状态不变/)
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：超时 → timedOut=true、exitCode=null、不通过', async () => {
  const cwd = dir()
  const result = await runChecks({
    checks: [check('慢', ['node', 'slow.js'], { timeoutMs: 20 })],
    cwd,
    killGraceMs: 20,
    spawnImpl: asSpawnImpl(() => fakeChild({ hang: true })),
  })
  assert.equal(result.ok, false)
  assert.equal(result.results[0].timedOut, true)
  assert.equal(result.results[0].exitCode, null)
  assert.equal(result.results[0].ok, false)
  assert.match(acceptanceFailureText(result), /超时被杀/)
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：命令不存在 → skipIfMissing 决定「跳过」还是「失败」', async () => {
  const cwd = dir()
  const missing: SpawnImpl = () => fakeChild({ error: true })
  // 用 linux 平台走「spawn 报 ENOENT」这条路径；Windows 的 PATH 解析失败见下一条专测。
  const strict = await runChecks({
    checks: [check('缺失', ['orch-no-such-cmd'])], cwd, platform: 'linux', spawnImpl: asSpawnImpl(missing),
  })
  assert.equal(strict.ok, false)
  assert.equal(strict.results[0].error, 'ENOENT')
  assert.equal(strict.results[0].skipped, false)
  assert.match(acceptanceFailureText(strict), /命令不存在（ENOENT）/)

  const lenient = await runChecks({
    checks: [check('缺失', ['orch-no-such-cmd'], { skipIfMissing: true })],
    cwd,
    platform: 'linux',
    spawnImpl: asSpawnImpl(missing),
  })
  assert.equal(lenient.ok, true, '§ 跳过不算失败：缺 pnpm 不该卡死交付')
  assert.equal(lenient.skipped, 1)
  assert.equal(lenient.failed, 0)
  assert.match(acceptancePassText(lenient), /跳过 1 条/)
  // spawn 同步抛（个别平台/注入实现）也按同一个口径处理。
  const syncThrow = await runChecks({
    checks: [check('缺失', ['orch-no-such-cmd'], { skipIfMissing: true })],
    cwd,
    platform: 'linux',
    spawnImpl: asSpawnImpl(() => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }),
  })
  assert.equal(syncThrow.ok, true)
  assert.equal(syncThrow.skipped, 1)
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：Windows 上解析不到命令 → 不再 spawn，按 ENOENT 记账并把查找过的路径写进输出尾部', async () => {
  const cwd = dir()
  const calls: number[] = []
  const spawnImpl: SpawnImpl = () => { calls.push(1); return fakeChild() }
  const options = {
    cwd,
    platform: 'win32',
    env: { PATH: 'C:\\pnpm\\bin', PATHEXT: '.EXE;.CMD' },
    isFile: () => false,
  }
  const strict = await runChecks({ ...options, spawnImpl: asSpawnImpl(spawnImpl), checks: [check('缺', ['pnpm', 'test'])] })
  assert.equal(strict.ok, false)
  assert.equal(strict.results[0].error, 'ENOENT')
  assert.equal(strict.results[0].missing, true)
  assert.equal(strict.results[0].skipped, false)
  const failure = acceptanceFailureText(strict)
  assert.match(failure, /命令不存在（ENOENT）/)
  assert.match(failure, /未找到命令「pnpm」/)
  assert.match(failure, /C:\\pnpm\\bin\\pnpm\.EXE/)
  assert.match(failure, /PATHEXT/)

  const lenient = await runChecks({
    ...options,
    spawnImpl: asSpawnImpl(spawnImpl),
    checks: [check('缺', ['pnpm', 'test'], { skipIfMissing: true })],
  })
  assert.equal(lenient.ok, true)
  assert.equal(lenient.skipped, 1)
  // 跳过也要说清原因：旧版在 Windows 上就是这么静默跳过的
  assert.match(acceptancePassText(lenient), /已跳过（skipIfMissing）：缺（命令未找到）/)
  assert.match(acceptanceStatusLines(lenient)[1], /已跳过（命令未找到）/)
  assert.deepEqual(calls, [], '没解析到命令就不该再 spawn')
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：Windows 上无扩展名的 pnpm 解析到 .cmd → 经 ComSpec /d /s /c 执行（逐项转义）', async () => {
  const cwd = dir()
  interface SpawnCall { command: string, args: readonly string[], options: Record<string, unknown> }
  const calls: SpawnCall[] = []
  const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATH: 'C:\\pnpm\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  const result = await runChecks({
    checks: [check('测试', ['pnpm', 'test', '--', 'a&b c'])],
    cwd,
    platform: 'win32',
    env,
    isFile: candidate => candidate.toLowerCase() === 'c:\\pnpm\\bin\\pnpm.cmd',
    spawnImpl: asSpawnImpl((command, args, options) => {
      calls.push({ command, args, options })
      return fakeChild({ stdout: 'ok\n' })
    }),
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.command, env.ComSpec, '批处理只能由 ComSpec 执行（CreateProcess 直接跑 .cmd 会 EINVAL）')
  assert.deepEqual(call.args.slice(0, 3), ['/d', '/s', '/c'])
  const line = call.args[3]
  assert.match(line, /^".*"$/)
  assert.ok(line.includes('pnpm.CMD'))
  assert.ok(line.includes('^&'), '& 必须被 ^ 兜住，不能变成命令分隔符')
  assert.ok(line.includes('^"a^&b^ c^"'), '含空格/元字符的参数整项被引号包住')
  // 安全边界：shell 仍是 false，命令行由我们逐项转义后原样交给 ComSpec
  assert.equal(call.options.shell, false)
  assert.equal(call.options.windowsVerbatimArguments, true)
  assert.equal(call.options.cwd, cwd)
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：Windows 上 .cmd 参数含双引号 → 判失败（不做拼接），skipIfMissing 也不跳过', async () => {
  const cwd = dir()
  const calls: number[] = []
  const result = await runChecks({
    checks: [check('引号', ['pnpm', 'exec', 'node', '-e', 'console.log("x")'], { skipIfMissing: true })],
    cwd,
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATH: 'C:\\pnpm\\bin', PATHEXT: '.CMD' },
    isFile: () => true,
    spawnImpl: asSpawnImpl(() => { calls.push(1); return fakeChild() }),
  })
  assert.equal(result.ok, false, '参数无法安全传递是配置问题，不是「命令缺失」')
  assert.equal(result.results[0].error, 'UNSAFE_ARG')
  assert.equal(result.results[0].skipped, false)
  assert.match(result.results[0].outputTail, /command\[4\]/)
  assert.match(acceptanceFailureText(result), /参数无法安全传给 cmd\.exe/)
  assert.deepEqual(calls, [], '拒绝执行，绝不拼串')
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：输出只留尾部且标记截断', async () => {
  const cwd = dir()
  const result = await runChecks({
    checks: [check('啰嗦', ['node', 'verbose.js'])],
    cwd,
    maxOutputBytes: 32,
    spawnImpl: asSpawnImpl(() => fakeChild({ stdout: 'a'.repeat(100) + 'TAIL' })),
  })
  assert.equal(result.results[0].truncated, true)
  assert.ok(result.results[0].outputTail.length <= 32)
  assert.match(result.results[0].outputTail, /TAIL$/)
  assert.ok(MAX_OUTPUT_BYTES >= 4096, '默认每条流 4 KiB 才够排查构建/测试失败')
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：输出上限按 UTF-8 字节计（多字节截到字节预算内，且不切断代理对）', async () => {
  const cwd = dir()
  const hasLoneSurrogate = (value: string): boolean => {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1)
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true
        index += 1
      } else if (code >= 0xdc00 && code <= 0xdfff) return true
    }
    return false
  }
  // 10 个汉字 = 30 字节；旧实现按 UTF-16 码元计数（10 ≤ 12）根本不会截断。
  const cjk = await runChecks({
    checks: [check('中文', ['node', 'cjk.js'])],
    cwd,
    maxOutputBytes: 12,
    spawnImpl: asSpawnImpl(() => fakeChild({ stdout: '汉'.repeat(10) })),
  })
  assert.equal(cjk.results[0].truncated, true)
  assert.equal(cjk.results[0].outputTail, '汉'.repeat(4))
  assert.ok(Buffer.byteLength(cjk.results[0].outputTail, 'utf8') <= 12)
  // 2 个 emoji = 8 字节 / 4 码元；字节预算 6 只能留下 1 个，且不能切出半个代理对。
  const emoji = await runChecks({
    checks: [check('表情', ['node', 'emoji.js'])],
    cwd,
    maxOutputBytes: 6,
    spawnImpl: asSpawnImpl(() => fakeChild({ stdout: '😀😀' })),
  })
  assert.equal(emoji.results[0].truncated, true)
  assert.equal(emoji.results[0].outputTail, '😀')
  assert.equal(hasLoneSurrogate(emoji.results[0].outputTail), false)
  rmSync(cwd, { recursive: true, force: true })
})

test('runChecks：没有执行目录 / 目录不存在 → 不执行、全判失败（不回落主会话目录）', async () => {
  const calls: number[] = []
  const spawnImpl: SpawnImpl = () => { calls.push(1); return fakeChild() }
  const noDir = await runChecks({ checks: [check('c', ['node'])], cwd: '', spawnImpl: asSpawnImpl(spawnImpl) })
  assert.equal(noDir.ok, false)
  assert.equal(noDir.cwd, null)
  assert.equal(noDir.results[0].error, 'CWD_MISSING')
  assert.match(noDir.results[0].outputTail, /任务没有目标目录/)
  const parent = dir()
  const missingDir = await runChecks({ checks: [check('c', ['node'])], cwd: join(parent, 'nope'), spawnImpl: asSpawnImpl(spawnImpl) })
  assert.equal(missingDir.ok, false)
  assert.match(missingDir.results[0].outputTail, /不存在/)
  assert.deepEqual(calls, [], '目录不合格时一条命令都不能执行')
  rmSync(parent, { recursive: true, force: true })
})

test('文案：task_detail 检查清单、task_status 验收段', () => {
  const block = acceptanceDetailBlock([check('c1', ['node', '--test'], { timeoutMs: 60_000, skipIfMissing: true })])
  assert.match(block, /【可执行检查】/)
  assert.match(block, /c1：node --test（超时 60s；命令缺失时跳过）/)
  const lines = acceptanceStatusLines({
    ok: false, total: 2, passed: 1, skipped: 0, failed: 1, ranAt: 1_700_000_000_000, cwd: 'C:/w',
    results: [
      { name: 'a', command: 'node a', ok: true, durationMs: 5, exitCode: 0, truncated: false },
      { name: 'b', command: 'node b', ok: false, durationMs: 7, exitCode: 2, truncated: true },
    ],
  })
  assert.match(lines[0], /验收：1\/2 通过（未通过 b）/)
  assert.match(lines[0], /C:\/w/)
  assert.match(lines[1], /a（node a）：通过/)
  assert.match(lines[2], /b（node b）：失败\(2\)｜7ms｜输出已截断/)
  assert.deepEqual(acceptanceStatusLines(null), [])
})

test('真进程：退出码 0 通过、非 0 被拒、命令不存在触发 ENOENT', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const cwd = dir()
  const ok = await runChecks({ checks: [check('pass', [process.execPath, '-e', 'process.exit(0)'])], cwd })
  assert.equal(ok.ok, true)
  assert.equal(ok.results[0].exitCode, 0)
  const bad = await runChecks({ checks: [check('fail', [process.execPath, '-e', 'process.exit(7)', 'ignored'])], cwd })
  assert.equal(bad.ok, false)
  assert.equal(bad.results[0].exitCode, 7)
  const missing = await runChecks({ checks: [check('missing', ['orch-definitely-no-such-command-xyz'])], cwd })
  assert.equal(missing.ok, false)
  assert.equal(missing.results[0].error, 'ENOENT')
  rmSync(cwd, { recursive: true, force: true })
})

test('真进程：超时会被杀掉（timedOut=true），不会一直挂住', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const cwd = dir()
  const result = await runChecks({
    checks: [check('hang', [process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 50 })],
    cwd,
    killGraceMs: 200,
  })
  assert.equal(result.ok, false)
  assert.equal(result.results[0].timedOut, true)
  assert.equal(result.results[0].ok, false)
  rmSync(cwd, { recursive: true, force: true })
})

test('真进程：cwd 就是任务目录（命令拿到的 process.cwd() 一致）', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const cwd = dir()
  const result = await runChecks({
    checks: [check('pwd', [process.execPath, '-e', 'process.stdout.write(process.cwd())'])],
    cwd,
  })
  assert.equal(result.ok, true)
  assert.equal(realpathSync(result.results[0].outputTail), realpathSync(cwd))
  rmSync(cwd, { recursive: true, force: true })
})

// —— Windows 真机用例：这两条是本次修复的回归点（裸 pnpm 被静默跳过、.cmd 执行不了）。
// Linux CI 上没有 PATHEXT/.cmd 语义可复现，明确 skip 并说明原因，不假装通过。

test('真进程（Windows）：裸 pnpm 解析到 pnpm.CMD 并真跑通，不再被 skipIfMissing 静默跳过', async t => {
  if (process.platform !== 'win32') {
    return t.skip('只有 Windows 才有「无扩展名命令 → *.cmd shim」这套语义（PATHEXT/ComSpec）：Linux CI 无法复现，纯函数分支已由 check-command.test.js 覆盖')
  }
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const cwd = dir()
  const result = await runChecks({ checks: [check('pnpm', ['pnpm', '-v'], { skipIfMissing: true })], cwd })
  if (result.skipped === 1) {
    return t.skip('这台机器确实没有 pnpm（PATH 里找不到 .cmd/.exe 入口）：跳过，不是被测逻辑静默跳过')
  }
  assert.equal(result.ok, true, `有 pnpm 就必须真跑通：${result.results[0].outputTail}`)
  assert.match(result.results[0].outputTail, /\d+\.\d+/, 'pnpm -v 的版本号应出现在输出里')
  rmSync(cwd, { recursive: true, force: true })
})

test('真进程（Windows）：.cmd 经 ComSpec 执行，带空格的参数原样到达', async t => {
  if (process.platform !== 'win32') {
    return t.skip('只有 Windows 才有 .cmd/ComSpec 边界：Linux CI 无法复现，ComSpec 参数构造已由 check-command.test.js 断言')
  }
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  const cwd = dir()
  const probe = join(cwd, 'orch-args-probe.cmd')
  writeFileSync(probe, '@echo off\r\n> "%~dp0args.txt" echo(%~1\r\nexit /b 0\r\n', 'utf8')
  const result = await runChecks({ checks: [check('探针', [probe, 'a b'])] , cwd })
  assert.equal(result.ok, true, `经 ComSpec 的 .cmd 应退出 0：${result.results[0].outputTail}`)
  assert.equal(readFileSync(join(cwd, 'args.txt'), 'utf8').trim(), 'a b')
  rmSync(cwd, { recursive: true, force: true })
})

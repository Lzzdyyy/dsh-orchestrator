// 可执行验收（P2-1 / A1）：task_create.checks 的规范化、执行与文案。
//
// 安全边界（定死，别再放宽）：
// 1) 命令只来自协调者的 `task_create`（写进 brief 快照）；`task_report` 没有任何命令参数，
//    子会话无法注入或覆盖要执行的命令。
// 2) argv 数组 + `shell: false`：不经 sh 拼串，参数里的 `&` / `|` / `;` / 引号
//    都只是普通字符，没有 shell 注入面。**唯一的 Windows 例外**是 `.cmd` / `.bat`
//    （CreateProcess 不能直接执行批处理）：它们经 ComSpec `/d /s /c` 执行，命令行由
//    `src/check-command.ts` 从 argv 逐项转义重建；参数含双引号/控制字符时直接判失败
//    （cmd 没有引号转义语法，拼下去就是注入面）。
// 3) cwd 固定为任务自己的目录（worktree 检出优先，否则 target），不继承主会话目录。
// 4) 每条有超时上限（默认 120s、最多 600s），stdout/stderr 各只留最后 4 KiB。
// 5) 检查跑在**插件宿主进程**里（宿主权限），不是子会话沙箱——这一点文档里必须如实写明，
//    不假装它是沙箱隔离。
import { spawn as spawnProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { planCheckSpawn, searchedText } from '../../kernel/src/check-command.ts'
import { recordOf, text } from '../../kernel/src/util.ts'

/** 单任务最多几条检查（再多就该拆任务了，也避免交付时长时间阻塞）。 */
export const MAX_CHECKS = 5
/** argv 最多几个元素（含命令本身）。 */
const MAX_ARGV_ITEMS = 16
/** 单个 argv 元素字符上限。 */
const MAX_ARG_CHARS = 2000
/** 整条命令（argv 拼起来）的字符上限。 */
const MAX_COMMAND_CHARS = 4000
const DEFAULT_TIMEOUT_MS = 120_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 600_000
/** stdout / stderr 各留最后这么多 UTF-8 字节（按码点回退，不切断代理对）。 */
export const MAX_OUTPUT_BYTES = 4096
/** 超时先 SIGTERM，这么久还没退出再 SIGKILL。 */
const KILL_GRACE_MS = 5_000
/** 失败文案里给最后几行输出。 */
const FAILURE_OUTPUT_LINES = 10
const MAX_NAME_CHARS = 80
const CHECK_FIELDS = new Set<string>(['name', 'command', 'timeoutMs', 'skipIfMissing'])

/** 规范化后的检查项（内部规范形状，`argv` 是执行用的 argv 数组）。 */
export interface Check {
  name: string
  argv: string[]
  timeoutMs: number
  skipIfMissing: boolean
}

/** 台账/面板里的公开 spec（与 task_create 入参一致：`command` 仍是 argv 数组）。 */
export interface CheckSpec {
  name: string
  command: string[]
  timeoutMs: number
  skipIfMissing: boolean
}

/** `normalizeChecks` 的结果（判别联合：ok 是唯一分叉点）。 */
export type NormalizeChecksResult =
  | { ok: true; checks: Check[] }
  | { ok: false; error: string }

/** 一条检查的执行结果（台账行；`ok` 只在真正跑过时给）。 */
export interface CheckResult {
  name: string
  command: string
  argv: string[]
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  skipped: boolean
  missing: boolean
  truncated: boolean
  durationMs: number
  outputTail: string
  error: string | null
  ok?: boolean
}

/** 一次验收的汇总结果。 */
export interface AcceptanceSummary {
  ok: boolean
  ranAt: number
  cwd: string | null
  total: number
  passed: number
  skipped: number
  failed: number
  results: CheckResult[]
}

/** 只读验收记录的读取形状（台账 `acceptance_json` / 汇总结果都满足）。 */
export interface AcceptanceRecordLike {
  ok?: unknown
  ranAt?: unknown
  cwd?: unknown
  total?: unknown
  passed?: unknown
  skipped?: unknown
  failed?: unknown
  results?: unknown
}

/** `acceptanceGapOf` / `checksOf` 用到的任务行字段。 */
export interface AcceptanceTaskLike {
  brief?: { checks?: unknown } | null
  acceptance?: { spec?: unknown; attempts?: unknown; ok?: unknown; total?: unknown; passed?: unknown; skipped?: unknown; results?: unknown } | null
  attempts?: unknown
  worktree_path?: unknown
  target_dir?: unknown
}

/** 单条检查的执行计划（`check-command.ts` 的判别形状）。 */
interface SpawnPlan {
  kind: 'spawn'
  command: string
  args: string[]
  options: Record<string, unknown>
}
interface MissingPlan {
  kind: 'missing'
  command: string
  args: string[]
  options: Record<string, unknown>
  searched: unknown[]
}
interface UnsafePlan {
  kind: 'unsafe'
  command: string
  args: string[]
  options: Record<string, unknown>
  unsafeIndex?: number
}
type CheckSpawnPlan = SpawnPlan | MissingPlan | UnsafePlan

/** 一条检查带给 `shapeCheckResult` 的收尾补丁。 */
interface CheckPatch {
  note?: string
  exitCode?: number | null
  signal?: string | null
  skipped?: boolean
  missing?: boolean
  error?: string
}

export interface RunOneOptions {
  cwd: string
  spawnImpl: typeof spawnProcess
  killGraceMs: number
  maxOutputBytes: number
  now: () => number
  platform: string
  env: Record<string, string | undefined>
  isFile?: (path: string) => boolean
}

export interface RunChecksOptions {
  checks?: unknown
  cwd?: unknown
  spawnImpl?: typeof spawnProcess
  now?: () => number
  killGraceMs?: number
  maxOutputBytes?: number
  platform?: string
  env?: Record<string, string | undefined>
  isFile?: (path: string) => boolean
}

// argv 里的普通参数直接展示；含空白或 shell 元字符的用 JSON 引号包起来，和终端里看到的接近。
const quoteArg = (arg: string): string => /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg) ? arg : JSON.stringify(arg)

/** argv → 可读命令（只用于展示，永远不要拿它去 shell 执行）。 */
export function commandText(argv: unknown): string {
  return (Array.isArray(argv) ? argv : []).map(arg => quoteArg(String(arg))).join(' ')
}

type CheckNormalization = { ok: true; check: Check } | { ok: false; error: string }
const invalidChecks = (error: string): NormalizeChecksResult => ({ ok: false, error })
const invalidCheck = (error: string): CheckNormalization => ({ ok: false, error })

/** 单个 argv 元素的校验（纯）：字符串或错误文案。 */
const parseArg = (arg: unknown, where: string): { ok: true; value: string } | { ok: false; error: string } => {
  if (typeof arg !== 'string') return { ok: false, error: `${where} 必须是字符串` }
  if (text(arg) === '') return { ok: false, error: `${where} 不能为空` }
  if (arg.includes('\u0000')) return { ok: false, error: `${where} 含 NUL 字符` }
  if (arg.length > MAX_ARG_CHARS) return { ok: false, error: `${where} 太长（${arg.length} 字，单项上限 ${MAX_ARG_CHARS}）` }
  return { ok: true, value: arg }
}

/** 单条检查的归一（纯）：不合法时给带下标的错误文案；`names` 用于同表内查重。 */
function normalizeCheck(raw: unknown, index: number, names: Set<string>): CheckNormalization {
  const at = (field: string): string => `checks[${index}].${field}`
  const item = recordOf(raw)
  if (item === undefined) return invalidCheck(`checks[${index}] 必须是对象`)
  const unknown = Object.keys(item).filter(key => !CHECK_FIELDS.has(key))
  if (unknown.length > 0) {
    return invalidCheck(`checks[${index}] 有不认识的字段 ${unknown.join('、')}（只接受 name / command / timeoutMs / skipIfMissing）`)
  }
  if (item.name !== undefined && item.name !== null && typeof item.name !== 'string') {
    return invalidCheck(`${at('name')} 必须是字符串`)
  }
  const name = text(item.name) === '' ? `check-${index + 1}` : text(item.name)
  if (name.length > MAX_NAME_CHARS) {
    return invalidCheck(`${at('name')} 太长（${name.length} 字，上限 ${MAX_NAME_CHARS}）`)
  }
  if (names.has(name)) {
    return invalidCheck(`checks 里 name 重复：${name}（台账按 name 记结果，必须唯一）`)
  }
  names.add(name)
  if (!Array.isArray(item.command)) {
    return invalidCheck(`${at('command')} 必须是 argv 数组（如 ["node","--test"]）；不接受 shell 字符串——`
      + '命令在插件进程里按参数直接执行，不经过 cmd/sh，没有拼串注入面')
  }
  const command = item.command as unknown[]
  if (command.length === 0) return invalidCheck(`${at('command')} 不能是空数组`)
  if (command.length > MAX_ARGV_ITEMS) {
    return invalidCheck(`${at('command')} 最多 ${MAX_ARGV_ITEMS} 个参数（收到 ${command.length} 个）`)
  }
  const argv: string[] = []
  let totalChars = 0
  for (const [position, arg] of command.entries()) {
    const parsed = parseArg(arg, `${at('command')}[${position}]`)
    if (parsed.ok !== true) return parsed
    totalChars += parsed.value.length
    argv.push(parsed.value)
  }
  if (totalChars > MAX_COMMAND_CHARS) {
    return invalidCheck(`${at('command')} 太长（${totalChars} 字，总长上限 ${MAX_COMMAND_CHARS}）`)
  }
  const timeoutMs = item.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return invalidCheck(`${at('timeoutMs')} 必须是数字（毫秒）`)
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return invalidCheck(`${at('timeoutMs')} 必须在 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 之间（收到 ${timeoutMs}）`)
  }
  const skipIfMissing = item.skipIfMissing ?? false
  if (typeof skipIfMissing !== 'boolean') {
    return invalidCheck(`${at('skipIfMissing')} 必须是布尔值`)
  }
  return { ok: true, check: { name, argv, timeoutMs, skipIfMissing } }
}

/**
 * 规范化并校验 checks（纯函数）。
 *
 * 接受 `[{ name?, command: string[], timeoutMs?, skipIfMissing? }]`；缺省 name 按 check-1.. 命名。
 * 返回 `{ ok: true, checks }` 或 `{ ok: false, error }`。空数组 / undefined 视为「没有检查」。
 */
export function normalizeChecks(input: unknown): NormalizeChecksResult {
  if (input === undefined || input === null) return { ok: true, checks: [] }
  if (!Array.isArray(input)) return invalidChecks(`checks 必须是数组；收到的是 ${input === null ? 'null' : typeof input}`)
  const list: unknown[] = input
  if (list.length === 0) return { ok: true, checks: [] }
  if (list.length > MAX_CHECKS) return invalidChecks(`checks 最多 ${MAX_CHECKS} 条（收到 ${list.length} 条）`)
  const checks: Check[] = []
  const names = new Set<string>()
  for (const [index, raw] of list.entries()) {
    const normalized = normalizeCheck(raw, index, names)
    if (normalized.ok !== true) return { ok: false, error: normalized.error }
    checks.push(normalized.check)
  }
  return { ok: true, checks }
}

/** 任务里的检查清单（brief 是创建时快照，验收记录里的 spec 是兜底）。坏数据当没有。 */
export function checksOf(task: AcceptanceTaskLike | null | undefined): Check[] {
  const normalized = normalizeChecks(task?.brief?.checks ?? task?.acceptance?.spec)
  return normalized.ok === true ? normalized.checks : []
}

/**
 * 结算前的验收闸门（P0-1）：`completed` 自然收尾要落「已交付待确认」时，必须有**本轮**通过验收的证据。
 *
 * 为什么需要它：验收只在 `task_report({ status: 'done' })` 里跑（`runAcceptance`）。子会话既不报 done、
 * 或报了 done 但验收失败之后又结束回合，结算会把 `running` 直接推成 `delivered`——等于绕过验收。
 *
 * 「本轮」的判据：`tasks.acceptance.attempts` 与 `tasks.attempts` 相等。追问/续跑会让 `attempts + 1`，
 * 上一轮通过的证据因此自动失效；旧记录没有 `attempts` 一律当「没有证据」（fail-closed，可 resume 补报）。
 */
export function acceptanceGapOf(task: AcceptanceTaskLike | null | undefined): { status: 'failed'; reason: string } | undefined {
  const raw = task?.brief?.checks ?? task?.acceptance?.spec
  if (raw === undefined || raw === null) return undefined
  const normalized = normalizeChecks(raw)
  if (normalized.ok !== true) {
    return {
      status: 'failed',
      reason: `验收配置不可解析：${normalized.error}。本轮没有可执行的验收，拒绝交付（未落「已交付待确认」）；请协调者修正 checks 后用 task_message({ action: "retry" }) 重派`,
    }
  }
  if (normalized.checks.length === 0) return undefined
  const record = task?.acceptance
  const attempts = typeof task?.attempts === 'number' && Number.isFinite(task.attempts) ? task.attempts : 0
  const sameRound = record !== null && record !== undefined && typeof record === 'object' && record.attempts === attempts
  if (sameRound && record.ok === true) return undefined
  if (sameRound) {
    return {
      status: 'failed',
      reason: `本轮验收未通过（${acceptanceCountText(record)}）：交付被拒绝，未落「已交付待确认」；修完用 task_message({ action: "resume" }) 续跑补报 done（会重跑验收），或 task_message({ action: "retry" }) 重派`,
    }
  }
  const names = normalized.checks.map(check => check.name).join('、')
  return {
    status: 'failed',
    reason: `配了 ${normalized.checks.length} 条可执行验收检查（${names}），但本轮没有通过验收的记录：子会话没有 task_report({ status: "done" })，验收未执行，拒绝交付（未落「已交付待确认」）；用 task_message({ action: "resume" }) 让原会话补报 done（会重跑验收），或 task_message({ action: "retry" }) 重派`,
  }
}

/**
 * 内部规范形状 → 台账/面板里的公开 spec（`command` 仍是 argv 数组，与 task_create 入参一致）。
 * 只在这里转换：入参形状、brief 快照、验收记录三处永远是同一种写法，不会一边 argv 一边 command。
 */
export function specOf(checks: unknown): CheckSpec[] {
  return (Array.isArray(checks) ? checks : []).map(check => ({
    name: check.name,
    command: [...check.argv],
    timeoutMs: check.timeoutMs,
    skipIfMissing: check.skipIfMissing,
  }))
}

/** 执行目录：隔离任务用检出目录，普通任务用 target 目录；不继承主会话目录。 */
export function executionDirOf(task: AcceptanceTaskLike | null | undefined): string {
  const worktree = text(task?.worktree_path)
  if (worktree !== '') return worktree
  return text(task?.target_dir)
}

// 只留尾部：输出可能很大（构建日志），全存会把台账撑爆。
// 预算按 UTF-8 字节计（与 MAX_OUTPUT_BYTES 的名字一致）；从尾部按码点回退，绝不切断代理对。
const tail = (value: unknown, maxBytes: number): string => {
  const input = String(value ?? '')
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let bytes = 0
  let start = input.length
  while (start > 0) {
    const low = input.charCodeAt(start - 1)
    let width = 1
    if (low >= 0xdc00 && low <= 0xdfff && start >= 2) {
      const high = input.charCodeAt(start - 2)
      if (high >= 0xd800 && high <= 0xdbff) width = 2
    }
    const size = Buffer.byteLength(input.slice(start - width, start), 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    start -= width
  }
  return input.slice(start)
}

const failureBase = (check: Check): CheckResult => ({
  name: check.name,
  command: commandText(check.argv),
  argv: check.argv,
  exitCode: null,
  signal: null,
  timedOut: false,
  skipped: false,
  missing: false,
  truncated: false,
  durationMs: 0,
  outputTail: '',
  error: null,
})

/** 报错里点名的命令（太长就截断，票据要能读）。 */
const shortCommand = (value: unknown): string => {
  const textValue = text(value)
  return textValue.length > 120 ? `${textValue.slice(0, 120)}…` : textValue
}

/**
 * Windows 上命令解析失败的说明：必须说清「找过哪些名字/路径」。
 * 旧行为的坑正是这里——裸 `pnpm` 只给一句 ENOENT，`skipIfMissing` 一开就静默跳过，看起来像没装。
 */
function missingNote(command: unknown, searched: unknown): string {
  const list = searchedText(searched)
  const where = list === ''
    ? 'PATH 里没有可用的绝对目录（无法解析）'
    : `已查找 ${Array.isArray(searched) ? searched.length : 0} 个候选路径：${list}`
  return '[未执行] 未找到命令「' + shortCommand(command) + '」：Windows 上按 PATH + PATHEXT 只认 .COM/.EXE/.BAT/.CMD 入口'
    + `（同名的 bash shim 不算）；${where}`
}

/** `.cmd/.bat` 参数无法安全编码的说明：解释为什么拒绝，而不是硬拼成 shell 字符串。 */
function unsafeArgNote(plan: UnsafePlan): string {
  const index = typeof plan.unsafeIndex === 'number' && Number.isInteger(plan.unsafeIndex) ? plan.unsafeIndex : 0
  const label = index === 0 ? '命令本身' : `command[${index}]`
  return `[未执行] ${label} 含 cmd.exe 无法安全转义的字符（双引号或控制字符）：cmd 没有引号转义语法，`
    + '继续拼接就等于命令注入面，所以这里直接判失败。把这一个参数改掉，或改用 .exe 入口。'
}

/**
 * 一条检查的结果形状（纯）：把收尾时刻的 patch / 输出 / 超时与截断标志组装成台账行。
 *
 * `endedAt` 由调用点给（调用点只调一次 `now()`，口径与旧实现一致：收尾时的时刻减 `startedAt`）。
 * 身份字段（name / command / argv）来自 `failureBase(check)`，由调用点展开在前面。
 */
function shapeCheckResult({
  patch = {},
  stdout,
  stderr,
  timedOut,
  truncated,
  startedAt,
  endedAt,
}: {
  patch?: CheckPatch
  stdout: string
  stderr: string
  timedOut: boolean
  truncated: boolean
  startedAt: number
  endedAt: number
}): Omit<CheckResult, 'name' | 'command' | 'argv'> {
  const outputTail = [patch.note ?? '', stdout, stderr === '' ? '' : `[stderr]\n${stderr}`]
    .filter(part => part !== '').join('\n')
  const exitCode = typeof patch.exitCode === 'number' && Number.isInteger(patch.exitCode) ? patch.exitCode : null
  return {
    exitCode,
    signal: patch.signal ?? null,
    timedOut,
    skipped: patch.skipped === true,
    missing: patch.missing === true,
    truncated,
    durationMs: Math.max(0, endedAt - startedAt),
    outputTail,
    error: patch.error ?? null,
    ok: patch.skipped !== true && timedOut !== true && patch.error === undefined && exitCode === 0,
  }
}

/**
 * 跑一条检查。永远 resolve（不抛）：交付流程不能因为子进程怪异行为整段崩掉。
 * spawnImpl 可注入（测试用），签名与 node:child_process.spawn 相同。
 * `platform` / `env` / `isFile` 只用于决定 Windows 的解析与 ComSpec 边界（测试可注入以跨平台覆盖）。
 */
function runOne(check: Check, {
  cwd, spawnImpl, killGraceMs, maxOutputBytes, now, platform, env, isFile,
}: RunOneOptions): Promise<CheckResult> {
  return new Promise(resolve => {
    const startedAt = now()
    const base = failureBase(check)
    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let settled = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let hardTimer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawnProcess> | undefined

    const collect = (stream: 'stdout' | 'stderr', chunk: { toString: (encoding: string) => string }): void => {
      const next = (stream === 'stdout' ? stdout : stderr) + chunk.toString('utf8')
      if (Buffer.byteLength(next, 'utf8') > maxOutputBytes) truncated = true
      if (stream === 'stdout') stdout = tail(next, maxOutputBytes)
      else stderr = tail(next, maxOutputBytes)
    }
    const finish = (patch: CheckPatch = {}): void => {
      if (settled === true) return
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
      clearTimeout(hardTimer)
      // 子进程还活着（超时兜底 / 父进程放弃）→ 尽量收尸，别留孤儿。
      if (child !== undefined && child.exitCode === null && child.killed !== true) {
        try { child.kill('SIGKILL') } catch { /* 已经没了 */ }
      }
      const endedAt = now()
      resolve({
        ...base,
        ...shapeCheckResult({ patch, stdout, stderr, timedOut, truncated, startedAt, endedAt }),
      })
    }

    try {
      // 解析 → 执行计划：非 Windows 原样 spawn；Windows 上无扩展名命令先按 PATH × PATHEXT 找入口，
      // .cmd/.bat 再改经 ComSpec（参数在 check-command.ts 里逐项转义）。
      const plan = planCheckSpawn(check.argv, { platform, env, isFile }) as CheckSpawnPlan
      if (plan.kind === 'missing') {
        // 解析不到命令：按「命令不存在」处理（skipIfMissing 仍可跳过），但错误里要说清找过哪些路径。
        finish({
          error: 'ENOENT',
          missing: true,
          skipped: check.skipIfMissing === true,
          note: missingNote(check.argv[0], plan.searched),
        })
        return
      }
      if (plan.kind === 'unsafe') {
        // 不是「没装」而是「参数无法安全传过去」：判失败，不给 skipIfMissing 当挡箭牌。
        finish({ error: 'UNSAFE_ARG', note: unsafeArgNote(plan) })
        return
      }
      child = spawnImpl(plan.command, plan.args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...plan.options,
      })
    } catch (error) {
      const code = typeof recordOf(error)?.code === 'string' ? recordOf(error)?.code as string : 'SPAWN_FAILED'
      finish({ error: code, missing: code === 'ENOENT', skipped: code === 'ENOENT' && check.skipIfMissing === true })
      return
    }
    // 子进程可能在 'error' / 'close' 之前就给出管道对象；缺管道时按空输出处理。
    child.stdout?.on('data', chunk => collect('stdout', chunk))
    child.stderr?.on('data', chunk => collect('stderr', chunk))
    child.on('error', error => {
      const code = typeof recordOf(error)?.code === 'string' ? recordOf(error)?.code as string : 'SPAWN_FAILED'
      // ENOENT = 命令不存在：skipIfMissing 时跳过（防「机器上没装 pnpm」把任务卡死）。
      finish({ error: code, missing: code === 'ENOENT', skipped: code === 'ENOENT' && check.skipIfMissing === true })
    })
    child.on('close', (code, signal) => finish({ exitCode: code, signal }))
    timeoutTimer = setTimeout(() => {
      timedOut = true
      try { child?.kill('SIGTERM') } catch { /* 已经退出 */ }
      graceTimer = setTimeout(() => {
        try { child?.kill('SIGKILL') } catch { /* 已经退出 */ }
      }, killGraceMs)
      // 硬兜底：close 事件没来也必须有结果（Windows 上杀进程偶尔不触发 close）。
      hardTimer = setTimeout(() => finish({ error: 'KILL_TIMEOUT' }), killGraceMs + 1_000)
    }, check.timeoutMs)
  })
}

/**
 * 按顺序执行 checks（串行：并发跑构建/测试会互相抢资源，也让耗时归因变糊）。
 */
export async function runChecks({
  checks, cwd, spawnImpl = spawnProcess, now = Date.now,
  killGraceMs = KILL_GRACE_MS, maxOutputBytes = MAX_OUTPUT_BYTES,
  platform = process.platform, env = process.env, isFile,
}: RunChecksOptions = {}): Promise<AcceptanceSummary> {
  const list: Check[] = Array.isArray(checks) ? checks : []
  const dir = text(cwd)
  const ranAt = now()
  const results: CheckResult[] = []
  let dirError: string | undefined
  if (dir === '') dirError = '任务没有目标目录：验收命令只在任务自己的 target / worktree 目录里执行'
  else {
    try {
      if (statSync(dir).isDirectory() !== true) dirError = `任务目标目录不是目录：${dir}`
    } catch {
      dirError = `任务目标目录不存在：${dir}`
    }
  }
  if (dirError !== undefined) {
    for (const check of list) {
      results.push({
        ...failureBase(check),
        error: 'CWD_MISSING',
        outputTail: `[未执行] ${dirError}`,
      })
    }
    return summarize({ ranAt, cwd: dir === '' ? null : dir, results })
  }
  for (const check of list) {
    results.push(await runOne(check, {
      cwd: dir, spawnImpl, killGraceMs, maxOutputBytes, now, platform, env, isFile,
    }))
  }
  return summarize({ ranAt, cwd: dir, results })
}

function summarize({ ranAt, cwd, results }: { ranAt: number; cwd: string | null; results: CheckResult[] }): AcceptanceSummary {
  const counts = results.reduce((acc, item) => ({
    passed: acc.passed + (item.ok === true ? 1 : 0),
    skipped: acc.skipped + (item.skipped === true ? 1 : 0),
    failed: acc.failed + (item.ok !== true && item.skipped !== true ? 1 : 0),
  }), { passed: 0, skipped: 0, failed: 0 })
  return { ok: counts.failed === 0, ranAt, cwd, total: results.length, ...counts, results }
}

/** 验收结果里的条目（坏数据当空）。 */
const resultsOf = (record: Record<string, unknown> | undefined): unknown[] => (Array.isArray(record?.results) ? record.results : [])
/** 未通过的条目：跳过的不算失败。 */
const failedResultsOf = (record: Record<string, unknown> | undefined): unknown[] => resultsOf(record).filter(item => recordOf(item)?.ok !== true && recordOf(item)?.skipped !== true)
/** 被跳过的条目。 */
const skippedResultsOf = (record: Record<string, unknown> | undefined): unknown[] => resultsOf(record).filter(item => recordOf(item)?.skipped === true)

/** 「验收：2/2 通过」；失败时点名未通过的检查（回执 / 通知 / 面板小标共用）。 */
export function acceptanceCountText(result: unknown): string {
  const record = recordOf(result)
  const total = typeof record?.total === 'number' && Number.isFinite(record.total) ? record.total : 0
  if (total === 0) return '验收：未配置可执行检查'
  const passed = typeof record?.passed === 'number' && Number.isFinite(record.passed) ? record.passed : 0
  const skipped = typeof record?.skipped === 'number' && Number.isFinite(record.skipped) ? record.skipped : 0
  const suffix = skipped > 0 ? `（跳过 ${skipped} 条）` : ''
  const failedNames = failedResultsOf(record).map(item => recordOf(item)?.name ?? '?')
  if (record?.ok === true) return `验收：${passed}/${total} 通过${suffix}`
  return `验收：${passed}/${total} 通过（未通过 ${failedNames.length === 0 ? '?' : failedNames.join('、')}）${suffix}`
}

const lastLines = (value: unknown, count: number): string[] => {
  const lines = String(value ?? '').split(/\r?\n/).filter((line, index, all) => !(index === all.length - 1 && line === ''))
  return lines.slice(-count)
}

const FAILURE_LABELS: Readonly<Record<string, string>> = {
  CWD_MISSING: '未执行（目录问题）',
  ENOENT: '命令不存在（ENOENT）',
  UNSAFE_ARG: '未执行（参数无法安全传给 cmd.exe）',
}

/** 未通过原因的一句话标签（回执与台账共用一套口径）。 */
const failureLabel = (item: Record<string, unknown>): string => {
  // hasOwn：`error` 来自外部记录，`constructor`/`__proto__` 这类名字不能命中原型链。
  const known = typeof item.error === 'string' && Object.hasOwn(FAILURE_LABELS, item.error) ? FAILURE_LABELS[item.error] : undefined
  if (known !== undefined) return known
  if (item.timedOut === true) return '超时被杀'
  return item.exitCode === null ? '未拿到退出码' : `退出码 ${String(item.exitCode)}`
}

/** task_status 里的单条状态标签。 */
const resultState = (item: Record<string, unknown>): string => {
  if (item.ok === true) return '通过'
  if (item.skipped === true) return item.missing === true ? '已跳过（命令未找到）' : '已跳过'
  return item.timedOut === true ? '超时' : `失败(${String(item.exitCode ?? item.error ?? '?')})`
}

/** 失败回执正文：失败清单 + 输出尾部 + 怎么继续。任务状态不变，所以必须说清楚。 */
export function acceptanceFailureText(result: unknown): string {
  const record = recordOf(result)
  const lines = [
    `验收未通过：${acceptanceCountText(result)}`,
    '交付被拒绝：任务未进入待确认（状态不变，仍在进行中），产物未登记。',
  ]
  if (typeof record?.cwd === 'string' && record.cwd !== '') lines.push(`执行目录：${record.cwd}`)
  const failed = failedResultsOf(record)
  for (const raw of failed) {
    const item = recordOf(raw) ?? {}
    const bits: string[] = [failureLabel(item), `耗时 ${String(item.durationMs)}ms`]
    if (item.truncated === true) bits.push('输出已截断')
    lines.push(`- ${String(item.name)}「${String(item.command)}」：${bits.join('｜')}`)
    const tailLines = lastLines(item.outputTail, FAILURE_OUTPUT_LINES)
    if (tailLines.length > 0) {
      lines.push(`  输出尾部（最后 ${FAILURE_OUTPUT_LINES} 行）：`)
      for (const line of tailLines) lines.push(`  ${line}`)
    }
  }
  const skipped = skippedResultsOf(record)
    .map(item => {
      const entry = recordOf(item) ?? {}
      return `${String(entry.name)}（${String(entry.error ?? 'missing')}${entry.missing === true ? '：命令未找到' : ''}）`
    })
  if (skipped.length > 0) lines.push(`已跳过（skipIfMissing）：${skipped.join('、')}`)
  lines.push('如何继续：修完问题后重新 task_report({status:"done"})；需要用户拍板就 task_report({status:"blocked"})。')
  return lines.join('\n')
}

/** 通过回执（写进 kind:'acceptance' 消息 / 交付回执的一行）。 */
export function acceptancePassText(result: unknown): string {
  const record = recordOf(result)
  const lines = [`验收通过：${acceptanceCountText(result)}`]
  if (typeof record?.cwd === 'string' && record.cwd !== '') lines.push(`执行目录：${record.cwd}`)
  const skipped = skippedResultsOf(record)
  if (skipped.length > 0) {
    // 「跳过」必须写清原因：旧版裸 pnpm 在 Windows 上只会 ENOENT，跳过时看起来像什么都没发生。
    const reason = (item: unknown): string => {
      const entry = recordOf(item) ?? {}
      return entry.missing === true ? `${String(entry.name)}（命令未找到）` : String(entry.name)
    }
    lines.push(`已跳过（skipIfMissing）：${skipped.map(reason).join('、')}`)
  }
  return lines.join('｜')
}

/** task_detail 的检查清单（子会话提前知道自己要过什么）。 */
export function acceptanceDetailBlock(checks: unknown): string {
  const list = Array.isArray(checks) ? checks : []
  if (list.length === 0) return ''
  const lines = ['【可执行检查】交付前由插件在任务目录里自动执行（argv 直接执行、不经 shell 拼串；'
    + 'Windows 上 .cmd/.bat 经 ComSpec 传 argv）；未通过则拒绝交付，任务保持进行中：']
  for (const check of list) {
    const extras = [`超时 ${Math.round(check.timeoutMs / 1000)}s`]
    if (check.skipIfMissing === true) extras.push('命令缺失时跳过')
    lines.push(`- ${check.name}：${commandText(check.argv)}（${extras.join('；')}）`)
  }
  return lines.join('\n')
}

/** task_status 的验收段：一眼看到「过没过、谁没过、何时跑的」。 */
export function acceptanceStatusLines(record: unknown): string[] {
  const source = recordOf(record)
  if (source === undefined) return []
  const at = typeof source.ranAt === 'number' && Number.isFinite(source.ranAt) ? new Date(source.ranAt).toISOString() : '未知时间'
  const lines = [`${acceptanceCountText(record)}｜${at}${source.cwd ? `｜目录 ${String(source.cwd)}` : ''}`]
  for (const raw of resultsOf(source)) {
    const item = recordOf(raw) ?? {}
    lines.push(`- ${String(item.name)}（${String(item.command)}）：${resultState(item)}｜${String(item.durationMs)}ms${item.truncated === true ? '｜输出已截断' : ''}`)
  }
  return lines
}

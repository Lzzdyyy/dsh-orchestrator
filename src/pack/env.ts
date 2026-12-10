// 通用「环境变量配置」能力（计划 §5.5）。**双平台**：Windows / macOS，其它平台优雅降级。
//
// 硬约束（测试锁住）：
//   1. **存在性只回答布尔**：envPresence 不返回长度、前后缀、指纹；
//      **值只在进程内解析路径上出现**（persistedEnvValue / resolveEnvValue / hydrateDeclaredEnv），
//      只进内存与子进程环境，不写日志、不写文件、不进面板投影；
//   2. **默认零接触**：只生成可复制命令（占位符，不预填）；
//   3. **执行需二次确认**：Windows `setx` / macOS `launchctl setenv` 都会把密钥短暂暴露在进程命令行
//      （Windows 还写进 HKCU\Environment）；成功只回 `{ ok, code }`；
//   4. **只允许 manifest 声明过的变量**：未声明的 ref 直接拒绝（防「顺手设置一个我不知道的变量」）；
//   5. **平台矩阵**：读取回退 Windows=`HKCU\Environment`、macOS=`launchctl getenv`、其它=空（不抛错）；
//      写入 Windows=`setx`、macOS=`launchctl setenv`、其它=不支持自动写入（给手动说明）。
//   6. macOS 额外风险：`launchctl setenv` 写入的值对同用户其它进程可读（比 HKCU 更暴露），
//      所以插件侧只把 env 当便利入口；「真正怎么用这个值」属于技能层。

import { execFileSync, spawn } from 'node:child_process'
import type { PackManifest } from './manifest.ts'

/** 环境变量名语法（与 manifest 校验同源；这里再守一次，防绕过 tool 直接调路由）。 */
export const ENV_REF = /^[A-Z_][A-Z0-9_]*$/

/** `setx` 的值上限（Windows 文档：1024 字符）。 */
const SETX_MAX_CHARS = 1024

/** 进程/持久环境映射。 */
type EnvMap = Record<string, string | undefined>

/** 平台用户环境变量的存在性检查结果。 */
export interface EnvPresence {
  ref: unknown
  set: boolean
  valid: boolean
}

/**
 * 平台用户环境里是否已有该变量：Windows 看 `reg query HKCU\Environment` 的退出码，
 * macOS 看 `launchctl getenv` 的输出是否非空；两者都不解析、不返回、不记录值（与 envPresence 同一边界）。
 * 用途：宿主进程比变量更早启动时（常见于从旧终端拉起 DSH），面板不该把
 * 「用户已配置、重启后可见」误报成「未设置」。
 */
export function persistedEnvPresence(
  ref: unknown,
  { platform = process.platform, execFile = execFileSync }: { platform?: NodeJS.Platform; execFile?: typeof execFileSync } = {},
): boolean {
  if (typeof ref !== 'string' || !ENV_REF.test(ref)) return false
  if (platform === 'darwin') {
    try {
      const stdout = execFile('launchctl', ['getenv', ref], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
      return String(stdout ?? '').trim() !== ''
    } catch {
      return false
    }
  }
  if (platform !== 'win32') return false
  try {
    execFile('reg', ['query', 'HKCU\\Environment', '/v', ref], { stdio: 'ignore', windowsHide: true, timeout: 2000 })
    return true
  } catch {
    return false
  }
}

/** 只回答存在性，绝不读值。persistedEnv 可选：进程环境没有时再问用户级持久变量。 */
export function envPresence(
  ref: unknown,
  env: EnvMap = process.env,
  { persistedEnv }: { persistedEnv?: (ref: string) => boolean } = {},
): EnvPresence {
  if (typeof ref !== 'string' || !ENV_REF.test(ref)) return { ref, set: false, valid: false }
  const value = env[ref]
  if (typeof value === 'string' && value !== '') return { ref, set: true, valid: true }
  const stored = typeof persistedEnv === 'function' && persistedEnv(ref) === true
  return { ref, set: stored, valid: true }
}

/** `reg query` 输出里 `    REF    REG_SZ    <值>` 一行：同一行余下都是值（值可含空格，也可能为空）。 */
function parseRegQueryValue(stdout: unknown, ref: string): string | undefined {
  const match = new RegExp(`^\\s+${ref}\\s+REG_[A-Z_]+\\s+(.*)$`, 'm').exec(String(stdout ?? ''))
  if (match === null) return undefined
  // 正则含 (.*)，匹配成功时第一捕获组必然存在。
  const value = match[1]!.replace(/\r$/, '')
  return value === '' ? undefined : value
}

/**
 * 读平台用户环境的**值**：Windows=`reg query HKCU\Environment`，macOS=`launchctl getenv`；只给进程内解析用。
 * 边界与 persistedEnvPresence 同源：值只作为返回值存在——不写日志、不写文件、不进任何投影；
 * 其它平台 / 非法变量名 / 读不到一律返回 undefined（优雅降级，不报错）。
 * @param key - Windows 注册表键路径，默认 `HKCU\Environment`（测试可指向临时键，避免碰真实环境变量）
 */
export function persistedEnvValue(
  ref: unknown,
  { platform = process.platform, execFile = execFileSync, key = 'HKCU\\Environment' }: { platform?: NodeJS.Platform; execFile?: typeof execFileSync; key?: string } = {},
): string | undefined {
  if (typeof ref !== 'string' || !ENV_REF.test(ref)) return undefined
  try {
    if (platform === 'darwin') {
      const stdout = execFile('launchctl', ['getenv', ref], {
        encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      const value = String(stdout ?? '').replace(/\r?\n$/, '')
      return value === '' ? undefined : value
    }
    if (platform !== 'win32') return undefined
    const stdout = execFile('reg', ['query', key, '/v', ref], {
      encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseRegQueryValue(stdout, ref)
  } catch {
    return undefined
  }
}

/**
 * 通用 env 解析（只处理调用方声明过的 ref）：
 *   1. 进程环境有非空值 → 直接用（进程值优先）；
 *   2. 进程环境缺失 → 回退平台用户环境（Windows `HKCU\Environment` / macOS `launchctl getenv`，其它平台跳过）；
 *   3. **只认 declaredRefs**：未声明的 ref 返回 undefined 且不触发注册表读取；
 *   4. 返回值只供进程内使用（补进子进程 env / 当前进程 env），不落盘、不写日志。
 */
export function resolveEnvValue(
  ref: unknown,
  { env = process.env, declaredRefs, platform = process.platform, readPersisted }: {
    env?: EnvMap
    declaredRefs?: string[]
    platform?: NodeJS.Platform
    readPersisted?: (ref: string) => string | undefined
  } = {},
): string | undefined {
  if (typeof ref !== 'string' || !ENV_REF.test(ref)) return undefined
  if (!Array.isArray(declaredRefs) || !declaredRefs.includes(ref)) return undefined
  const current = env?.[ref]
  if (typeof current === 'string' && current !== '') return current
  const read = typeof readPersisted === 'function' ? readPersisted : (candidate: string) => persistedEnvValue(candidate, { platform })
  const stored = read(ref)
  return typeof stored === 'string' && stored !== '' ? stored : undefined
}

/**
 * 通用修法：把 manifest 声明过、但进程环境里缺失的变量从平台用户环境补进 `env`（默认 `process.env`）。
 * 补进来之后，本进程之后起的子进程（包会话里的 CLI）就能继承到——用户不必为了一个 setx 重启 DSH。
 * 只填空位、绝不覆盖已有值；返回只含补过的 ref 名（**不含值**），值只在内存。
 */
export function hydrateDeclaredEnv(
  manifest: PackManifest,
  { env = process.env, platform = process.platform, readPersisted }: {
    env?: EnvMap
    platform?: NodeJS.Platform
    readPersisted?: (ref: string) => string | undefined
  } = {},
): { filled: string[] } {
  const filled: string[] = []
  if (env === null || typeof env !== 'object') return { filled }
  const declaredRefs = (Array.isArray(manifest?.env) ? manifest.env : [])
    .map(item => item?.ref)
    .filter((ref): ref is string => typeof ref === 'string' && ENV_REF.test(ref))
  for (const ref of declaredRefs) {
    const current = env[ref]
    if (typeof current === 'string' && current !== '') continue
    const value = resolveEnvValue(ref, { env, declaredRefs, platform, readPersisted })
    if (value === undefined) continue
    env[ref] = value
    filled.push(ref)
  }
  return { filled }
}

/** manifest 声明的一条 env 在进程里的状态投影（面板/健康检查共用）。 */
export interface EnvSummaryItem {
  ref: string
  kind: string
  required: boolean
  purpose: string
  consumers: string[]
  docs?: string
  set: boolean
  valid: boolean
}

/** 按 manifest 汇总环境变量状态（面板/健康检查共用；顺序与声明一致）。 */
export function envSummary(
  manifest: PackManifest,
  env: EnvMap = process.env,
  options: { persistedEnv?: (ref: string) => boolean } = {},
): EnvSummaryItem[] {
  return manifest.env.map(item => {
    const { ref: _ref, ...presence } = envPresence(item.ref, env, options)
    return {
      ref: item.ref,
      kind: item.kind,
      required: item.required !== false,
      purpose: item.purpose,
      consumers: Array.isArray(item.consumers) ? item.consumers : [],
      ...(item.docs === undefined ? {} : { docs: item.docs }),
      ...presence,
    }
  })
}

/** 可复制命令生成结果（默认路径：零接触；值处只给占位符）。 */
export interface EnvCommand {
  ok: true
  mode: string
  command: string
  notes: string[]
}

/** 生成可复制命令（默认路径：零接触）。值处只给占位符，绝不预填。 */
export function envCommand(
  ref: string,
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): EnvCommand | { ok: false; error: string } {
  if (!ENV_REF.test(ref)) return { ok: false, error: `变量名不合法：${JSON.stringify(ref)}` }
  if (platform === 'win32') {
    return {
      ok: true,
      mode: 'copy',
      command: `setx ${ref} "<你的值>"`,
      notes: [
        'setx 写入用户级环境变量（HKCU\\Environment），对之后新启动的进程可见。',
        'setx 有 1024 字符上限；值会保存在注册表里（风险自担）。',
        '设置后必须彻底退出并重启 DSH，宿主进程与包会话才能读到。',
        '只想临时验证当前 PowerShell 会话可用：`$env:' + ref + '="<你的值>"`（不持久）。',
      ],
    }
  }
  if (platform === 'darwin') {
    return {
      ok: true,
      mode: 'copy',
      command: `launchctl setenv ${ref} "<你的值>"`,
      notes: [
        'launchctl setenv 写 launchd 用户会话环境，只影响之后启动的进程；设置后必须彻底退出并重启 DSH。',
        '注意：该值对同用户的其它进程也可读（比 Windows HKCU 更暴露）；更稳的做法是让工具自己登录落盘（见包技能说明）。',
        '只想临时验证当前 shell 会话可用：`export ' + ref + '="<你的值>"`（不持久）。',
      ],
    }
  }
  return {
    ok: true,
    mode: 'copy',
    command: `export ${ref}="<你的值>"`,
    notes: [
      '当前平台不支持自动写入环境变量：请把上面这行写进 shell profile（或平台提供的持久化方式）。',
      '设置后必须彻底退出并重启 DSH，宿主进程才能读到。',
    ],
  }
}

/** 写入用户环境变量的结果（只含状态，绝不回显值）。 */
export interface SetxResult {
  ok: boolean
  code?: string
  error?: string
}

/**
 * 由插件执行「写入用户环境变量」（可选、需明确确认）：
 * Windows → `setx REF value`（写 HKCU\Environment）；macOS → `launchctl setenv REF value`；
 * 其它平台不执行，回可读的「请手动设置」（不抛错）。
 * 返回只含 `{ ok, code }`：值不回显、不写日志（调用方负责不记录 value）。
 */
export function executeSetx({
  ref,
  value,
  confirm,
  allowedRefs,
  platform = process.platform,
  spawnFn = spawn,
  timeoutMs = 15000,
}: {
  ref?: string
  value?: string
  confirm?: boolean
  allowedRefs?: string[]
  platform?: NodeJS.Platform
  spawnFn?: typeof spawn
  timeoutMs?: number
} = {}): Promise<SetxResult> {
  const command = platform === 'win32' ? 'setx' : platform === 'darwin' ? 'launchctl' : undefined
  if (command === undefined) {
    return Promise.resolve({ ok: false, code: 'PLATFORM_UNSUPPORTED', error: '当前平台不支持自动写入环境变量：请复制命令手动设置（或写进 shell profile）' })
  }
  if (!Array.isArray(allowedRefs) || ref === undefined || !allowedRefs.includes(ref)) {
    return Promise.resolve({ ok: false, code: 'ENV_NOT_DECLARED', error: `包没有声明环境变量 ${JSON.stringify(ref)}，拒绝设置` })
  }
  if (confirm !== true) {
    const where = platform === 'win32' ? '写入 HKCU\\Environment' : '写入 launchd 用户会话环境（同用户其它进程可读）'
    return Promise.resolve({ ok: false, code: 'CONFIRM_REQUIRED', error: `写入环境变量需要二次确认（密钥会短暂出现在进程命令行并${where}）` })
  }
  if (typeof value !== 'string' || value === '') {
    return Promise.resolve({ ok: false, code: 'ENV_VALUE_EMPTY', error: '值不能为空' })
  }
  if (platform === 'win32' && value.length > SETX_MAX_CHARS) {
    return Promise.resolve({ ok: false, code: 'ENV_VALUE_TOO_LONG', error: `setx 上限 ${SETX_MAX_CHARS} 字符` })
  }
  const args = platform === 'win32' ? [ref, value] : ['setenv', ref, value]
  return new Promise(resolve => {
    let settled = false
    const finish = (ok: boolean, code: string, error?: string) => {
      if (settled) return
      settled = true
      resolve(error === undefined ? { ok, code } : { ok, code, error })
    }
    let child
    try {
      child = spawnFn(command, args, { shell: false, windowsHide: true, stdio: 'ignore' })
    } catch {
      // 错误信息可能带命令（含值）：统一换成固定文案，绝不 `String(error)`。
      finish(false, 'ENV_SET_FAILED', `${command} 启动失败（未写入）`)
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      finish(false, 'ENV_SET_TIMEOUT', `${command} 超时（未确认写入）`)
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      finish(false, 'ENV_SET_FAILED', `${command} 启动失败（未写入）`)
    })
    child.on('exit', code => {
      clearTimeout(timer)
      if (code === 0) finish(true, 'OK')
      else finish(false, 'ENV_SET_FAILED', `${command} 退出码 ${code ?? '未知'}`)
    })
  })
}

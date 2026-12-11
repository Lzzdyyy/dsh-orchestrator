// 文颜 CLI 封装（P5）：调用解析 / render 冒烟 / 错误码映射。
//
// 设计边界（计划 §5）：
//   - 只封装 `render`（HTML 到文件）；publish/草稿记账已随重写删除——生产没有消费者。
//   - **不猜成功**：退出 0 但输出为空 / 不是公众号 HTML 都判失败；
//   - **凭据只走环境变量**：这里不读、不写、不打印 WECHAT_APP_ID/SECRET；环境原样透传；
//   - **APPDATA/LOCALAPPDATA 重定向**到包内 `.state/wenyan`（文颜会写 token 存储，P0 实测）；
//   - 入口必须是 realpath 真路径（pnpm junction 直接执行会 ERR_MODULE_NOT_FOUND，P0 实测）。

import { spawn } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cliEnvironment } from './install.ts'
import { errorMessage, text } from '../../kernel/src/util.ts'

const DEFAULT_THEME = 'default'
const TAIL = 8 * 1024
const WENYAN_COMMANDS = new Set(['render', 'publish', 'theme', '--version'])

type EnvMap = Record<string, string | undefined>

export interface WenyanInvocationOk {
  ok: true
  node: string
  entry: string
  version: string
  appDataDir?: string
}

export interface WenyanInvocationFailure {
  ok: false
  code: string
  error: string
}

export type WenyanInvocation = WenyanInvocationOk | WenyanInvocationFailure

export interface WenyanRunInput {
  command: string
  args: string[]
  env: EnvMap
  cwd?: string
  stdoutFile?: string
  timeoutMs?: number
}

export type WenyanRunResult =
  | { kind: 'exit'; code: number | null; stdout: string; stderrTail: string; bytes: number }
  | { kind: 'timeout'; error: string; stdout: string; stderrTail: string; bytes: number }
  | { kind: 'spawn-error'; error: string; stdout: string; stderrTail: string; bytes: number }

export type WenyanRunner = (input: WenyanRunInput) => Promise<WenyanRunResult>

/** 失败成员 `error` 为空串 = 子进程正常退出但退出码非 0：错误分类交给调用方。 */
type RunClipResult =
  | { ok: true; code: 0; timedOut: false; stdout: string; stderrTail: string; bytes: number }
  | { ok: false; code: string | number | null; error: string; timedOut?: boolean; stdout?: string; stderrTail?: string; bytes?: number }

export interface WenyanFailure {
  code: string
  error: string
  hint: string
}

export type RenderResult =
  | { ok: true; outFile: string; bytes: number }
  | { ok: false; code: string | number; error: string; stderrTail?: string }

export type SmokeResult =
  | { ok: true; bytes: number }
  | { ok: false; code: string | number; error: string }

/** 从 install.json 解析可执行调用。 */
export function resolveInvocation(record: unknown, { exists = existsSync }: { exists?: (path: string) => boolean } = {}): WenyanInvocation {
  const saved = record === null || typeof record !== 'object' ? undefined : record as {
    status?: unknown
    error?: unknown
    version?: unknown
    appDataDir?: unknown
    resolved?: { node?: unknown; entry?: unknown }
  }
  if (saved === undefined) {
    return { ok: false, code: 'CLI_NOT_INSTALLED', error: '文颜未安装：先到面板「能力包 → 公众号文章 → 安装 CLI」' }
  }
  if (saved.status !== 'installed') {
    const status = saved.status === undefined || saved.status === null ? 'unknown' : String(saved.status)
    const reason = saved.error === undefined || saved.error === null ? '先安装/重装 CLI' : String(saved.error)
    return { ok: false, code: 'CLI_NOT_INSTALLED', error: `文颜状态是 ${status}：${reason}` }
  }
  const node = text(saved.resolved?.node)
  const entry = text(saved.resolved?.entry)
  if (node === '' || entry === '') return { ok: false, code: 'CLI_BROKEN', error: 'install.json 缺少 resolved.node / resolved.entry：重装 CLI' }
  if (!exists(node) || !exists(entry)) return { ok: false, code: 'CLI_BROKEN', error: `CLI 入口或解释器已不存在（${exists(node) ? entry : node}）：重装 CLI` }
  return { ok: true, node, entry, version: text(saved.version), ...(text(saved.appDataDir) === '' ? {} : { appDataDir: String(saved.appDataDir) }) }
}

/** 组装文颜 argv（数组，shell:false）。只允许本封装支持的子命令。 */
export function buildWenyanArgs({ command, file, theme = DEFAULT_THEME, extra = [] }: {
  command?: string
  file?: unknown
  theme?: unknown
  extra?: unknown
} = {}): string[] {
  if (command === undefined || !WENYAN_COMMANDS.has(command)) throw new Error(`不支持的文颜命令：${String(command)}`)
  if (command === '--version') return ['--version']
  if (command === 'theme') return ['theme', ...(Array.isArray(extra) ? extra as string[] : [])]
  if (text(file) === '') throw new Error(`${command} 需要 -f <markdown 文件>`)
  // 只用 env 凭据：不传 --app-id / --env-file（避免凭据落盘或写进命令行）。
  return [command, '-f', file as string, '-t', text(theme) === '' ? DEFAULT_THEME : String(theme)]
}

/** 文颜常见错误的可操作映射（不重试、不猜）。 */
export function classifyWenyanFailure({ stdout = '', stderr = '', exitCode }: { stdout?: string; stderr?: string; exitCode?: string | number | null } = {}): WenyanFailure {
  const output = `${stdout}\n${stderr}`.toLowerCase()
  if (/invalid ip|ip.*白名单|not in the whitelist/.test(output)) {
    return {
      code: 'WECHAT_IP_NOT_ALLOWED',
      error: '本机出口 IP 不在公众号 IP 白名单（invalid ip）',
      hint: '到公众号后台「开发 → 基本配置 → IP 白名单」加上本机出口 IP；或换网络。插件不会自动重试。',
    }
  }
  if (/invalid appid|invalid secret|invalid appsecret|40013|40125|40001/.test(output)) {
    return {
      code: 'WECHAT_CREDENTIALS_INVALID',
      error: '公众号凭据无效（AppID/AppSecret 不匹配或已重置）',
      hint: '只核对环境变量 WECHAT_APP_ID / WECHAT_APP_SECRET 是否设置正确（不打印值）；修改后彻底重启 DSH。',
    }
  }
  if (/image|图片|media.*(?:not exist|invalid)|40007|40009|40005|40006/.test(output)) {
    return { code: 'IMAGE_INVALID', error: '图片上传失败（路径不存在/格式不支持/过大）', hint: '按报错里的图片路径修正后重跑；不要循环重试。' }
  }
  if (/timeout|timed out|etimedout|econnreset/.test(output)) {
    return { code: 'NETWORK_FAILED', error: '网络/超时（建草稿可能已部分完成）', hint: '先确认草稿箱里有没有半成品；不要自动重试（会重复建草稿）。' }
  }
  if (/title.*(required|missing)|frontmatter/.test(output)) {
    return { code: 'FRONTMATTER_INVALID', error: 'Markdown frontmatter 不合法（title 必填）', hint: '在 out/article.md 顶部补 frontmatter（title 必填）。' }
  }
  return {
    code: 'WENYAN_FAILED',
    error: `文颜退出码 ${exitCode ?? '未知'}（未识别的错误）`,
    hint: '把 stdout/stderr 尾部给用户；不要改参数反复重试。',
  }
}

const readText = (file: string): string => readFileSync(file, 'utf8')
const readTail = (file: string): string => {
  try {
    return readText(file).slice(-TAIL)
  } catch {
    return ''
  }
}

/** 默认执行器：stdout 可直接落文件（render）。返回三支状态；不抛。 */
function createWenyanRunner({ timeoutMs = 5 * 60 * 1000, tmpRoot = tmpdir() }: { timeoutMs?: number; tmpRoot?: string } = {}): WenyanRunner {
  return async ({ command, args, env, cwd, stdoutFile }) => {
    const dir = join(tmpRoot, `dsh-wenyan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(dir, { recursive: true })
    const capture = stdoutFile === undefined
    const outFile = stdoutFile ?? join(dir, 'stdout.log')
    const errFile = join(dir, 'stderr.log')
    if (!capture) mkdirSync(dirname(outFile), { recursive: true })
    let outFd = -1
    let errFd = -1
    try {
      outFd = openSync(outFile, 'w')
      errFd = openSync(errFile, 'w')
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不掩盖原错 */ }
      return { kind: 'spawn-error', error: errorMessage(error), stdout: '', stderrTail: '', bytes: 0 }
    }
    return await new Promise<WenyanRunResult>(resolve => {
      let settled = false
      const finish = (result: { kind: 'exit'; code: number | null } | { kind: 'timeout'; error: string } | { kind: 'spawn-error'; error: string }) => {
        if (settled) return
        settled = true
        try { closeSync(outFd) } catch { /* 已关 */ }
        try { closeSync(errFd) } catch { /* 已关 */ }
        const stderrTail = readTail(errFile)
        let stdout = ''
        let bytes = 0
        try {
          bytes = statSync(outFile).size
          if (capture) stdout = readText(outFile).slice(-TAIL)
        } catch { /* 输出文件不存在：按空处理 */ }
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* 同上 */ }
        resolve({ ...result, stdout, stderrTail, bytes } as WenyanRunResult)
      }
      let child
      try {
        child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', outFd, errFd] })
      } catch (error) {
        finish({ kind: 'spawn-error', error: errorMessage(error) })
        return
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
        finish({ kind: 'timeout', error: `timeout ${timeoutMs}ms` })
      }, timeoutMs)
      child.on('error', error => {
        clearTimeout(timer)
        finish({ kind: 'spawn-error', error: errorMessage(error) })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (signal !== null && code === null) finish({ kind: 'spawn-error', error: `signal ${signal}` })
        else finish({ kind: 'exit', code })
      })
    })
  }
}

/** 组装子进程环境：APPDATA/LOCALAPPDATA 固定到包内 `.state/wenyan`（不设时退回调用方 env）。 */
const invocationEnv = (invocation: WenyanInvocationOk, env: EnvMap = process.env): EnvMap =>
  cliEnvironment({ toolsDir: dirname(invocation.entry), appDataDir: invocation.appDataDir, env })

/** 一次 CLI 调用的通用外壳（runner 可注入；测试不需要真装文颜）。 */
async function runClip({ invocation, args, env, cwd, runner, timeoutMs, stdoutFile }: {
  invocation?: WenyanInvocation | null
  args: string[]
  env?: EnvMap
  cwd?: string
  runner?: WenyanRunner
  timeoutMs?: number
  stdoutFile?: string
}): Promise<RunClipResult> {
  if (invocation === undefined || invocation === null || invocation.ok !== true) {
    return { ok: false, code: invocation?.code ?? 'CLI_UNAVAILABLE', error: invocation?.error ?? '文颜调用未解析（先 resolveInvocation）' }
  }
  const execute = runner ?? createWenyanRunner({ timeoutMs })
  const result = await execute({
    command: invocation.node,
    args: [invocation.entry, ...args],
    env: invocationEnv(invocation, env),
    cwd,
    stdoutFile,
    timeoutMs,
  })
  const output = { stdout: result.stdout, stderrTail: result.stderrTail, bytes: result.bytes }
  if (result.kind === 'timeout') return { ok: false, code: null, error: result.error, timedOut: true, ...output }
  if (result.kind === 'spawn-error') return { ok: false, code: null, error: result.error, timedOut: false, ...output }
  return result.code === 0
    ? { ok: true, code: 0, timedOut: false, ...output }
    // 非 0 退出没有执行器错误：空串留给调用方按退出码/stderr 分类（见 RunClipResult）。
    : { ok: false, code: result.code, error: '', timedOut: false, ...output }
}

/** render → 文件（不联网、不需凭据）。 */
export async function renderToFile({ invocation, inputFile, outFile, theme = DEFAULT_THEME, env = process.env, runner, cwd, timeoutMs = 120_000 }: {
  invocation?: WenyanInvocation | null
  inputFile?: unknown
  outFile?: unknown
  theme?: unknown
  env?: EnvMap
  runner?: WenyanRunner
  cwd?: string
  timeoutMs?: number
} = {}): Promise<RenderResult> {
  if (text(inputFile) === '' || text(outFile) === '') return { ok: false, code: 'ARGUMENT_MISSING', error: 'render 需要 inputFile 与 outFile' }
  const input = String(inputFile)
  const out = String(outFile)
  if (!existsSync(input)) return { ok: false, code: 'INPUT_MISSING', error: `Markdown 文件不存在：${input}` }
  const result = await runClip({ invocation, args: buildWenyanArgs({ command: 'render', file: input, theme }), env, cwd, runner, timeoutMs, stdoutFile: out })
  if (result.ok !== true) {
    const classified = text(result.error) === '' && result.code !== 0
      ? classifyWenyanFailure({ stdout: result.stdout, stderr: result.stderrTail, exitCode: result.code })
      : { code: result.code ?? 'RENDER_FAILED', error: text(result.error) === '' ? 'render 失败' : result.error }
    return { ok: false, ...classified, stderrTail: result.stderrTail ?? '' }
  }
  let bytes = 0
  try { bytes = statSync(out).size } catch { bytes = 0 }
  if (bytes === 0) return { ok: false, code: 'RENDER_EMPTY', error: `render 退出码 0 但输出为空：${out}` }
  return { ok: true, outFile: out, bytes }
}

/** render 冒烟：包内 references/smoke.md → 临时文件 → 检查公众号 HTML 结构。 */
export async function renderSmoke({ invocation, smokeFile, env = process.env, runner, cwd, timeoutMs = 120_000 }: {
  invocation?: WenyanInvocation | null
  smokeFile: string
  env?: EnvMap
  runner?: WenyanRunner
  cwd?: string
  timeoutMs?: number
}): Promise<SmokeResult> {
  if (!existsSync(smokeFile)) return { ok: false, code: 'SMOKE_MISSING', error: `冒烟文件不存在：${smokeFile}` }
  const tmp = join(tmpdir(), `dsh-pack-smoke-${Date.now().toString(36)}.html`)
  try {
    const rendered = await renderToFile({ invocation, inputFile: smokeFile, outFile: tmp, env, runner, cwd, timeoutMs })
    if (rendered.ok !== true) return rendered
    if (!/<section/i.test(readFileSync(tmp, 'utf8'))) return { ok: false, code: 'SMOKE_INVALID', error: 'render 输出不像公众号 HTML（没有 <section>）' }
    return { ok: true, bytes: rendered.bytes }
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败不影响结果 */ }
  }
}

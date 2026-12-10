// 文颜 CLI 封装（P5）：命令解析 / render 冒烟 / publish 结果解析 / 错误码映射 / 草稿记账。
//
// 设计边界（计划 §5）：
//   - 只封装 `render`（HTML 到文件）与 `publish`（**建草稿**，不是群发）；不做发布/群发接口；
//   - **不猜成功**：只有「exit 0 + 可解析的 Media ID」才算成功；否则把 stdout/stderr 尾部给用户，标 unknown；
//   - **不自动重试**：publish 无幂等，每次都会新建一条草稿；重复执行前必须问用户（`duplicateDraftPrompt`）；
//   - **凭据只走环境变量**：这里不读、不写、不打印 WECHAT_APP_ID/SECRET；环境原样透传；
//   - **APPDATA/LOCALAPPDATA 重定向**到包内 `.state/wenyan`（文颜会写 token 存储，P0 实测）；
//   - 入口必须是 realpath 真路径（pnpm junction 直接执行会 ERR_MODULE_NOT_FOUND，P0 实测）。

import { spawn } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cliEnvironment } from './install.ts'
import { text } from '../util.ts'

/** 文颜默认主题（技能与确认卡文案共用）。 */
const DEFAULT_THEME = 'default'

/** 草稿记录文件名（相对工作目录）。 */
const DRAFT_RECORD = join('out', 'draft.json')

const TAIL = 8 * 1024

/** 环境映射。 */
type EnvMap = Record<string, string | undefined>

/** 解析成功的调用描述（install.json 的 resolved + appDataDir）。 */
export interface WenyanInvocationOk {
  ok: true
  node: string
  entry: string
  version: string
  appDataDir?: string
}

/** 解析失败的调用描述（带可操作错误码）。 */
export interface WenyanInvocationFailure {
  ok: false
  code: string
  error: string
}

/** 调用描述（未解析/失败/成功）。 */
export type WenyanInvocation = WenyanInvocationOk | WenyanInvocationFailure

/** 文颜子进程执行输入。 */
export interface WenyanRunInput {
  command: string
  args: string[]
  env: EnvMap
  cwd?: string
  stdoutFile?: string
  timeoutMs?: number
}

/** 文颜子进程执行结果（不抛）：正常退出 / 超时 / 起不来或有异常，三支互斥。 */
export type WenyanRunResult =
  | { kind: 'exit'; code: number | null; stdout: string; stderrTail: string; bytes: number }
  | { kind: 'timeout'; error: string; stdout: string; stderrTail: string; bytes: number }
  | { kind: 'spawn-error'; error: string; stdout: string; stderrTail: string; bytes: number }

/** 执行器（测试注入 fake）。 */
export type WenyanRunner = (input: WenyanRunInput) => Promise<WenyanRunResult>

/**
 * runClip 的返回（成功展开完整结果，失败带错误码 + error）。
 * 失败成员的 `error` 为空串 = 子进程正常退出但退出码非 0：错误分类交给调用方（render 按 stderr/退出码映射）。
 */
export type RunClipResult =
  | { ok: true; code: 0; timedOut: false; stdout: string; stderrTail: string; bytes: number }
  | { ok: false; code: string | number | null; error: string; timedOut?: boolean; stdout?: string; stderrTail?: string; bytes?: number }

/** 错误分类结果。 */
export interface WenyanFailure {
  code: string
  error: string
  hint: string
}

/** publish 结果（只有 exit 0 + Media ID 才算成功）。 */
export type PublishResult =
  | { ok: true; mediaId: string }
  | { ok: false; code: string; error: string; hint: string }

/** render 结果。 */
export type RenderResult =
  | { ok: true; outFile: string; bytes: number }
  | { ok: false; code: string | number; error: string; stderrTail?: string }

/** render 冒烟结果。 */
export type SmokeResult =
  | { ok: true; bytes: number }
  | { ok: false; code: string | number; error: string }

/** 草稿记录（落盘 out/draft.json；不含凭据）。 */
export interface DraftRecord {
  mediaId: string
  title: string
  theme: string
  at: string
}

/**
 * 从 install.json 解析可执行调用。
 * @param record - store.readInstall(id)
 */
export function resolveInvocation(record: unknown, { exists = existsSync }: { exists?: (path: string) => boolean } = {}): WenyanInvocation {
  const saved = record === null || typeof record !== 'object' ? undefined : record as {
    status?: unknown
    error?: unknown
    version?: unknown
    appDataDir?: unknown
    resolved?: { node?: unknown; entry?: unknown }
  }
  if (saved === undefined || saved === null) {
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
  const allowed = new Set<string>(['render', 'publish', 'theme', '--version'])
  if (command === undefined || !allowed.has(command)) throw new Error(`不支持的文颜命令：${String(command)}`)
  if (command === '--version') return ['--version']
  const args = [command]
  if (command === 'theme') return [...args, ...(Array.isArray(extra) ? extra as string[] : [])]
  if (text(file) === '') throw new Error(`${command} 需要 -f <markdown 文件>`)
  args.push('-f', file as string)
  if (command === 'publish') {
    // 只用 env 凭据：不传 --app-id / --env-file（避免凭据落盘或写进命令行）。
    args.push('-t', text(theme) === '' ? DEFAULT_THEME : String(theme))
  } else {
    args.push('-t', text(theme) === '' ? DEFAULT_THEME : String(theme))
  }
  return args
}

/** 从 publish 输出里取 Media ID（`发布成功，Media ID: <id>`）；解析不到返回 undefined。 */
export function parseMediaId(stdout: unknown): string | undefined {
  const match = /Media ID[:：]\s*([A-Za-z0-9_-]+)/i.exec(String(stdout ?? ''))
  return match === null ? undefined : match[1]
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

/** 解析 publish 结果：只有 exit 0 + Media ID 才算成功。 */
export function parsePublishResult({ exitCode, stdout = '', stderr = '' }: { exitCode?: string | number | null; stdout?: string; stderr?: string } = {}): PublishResult {
  if (exitCode === 0) {
    const mediaId = parseMediaId(stdout)
    if (mediaId !== undefined) return { ok: true, mediaId }
    return {
      ok: false,
      code: 'PUBLISH_UNKNOWN',
      error: 'publish 退出码 0，但输出里没有 Media ID',
      hint: '不猜成功：把 stdout/stderr 尾部给用户，标「结果未知」；重复执行前先问用户。',
    }
  }
  return { ok: false, ...classifyWenyanFailure({ stdout, stderr, exitCode }) }
}

/**
 * 默认执行器：stdout 可直接落文件（render），也可捕获为文本（publish/version）。
 * 返回 `{ kind: 'exit'|'timeout'|'spawn-error', ... }`；不抛。
 */
function createWenyanRunner({ timeoutMs = 5 * 60 * 1000, tmpRoot = tmpdir() }: { timeoutMs?: number; tmpRoot?: string } = {}): WenyanRunner {
  return async ({ command, args, env, cwd, stdoutFile }) => {
    const dir = join(tmpRoot, `dsh-wenyan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(dir, { recursive: true })
    const capture = stdoutFile === undefined
    const outFile = stdoutFile === undefined ? join(dir, 'stdout.log') : stdoutFile
    const errFile = join(dir, 'stderr.log')
    if (!capture) mkdirSync(dirname(outFile), { recursive: true })
    let outFd = -1
    let errFd = -1
    try {
      outFd = openSync(outFile, capture ? 'w' : 'w')
      errFd = openSync(errFile, 'w')
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不掩盖原错 */ }
      return { kind: 'spawn-error', error: errorTextOf(error), stdout: '', stderrTail: '', bytes: 0 }
    }
    return await new Promise<WenyanRunResult>(resolve => {
      let settled = false
      const finish = (result: { kind: 'exit'; code: number | null } | { kind: 'timeout'; error: string } | { kind: 'spawn-error'; error: string }) => {
        if (settled) return
        settled = true
        try { closeSync(outFd) } catch { /* 已关 */ }
        try { closeSync(errFd) } catch { /* 已关 */ }
        const stderrText = readTail(errFile)
        let stdoutText = ''
        let bytes = 0
        try {
          bytes = statSync(outFile).size
          if (capture) stdoutText = readText(outFile).slice(-TAIL)
        } catch { /* 输出文件不存在：按空处理 */ }
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* 同上 */ }
        if (result.kind === 'exit') resolve({ kind: 'exit', code: result.code, stdout: stdoutText, stderrTail: stderrText, bytes })
        else if (result.kind === 'timeout') resolve({ kind: 'timeout', error: result.error, stdout: stdoutText, stderrTail: stderrText, bytes })
        else resolve({ kind: 'spawn-error', error: result.error, stdout: stdoutText, stderrTail: stderrText, bytes })
      }
      let child
      try {
        child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', outFd, errFd] })
      } catch (error) {
        finish({ kind: 'spawn-error', error: errorTextOf(error) })
        return
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
        finish({ kind: 'timeout', error: `timeout ${timeoutMs}ms` })
      }, timeoutMs)
      child.on('error', error => {
        clearTimeout(timer)
        finish({ kind: 'spawn-error', error: errorTextOf(error) })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (signal !== null && code === null) finish({ kind: 'spawn-error', error: `signal ${signal}` })
        else finish({ kind: 'exit', code })
      })
    })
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

/** 组装子进程环境：APPDATA/LOCALAPPDATA 固定到包内 `.state/wenyan`（不设时退回调用方 env）。 */
function invocationEnv(invocation: WenyanInvocationOk, env: EnvMap = process.env): EnvMap {
  return cliEnvironment({ toolsDir: dirname(invocation.entry), appDataDir: invocation.appDataDir, env })
}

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

/** `--version` 自检：成功时返回版本字符串。 */
export async function versionCheck({ invocation, env = process.env, runner, cwd }: {
  invocation?: WenyanInvocation | null
  env?: EnvMap
  runner?: WenyanRunner
  cwd?: string
} = {}): Promise<{ ok: true; version: string } | { ok: false; code: string | number; error: string; stdout: string }> {
  const result = await runClip({ invocation, args: ['--version'], env, cwd, runner, timeoutMs: 60_000 })
  if (result.ok !== true) return { ok: false, code: result.code ?? 'VERSION_FAILED', error: text(result.error) === '' ? '--version 失败' : result.error, stdout: result.stdout ?? '' }
  return { ok: true, version: String(result.stdout ?? '').trim().slice(0, 64) }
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
  const args = buildWenyanArgs({ command: 'render', file: input, theme })
  const result = await runClip({ invocation, args, env, cwd, runner, timeoutMs, stdoutFile: out })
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
    const html = readFileSync(tmp, 'utf8')
    if (!/<section/i.test(html)) return { ok: false, code: 'SMOKE_INVALID', error: 'render 输出不像公众号 HTML（没有 <section>）' }
    return { ok: true, bytes: rendered.bytes }
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败不影响结果 */ }
  }
}

/** publish → 建草稿（**不做群发**）；成功时返回 Media ID 与 std，失败按错误码映射。 */
export async function publishDraft({ invocation, inputFile, theme = DEFAULT_THEME, env = process.env, runner, cwd, timeoutMs = 5 * 60 * 1000 }: {
  invocation?: WenyanInvocation | null
  inputFile?: unknown
  theme?: unknown
  env?: EnvMap
  runner?: WenyanRunner
  cwd?: string
  timeoutMs?: number
} = {}): Promise<PublishResult & { stdoutTail: string; stderrTail: string; timedOut: boolean }> {
  if (text(inputFile) === '') return { ok: false, code: 'ARGUMENT_MISSING', error: 'publish 需要 inputFile', hint: '', stdoutTail: '', stderrTail: '', timedOut: false }
  const input = String(inputFile)
  if (!existsSync(input)) return { ok: false, code: 'INPUT_MISSING', error: `Markdown 文件不存在：${input}`, hint: '', stdoutTail: '', stderrTail: '', timedOut: false }
  const args = buildWenyanArgs({ command: 'publish', file: input, theme })
  const result = await runClip({ invocation, args, env, cwd, runner, timeoutMs })
  const parsed = parsePublishResult({ exitCode: result.code ?? null, stdout: result.stdout ?? '', stderr: result.stderrTail ?? '' })
  return {
    ...parsed,
    ...(parsed.ok === true ? { mediaId: parsed.mediaId } : {}),
    stdoutTail: String(result.stdout ?? '').slice(-TAIL),
    stderrTail: String(result.stderrTail ?? '').slice(-TAIL),
    timedOut: result.timedOut === true,
  }
}

/** 草稿记录路径（工作目录下 out/draft.json）。 */
export function draftRecordPath(workDir: string): string {
  if (text(workDir) === '') throw new Error('draftRecordPath 需要 workDir')
  return join(workDir, DRAFT_RECORD)
}

/** 读已有草稿记录（不存在返回 undefined；坏 JSON 返回 error，不猜）。 */
export function readDraftRecord(workDir: string): { record?: unknown; path: string; error?: string } {
  const file = draftRecordPath(workDir)
  try {
    return { record: JSON.parse(readFileSync(file, 'utf8')), path: file }
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { record: undefined, path: file }
    return { record: undefined, path: file, error: `读取 ${file} 失败：${errorTextOf(error)}` }
  }
}

/** 写草稿记录（含 mediaId/标题/时间；不含凭据）。 */
export function writeDraftRecord({ workDir, mediaId, title = '', theme = DEFAULT_THEME, now = Date.now }: {
  workDir: string
  mediaId?: unknown
  title?: unknown
  theme?: unknown
  now?: () => number
}): { record: DraftRecord; path: string } {
  if (text(mediaId) === '') throw new Error('writeDraftRecord 需要 mediaId')
  const file = draftRecordPath(workDir)
  mkdirSync(dirname(file), { recursive: true })
  const record: DraftRecord = { mediaId: String(mediaId), title: String(title), theme: String(theme), at: new Date(now()).toISOString() }
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return { record, path: file }
}

/** 重复建草稿前的确认文案（publish 无幂等，每次都会新建一条）。 */
export function duplicateDraftPrompt(record: unknown): string | undefined {
  if (record === undefined || record === null) return undefined
  const saved = record as { at?: unknown; mediaId?: unknown; title?: unknown }
  const at = text(saved.at) === '' ? '未知时间' : new Date(String(saved.at)).toISOString()
  return `已有草稿：Media ID ${String(saved.mediaId)}（${at}，标题「${String(saved.title)}」）。文颜没有幂等，再执行会新建一条草稿——确定要再建吗？`
}

/** 错误转可读文本（catch 变量是 unknown）。 */
function errorTextOf(error: unknown): string {
  return error !== null && typeof error === 'object' && 'message' in error
    ? String((error as { message?: unknown }).message)
    : String(error)
}

/** 取错误码（ENOENT…）。 */
function errorCodeOf(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
    : undefined
}

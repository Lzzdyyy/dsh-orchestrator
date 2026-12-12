import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getTask, transition } from '../packages/runtime-core/src/ledger.ts'
import type { Task } from '../packages/runtime-core/src/ledger.ts'
import { createSettlementReporter } from '../packages/runtime-flow/src/settlement.ts'
import type { SettlementNotifier, SettlementReportResult } from '../packages/runtime-flow/src/settlement.ts'
import { assertNever } from '../packages/kernel/src/result.ts'
import { createArtifactDelivery } from '../packages/runtime-flow/src/artifact/delivery.ts'
import type { WorkspaceChangesService } from '../packages/runtime-flow/src/artifact/collect.ts'
import { canTransition } from '../packages/kernel/src/state.ts'
import type { TaskStatus } from '../packages/kernel/src/status-facts.ts'
import type { BriefSnapshot } from '../packages/runtime-core/src/ledger/tasks.ts'
import type { ConfigShape } from '../packages/surfaces-host/src/config.ts'
import type { Dispatcher } from '../packages/runtime-task/src/dispatch.ts'

/**
 * 测试替身只实现被用到的窄面，而装配契约收完整类型：集中在这里做一次显式收窄。
 * 断言来自 `object`/`Partial<...>`（宽于目标类型），不是 `any`，调用点仍受目标接口约束。
 */
export const asDispatcher = (fake: object): Dispatcher => fake as Dispatcher
export const asConfig = (fake: Partial<ConfigShape>): ConfigShape => fake as ConfigShape

/**
 * 结算回执的收窄帮手：`SettlementReportResult` 按 action 分叉，成功成员才带台账载荷。
 * 只在测试已（或即将）断言 action 时调用；它不替代行为断言，只负责把结局钉住。
 */
type SettledUpdated = Extract<SettlementReportResult, { action: 'updated' }>
type SettledAuto = Extract<SettlementReportResult, { action: 'auto-resumed' | 'waiting-user' }>
type SettledCaptured = Extract<SettlementReportResult, { action: 'captured' }>
type SettledSkipped = Extract<SettlementReportResult, { action: 'skipped' }>
type SettledFailed = Extract<SettlementReportResult, { action: 'failed' }>

export const settledOf = (result: SettlementReportResult): SettledUpdated => {
  switch (result.action) {
    case 'updated': return result
    case 'auto-resumed':
    case 'waiting-user':
    case 'captured':
    case 'skipped':
    case 'failed':
      throw new Error(`期望 updated 结算，实际 ${result.action}`)
    default: return assertNever(result)
  }
}

export const autoSettledOf = (result: SettlementReportResult): SettledAuto => {
  switch (result.action) {
    case 'auto-resumed':
    case 'waiting-user': return result
    case 'updated':
    case 'captured':
    case 'skipped':
    case 'failed':
      throw new Error(`期望自动续跑结算，实际 ${result.action}`)
    default: return assertNever(result)
  }
}

export const capturedOf = (result: SettlementReportResult): SettledCaptured => {
  switch (result.action) {
    case 'captured': return result
    case 'updated':
    case 'auto-resumed':
    case 'waiting-user':
    case 'skipped':
    case 'failed':
      throw new Error(`期望 captured 结算，实际 ${result.action}`)
    default: return assertNever(result)
  }
}

export const skippedOf = (result: SettlementReportResult): SettledSkipped => {
  switch (result.action) {
    case 'skipped': return result
    case 'updated':
    case 'auto-resumed':
    case 'waiting-user':
    case 'captured':
    case 'failed':
      throw new Error(`期望 skipped 结算，实际 ${result.action}`)
    default: return assertNever(result)
  }
}

export const failedOf = (result: SettlementReportResult): SettledFailed => {
  switch (result.action) {
    case 'failed': return result
    case 'updated':
    case 'auto-resumed':
    case 'waiting-user':
    case 'captured':
    case 'skipped':
      throw new Error(`期望 failed 结算，实际 ${result.action}`)
    default: return assertNever(result)
  }
}

const createdTempDirs = new Set<string>()

const LEFTOVER_CLEANUP = "const { readFileSync, rmSync } = require('node:fs'); const list = process.argv[1]; for (const dir of JSON.parse(readFileSync(list, 'utf8'))) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) } catch {} } try { rmSync(list, { force: true }) } catch {}"

/** 测试临时目录：登记进本进程，进程退出后统一删除，跑完不在系统临时目录留垃圾。 */
export const tempDir = (prefix = 'orchestrator-'): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  createdTempDirs.add(dir)
  return dir
}

process.on('exit', () => {
  const stuck: string[] = []
  for (const dir of createdTempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      stuck.push(dir)
    }
  }
  if (stuck.length === 0) return
  // 退出这一刻本进程还占着句柄（典型是测试没关的台账 sqlite），Windows 上删不掉：
  // 交给脱离的子进程，等本进程真的退出、句柄释放后再删。
  try {
    const list = join(tmpdir(), `orchestrator-cleanup-${process.pid}.json`)
    writeFileSync(list, JSON.stringify(stuck), 'utf8')
    spawn(process.execPath, ['-e', LEFTOVER_CLEANUP, list], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } catch {}
})

const sourceFilesOf = (base: URL | string, extensions: readonly string[]): string[] => readdirSync(base, { recursive: true })
  .map(name => String(name).replace(/\\/g, '/'))
  .filter(name => extensions.some(extension => name.endsWith(extension)))
  .sort()

/**
 * 客户端源码全文（`client/src/**`）：端点 / 常量 / 禁用词这类「整个客户端」的源码断言用它。
 *
 * 为什么不用 `readFileSync('client/src/xxx.js')`：那样断言会钉死文件名，组件一拆文件就红。
 * 真正的渲染仍由 build 产物 + 浏览器冒烟覆盖（见 test/client/client.test.js 的 dist vm 口径）。
 */
export function clientSource(): string {
  const base = new URL('../client/src/', import.meta.url)
  return sourceFilesOf(base, ['.ts', '.tsx']).map(name => readFileSync(new URL(name, base), 'utf8')).join('\n')
}

/**
 * 客户端某个模块的源码全文：门面 `client/src/<name>.js` + 同名目录 `client/src/<name>/**`。
 *
 * 为什么不用 `clientComponent()`：`clientComponent` 只能切「一个声明到下一个同缩进兄弟」，
 * 模块按页面拆成多文件之后，同一个模块的 JSX 会散在几个文件里（例：工作台三个二次确认分别在
 * groups / group-page / automations）。这里按模块边界取全文，模块内怎么拆文件都不影响断言。
 */
export function clientModuleSource(name: string): string {
  const base = new URL('../client/src/', import.meta.url)
  const files = sourceFilesOf(base, ['.ts', '.tsx'])
    .filter(file => file === `${name}.ts` || file === `${name}.tsx` || file.startsWith(`${name}/`))
  return files.map(file => readFileSync(new URL(file, base), 'utf8')).join('\n')
}

const SERVER_ROOTS = [
  'kernel', 'pack', 'runtime-core', 'runtime-agents', 'runtime-task', 'runtime-flow',
  'surfaces-core', 'surfaces-domain', 'surfaces-host', 'surfaces-tools',
].map(name => `packages/${name}/src`)

/** 服务端源码全文（全部 `packages/<包>/src`）：字段口径这类「整个服务端」的源码断言用它（拆包/拆文件后仍成立）。 */
export function serverSource(): string {
  return SERVER_ROOTS.flatMap(root => {
    const base = new URL(`../${root}/`, import.meta.url)
    return sourceFilesOf(base, ['.js', '.ts']).map(name => readFileSync(new URL(name, base), 'utf8'))
  }).join('\n')
}

/** 客户端样式全文（`client/src` 下所有 `.css`）：样式规则断言用它（CSS 拆文件后仍成立）。 */
export function clientStyles(): string {
  const base = new URL('../client/src/', import.meta.url)
  return sourceFilesOf(base, ['.css']).map(name => readFileSync(new URL(name, base), 'utf8')).join('\n')
}

/** 插件装配源码全文（`index.ts` + `entry/**` + `src/**`）：注册/装配类断言用它（拆 `index.ts` 后仍成立）。 */
export function pluginSource(): string {
  const entryBase = new URL('../entry/', import.meta.url)
  const entry = sourceFilesOf(entryBase, ['.ts'])
    .map(name => readFileSync(new URL(name, entryBase), 'utf8'))
    .join('\n')
  return `${readFileSync(new URL('../index.ts', import.meta.url), 'utf8')}\n${entry}\n${serverSource()}`
}

/**
 * 客户端组件区域：按名字找到声明所在文件，从声明切到下一个**同缩进**兄弟声明（没有就切到文件末尾）。
 * 组件被搬到别的文件、邻居组件被挪走，都不会让「这个组件只读 / 不发写请求」这类断言变红。
 */
export function clientComponent(name: string): string {
  const base = new URL('../client/src/', import.meta.url)
  const declaration = new RegExp(`^([ \\t]*)(?:export\\s+)?(?:const|function)\\s+${name}\\b`, 'm')
  for (const file of sourceFilesOf(base, ['.ts', '.tsx'])) {
    const text = readFileSync(new URL(file, base), 'utf8')
    const match = declaration.exec(text)
    if (match === null) continue
    const indent = match[1]
    const rest = text.slice(match.index + match[0].length)
    const sibling = new RegExp(`^${indent}(?:export\\s+)?(?:const|function)\\s+[A-Za-z_$][\\w$]*`, 'm').exec(rest)
    return sibling === null ? text.slice(match.index) : text.slice(match.index, match.index + match[0].length + sibling.index)
  }
  throw new Error(`client/src 里找不到组件 ${name}`)
}

/** `endReportedTurn` 的注入面：只覆盖一次结算会碰到的可选项（其余走生产默认）。 */
interface EndReportedTurnOptions {
  taskId: string
  notifier?: SettlementNotifier
  dispatcher?: { releaseWritableRoots?: (id: string | null) => unknown }
  queue?: { pump?: () => unknown }
  workspaceChanges?: WorkspaceChangesService
  session?: unknown
  mainDir?: string
  goalBridge?: { complete?: (taskId: string | null | undefined, sessionId: string | null | undefined) => unknown }
  sender?: { id?: string | number }
}

/** 既有场景显式模拟回合结束；artifact-delivery.test 验证结束前不交付。 */
export function endReportedTurn(db: DatabaseSync, {
  taskId, notifier, dispatcher, queue, workspaceChanges, session, mainDir, goalBridge, sender,
}: EndReportedTurnOptions): Promise<unknown> {
  const task = getTask(db, taskId)
  if (!task?.delivery_pending) return Promise.resolve()
  const cwd = task.target_dir ?? task.brief?.inheritedTarget ?? mainDir ?? tempDir()
  const delivery = createArtifactDelivery({
    db,
    settlement: createSettlementReporter({
      db, notifier, releaseSession: id => dispatcher?.releaseWritableRoots?.(id),
      senderOf: () => sender,
      pump: () => queue?.pump?.(), onTerminal: t => goalBridge?.complete?.(t.id, t.session_id),
    }),
    sessionOf: () => session ?? { id: task.session_id, events: [{ type: 'workspace/changes', seq: 1 }] },
    workspaceChanges: () => workspaceChanges ?? { summary: () => ({ cwd, files: [] }) },
    mainDir: () => mainDir ?? cwd,
  })
  return delivery.report({ taskId, sessionId: task.session_id, stopReason: 'completed', source: 'test-turn-end' })
}

/** 符号链接用例不可用时给用户的跳过原因：必须说清「为什么没跑」，不许静默 pass。 */
export const SYMLINK_SKIP_REASON = '需要符号链接权限（当前环境无法创建文件符号链接，如 Windows 未开开发者模式）：跳过这条符号链接用例，CI/有权限环境仍会真跑'

/**
 * 文件符号链接能力探测：临时目录里真造一条链接，成不成立即缓存进进程（每进程只试一次）。
 *
 * 为什么要它：Windows 未开「开发者模式」时普通用户没有 SeCreateSymbolicLinkPrivilege，
 * `symlinkSync` 直接 EPERM——那是环境限制，不是被测代码的问题，判失败会让本地测试永远红。
 * 探测失败只影响调用方（链接相关用例 t.skip），其余用例照跑；探测目录用完即删，不留垃圾。
 */
let fileSymlinkSupport: boolean | undefined

export function canCreateFileSymlink(): boolean {
  if (fileSymlinkSupport !== undefined) return fileSymlinkSupport
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-symlink-probe-'))
  try {
    writeFileSync(join(dir, 'probe-target.txt'), 'probe\n', 'utf8')
    symlinkSync(join(dir, 'probe-target.txt'), join(dir, 'probe-link.txt'))
    fileSymlinkSupport = true
  } catch {
    fileSymlinkSupport = false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return fileSymlinkSupport
}

/** 目录链接用例不可用时给用户的跳过原因：同样必须说清「为什么没真跑」。 */
export const DIRECTORY_LINK_SKIP_REASON = '需要目录链接能力（真符号链接与 Windows junction 都造不出来）：跳过这条目录链接用例，CI/有权限环境仍会真跑'

let directoryLinkSupport: 'symlink' | 'junction' | undefined

/**
 * 目录级链接能力探测：先试**真符号链接**，没有权限时退到 **Windows junction**（目录联接，普通用户即可创建）。
 *
 * 为什么要分级：`canCreateFileSymlink()` 探测的是**文件**符号链接——Windows 未开「开发者模式」时
 * 普通用户没有 SeCreateSymbolicLinkPrivilege，那条探测必假。但只会「拿链接当路径别名」的用例其实
 * 只需要一条**目录**链接，而 junction 不需要任何特权；Node 对 junction 的 `lstat` 同样报
 * `isSymbolicLink() === true`、`realpath` 同样解析到真实目录（Node 22 实测），所以
 * 「按真实路径核验/链接不得当普通文件」这些不变量在 junction 上照样成立，不该整条 skip。
 *
 * 能力成不成立即缓存进进程（每进程只试一次），探测目录用完即删。
 * @returns 真符号链接 / Windows 目录联接 / 都不可用
 */
export function directoryLinkKind(): 'symlink' | 'junction' | undefined {
  if (directoryLinkSupport !== undefined) return directoryLinkSupport
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-dirlink-probe-'))
  const target = join(dir, 'probe-target')
  try {
    mkdirSync(target)
    try {
      symlinkSync(target, join(dir, 'probe-symlink'))
      directoryLinkSupport = 'symlink'
    } catch {
      try {
        symlinkSync(target, join(dir, 'probe-junction'), process.platform === 'win32' ? 'junction' : 'dir')
        directoryLinkSupport = 'junction'
      } catch {
        directoryLinkSupport = undefined
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return directoryLinkSupport
}

export const canCreateDirectoryLink = (): boolean => directoryLinkKind() !== undefined

/**
 * 造一条目录链接（真符号链接优先，否则 junction）。能力都没有时返回 `undefined`，交调用方 `t.skip(理由)`。
 * @returns 实际造出来的类型
 */
export function linkDirectory(target: string, link: string): 'symlink' | 'junction' | undefined {
  const kind = directoryLinkKind()
  if (kind === undefined) return undefined
  if (kind === 'symlink') symlinkSync(target, link)
  else symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  return kind
}

interface WaitUntilOptions {
  timeoutMs?: number
  intervalMs?: number
  label?: string
}

/**
 * 轮询等一个异步链路落地：条件成立即返回，超时抛错（**不是**静默放过）。
 *
 * 为什么不用固定 `await wait(50)`：结算链路里要 spawn `git` 收产物（Windows 上一次几十到上百毫秒，
 * 慢机器更久），固定等待是把「机器够快」当成断言前提——本地必红、CI 只是碰巧过。
 * 谓词只放**弱于断言**的前置条件（如「状态已离开 running」「字段已落库」），真正的等值/文案断言
 * 仍写在轮询之后，别把断言挪进谓词（那样谓词一失败就只剩一句超时，看不出错在哪）。
 */
export async function waitUntil(
  predicate: () => unknown | Promise<unknown>,
  { timeoutMs = 10_000, intervalMs = 10, label = '等待条件成立' }: WaitUntilOptions = {},
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ready = await predicate()
    if (ready) return ready
    if (Date.now() >= deadline) throw new Error(`${label}：轮询 ${timeoutMs}ms 仍未成立`)
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

/** 管道 spawn 用例不可用时给用户的跳过原因：同样必须说清「为什么没真跑」。 */
export const PIPE_SPAWN_SKIP_REASON = '需要「带管道 spawn 子进程」的能力（当前沙箱禁止打开命名管道，spawn/execFile 传 stdio:"pipe" 直接 EPERM）：跳过 `node --check 产物` 这条用例，正常环境/CI 仍会真跑'

/**
 * 管道 spawn 能力探测：真起一个只退出的 node 子进程，**用 stdio:'pipe' 捕获它的输出**——
 * 这正是 `node --check` 那条用例需要的形态，能力成不成立即缓存进进程（每进程只试一次）。
 *
 * 为什么要它：DSH 的受限沙箱禁止子进程打开命名管道，`execFileSync(..., { stdio: 'pipe' })`
 * 直接 `EPERM`（不是被测代码的问题）。判失败会让「沙箱里的 pnpm test」永远红；探测失败只让调用方
 * `t.skip(理由)`，能力可用的环境（本地全权 / CI）照常真跑。
 */
let pipeSpawnSupport: boolean | undefined

export function canSpawnWithPipes(): boolean {
  if (pipeSpawnSupport !== undefined) return pipeSpawnSupport
  try {
    // spawnSync 对 EPERM 不抛，落在 result.error 上：既要没有 error，也要真的跑完（status 0）。
    const result = spawnSync(process.execPath, ['-e', ''], { stdio: 'pipe', timeout: 30_000 })
    pipeSpawnSupport = result?.error === undefined && result?.status === 0
  } catch {
    pipeSpawnSupport = false
  }
  return pipeSpawnSupport
}

export function sampleBrief(overrides: BriefSnapshot = {}): BriefSnapshot {
  return {
    title: 't', goal: 'g', role: 'inherit', group: '测试', constraints: [], acceptance: ['a'], refs: [], ...overrides,
  }
}

/**
 * 测试用「把任务推到 done」：走**合法**转移路径，而不是 `transition(id,'done')` 一步到位。
 *
 * 为什么需要它：`running → done` 在 0.14.0 引入两段式终态后就不可达了（审计 §2.3.3），
 * 0.19.x 的测试夹具却大量用它走捷径——这正是「测试锁死死代码」的实例。删边后夹具统一走
 * `… → delivered → done`，既合法又顺带覆盖交付主路径。
 */
const DONE_PATH: Record<string, readonly TaskStatus[]> = {
  waiting_dep: ['pending', 'running', 'delivered', 'done'],
  pending: ['running', 'delivered', 'done'],
  running: ['delivered', 'done'],
  waiting_user: ['running', 'delivered', 'done'],
  waiting_auth: ['running', 'delivered', 'done'],
  delivered: ['done'],
  done: [],
}

export function markDone(db: DatabaseSync, id: string): Task {
  let task = getTask(db, id)
  if (task === undefined) throw new Error(`markDone：任务不存在 ${id}`)
  const path = DONE_PATH[task.status]
  if (path === undefined) throw new Error(`markDone：状态 ${task.status} 不能到 done`)
  for (const to of path) {
    if (task.status === to) continue
    if (!canTransition(task.status, to)) throw new Error(`markDone：不允许 ${task.status} → ${to}`)
    task = transition(db, id, to) as Task
  }
  return task
}

// v1 Hook 护栏：tools.guard 的同步纯函数规则集（角色边界 / 主分支保护 / 写域硬拦截）。
// guard 只看执行入参，不依赖宿主服务；状态从仓库根的 `.dsh-orch/state.json` 同步读取。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { findRepoRoot, findStateRoot, isStatePath, readStateAt, stateFileForRoot } from './state.ts'
import type { OrchState, WriteScope } from './state.ts'

export const COORDINATOR_PRESET = 'orch-coordinator'
export const EXECUTOR_PRESET = 'orch-executor'
export const VERIFIER_PRESET = 'orch-verifier'

export const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'apply_patch', 'applyPatch', 'multiedit'])
const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh'])

const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(['main', 'master'])

/** 破坏性或写仓 Shell：验收者只允许读与跑验证。 */
const DESTRUCTIVE_SHELL: readonly RegExp[] = [
  /\bgit\s+(?:commit|push|pull|merge|rebase|reset|clean|checkout|switch|stash|apply|am|cherry-pick|tag)\b/,
  /\bgit\s+branch\s+-[dD]\b/,
  /\brm\s+(?:-[^\s]*[rf][^\s]*\s+|\/[^\s]*)/,
  /\bsed\s+-i\b/,
  /\btee\b/,
  /\b(?:pnpm|npm|yarn)\s+(?:add|install|i)\b/,
  /\b(?:mv|cp|mkdir|touch)\b/,
  /\bnode\s+-e\b/,
  /--fix\b/,
]

export interface GuardAgent {
  id?: string
  session?: { id?: string; header?: { agentPreset?: string; cwd?: string } }
}

export interface GuardExecution {
  name?: string
  agent?: GuardAgent
  arguments?: unknown
}

export interface GuardConfig {
  protectDefaultBranch: boolean
}

export interface GuardContext {
  state: OrchState
  root: string
  cwd: string
  branch: string | undefined
  config: GuardConfig
}

export const presetOf = (agent: GuardAgent | undefined): string | undefined => {
  const value = agent?.session?.header?.agentPreset
  return typeof value === 'string' && value !== '' ? value : undefined
}

export const cwdOf = (agent: GuardAgent | undefined): string => {
  const value = agent?.session?.header?.cwd
  return typeof value === 'string' && value !== '' ? value : process.cwd()
}

const stringField = (value: unknown, key: string): string | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

export const commandOf = (args: unknown): string | undefined =>
  stringField(args, 'command') ?? stringField(args, 'cmd') ?? stringField(args, 'script')

/** 写工具的目标路径；apply_patch 从补丁头里提取全部 `*** … File:` 行。 */
export function writePathsOf(exec: GuardExecution): string[] {
  if (exec.name === 'apply_patch' || exec.name === 'applyPatch') {
    const patch = stringField(exec.arguments, 'patch') ?? stringField(exec.arguments, 'input') ?? ''
    const out: string[] = []
    for (const line of patch.split(/\r?\n/)) {
      const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line)
      const file = match?.[1]
      if (file !== undefined) out.push(file.trim())
    }
    return out
  }
  const path = stringField(exec.arguments, 'path') ?? stringField(exec.arguments, 'file_path') ?? stringField(exec.arguments, 'filePath')
  return path === undefined ? [] : [path]
}

/** `.git/HEAD` → 当前分支名；detached HEAD 或读不到时返回 undefined。 */
export function branchOf(root: string): string | undefined {
  try {
    const gitEntry = join(root, '.git')
    let headPath = join(gitEntry, 'HEAD')
    if (!existsSync(headPath)) {
      // worktree 的 `.git` 是指向主仓 `.git/worktrees/<name>` 的文件。
      const pointer = readFileSync(gitEntry, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/.exec(pointer)
      const gitdir = match?.[1]
      if (gitdir === undefined) return undefined
      headPath = join(resolve(root, gitdir), 'HEAD')
    }
    const head = readFileSync(headPath, 'utf8').trim()
    return /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1]
  } catch {
    return undefined
  }
}

const normalizeCase = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path

export function pathWithin(base: string, target: string): boolean {
  const rel = relative(normalizeCase(base), normalizeCase(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

const resolveTarget = (root: string, cwd: string, path: string): string =>
  normalizeCase(isAbsolute(path) ? resolve(path) : resolve(cwd, path))

const scopeMatches = (scope: WriteScope, preset: string | undefined, agentId: string | undefined): boolean =>
  (scope.agentPreset === undefined || scope.agentPreset === preset)
  && (scope.agentId === undefined || scope.agentId === agentId)

function withinAnyScope(state: OrchState, ctx: Pick<GuardContext, 'root' | 'cwd'>, preset: string | undefined, agentId: string | undefined, target: string): boolean {
  // 写域按仓库根登记（team_task.writeScopes 与 orch_mode 同一口径）；目标路径按调用方 cwd 解析。
  return state.writeScopes.some(scope => scopeMatches(scope, preset, agentId)
    && scope.paths.some(path => pathWithin(resolveTarget(ctx.root, ctx.root, path), target)))
}

export const isDestructiveShell = (command: string): boolean =>
  DESTRUCTIVE_SHELL.some(pattern => pattern.test(command))
  || [...command.matchAll(/>\s*([^\s&|]+)/g)].some(match => {
    const target = match[1]
    return target !== undefined && !target.startsWith('&') && target !== '/dev/null' && target.toUpperCase() !== 'NUL'
  })

const deny = (message: string): string => message

/**
 * 单次工具执行的前置判定。返回字符串即拒绝（作为工具错误展示），undefined 放行。
 * options 仅供单测注入夹具；生产路径从入参与状态文件推导。
 */
export function guardExecution(exec: GuardExecution, config: GuardConfig, options: Partial<GuardContext> = {}): string | undefined {
  const name = typeof exec.name === 'string' ? exec.name : undefined
  if (name === undefined) return undefined
  const preset = presetOf(exec.agent)
  const agentId = exec.agent?.id
  const cwd = options.cwd ?? cwdOf(exec.agent)
  const root = options.root ?? findStateRoot(cwd)
  const state = options.state ?? readStateAt(stateFileForRoot(root))
  // 分支按真实写入目标所在的仓库判定：worktree 子代理的会话 cwd 可能仍是主仓，
  // 但写入目标在 `.agents/worktrees/<name>` 下，分支要以那份检出为准。
  const targets = writePathsOf(exec).map(target => ({ raw: target, resolved: resolveTarget(root, cwd, target) }))
  const targetBranches = targets.map(target => branchOf(findRepoRoot(dirname(target.resolved))))
  const branch = options.branch ?? targetBranches.find(item => item !== undefined) ?? branchOf(findRepoRoot(cwd))
  const context: GuardContext = { state, root, cwd, branch, config }

  if (preset === COORDINATOR_PRESET) {
    if (name === 'wait_agent') {
      return deny('编排协调者不阻塞等待子代理：派发后结束回合，完成消息会自动接力；进度用 list_agents 查看。')
    }
    if (WRITE_TOOLS.has(name)) {
      return deny(`编排协调者禁止直接写文件（${name}）。把改动派给 orch-executor，并给出写域或 worktree 要求。`)
    }
    if (SHELL_TOOLS.has(name)) {
      return deny(`编排协调者禁止运行 Shell（${name}）。验证交给 orch-verifier，构建与改动交给 orch-executor。`)
    }
    return undefined
  }

  if (preset === VERIFIER_PRESET) {
    if (WRITE_TOOLS.has(name)) {
      return deny(`独立验收者禁止修改文件（${name}）。只复查 diff、运行验证命令并给出 PASS/FAIL。`)
    }
    if (SHELL_TOOLS.has(name)) {
      const command = commandOf(exec.arguments) ?? ''
      if (isDestructiveShell(command)) {
        return deny('独立验收者只允许读命令与测试/类型检查；禁止写仓、提交、推送、删除或重定向写文件。')
      }
    }
    return undefined
  }

  if (preset === EXECUTOR_PRESET && state.active && WRITE_TOOLS.has(name)) {
    // `.dsh-orch/` 里的报告与状态不入库，不受保护分支与写域约束。
    const codeTargets = targets.filter(target => !isStatePath(target.resolved))
    if (targets.length > 0 && codeTargets.length === 0) return undefined
    const protect = config.protectDefaultBranch || state.requireWorktreeOnParallel
    const protectedBranch = branch !== undefined && DEFAULT_BRANCHES.has(branch) ? branch : undefined
    if (protect && protectedBranch !== undefined) {
      return deny(`当前在受保护分支 ${protectedBranch} 上修改文件。请先调用 worktree 工具创建隔离分支后再改（DSH 0.3.0+：enter_worktree；0.2.x：create_worktree）；状态与报告请写 .dsh-orch/。`)
    }
    const hasScope = state.writeScopes.some(scope => scopeMatches(scope, preset, agentId))
    if (hasScope) {
      const outside = codeTargets.filter(target => !withinAnyScope(state, context, preset, agentId, target.resolved))
      if (outside.length > 0) {
        return deny(`写域越界：${outside.map(target => target.raw).join('、')} 不在本任务登记的 writeScopes 内。只改分配给你的文件。`)
      }
    }
  }

  return undefined
}

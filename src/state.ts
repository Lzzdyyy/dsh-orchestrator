// v1 Hook 内核状态：`.dsh-orch/state.json` 的 zod 边界与原子读写。
// 状态按主仓根定位（worktree 的 `.git` 指针会解析回主仓），协调者与其 worktree 子代理共享一份。
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'

const PHASES = ['idle', 'plan', 'execute', 'verify', 'deliver'] as const
const phaseSchema = z.enum(PHASES)
export type Phase = z.infer<typeof phaseSchema>

export const writeScopeSchema = z.object({
  agentPreset: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  paths: z.array(z.string().min(1)).min(1),
}).refine(scope => scope.agentPreset !== undefined || scope.agentId !== undefined, {
  message: 'writeScope 至少要给 agentPreset 或 agentId',
})
export type WriteScope = z.infer<typeof writeScopeSchema>

const evidenceSchema = z.object({
  command: z.string().min(1),
  at: z.number().int().nonnegative(),
  exitCode: z.number().int(),
  stale: z.boolean(),
})
export type Evidence = z.infer<typeof evidenceSchema>

const stateSchema = z.object({
  version: z.literal(1),
  active: z.boolean(),
  phase: phaseSchema,
  requireWorktreeOnParallel: z.boolean(),
  writeScopes: z.array(writeScopeSchema),
  evidence: z.array(evidenceSchema),
  lastWriteAt: z.number().int().nonnegative().optional(),
  lastSubagentEndAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative(),
})
export type OrchState = z.infer<typeof stateSchema>

const STATE_DIR = '.dsh-orch'
const STATE_FILE = 'state.json'
const EVIDENCE_FILE = 'evidence.jsonl'

export const defaultState = (now = Date.now()): OrchState => ({
  version: 1,
  active: false,
  phase: 'idle',
  requireWorktreeOnParallel: true,
  writeScopes: [],
  evidence: [],
  updatedAt: now,
})

/** 从任意会话目录向上找仓库根；没有 `.git` 时退回起始目录。worktree 根也会命中（`.git` 是文件）。 */
export function findRepoRoot(start: string): string {
  const origin = resolve(start)
  let dir = origin
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return origin
    dir = parent
  }
}

/**
 * 编排状态根：worktree 的 `.git` 是指向 `<主仓>/.git/worktrees/<name>` 的文件，
 * 状态要落回主仓根，协调者与其 worktree 子代理才共享同一份 `.dsh-orch/state.json`。
 */
export function findStateRoot(start: string): string {
  const root = findRepoRoot(start)
  const gitEntry = join(root, '.git')
  try {
    if (!existsSync(gitEntry) || !statSync(gitEntry).isFile()) return root
    const pointer = readFileSync(gitEntry, 'utf8').trim()
    const gitdir = /^gitdir:\s*(.+)$/.exec(pointer)?.[1]
    if (gitdir === undefined) return root
    const match = /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(root, gitdir))
    return match?.[1] === undefined || match[1] === '' ? root : match[1]
  } catch {
    return root
  }
}

const stateDirForRoot = (root: string): string => join(root, STATE_DIR)
export const stateFileForRoot = (root: string): string => join(stateDirForRoot(root), STATE_FILE)
export const evidenceFileForRoot = (root: string): string => join(stateDirForRoot(root), EVIDENCE_FILE)

/**
 * `.dsh-orch/` 是本地编排产物（状态、证据、报告），永不入库：
 * 因此不受主分支保护与 writeScopes 约束，任何分支上都能直接写。
 */
export const isStatePath = (path: string): boolean => path.split(/[\\/]/).includes(STATE_DIR)

/** 读状态：缺文件或坏内容都回落默认值；坏文件先改名留证，不阻断工具调用。 */
export function readStateAt(path: string, now = Date.now()): OrchState {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return defaultState(now)
  }
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text))
    if (parsed.success) return parsed.data
  } catch { /* 落到下方损坏恢复 */ }
  try {
    renameSync(path, `${path}.corrupt-${now}`)
  } catch { /* 留证失败不阻断 */ }
  return defaultState(now)
}

export function writeStateAt(path: string, state: OrchState): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

/** 读-改-写：更新体只返回状态，版本与时间戳由这里统一收口。 */
export function updateStateAt(path: string, update: (state: OrchState) => OrchState, now = Date.now()): OrchState {
  const next = stateSchema.parse({ ...update(readStateAt(path, now)), version: 1, updatedAt: now })
  writeStateAt(path, next)
  return next
}

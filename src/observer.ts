// v1 Hook 观察器：从 tools/result 记录验证证据，并在任何文件写入后把旧证据标记为 stale。
// 结单门禁只看「最后一次写入之后的新鲜验证证据」，落实 no-fake-completion 红线。
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { agentById, parentSessionIdOf } from './agents.ts'
import { commandOf, cwdOf, presetOf, WRITE_TOOLS, EXECUTOR_PRESET, VERIFIER_PRESET } from './guards.ts'
import type { GuardAgent, GuardExecution } from './guards.ts'
import {
  evidenceFileForRoot, findStateRoot, readStateAt, stateFileForRoot, writeStateAt,
} from './state.ts'
import type { Evidence, OrchState } from './state.ts'

const MAX_EVIDENCE = 50

const VERIFY_PATTERNS: readonly RegExp[] = [
  /\bpnpm\s+(?:run\s+)?(?:test|typecheck|build|lint)\b/,
  /\bpnpm\s+check:/,
  /\bnpm\s+(?:run\s+)?test\b/,
  /\byarn\s+(?:run\s+)?test\b/,
  /\bnode\s+--test\b/,
  /\btsc\b/,
  /\bvitest\b/,
  /\bjest\b/,
  /\bpytest\b/,
  /\bcargo\s+test\b/,
  /\bgo\s+test\b/,
]

export const isVerificationCommand = (command: string): boolean =>
  VERIFY_PATTERNS.some(pattern => pattern.test(command))

export interface ToolResultInput {
  name: string
  preset: string | undefined
  command?: string
  isError: boolean
  exitCode?: number
  timedOut?: boolean
  at: number
}

/** 纯折叠：成功验证追加证据；文件写入让全部旧证据失效并记录写入时间。 */
export function applyToolResult(state: OrchState, input: ToolResultInput): OrchState {
  if (!state.active) return state
  // 工具协议成功不等于命令成功：Shell 的 exitCode / timedOut 必须一起判，否则失败测试也会被记成证据。
  if (input.isError || input.timedOut === true || (input.exitCode !== undefined && input.exitCode !== 0)) return state
  if (WRITE_TOOLS.has(input.name)) {
    return {
      ...state,
      evidence: state.evidence.map(item => item.stale ? item : { ...item, stale: true }),
      lastWriteAt: input.at,
    }
  }
  const isShell = input.name === 'bash' || input.name === 'pwsh'
  const client = input.preset === EXECUTOR_PRESET || input.preset === VERIFIER_PRESET
  if (!isShell || !client || input.command === undefined || !isVerificationCommand(input.command)) return state
  const evidence: Evidence = { command: input.command, at: input.at, exitCode: input.exitCode ?? 0, stale: false }
  return { ...state, evidence: [...state.evidence, evidence].slice(-MAX_EVIDENCE) }
}

/** 最后一次写入之后的未失效证据。 */
export const freshEvidence = (state: OrchState): Evidence | undefined =>
  state.evidence.find(item => !item.stale && (state.lastWriteAt === undefined || item.at >= state.lastWriteAt))

export type EvidenceGate = { ok: true; evidence: Evidence } | { ok: false; reason: string }

export function evidenceGate(state: OrchState): EvidenceGate {
  if (!state.active) return { ok: false, reason: '当前未开启编排模式，先调用 orch_mode({ action: "start" })。' }
  const fresh = freshEvidence(state)
  if (fresh === undefined) {
    return {
      ok: false,
      reason: state.lastWriteAt === undefined
        ? '还没有任何验证证据。先运行测试/类型检查（如 pnpm test），再结单。'
        : '最后一次文件写入之后没有新的验证证据。旧证据已失效，请重新运行测试/类型检查。',
    }
  }
  return { ok: true, evidence: fresh }
}

const stateOf = (agent: unknown): { root: string; path: string; state: OrchState } => {
  const root = findStateRoot(cwdOf(agent as GuardAgent | undefined))
  const path = stateFileForRoot(root)
  return { root, path, state: readStateAt(path) }
}

const appendLog = (root: string, line: Record<string, unknown>): void => {
  try {
    const path = evidenceFileForRoot(root)
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(line)}\n`, 'utf8')
  } catch { /* 审计日志失败不阻断工具链路 */ }
}

export interface ObserverContext {
  on(event: string, handler: (...args: unknown[]) => unknown): () => void
  /** 惰性取宿主 `agents` 服务：`subagent/end` 只带 `parentSessionId`，仓库根要从父 agent 的 cwd 推。 */
  agents?: () => unknown
  logger?: { warn?: (message: string) => unknown }
}

const toolResultOf = (value: unknown): { isError: boolean; exitCode?: number; timedOut?: boolean } | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as { isError?: unknown; value?: unknown }
  if (typeof record.isError !== 'boolean') return undefined
  const payload = record.value !== null && typeof record.value === 'object'
    ? record.value as { exitCode?: unknown; timedOut?: unknown }
    : undefined
  return {
    isError: record.isError,
    ...(typeof payload?.exitCode === 'number' ? { exitCode: payload.exitCode } : {}),
    ...(payload?.timedOut === true ? { timedOut: true } : {}),
  }
}

/** 接线：所有失败只 warn，不影响宿主工具执行。 */
export function createObserver(ctx: ObserverContext): void {
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 忽略 */ } }
  ctx.on('tools/result', (exec, result) => {
    try {
      const execution = exec as GuardExecution
      const outcome = toolResultOf(result)
      if (execution.name === undefined || outcome === undefined) return
      const { root, path, state } = stateOf(execution.agent)
      if (!state.active) return
      const next = applyToolResult(state, {
        name: execution.name,
        preset: presetOf(execution.agent),
        command: commandOf(execution.arguments),
        isError: outcome.isError,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        at: Date.now(),
      })
      if (next === state) return
      writeStateAt(path, next)
      const added = next.evidence.at(-1)
      if (added !== undefined && !state.evidence.includes(added)) appendLog(root, { event: 'verify', ...added })
      if (next.evidence.some((item, index) => item.stale && state.evidence[index]?.stale === false)) {
        appendLog(root, { event: 'stale', at: next.lastWriteAt ?? Date.now() })
      }
    } catch (error) {
      warn(`orchestrator observer: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  ctx.on('subagent/end', info => {
    try {
      const parentSessionId = parentSessionIdOf(info)
      if (parentSessionId === undefined) return
      const parent = agentById(ctx.agents?.(), parentSessionId)
      if (parent === undefined || parent === null) return
      const { path, state } = stateOf(parent)
      if (!state.active) return
      writeStateAt(path, { ...state, lastSubagentEndAt: Date.now(), updatedAt: Date.now() })
    } catch (error) {
      warn(`orchestrator observer: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

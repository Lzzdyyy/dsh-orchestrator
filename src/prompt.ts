// v1 Hook 提示词：每回合注入一张极短状态卡（阶段 / 写域 / 证据新鲜度 / 本角色护栏）。
// 流程细节归 Skills，这里只保证压缩或重启后不丢当前编排约束。
import { COORDINATOR_PRESET, EXECUTOR_PRESET, VERIFIER_PRESET, cwdOf, presetOf } from './guards.ts'
import type { GuardAgent } from './guards.ts'
import { findStateRoot, readStateAt, stateFileForRoot } from './state.ts'
import type { OrchState } from './state.ts'

const ORCH_PRESETS: ReadonlySet<string> = new Set([COORDINATOR_PRESET, EXECUTOR_PRESET, VERIFIER_PRESET, 'orch-explorer'])

const ROLE_HINT: Record<string, string> = {
  [COORDINATOR_PRESET]: '禁止写文件/Shell；派发先看 list_agents：同角色且上下文可复用就 send_message 续派不新建，有依赖串行，独立才并行；验收走 orch-verifier。',
  [EXECUTOR_PRESET]: '并行改码先用 worktree 工具隔离（0.3.0+ enter_worktree / 0.2.x create_worktree）；只改分配的 writeScopes；改完运行验证命令并报告退出码。',
  [VERIFIER_PRESET]: '只读复查 diff 与命令输出；验证必须发生在最后一次写入之后，结论写 PASS 或 FAIL。',
}

export function renderStatusCard(state: OrchState, preset: string | undefined): string {
  if (!state.active || preset === undefined || !ORCH_PRESETS.has(preset)) return ''
  const fresh = state.evidence.filter(item => !item.stale && (state.lastWriteAt === undefined || item.at >= state.lastWriteAt))
  const stale = state.evidence.filter(item => item.stale).length
  const lines = [
    '## 编排状态（v1 Hook）',
    `- 阶段：${state.phase}`,
    `- 写域：${state.writeScopes.length} 条`,
    `- 验证证据：${fresh.length} 条新鲜 / ${stale} 条失效${state.lastWriteAt === undefined ? '' : '（最后一次写入后需重新验证）'}`,
  ]
  const hint = ROLE_HINT[preset]
  if (hint !== undefined) lines.push(`- 本角色护栏：${hint}`)
  return lines.join('\n')
}

export interface PromptContext {
  systemPrompt?: {
    getContextOrder?: () => number
    context(entry: {
      name: string
      order?: number
      interpolate?: boolean
      text: (context: { agent?: GuardAgent }) => string
    }): () => void
  }
  logger?: { warn?: (message: string) => unknown }
}

export const PROMPT_NAME = 'orchestrator:v1-status'
export const PROMPT_ORDER = 134

export function registerPrompt(ctx: PromptContext): void {
  const systemPrompt = ctx.systemPrompt
  if (systemPrompt === undefined) {
    try { ctx.logger?.warn?.('orchestrator: systemPrompt 不可用，状态卡未注册') } catch { /* 忽略 */ }
    return
  }
  systemPrompt.context({
    name: PROMPT_NAME,
    order: PROMPT_ORDER,
    interpolate: false,
    text: ({ agent }) => {
      const preset = presetOf(agent)
      if (preset === undefined) return ''
      const cwd = cwdOf(agent)
      const state = readStateAt(stateFileForRoot(findStateRoot(cwd)))
      return renderStatusCard(state, preset)
    },
  })
}

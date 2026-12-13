// v1 Hook 内核入口：只注入 tools + systemPrompt，注册 1 个 guard、1 张状态卡、1 个 orch_mode 工具。
import { z } from 'zod'
import { autoMemoryLoaded } from './auto-memory.ts'
import { cwdOf, guardExecution } from './guards.ts'
import type { GuardExecution } from './guards.ts'
import { createObserver, evidenceGate } from './observer.ts'
import { registerPrompt } from './prompt.ts'
import type { PromptContext } from './prompt.ts'
import {
  defaultState, findStateRoot, readStateAt, stateFileForRoot, updateStateAt, writeScopeSchema,
} from './state.ts'
import type { OrchState } from './state.ts'
import { createWatchdog, DEFAULT_WATCHDOG_IDLE_MS, DEFAULT_WATCHDOG_INTERVAL_MS } from './watchdog.ts'

export const name = 'dsh-orchestrator'
export const inject = ['tools', 'systemPrompt']

export const kernelConfigSchema = z.object({
  protectDefaultBranch: z.boolean().default(true),
  idleWatchdog: z.boolean().default(true),
  idleWatchdogMinutes: z.number().positive().default(DEFAULT_WATCHDOG_IDLE_MS / 60_000),
  idleWatchdogIntervalMinutes: z.number().positive().default(DEFAULT_WATCHDOG_INTERVAL_MS / 60_000),
})
export type KernelConfig = z.infer<typeof kernelConfigSchema>

const parseConfig = (raw: unknown, warn: (message: string) => void): KernelConfig => {
  const parsed = kernelConfigSchema.safeParse(raw ?? {})
  if (parsed.success) return parsed.data
  warn(`orchestrator: 内核配置非法，已回落默认值：${parsed.error.issues.map(issue => issue.message).join('；')}`)
  return kernelConfigSchema.parse({})
}

export interface KernelTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  execute: (args?: unknown, exec?: GuardExecution) => Promise<unknown>
}

export interface KernelContext extends PromptContext {
  tools: {
    register(tool: KernelTool): () => void
    guard?: (judge: (exec: GuardExecution) => string | undefined) => () => void
  }
  on?: (event: string, handler: (...args: unknown[]) => unknown) => () => void
  get?: (name: string) => unknown
  effect?: (register: () => () => void) => unknown
  loader?: { entries?: () => unknown }
  logger?: { warn?: (message: string) => unknown; info?: (message: string) => unknown }
}

const toolArgsSchema = z.object({
  action: z.enum(['status', 'start', 'phase', 'scope', 'complete', 'cancel']),
  phase: z.enum(['plan', 'execute', 'verify', 'deliver']).optional(),
  writeScopes: z.array(writeScopeSchema).optional(),
})
type ToolArgs = z.infer<typeof toolArgsSchema>

const parameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['status', 'start', 'phase', 'scope', 'complete', 'cancel'], description: '要执行的编排动作' },
    phase: { type: 'string', enum: ['plan', 'execute', 'verify', 'deliver'], description: 'action=phase 时的目标阶段' },
    writeScopes: {
      type: 'array',
      description: 'action=scope 时的写域登记；paths 相对仓库根',
      items: {
        type: 'object',
        properties: {
          agentPreset: { type: 'string' },
          agentId: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['paths'],
        additionalProperties: false,
      },
    },
  },
  required: ['action'],
  additionalProperties: false,
}

const output = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> =>
    [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

const summaryOf = (state: OrchState): string => JSON.stringify({
  active: state.active,
  phase: state.phase,
  requireWorktreeOnParallel: state.requireWorktreeOnParallel,
  writeScopes: state.writeScopes,
  evidence: state.evidence.map(item => ({ command: item.command, at: item.at, stale: item.stale })),
  lastWriteAt: state.lastWriteAt,
}, null, 2)

const stateTarget = (exec: GuardExecution | undefined): { root: string; path: string } => {
  const root = findStateRoot(cwdOf(exec?.agent))
  return { root, path: stateFileForRoot(root) }
}

function createOrchModeTool(config: KernelConfig): KernelTool {
  return {
    name: 'orch_mode',
    description: '查询/开启/切换/结束编排模式，登记写域，并在结单前校验新鲜验证证据。',
    parameters,
    output,
    async execute(rawArgs, exec): Promise<string> {
      const target = stateTarget(exec)
      const parsed = toolArgsSchema.safeParse(rawArgs ?? {})
      if (!parsed.success) {
        return `orch_mode 参数非法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`
      }
      const args: ToolArgs = parsed.data
      switch (args.action) {
        case 'status': {
          return summaryOf(readStateAt(target.path))
        }
        case 'start': {
          const next = updateStateAt(target.path, state => ({
            ...state,
            active: true,
            phase: 'plan',
            requireWorktreeOnParallel: config.protectDefaultBranch,
            evidence: [],
            lastWriteAt: undefined,
          }))
          return `编排模式已开启（阶段 ${next.phase}）。用 team_task_* 建 DAG，subagent 派角色子代理；写域用 orch_mode({ action: "scope" }) 登记。`
        }
        case 'phase': {
          const phase = args.phase
          if (phase === undefined) return 'action=phase 需要 phase 参数（plan/execute/verify/deliver）。'
          const next = updateStateAt(target.path, state => state.active ? { ...state, phase } : state)
          return next.active ? `阶段已切换到 ${next.phase}。` : '编排模式未开启，先 action=start。'
        }
        case 'scope': {
          const scopes = args.writeScopes
          if (scopes === undefined) return 'action=scope 需要 writeScopes 数组。'
          const next = updateStateAt(target.path, state => ({ ...state, writeScopes: scopes }))
          return `已登记 ${next.writeScopes.length} 条写域；越界写会被 tools.guard 直接拒绝。`
        }
        case 'complete': {
          const state = readStateAt(target.path)
          const gate = evidenceGate(state)
          if (!gate.ok) return `拒绝结单：${gate.reason}`
          updateStateAt(target.path, current => ({ ...current, active: false, phase: 'deliver' }))
          return `结单通过：${gate.evidence.command}（${new Date(gate.evidence.at).toISOString()}）。可以 present 交付。`
        }
        case 'cancel': {
          updateStateAt(target.path, () => ({ ...defaultState(), requireWorktreeOnParallel: config.protectDefaultBranch }))
          return '编排模式已取消，状态已重置。'
        }
      }
    },
  }
}

export function apply(ctx: KernelContext, rawConfig: unknown = {}): void {
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 忽略 */ } }
  const config = parseConfig(rawConfig, warn)
  if (ctx.tools.guard === undefined) {
    warn('orchestrator: tools.guard 不可用，角色护栏未注册')
  } else {
    ctx.tools.guard(exec => {
      try {
        return guardExecution(exec, config)
      } catch (error) {
        warn(`orchestrator guard: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    })
  }
  const memoryMissing = !autoMemoryLoaded(ctx)
  if (memoryMissing) {
    warn('orchestrator: dsh-auto-memory 未加载，记忆能力未启用；安装：dsh plugin --profile <profile> add dsh-auto-memory')
  }
  registerPrompt(ctx, memoryMissing)
  // subagent/* 只带 info.parentSessionId；父 agent 通过 agents 服务按需反查（观察器与看门狗共用）。
  const agentsService = (): unknown => {
    try { return ctx.get?.('agents') } catch { return undefined }
  }
  if (ctx.on === undefined) {
    warn('orchestrator: 事件服务不可用，证据观察器未注册')
  } else {
    createObserver({ on: ctx.on, agents: agentsService, logger: ctx.logger })
  }
  if (config.idleWatchdog) {
    if (ctx.on === undefined) {
      warn('orchestrator: 事件服务不可用，空闲看门狗未注册')
    } else {
      createWatchdog({
        on: ctx.on,
        agents: agentsService,
        effect: ctx.effect,
        logger: ctx.logger,
        idleMs: config.idleWatchdogMinutes * 60_000,
        intervalMs: config.idleWatchdogIntervalMinutes * 60_000,
      })
    }
  }
  ctx.tools.register(createOrchModeTool(config))
}

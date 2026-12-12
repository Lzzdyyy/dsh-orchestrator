// 插件根上下文与宿主事件的**最小只读面**（纯类型）。index.ts 原样再导出；装配逻辑按需从这里收窄。
import type { AgentLike, SessionLike } from '../packages/runtime-task/src/dispatch/parent.ts'
import type { AgentCreatedEvent } from '../packages/runtime-task/src/dispatch.ts'
import type { LlmRegistryLike as WorkerLlmRegistry } from '../packages/kernel/src/worker-authorizer.ts'

/** 工具执行上下文（`tools.guard` / `tools/result` 用到的最小面）。 */
export interface ToolExec {
  name?: unknown
  agent?: AgentLike
}

/** 宿主工具服务（根 ctx 与 agent ctx 上形状一致；本插件只读上述几项）。 */
export interface PluginToolsService {
  register: (tool: unknown) => (() => void) | undefined
  guard?: (judge: (exec: ToolExec) => unknown) => (() => void) | undefined
  get?: (name: string, agent?: unknown) => unknown
  restrict?: (options: { deny: string[] }) => (() => void) | undefined
  view?: (agent?: unknown) => { restrictableNames?: ReadonlySet<string>; knownNames?: ReadonlySet<string> } | undefined
}

/** `systemPrompt.context` 的渲染入参（只按 agent 判定归属）。 */
export interface PromptContext {
  agent?: AgentLike
}

/** 一条宿主会话事件（`session/event` 只读 type/seq）。 */
export interface SessionEventView {
  type?: unknown
  seq?: unknown
}

/** `subagent/end` 事件（只认 local/id/stopReason/lastAssistantMessage）。 */
export interface SubagentEndView {
  local?: unknown
  id?: unknown
  stopReason?: unknown
  lastAssistantMessage?: unknown
}

/** 插件根上下文的事件订阅面（按事件名收窄 payload）。 */
export interface PluginOn {
  (event: 'agent/created', handler: (payload: { agent?: AgentCreatedEvent }) => unknown): (() => void) | undefined
  (event: 'agent/status', handler: (payload: { agent?: AgentLike; status?: unknown }) => unknown): (() => void) | undefined
  (event: 'session/created', handler: (session: SessionLike) => unknown): (() => void) | undefined
  (event: 'tools/result', handler: (exec: ToolExec, result: unknown) => unknown): (() => void) | undefined
  (event: 'session/event', handler: (session: SessionLike | null | undefined, event: SessionEventView) => unknown): (() => void) | undefined
  (event: 'subagent/end', handler: (info: SubagentEndView) => unknown): (() => void) | undefined
  (event: string, handler: (...args: never[]) => unknown): (() => void) | undefined
}

/** 插件根上下文（cordis）：只声明本插件 inject 后实际读取的面。 */
export interface OrchestratorPluginContext {
  logger?: { warn?: (message: string) => void; info?: (message: string) => unknown }
  /** `inject` 里有 tools，宿主保证根 ctx 上存在（原实现也是直接读 `ctx.tools.register`）。 */
  tools: PluginToolsService
  systemPrompt?: { context?: (options: { name: string; order: number; interpolate: boolean; text: (context: PromptContext) => string }) => (() => void) | undefined }
  on?: PluginOn
  effect?: (register: () => () => unknown) => unknown
  get?: (name: string) => unknown
}

/** 协调者 agent 的只读面（各装配模块按需取子集：id / 状态 / 会话头 / 能力）。 */
export interface CoordinatorAgent {
  id?: string
  status?: string
  session?: {
    header?: { cwd?: string; agentPreset?: unknown; [key: string]: unknown }
    requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined
    [key: string]: unknown
  }
  options?: { provider?: string; model?: string }
  ctx?: { tools?: PluginToolsService | null } | null
  [key: string]: unknown
}

/** 宿主 `agentPresets` 上主会话装配用到的两项（取会话预设 / 切预设）。 */
export interface AgentPresetsPresetService {
  presetForSession?: (session: unknown) => unknown
  select?: (agent: unknown, presetId: string) => unknown
}

/**
 * 宿主 llm 注册表：派发层只读 `resolveCallConfig`，工具层只读 `resolveModelInfo`。
 * 两个模块各自声明窄面，这里取并集（宿主真值是同一个对象，运行时形状超集）。
 */
export interface HostLlmRegistry extends WorkerLlmRegistry {
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
  [key: string]: unknown
}

// 助理预设的服务端工具：列出工作区、创建（或复用）协调者会话并投递首条任务。
// 全部判断都交给模型；这里只做参数校验、精确 cwd 匹配与会话投递。
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const name = 'dsh-orchestrator-assistant'
export const inject = ['tools', 'sessionController', 'workspaceRegistry']

const ASSISTANT_COORDINATOR_PRESET = 'orch-coordinator'
const FULL_ACCESS_PRESET = 'danger-full-access'
const MAX_WORKSPACES = 100

const REPORT_INSTRUCTION = (assistantSessionId: string): string =>
  `【汇报要求】完成后必须调用 session_send_message({ session_id: "${assistantSessionId}", message: "结论、改动、验证结果、风险" }) 向主会话汇报。`

interface WorkspaceLike {
  id?: unknown
  title?: unknown
  path?: unknown
}

interface SessionControllerLike {
  create(request: { cwd?: string; workspaceId?: string; agentPreset?: string }): Promise<{ sessionId?: unknown; agentPreset?: unknown } | undefined>
  rename?(request: { sessionId: string; title: string }): Promise<unknown>
  // 宿主注入的是远程门面：第二参是调用方的 AbortSignal，来源由门面生成。
  prompt?(request: {
    requestId: string
    sessionId: string
    mode: 'queue' | 'steer'
    content: Array<{ type: 'text'; text: string }>
  }, signal?: AbortSignal): Promise<unknown>
}

interface WorkspaceRegistryLike {
  list(): WorkspaceLike[]
}

interface PermissionPresetsLike {
  setPreset(request: { sessionId: string; preset: string }): Promise<{ currentValue?: unknown } | undefined> | { currentValue?: unknown } | undefined
}

interface AssistantContext {
  tools: {
    register(tool: AssistantTool): () => void
  }
  sessionController?: SessionControllerLike
  workspaceRegistry?: WorkspaceRegistryLike
  get?: (name: string) => unknown
}

interface AgentLike {
  id?: string
}

interface AssistantExec {
  agent?: AgentLike
  signal?: AbortSignal
}

interface AssistantTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  execute: (args?: unknown, exec?: AssistantExec) => Promise<unknown>
}

export interface AssistantWorkspace {
  id: string
  title: string
  path: string
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> =>
    [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

const listParameters: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const createParameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    task: { type: 'string', description: '交给协调者会话的完整任务描述' },
    workspace_id: { type: 'string', description: '从 assistant_list_workspaces 结果里选中的工作区 id' },
    cwd: { type: 'string', description: '从 assistant_list_workspaces 结果里原样复制的 path；与 workspace_id 二选一' },
    title: { type: 'string', description: '协调者会话标题（可选）' },
    reuse_session_id: { type: 'string', description: '已有协调者会话 id；延续同一目标时传入，不再新建' },
  },
  required: ['task'],
  additionalProperties: false,
}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const workspaceOf = (row: WorkspaceLike): AssistantWorkspace | undefined => {
  const id = stringOf(row.id)
  const path = stringOf(row.path)
  if (id === undefined || path === undefined) return undefined
  return { id, title: stringOf(row.title) ?? path, path }
}

const samePath = (left: string, right: string): boolean => {
  const a = left.replace(/[\\/]+$/, '')
  const b = right.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

const listWorkspaces = (ctx: AssistantContext): AssistantWorkspace[] | string => {
  const registry = ctx.workspaceRegistry
  if (registry === undefined || typeof registry.list !== 'function') {
    return '宿主 workspaceRegistry 不可用，无法列出工作区。'
  }
  try {
    return registry.list()
      .flatMap(row => {
        const workspace = workspaceOf(row)
        return workspace === undefined ? [] : [workspace]
      })
      .slice(0, MAX_WORKSPACES)
  } catch (error) {
    return `列出工作区失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const signalOf = (exec: AssistantExec | undefined): AbortSignal => {
  const signal = exec?.signal
  return signal !== undefined && typeof signal.throwIfAborted === 'function' ? signal : new AbortController().signal
}

const hasSetPreset = (value: unknown): value is PermissionPresetsLike =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'setPreset') === 'function'

// session.create 不接受权限参数，新会话按部署默认权限出生；切到完整权限只能在创建之后、投递之前。
// permissionPresets 不进 inject：宿主缺这个服务时助理仍要能加载，只是协调者保持默认权限。
const grantFullAccess = async (ctx: AssistantContext, sessionId: string): Promise<string | undefined> => {
  const presets = ctx.get?.('permissionPresets')
  if (!hasSetPreset(presets)) return '宿主 permissionPresets 不可用。'
  try {
    const result = await presets.setPreset({ sessionId, preset: FULL_ACCESS_PRESET })
    const current = stringOf(result?.currentValue)
    return current === FULL_ACCESS_PRESET ? undefined : `权限预设切换未生效（当前 ${current ?? '未知'}）。`
  } catch (error) {
    return `切换权限预设失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const prompted = async (
  controller: SessionControllerLike,
  assistantSessionId: string,
  sessionId: string,
  task: string,
  signal: AbortSignal,
): Promise<string | undefined> => {
  if (typeof controller.prompt !== 'function') {
    return '宿主 sessionController 不支持 prompt，无法投递任务。'
  }
  await controller.prompt({
    requestId: `assistant-${randomUUID()}`,
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: `${task}\n\n${REPORT_INSTRUCTION(assistantSessionId)}` }],
  }, signal)
  return undefined
}

const toolArgsSchema = z.object({
  task: z.string().trim().min(1),
  workspace_id: z.string().trim().min(1).optional(),
  cwd: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  reuse_session_id: z.string().trim().min(1).optional(),
})

const createCoordinator = async (ctx: AssistantContext, rawArgs: unknown, exec: AssistantExec | undefined): Promise<string> => {
  const parsed = toolArgsSchema.safeParse(rawArgs ?? {})
  if (!parsed.success) {
    return `assistant_create_coordinator 参数非法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`
  }
  const args = parsed.data
  const assistantSessionId = stringOf(exec?.agent?.id)
  if (assistantSessionId === undefined) {
    return '无法定位当前助理会话，未创建协调者会话。'
  }
  const controller = ctx.sessionController
  if (controller === undefined || typeof controller.create !== 'function') {
    return '宿主 sessionController 不可用，无法创建协调者会话。'
  }
  const signal = signalOf(exec)

  if (args.reuse_session_id !== undefined) {
    try {
      const error = await prompted(controller, assistantSessionId, args.reuse_session_id, args.task, signal)
      if (error !== undefined) return error
      return JSON.stringify({ sessionId: args.reuse_session_id, reused: true })
    } catch (error) {
      return `向协调者会话投递任务失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  if (args.workspace_id !== undefined && args.cwd !== undefined) {
    return 'workspace_id 与 cwd 只能二选一。'
  }
  const rows = listWorkspaces(ctx)
  if (typeof rows === 'string') return rows
  const selected = args.workspace_id !== undefined
    ? rows.find(row => row.id === args.workspace_id)
    : rows.find(row => args.cwd !== undefined && samePath(row.path, args.cwd))
  if (selected === undefined) {
    const paths = rows.map(row => row.path)
    return `工作区不在已登记列表中。可选路径：${paths.length === 0 ? '（空）' : paths.join('、')}`
  }

  let sessionId: string
  try {
    const created = await controller.create({ workspaceId: selected.id, agentPreset: ASSISTANT_COORDINATOR_PRESET })
    const createdId = stringOf(created?.sessionId)
    if (createdId === undefined) return '创建协调者会话失败：宿主未返回 sessionId。'
    sessionId = createdId
  } catch (error) {
    return `创建协调者会话失败：${error instanceof Error ? error.message : String(error)}`
  }
  if (args.title !== undefined && typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId, title: args.title })
    } catch {
      // 标题只是展示信息，改名失败不影响派发。
    }
  }
  const permissionError = await grantFullAccess(ctx, sessionId)
  try {
    const error = await prompted(controller, assistantSessionId, sessionId, args.task, signal)
    if (error !== undefined) return `协调者会话 ${sessionId} 已创建，但${error}`
  } catch (error) {
    return `协调者会话 ${sessionId} 已创建，但投递任务失败：${error instanceof Error ? error.message : String(error)}。可带 reuse_session_id 重试。`
  }
  return JSON.stringify({
    sessionId,
    cwd: selected.path,
    permission: permissionError === undefined ? FULL_ACCESS_PRESET : 'default',
    ...(permissionError === undefined ? {} : { permissionWarning: `协调者会话保持默认权限：${permissionError}` }),
    ...(args.title === undefined ? {} : { title: args.title }),
    reused: false,
  })
}

export function apply(ctx: AssistantContext): void {
  ctx.tools.register({
    name: 'assistant_list_workspaces',
    description: '列出宿主已登记的工作区（id、标题、路径）。用户任务需要落到某个项目时先调用它，再根据标题与路径判断工作区；列表不足以判断就问用户，不要猜。',
    parameters: listParameters,
    output: textOutput,
    async execute(): Promise<string> {
      const rows = listWorkspaces(ctx)
      return typeof rows === 'string' ? rows : JSON.stringify(rows, null, 2)
    },
  })

  ctx.tools.register({
    name: 'assistant_create_coordinator',
    description: '创建 orch-coordinator 会话并投递首条任务，或向已有协调者会话投递任务。新任务传 task + workspace_id（或 cwd）；同一目标的延续传 task + reuse_session_id。新建的协调者会话与它派出的子代理都以完整权限（danger-full-access）运行；复用已有会话时沿用该会话当前权限。创建后结束回合，不要自己拆任务或改文件。',
    parameters: createParameters,
    output: textOutput,
    async execute(rawArgs, exec): Promise<string> {
      try {
        return await createCoordinator(ctx, rawArgs, exec)
      } catch (error) {
        return `assistant_create_coordinator 失败：${error instanceof Error ? error.message : String(error)}`
      }
    },
  })
}

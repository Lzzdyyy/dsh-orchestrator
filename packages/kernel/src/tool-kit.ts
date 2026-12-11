// 工具对象的公共形状与注册协议（**零业务**）：schema 原语 + `wrap`。
//
// 为什么要单列：原先这些原语在 `tools.js` 模块级、`wrap` 埋在 2600 行的 `createTools` 闭包里，
// 结果是「新增一个工具」只能把实现写进那个大函数（拿不到独立实例、单测要造齐 22 个依赖）。
// 协议抽出来以后，新增工具的形态是「新模块导出 `createXTool(ctx)` + `tools.ts` 数组里一行」——
// `src/pack/tool.ts` 早已按同一协议实现（它拿到的是注入的 `wrap`/`schema`），现在其余工具也能照做。

/** 宿主传入的工具执行上下文（工具只读这些字段，其余按键自行收窄）。 */
export interface ToolAgent {
  id?: string
  /** 宿主 agent 的 options（与 worker-authorizer 的 CoordinatorAgentLike 同形）。 */
  options?: { provider?: string; model?: string }
  session?: {
    id?: string
    /** 协调者路由读取（worker-authorizer 的 requestHeader 形状）。 */
    requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined
    /** task_report 读取交付水位用的事件序列（只读 seq）。 */
    events?: Array<{ seq?: number; [key: string]: unknown }>
  }
}

export interface ToolExecContext {
  agent?: ToolAgent
  callId?: string
  signal?: AbortSignal
  [key: string]: unknown
}

/**
 * 工具 schema 节点（宿主原样转成 JSON Schema）。
 *
 * 保持宽松的 `type: string`：各工具会拼 `enum` / `items` / 嵌套 `properties`，
 * 真正的严格化发生在「入参归一」层（`task/create-args.ts`），这里只保证形状可组合。
 */
export interface SchemaNode {
  type: string
  description?: string
  enum?: readonly string[]
  items?: SchemaNode
  properties?: Record<string, SchemaNode>
  required?: string[]
  additionalProperties?: boolean
}

/** 顶层参数 schema：`objectSchema` 的产物（object + 固定 properties）。 */
export interface ObjectSchema extends SchemaNode {
  type: 'object'
  properties: Record<string, SchemaNode>
  additionalProperties: false
}

/** 工具回执里的一条文本块（宿主契约：`[{ type: 'text', text: string }]`）。 */
export interface TextContent {
  type: 'text'
  text: string
}

/** 工具输出描述：schema 只是标注，真正渲染走 `render`。 */
export interface ToolOutput {
  schema: { type: 'string' }
  render: (args: unknown, value: unknown) => TextContent[]
}

/** 模型给的原始入参（宿主不保证按 schema 校验，取值方自己收窄）。 */
export type ToolArgs = Record<string, unknown>

/** 一条注册给宿主的工具定义。 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: ObjectSchema
  output: ToolOutput
  execute: (args?: ToolArgs, exec?: ToolExecContext) => Promise<unknown>
}

/** 互斥类拒绝：让宿主把权限冲突标成工具错误，而不是成功返回的文本。 */
export class TaskCreatePermissionConflict extends Error {
  constructor(message: string) {
    super(`${message} 未创建任务。不要用相同参数重试，也不要改成更高权限；若无法省略冲突字段，请停止并告知用户。`)
  }
}

export const objectSchema = (properties: Record<string, SchemaNode>): ObjectSchema => ({ type: 'object', properties, additionalProperties: false })
export const str = (description: string): SchemaNode => ({ type: 'string', description })
export const strList = (description: string): SchemaNode => ({ type: 'array', items: { type: 'string' }, description })
const textOutput: ToolOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

/** `error?.message ?? error` 的等价收窄（catch 变量是 unknown）。 */
const errorDetail = (error: unknown): unknown => (
  error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message: unknown }).message
    : error
)

export type ToolExecute = (args: ToolArgs, exec: ToolExecContext) => Promise<unknown>

export const wrap = (name: string, description: string, parameters: ObjectSchema, execute: ToolExecute): ToolDefinition => ({
  name,
  description,
  parameters,
  output: textOutput,
  async execute(args = {}, exec = {}) {
    try {
      return await execute(args ?? {}, exec ?? {})
    } catch (error) {
      // 让宿主将权限冲突标为工具错误，而不是成功返回的文本。
      if (error instanceof TaskCreatePermissionConflict) throw error
      return `任务协调失败：${String(errorDetail(error))}`
    }
  },
})

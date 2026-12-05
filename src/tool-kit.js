// 工具对象的公共形状与注册协议（**零业务**）：schema 原语 + `wrap`。
//
// 为什么要单列：原先这些原语在 `tools.js` 模块级、`wrap` 埋在 2600 行的 `createTools` 闭包里，
// 结果是「新增一个工具」只能把实现写进那个大函数（拿不到独立实例、单测要造齐 22 个依赖）。
// 协议抽出来以后，新增工具的形态是「新模块导出 `createXTool(ctx)` + `tools.js` 数组里一行」——
// `src/pack/tool.js` 早已按同一协议实现（它拿到的是注入的 `wrap`/`schema`），现在其余工具也能照做。

/** 互斥类拒绝：让宿主把权限冲突标成工具错误，而不是成功返回的文本。 */
export class TaskCreatePermissionConflict extends Error {
  constructor(message) {
    super(`${message} 未创建任务。不要用相同参数重试，也不要改成更高权限；若无法省略冲突字段，请停止并告知用户。`)
  }
}

export const objectSchema = properties => ({ type: 'object', properties, additionalProperties: false })
export const str = description => ({ type: 'string', description })
export const strList = description => ({ type: 'array', items: { type: 'string' }, description })
export const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

export const wrap = (name, description, parameters, execute) => ({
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
      return `任务协调失败：${error?.message ?? error}`
    }
  },
})

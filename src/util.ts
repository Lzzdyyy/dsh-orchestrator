// 跨模块共享的纯小工具（零依赖、零状态）。
//
// 只放「到处各写一份、语义逐字一致」的几条：`text` / `isObject` / `pad` / `asArray`。
// 带业务语义的小工具（截断、摘要、标签）留在各自模块——那类一旦收口就会变成第二个语义源。

/** 字符串去首尾空白；非字符串一律空串。 */
export const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** 纯对象判定（排除 null 与数组）。 */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 两位补零（日期 / 时刻拼串用）。 */
export const pad = (value: unknown): string => String(value).padStart(2, '0')

/** 数组兜底：非数组一律空数组（替掉各处 `Array.isArray(x) ? x : []`）。 */
export const asArray = <T = unknown>(value: unknown): T[] => (Array.isArray(value) ? value : [])

/** 错误转可读文本：带 `code` 的前缀成 `[code] message`（派发层告警/事件统一口径）。 */
export const errorText = (error: unknown): string => {
  const record = isObject(error) ? error : undefined
  const code = record?.code
  const prefix = code === undefined ? '' : `[${String(code)}] `
  const message = record?.message ?? error
  return `${prefix}${String(message)}`
}

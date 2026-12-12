// 跨模块共享的纯小工具（零依赖、零状态）。
//
// 只放「到处各写一份、语义逐字一致」的几条：`text` / `isObject` / `pad` / `asArray`。
// 带业务语义的小工具（截断、摘要、标签）留在各自模块——那类一旦收口就会变成第二个语义源。

/** 字符串去首尾空白；非字符串一律空串。 */
export const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** 非空字符串（原样返回，不 trim）；其它 → undefined。 */
export const nonEmptyString = (value: unknown): string | undefined =>
  (typeof value === 'string' && value !== '' ? value : undefined)

/** 纯对象判定（排除 null 与数组）。 */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 两位补零（日期 / 时刻拼串用）。 */
export const pad = (value: unknown): string => String(value).padStart(2, '0')

/** 数组兜底：非数组一律空数组（替掉各处 `Array.isArray(x) ? x : []`）。 */
export const asArray = <T = unknown>(value: unknown): T[] => (Array.isArray(value) ? value : [])

/** 去 undefined/null（只丢缺失值，保留 0 与空串）。 */
export const compact = <T>(values: readonly (T | undefined | null)[]): T[] =>
  values.filter((value): value is T => value !== undefined && value !== null)

/** 顺序遍历（副作用串行）：保持输入顺序，避免并发打爆端口；用 `compact` 过滤空项。 */
export const traverseSeries = async <T, U>(items: readonly T[], run: (item: T, index: number) => Promise<U>): Promise<U[]> => {
  const out: U[] = []
  for (const [index, item] of items.entries()) out.push(await run(item, index))
  return out
}

// 错误渲染器以 cause.ts 为唯一实现；这里保留原 import 路径的兼容出口。
export { errorMessage, errorText, messageFieldOf, messageOf } from './cause.ts'

/** 对象属性包视图（排除 null/数组）：`recordOf(x)?.k` 的安全读入口。 */
export const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  isObject(value) ? value : undefined

/** 对象上的字符串 `id`（没有 / 非字符串 → undefined）。 */
export const idOf = (value: unknown): string | undefined => {
  const id = recordOf(value)?.id
  return typeof id === 'string' ? id : undefined
}

/** 对象上的非空 `path` 字符串（产物条目共用同一读取口径）。 */
export const pathOf = (value: unknown): string | null => {
  const path = recordOf(value)?.path
  return typeof path === 'string' && path !== '' ? path : null
}

/** 日志口的安全包装：审计/诊断日志写失败绝不打断主流程（各模块共用同一口径）。 */
export const safeLogOf = (
  logger?: { log?: (event: string, fields?: Record<string, unknown>) => unknown },
): ((event: string, fields?: Record<string, unknown>) => void) => (event, fields) => {
  try { logger?.log?.(event, fields) } catch { /* 日志不能打断主流程 */ }
}

/** JSON 解析的可读回落：null/undefined/坏 JSON 一律 undefined（读取路径不抛错，调用方再决定回落形状）。 */
export const parseJsonValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return undefined
  try { return JSON.parse(String(value)) } catch { return undefined }
}

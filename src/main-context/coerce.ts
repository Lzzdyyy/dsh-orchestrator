// 本目录内部共用的小工具（值归一化 / 文本），只给 src/main-context/* 用，不对外导出。

/** `unknown` 错误的 `message` 字段（没有就是 undefined，由调用方回落原值）。 */
const messageOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined

/** 错误转可读文本（**不带 code 前缀**：这里的 degraded / warn 文案按原样给用户看）。 */
export const errorText = (error: unknown): string => `${messageOf(error) ?? error}`

/** 时间戳归一：数字 / 数字串 → 毫秒；其余一律 null。 */
export const millisOf = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

/** 比例转百分比整数（文案用）；非数字 → null。 */
export const pct = (value: unknown): number | null =>
  (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : null)

/** settings 里的 JSON 串解析成对象；坏值 / 非对象一律 null（按「没写过」处理）。 */
export const objectOf = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

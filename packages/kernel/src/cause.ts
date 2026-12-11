// 错误的唯一解析口：把 `unknown` 收窄成判别联合，渲染由调用方按域选择。
//
// 业务层不再各写一份 `errorCodeOf/messageOf`；需要领域口径（截断、空值文案）时，
// 在域内对 `Cause` 做匹配。`util.ts` 重新导出四个通用渲染器，保持既有 import 路径。

export type Cause =
  | { readonly kind: 'coded'; readonly code: string; readonly message: unknown }
  | { readonly kind: 'message'; readonly message: unknown }
  | { readonly kind: 'unknown'; readonly value: unknown }

const recordOfUnknown = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** 唯一一处检查 `code` / `message` 字段；不抛错、不读取原型链。 */
export const causeOf = (error: unknown): Cause => {
  const record = recordOfUnknown(error)
  const code = record?.code
  const message = record?.message
  if (typeof code === 'string' && code !== '') {
    return { kind: 'coded', code, message: message === undefined ? error : message }
  }
  if (message !== undefined) return { kind: 'message', message }
  return { kind: 'unknown', value: error }
}

const codeOf = (cause: Cause): string | undefined => cause.kind === 'coded' ? cause.code : undefined

export const textOf = (cause: Cause): string =>
  cause.kind === 'unknown' ? String(cause.value) : String(cause.message)

/** 取错误码（EPERM/EBUSY/ENOENT…）；没有非空字符串 code 时返回 undefined。 */
export const errorCodeOf = (error: unknown): string | undefined => codeOf(causeOf(error))

/** 带 `[code] ` 前缀的可读文本（派发层告警/事件统一口径）。 */
export const errorText = (error: unknown): string => {
  const cause = causeOf(error)
  return cause.kind === 'coded' ? `[${cause.code}] ${textOf(cause)}` : textOf(cause)
}

/** 不带前缀的可读文本。 */
export const errorMessage = (error: unknown): string => textOf(causeOf(error))

/** `message` 字段原样（没有就回落错误本身）：调用方自行决定转字符串。 */
export const messageOf = (error: unknown): unknown => {
  const cause = causeOf(error)
  return cause.kind === 'unknown' ? cause.value : cause.message
}

/** `message` 字段原样；没有该属性时 undefined（调用方自行回落）。 */
export const messageFieldOf = (error: unknown): unknown => recordOfUnknown(error)?.message

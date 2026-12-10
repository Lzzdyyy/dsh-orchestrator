/**
 * 错误 → 可读文本（客户端统一口径）：有 `message` 就用它，否则把错误本身字符串化。
 *
 * 与 `String((failure && failure.message) || failure)` 逐字等价：宿主/网络的错误形状不定
 * （Error、带 code 的对象、裸字符串、null），绝不因为取不到 message 就丢信息或抛二次错误。
 */
export const errorMessageOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error ? error.message : undefined
  return message ? String(message) : String(error)
}

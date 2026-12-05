// 本目录内部共用的小工具（值归一化 / 文本），只给 src/main-context/* 用，不对外导出。

/** 错误转可读文本（**不带 code 前缀**：这里的 degraded / warn 文案按原样给用户看）。 */
export const errorText = error => `${error?.message ?? error}`

/** 时间戳归一：数字 / 数字串 → 毫秒；其余一律 null。 */
export const millisOf = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

/** 比例转百分比整数（文案用）；非数字 → null。 */
export const pct = value => (Number.isFinite(value) ? Math.round(value * 100) : null)

/** settings 里的 JSON 串解析成对象；坏值 / 非对象一律 null（按「没写过」处理）。 */
export const objectOf = value => {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

// 文件系统错误码归一（ENOENT/EPERM/EBUSY…）：store 与 wenyan 都需要「读不到算缺失」的同一判据。
//
// 只做一件事：把 `unknown` 错误收窄到可比较的 `code` 字符串；不认识就回 undefined（调用方按通用失败处理）。

/** 取错误码（EPERM/EBUSY/ENOENT…）；没有字符串 code 时返回 undefined。 */
export function errorCodeOf(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
    : undefined
}

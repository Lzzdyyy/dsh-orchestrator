// 类型声明：check-client-size.mjs 被 TypeScript 测试引用（scripts 目录不在 tsc 检查范围内，也没有 JSDoc 导出类型）。
// 只声明测试面用到的常量与两个纯函数；实现保持原样，运行期不受影响。
export const CLIENT_SIZE_LIMIT: number

export function formatSize(bytes: number): string

export function collectClientSizeProblems(input?: { bytes?: number; limit?: number }): string[]

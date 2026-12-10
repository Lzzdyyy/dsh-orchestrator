// 类型声明：check-docs.mjs 被 TypeScript 测试引用（scripts 目录不在 tsc 检查范围内，也没有 JSDoc 导出类型）。
// 只有 `toolNamesOf` 是测试面需要的解析函数；实现保持原样，运行期不受影响。
export function toolNamesOf(markdown: string): string[]

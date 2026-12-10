// 类型声明：check-version.mjs 被 TypeScript 测试引用（scripts 目录不在 tsc 检查范围内，也没有 JSDoc 导出类型）。
// 只声明测试面用到的三个纯函数；实现保持原样，运行期不受影响。
export interface ReadmeVersionPoint {
  kind: string
  version: string
  line: number
}

export function readmeVersionPoints(readme: unknown): ReadmeVersionPoint[]
export function changelogHeadVersion(changelog: unknown): string | undefined
export function collectVersionProblems(input?: { pkg?: unknown; readme?: unknown; changelog?: unknown }): string[]

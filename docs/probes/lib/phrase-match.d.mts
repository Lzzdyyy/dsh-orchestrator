// 类型声明：contract 探针的短语匹配被 TypeScript 测试引用（docs/probes 不在 tsc 检查范围内）。
export interface PhraseVariant {
  name?: string
  phrase: string
}

export interface PhraseMatch {
  hit: boolean
  at: number
  matched: string | undefined
}

export function matchesPhrase(text: string, phrase: string | Array<string | PhraseVariant>, options?: { absent?: boolean }): PhraseMatch

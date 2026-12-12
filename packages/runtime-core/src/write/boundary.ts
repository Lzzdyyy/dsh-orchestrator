// 边界收口的小工具：dispatch / write / worktree 三族的入参 schema 共用。
import { z } from 'zod'

const isThunk = <V>(value: V | (() => V)): value is () => V => typeof value === 'function'

/**
 * 边界字段：按 `unknown` 收（调用方不必先收窄，导出类型里该字段可选且可传任意值），schema 校验不过时回落
 * `fallback` 而不是抛。类型不符、取值越界、缺省都由 schema 决定，不在业务代码里逐字段判。
 * 只用于非函数值的字段（函数值会被当成 thunk）。
 */
export const loose = <T extends z.ZodType>(schema: T, fallback: z.output<T> | (() => z.output<T>)) =>
  z.unknown().optional().transform((value: unknown) => {
    const parsed = schema.safeParse(value)
    return parsed.success ? parsed.data : isThunk(fallback) ? fallback() : fallback
  })

/** 边界文本：非字符串一律当空串。 */
export const LooseText = loose(z.string().trim(), '')

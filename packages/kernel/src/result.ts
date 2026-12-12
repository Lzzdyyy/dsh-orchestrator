// 结果联合的公共工具：穷尽性收口 + 副作用的失败捕获。
import { errorMessage } from './cause.ts'

/** 穷尽性收口：联合新增成员时，未处理的 switch 分支在编译期报错。 */
export function assertNever(value: never): never {
  throw new Error(`未处理的分支：${JSON.stringify(value)}`)
}

/**
 * 副作用的失败捕获（Result Monad）：try/catch 收成一个可组合的值，
 * `mapAttempt` / `flatMapAttempt` 只在成功支上继续，调用方最后显式决定回落。
 */
export type Attempt<T> = { readonly ok: true, readonly value: T } | { readonly ok: false, readonly error: unknown }

/** 同步副作用：抛错 → `{ok:false, error}`（错误不吞，交给 `valueOr*` 或调用方处理）。 */
export const attempt = <T>(run: () => T): Attempt<T> => {
  try { return { ok: true, value: run() } } catch (error) { return { ok: false, error } }
}

/** 异步副作用：同上（await 抛错同样收进值里）。 */
export const attemptAsync = async <T>(run: () => T | Promise<T>): Promise<Attempt<T>> => {
  try { return { ok: true, value: await run() } } catch (error) { return { ok: false, error } }
}

/** 成功取值，失败用固定回落值。 */
export const valueOr = <T>(value: Attempt<T>, fallback: T): T => (value.ok ? value.value : fallback)

/** 失败文案（成功 → undefined）；读失败原因时不必各自 `error instanceof Error`。 */
export const attemptMessage = (value: Extract<Attempt<unknown>, { ok: false }>): string => errorMessage(value.error)

/**
 * Option Monad（零成本）：`T | undefined` 的显式化。
 * 边界仍可直接返回 undefined，只在需要组合（取值 → 转换 → 过滤）时用这几个组合子。
 */
export type Option<T> = T | undefined

/** 收窄判定（`if (!isSome(x)) return` 之后 x 即 T）。 */
export const isSome = <T>(value: Option<T>): value is T => value !== undefined

/** 有值则继续接一个同样可能为空的计算。 */
export const flatMapOption = <T, U>(value: Option<T>, run: (input: T) => Option<U>): Option<U> =>
  (value === undefined ? undefined : run(value))

/** 有值且满足条件才保留（如「非空字符串」）。 */
export const filterOption = <T>(value: Option<T>, keep: (input: T) => boolean): Option<T> =>
  (value !== undefined && keep(value) ? value : undefined)

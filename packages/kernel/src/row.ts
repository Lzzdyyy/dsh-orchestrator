// SQLite 行的收窄助手（零外部依赖、零状态）：schema 保证的列只做类型收窄，不改运行时值。
//
// 这些助手原先在 ledger/tasks.ts 与 memory/store.ts 各写一份；语义逐字一致，收口到这里。
// 带业务语义的归一（状态机取值的默认值、安全整数判定等）仍留在各自模块。
import type { SQLOutputValue } from 'node:sqlite'
import { nonEmptyString } from './util.ts'

/** SQLite 文本列（schema 保证）：按 string 收窄，不改运行时值。 */
export const textOf = (value: SQLOutputValue | undefined): string => value as string

/** SQLite 整数/实数列（schema 保证）：按 number 收窄，不改运行时值。 */
export const numberOf = (value: SQLOutputValue | undefined): number => value as number

/** 可空文本列：非 string（含 null/undefined）一律 null。 */
export const nullableText = (value: SQLOutputValue | undefined): string | null =>
  typeof value === 'string' ? value : null

/** 可空数值列：非有限 number 一律 null。 */
export const nullableNumber = (value: SQLOutputValue | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/** 数值列 + 默认值：非有限 number 一律回落（列缺失时的历史口径）。 */
export const finiteNumber = (value: SQLOutputValue | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/** 非空文本列：空串与 null/undefined 一律 null。 */
export const nonEmptyText = (value: SQLOutputValue | undefined): string | null =>
  nonEmptyString(value) ?? null

/** 布尔列（SQLite 存 0/1）：0/1 与真实布尔都认，其余 false。 */
export const flagOf = (value: SQLOutputValue | undefined): boolean =>
  value === 1 || (typeof value === 'boolean' && value)

// 台账（含同库的 memories 表）的列解码与 SQL 构造：ledger/* 与 memory/* 共用。
//
// - 列解码器：把 kernel/row.ts 的收窄助手包成 zod schema——schema 只负责按列组装与派生类型，
//   运行时取值仍由收窄助手决定（不改值）。
// - JSON 列：先按可读回落解析，再过形状 schema，形状不符一律回落（读取路径不抛错）。
// - INSERT / UPDATE 的列名与占位符由行/补丁对象的键派生；表名与列名都是代码里的常量，没有注入面。
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { parseJsonValue } from '../../../kernel/src/util.ts'
import {
  finiteNumber, flagOf, nonEmptyText as nonEmptyTextOf, nullableNumber as nullableNumberOf,
  nullableText as nullableTextOf, numberOf, textOf,
} from '../../../kernel/src/row.ts'

/** 一个列解码器 = 一个收窄函数包成的 schema（缺列按 undefined 交给收窄助手，与旧的行读取口径一致）。 */
export const column = <T>(decode: (value: SQLOutputValue | undefined) => T) =>
  z.unknown().optional().transform((value: unknown) => decode(value as SQLOutputValue))

/** 各列解码器（schema 只按列组装；取值仍由 kernel/row.ts 的收窄助手决定）。 */
export const text = column(textOf), number = column(numberOf), nullableText = column(nullableTextOf),
  nullableNumber = column(nullableNumberOf), nonEmptyText = column(nonEmptyTextOf),
  counter = column(value => finiteNumber(value, 0)), flag = column(flagOf)

/** JSON 列解码：坏 JSON / 形状不符都由 `.catch` 回落（读取路径不抛错）。 */
export const parseColumn = <T>(shape: z.ZodType<T>, fallback: T, value: SQLOutputValue | undefined): T =>
  shape.catch(fallback).parse(parseJsonValue(value))

/** 可空列/入参的归一：给了且合法就收，缺省 / 类型不符 / 越界都落到 null。 */
export const orNull = <T>(shape: z.ZodType<T>) => shape.or(z.null()).catch(null)

/** 带默认值的数值入参：缺省或类型不符回落默认值。 */
export const optionNumber = (fallback: number) => z.number().catch(fallback).default(fallback)
/** 「当前时刻」入参：缺省或类型不符取调用时刻。 */
export const optionStamp = () => z.number().catch(() => Date.now()).default(() => Date.now())

/** INSERT：列名与占位符由行对象的键派生；`suffix` 追加冲突子句（如 ON CONFLICT … DO NOTHING）。返回写入行数。 */
export const insertRow = (db: DatabaseSync, table: string, row: Readonly<Record<string, SQLInputValue>>, suffix = ''): number => {
  const columns = Object.keys(row)
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})${suffix}`)
    .run(...Object.values(row)).changes)
}

/** UPDATE：SET 子句由补丁对象的键派生（null 写成参数化 NULL）。返回受影响行数。 */
export const updateRow = (db: DatabaseSync, table: string, id: SQLInputValue, patch: Readonly<Record<string, SQLInputValue>>): number =>
  Number(db.prepare(`UPDATE ${table} SET ${Object.keys(patch).map(name => `${name} = ?`).join(', ')} WHERE id = ?`)
    .run(...Object.values(patch), id).changes)

/** 按「入参键 → 列名」表把补丁投影成列补丁：只有给了（且不是 undefined）的键才落库。 */
export const patchColumns = <P extends Record<string, unknown>>(
  patch: P,
  fields: Readonly<Partial<Record<Extract<keyof P, string>, string>>>,
): Record<string, SQLInputValue> => {
  const out: Record<string, SQLInputValue> = {}
  for (const [key, name] of Object.entries(fields)) {
    if (patch[key] !== undefined && Object.hasOwn(patch, key)) out[name ?? key] = (patch[key] ?? null) as SQLInputValue
  }
  return out
}

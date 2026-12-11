// 写域路径口径（叶子模块）：`normalizePath` / `pathsOverlap` / `pathWithin` / `normalizeScope`。
//
// 为什么单独成文件：write/guard 依赖 write/hold 的 `heldTaskView`，hold 反向 import guard 会成环，
// 于是两边曾各留一份同口径实现（口径变化要两处一起改，容易漂）。现在口径只此一份，
// guard 与 hold 都从这里取；本模块只依赖 `node:path` 与 `../util.js`，不引入环。
import { resolve, sep } from 'node:path'
import { text } from '../../../kernel/src/util.ts'

/** 路径归一：解析成绝对路径、去尾部分隔符；Windows 大小写不敏感。空值返回 ''。 */
export function normalizePath(value: unknown): string {
  const raw = text(value)
  if (raw === '') return ''
  let path: string
  try {
    path = resolve(raw)
  } catch {
    return raw
  }
  const stripped = path.length > 1 ? path.replace(/[\\/]+$/, '') : path
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

/**
 * 单向包含：`child` 与 `parent` 是同一目录，或 `child` 落在 `parent` 目录里。
 *
 * 和 `pathsOverlap` 的区别是**方向**：隔离任务判写域时要问「别人有没有写进我的检出」，
 * 不能问「我是不是在别人目录里」——检出天生在仓库根内，后者会把仓库根任务当成占用方。
 */
export function pathWithin(child: unknown, parent: unknown): boolean {
  const a = normalizePath(child)
  const b = normalizePath(parent)
  if (a === '' || b === '') return false
  return a === b || a.startsWith(`${b}${sep}`)
}

/** 两个路径是否同一目录或互相包含（一方是另一方的祖先）。 */
export function pathsOverlap(left: unknown, right: unknown): boolean {
  const a = normalizePath(left)
  const b = normalizePath(right)
  if (a === '' || b === '') return false
  if (a === b) return true
  return a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`)
}

/** 写域归一：与 tools.normalizeScopes 同口径（斜杠统一、去尾斜杠、截断 200 字）。 */
export const normalizeScope = (value: unknown): string => text(value).replace(/\\/g, '/').replace(/\/+$/, '').slice(0, 200)

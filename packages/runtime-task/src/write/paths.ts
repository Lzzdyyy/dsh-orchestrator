// 写域路径口径（叶子模块）：guard 与 hold 共用同一份，避免两处漂移；只依赖 `node:path` 与 boundary，不引入环。
import { resolve, sep } from 'node:path'
import { LooseText } from '../../../runtime-core/src/write/boundary.ts'

export { LooseText }

/** 写域归一：与 tools.normalizeScopes 同口径（斜杠统一、去尾斜杠、截断 200 字）。 */
export const ScopeText = LooseText.transform(value => value.replace(/\\/g, '/').replace(/\/+$/, '').slice(0, 200))
export const normalizeScope = (value: unknown): string => ScopeText.parse(value)

/** 路径归一：解析成绝对路径、去尾部分隔符；Windows 大小写不敏感。空值返回 ''。 */
export function normalizePath(value: unknown): string {
  const raw = LooseText.parse(value)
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
 * 方向要紧：隔离任务只问「别人有没有写进我的检出」，反向（检出天生在仓库根里）不算同写域。
 */
export function pathWithin(child: unknown, parent: unknown): boolean {
  const a = normalizePath(child)
  const b = normalizePath(parent)
  return a !== '' && b !== '' && (a === b || a.startsWith(`${b}${sep}`))
}

/** 两个路径是否同一目录或互相包含（一方是另一方的祖先）。 */
export const pathsOverlap = (left: unknown, right: unknown): boolean => pathWithin(left, right) || pathWithin(right, left)

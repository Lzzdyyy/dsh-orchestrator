// 运行期探测 dsh-auto-memory 是否已加载。宿主 KernelContext 未声明 loader，按 duck-typing 取；
// 拿不到条目时回退模块解析（安装期依赖已声明，解析成功即视为可用）。任何异常都收敛为「未加载」。
import { createRequire } from 'node:module'

const PACKAGE = 'dsh-auto-memory'

interface AutoMemoryProbeContext {
  loader?: { entries?: () => unknown }
}

interface LoaderEntryLike {
  options?: { name?: unknown }
}

const asList = (value: unknown): Array<LoaderEntryLike | undefined> | undefined => {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object' && Symbol.iterator in value) {
    return Array.from(value as Iterable<LoaderEntryLike | undefined>)
  }
  return undefined
}

const entriesOf = (ctx: AutoMemoryProbeContext): Array<LoaderEntryLike | undefined> | undefined => {
  try {
    return asList(ctx.loader?.entries?.())
  } catch {
    return undefined
  }
}

export function autoMemoryLoaded(ctx: AutoMemoryProbeContext): boolean {
  const entries = entriesOf(ctx)
  if (entries !== undefined) return entries.some(entry => entry?.options?.name === PACKAGE)
  try {
    createRequire(import.meta.url).resolve(PACKAGE)
    return true
  } catch {
    return false
  }
}

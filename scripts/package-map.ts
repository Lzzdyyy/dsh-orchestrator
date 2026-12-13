// 目标包映射：一个仓库相对路径属于哪个目标包。
//
// v1 收敛为两层：`kernel`（`src/**` 的 Hook 内核）与 `root`（入口、skills、脚本、文档等仓库资产）。
// 不做 import 解析、不读文件——check-boundaries 与测试共用这份映射，避免第二份手写清单漂移。
import { posix } from 'node:path'

export type PackageName = 'kernel' | 'root'

/** 从左到右即允许的依赖方向：每个包只能依赖它左边的包。 */
export const PACKAGES: readonly PackageName[] = Object.freeze(['kernel', 'root'])

/** 允许依赖（包间值级依赖层级单调）；check-boundaries 用。 */
export const PACKAGE_DEPS: Readonly<Record<PackageName, readonly PackageName[]>> = Object.freeze({
  kernel: [],
  root: ['kernel'],
})

const ROOT_FILES: ReadonlySet<string> = new Set(['preset-tools.ts'])

const ROOT_PREFIXES = ['skills/', 'locale/', 'scripts/', 'docs/', 'lib/', 'test/'] as const
const ROOT_FILES_ANY_DIR = new Set(['package.json', 'cordis.patch.yml', 'icon.svg', 'README.md', 'CHANGELOG.md'])

const normalize = (file: string): string => posix.normalize(file.replaceAll('\\', '/').replace(/^\.\//, ''))

/**
 * 仓库相对路径 → 目标包。
 * 未知路径返回 undefined（如构建产物、仓库外路径）；不抛错，调用方决定是忽略还是报错。
 */
export function packageOf(file: string): PackageName | undefined {
  const rel = normalize(file)
  if (rel.startsWith('src/')) return 'kernel'
  if (ROOT_FILES.has(rel)) return 'root'
  if (ROOT_PREFIXES.some(prefix => rel.startsWith(prefix))) return 'root'
  if (ROOT_FILES_ANY_DIR.has(rel)) return 'root'
  return undefined
}

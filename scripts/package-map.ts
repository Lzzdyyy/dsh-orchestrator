// 目标包映射：一个仓库相对路径属于哪个目标包。
//
// 依据是目录：每个目标包都有自己的 `packages/<name>/`；root 是仓库根的可发布入口与资产。
// 不做 import 解析、不读文件——check-boundaries 与测试共用这份映射，避免第二份手写清单漂移。
import { posix } from 'node:path'

export type PackageName =
  | 'kernel' | 'pack'
  | 'runtime-core' | 'runtime-agents' | 'runtime-task' | 'runtime-flow'
  | 'surfaces-core' | 'surfaces-domain' | 'surfaces-host' | 'surfaces-tools'
  | 'client' | 'root'

/** 从左到右即允许的依赖方向：每个包只能依赖它左边的包。 */
export const PACKAGES: readonly PackageName[] = Object.freeze([
  'kernel', 'pack',
  'runtime-core', 'runtime-agents', 'runtime-task', 'runtime-flow',
  'surfaces-core', 'surfaces-domain', 'surfaces-host', 'surfaces-tools',
  'client', 'root',
])

/** 允许依赖（包间值级依赖层级单调）；check-boundaries 用。 */
export const PACKAGE_DEPS: Readonly<Record<PackageName, readonly PackageName[]>> = Object.freeze({
  kernel: [],
  pack: ['kernel'],
  'runtime-core': ['kernel'],
  'runtime-agents': ['kernel', 'runtime-core'],
  'runtime-task': ['kernel', 'runtime-core', 'runtime-agents'],
  'runtime-flow': ['kernel', 'runtime-core', 'runtime-agents', 'runtime-task'],
  'surfaces-core': ['kernel', 'pack', 'runtime-core', 'runtime-agents', 'runtime-task', 'runtime-flow'],
  'surfaces-domain': ['kernel', 'runtime-core', 'runtime-agents', 'runtime-flow', 'runtime-task', 'surfaces-core'],
  'surfaces-host': ['kernel', 'pack', 'runtime-core', 'runtime-agents', 'runtime-task', 'runtime-flow', 'surfaces-core', 'surfaces-domain'],
  'surfaces-tools': ['kernel', 'pack', 'runtime-core', 'runtime-agents', 'runtime-task', 'runtime-flow', 'surfaces-core'],
  client: ['kernel'],
  root: ['kernel', 'pack', 'runtime-core', 'runtime-agents', 'runtime-task', 'runtime-flow', 'surfaces-core', 'surfaces-domain', 'surfaces-host', 'surfaces-tools', 'client'],
})

const ROOT_FILES: ReadonlySet<string> = new Set(['index.ts', 'preset-tools.ts'])

const ROOT_PREFIXES = ['entry/', 'skills/', 'packs/', 'locale/', 'scripts/', 'docs/', 'dist/', 'lib/'] as const
const ROOT_FILES_ANY_DIR = new Set(['package.json', 'cordis.patch.yml', 'icon.svg', 'README.md', 'CHANGELOG.md'])

const normalize = (file: string): string => posix.normalize(file.replaceAll('\\', '/').replace(/^\.\//, ''))

/**
 * 仓库相对路径 → 目标包。
 * 未知路径返回 undefined（如 `test/**`）；不抛错，调用方决定是忽略还是报错。
 */
export function packageOf(file: string): PackageName | undefined {
  const rel = normalize(file)
  if (ROOT_FILES.has(rel)) return 'root'
  if (rel.startsWith('client/')) return 'client'
  for (const name of PACKAGES) {
    if (name === 'client' || name === 'root') continue
    if (rel.startsWith(`packages/${name}/`)) return name
  }
  if (ROOT_PREFIXES.some(prefix => rel.startsWith(prefix))) return 'root'
  if (ROOT_FILES_ANY_DIR.has(rel)) return 'root'
  return undefined
}

// 目标包映射（计划 §3）：文件级条目 > 一级目录默认；6 个 kernel 覆盖只解决
// “目录默认会把它归到上层”的冲突。
//
// 这里只回答“一个仓库相对路径属于哪个目标包”，不做 import 解析、不读文件。
// P1 的 check-boundaries 与测试生成器共用这份映射，避免第二份手写清单漂移。
import { posix } from 'node:path'

export type PackageName = 'kernel' | 'pack' | 'runtime' | 'surfaces' | 'client' | 'root'

export const PACKAGES: readonly PackageName[] = Object.freeze(['kernel', 'pack', 'runtime', 'surfaces', 'client', 'root'])

/** 允许依赖（包间值级依赖层级单调）；check-boundaries 在 P1 用。 */
export const PACKAGE_DEPS: Readonly<Record<PackageName, readonly PackageName[]>> = Object.freeze({
  kernel: [],
  pack: ['kernel'],
  runtime: ['kernel', 'pack'],
  surfaces: ['kernel', 'pack', 'runtime'],
  client: ['kernel'],
  root: ['kernel', 'pack', 'runtime', 'surfaces', 'client'],
})

/** 文件级 kernel 条目（含 6 个显式覆盖与其余零依赖叶子）。P1 已迁入 packages/kernel。 */
const KERNEL_FILES: ReadonlySet<string> = new Set([
  'packages/kernel/src/util.ts',
  'packages/kernel/src/result.ts',
  'packages/kernel/src/action-errors.ts',
  'packages/kernel/src/copy.ts',
  'packages/kernel/src/status-facts.ts',
  'packages/kernel/src/state.ts',
  'packages/kernel/src/worktree/facts.ts',
  'packages/kernel/src/task/ref.ts',
  'packages/kernel/src/task/label.ts',
  'packages/kernel/src/tool-kit.ts',
  'packages/kernel/src/config-fields.ts',
  'packages/kernel/src/config-schema.ts',
  'packages/kernel/src/coordinator-set.ts',
  'packages/kernel/src/user-facing.ts',
  'packages/kernel/src/fact-text.ts',
  'packages/kernel/src/inject.ts',
  'packages/kernel/src/package-root.ts',
  'packages/kernel/src/request-dedupe.ts',
  'packages/kernel/src/session-events.ts',
  'packages/kernel/src/session-role.ts',
  'packages/kernel/src/skill-markdown.ts',
  'packages/kernel/src/team-board.ts',
  'packages/kernel/src/unreachable.ts',
  'packages/kernel/src/workspace-match.ts',
  'packages/kernel/src/check-command.ts',
  'packages/kernel/src/worker-authorizer.ts',
  'packages/kernel/src/log.ts',
  'packages/kernel/src/card.ts',
  'packages/kernel/src/tool-migrations.ts',
  'packages/kernel/src/host-capabilities.ts',
  'packages/kernel/src/workbench/date.ts',
  'packages/kernel/src/role-facts.ts',
])

const PACK_FILES: ReadonlySet<string> = new Set(['src/skill-bundled.ts'])

/** surfaces 的文件级条目（含 7 组同名 barrel 里的 tools / main-context / workbench）。 */
const SURFACES_FILES: ReadonlySet<string> = new Set([
  'src/tools.ts',
  'src/panel-actions.ts',
  'src/host-route.ts',
  'src/workbench.ts',
  'src/main-session.ts',
  'src/main-nav.ts',
  'src/main-context.ts',
  'src/onboarding.ts',
  'src/panel-gates.ts',
  'src/read-workspace.ts',
  'src/prompt-layers.ts',
  'src/config.ts',
])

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
  if (KERNEL_FILES.has(rel)) return 'kernel'
  if (PACK_FILES.has(rel)) return 'pack'
  if (SURFACES_FILES.has(rel)) return 'surfaces'

  if (rel.startsWith('client/src/')) return 'client'
  if (rel.startsWith('packages/kernel/')) return 'kernel'
  if (rel.startsWith('packages/pack/')) return 'pack'
  if (rel.startsWith('packages/runtime/')) return 'runtime'
  if (rel.startsWith('packages/surfaces/')) return 'surfaces'
  if (rel.startsWith('src/pack/')) return 'pack'
  if (rel.startsWith('src/tools/')) return 'surfaces'
  if (rel.startsWith('src/workbench/')) return 'surfaces'
  if (rel.startsWith('src/main-context/')) return 'surfaces'
  if (rel.startsWith('src/wiring/')) return 'surfaces'

  if (rel.startsWith('src/')) return 'runtime'
  if (ROOT_PREFIXES.some(prefix => rel.startsWith(prefix))) return 'root'
  if (ROOT_FILES_ANY_DIR.has(rel)) return 'root'
  return undefined
}

// DSH 已解析写根的覆盖检查；不自建沙箱，不把私有目录 chmod 当安全边界。
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { isInside } from './location.ts'

/** 覆盖检查需要的策略字段（外部策略对象按 unknown 收窄）。 */
export interface ProtectionPolicy {
  mode?: unknown
  workspaceRoot?: unknown
  additionalWritableRoots?: unknown
}

/** `artifactProtection` 的入参。 */
export interface ArtifactProtectionOptions {
  store?: string | null
  policy?: ProtectionPolicy | null
  target?: string | null
  temporaryRoots?: string[]
}

/** 覆盖检查结果。 */
export interface ArtifactProtectionResult {
  ok: boolean
  protected?: boolean
  reason?: string
}

function canonical(path: string): string {
  let cursor = resolve(path)
  while (!existsSync(cursor) && dirname(cursor) !== cursor) cursor = dirname(cursor)
  return join(realpathSync(cursor), relative(cursor, resolve(path)))
}

const stringListOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

export function artifactProtection({ store, policy, target, temporaryRoots = ['/tmp', tmpdir()] }: ArtifactProtectionOptions = {}): ArtifactProtectionResult {
  if (!store || !policy) return { ok: false, reason: '无法核验宿主产物存储保护边界' }
  if (policy.mode === 'danger-full-access') return { ok: true, protected: false, reason: '完整访问不保证产物防覆盖' }
  if (policy.mode === 'read-only') return { ok: true, protected: true }
  try {
    const privatePath = canonical(store)
    const roots = [
      ...(typeof policy.workspaceRoot === 'string' ? [policy.workspaceRoot] : []),
      ...stringListOf(policy.additionalWritableRoots),
      ...(typeof target === 'string' ? [target] : []),
      ...stringListOf(temporaryRoots),
    ]
    if (roots.some(root => isInside(canonical(root), privatePath) || isInside(privatePath, canonical(root)))) {
      return { ok: false, reason: '工作写根覆盖宿主产物库；请缩小工作范围或使用库外工作目录' }
    }
    return { ok: true, protected: true }
  } catch { return { ok: false, reason: '无法核验宿主产物存储真实路径' } }
}

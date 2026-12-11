// DSH 已解析写根的覆盖检查；不自建沙箱，不把私有目录 chmod 当安全边界。
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { isInside } from './location.ts'

/** 覆盖检查需要的策略字段（外部策略对象在边界按 schema 收窄；未知 mode 回落 workspace-write）。 */
const policySchema = z.object({
  mode: z.enum(['read-only', 'workspace-write', 'danger-full-access']).catch('workspace-write'),
  workspaceRoot: z.string().optional(),
  additionalWritableRoots: z.array(z.string()).catch([]).default([]),
})
export type ProtectionPolicy = z.input<typeof policySchema>

/** `artifactProtection` 的入参（可选参数缺省由 schema 给）。 */
const protectionOptionsSchema = z.object({
  store: z.string().nullish(),
  policy: z.unknown().nullish(),
  target: z.string().nullish(),
  temporaryRoots: z.array(z.string()).default(() => ['/tmp', tmpdir()]),
})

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

const UNVERIFIABLE = '无法核验宿主产物存储保护边界'

export function artifactProtection(options: unknown = {}): ArtifactProtectionResult {
  const { store, policy: raw, target, temporaryRoots } = protectionOptionsSchema.parse(options)
  const policy = policySchema.safeParse(raw)
  if (!store || !policy.success) return { ok: false, reason: UNVERIFIABLE }
  if (policy.data.mode === 'danger-full-access') return { ok: true, protected: false, reason: '完整访问不保证产物防覆盖' }
  if (policy.data.mode === 'read-only') return { ok: true, protected: true }
  try {
    const privatePath = canonical(store)
    const roots = [
      ...(policy.data.workspaceRoot !== undefined ? [policy.data.workspaceRoot] : []),
      ...policy.data.additionalWritableRoots,
      ...(target !== null && target !== undefined ? [target] : []),
      ...temporaryRoots,
    ]
    if (roots.some(root => isInside(canonical(root), privatePath) || isInside(privatePath, canonical(root)))) {
      return { ok: false, reason: '工作写根覆盖宿主产物库；请缩小工作范围或使用库外工作目录' }
    }
    return { ok: true, protected: true }
  } catch { return { ok: false, reason: '无法核验宿主产物存储真实路径' } }
}

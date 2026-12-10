import { text } from '../util.ts'

// 能力包 registry：`$DSH_HOME/state/orchestrator/capability-packs/registry.json` 的纯模型。
//
// 为什么 registry 不直接扫目录：目录是「文件事实」，registry 是「插件承诺」——预设注册过、
// 版本是多少、上次打开时间。两者分开，是因为「目录在但预设没挂上」（进程崩溃在两步之间）
// 与「目录没了但 registry 有条目」（手工删目录）都必须能被发现并修复，而不是互相掩盖。
//
// 这里只有纯函数（不碰磁盘），落盘由 src/pack/store.ts 负责：同一份归一化逻辑给
// 「读旧文件」「写新文件」「测试」三方复用，不会写出两种形状。

const REGISTRY_SCHEMA_VERSION = 1

/** registry 条目的发行方：内置随包发 / 工厂生成。 */
export type RegistryPublisher = 'builtin' | 'factory'

/** 一条能力包登记（registry.json 的 `packages[id]`）。 */
export interface RegistryEntry {
  id: string
  name: string
  publisher: RegistryPublisher
  version: string
  presetId: string
  dir: string
  createdAt: number | null
  updatedAt: number | null
  lastOpenedAt: number | null
}

/** 整份 registry 的落盘形状。 */
export interface PackRegistry {
  schemaVersion: number
  packages: Record<string, RegistryEntry>
}

/** 纯对象判定（类型守卫版）。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 有限数字或 null（等价于 Number.isFinite 的窄化）。 */
const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

/** 空 registry（新装/文件缺失时的唯一形态）。 */
export function emptyRegistry(): PackRegistry {
  return { schemaVersion: REGISTRY_SCHEMA_VERSION, packages: {} }
}

/**
 * 归一化任意输入：坏形状一律回落空 registry，单条坏记录只丢那一条。
 * 读文件失败/JSON 坏掉时由 store 决定是否告警，这里不抛。
 */
export function normalizeRegistry(raw: unknown): PackRegistry {
  if (!isRecord(raw) || !isRecord(raw.packages)) return emptyRegistry()
  const packages: Record<string, RegistryEntry> = {}
  for (const [id, entry] of Object.entries(raw.packages)) {
    if (!isRecord(entry) || text(entry.id) !== id) continue
    packages[id] = {
      id,
      name: text(entry.name),
      publisher: entry.publisher === 'builtin' ? 'builtin' : 'factory',
      version: text(entry.version),
      presetId: text(entry.presetId),
      dir: text(entry.dir),
      createdAt: finiteOrNull(entry.createdAt),
      updatedAt: finiteOrNull(entry.updatedAt),
      lastOpenedAt: finiteOrNull(entry.lastOpenedAt),
    }
  }
  return { schemaVersion: REGISTRY_SCHEMA_VERSION, packages }
}

/** upsert：返回**新** registry（不原地改，方便调用方拿前后两份做 diff/回滚）。 */
export function upsertEntry(registry: unknown, entry: RegistryEntry): PackRegistry {
  const base = normalizeRegistry(registry)
  return { ...base, packages: { ...base.packages, [entry.id]: entry } }
}

/** 只更新「上次打开时间」；条目不存在返回 undefined（不凭空造条目）。 */
export function touchOpened(registry: unknown, id: string, now: number = Date.now()): PackRegistry | undefined {
  const base = normalizeRegistry(registry)
  const entry = base.packages[id]
  if (entry === undefined) return undefined
  return { ...base, packages: { ...base.packages, [id]: { ...entry, lastOpenedAt: now } } }
}

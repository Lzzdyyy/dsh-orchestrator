// 角色库的**唯一读入口 + 唯一写原语**：配置串只在这里解析，其余地方（提示词 L1 目录、task_create 查表、
// 派发期默认路由、W1 职责段）都从这里取；`role_manage` 与将来的角色 UI 也只对接这一个模块的 `saveRoles`。
//
// 为什么不把 `parseRoles` 搬过来：它是 `config.ts` 的对外出口（`test/config/config.test.ts` 直接 import），
// 搬动位置属于改公共接口，不是重构。这里只是「按配置串缓存解析结果」的读侧包装：
// 同一次 `task_create`（以及同一回合的提示词渲染）不会重复 JSON.parse 同一串。
//
// 纪律：所有语义逐字保持——尤其是 `resolveWorkerOf` 的 `!== undefined` 判定（显式 `worker:null` 是
// 「给了但形状不对」，要交给派发期报 INVALID_WORKER，不能当成「没传」静默回落到角色默认路由）。
import { parseRoles } from './config.ts'
import type { RoleRow } from './builtin-roles.ts'

/** 外部值 → 普通对象视图（数组/null/原始值不算）。 */
const recordOf = (value: unknown): Record<string, unknown> | undefined => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
)

/** 错误信息取文本：保持原 `error?.message ?? error` 口径，对 unknown 收窄。 */
const reasonOf = (error: unknown): unknown => (
  error !== null && typeof error === 'object' && 'message' in error ? error.message : error
)

// 只缓存最近一次配置串：config.roles 变了（字符串不同）就重新解析。
let cachedText: string | undefined
let cachedRoles: RoleRow[] = []

/** 当前生效的角色表（`config.roles` 的解析结果）。没配 = 空数组。 */
export function rolesOf(config: unknown): RoleRow[] {
  const value = recordOf(config)?.roles
  // 已解析数组（index.js 传入的运行时视图）：直接给，不缓存——保存后调用方给的就是新数组。
  if (Array.isArray(value)) return value as RoleRow[]
  const text = value
  if (text === cachedText) return cachedRoles
  cachedRoles = parseRoles(text)
  cachedText = typeof text === 'string' ? text : undefined
  return cachedRoles
}

/** 按 id 查角色；没有这个角色（或没配角色）返回 undefined。 */
export function findRole(config: unknown, id: unknown): RoleRow | undefined {
  const wanted = typeof id === 'string' ? id.trim() : ''
  if (wanted === '') return undefined
  return rolesOf(config).find(role => role.id === wanted)
}

/** 任务 brief 里的角色快照（W1 职责段用）：配置后来改删不影响存量任务。 */
export function roleOfTask(task: unknown): { name?: unknown; responsibility?: unknown; id?: unknown } | undefined {
  const role = recordOf(recordOf(task)?.brief)?.role
  return recordOf(role)
}

/** 派发期的默认路由：显式 worker 永远优先，没给（undefined）才用角色的默认路由。 */
export function resolveWorkerOf(task: unknown): unknown {
  const brief = recordOf(recordOf(task)?.brief)
  if (brief === undefined) return undefined
  // 用 !== undefined 而不是 ??：显式 null 是「给了但形状不对」，要交给派发期报 INVALID_WORKER，
  // 不能当成「没传」静默回落到角色默认路由（那会让写错配置的人以为 pin 生效了）。
  return brief.worker !== undefined ? brief.worker : recordOf(brief.role)?.worker
}

/**
 * 角色表的序列化（`config.roles` 的字符串表示）：形状与 `parseRoles` 的读入口径对齐，
 * 只写 id/name/responsibility/worker/sandbox/gate 六个键，多余字段不落盘。
 */
export function serializeRoles(roles: unknown): string {
  if (!Array.isArray(roles) || roles.length === 0) return ''
  return JSON.stringify(roles.map(role => {
    const record = recordOf(role) ?? {}
    return {
      id: record.id,
      name: record.name,
      responsibility: record.responsibility,
      ...(record.worker === undefined ? {} : { worker: record.worker }),
      ...(record.sandbox === undefined ? {} : { sandbox: record.sandbox }),
      ...(record.gate === undefined ? {} : { gate: record.gate }),
    }
  }))
}

/** 宿主 `configEditor` 的最小结构化类型（本模块只用到 `edit`）。 */
export interface ConfigEditorLike {
  edit(
    entry: unknown,
    mutator: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<unknown>
}

/** `saveRoles` 的可注入依赖。 */
export interface SaveRolesOptions {
  /** 宿主 `configEditor`（`ctx.get('configEditor')`） */
  editor?: ConfigEditorLike
  /** 当前插件在 Loader 里的 entry（`ctx.fiber.entry`） */
  entry?: unknown
  /** 校验后的完整角色表（整体替换，不做增量合并） */
  nextRoles?: unknown
}

/** `saveRoles` 的回执。 */
export type SaveRolesResult =
  | { ok: true }
  | { ok: false, code: string, message: string, retryable?: boolean }

/**
 * **唯一写原语**（`role_manage` 与将来的角色 UI 共用）：把整张角色表写回插件配置。
 *
 * 只走宿主 `configEditor.edit(entry, mutator)`：它自己保留 profile 文件其余内容与注释、
 * 串行化同一 profile 的写入，并由 Loader 走 volatile-only 路径原地更新配置引用——
 * 所以这里不碰 settings、不写插件自有 JSON、不碰 profile YAML。
 */
export async function saveRoles({ editor, entry, nextRoles }: SaveRolesOptions = {}): Promise<SaveRolesResult> {
  if (entry === undefined || typeof editor?.edit !== 'function') {
    return {
      ok: false,
      code: 'CONFIG_EDITOR_UNAVAILABLE',
      message: '本 profile 不允许插件自行保存配置（取不到 configEditor / 插件 entry）：请手改当前 profile 的 cordis.patch.yml',
    }
  }
  const roles = serializeRoles(nextRoles)
  try {
    await editor.edit(entry, current => ({ ...current, roles }))
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      code: 'ROLES_CONFLICT',
      retryable: true,
      message: `配置写入被拒（更高层覆盖或并发修改）：${String(reasonOf(error))}；重读后重试`,
    }
  }
}

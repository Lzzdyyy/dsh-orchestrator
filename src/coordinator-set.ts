// 协调者名单（多协调者，0.36.0）：纯函数，不碰 db / 不碰宿主服务。
//
// 语义（用户 2026-11-26 拍板）：
//   - 名单是**有序数组**：`[0]` = 主协调者（primary），决定「打开主会话」打开谁、日报挂谁、
//     通知的兜底目标是谁；
//   - 上限 `MAX_COORDINATORS`（4）是硬常量、不进配置面（配置仍 24 键）：名单不是越多越好，
//     每个协调者都会收到自己任务的回报，4 个已经够用；
//   - 「设为协调者」= 加入名单（2026-12-06 起**不提升为主**，走 main-session.js 的 joinCoordinator，
//     追加到末位）；下面的 `addCoordinatorId` 仍是「前插并提升为主」的纯函数（现只有单测在用，
//     main-session.js 自己算名单）；
//   - 「退出协调者」= 从名单删除；删首位则下一位升主；删光等于回到「尚未打开主会话」；
//   - id 一律**逐字**比较（来自台账/宿主，不做 trim 之外的归一，更不做大小写归一）。
//
// 为什么不把 db 读写放这里：台账/设置是 `src/ledger.ts` 的唯一职责，这里只做「怎么算」，
// 这样上限、去重、前插、升主这些容易出错的分支都能用纯函数单测锁死（test/main/coordinator-set.test.js）。

/** 名单上限：常量。为什么不进配置面：配置面每加一键要同步 CONFIG 文档/参考表/门禁，收益不足。 */
export const MAX_COORDINATORS = 4

/** 协调者名单里的一个成员（面板「协调者 N」/「本会话退出」用；`live:null` = 这份装配没给成员状态）。 */
export interface CoordinatorStatusMember {
  id: string
  primary: boolean
  live: boolean | null
}

/**
 * 协调者状态投影（**唯一声明**：`index.ts#coordinatorStatus` 生产，工具/面板/宿主路由共用）。
 * `live` = 主协调者是否在线（面板「主会话在线/已失效」用它）；`anyLive` = 名单里**任一**在线
 * （副协调者在跑也算可用，`task_*` 的失效提示用它）；`ids` 是名单本身——离线也要能读到。
 * 字段保持可选以兼容旧装配；只有单值 `id` 时统一由 `coordinatorIdsOf` 归一，消费点不要再写兜底。
 */
export interface CoordinatorStatus {
  live: boolean
  id?: string
  ids?: string[]
  anyLive?: boolean
  coordinators?: CoordinatorStatusMember[]
}

/** 协调者名单（唯一归一入口：`ids` 优先，老装配只有单值 `id` 时退化成单元素名单）。 */
export const coordinatorIdsOf = (status: CoordinatorStatus): string[] =>
  status.ids ?? (status.id === undefined ? [] : [status.id])

/** 「加入名单」的结果（三种可区分结果 + 满员标志）。 */
export interface CoordinatorAddOutcome {
  ids: string[]
  added: boolean
  promoted: boolean
  unchanged: boolean
  limitReached: boolean
}

/** 「从名单删除」的结果。 */
export interface CoordinatorRemoveOutcome {
  ids: string[]
  dropped: boolean
  primaryChanged: boolean
}

/**
 * 单个 id 的归一：只接受非空字符串，去首尾空白；其余（数字/对象/空白串）一律丢弃。
 * @param value
 */
export function coordinatorIdOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/**
 * 名单归一：去非法项 → 去重（保序）→ 截断到上限。
 * @param value 数组或「数组样」值
 */
export function normalizeCoordinatorIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const id = coordinatorIdOf(item)
    if (id === undefined || out.includes(id)) continue
    out.push(id)
    if (out.length >= MAX_COORDINATORS) break
  }
  return out
}

/**
 * 解析 settings 里的名单字符串（JSON 数组）。
 * 坏 JSON / 非数组 / 空串一律回落 `[]`——读路径绝不为一行脏数据抛错。
 * @param raw
 */
export function parseCoordinatorIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return normalizeCoordinatorIds(raw)
  if (typeof raw !== 'string') return []
  const text = raw.trim()
  if (text === '') return []
  try {
    return normalizeCoordinatorIds(JSON.parse(text))
  } catch {
    return []
  }
}

/** 名单序列化成 settings 值（空名单回空串，便于「键存在但没成员」和「键不存在」都读成 []）。 */
export function serializeCoordinatorIds(ids: unknown): string {
  const list = normalizeCoordinatorIds(ids)
  return list.length === 0 ? '' : JSON.stringify(list)
}

/** 主协调者（名单首位）；空名单 → undefined。 */
export function primaryCoordinatorOf(ids: unknown): string | undefined {
  return Array.isArray(ids) && ids.length > 0 ? ids[0] : undefined
}

/** 是不是名单成员（逐字比较）。 */
export function isCoordinatorId(ids: unknown, id: unknown): boolean {
  const value = coordinatorIdOf(id)
  return value !== undefined && Array.isArray(ids) && ids.includes(value)
}

/**
 * 加入名单并提升为主（前插）。三种结果要分得清，面板/日志据此说人话：
 *   - `added:true`            新成员，已成为主协调者；
 *   - `added:false, promoted:true`  本来就在名单里，这次只提升为主（幂等重设）；
 *   - `added:false, promoted:false, unchanged:true`  已经是主协调者，什么都没变；
 *   - `limitReached:true`     名单已满且不是成员 → **名单原样返回**，调用方决定拒绝或腾位。
 * @param ids 当前名单
 * @param id 目标会话 id
 */
export function addCoordinatorId(ids: unknown, id: unknown): CoordinatorAddOutcome {
  const current = normalizeCoordinatorIds(ids)
  const value = coordinatorIdOf(id)
  if (value === undefined) return { ids: current, added: false, promoted: false, unchanged: false, limitReached: false }
  const index = current.indexOf(value)
  if (index === 0) return { ids: current, added: false, promoted: false, unchanged: true, limitReached: false }
  if (index > 0) {
    const next = [value, ...current.filter(item => item !== value)]
    return { ids: next, added: false, promoted: true, unchanged: false, limitReached: false }
  }
  if (current.length >= MAX_COORDINATORS) {
    return { ids: current, added: false, promoted: false, unchanged: false, limitReached: true }
  }
  return { ids: [value, ...current], added: true, promoted: false, unchanged: false, limitReached: false }
}

/**
 * 从名单删除；删首位则下一位升主。
 * @param ids 当前名单
 * @param id 目标会话 id
 */
export function removeCoordinatorId(ids: unknown, id: unknown): CoordinatorRemoveOutcome {
  const current = normalizeCoordinatorIds(ids)
  const value = coordinatorIdOf(id)
  if (value === undefined) return { ids: current, dropped: false, primaryChanged: false }
  const index = current.indexOf(value)
  if (index === -1) return { ids: current, dropped: false, primaryChanged: false }
  const next = current.filter(item => item !== value)
  return { ids: next, dropped: true, primaryChanged: index === 0 }
}

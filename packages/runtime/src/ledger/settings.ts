// 台账 settings 读写 + 主会话/协调者名单（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
import type { DatabaseSync } from 'node:sqlite'
import {
  addCoordinatorId as addCoordinatorIdOf, coordinatorIdOf, normalizeCoordinatorIds,
  parseCoordinatorIds, removeCoordinatorId as removeCoordinatorIdOf, serializeCoordinatorIds,
} from '../../../kernel/src/coordinator-set.ts'

/** 加入名单的结果（与 coordinator-set.js 的纯函数同形）。 */
export interface CoordinatorAddOutcome {
  ids: string[]
  added: boolean
  promoted: boolean
  unchanged: boolean
  limitReached: boolean
}

/** 从名单删除的结果。 */
export interface CoordinatorRemoveOutcome {
  ids: string[]
  dropped: boolean
  primaryChanged: boolean
}

export function getSetting(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return typeof row?.value === 'string' ? row.value : undefined
}

export function setSetting(db: DatabaseSync, key: string, value: string): string {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(String(key), String(value), Date.now())
  return value
}

/** 删除 settings 键（轮换 marker 收尾等一次性状态用）：键不存在也算成功。 */
export function deleteSetting(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(String(key))
}

/** 首次绑定：只在 key 不存在时写入，返回最终值（并发时先到先得）。 */
export function bindSettingOnce(db: DatabaseSync, key: string, value: string): string | undefined {
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
    .run(String(key), String(value), Date.now())
  return getSetting(db, key)
}

/** 失效重绑：只有当前值仍是 expected 时才替换，返回是否抢到。 */
export function rebindSetting(db: DatabaseSync, key: string, expected: string, next: string): boolean {
  const result = db.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
    .run(String(next), Date.now(), String(key), String(expected))
  return Number(result.changes) > 0
}

/** 主会话 settings 键：名单首位（主协调者）的镜像；0.36.0 起真源是下面的名单键。 */
const MAIN_SESSION_KEY = 'main_session_id'

/** 协调者名单：有序 JSON 数组，`[0]` = 主协调者。多协调者的**真源**（0.36.0）。 */
const MAIN_SESSION_IDS_KEY = 'main_session_ids'

export function getMainSessionId(db: DatabaseSync): string | undefined {
  return getSetting(db, MAIN_SESSION_KEY)
}

export function setMainSessionId(db: DatabaseSync, sessionId: string): string {
  return setSetting(db, MAIN_SESSION_KEY, sessionId)
}

/**
 * 读协调者名单（有序，首位 = 主协调者）。
 *
 * 三级回落，读路径**从不写库**：
 *   1. `override`（配置 `coordinatorSession` 运维通道）给了 → `[override]`（覆盖整份名单，不落库）；
 *   2. `settings.main_session_ids` 有成员 → 用它（去重/截断在上限内）；
 *   3. 否则回落老的 `settings.main_session_id`（存量单协调者设置零迁移即可工作）。
 */
export function getCoordinatorIds(db: DatabaseSync, override?: unknown): string[] {
  const pinned = coordinatorIdOf(override)
  if (pinned !== undefined) return [pinned]
  const list = parseCoordinatorIds(getSetting(db, MAIN_SESSION_IDS_KEY))
  if (list.length > 0) return list
  const single = coordinatorIdOf(getSetting(db, MAIN_SESSION_KEY))
  return single === undefined ? [] : [single]
}

/**
 * 写协调者名单：同时同步 `main_session_id = ids[0]`（降级回旧版本时仍指向有效主会话）。
 * 空名单 → 两个键都清掉（等价「尚未打开主会话」，下一次 open 会重建）。
 */
export function setCoordinatorIds(db: DatabaseSync, ids: unknown): string[] {
  const list = normalizeCoordinatorIds(ids)
  setSetting(db, MAIN_SESSION_IDS_KEY, serializeCoordinatorIds(list))
  const [primary] = list
  if (primary === undefined) deleteSetting(db, MAIN_SESSION_KEY)
  else setSetting(db, MAIN_SESSION_KEY, primary)
  return list
}

/**
 * 加入名单并提升为主（前插）。名单满且不是成员时**不写库**，原样返回（调用方决定拒绝或腾位）。
 */
export function addCoordinatorId(db: DatabaseSync, sessionId: string): CoordinatorAddOutcome {
  const outcome = addCoordinatorIdOf(getCoordinatorIds(db), sessionId)
  if (outcome.added === true || outcome.promoted === true) setCoordinatorIds(db, outcome.ids)
  return outcome
}

/**
 * 从名单删除（删首位则下一位升主）。不存在时不动库。
 */
export function removeCoordinatorId(db: DatabaseSync, sessionId: string): CoordinatorRemoveOutcome {
  const outcome = removeCoordinatorIdOf(getCoordinatorIds(db), sessionId)
  if (outcome.dropped === true) setCoordinatorIds(db, outcome.ids)
  return outcome
}

/** 主会话创建时用的预设：复用判断以台账为准，不依赖平台读回（真机会漂移）。 */
const MAIN_SESSION_PRESET_KEY = 'main_session_preset'

export function getMainSessionPreset(db: DatabaseSync): string | undefined {
  return getSetting(db, MAIN_SESSION_PRESET_KEY)
}

export function setMainSessionPreset(db: DatabaseSync, presetId: string): string {
  return setSetting(db, MAIN_SESSION_PRESET_KEY, presetId)
}

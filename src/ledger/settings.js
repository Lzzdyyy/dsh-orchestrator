// 台账 settings 读写 + 主会话/协调者名单（从 src/ledger.js 按域拆出，src/ledger.js 仍原样再导出）。
import {
  addCoordinatorId as addCoordinatorIdOf, coordinatorIdOf, normalizeCoordinatorIds,
  parseCoordinatorIds, removeCoordinatorId as removeCoordinatorIdOf, serializeCoordinatorIds,
} from '../coordinator-set.js'

export function getSetting(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value
}

export function setSetting(db, key, value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(String(key), String(value), Date.now())
  return value
}

/** 删除 settings 键（轮换 marker 收尾等一次性状态用）：键不存在也算成功。 */
export function deleteSetting(db, key) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(String(key))
}

/** 首次绑定：只在 key 不存在时写入，返回最终值（并发时先到先得）。 */
export function bindSettingOnce(db, key, value) {
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
    .run(String(key), String(value), Date.now())
  return getSetting(db, key)
}

/** 失效重绑：只有当前值仍是 expected 时才替换，返回是否抢到。 */
export function rebindSetting(db, key, expected, next) {
  const result = db.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
    .run(String(next), Date.now(), String(key), String(expected))
  return Number(result.changes) > 0
}

/** 主会话 settings 键：名单首位（主协调者）的镜像；0.36.0 起真源是下面的名单键。 */
export const MAIN_SESSION_KEY = 'main_session_id'

/** 协调者名单：有序 JSON 数组，`[0]` = 主协调者。多协调者的**真源**（0.36.0）。 */
export const MAIN_SESSION_IDS_KEY = 'main_session_ids'

export function getMainSessionId(db) {
  return getSetting(db, MAIN_SESSION_KEY)
}

export function setMainSessionId(db, sessionId) {
  return setSetting(db, MAIN_SESSION_KEY, sessionId)
}

/**
 * 读协调者名单（有序，首位 = 主协调者）。
 *
 * 三级回落，读路径**从不写库**：
 *   1. `override`（配置 `coordinatorSession` 运维通道）给了 → `[override]`（覆盖整份名单，不落库）；
 *   2. `settings.main_session_ids` 有成员 → 用它（去重/截断在上限内）；
 *   3. 否则回落老的 `settings.main_session_id`（存量单协调者设置零迁移即可工作）。
 * @param {object} db
 * @param {unknown} [override] 配置覆盖（非空字符串才生效）
 * @returns {string[]}
 */
export function getCoordinatorIds(db, override) {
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
 * @param {object} db
 * @param {unknown} ids
 * @returns {string[]} 落库后的名单（已归一/截断）
 */
export function setCoordinatorIds(db, ids) {
  const list = normalizeCoordinatorIds(ids)
  setSetting(db, MAIN_SESSION_IDS_KEY, serializeCoordinatorIds(list))
  if (list.length === 0) deleteSetting(db, MAIN_SESSION_KEY)
  else setSetting(db, MAIN_SESSION_KEY, list[0])
  return list
}

/**
 * 加入名单并提升为主（前插）。名单满且不是成员时**不写库**，原样返回（调用方决定拒绝或腾位）。
 * @returns {{ids: string[], added: boolean, promoted: boolean, unchanged: boolean, limitReached: boolean}}
 */
export function addCoordinatorId(db, sessionId) {
  const outcome = addCoordinatorIdOf(getCoordinatorIds(db), sessionId)
  if (outcome.added === true || outcome.promoted === true) setCoordinatorIds(db, outcome.ids)
  return outcome
}

/**
 * 从名单删除（删首位则下一位升主）。不存在时不动库。
 * @returns {{ids: string[], dropped: boolean, primaryChanged: boolean}}
 */
export function removeCoordinatorId(db, sessionId) {
  const outcome = removeCoordinatorIdOf(getCoordinatorIds(db), sessionId)
  if (outcome.dropped === true) setCoordinatorIds(db, outcome.ids)
  return outcome
}

/** 主会话创建时用的预设：复用判断以台账为准，不依赖平台读回（真机会漂移）。 */
export const MAIN_SESSION_PRESET_KEY = 'main_session_preset'

export function getMainSessionPreset(db) {
  return getSetting(db, MAIN_SESSION_PRESET_KEY)
}

export function setMainSessionPreset(db, presetId) {
  return setSetting(db, MAIN_SESSION_PRESET_KEY, presetId)
}

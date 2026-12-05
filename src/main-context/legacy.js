// 0.25.0 之前「主会话轮换」留下的 settings 键：只清理、不再读。
import { deleteSetting, getSetting } from '../ledger.js'

/**
 * 0.25.0 之前「主会话轮换」写过的 settings 键（只清理、不再读）。
 * `main_rotation_pending` 是崩溃锚点，**必须**清掉：留着的话，将来回滚到旧版本会按它「补完轮换」
 * 去归档一个毫不相干的会话。
 */
export const LEGACY_ROTATION_KEYS = Object.freeze([
  'main_session_created_at',
  'main_rotation_at',
  'main_rotation_last',
  'main_rotation_pending',
  'main_rotation_checked_at',
])

/** 清掉 0.25.0 之前轮换留下的 settings 键（一次性）。单个失败不影响其它；有删除才写一条审计。 */
export function cleanupLegacyRotation({ db, log = () => {} } = {}) {
  const removed = []
  for (const key of LEGACY_ROTATION_KEYS) {
    try {
      if (getSetting(db, key) === undefined) continue
      deleteSetting(db, key)
      removed.push(key)
    } catch { /* 单个键失败：其余继续，下次启动再试 */ }
  }
  if (removed.length > 0) log('main.rotation.legacy-cleaned', { detail: { keys: removed } })
  return removed
}

// 0.25.0 之前「主会话轮换」留下的 settings 键：只清理、不再读。
import type { DatabaseSync } from 'node:sqlite'
import { deleteSetting, getSetting } from '../../../runtime/src/ledger.ts'

/** 审计日志口（装配期注入；缺省静默）。 */
export type LegacyLog = (event: string, fields?: Record<string, unknown>) => void

/** 清理入口的依赖（`db` 缺省时什么也清不了，等同没有历史数据）。 */
export interface CleanupLegacyOptions {
  db?: DatabaseSync
  log?: LegacyLog
}

/**
 * 0.25.0 之前「主会话轮换」写过的 settings 键（只清理、不再读）。
 * `main_rotation_pending` 是崩溃锚点，**必须**清掉：留着的话，将来回滚到旧版本会按它「补完轮换」
 * 去归档一个毫不相干的会话。
 */
const LEGACY_ROTATION_KEYS = Object.freeze([
  'main_session_created_at',
  'main_rotation_at',
  'main_rotation_last',
  'main_rotation_pending',
  'main_rotation_checked_at',
])

/** 清掉 0.25.0 之前轮换留下的 settings 键（一次性）。单个失败不影响其它；有删除才写一条审计。 */
export function cleanupLegacyRotation({ db, log = () => {} }: CleanupLegacyOptions = {}): string[] {
  const removed: string[] = []
  if (db === undefined) return removed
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

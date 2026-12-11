// 主会话上下文观测 + 压力提醒（0.25.0「宿主自压 + 插件只提醒 + 手动 adopt」）：**不代压**。
//
// 分工（改动前先读）：
//   - **压缩**完全归宿主 compaction-basic（`agent/pre-step` 压力 / `agent/request-error` 溢出恢复，
//     阈值 thresholdRatio 默认 0.8，挂在每个 agent 预设的 isolate 组里）。插件**不调用 compactNow、
//     不写宿主阈值、不重试**。
//   - **插件只做两件事**：①观测（压力 / 日志体积 / 压缩次数）②压力达到**插件自己的提醒阈值**
//     （配置键 `contextPressureThreshold`，默认 0.4）时**弹一张问题卡**问用户「要不要换新协调者会话」。
//   - 用户的答案只有三个出口：去新建（插件代建并 adopt）、继续当前会话（抬 band）、稍后再说（静默）。
//
// 实现按职责拆在 src/main-context/*.ts（facts 观测事实 / observer 阈值、判定与提醒面）；
// 本文件保留**对外导出面**与一次性老键清理，调用方 import 路径不变。
import type { DatabaseSync } from 'node:sqlite'
import { deleteSetting, getSetting } from '../../runtime/src/ledger.ts'

export { probeCompaction, readContextPressure } from './main-context/facts.ts'
export {
  ALERT_OPTION_CONTINUE, ALERT_OPTION_CREATE, ALERT_OPTION_LATER, CONTEXT_PRESSURE_THRESHOLD_DEFAULT,
  CONTEXT_PRESSURE_THRESHOLD_MAX, CONTEXT_PRESSURE_THRESHOLD_MIN, DEFERRED_TASK_STATUSES, MAIN_CONTEXT_ALERT_KEY,
  decideAlert, readAlertState, createContextObserver,
} from './main-context/observer.ts'

/** 审计日志口（装配期注入；缺省静默）。 */
export type LegacyLog = (event: string, fields?: Record<string, unknown>) => void

/**
 * 0.25.0 之前「主会话轮换」写过的 settings 键（只清理、不再读）。
 * `main_rotation_pending` 是崩溃锚点，**必须**清掉：留着的话，将来回滚到旧版本会按它「补完轮换」
 * 去归档一个毫不相干的会话。
 */
const LEGACY_ROTATION_KEYS = Object.freeze([
  'main_session_created_at', 'main_rotation_at', 'main_rotation_last', 'main_rotation_pending', 'main_rotation_checked_at',
])

/** 清掉 0.25.0 之前轮换留下的 settings 键（一次性）。单个失败不影响其它；有删除才写一条审计。 */
export function cleanupLegacyRotation({ db, log = () => {} }: { db?: DatabaseSync; log?: LegacyLog } = {}): string[] {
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

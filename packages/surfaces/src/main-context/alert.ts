// 压力提醒：阈值常量 + 去重状态读写 + 判定（`decideAlert` 是纯函数）。
import type { DatabaseSync } from 'node:sqlite'
import { deleteSetting, getSetting, setSetting } from '../../../runtime/src/ledger.ts'
import { statusesWith } from '../../../kernel/src/status-facts.ts'
import { millisOf, parseObject } from './coerce.ts'

/** 压力提醒的去重状态（只存这一条事实，不存判定结论）。 */
export const MAIN_CONTEXT_ALERT_KEY = 'main_context_alert'

/** 提醒阈值默认值 / 区间（与 src/config-fields.js 的字段规格同源，由单测守）。 */
export const CONTEXT_PRESSURE_THRESHOLD_DEFAULT = 0.4
export const CONTEXT_PRESSURE_THRESHOLD_MIN = 0.1
export const CONTEXT_PRESSURE_THRESHOLD_MAX = 0.95

/** band 步长与滞回：0.4 → 0.5 → 0.6 各问一次；回落到 阈值−0.05 才重新武装。 */
const ALERT_BAND_STEP = 0.1
const ALERT_HYSTERESIS = 0.05

/**
 * 「有任务在跑就不要换主会话」的状态集合（t-a79e12d8）。
 *
 * 取自 `status-facts` 的 `active` 能力（与台账 `listTasks({active:true})` 同源），**去掉 `delivered`**：
 * `delivered` 是「已交付待确认」，子会话已经结束、没有回报会再投回主会话，此时换主会话不会丢消息
 * （用户建议口径：delivered 不算「运行中」）。其余 `active` 状态（`waiting_dep` / `pending` /
 * `running` / `waiting_user` / `waiting_auth`）都还会往协调者会话里投递/继续，一律延后提醒。
 */
export const DEFERRED_TASK_STATUSES = Object.freeze(
  statusesWith('active').filter(status => status !== 'delivered'),
)

/** 问题卡三个选项（label 就是答案值，改文案时同步 src/copy.ts 与文档）。 */
export const ALERT_OPTION_CREATE = '新建协调者会话'
export const ALERT_OPTION_CONTINUE = '继续当前会话'
export const ALERT_OPTION_LATER = '稍后再说'

/** 提醒去重状态（settings `main_context_alert` 的一行）。 */
export interface AlertState {
  at: number | null
  ratio: number | null
  band: number | null
  state: string
}

/** 写状态时的输入（缺字段按缺省归一）。 */
export interface AlertWriteValue {
  at?: unknown
  ratio?: unknown
  band?: unknown
  state?: unknown
}

/** 台账任务行的最小形状（只读 `id` / `status`）。 */
export interface AlertTaskRef {
  id?: unknown
  status?: unknown
}

/** 提醒判定输入。 */
export interface DecideAlertOptions {
  ratio?: unknown
  threshold?: unknown
  previous?: AlertState | null
  now?: unknown
  activeTasks?: Array<unknown> | null
}

/**
 * 判定结果。`action`：ask 弹卡 / defer 有任务在跑先不问 / clear 压力回落后清状态 / skip 不动。
 * `taskIds` 只在 `defer` 时有值。
 */
export interface AlertDecision {
  action: 'ask' | 'defer' | 'clear' | 'skip'
  reason: string
  band: number | null
  threshold: number
  at?: number
  taskIds?: string[]
}

/** 读提醒去重状态（缺键/坏值一律 null，按「没提过」处理）。 */
export function readAlertState(db: DatabaseSync): AlertState | null {
  const record = parseObject(getSetting(db, MAIN_CONTEXT_ALERT_KEY))
  if (record === null) return null
  const band = typeof record.band === 'number' && Number.isFinite(record.band) ? record.band : null
  const state = typeof record.state === 'string' ? record.state : 'asked'
  return {
    at: millisOf(record.at),
    ratio: typeof record.ratio === 'number' && Number.isFinite(record.ratio) ? record.ratio : null,
    band,
    state,
  }
}

/** 写提醒状态；传 null 删除（压力回落/已处理时清）。 */
export function writeAlertState(db: DatabaseSync, value: AlertWriteValue | null | undefined): AlertState | null {
  if (value === null || value === undefined) {
    deleteSetting(db, MAIN_CONTEXT_ALERT_KEY)
    return null
  }
  const record: AlertState = {
    at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : Date.now(),
    ratio: typeof value.ratio === 'number' && Number.isFinite(value.ratio) ? value.ratio : null,
    band: typeof value.band === 'number' && Number.isFinite(value.band) ? value.band : null,
    state: typeof value.state === 'string' ? value.state : 'asked',
  }
  setSetting(db, MAIN_CONTEXT_ALERT_KEY, JSON.stringify(record))
  return record
}

/** 该行是不是「还在跑」的任务（字符串 id 也认）。 */
const isDeferredTask = (task: unknown): boolean => {
  if (task === null || task === undefined || typeof task !== 'object') return false
  const status = (task as AlertTaskRef).status
  return DEFERRED_TASK_STATUSES.some(deferred => deferred === status)
}

/**
 * 判定这次要不要弹问题卡（纯函数）。
 *
 * - 压力未知 / 低于阈值 → 不弹；低于 `阈值 − 滞回` 且此前有 alert → 清 alert（重新武装）；
 * - 同一 band 只问一次；`declined`（继续当前会话）在本 band 内不再问，下一 band 会再问；
 * - `snoozed`（稍后再说）在本段压力内不再问，直到压力回落后重新武装；
 * - `failed`（代建/切指针失败）把 band 降到上一档记录，下一次打开允许重试。
 * - **有非终态任务 → `defer`**（t-a79e12d8）：本该 `ask` 时若 `activeTasks` 里还有
 *   `DEFERRED_TASK_STATUSES` 的任务，返回 `{action:'defer', reason:'tasks-active', taskIds}`。
 *   这是「不弹、不占 band」：调用方只记审计，**不写 `main_context_alert`**，所以任务收尾后的
 *   下一次打开还会问（同一 band 也问）。`activeTasks` 收台账行（`{id,status}`）或 id 字符串。
 */
export function decideAlert({
  ratio,
  threshold,
  previous,
  now,
  activeTasks,
}: DecideAlertOptions = {}): AlertDecision {
  const limit = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : CONTEXT_PRESSURE_THRESHOLD_DEFAULT
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const busy = (Array.isArray(activeTasks) ? activeTasks : [])
    .filter(task => typeof task === 'string' ? task !== '' : isDeferredTask(task))
    .map(task => (typeof task === 'string' ? task : (task as AlertTaskRef).id))
    .filter((id): id is string => typeof id === 'string' && id !== '')
  // 所有「问」的出口都先过这道闸：有在跑的任务就改成延后（不占 band、不写 asked）。
  const ask = (reason: string, band: number): AlertDecision => (busy.length > 0
    ? { action: 'defer', reason: 'tasks-active', band, threshold: limit, at, taskIds: busy }
    : { action: 'ask', reason, band, threshold: limit, at })
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
    return { action: 'skip', reason: 'pressure-unknown', band: null, threshold: limit }
  }
  if (ratio < limit - ALERT_HYSTERESIS) {
    return previous === null || previous === undefined
      ? { action: 'skip', reason: 'below-threshold', band: null, threshold: limit }
      : { action: 'clear', reason: 'pressure-dropped', band: null, threshold: limit }
  }
  if (ratio < limit) return { action: 'skip', reason: 'below-threshold', band: null, threshold: limit }
  const band = Math.floor(ratio / ALERT_BAND_STEP)
  if (previous === null || previous === undefined) return ask('raised', band)
  if (previous.state === 'snoozed') return { action: 'skip', reason: 'snoozed', band, threshold: limit }
  if (previous.band === null || band > previous.band) return ask('next-band', band)
  return { action: 'skip', reason: 'already-asked', band, threshold: limit }
}

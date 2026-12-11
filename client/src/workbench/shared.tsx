/**
 * 工作台共用的小工具：拖拽载荷类型、看板空列文案、本地时间输入互转、完成率、状态 tone / 状态徽标。
 */
import { pad } from '../../../packages/kernel/src/util.ts'
import { STATUS_LABEL, STATUS_TONE } from '../constants.ts'
import { Badge } from '../ui.tsx'
import { labelOf, toneOf } from '../views/labels.ts'

/** 拖拽载荷类型（只在本页/本面板内流转，不写剪贴板；不含 orch- 前缀，免得被样式自检当成 class）。 */
export const DND_TYPE = 'application/x-dsh-task'

/** 看板空列的一句人话（原来只画一个「—」，不说这列为什么空）。 */
export const BOARD_EMPTY: Readonly<Record<string, string>> = {
  queue: '没有等前置或待派发的任务',
  running: '没有在跑的任务',
  delivered: '没有等你确认的交付',
  asking: '没有等你决定的事',
  done: '还没有完成的任务',
  failed: '没有失败或取消的任务',
}

/** ms → `<input type="datetime-local">` 的本地值。 */
export function toLocalInput(ms: unknown) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** `<input type="datetime-local">` 的本地值 → ms（非法返回 null）。 */
export function fromLocalInput(value: unknown) {
  const raw = String(value ?? '').trim()
  if (raw === '') return null
  const ms = new Date(raw).getTime()
  return Number.isFinite(ms) ? ms : null
}

export const percent = (done: number, total: number) => (total > 0 ? Math.round((done / total) * 100) : 0)

/**
 * 状态 → 语义 tone（工作台各页共用一处口径）。
 *
 * 口径与面板徽标统一：直接查 `STATUS_TONE` 这张表（表里没有的走 muted），不再各写一条三元链——
 * 旧的私有链把 `waiting_dep` 判成 muted、`missing` 判成 muted，与 `constants.js` 的表不一致。
 */
export const statusTone = (status: unknown) => toneOf(STATUS_TONE, status)

/**
 * 状态徽标：文案走 `labelOf(STATUS_LABEL, …)`、tone 走 `statusTone`，并补上 `title` 提示
 * （与 `views/primitives.js` 的 statusBadge 逐项同款：文案、tone、tooltip 三者都同源）。
 */
export const statusBadge = (status: unknown) => (
  <Badge tone={statusTone(status)} title={labelOf(STATUS_LABEL, status)}>
    {labelOf(STATUS_LABEL, status)}
  </Badge>
)

/** 复盘页的耗时口径：分钟 / 小时 / 天，非法或非正数给「—」。 */
export const durationLabel = (ms: unknown) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  const minutes = Math.round(ms / 60000)
  if (minutes < 60) return `${minutes} 分钟`
  return minutes < 1440 ? `${(minutes / 60).toFixed(1)} 小时` : `${(minutes / 1440).toFixed(1)} 天`
}

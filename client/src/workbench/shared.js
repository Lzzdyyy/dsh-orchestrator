/**
 * 工作台共用的小工具（从 client/src/workbench.js 拆出）：拖拽载荷类型、看板空列文案、
 * 本地时间输入互转、完成率、状态 tone / 状态徽标。
 */
import { pad } from '../../../src/util.js'

/** 拖拽载荷类型（只在本页/本面板内流转，不写剪贴板；不含 orch- 前缀，免得被样式自检当成 class）。 */
export const DND_TYPE = 'application/x-dsh-task'

/** 看板空列的一句人话（原来只画一个「—」，不说这列为什么空）。 */
export const BOARD_EMPTY = {
  queue: '没有等前置或待派发的任务',
  running: '没有在跑的任务',
  delivered: '没有等你确认的交付',
  asking: '没有等你决定的事',
  done: '还没有完成的任务',
  failed: '没有失败或取消的任务',
}

/** ms → `<input type="datetime-local">` 的本地值。 */
export function toLocalInput(ms) {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** `<input type="datetime-local">` 的本地值 → ms（非法返回 null）。 */
export function fromLocalInput(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return null
  const ms = new Date(raw).getTime()
  return Number.isFinite(ms) ? ms : null
}

export const percent = (done, total) => (total > 0 ? Math.round((done / total) * 100) : 0)

/** 状态 → 语义 tone（工作台各页共用一处口径）。 */
export const statusTone = status => (status === 'done' ? 'good'
  : status === 'failed' || status === 'orphaned' ? 'bad'
    : status === 'running' ? 'info'
      : status === 'delivered' || status === 'waiting_user' || status === 'waiting_auth' ? 'warn' : 'muted')

/** 状态徽标：文案走 STATUS_LABEL，tone 走 statusTone（Badge 由 createWorkbench 注入）。 */
export const createStatusBadge = ({ h, Badge, STATUS_LABEL }) => status => (
  <Badge tone={statusTone(status)}>{STATUS_LABEL[status] || status || '未知'}</Badge>
)

/** 复盘页的耗时口径：分钟 / 小时 / 天，非法或非正数给「—」。 */
export const durationLabel = ms => {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const minutes = Math.round(ms / 60000)
  if (minutes < 60) return `${minutes} 分钟`
  return minutes < 1440 ? `${(minutes / 60).toFixed(1)} 小时` : `${(minutes / 1440).toFixed(1)} 天`
}

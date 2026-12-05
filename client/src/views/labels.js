// 面板标签/语义色单源（从 client/src/views.js 拆出）：表里没有就退化原始值，空值兜底成 fallback。

/** 标签兜底：替掉各处 `X_LABEL[v] || v || '未知'`。 */
export const labelOf = (table, value, fallback = '未知') => (
  value === null || value === undefined || value === '' ? fallback : (table[value] ?? value)
)

/** 语义色单源：契约/口径表里没有的 tone 一律走 muted，不猜。 */
export const toneOf = (table, value, fallback = 'muted') => (
  value !== null && value !== undefined && Object.hasOwn(table, value) ? table[value] : fallback
)

/** 官方 Team 板状态 → 徽标 tone（只读展示用；插件不改官方状态）。 */
export const BOARD_TONE = { completed: 'good', in_progress: 'info', pending: 'muted', deleted: 'muted' }

// 交接「确认方式」文案：与 src/handoff.js 的 acceptedByLabel 同源（客户端不能 import 服务端模块，
// 改一处要改两处）；快照里的 handoff 自带 acceptedByLabel，详情里的只有 acceptedBy。
export const ACCEPTED_BY_LABEL = { coordinator: '协调者确认', panel: '面板确认', timeout: '超时自动完成', chain: '链式自动放行' }

/** 主区「官方 Team（只读）」折叠区的状态键（与抽屉区块共用 collapsedSections）。 */
export const BOARD_SECTION = 'board'

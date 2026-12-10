// 面板标签/语义色单源（从 client/src/views.js 拆出）：表里没有就退化原始值，空值兜底成 fallback。

/**
 * 标签兜底：替掉各处 `X_LABEL[v] || v || '未知'`（面板徽标 / 抽屉键值 / 工作台徽标共用这一处口径）。
 *
 * 两个坑都堵在这里（改一处即全量生效，别处不再各写一遍）：
 *   - 裸下标 `table[value]` 会命中原型链：`'constructor'` / `'toString'` 取回一个**函数**，
 *     当 React 子节点渲染直接抛错。改用 `Object.hasOwn` 判定（与 toneOf / chipTooltipOf 同款）。
 *   - 假值（`null` / `undefined` / `''` / `0` / `-0` / `NaN` / `false`）一律走 fallback：标签既当子节点
 *     又当 `title`，原样返回 `false` 会渲染成**空徽标且没有提示**，返回 `0` / `NaN` 则是一个没人看得懂的
 *     假状态——都比「未知」更糟。未知的真值（`'weird-status'`）仍原样返回：比「未知」有信息量。
 */
export const labelOf = (table: Record<string, string>, value: unknown, fallback = '未知'): string => {
  if (!value) return fallback
  return Object.hasOwn(table, String(value)) ? (table[String(value)] ?? String(value)) : String(value)
}

/** 语义色单源：契约/口径表里没有的 tone 一律走 muted，不猜。 */
export const toneOf = (table: Record<string, string>, value: unknown, fallback = 'muted'): string => (
  value !== null && value !== undefined && Object.hasOwn(table, String(value)) ? (table[String(value)] ?? fallback) : fallback
)

/** 官方 Team 板状态 → 徽标 tone（只读展示用；插件不改官方状态）。 */
export const BOARD_TONE = { completed: 'good', in_progress: 'info', pending: 'muted', deleted: 'muted' }

// 交接「确认方式」文案：与 src/handoff.js 的 acceptedByLabel 同源（客户端不能 import 服务端模块，
// 改一处要改两处）；快照里的 handoff 自带 acceptedByLabel，详情里的只有 acceptedBy。
export const ACCEPTED_BY_LABEL = { coordinator: '协调者确认', panel: '面板确认', timeout: '超时自动完成', chain: '链式自动放行' }

/** 主区「官方 Team（只读）」折叠区的状态键（与抽屉区块共用 collapsedSections）。 */
export const BOARD_SECTION = 'board'

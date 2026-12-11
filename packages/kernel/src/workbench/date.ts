// 工作台跨端共用的日期纯函数：服务端（src/workbench/*）与面板（client/src/logic.js）读同一份口径，
// 两端不再各写一份（客户端的 `dateKeyOf` 与服务端的 `dayKeyOf` 原本逐字同构）。
//
// 只收口**逐字同构**的那一条：`nextPlanned`（读 `planned_at`）与 `nextPlannedTask`（读 `plannedAt`）
// 字段名不同，合到一处要加取值适配层——实测那层比 7 行重复还贵（面板产物 +41 B，而体积预算只剩几十字节），
// 所以两端各自保留，判据仍由各自模块的注释锁住。
import { pad } from '../util.ts'

/** 本地日键 `YYYY-MM-DD`（日历格与「今日」判定都用它，跨时区不漂）。 */
export function dayKeyOf(ms: unknown): string {
  const date = new Date(typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now())
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

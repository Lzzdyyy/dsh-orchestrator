/**
 * 工作台 v1（P11）门面：页面组件按职责拆到 `client/src/workbench/**`
 * （nav / overview / groups / task-card / graph / dock / group-page / schedule / automations / review）。
 *
 * 边界（设计稿 §3，实施时不得放宽）：
 * - 只渲染数据与派发回调，**自己不发请求**（数据在 views/tasks-panel.js 里统一拉，便于一处节流）；
 * - dock **只读**：没有输入框、没有发送按钮，也没有「批准计划」入口——计划批准与追加消息只能走协调者；
 * - 看板列只承载筛选，**不支持拖拽改状态**（状态机是插件的核心，人只能通过既有面板动作改）；
 * - 排期拖拽只写 `planned_at`（L1），与自动化（L2）互不推导；键盘/触屏走 `PlanControl`（非拖拽路径）。
 *
 * 组件本身就是函数：React 由宿主平台模块表提供（构建里 react 是 external），这里只做再导出。
 */
export { AutomationsPage } from './workbench/automations.tsx'
export { Dock } from './workbench/dock.tsx'
export { GraphView } from './workbench/graph.tsx'
export { GroupPage } from './workbench/group-page.tsx'
export { GroupCard, GroupsPage } from './workbench/groups.tsx'
export { PageNav } from './workbench/nav.tsx'
export { OverviewPage } from './workbench/overview.tsx'
export { ReviewPage } from './workbench/review.tsx'
export { SchedulePage } from './workbench/schedule.tsx'
export { DND_TYPE, fromLocalInput, statusBadge, statusTone, toLocalInput } from './workbench/shared.tsx'
export { PlanControl, TaskCard } from './workbench/task-card.tsx'

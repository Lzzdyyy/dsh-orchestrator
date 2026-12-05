/**
 * 工作台 v1（P11）门面：只做装配——页面组件按职责拆到 `client/src/workbench/**`
 * （nav / overview / groups / task-card / graph / dock / group-page / schedule / automations / review）。
 *
 * 边界（设计稿 §3，实施时不得放宽）：
 * - 只渲染数据与派发回调，**自己不发请求**（数据在 views/tasks-panel.js 里统一拉，便于一处节流）；
 * - dock **只读**：没有输入框、没有发送按钮，也没有「批准计划」入口——计划批准与追加消息只能走协调者；
 * - 看板列只承载筛选，**不支持拖拽改状态**（状态机是插件的核心，人只能通过既有面板动作改）；
 * - 排期拖拽只写 `planned_at`（L1），与自动化（L2）互不推导；键盘/触屏走 `PlanControl`（非拖拽路径）。
 *
 * 组件都是工厂里定义的闭包（与 views.js 同一套 React 注入，源码不 import react）。
 */
import { createAutomationsPage } from './workbench/automations.js'
import { createDock } from './workbench/dock.js'
import { createGraphView } from './workbench/graph.js'
import { createGroupPage } from './workbench/group-page.js'
import { createGroupsPage } from './workbench/groups.js'
import { createNav } from './workbench/nav.js'
import { createOverviewPage } from './workbench/overview.js'
import { createReviewPage } from './workbench/review.js'
import { createSchedulePage } from './workbench/schedule.js'
import { createStatusBadge } from './workbench/shared.js'
import { createTaskCardModule } from './workbench/task-card.js'

export { DND_TYPE, fromLocalInput, toLocalInput } from './workbench/shared.js'

export function createWorkbench(deps) {
  const { Badge, STATUS_LABEL } = deps
  const ctx = { ...deps, statusBadge: createStatusBadge({ h: deps.h, Badge, STATUS_LABEL }) }
  const { TaskCard } = createTaskCardModule(ctx)
  return {
    PageNav: createNav(ctx),
    OverviewPage: createOverviewPage(ctx),
    GroupsPage: createGroupsPage(ctx).GroupsPage,
    GroupPage: createGroupPage({ ...ctx, TaskCard, GraphView: createGraphView(ctx) }),
    SchedulePage: createSchedulePage(ctx),
    AutomationsPage: createAutomationsPage(ctx),
    ReviewPage: createReviewPage(ctx),
    Dock: createDock(ctx),
  }
}

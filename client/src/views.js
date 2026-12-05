/**
 * 面板视图门面（P7 / T7.2 迁入）：只做装配——把确认弹层 / 共用片段 / 面板外圈入口 / 三段式任务面板
 * 四块按职责拆到 `client/src/views/**`（confirm-dialog / primitives / launcher / tasks-panel）。
 *
 * 依赖（React/h、常量、纯逻辑、API、展示组件）全部由 client.js 在 factory 里一次性注入，
 * 本模块不直接 import react，也不读全局 window。
 */
import { CONFIRM_COPY } from './views/confirm-copy.js'
import { createConfirmDialog } from './views/confirm-dialog.js'
import { createLauncher } from './views/launcher.js'
import { createPrimitives } from './views/primitives.js'
import { createTasksPanel } from './views/tasks-panel.js'

export function createViews(deps) {
  const { React, h, Icon, Badge, Chip, EmptyState, Banner, SkeletonList, STATUS_LABEL, createWorkbench } = deps
  const ConfirmDialog = createConfirmDialog({ React, h })
  // 工作台页面组件（只吃 props，自己不发请求；数据与节流在 views/tasks-panel.js 里统一管）。
  const Wb = createWorkbench({ React, h, Icon, Badge, Chip, EmptyState, Banner, SkeletonList, ConfirmDialog, confirmCopy: CONFIRM_COPY, STATUS_LABEL })
  const primitives = createPrimitives({
    h, Badge, Chip,
    TONE_COLOR: deps.TONE_COLOR, STATUS_LABEL, STATUS_TONE: deps.STATUS_TONE,
    refSegmentsOf: deps.refSegmentsOf, monthGrid: deps.monthGrid,
  })
  const launcher = createLauncher({
    React, h, Icon, Banner, TONE_COLOR: deps.TONE_COLOR,
    selectTaskChips: deps.selectTaskChips, chipViewOf: deps.chipViewOf, chipTooltipOf: deps.chipTooltipOf,
    chipVisibleTitle: deps.chipVisibleTitle, chipOpenTargetOf: deps.chipOpenTargetOf, isLatestTurn: deps.isLatestTurn,
    mostActiveCoordinatorOf: deps.mostActiveCoordinatorOf,
  })
  const TasksPanel = createTasksPanel({ ...deps, Wb, ConfirmDialog, ...primitives })
  return {
    HeaderButton: launcher.HeaderButton,
    LauncherIcon: launcher.LauncherIcon,
    LauncherPanel: launcher.LauncherPanel,
    TasksPanel,
    TaskChipRow: launcher.TaskChipRow,
  }
}

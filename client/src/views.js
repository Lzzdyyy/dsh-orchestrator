/**
 * 面板视图门面（P7 / T7.2 迁入）：确认弹层 / 共用片段 / 面板外圈入口 / 三段式任务面板
 * 按职责拆到 `client/src/views/**`（confirm-dialog / primitives / launcher / tasks-panel）。
 *
 * 这里只做再导出：组件本身就是函数，React 由宿主平台模块表提供（构建里 react 是 external），
 * 常量 / 纯逻辑 / API 由各模块直接 import，不再由 client.js 用工厂参数透传。
 */
export { CONFIRM_COPY } from './views/confirm-copy.js'
export { ConfirmDialog } from './views/confirm-dialog.js'
export { ACCEPTED_BY_LABEL, BOARD_SECTION, BOARD_TONE, labelOf, toneOf } from './views/labels.js'
export { AdoptButton, HeaderButton, LauncherIcon, LauncherPanel, TaskChipRow } from './views/launcher.js'
export { DotRow, KvRows, PLAN_OPEN_BADGE, RefText, monthGridRange, planOpen, statusBadge } from './views/primitives.js'
export { TasksPanel } from './views/tasks-panel.js'

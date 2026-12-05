/** 工作台投影的硬上限（防止一个大组/一个长窗口把面板拖死）。 */
export const WORKBENCH_LIMITS = Object.freeze({
  groups: 200,
  groupTasks: 300,
  groupArtifacts: 200,
  calendarWindowDays: 62,
  calendarNext: 5,
  // 复盘页（P11 阶段 3）：窗口上限与三个投影的条数上限（面板只画数字卡 + 条 + 排行表）。
  reviewWindowDays: 62,
  reviewGroups: 10,
  reviewReasons: 5,
  reviewArtifacts: 8,
  // 关系图（未发布）：一层组外前置的条数上限（跨组多跳不展开）。
  graphExternalDeps: 60,
})

/** 自动化标题 / 话术的长度上限（标题跟宿主 `title ≤ 120` 对齐）。 */
export const AUTOMATION_TITLE_MAX = 120
export const AUTOMATION_PROMPT_MAX = 2000

export const DAY_MS = 24 * 60 * 60 * 1000
export const PLAN_WINDOW_MS = 366 * DAY_MS * 2

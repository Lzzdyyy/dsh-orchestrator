/**
 * 面板动作包的类型：根组件（tasks-panel.tsx）把宿主 props 闭包成 actions，按组件嵌套下发。
 *
 * 视图只声明自己要哪几个动作；这里集中一次声明，避免每个文件各写一份结构类型。
 */
export interface PanelActions {
  refresh: () => Promise<unknown>
  open: (id: unknown) => void
  handleOpenMain: () => Promise<unknown>
  leaveCoordinator: () => Promise<unknown>
  openSchedules?: (() => unknown) | null
  openGroup: (id: string) => void
  openDetail: (id: unknown) => Promise<unknown>
  closeDetail: () => void
  copyPath: (path: unknown) => Promise<unknown>
  previewInSidebar: (taskId: string, path: string, inlineFallback?: boolean) => Promise<unknown>
  runPanel: (endpoint: string, id: string | null, extra?: Record<string, unknown>) => Promise<unknown>
  loadArtifacts: (signal?: AbortSignal) => unknown
  loadGroups: (signal?: AbortSignal) => unknown
  loadGroup: (id: string | null, signal?: AbortSignal) => unknown
  loadCalendar: (anchor: number, signal?: AbortSignal) => unknown
  loadAutomations: (signal?: AbortSignal) => unknown
  loadReview: (days: number, signal?: AbortSignal) => unknown
  renameGroup: (id: string, name: string) => unknown
  setGroupArchived: (id: string, archived: boolean) => unknown
  planTask: (taskId: string, plannedAt: number | null) => unknown
  createAutomationEntry: () => Promise<unknown>
  switchAutomation: (id: string, active: boolean) => unknown
  removeAutomation: (id: string) => unknown
  sessionIdNow: () => unknown
  dropCoordinator?: (sessionId: string) => Promise<unknown>
}

/** 任务卡 / 抽屉渲染时要用的动作子集（ListView 现算现传）。 */
export interface TaskViewActions {
  expanded: string[]
  detailTaskId: string | null
  runPanel: PanelActions['runPanel']
  open: PanelActions['open']
  openDetail: PanelActions['openDetail']
  previewInSidebar: PanelActions['previewInSidebar']
}

/** 宿主注入给根面板的 props（平台槽位 / 客户端 API）。 */
export interface TasksPanelProps {
  openSession: (sessionId: string) => unknown
  openArtifactPreview: (path: string) => { ok?: boolean; reason?: string; message?: string }
  focus?: unknown
  notice?: unknown
  prefillDraft?: (sessionId: string, text: string) => unknown
  openSchedules?: (() => unknown) | null
  readSessionId?: () => unknown
  readPanelSource?: () => unknown
  dropCoordinator?: (sessionId: string) => Promise<unknown>
}

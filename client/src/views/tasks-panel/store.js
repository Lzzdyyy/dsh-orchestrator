/**
 * 面板状态单源（zustand）。
 *
 * 为什么不用一堆 useState：面板按视图拆成多个组件后，「快照 / 抽屉 / 产物库 / 工作台」这些状态要被
 * 顶部栏、列表、抽屉、确认弹层同时读到；逐层透传 props 会把拆视图的收益吃光。store 只放**状态**
 * （数据 + UI 开关），动作函数仍由根组件按宿主注入的 props 闭包，再按组件嵌套传给各视图。
 *
 * 单例 + 跨卸载保留：产物预览会 `selectPanel(null)` 卸载面板再回来，状态留着就不会闪骨架屏；
 * 页面与选中组仍照旧写 sessionStorage（整页刷新后恢复）。
 *
 * `react` 在构建里是 external（宿主平台模块表提供），所以直接用 zustand 的 React 入口：
 * 产物里的 `require("react")` 落在 `__ModuleLoader__` factory 内，与组件用的是同一份 React。
 */
import { create } from 'zustand'
import { WORKBENCH_PAGES, WORKBENCH_STORAGE_KEY } from '../../constants.js'
import { startOfMonth } from '../../logic.js'

/** sessionStorage 里记的「页面 + 选中组」（读不到就当没有）。 */
const readStoredWorkbench = () => {
  try {
    const storage = typeof window === 'undefined' ? null : window.sessionStorage
    const raw = storage === null ? null : storage.getItem(WORKBENCH_STORAGE_KEY)
    const parsed = raw === null ? null : JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export const initialPanelState = () => {
  const stored = readStoredWorkbench()
  return {
    // 快照（轮询/刷新）和动作（打开主会话/打开会话）分开记，避免把动作错误显示成「台账暂不可用」。
    snapshot: null,
    snapshotError: null,
    actionError: null,
    actionNotice: null,
    refreshing: false,
    openingMain: false,
    openedMain: false,
    // 列表：展开的产物行 / 筛选 / 搜索词。
    expanded: [],
    filter: 'all',
    decisionScope: null,
    query: '',
    // 右侧抽屉：detail 是数据；detailError 是抽屉自己的错误态；detailTaskId 让「已点开、正文还在路上」
    // 的抽屉也有标题。加载态**不落库**——由 `detailLoadingOf` 从这三个字段派生（见文件末尾）。
    detail: null,
    detailError: null,
    detailTaskId: null,
    collapsedSections: [],
    // 破坏性动作二次确认：null 或 { kind, taskId }（不再用 window.confirm，样式与宿主一致）。
    // 一个字段而不是四个标志：同一时刻只该有一个弹层，四份状态要各自清空、还可能同时为真。
    confirm: null,
    // 产物库（A4）：数据 / 加载态 / 分组方式 / 行内预览。
    artifactData: null,
    artifactError: null,
    artifactLoading: false,
    artifactGroup: 'project',
    preview: null,
    copyNotice: null,
    // 同一 (动作, 任务) 只允许一个请求在途：值形如 `stop:tk-1`。
    busy: null,
    focusNotice: null,
    // 工作台 v1（P11）：页面 + 五份独立数据源（组 / 组详情 / 日历 / 自动化 / 复盘），形状统一 { data, error }。
    page: WORKBENCH_PAGES.some(([key]) => key === stored?.page) ? stored.page : 'overview',
    groupId: typeof stored?.groupId === 'string' ? stored.groupId : null,
    resources: {
      groups: { data: null, error: null },
      group: { data: null, error: null },
      calendar: { data: null, error: null },
      automation: { data: null, error: null },
      review: { data: null, error: null },
    },
    reviewDays: 7,
    monthAnchor: startOfMonth(Date.now()),
    wbBusy: false,
  }
}

/** 面板唯一的 store：zustand 的 bound store，既是 hook 也带 getState / setState / subscribe。 */
export const panelStore = create(initialPanelState)

/** 订阅整个面板状态（面板只有一个实例，整树重渲染可以接受；拆视图省掉的是 props 透传）。 */
export const usePanel = () => panelStore()

/** 与 useState 同名同语义的局部 setter（支持函数式更新）：面板与各视图的调用点零改动。 */
const update = (key, value) => panelStore.setState(current => ({
  [key]: typeof value === 'function' ? value(current[key]) : value,
}))

export const setSnapshot = value => update('snapshot', value)
export const setSnapshotError = value => update('snapshotError', value)
export const setActionError = value => update('actionError', value)
export const setActionNotice = value => update('actionNotice', value)
export const setRefreshing = value => update('refreshing', value)
export const setOpeningMain = value => update('openingMain', value)
export const setOpenedMain = value => update('openedMain', value)
export const setExpanded = value => update('expanded', value)
export const setFilter = value => panelStore.setState({ filter: value, decisionScope: null })
export const setQuery = value => update('query', value)
export const setDetail = value => update('detail', value)
export const setDetailError = value => update('detailError', value)
export const setDetailTaskId = value => update('detailTaskId', value)
export const setCollapsedSections = value => update('collapsedSections', value)
export const setConfirm = value => update('confirm', value)
export const setArtifactData = value => update('artifactData', value)
export const setArtifactError = value => update('artifactError', value)
export const setArtifactLoading = value => update('artifactLoading', value)
export const setArtifactGroup = value => update('artifactGroup', value)
export const setPreview = value => update('preview', value)
export const setCopyNotice = value => update('copyNotice', value)
export const setBusy = value => update('busy', value)
export const setFocusNotice = value => update('focusNotice', value)
export const setPage = value => update('page', value)
export const setGroupId = value => update('groupId', value)
/** 工作台五份数据源之一（`resources[key]`）：支持函数式更新（失败时保留旧 data 只换 error）。 */
export const setResource = (key, value) => update('resources', current => ({
  ...current,
  [key]: typeof value === 'function' ? value(current[key]) : value,
}))
export const setReviewDays = value => update('reviewDays', value)
export const setMonthAnchor = value => update('monthAnchor', value)
export const setWbBusy = value => update('wbBusy', value)

/**
 * 抽屉加载态（派生，不落库）：「点了某个任务、正文还在路上、也没报错」。
 *
 * 三个字段已经足够表达它——`openDetail` 先写 detailTaskId 并清空 detail/detailError，成功写 detail、
 * 失败写 detailError、关抽屉把三者都清掉。单独存一个 `detailLoading` 只会多出四处必须同步的写入点。
 */
export const detailLoadingOf = state => state.detailTaskId !== null
  && state.detail === null
  && state.detailError === null

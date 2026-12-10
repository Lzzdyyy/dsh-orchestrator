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
import { WORKBENCH_PAGES, WORKBENCH_STORAGE_KEY } from '../../constants.ts'
import { startOfMonth } from '../../logic.ts'
import type {
  ArtifactsBody, AutomationsBody, CalendarBody, DetailBody, GroupsBody,
} from '../../api.ts'
import type { GroupDetail, PanelSnapshot, PreviewData, ReviewStats } from '../../types.ts'

/** 一行工作台数据源（成功换 data、失败保留旧 data 只写 error）。 */
export interface ResourceState<T> { data: T | null; error: string | null }

/** 行内预览的加载态（key 用于丢弃迟到的旧响应）。 */
export interface PreviewState { key?: string; loading?: boolean; data: PreviewData | null; error: string | null }

/** 破坏性动作的二次确认（同一时刻只该有一个）。 */
export interface ConfirmState { kind: string; taskId?: string | null }

/** sessionStorage 里记的「页面 + 选中组」（读不到就当没有）。 */
const readStoredWorkbench = (): Record<string, unknown> | null => {
  try {
    const storage = typeof window === 'undefined' ? null : window.sessionStorage
    const raw = storage === null ? null : storage.getItem(WORKBENCH_STORAGE_KEY)
    const parsed: unknown = raw === null ? null : JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** 面板状态（store 的唯一形状；setter 的入参类型从这里派生）。 */
export interface PanelState {
  snapshot: PanelSnapshot | null
  snapshotError: string | null
  actionError: string | null
  actionNotice: string | null
  refreshing: boolean
  openingMain: boolean
  openedMain: boolean
  expanded: string[]
  filter: string
  query: string
  detail: DetailBody | null
  detailError: string | null
  detailTaskId: string | null
  collapsedSections: string[]
  confirm: ConfirmState | null
  artifactData: ArtifactsBody | null
  artifactError: string | null
  artifactLoading: boolean
  artifactGroup: string
  preview: PreviewState | null
  copyNotice: string | null
  busy: string | null
  focusNotice: string | null
  page: string
  groupId: string | null
  resources: {
    groups: ResourceState<GroupsBody>
    group: ResourceState<GroupDetail>
    calendar: ResourceState<CalendarBody>
    automation: ResourceState<AutomationsBody>
    review: ResourceState<ReviewStats>
  }
  reviewDays: number
  monthAnchor: number
  wbBusy: boolean
}

/** 工作台五份数据源的 key。 */
export type ResourceKey = keyof PanelState['resources']
type ResourceValue<K extends ResourceKey> = PanelState['resources'][K]
type ResourceUpdater<K extends ResourceKey> = (current: ResourceValue<K>) => ResourceValue<K>

export const initialPanelState = (): PanelState => {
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
    page: WORKBENCH_PAGES.some(([key]) => key === stored?.page) ? String(stored?.page) : 'overview',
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
export const panelStore = create<PanelState>()(initialPanelState)

/** 订阅整个面板状态（面板只有一个实例，整树重渲染可以接受；拆视图省掉的是 props 透传）。 */
export const usePanel = (): PanelState => panelStore()

type KeyUpdate<K extends keyof PanelState> = PanelState[K] | ((current: PanelState[K]) => PanelState[K])

/** 与 useState 同名同语义的局部 setter（支持函数式更新）：面板与各视图的调用点零改动。 */
const update = <K extends keyof PanelState>(key: K, value: KeyUpdate<K>): void => {
  panelStore.setState(current => ({
    [key]: typeof value === 'function' ? (value as (current: PanelState[K]) => PanelState[K])(current[key]) : value,
  } as Pick<PanelState, K>))
}

export const setSnapshot = (value: KeyUpdate<'snapshot'>) => update('snapshot', value)
export const setSnapshotError = (value: KeyUpdate<'snapshotError'>) => update('snapshotError', value)
export const setActionError = (value: KeyUpdate<'actionError'>) => update('actionError', value)
export const setActionNotice = (value: KeyUpdate<'actionNotice'>) => update('actionNotice', value)
export const setRefreshing = (value: KeyUpdate<'refreshing'>) => update('refreshing', value)
export const setOpeningMain = (value: KeyUpdate<'openingMain'>) => update('openingMain', value)
export const setOpenedMain = (value: KeyUpdate<'openedMain'>) => update('openedMain', value)
export const setExpanded = (value: KeyUpdate<'expanded'>) => update('expanded', value)
export const setFilter = (value: KeyUpdate<'filter'>) => update('filter', value)
export const setQuery = (value: KeyUpdate<'query'>) => update('query', value)
export const setDetail = (value: KeyUpdate<'detail'>) => update('detail', value)
export const setDetailError = (value: KeyUpdate<'detailError'>) => update('detailError', value)
export const setDetailTaskId = (value: KeyUpdate<'detailTaskId'>) => update('detailTaskId', value)
export const setCollapsedSections = (value: KeyUpdate<'collapsedSections'>) => update('collapsedSections', value)
export const setConfirm = (value: KeyUpdate<'confirm'>) => update('confirm', value)
export const setArtifactData = (value: KeyUpdate<'artifactData'>) => update('artifactData', value)
export const setArtifactError = (value: KeyUpdate<'artifactError'>) => update('artifactError', value)
export const setArtifactLoading = (value: KeyUpdate<'artifactLoading'>) => update('artifactLoading', value)
export const setArtifactGroup = (value: KeyUpdate<'artifactGroup'>) => update('artifactGroup', value)
export const setPreview = (value: KeyUpdate<'preview'>) => update('preview', value)
export const setCopyNotice = (value: KeyUpdate<'copyNotice'>) => update('copyNotice', value)
export const setBusy = (value: KeyUpdate<'busy'>) => update('busy', value)
export const setFocusNotice = (value: KeyUpdate<'focusNotice'>) => update('focusNotice', value)
export const setPage = (value: KeyUpdate<'page'>) => update('page', value)
export const setGroupId = (value: KeyUpdate<'groupId'>) => update('groupId', value)
/** 工作台五份数据源之一（`resources[key]`）：支持函数式更新（失败时保留旧 data 只换 error）。 */
export function setResource<K extends ResourceKey>(key: K, value: ResourceValue<K>): void
export function setResource<K extends ResourceKey>(key: K, updater: ResourceUpdater<K>): void
export function setResource<K extends ResourceKey>(key: K, value: ResourceValue<K> | ResourceUpdater<K>): void {
  panelStore.setState(current => {
    const previous = current.resources[key]
    const next = typeof value === 'function'
      ? (value as ResourceUpdater<K>)(previous)
      : value
    return { resources: { ...current.resources, [key]: next } } as Pick<PanelState, 'resources'>
  })
}
/** 数据源成功写入（`data` 精确到 key 的类型；失败时用 setResourceError 保留旧 data）。 */
export const setResourceData = <K extends ResourceKey>(key: K, data: PanelState['resources'][K]['data']): void => {
  panelStore.setState(current => ({
    resources: { ...current.resources, [key]: { data, error: null } },
  } as Pick<PanelState, 'resources'>))
}

/** 数据源失败写入：只换 error，旧 data 留着（页面显示「刷新失败，显示上次结果」）。 */
export const setResourceError = (key: ResourceKey, error: string): void => {
  panelStore.setState(current => ({
    resources: { ...current.resources, [key]: { data: current.resources[key].data, error } },
  } as Pick<PanelState, 'resources'>))
}

export const setReviewDays = (value: KeyUpdate<'reviewDays'>) => update('reviewDays', value)
export const setMonthAnchor = (value: KeyUpdate<'monthAnchor'>) => update('monthAnchor', value)
export const setWbBusy = (value: KeyUpdate<'wbBusy'>) => update('wbBusy', value)

/**
 * 抽屉加载态（派生，不落库）：「点了某个任务、正文还在路上、也没报错」。
 *
 * 三个字段已经足够表达它——`openDetail` 先写 detailTaskId 并清空 detail/detailError，成功写 detail、
 * 失败写 detailError、关抽屉把三者都清掉。单独存一个 `detailLoading` 只会多出四处必须同步的写入点。
 */
export const detailLoadingOf = (state: PanelState): boolean => state.detailTaskId !== null
  && state.detail === null
  && state.detailError === null

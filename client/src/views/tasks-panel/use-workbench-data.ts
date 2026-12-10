/**
 * 工作台数据源（副作用隔离）：组 / 组详情 / 日历 / 自动化 / 复盘五份独立投影。
 *
 * - 与快照的 2s 轮询分开：这些端点 15s 一次（或动作后立即），页面不可见时只续排程、不打请求；
 * - 页面与选中的组记在 sessionStorage：产物预览会 `selectPanel(null)` 卸载面板，回来要复原；
 * - 页码 / 选中组 / 五份 { data, error } 都放在面板 store（跨视图共用），这里只留五个 loader、
 *   定时器与存储写入。
 */
import { errorMessageOf } from '../../error-text.ts'
import { useCallback, useEffect, useMemo } from 'react'
import { readAutomations, readCalendar, readGroup, readGroups, readStats } from '../../api.ts'
import { WORKBENCH_POLL_MS, WORKBENCH_STORAGE_KEY } from '../../constants.ts'
import { monthGridRange } from '../primitives.tsx'
import { setResourceData, setResourceError, usePanel, type PanelState, type ResourceKey } from './store.ts'

export interface WorkbenchLoaders {
  loadGroups: (signal?: AbortSignal) => Promise<unknown>
  loadGroup: (id: string | null | undefined, signal?: AbortSignal) => Promise<unknown> | undefined
  loadCalendar: (anchor: number, signal?: AbortSignal) => Promise<unknown>
  loadAutomations: (signal?: AbortSignal) => Promise<unknown>
  loadReview: (days: number, signal?: AbortSignal) => Promise<unknown>
}

export function useWorkbenchData(): WorkbenchLoaders {
  const storage = useMemo(() => {
    try { return typeof window === 'undefined' ? null : window.sessionStorage } catch { return null }
  }, [])
  // 页码 / 选中组 / 月锚点 / 复盘窗口都在 store（初值由 store.js 读 sessionStorage 与当前时间）。
  const { page, groupId, monthAnchor, reviewDays } = usePanel()

  useEffect(() => {
    try {
      if (storage !== null) storage.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify({ page, groupId }))
    } catch { /* 隐私模式/配额满：记忆失败不影响使用 */ }
  }, [storage, page, groupId])

  // 五份数据源的写入形状完全一样（成功换 data、失败保留旧 data 只写 error、abort 不写），收成一个 loader。
  const load = useCallback(async <K extends ResourceKey>(
    key: K,
    run: (signal?: AbortSignal) => Promise<NonNullable<PanelState['resources'][K]['data']>>,
    signal?: AbortSignal,
  ): Promise<void> => {
    try {
      const data = await run(signal)
      setResourceData(key, data)
    } catch (failure) {
      if (signal === undefined || !signal.aborted) {
        setResourceError(key, errorMessageOf(failure))
      }
    }
  }, [])
  const loadGroups = useCallback((signal?: AbortSignal) => load('groups', readGroups, signal), [load])
  const loadGroup = useCallback((id: string | null | undefined, signal?: AbortSignal) => (
    typeof id === 'string' && id !== '' ? load('group', next => readGroup(id, next), signal) : undefined
  ), [load])
  const loadCalendar = useCallback((anchor: number, signal?: AbortSignal) => {
    const grid = monthGridRange(anchor)
    return load('calendar', next => readCalendar(grid.from, grid.to, next), signal)
  }, [load])
  const loadAutomations = useCallback((signal?: AbortSignal) => load('automation', readAutomations, signal), [load])
  const loadReview = useCallback((days: number, signal?: AbortSignal) => load('review', next => readStats(days, next), signal), [load])

  // 轮询壳：页面不可见时只续排程、不打请求（宿主没有 visibility 事件 API，靠 document 判断）。
  const pollWhileVisible = useCallback((run: () => unknown, intervalMs: number) => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (stopped) return
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      if (!hidden) await run()
      if (!stopped) timer = setTimeout(tick, intervalMs)
    }
    void tick()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  useEffect(() => {
    if (page !== 'groups') return undefined
    const controller = new AbortController()
    const stop = pollWhileVisible(() => loadGroups(controller.signal), WORKBENCH_POLL_MS)
    return () => { stop(); controller.abort() }
  }, [page, loadGroups, pollWhileVisible])

  useEffect(() => {
    if (page !== 'group') return undefined
    const controller = new AbortController()
    const stop = pollWhileVisible(() => loadGroup(groupId, controller.signal), WORKBENCH_POLL_MS)
    return () => { stop(); controller.abort() }
  }, [page, groupId, loadGroup, pollWhileVisible])

  useEffect(() => {
    if (page !== 'schedule') return undefined
    const controller = new AbortController()
    const stop = pollWhileVisible(() => loadCalendar(monthAnchor, controller.signal), WORKBENCH_POLL_MS)
    return () => { stop(); controller.abort() }
  }, [page, monthAnchor, loadCalendar, pollWhileVisible])

  useEffect(() => {
    // 总览要看「下一条自动化」，所以挂载即拉一次；自动化页再按 15s 轮询。
    const controller = new AbortController()
    void loadAutomations(controller.signal)
    if (page !== 'automations') return () => controller.abort()
    const stop = pollWhileVisible(() => loadAutomations(controller.signal), WORKBENCH_POLL_MS)
    return () => { stop(); controller.abort() }
  }, [page, loadAutomations, pollWhileVisible])

  useEffect(() => {
    if (page !== 'review') return undefined
    const controller = new AbortController()
    const stop = pollWhileVisible(() => loadReview(reviewDays, controller.signal), WORKBENCH_POLL_MS)
    return () => { stop(); controller.abort() }
  }, [page, reviewDays, loadReview, pollWhileVisible])

  return {
    loadGroups,
    loadGroup,
    loadCalendar,
    loadAutomations,
    loadReview,
  }
}

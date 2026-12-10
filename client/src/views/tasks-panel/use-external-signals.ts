/**
 * 面板与外部世界的三条通道（副作用隔离）：抽屉 Esc 键、顶部提示订阅、chip 的「打开并定位」请求。
 *
 * 三者都是「组件之外的信号进组件」：DOM 事件监听、外部 store 订阅、一次性 take。
 * 组件体只决定收到信号后做什么（回调），监听/订阅/清理收在这里。
 */
import { useEffect, useRef } from 'react'

/** 外部提示源（createNavNotice 的返回）。 */
interface NoticeSource {
  take?: () => unknown
  subscribe?: (listener: (value: unknown) => void) => () => void
}

/** chip 的「打开并定位」请求源（createFocusRequest 的返回）。 */
interface FocusSource {
  take?: () => unknown
  takeNotice?: () => unknown
  takeContext?: () => unknown
}

/** 请求里 take 到的上下文（view / groupId）。 */
export interface FocusRequestContext { view?: unknown; groupId?: unknown }

/** take 出来的一次性请求（id / 降级原因 / 工作台上下文）。 */
export interface FocusRequest {
  id: unknown
  notice: unknown
  context: unknown
}

const asNotice = (notice: unknown): NoticeSource => (notice !== null && typeof notice === 'object' ? notice as NoticeSource : {})
const asFocus = (focus: unknown): FocusSource => (focus !== null && typeof focus === 'object' ? focus as FocusSource : {})

/** 抽屉打开时按 Esc 关闭（与平台菜单一致的习惯）。 */
export function useEscapeKey(enabled: boolean, onEscape: () => unknown) {
  useEffect(() => {
    if (!enabled) return undefined
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event !== null && typeof event === 'object' && event.key === 'Escape') onEscape()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      try { window.removeEventListener('keydown', onKeyDown) } catch { /* 卸载期清理失败不阻断 */ }
    }
  }, [enabled])
}

/**
 * 顶部提示的外部来源（navNotice）：面板已挂载 → 订阅即时收到；刚被切过来（未挂载）→ 挂载时 take 一次。
 * 两者都落到同一条 banner（onText）。
 */
export function useNoticeSource(notice: unknown, onText: (text: string) => void): void {
  useEffect(() => {
    if (notice === undefined || notice === null) return undefined
    const source = asNotice(notice)
    const pending = typeof source.take === 'function' ? source.take() : null
    if (typeof pending === 'string' && pending !== '') onText(pending)
    if (typeof source.subscribe !== 'function') return undefined
    return source.subscribe(value => {
      if (typeof value === 'string' && value !== '') onText(value)
    })
  }, [notice])
}

/**
 * 关联任务 chip 的「打开并定位」：chip 点击时记下一次任务 id，面板挂载时取走并直接开详情抽屉。
 * 只在挂载时消费一次（take 语义即清空），所以之后用户手动打开面板不会被旧请求弹抽屉。
 */
export function useFocusRequest(focus: unknown, onRequest: (request: FocusRequest) => void): void {
  const consumed = useRef(false)
  useEffect(() => {
    if (consumed.current || focus === undefined || focus === null) return
    const source = asFocus(focus)
    if (typeof source.take !== 'function') return
    consumed.current = true
    onRequest({
      id: source.take(),
      // notice 是降级原因（点了「跳子会话」但宿主不认那个会话 id）：跟着同一次请求显示在抽屉顶部。
      notice: typeof source.takeNotice === 'function' ? source.takeNotice() : null,
      // 工作台 v1：chip 只带任务 id，有 groupId 上下文时直接落到组工作台（而不是总览列表）。
      context: typeof source.takeContext === 'function' ? source.takeContext() : null,
    })
  }, [focus])
}


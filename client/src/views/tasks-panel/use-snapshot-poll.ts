/**
 * 快照轮询（副作用隔离）：正常 2s 一次（POLL_MS），连续失败退避到 30s（POLL_BACKOFF_MS），成功一次就恢复。
 *
 * 面板只提供 `load(signal)`（返回是否成功），定时器与 AbortController 都收在这里——
 * 组件体里只剩「快照是什么」，不再混着「多久打一次请求」。
 */
import { useEffect } from 'react'
import { POLL_BACKOFF_MS, POLL_MS } from '../../constants.ts'

export function useSnapshotPoll(load: (signal: AbortSignal) => Promise<boolean>): void {
  useEffect(() => {
    const controller = new AbortController()
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      const ok = await load(controller.signal)
      if (stopped || controller.signal.aborted) return
      timer = setTimeout(tick, ok ? POLL_MS : POLL_BACKOFF_MS)
    }
    void tick()
    return () => { stopped = true; controller.abort(); clearTimeout(timer) }
  }, [load])
}

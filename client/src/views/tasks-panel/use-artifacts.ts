/**
 * 产物库数据源（副作用隔离）：只在「产物」筛选下拉一次，不跟着 2s 快照轮询重复拉取。
 *
 * 数据 / 错误 / 加载态写进面板 store（artifactData / artifactError / artifactLoading），面板与产物视图
 * 都从 store 读；这里只留请求、取消（AbortController）与「切到产物筛选时拉一次」的副作用。
 */
import { errorMessageOf } from '../../error-text.ts'
import { useCallback, useEffect } from 'react'
import { readArtifacts } from '../../api.ts'
import { setArtifactData, setArtifactError, setArtifactLoading, usePanel } from './store.ts'

export function useArtifacts() {
  const filter = usePanel().filter
  const loadArtifacts = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setArtifactLoading(true)
    try {
      const next = await readArtifacts(200, signal)
      setArtifactData(next)
      setArtifactError(null)
    } catch (failure) {
      if (signal === undefined || !signal.aborted) setArtifactError(errorMessageOf(failure))
    } finally {
      if (signal === undefined || !signal.aborted) setArtifactLoading(false)
    }
  }, [])

  // 切到「产物」筛选时调用 artifacts 端点；不跟着 2s 快照轮询重复拉取。
  useEffect(() => {
    if (filter !== 'artifacts') return undefined
    const controller = new AbortController()
    void loadArtifacts(controller.signal)
    return () => controller.abort()
  }, [filter, loadArtifacts])

  return { loadArtifacts }
}

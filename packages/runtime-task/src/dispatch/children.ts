// 子会话登记簿：派发期登记的沙箱档位、活跃 activation 与投递幂等缓存（按 childId/taskId 收口的小表）。
// 只存状态不做判定：档位怎么用（sandboxModeFor）、什么时候清（forgetChild / 结算 / stop）都在派发层。
import { LooseText } from '../../../runtime-core/src/write/boundary.ts'
import type { ActivationHandle } from './activation.ts'
import type { SpawnMode } from './sandbox.ts'

export function createChildRegistry() {
  const live = new Map<string, ActivationHandle>()
  // 沙箱档位按 childId 记（一个判别键取代四个并列集合）：只读 / 计划 / 完整访问 / 普通。
  // 普通任务必须显式钉 workspace-write：宿主会把父会话的 sandbox/mode 覆盖种进每个子会话，
  // 主会话钉成 read-only 后不清回来，所有普通子任务就跟着只读。
  const modes = new Map<string, SpawnMode>()
  // 投递幂等：attemptKey → messageId。同一逻辑投递（同一 followup 行 / 同一续派）重放时不再 sendMessage。
  const sentCache = new Map<string, string>()
  const SENT_CACHE_LIMIT = 1000
  /** 任务结束时清掉该任务的幂等缓存（attemptKey 形如 `followup:<taskId>:<seq>`，按 taskId 段匹配）。 */
  const clearSentCacheFor = (taskId: unknown): void => {
    const id = LooseText.parse(taskId)
    if (id === '') return
    for (const key of [...sentCache.keys()]) if (key.includes(`:${id}:`)) sentCache.delete(key)
  }
  const trimSentCache = (): void => {
    while (sentCache.size > SENT_CACHE_LIMIT) sentCache.delete(sentCache.keys().next().value ?? '')
  }
  /** 起过又必须收掉的子会话：档位登记 + live 一起清（别攒废弃 UUID）。 */
  const forgetChild = (childId: string): void => {
    modes.delete(childId)
    live.delete(childId)
  }
  return { live, modes, sentCache, clearSentCacheFor, trimSentCache, forgetChild }
}
export type ChildRegistry = ReturnType<typeof createChildRegistry>

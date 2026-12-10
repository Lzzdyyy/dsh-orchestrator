// 子会话登记簿：派发期登记的沙箱档位、活跃 activation 与投递幂等缓存（都是按 childId/taskId 收口的小表）。
// 只存状态不做判定：档位怎么用（sandboxModeFor）、什么时候清（forgetChild / 结算 / stop）都在派发层。
import type { ActivationHandle } from './activation.ts'

/** `createChildRegistry()` 的返回：派发层共享的几张小表 + 清理原语。 */
export interface ChildRegistry {
  /** childId → 本轮 activation（结算时逐条清）。 */
  live: Map<string, ActivationHandle>
  /** 只读子任务：派发时记 childId，agent/created 一到就设沙箱。 */
  readOnlyChildren: Set<string>
  /** per-task 完整访问（access:'full'）：同一机制，模式换成 danger-full-access。 */
  fullAccessChildren: Set<string>
  /** P8 计划任务：派发前登记，agent/created 一到就设 workspace-write + plan mode + guard。 */
  planChildren: Set<string>
  /** 普通任务：显式钉 workspace-write（父会话可能被钉成 read-only）。 */
  defaultChildren: Set<string>
  /** 投递幂等：attemptKey → messageId。 */
  sentCache: Map<string, string>
  /** 任务结束时清掉该任务的幂等缓存（attemptKey 形如 `followup:<taskId>:<seq>`，按 taskId 段匹配）。 */
  clearSentCacheFor: (taskId: unknown) => void
  trimSentCache: () => void
  /** 起过又必须收掉的子会话：登记表 + 本地的只读/计划/完整访问/普通标记一起清（别攒废弃 UUID）。 */
  forgetChild: (childId: string) => void
}

export function createChildRegistry(): ChildRegistry {
  const live = new Map<string, ActivationHandle>()
  // 只读子任务：派发时把 childId 记下来，agent/created 一到就设沙箱（压首回合窗口）。
  const readOnlyChildren = new Set<string>()
  // per-task 完整访问（access:'full'）：同一机制、同一条注入路径，只是模式换成 danger-full-access。
  // 只按 childId 记，绝不写全局默认/父会话，也不从配置或 brief 继承——漏传就什么都没发生。
  const fullAccessChildren = new Set<string>()
  // P8 计划任务：同样在派发前登记，agent/created 一到就设 workspace-write + 置 plan mode + 装 exit_plan_mode guard。
  // 注意：计划阶段的「仓库只读」不是靠 mode，而是靠**不注册 target 可写根**（见 spawn 的 ensureWritableRoot 条件）。
  const planChildren = new Set<string>()
  // C（主会话钉只读）配套：普通任务子会话显式钉 workspace-write。
  // 为什么必须显式写：宿主把**父会话的显式 sandbox/mode 覆盖**按 `source:'delegation'` 种进每个
  // 子会话（@deepseek-ai/dsh-subagent 的 appendDelegatedPolicyOverrides）。主会话钉成 read-only
  // 以后，不清回来就会让所有普通子任务跟着只读、写不了文件。只写我们派出的 childId。
  const defaultChildren = new Set<string>()
  // 投递幂等：attemptKey → messageId。同一逻辑投递（同一 followup 行 / 同一续派）重放时不再 sendMessage。
  const sentCache = new Map<string, string>()
  const SENT_CACHE_LIMIT = 1000
  /** 任务结束时清掉该任务的幂等缓存（attemptKey 形如 `followup:<taskId>:<seq>`，按 taskId 段匹配）。 */
  const clearSentCacheFor = (taskId: unknown): void => {
    if (typeof taskId !== 'string' || taskId === '') return
    const marker = `:${taskId}:`
    for (const key of [...sentCache.keys()]) {
      if (key.includes(marker)) sentCache.delete(key)
    }
  }
  const trimSentCache = (): void => {
    while (sentCache.size > SENT_CACHE_LIMIT) {
      const oldest = sentCache.keys().next().value
      if (oldest === undefined) break
      sentCache.delete(oldest)
    }
  }
  const forgetChild = (childId: string): void => {
    readOnlyChildren.delete(childId)
    fullAccessChildren.delete(childId)
    planChildren.delete(childId)
    defaultChildren.delete(childId)
    live.delete(childId)
  }
  return {
    live,
    readOnlyChildren,
    fullAccessChildren,
    planChildren,
    defaultChildren,
    sentCache,
    clearSentCacheFor,
    trimSentCache,
    forgetChild,
  }
}

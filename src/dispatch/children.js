// 子会话登记簿：派发期登记的沙箱档位、活跃 activation 与投递幂等缓存（都是按 childId/taskId 收口的小表）。
// 只存状态不做判定：档位怎么用（sandboxModeFor）、什么时候清（forgetChild / 结算 / stop）都在派发层。

export function createChildRegistry() {
  const live = new Map()
  // 只读子任务：派发时把 childId 记下来，agent/created 一到就设沙箱（压首回合窗口）。
  const readOnlyChildren = new Set()
  // per-task 完整访问（access:'full'）：同一机制、同一条注入路径，只是模式换成 danger-full-access。
  // 只按 childId 记，绝不写全局默认/父会话，也不从配置或 brief 继承——漏传就什么都没发生。
  const fullAccessChildren = new Set()
  // P8 计划任务：同样在派发前登记，agent/created 一到就设 workspace-write + 置 plan mode + 装 exit_plan_mode guard。
  // 注意：计划阶段的「仓库只读」不是靠 mode，而是靠**不注册 target 可写根**（见 spawn 的 ensureWritableRoot 条件）。
  const planChildren = new Set()
  // C（主会话钉只读）配套：普通任务子会话显式钉 workspace-write。
  // 为什么必须显式写：宿主把**父会话的显式 sandbox/mode 覆盖**按 `source:'delegation'` 种进每个
  // 子会话（@deepseek-ai/dsh-subagent 的 appendDelegatedPolicyOverrides）。主会话钉成 read-only
  // 以后，不清回来就会让所有普通子任务跟着只读、写不了文件。只写我们派出的 childId。
  const defaultChildren = new Set()
  // 投递幂等：attemptKey → messageId。同一逻辑投递（同一 followup 行 / 同一续派）重放时不再 sendMessage。
  const sentCache = new Map()
  const SENT_CACHE_LIMIT = 1000
  /** 任务结束时清掉该任务的幂等缓存（attemptKey 形如 `followup:<taskId>:<seq>`，按 taskId 段匹配）。 */
  const clearSentCacheFor = taskId => {
    if (typeof taskId !== 'string' || taskId === '') return
    const marker = `:${taskId}:`
    for (const key of [...sentCache.keys()]) {
      if (key.includes(marker)) sentCache.delete(key)
    }
  }
  const trimSentCache = () => {
    while (sentCache.size > SENT_CACHE_LIMIT) {
      const oldest = sentCache.keys().next().value
      sentCache.delete(oldest)
    }
  }
  /** 起过又必须收掉的子会话：登记表 + 本地的只读/计划/完整访问/普通标记一起清（别攒废弃 UUID）。 */
  const forgetChild = childId => {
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

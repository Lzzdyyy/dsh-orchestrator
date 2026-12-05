// 协调者（parent）解析：派发/投递/停止要用的 parent agent 按任务自己的 coordinator_session 取。
// 0.36.0（多协调者）：创建者协调者没打开就**直接失败**，不回落主协调者。

/**
 * @param {object} options
 * @param {object} [options.agent] 兜底的当前协调者 agent（`getAgent` 未给时用）
 * @param {() => object | undefined} [options.getAgent]
 * @param {(id: string) => object | undefined} [options.agentById]
 * @param {object | (() => object)} [options.agents] 平台 agents 服务（按 id 取）
 * @param {object} options.subagents 平台 subagents 服务（列子会话用）
 */
export function createParentResolver({ agent, getAgent, agentById, agents, subagents }) {
  const currentAgent = () => getAgent === undefined ? agent : getAgent()
  // 0.36.0（多协调者）：派发的 parent 必须是**任务自己的协调者**（task.coordinator_session）。
  // 之前只有唯一主会话，所以 `getAgent()` 一个就够；现在按 id 取，取不到就是「创建者没打开」。
  const agentOf = id => {
    if (typeof id !== 'string' || id === '') return undefined
    try {
      const found = typeof agentById === 'function' ? agentById(id) : undefined
      if (found !== undefined) return found
    } catch { /* 取不到按离线处理 */ }
    try { return (typeof agents === 'function' ? agents() : agents)?.get?.(id) } catch { return undefined }
  }
  /** 创建者协调者会话没打开：**直接失败**（用户拍板：不回落主协调者派发），文案给可读出路。 */
  const coordinatorOffline = id => {
    const error = new Error(`创建这条任务的协调者会话（${id}）当前没打开：请先在左侧会话列表打开它，或把任务重派给当前协调者。`)
    error.code = 'COORDINATOR_OFFLINE'
    return error
  }
  /**
   * 取派发/投递/停止要用的 parent agent。
   * @param {string} [coordinatorSessionId] 任务台账里的 coordinator_session；缺省回落当前主协调者（兼容旧调用方）
   */
  const requireAgent = coordinatorSessionId => {
    const wanted = typeof coordinatorSessionId === 'string' && coordinatorSessionId !== '' ? coordinatorSessionId : undefined
    if (wanted !== undefined) {
      const found = agentOf(wanted)
      if (found === undefined) throw coordinatorOffline(wanted)
      return found
    }
    const current = currentAgent()
    if (current === undefined) throw new Error('未找到协调者会话：请配置 coordinatorSession（协调者会话 id），并确保该会话已加载')
    return current
  }
  // rc.3 改名 listDescendants ; rc.1 是 listChildren。按服务方法探测，不按版本号猜。
  const listChildren = (parentId, signal) => typeof subagents.listDescendants === 'function'
    ? subagents.listDescendants(parentId, signal)
    : subagents.listChildren(parentId, signal)
  const parentSessionId = coordinatorSessionId => {
    const current = requireAgent(coordinatorSessionId)
    return current.session?.id ?? current.id
  }
  return { requireAgent, parentSessionId, listChildren }
}

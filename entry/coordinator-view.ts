// 协调者名单的运行时视图：台账名单是唯一真源（首位 = 主协调者），agent 在线状态向宿主 agents 注册表现查。
import type { DatabaseSync } from 'node:sqlite'
import { getCoordinatorIds } from '../packages/runtime-core/src/ledger.ts'
import type { CoordinatorStatus } from '../packages/kernel/src/coordinator-set.ts'
import type { ConfigShape } from '../packages/surfaces-host/src/config.ts'
import type { CoordinatorAgent } from './context.ts'

/** 宿主 `agents` 注册表的只读窄口（非对象按「没有服务」降级）。 */
export interface CoordinatorAgents {
  get?: (id: string) => CoordinatorAgent | undefined
}

export interface CoordinatorViewInput {
  db: DatabaseSync
  config: ConfigShape
  agents: () => CoordinatorAgents | undefined
}

export function createCoordinatorView({ db, config, agents }: CoordinatorViewInput) {
  // 0.36.0 多协调者：名单是唯一真源（首位 = 主协调者）。配置 `coordinatorSession` 覆盖成单元素。
  const resolvedCoordinatorIds = (): string[] => getCoordinatorIds(db, config.coordinatorSession)
  const resolvedCoordinatorId = (): string | undefined => resolvedCoordinatorIds()[0]
  const isChildLive = (sessionId: string | null | undefined): boolean =>
    typeof sessionId === 'string' && agents()?.get?.(sessionId) !== undefined
  const resolveCoordinator = (): CoordinatorAgent | undefined => {
    const id = resolvedCoordinatorId()
    return id === undefined ? undefined : agents()?.get?.(id)
  }
  /** 按会话 id 取活着的协调者 agent（0.36.0：通知/派发可能指向名单里的任意一个）。 */
  const coordinatorAgentOf = (id: unknown): CoordinatorAgent | undefined =>
    (typeof id === 'string' && id !== '' ? agents()?.get?.(id) : undefined)
  // status 的两条 live 口径要分清：
  //   - `live`：**主协调者**是否在线（面板「主会话在线/已失效」用它，语义与旧版一致）；
  //   - `anyLive`：名单里**任意**一个在线（task_* 的失效提示用它——副协调者在跑也算可用）。
  const coordinatorStatus = (): CoordinatorStatus => {
    const ids = resolvedCoordinatorIds()
    const registry = agents()
    const liveIds = ids.filter(id => registry?.get?.(id) !== undefined)
    const primary = ids[0]
    const coordinators = ids.map((id, index) => ({ id, primary: index === 0, live: liveIds.includes(id) }))
    const anyLive = liveIds.length > 0
    return primary !== undefined && liveIds.includes(primary)
      ? { live: true, id: primary, ids, anyLive, coordinators }
      : { live: false, id: primary, ids, anyLive, coordinators }
  }
  return { resolvedCoordinatorIds, resolvedCoordinatorId, isChildLive, resolveCoordinator, coordinatorAgentOf, coordinatorStatus }
}

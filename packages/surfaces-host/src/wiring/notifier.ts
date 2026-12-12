// 通知器装配：合并窗口 + 多协调者投递路由（apply() 里 createNotifier 的唯一装配点）。
import type { DatabaseSync } from 'node:sqlite'
import { createNotifier } from '../../../runtime-core/src/notify.ts'
import type { NotifyItem, NotifyRecordEntry, NotifierHandle } from '../../../runtime-core/src/notify.ts'
import { addNotification, getTask } from '../../../runtime-core/src/ledger.ts'
import { injectNotification } from '../../../kernel/src/inject.ts'
import { nonEmptyString } from '../../../kernel/src/util.ts'

const COORDINATOR_INVALID_HINT = '主会话已失效，请从面板「打开主会话」重建。'

/** 装配依赖（index.js 提供的协调者名单与 agent 取用口都是惰性 getter）。 */
export interface NotifierWiringDeps {
  db: DatabaseSync
  logger: { log: (event: string, fields?: Record<string, unknown>) => unknown }
  warnings: (message: string) => void
  resolvedCoordinatorIds: () => string[]
  resolvedCoordinatorId: () => string | undefined
  coordinatorAgentOf: (id: unknown) => unknown
}

/** 装配产物：通知器句柄（队列 / 结算 / 对账 / 看门狗共用）。 */
export type NotifierWiring = NotifierHandle

/**
 * 把 onEvent 的 detail 补上协调者归属（原字段保持展开，非对象按空对象处理）。
 */
const detailWithCoordinator = (fields: Record<string, unknown>, coordinatorId: string | undefined): Record<string, unknown> => {
  const detail = fields.detail
  return {
    ...(detail !== null && typeof detail === 'object' ? detail as Record<string, unknown> : {}),
    coordinatorId: coordinatorId ?? null,
  }
}

/**
 * 建通知器：记录落台账、按任务合并、投给「派它的那个协调者」（离线回落主协调者 + 审计）。
 */
export function wireNotifier({
  db, logger, warnings, resolvedCoordinatorIds, resolvedCoordinatorId, coordinatorAgentOf,
}: NotifierWiringDeps): NotifierWiring {
  // P2-2：合并窗口是 notify.js 里的固定常量（配置键 mergeWindowMs 已删）——5 秒属于 UX 阈值，
  // 不是策略；通知仍按任务合并，只是不再有「现场可调」这一层。
  return createNotifier({
    onWarn: warnings,
    record: (entry: NotifyRecordEntry) => addNotification(db, {
      taskId: entry.taskId,
      level: entry.level,
      status: entry.status,
      // 契约类型是 number，运行时可能是 null（skipped/coalesced 行不写 delivered_at）；
      // 保持原值直接交给 SQLite 绑定，与迁移前行为一致。
      deliveredAt: entry.deliveredAt as number,
      mergedInto: entry.mergedInto as number | null,
      reason: entry.reason,
    }),
    onEvent: (event, fields) => logger.log(event, {
      ...fields,
      detail: detailWithCoordinator(fields, resolvedCoordinatorId()),
    }),
    // 0.36.0（多协调者，用户拍板决策 1）：单任务通知投给**派它的那个协调者**。
    // 这里只按台账给出「任务的协调者」；它是否仍在名单/是否在线由 send 兜（离线回落主协调者 + 审计）。
    targetOf: (item: NotifyItem) => {
      const taskId = item.taskId
      if (typeof taskId !== 'string' || taskId === '') return undefined
      const owner = getTask(db, taskId)?.coordinator_session
      return nonEmptyString(owner)
    },
    send: (text: string, items: NotifyItem[], target: string | undefined): unknown => {
      const ids = resolvedCoordinatorIds()
      if (ids.length === 0) {
        warnings('dsh-orchestrator: 尚未打开主会话，通知已跳过')
        return { skipped: true, reason: '尚未打开主会话，无法投递通知。' }
      }
      const sender = items.map(item => item.sender).find(value => value !== undefined)
      const systemOnly = sender === undefined && items.length > 0 && items.every(item => item.system === true)
      if (sender === undefined && !systemOnly) {
        warnings('dsh-orchestrator: 通知缺少发送方 agent，已跳过投递')
        return { skipped: true, reason: '通知缺少发送方 agent。' }
      }
      // 目标解析：任务的创建者（显式 target）→ 仍在名单且在线就用它；
      // 否则回落主协调者并留一条 `notify.route.fallback` 审计（reason: not-coordinator | not-live）。
      const primary = ids[0]
      const wanted = typeof target === 'string' && target.trim() !== '' ? target.trim() : undefined
      let targetId = wanted !== undefined && ids.includes(wanted) ? wanted : primary
      let fallback: string | null = wanted === undefined ? null : (targetId === wanted ? null : 'not-coordinator')
      let injected = coordinatorAgentOf(targetId)
      if (injected === undefined && targetId !== primary) {
        fallback ??= 'not-live'
        targetId = primary
        injected = coordinatorAgentOf(primary)
      }
      if (fallback !== null) {
        logger.log('notify.route.fallback', {
          detail: {
            wanted: wanted ?? null,
            fallback: targetId,
            reason: fallback,
            taskIds: items.map(item => item.taskId ?? null),
          },
        })
      }
      if (injected === undefined) {
        warnings(`dsh-orchestrator: ${COORDINATOR_INVALID_HINT}`)
        return { skipped: true, reason: COORDINATOR_INVALID_HINT }
      }
      // 直接对协调者会话 steer：与 TeamService 给 lead 投递时内部做的事同构，
      // 但不要求发送方此刻还在 roster，所以 5 秒合并窗口后仍能送达。
      // 注入失败不在这里吞掉：交给 notifier 记 failed + reason，而不是 skipped。
      // 系统通知（例如任务派发失败）没有子会话 sender，用目标协调者自身的 id 作为来源。
      injectNotification(injected, { text, senderId: sender === undefined ? targetId : sender.id })
      return true
    },
  })
}

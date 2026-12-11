// 交接契约 v1（P2-3 / D2）：把「交付 → 确认 / 追问 → 完成」从插件内部状态机提升为
// **可被外部消费的只读契约**：稳定字段 + 版本号 + JSONL 审计事件。
//
// v1 边界（计划 §9 待拍板 4 已批准，别再偷偷长大）：
//   1) 只做「字段 + JSONL 事件」，**不做**进程内订阅 API（回调/事件总线留 v2，取决于宿主事件契约）；
//   2) 字段名与事件名一旦发布就是契约：改语义必须升 `HANDOFF_CONTRACT_VERSION`，不许原地改；
//   3) 四条确认路径（`task_message({action:'close'})` / 面板「确认交付」/ 超时 sweeper /
//      链式自动放行的交付钩子）共用 `closeDelivered`：`accepted_by` / `accepted_at` 与
//      `task.handoff.confirmed` 只在那一处写；
//   4) 事件落 `$DSH_HOME/state/orchestrator/handoff/handoff-YYYY-MM-DD.jsonl`（按天分文件、超 5MB 轮转、
//      保留 30 天），不写仓库；台账 messages 是给面板读的，JSONL 是给 IM/CI/工作流读的。
//
// 为什么单独一个模块：契约字段表、事件名、JSONL 上报三件事必须同源。字段表与事件载荷的**形状真源**是
// 本文件的 zod schema（`HANDOFF_FIELDS` 直接由 shape 键序派生），`docs/ARCHITECTURE.md` 的「契约字段」表
// 由 `scripts/check-docs.ts` 与 `HANDOFF_FIELDS` 逐字对齐（防漂移）。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { countFollowups } from './ledger.ts'
import { createLogger } from '../../kernel/src/log.ts'
import { errorMessage, recordOf } from '../../kernel/src/util.ts'

/** 契约版本号：只增不改语义。读方见到不认识的版本应当忽略而不是猜。 */
export const HANDOFF_CONTRACT_VERSION = 1

/** `acceptedBy` 的取值域（zod 真源）：协调者确认 / 面板确认 / 超时自动完成 / 链式自动放行。 */
const AcceptedBySchema = z.enum(['coordinator', 'panel', 'timeout', 'chain'])
export type AcceptedBy = z.infer<typeof AcceptedBySchema>

export const ACCEPTED_BY = Object.freeze({
  coordinator: 'coordinator',
  panel: 'panel',
  timeout: 'timeout',
  // 链式自动放行（`task_create.chain:'auto'`）：交付时仍有 waiting_dep 下游 → 插件代确认。
  // **不是人的确认**：官方 Team 板不反写（见 src/team-board.js 的 shouldReverseConfirm）。
  chain: 'chain',
} satisfies Record<AcceptedBy, AcceptedBy>)

/** 取值域 → 展示标签（面板与 task_status 共用；不在取值域里的脏值没有标签）。 */
const ACCEPTED_BY_LABEL: Readonly<Record<AcceptedBy, string>> = Object.freeze({
  coordinator: '协调者确认', panel: '面板确认', timeout: '超时自动完成', chain: '链式自动放行',
})

/** 事件名（v1 只有这两个；各发一次，幂等关闭不重复发）。 */
export const HANDOFF_EVENT = Object.freeze({
  delivered: 'task.handoff.delivered',
  confirmed: 'task.handoff.confirmed',
})

// JSONL 落点 `$DSH_HOME/state/orchestrator/handoff/handoff-YYYY-MM-DD.jsonl`；审计事件比运行日志留得久
// （30 天 vs 7 天）：外部订阅方可能一周才拉一次。
const HANDOFF_LOG_SUBDIR = 'handoff'
const HANDOFF_LOG_PREFIX = 'handoff'
const HANDOFF_LOG_KEEP_DAYS = 30
const HANDOFF_LOG_MAX_BYTES = 5 * 1024 * 1024

/**
 * 交接契约对象（zod 真源；键序即文档表顺序）。`rounds` = 派发次数（台账 attempts）+ 交付后追问数；
 * `evidence` = 验收记录 + 产物清单。
 */
const HandoffContractSchema = z.object({
  contract: z.literal(HANDOFF_CONTRACT_VERSION),
  taskId: z.string(),
  sessionId: z.string().nullable(),
  title: z.string(),
  deliveredAt: z.number().nullable(),
  acceptedAt: z.number().nullable(),
  acceptedBy: AcceptedBySchema.nullable(),
  rounds: z.object({ turns: z.number(), followups: z.number() }),
  evidence: z.object({ acceptance: z.unknown(), artifacts: z.array(z.unknown()) }),
  status: z.string(),
  closeReason: z.string().nullable(),
})
export type HandoffContract = z.infer<typeof HandoffContractSchema>
export type HandoffRounds = z.infer<typeof HandoffContractSchema.shape.rounds>
export type HandoffEvidence = z.infer<typeof HandoffContractSchema.shape.evidence>

/** 契约字段（顺序即文档表顺序）。`scripts/check-docs.ts` 断言文档表与这份清单一致。 */
export const HANDOFF_FIELDS = Object.freeze(Object.keys(HandoffContractSchema.shape))

/** 面板 snapshot 的精简版（只下发「谁/何时确认」）。 */
const HandoffSnapshotSchema = z.object({
  contract: z.literal(HANDOFF_CONTRACT_VERSION),
  deliveredAt: z.number().nullable(),
  acceptedAt: z.number().nullable(),
  acceptedBy: AcceptedBySchema.nullable(),
  acceptedByLabel: z.string().nullable(),
  acceptanceOk: z.boolean().nullable(),
})
export type HandoffSnapshot = z.infer<typeof HandoffSnapshotSchema>

/** JSONL 事件载荷（审计契约的一部分：字段缺失/越界在这里就拦下，不靠渲染侧再猜）。 */
const HandoffEventSchema = z.object({
  taskId: z.string(),
  sessionId: z.string().optional(),
  detail: z.object({ contract: z.literal(HANDOFF_CONTRACT_VERSION), handoff: HandoffContractSchema }),
})

/** 交接事件上报器（JSONL）：两个方法都返回写出的契约对象，没交接可写时返回 null。 */
export interface HandoffLog {
  delivered: (task: unknown) => HandoffContract | null
  confirmed: (task: unknown) => HandoffContract | null
}

/** 交接事件 sink（函数端口；两个方法都可缺省）。 */
export type HandoffSink = { delivered?: (task: unknown) => unknown; confirmed?: (task: unknown) => unknown }

/** 交接事件上下文（自带 sink，闭包状态互不可见）。 */
export interface HandoffContext {
  setSink: (next: unknown) => () => void
  delivered: (task: unknown) => unknown
  confirmed: (task: unknown) => unknown
}

// 台账任务行是只读投影：任意对象都接受（`record` 拒 null / 数组 / 标量），字段用下面的字段 schema 归一。
const HandoffTaskSchema = z.record(z.string(), z.unknown())
export type HandoffTaskLike = z.infer<typeof HandoffTaskSchema>
const TextField = z.string().trim().catch('')
const TextOrNull = z.string().nullable().catch(null)
const CloseReasonField = z.string().refine(value => value !== '').nullable().catch(null)
const FiniteOrNull = z.number().finite().nullable().catch(null)
const FollowupsField = z.number().positive().transform(value => Math.trunc(value)).catch(0)
const ArtifactsField = z.array(z.unknown()).catch([])
const AcceptedByField = AcceptedBySchema.nullable().catch(null)

const isoText = (ms: unknown): string => { const at = FiniteOrNull.parse(ms); return at === null ? '未知时间' : new Date(at).toISOString() }

/** 确认方式归一：显式 `by` 优先，其次按关闭原因推断（超时 / 链式自动放行 / 其余算协调者）。 */
export function acceptedByOf(by: unknown, reason: unknown): AcceptedBy {
  const parsed = AcceptedBySchema.safeParse(by)
  return parsed.success ? parsed.data
    : reason === 'timeout' ? ACCEPTED_BY.timeout : reason === 'chain' ? ACCEPTED_BY.chain : ACCEPTED_BY.coordinator
}

export const acceptedByLabel = (acceptedBy: unknown): string | null => {
  const parsed = AcceptedBySchema.safeParse(acceptedBy)
  return parsed.success ? ACCEPTED_BY_LABEL[parsed.data] : null
}

/**
 * 契约对象（纯函数）。**从没交付过的任务没有交接**——返回 null 而不是空壳，
 * 读方据此区分「没有交接」与「交接了但还没确认」（后者 `acceptedBy/acceptedAt` 为 null）。
 * 手工改库/存量行可能只有 accepted_at 没有 delivered_at：边界情况仍按「有交接」处理，不丢确认记录。
 */
export function handoffOf(task: unknown, { followups = 0 }: { followups?: number } = {}): HandoffContract | null {
  const row = HandoffTaskSchema.safeParse(task)
  if (!row.success) return null
  const deliveredAt = FiniteOrNull.parse(row.data.delivered_at)
  const acceptedAt = FiniteOrNull.parse(row.data.accepted_at)
  if (deliveredAt === null && acceptedAt === null) return null
  return HandoffContractSchema.parse({
    contract: HANDOFF_CONTRACT_VERSION,
    taskId: TextField.parse(row.data.id),
    sessionId: TextOrNull.parse(row.data.session_id),
    title: TextField.parse(row.data.title),
    deliveredAt,
    acceptedAt,
    acceptedBy: AcceptedByField.parse(row.data.accepted_by),
    rounds: { turns: FiniteOrNull.parse(row.data.attempts) ?? 0, followups: FollowupsField.parse(followups) },
    // A1 的验收记录原样进契约（面板/台账里同一份，不另抄一套）；没跑过是 null。
    evidence: { acceptance: row.data.acceptance ?? null, artifacts: ArtifactsField.parse(row.data.artifacts) },
    status: TextField.parse(row.data.status),
    closeReason: CloseReasonField.parse(row.data.close_reason),
  })
}

/** 台账任务行 → 契约对象（追问次数按台账现读；读库失败按 0 计，不因为统计字段炸掉渲染）。 */
export function handoffOfTask(db: DatabaseSync, task: unknown): HandoffContract | null {
  let followups = 0
  try { followups = countFollowups(db, recordOf(task)?.id) } catch { followups = 0 }
  return handoffOf(task, { followups })
}

/** 面板 snapshot 的精简版（只下发「谁/何时确认」，证据留在 detail 端点，别让快照变大）。 */
export function handoffSnapshot(task: unknown): HandoffSnapshot | null {
  const handoff = handoffOf(task)
  if (handoff === null) return null
  const acceptance = handoff.evidence.acceptance
  return HandoffSnapshotSchema.parse({
    contract: handoff.contract,
    deliveredAt: handoff.deliveredAt,
    acceptedAt: handoff.acceptedAt,
    acceptedBy: handoff.acceptedBy,
    acceptedByLabel: acceptedByLabel(handoff.acceptedBy),
    acceptanceOk: acceptance === null || acceptance === undefined ? null : recordOf(acceptance)?.ok === true,
  })
}

/** `task_status` 的交接段（两行：谁/何时确认 + 轮次）；没有交接返回空数组。 */
export function handoffStatusLines(handoff: HandoffContract | null | undefined): string[] {
  if (handoff === null || handoff === undefined || typeof handoff !== 'object') return []
  const confirm = handoff.acceptedBy === null || handoff.acceptedAt === null
    ? '未确认（等你或用户确认，或超时自动完成）'
    : `${acceptedByLabel(handoff.acceptedBy) ?? handoff.acceptedBy} ${isoText(handoff.acceptedAt)}`
  return [
    `交接：契约 v${handoff.contract}｜交付 ${isoText(handoff.deliveredAt)}｜确认 ${confirm}`,
    `交接轮次：派发 ${handoff.rounds?.turns ?? 0} 次｜追问 ${handoff.rounds?.followups ?? 0} 次`,
  ]
}

/**
 * JSONL 上报器。`delivered(task)` 在任务进入 delivered 时调（index.js 的迁移观察者），
 * `confirmed(task)` 在 `closeDelivered` 落库成功后调（四条确认路径共用，含链式自动放行）。
 * 失败只 warn、不抛。
 */
export function createHandoffLog({
  db, stateDir, keepDays = HANDOFF_LOG_KEEP_DAYS, maxBytes = HANDOFF_LOG_MAX_BYTES, now = Date.now, onWarn = () => {},
}: {
  db: DatabaseSync, stateDir?: string, keepDays?: number, maxBytes?: number
  now?: () => number, onWarn?: (message: string) => void
}): HandoffLog {
  const logger = typeof stateDir === 'string' && stateDir !== ''
    ? createLogger({ stateDir, subdir: HANDOFF_LOG_SUBDIR, filePrefix: HANDOFF_LOG_PREFIX, keepDays, maxBytes, now, onWarn })
    : null
  const emit = (event: string, task: unknown): HandoffContract | null => {
    const handoff = task === null || task === undefined ? null : handoffOfTask(db, task)
    if (handoff === null) return null
    try {
      const fields = HandoffEventSchema.parse({
        taskId: handoff.taskId,
        sessionId: handoff.sessionId ?? undefined,
        detail: { contract: handoff.contract, handoff },
      })
      logger?.log?.(event, fields)
    } catch (error) {
      try { onWarn(`dsh-orchestrator: 交接事件写入失败：${errorMessage(error)}`) } catch { /* warn 失败不再抛 */ }
    }
    return handoff
  }
  return { delivered: task => emit(HANDOFF_EVENT.delivered, task), confirmed: task => emit(HANDOFF_EVENT.confirmed, task) }
}
export type CreateHandoffLogOptions = Parameters<typeof createHandoffLog>[0]

// 交接事件上下文：每个上下文自带 sink，闭包内的状态互不可见。
// 生产装配仍走模块级 `setHandoffSink`（默认上下文）——`closeDelivered` 有四个调用方，
// 与其给每个调用方都加一个参数（还会漏），不如启动时接一次；测试/多装配场景可各自建上下文隔离。

/**
 * 新建一个交接事件上下文（instance-scoped sink）：sink 缺失 / 没有对应方法 / 抛错都是静默 no-op（返回 null）。
 */
export function createHandoffContext(initialSink: unknown = null): HandoffContext {
  let sink = recordOf(initialSink)
  const emit = (method: 'delivered' | 'confirmed', task: unknown): unknown => {
    const fn = sink?.[method]
    if (typeof fn !== 'function') return null
    try { return (fn as (task: unknown) => unknown)(task) ?? null } catch { return null }
  }
  return {
    /** 接上 JSONL 上报器；返回解绑函数（恢复接上前的 sink）。 */
    setSink(next: unknown) {
      const previous = sink
      const current = recordOf(next)
      sink = current
      return () => { if (sink === current) sink = previous }
    },
    delivered: task => emit('delivered', task),
    confirmed: task => emit('confirmed', task),
  }
}

// 兼容路径：状态在默认上下文实例里（不再是裸的模块级 `let sink`），其它上下文与本上下文互不可见。
const defaultHandoffContext = createHandoffContext()

/** 接上 JSONL 上报器（index.js 启动时调一次）。返回解绑函数（测试/卸载用）。 */
export const setHandoffSink = (next: unknown): (() => void) => defaultHandoffContext.setSink(next)

/** 任务进入 delivered（交付）→ 写 `task.handoff.delivered`。 */
export const emitHandoffDelivered = (task: unknown): unknown => defaultHandoffContext.delivered(task)
/** 任务被确认完成 → 写 `task.handoff.confirmed`（幂等关闭不重复发）。 */
export const emitHandoffConfirmed = (task: unknown): unknown => defaultHandoffContext.confirmed(task)

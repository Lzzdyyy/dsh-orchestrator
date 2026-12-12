// 启动/协调者加载对账（S2）。
// 「沉默中断」兜底：进程重启/崩溃后子会话没有结算事件可消费，台账却还挂着 running。
// 两条判据：
//   ① running 且子代理不 live（进程重启后本来就没有在跑的回合）→ orphaned；
//   ② catalog（子会话目录）里查不到 session_id → orphaned（已丢失，可重建）。
// 口径：
//   - 活跃性对账只认 running；waiting_user/waiting_auth 即使子级不 live 也保持
//     （它们是故意停下的，靠 task_message 冷恢复），只有 catalog 明确查不到才标 orphaned；
//   - waiting_dep 还没有子会话，完全不参与对账，避免「等前置」被误标丢失；
//   - 终态任务不在扫描范围，重复启动天然幂等；
//   - catalog 按**任务自己的协调者**（`coordinator_session`）归属判定：owner 不在名单或那份目录读不到
//     一律「无法判定 → 保持现状」（不能拿别的协调者目录的并集当存在性证据）；
//   - live 的 running 只信活跃性（liveness 已是权威），不再做目录判定——否则会误标 orphaned 或假续跑；
//   - 标记完发一条汇总通知（不是每个任务一条），协调者晚加载时保留待发，加载后补发一次。
// 自动续跑（B，2026-12-05）：注入 `autoResume` 时，「running 但会话不 live」**先冷恢复同一会话一次**
// （与结算的异常结束同一入口 `src/auto-resume.ts`），成功则任务留在 running、不进汇总；预算用尽落
// `waiting_user`（下游保持 waiting_dep、不连坐，也不进 orphaned 汇总）；不适用才走原口径标 orphaned。
// 判定不在这里：`reduce(stateOf(task), { type: 'reconcile', live, known })` 是唯一一份（见 task/lifecycle.ts）。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { getTask, listTasks, transition, type Task } from '../../runtime-core/src/ledger.ts'
import { statusesWith, type TaskStatus } from '../../kernel/src/status-facts.ts'
import { noticeIdentity } from '../../runtime-core/src/notify.ts'
// A8b：会话释放的唯一推导（空 id 不调用释放，异常吞掉）。
import { releaseTaskSession } from './delivered.ts'
// 孤儿是终态：goal / 写占位 / 检出统一按释放计划收口（不再只放可写根）。
import { planRelease, type ResourceTask } from '../../runtime-task/src/task/resources.ts'
import { applyReleasePlan, releasePortsOf } from '../../runtime-task/src/task/commit.ts'
import type { AutoResumeOutcome } from './auto-resume.ts'
import { errorMessage, safeLogOf } from '../../kernel/src/util.ts'
import { reduce, stateOf } from '../../runtime-core/src/task/lifecycle.ts'

// 活跃性对账只认 running：其余状态不是「正在跑却没人」。
// delivered（已交付待确认）刻意不在扫描范围：它的成果已经落库，只等确认/超时，
// 子会话即使重启后不 live 也不该被标 orphaned（超时 sweeper 会把它收成 done）。
// 两份集合都从 status-facts 派生（`liveness` / `catalog` 能力），不再各写一份。
const LIVENESS_STATUSES: ReadonlySet<TaskStatus> = new Set(statusesWith('liveness'))
const SCANNED_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([...statusesWith('liveness'), ...statusesWith('catalog')])

/** 协调者目录里的条目（坏条目当空对象：`String(undefined)` 与旧口径一致）。 */
const CatalogSchema = z.array(z.object({ id: z.unknown().optional() }).catch({})).catch([])
/** 多协调者名单（面板/装配传进来的路由参数）：空串不算 owner；坏元素单独丢弃，不整表作废。 */
const CoordinatorIdsSchema = z.array(z.unknown()).catch([]).transform(items =>
  items.filter((id): id is string => typeof id === 'string' && id !== ''))

/** 对账用到的派发层接口。 */
export interface ReconcileDispatcher {
  catalog: (coordinatorSessionId: string) => Promise<unknown[] | null | undefined>; releaseWritableRoots?: (taskId: string) => unknown
}

/** 对账日志口。 */
export interface ReconcileLogger { log?: (event: string, fields?: Record<string, unknown>) => unknown }

/** 自动续跑钩子的入参（与 auto-resume 的 `autoResume` 对齐）。 */
export interface ReconcileAutoResumeInput { task: Task; stopReason: 'error'; trigger: 'reconcile'; situation: string }

/** 自动续跑钩子的返回（与 auto-resume 的同步结论同型）。 */
export type ReconcileAutoResume = (input: ReconcileAutoResumeInput) => AutoResumeOutcome | undefined

/**
 * 扫描范围：有子会话、且状态可能需要对账的任务。
 * 「已交付待收集」（`delivery_pending`）排除在外：子会话已经 `task_report done`、交付自述已落库，
 * 只差回合末收集与结算——启动补收集会按「已交付」把它结算掉，对账不该抢先标成 orphaned。
 */
const checkable = (task: Task): boolean => {
  const decision = reduce(stateOf(task), { type: 'reconcile' })
  return decision.effect === 'none' && decision.reason !== 'not-checkable'
}
const needsCheck = (task: Task): boolean => SCANNED_STATUSES.has(task.status) && checkable(task)

/** 协调者名单：显式名单优先（多协调者），否则退回单个协调者会话。 */
const ownersOf = (coordinatorSessionId: string | undefined, coordinatorIds: unknown): string[] =>
  Array.isArray(coordinatorIds)
    ? CoordinatorIdsSchema.parse(coordinatorIds)
    : (coordinatorSessionId === undefined ? [] : [coordinatorSessionId])

export interface ReconcileOrphansOptions {
  db: DatabaseSync; dispatcher: ReconcileDispatcher; coordinatorSessionId?: string; coordinatorIds?: unknown
  isLive?: (sessionId: string) => boolean; logger?: ReconcileLogger; onWarn?: (message: string) => void
  autoResume?: ReconcileAutoResume
}

/** 对账结果：跳过（没有可查的任务 / 没有协调者）不带扫描载荷；跑过时给孤儿清单。`summary` 两支都可能挂（补发上一轮待发汇总）。 */
export type ReconcileOrphansResult =
  | { skipped: 'nothing-active' | 'no-coordinator'; summary?: unknown }
  | { count: number; ids: string[]; tasks: Task[]; resumed?: string[]; paused?: string[]; summary?: unknown }

export async function reconcileOrphans({
  db, dispatcher, coordinatorSessionId, coordinatorIds, isLive, logger, onWarn = () => {}, autoResume,
}: ReconcileOrphansOptions): Promise<ReconcileOrphansResult> {
  const active = listTasks(db).filter(needsCheck)
  if (active.length === 0) return { skipped: 'nothing-active' }
  // 0.36.0 多协调者：每个成员各读一份 catalog，按**任务自己的协调者**归属判定——副协调者派出的子会话
  // 不在主协调者的目录里，拿别人的目录当证据会误判（多 owner 并集同样不能当「查不到」的证据）。
  // 兼容旧调用方（只传单个 coordinatorSessionId）。
  const owners = ownersOf(coordinatorSessionId, coordinatorIds)
  if (owners.length === 0) {
    onWarn('dsh-orchestrator: 未绑定协调者会话，跳过子会话可达性对账')
    return { skipped: 'no-coordinator' }
  }

  // owner → 子会话 id 集合；值为 undefined 表示这一份目录读不到（无法判定，不是「查不到」）。
  const catalogs = new Map<string, Set<string> | undefined>()
  let catalogOk = true
  for (const owner of owners) {
    try {
      const entries = await dispatcher.catalog(owner)
      // 非数组（宿主违约）与读不到同义：算「无法判定」，任务保持现状——空集会被误读成「查不到 → orphaned」。
      if (entries != null && !Array.isArray(entries)) throw new TypeError('子会话目录返回的不是数组')
      catalogs.set(owner, new Set(CatalogSchema.parse(entries ?? []).map(entry => String(entry.id))))
    } catch (error) {
      // 单个协调者的目录读不到只降级这一份：它名下的任务保持现状，其余协调者名下的照常判定。
      catalogs.set(owner, undefined)
      catalogOk = false
      onWarn(`dsh-orchestrator: 子会话目录读取失败（协调者 ${owner}），继续按其余协调者对账：${errorMessage(error)}`)
    }
  }
  // 存量行（`coordinator_session` 为空）没有归属可用：保守口径 = 全部 owner 目录可读才算「查不到」。
  const unionKnown = catalogOk
    ? new Set([...catalogs.values()].flatMap(known => known === undefined ? [] : [...known]))
    : undefined
  /** 任务自己那份目录的 id 集合；undefined = 无法判定（owner 不在名单 / 那份目录读不到）。 */
  const knownFor = (task: Task): Set<string> | undefined => {
    const owner = typeof task.coordinator_session === 'string' ? task.coordinator_session.trim() : ''
    return owner === '' ? unionKnown : catalogs.get(owner)
  }
  const candidates = active.flatMap(task => {
    const sessionId = String(task.session_id)
    // live 的 running 只信活跃性：目录滞后 / 没进目录都不该再判一次（会误标 orphaned 或假续跑）。
    const live = LIVENESS_STATUSES.has(task.status) && typeof isLive === 'function' ? isLive(sessionId) : undefined
    const known = knownFor(task)
    const decision = reduce(stateOf(task), { type: 'reconcile', live, known: known?.has(sessionId) })
    return decision.effect === 'move' && decision.reason !== null ? [{ task, reason: decision.reason }] : []
  })

  const marked: Task[] = []
  // 自动续跑（B）：重启对账发现的「running 但会话不 live」先冷恢复同一会话一次（任务 id 不变），
  // 用尽预算 → waiting_user（下游保持 waiting_dep）。不适用（无会话/检出已清/已交付待收集）→ 仍标 orphaned。
  const resumed: string[] = []
  const paused: string[] = []
  for (const { task, reason } of candidates) {
    // 扫描与迁移之间状态可能已被结算/面板动作推进：以最新状态为准，别把刚落地的 done 再标 orphaned。
    const current = getTask(db, task.id)
    if (current === undefined || current.status !== task.status || !needsCheck(current)) continue
    if (typeof autoResume === 'function') {
      let outcome: AutoResumeOutcome | undefined
      try {
        outcome = autoResume({
          task: current,
          stopReason: 'error',
          trigger: 'reconcile',
          situation: `重启对账发现子会话已不活跃（${reason}）`,
        })
      } catch (error) {
        onWarn(`dsh-orchestrator: 任务 ${task.id} 自动续跑失败（按原口径标 orphaned）：${errorMessage(error)}`)
      }
      if (outcome?.handled === true) {
        if (outcome.action === 'auto-resumed') resumed.push(task.id)
        else paused.push(task.id)
        continue
      }
    }
    try {
      // v0.24：死因也落 last_stop_reason —— 孤儿任务的默认出口是 resume（冷恢复原会话），
      // 续跑文案要能说出「上一轮为什么停」。
      const next = transition(db, task.id, 'orphaned', { error: reason, lastStopReason: reason })
      if (next !== undefined) marked.push(next)
      // orphaned 是终态：释放该会话的 target 可写根。
      releaseTaskSession(task, id => dispatcher.releaseWritableRoots?.(id))
    } catch (error) {
      onWarn(`dsh-orchestrator: 任务 ${task.id} 标 orphaned 失败：${errorMessage(error)}`)
    }
  }
  try {
    logger?.log?.('task.reconciled', {
      detail: {
        checked: active.length,
        orphaned: marked.map(task => task.id),
        autoResumed: resumed,
        waitingUser: paused,
        catalog: catalogOk ? 'ok' : 'partial',
      },
    })
  } catch { /* 日志失败不影响对账 */ }
  return { count: marked.length, ids: marked.map(task => task.id), tasks: marked, resumed, paused }
}

const RECONCILE_SUMMARY_MAX = 10

export interface ReconcileSummaryOptions {
  max?: number
  labelFor?: (task: unknown) => string
}

/** 汇总条目（任务行与通知条目同形）：非对象条目直接丢掉；labelFor 仍拿原始对象。 */
const SummaryItemSchema = z.custom<Record<string, unknown>>(value => typeof value === 'object' && value !== null)
const SummarySchema = z.array(z.unknown()).catch([])
const SummaryMaxSchema = z.number().positive().catch(RECONCILE_SUMMARY_MAX).transform(value => Math.floor(value))

/** 汇总文案：一次把本轮所有孤儿列清楚，避免每个任务一条通知刷屏。 */
export function reconcileSummary(tasks: unknown, {
  max = RECONCILE_SUMMARY_MAX,
  labelFor,
}: ReconcileSummaryOptions = {}): string | null {
  const list = SummarySchema.parse(tasks).flatMap(item => {
    const parsed = SummaryItemSchema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
  if (list.length === 0) return null
  const shown = list.slice(0, SummaryMaxSchema.parse(max))
  const titleOf = (task: Record<string, unknown>): string => String(task.title ?? '').trim()
  const nameOf = (task: Record<string, unknown>): string => typeof labelFor === 'function'
    ? labelFor(task)
    : (titleOf(task) !== '' ? titleOf(task) : '任务')
  // 版本 B 出口清洗：汇总里只写名称 + 引用（tk-），不写裸编号。
  const refOf = (task: Record<string, unknown>): string => {
    const ref = task.ref
    return typeof ref === 'string' && ref !== '' ? `（${ref}）` : ''
  }
  const lines = shown.map(task => `- ${nameOf(task)}${refOf(task)}`)
  const hidden = list.length - shown.length
  const tail = hidden > 0 ? [`- 另有 ${hidden} 个任务未列出`] : []
  return [
    `启动对账：${list.length} 个任务在跑，但子会话已不活跃，已标记为会话丢失（orphaned）：`,
    ...lines,
    ...tail,
    // v0.24：默认出口改成「续跑原会话」——重启后子会话多半 durable，resume 能接着上下文干；
    // 只有确认会话真的不可达/上下文跑偏才 retry（新任务新会话）。
    '优先 task_message({ action: \'resume\' }) 续跑原会话（上下文还在）；会话确实不可达或已跑偏才用 action: \'retry\' 重派（新任务）。',
    '详情用 task_status，全部任务用 task_list / task_list({ view: \'inbox\' })。',
  ].join('\n')
}

/** 汇总投递的结果（`delivered` 决定是否清空待发队列；未送达的原因为通知层原文）。 */
export type ReconcileFlushResult =
  | { delivered: true }
  | { delivered: false; reason: string | null }

export interface ReconcileNotifier {
  summary?: (items: Array<Record<string, unknown>>, text: string | null) => unknown
  push?: (item: Record<string, unknown>) => unknown
}

export interface StartupReconcilerOptions {
  db: DatabaseSync
  dispatcher: ReconcileDispatcher
  isLive?: (sessionId: string) => boolean
  logger?: ReconcileLogger
  onWarn?: (message: string) => void
  notifier?: ReconcileNotifier
  labelFor?: (task: unknown) => string
  onOrphaned?: (task: ResourceTask) => unknown
  // 终态资源端口：goal 仍走 onOrphaned（兼容旧装配），写占位与检出在这里显式注入。
  releaseWriteHold?: (taskId: string | null) => unknown
  cleanupWorktree?: (task: ResourceTask) => unknown
  // B：自动续跑钩子（index.js 注入 `autoResumer.autoResume`）。不注入 = 旧口径（全部标 orphaned）。
  autoResume?: ReconcileAutoResume
  maxSummary?: number
}

export interface StartupReconciler {
  reconcile: (options?: { coordinatorSessionId?: string; coordinatorIds?: unknown }) => Promise<ReconcileOrphansResult>
  flushSummary: () => Promise<ReconcileFlushResult | undefined>
  pendingCount: () => number
}

/** 孤儿收口：写占位 / goal / 检出按同一份释放计划收口（失败只 warn，任务已落库 orphaned）。 */
const releaseOrphanOf = (
  task: Task,
  ports: Pick<StartupReconcilerOptions, 'releaseWriteHold' | 'onOrphaned' | 'cleanupWorktree' | 'onWarn'>,
): void => {
  const { releaseWriteHold = () => {}, onOrphaned = () => {}, cleanupWorktree = () => {}, onWarn = () => {} } = ports
  try {
    applyReleasePlan(planRelease(task, task.status), releasePortsOf<ResourceTask>({
      releaseWriteHold,
      clearGoal: (row: ResourceTask) => onOrphaned(row),
      cleanupWorktree,
    }), {
      onError: (error, op) => onWarn(`dsh-orchestrator: 任务 ${task.id} 孤儿收口（${op.kind}）失败：${errorMessage(error)}`),
    })
  } catch (error) {
    // 收口失败不影响对账结果本身（任务已落库 orphaned）。
    onWarn(`dsh-orchestrator: 任务 ${task.id} 孤儿收口失败：${errorMessage(error)}`)
  }
}

/** 通知层返回的投递结论（未知形状；缺字段按「未送达 / 原因未知」判）。 */
const FlushOutcomeSchema = z.object({
  delivered: z.boolean().optional().catch(undefined),
  reason: z.unknown().optional(),
  skipped: z.unknown().optional(),
}).catch({})

/**
 * 启动对账器：标记孤儿 + 汇总上报。
 * - 同一个任务只进一次汇总（重复 reconcile 不会重复通知）；
 * - 汇总投递失败/跳过（协调者还没加载）时保留待发，下一次 reconcile 补发一次；
 * - 没有新孤儿但有待发汇总时也会补发（协调者晚加载的真实场景）。
 */
export function createStartupReconciler({
  db,
  dispatcher,
  isLive,
  logger,
  onWarn = () => {},
  notifier,
  labelFor,
  onOrphaned = () => {},
  releaseWriteHold = () => {},
  cleanupWorktree = () => {},
  autoResume,
  maxSummary = RECONCILE_SUMMARY_MAX,
}: StartupReconcilerOptions): StartupReconciler {
  // 已标 orphaned、但汇总还没送到的任务快照。
  let pending: Task[] = []
  // 同一轮汇总只投递一次：启动对账与协调者加载对账可能并发，避免重复打扰。
  let flushing: Promise<ReconcileFlushResult> | null = null

  const safeLog = safeLogOf(logger)
  const log = (event: string, detail: unknown): void => { safeLog(event, { detail }) }

  const itemsOf = (tasks: Task[]): Array<Record<string, unknown>> => tasks.map(task => ({
    ...noticeIdentity(task, typeof labelFor === 'function' ? labelFor(task) : task.title),
    status: 'orphaned',
    summary: '启动对账发现子会话已不活跃，已标记会话丢失',
    system: true,
  }))

  /** 投递一批汇总：有 summary 通道就整批，只有 push 就逐条推（靠合并窗口聚成一条）。 */
  const sendBatch = async (batch: Task[], text: string | null): Promise<unknown> => {
    const items = itemsOf(batch)
    if (typeof notifier?.summary === 'function') return notifier.summary(items, text)
    for (const item of items) notifier?.push?.(item)
    return { delivered: true }
  }

  /** 把待发汇总送出去；成功才清空，失败保留等下次协调者加载再补。 */
  const flushOnce = async (): Promise<ReconcileFlushResult> => {
    if (pending.length === 0) return { delivered: false, reason: 'empty' }
    if (notifier === undefined) {
      // 没有通知通道：不积压内存，但要留一条 warn 方便排查。
      onWarn(`dsh-orchestrator: 启动对账发现 ${pending.length} 个孤儿任务（无通知通道，未汇总上报）`)
      pending = []
      return { delivered: false, reason: 'no-notifier' }
    }
    // 取走当前待发快照：投递期间新加的孤儿留在 pending，下一轮再报，避免漏报/重复。
    const batch = pending
    pending = []
    const text = reconcileSummary(batch, { max: maxSummary, labelFor })
    let raw: unknown
    try {
      raw = await sendBatch(batch, text)
    } catch (error) {
      onWarn(`dsh-orchestrator: 启动对账汇总通知失败：${errorMessage(error)}`)
      raw = { delivered: false, reason: 'send-failed' }
    }
    const outcome = FlushOutcomeSchema.parse(raw)
    if (outcome.delivered === true) {
      log('task.reconcile.summary', { count: batch.length })
      return { delivered: true }
    }
    // 失败/跳过：把这批放回待发（按 id 去重，保留投递期间新加的孤儿）。
    const known = new Set(pending.map(task => task.id))
    for (const task of batch) if (!known.has(task.id)) pending.push(task)
    const reason = outcome.reason ?? (outcome.skipped === true ? 'skipped' : (outcome.delivered === false ? null : 'unknown'))
    log('task.reconcile.summary-pending', { count: pending.length, reason })
    // 通知层的原因可能是任意文本（含 skipped 的说明）：原样带出，便于诊断。
    return { delivered: false, reason: typeof reason === 'string' ? reason : null }
  }

  const flushSummary = (): Promise<ReconcileFlushResult> => {
    if (flushing === null) {
      flushing = flushOnce().finally(() => { flushing = null })
    }
    return flushing
  }

  const reconcile = async ({
    coordinatorSessionId,
    coordinatorIds,
  }: { coordinatorSessionId?: string; coordinatorIds?: unknown } = {}): Promise<ReconcileOrphansResult> => {
    const result = await reconcileOrphans({
      db, dispatcher, coordinatorSessionId, coordinatorIds, isLive, logger, onWarn, autoResume,
    })
    // 跳过（没任务/没协调者）时没有扫描载荷；待发汇总仍要按下面同一判据补发。
    const ran = 'skipped' in result ? undefined : result
    if (ran !== undefined && ran.tasks.length > 0) {
      // G1：孤儿是终态，清掉平台 goal；agent 此时通常已不在注册表，桥只收口台账镜像。
      // S10' / P9：写占位与检出也按同一份释放计划收口（可写根已在 reconcileOrphans 里放过）。
      const known = new Set(pending.map(task => task.id))
      for (const task of ran.tasks) {
        if (!known.has(task.id)) pending.push(task)
        releaseOrphanOf(task, { releaseWriteHold, onOrphaned, cleanupWorktree, onWarn })
      }
    }
    // 跳过的那轮也要补发上一轮没送出去的汇总（待发是进程内事实，不随扫描范围清空）。
    if ((ran !== undefined && ran.tasks.length > 0) || pending.length > 0) {
      result.summary = await flushSummary()
    }
    return result
  }

  return {
    reconcile,
    flushSummary,
    pendingCount: () => pending.length,
  }
}

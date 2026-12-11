// 空闲看门狗（W1）：running 任务长时间没有「心跳 / 消息 / 状态变化」时告警一次。
// 职责边界（刻意做窄）：只告警——不改状态、不 kill、不重派、不碰台账。
//   - 判定数据源三源取最新（见 lastActivityAt）：
//       ① tasks.last_event_at —— 心跳：task_report progress、产物/问题更新等 touch 写入；
//       ② tasks.updated_at    —— 状态变化 / 任务编辑；
//       ③ messages.at         —— 子会话最近一条回报消息（progress/done/blocked 都会落行）。
//   - 去重：每个任务同一段空闲只告警一次；三源里出现更新的活动（水位抬高）后允许再告警一次。
//     去重表只在内存：插件重启后允许对同一任务再告警一次（重启本身值得重新提醒）。
//   - 关闭：idleWatchdog:false 时不装定时器、scan 直接返回 skipped:'disabled'。
//
// 结构：纯分类（`lastActivityAt` / `findIdleTasks` / `idleSummary`，只读台账、不发通知）+ 薄壳
// （`createIdleWatchdog`：去重水位、按协调者分组、投递与日志、定时器）。
// 数字边界（分钟数 / 间隔 / 上限 / 时间戳）由 zod 字段 schema 归一：非法值取默认，不写逐字段判断。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { listTasks, type Task } from './ledger.ts'
import { statusesWith, type TaskStatus } from '../../kernel/src/status-facts.ts'
import { noticeIdentity } from './notify.ts'
import { asArray, errorMessage, recordOf, safeLogOf } from '../../kernel/src/util.ts'

// 只看 running（`watchdog` 能力）：waiting_user / waiting_auth 是故意停下的，终态不在巡检范围。
const WATCHDOG_STATUSES: Set<TaskStatus> = new Set(statusesWith('watchdog'))
// 默认 5 分钟巡检一次、running 空闲 15 分钟才告警（两个值都可由配置覆盖）。
export const DEFAULT_WATCHDOG_INTERVAL_MINUTES = 5
export const DEFAULT_WATCHDOG_IDLE_MINUTES = 15
const WATCHDOG_SUMMARY_MAX = 10
const MINUTE_MS = 60_000

const FiniteField = z.number().finite().catch(0)
const IdleMinutesField = z.number().positive().catch(DEFAULT_WATCHDOG_IDLE_MINUTES)
const SummaryMaxField = z.number().positive().transform(value => Math.floor(value)).catch(WATCHDOG_SUMMARY_MAX)
const minutesOf = (ms: unknown): number => Math.max(1, Math.round(FiniteField.parse(ms) / MINUTE_MS))

/** 巡检范围内的任务（running）。 */
const runningTasks = (db: DatabaseSync): Task[] => listTasks(db).filter(task => WATCHDOG_STATUSES.has(task.status))

/** `lastActivityAt` 只读的任务行投影（台账任务行 / 测试夹具都能传）。 */
const ActivityTaskSchema = z.record(z.string(), z.unknown())
export type ActivityTaskLike = z.infer<typeof ActivityTaskSchema>

/** 判定数据源：心跳 / 消息 / 状态变化三源取最新（毫秒时间戳；没有消息时 MAX() 是 null，按 0 计）。 */
export function lastActivityAt(db: DatabaseSync, task: unknown): number {
  const row = ActivityTaskSchema.catch({}).parse(task)
  const taskId = z.string().nullable().catch(null).parse(row?.id)
  const messageAt = db.prepare('SELECT MAX(at) AS at FROM messages WHERE task_id = ?').get(taskId)?.at
  return Math.max(FiniteField.parse(row?.last_event_at), FiniteField.parse(row?.updated_at), FiniteField.parse(messageAt))
}

/** 一条空闲任务（`findIdleTasks` 的结果元素）。 */
export interface IdleEntry {
  task: Task
  lastActivity: number
  idleMs: number
}

/**
 * 扫描空闲任务：running 且最新活动 ≤ now - idleMinutes。
 * 只读，不写台账；返回 [{ task, lastActivity, idleMs }]。
 */
export function findIdleTasks({ db, now = Date.now(), idleMinutes = DEFAULT_WATCHDOG_IDLE_MINUTES }: {
  db: DatabaseSync, now?: number, idleMinutes?: number
}): IdleEntry[] {
  const cutoff = now - IdleMinutesField.parse(idleMinutes) * MINUTE_MS
  return runningTasks(db)
    .map(task => ({ task, lastActivity: lastActivityAt(db, task) }))
    .filter(entry => entry.lastActivity <= cutoff)
    .map(entry => ({ ...entry, idleMs: Math.max(0, now - entry.lastActivity) }))
}
export type FindIdleTasksOptions = Parameters<typeof findIdleTasks>[0]

/**
 * 汇总文案：一轮巡检的多条空闲合并成一条，避免刷屏。
 * 明确写「只告警不改状态」，避免协调者以为看门狗已经动过任务。
 */
export function idleSummary(entries: unknown, {
  max = WATCHDOG_SUMMARY_MAX, labelFor, idleMinutes = DEFAULT_WATCHDOG_IDLE_MINUTES,
}: { max?: number, labelFor?: (task: unknown) => string, idleMinutes?: number } = {}): string | null {
  const list = asArray(entries).map(recordOf)
    .filter((entry): entry is Record<string, unknown> => entry !== undefined && recordOf(entry.task) !== undefined)
  if (list.length === 0) return null
  const limit = SummaryMaxField.parse(max)
  const lineOf = (entry: Record<string, unknown>): string => {
    const task = recordOf(entry.task)
    const title = typeof labelFor === 'function' ? labelFor(task) : String(task?.title ?? '').trim() || '任务'
    // 版本 B 出口清洗：只写名称 + 引用，不写裸编号（编号只在台账/日志里出现）。
    const ref = typeof task?.ref === 'string' && task.ref !== '' ? `（${task.ref}）` : ''
    return `- ${title}${ref}（已 ${minutesOf(entry.idleMs)} 分钟无动静）`
  }
  const hidden = list.length - Math.min(limit, list.length)
  return [
    `空闲看门狗：${list.length} 个任务在 running，但已超过 ${IdleMinutesField.parse(idleMinutes)} 分钟没有心跳/消息/状态变化（可能卡住）：`,
    ...list.slice(0, limit).map(lineOf),
    ...(hidden > 0 ? [`- 另有 ${hidden} 个任务未列出`] : []),
    '看门狗只告警、不改任务状态：用 task_status 查看，task_message 续派，或 task_message({ action: "stop" }) 停掉。',
  ].join('\n')
}
export type IdleSummaryOptions = Parameters<typeof idleSummary>[1]

/** 可 then 的值：命中时走异步分支，同步返回值必须当场处理（去重状态在调用后立即被断言）。 */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null && typeof (value as { then?: unknown }).then === 'function'

/** 看门狗通知器（`summary` 合并上报；没有 summary 时逐条 push）。 */
export interface WatchdogNotifier {
  summary?: (items: Array<Record<string, unknown>>, text: string | null, target?: string) => unknown
  push?: (item: Record<string, unknown>) => unknown
}

/** 看门狗日志口（与 createLogger 兼容的超集）。 */
export interface WatchdogLogger {
  log?: (event: string, fields?: Record<string, unknown>) => unknown
}

export interface CreateIdleWatchdogOptions {
  db: DatabaseSync
  notifier?: WatchdogNotifier
  logger?: WatchdogLogger
  onWarn?: (message: string) => void
  labelFor?: (task: unknown) => string
  idleMinutes?: number
  intervalMinutes?: number
  intervalMs?: number
  enabled?: boolean
  now?: () => number
  maxSummary?: number
}

/** 巡检一轮的结果（zod 真源；内部各出口经 `scanResult` 收敛）。 */
const IdleWatchdogScanSchema = z.object({
  checked: z.number(),
  idle: z.array(z.string()),
  alerted: z.array(z.string()),
  skipped: z.enum(['disabled', 'error', 'nothing-idle', 'already-alerted']).optional(),
})
export type IdleWatchdogScan = z.infer<typeof IdleWatchdogScanSchema>
const scanResult = (value: unknown): IdleWatchdogScan => IdleWatchdogScanSchema.parse(value)

export interface IdleWatchdog {
  start: () => () => void
  stop: () => void
  scan: () => IdleWatchdogScan
  notifiedCount: () => number
  enabled: boolean
  config: { idleMinutes: number; intervalMs: number }
}

/**
 * 空闲看门狗（薄壳）：巡检一轮 = 纯分类（`findIdleTasks`）→ 去重水位 → 按协调者分组 → 合并投递 + 日志。
 */
export function createIdleWatchdog({
  db, notifier, logger, onWarn = () => {}, labelFor,
  idleMinutes = DEFAULT_WATCHDOG_IDLE_MINUTES, intervalMinutes = DEFAULT_WATCHDOG_INTERVAL_MINUTES, intervalMs,
  enabled = true, now = () => Date.now(), maxSummary = WATCHDOG_SUMMARY_MAX,
}: CreateIdleWatchdogOptions): IdleWatchdog {
  const idleThreshold = IdleMinutesField.parse(idleMinutes)
  const fallbackMs = IdleMinutesField.parse(intervalMinutes) * MINUTE_MS
  const interval = z.number().positive().catch(fallbackMs).parse(intervalMs)
  let timer: ReturnType<typeof setInterval> | null = null
  // taskId → 已告警时的活动水位（lastActivity）。新活动抬高水位 = 允许再告警一次。
  const alerted = new Map<string, number>()
  const log = safeLogOf(logger)

  const deliver = (entries: readonly IdleEntry[], text: string | null, target?: string): unknown => {
    if (notifier === undefined) return { delivered: false, reason: 'no-notifier' }
    const items = entries.map(({ task, idleMs }) => ({
      ...noticeIdentity(task, typeof labelFor === 'function' ? labelFor(task) : task.title),
      status: 'stalled',
      summary: `running 已 ${minutesOf(idleMs)} 分钟没有心跳/消息/状态变化，可能卡住（看门狗只告警，不改状态）`,
      // system:true 让 index 的 send 接受「没有子会话 sender」的系统通知（与启动对账一致）。
      system: true,
    }))
    try {
      if (typeof notifier.summary === 'function') return notifier.summary(items, text, target) ?? { delivered: false, reason: 'unknown' }
      for (const item of items) notifier.push?.(item)
      return { delivered: true }
    } catch (error) {
      return { delivered: false, reason: errorMessage(error) }
    }
  }

  const reportOutcome = (outcome: unknown, count: number): void => {
    const record = recordOf(outcome)
    log(record?.delivered === true ? 'task.idle.watchdog' : 'task.idle.watchdog.skipped', {
      detail: { count, ...(record?.delivered === true ? {} : { reason: record?.reason ?? null }) },
    })
  }

  /**
   * 巡检一轮：只读台账 + 发通知（不发时也会返回结果）。
   */
  const scan = (): IdleWatchdogScan => {
    if (enabled !== true) return scanResult({ checked: 0, idle: [], alerted: [], skipped: 'disabled' })
    const at = now()
    let running: Task[]
    let idle: IdleEntry[]
    try {
      running = runningTasks(db)
      idle = findIdleTasks({ db, now: at, idleMinutes: idleThreshold })
    } catch (error) {
      onWarn(`dsh-orchestrator: 空闲看门狗巡检失败：${errorMessage(error)}`)
      return scanResult({ checked: 0, idle: [], alerted: [], skipped: 'error' })
    }
    // 任务离开 running（完成/取消/丢失）就不再占去重表。
    const runningIds = new Set(running.map(task => task.id))
    for (const taskId of [...alerted.keys()]) if (!runningIds.has(taskId)) alerted.delete(taskId)
    // 同一段空闲只报一次；活动水位比上次告警时更新 → 视为「有活动重置过」，允许再报。
    const fresh = idle.filter(entry => {
      const watermark = alerted.get(entry.task.id)
      return watermark === undefined || entry.lastActivity > watermark
    })
    const idleIds = idle.map(entry => entry.task.id)
    if (fresh.length === 0) {
      return scanResult({ checked: running.length, idle: idleIds, alerted: [], skipped: idle.length === 0 ? 'nothing-idle' : 'already-alerted' })
    }
    // 先落去重标记再投递：严格「每任务一次」，投递被跳过也不会每轮重复刷。
    for (const entry of fresh) alerted.set(entry.task.id, entry.lastActivity)
    // 多协调者：告警按任务所属协调者分组；未归属（旧任务/单协调者）回落到主协调者。
    const groups = new Map<string, IdleEntry[]>()
    for (const entry of fresh) {
      const owner = typeof entry.task.coordinator_session === 'string' ? entry.task.coordinator_session.trim() : ''
      const list = groups.get(owner)
      if (list === undefined) groups.set(owner, [entry])
      else list.push(entry)
    }
    for (const [owner, entries] of groups) {
      const count = entries.length
      try {
        const outcome = deliver(entries, idleSummary(entries, { max: maxSummary, labelFor, idleMinutes: idleThreshold }), owner === '' ? undefined : owner)
        if (isThenable(outcome)) {
          // 异步通知通道：结果只用于日志，不阻塞巡检。
          void outcome.then(value => reportOutcome(value, count), error => reportOutcome({ delivered: false, reason: errorMessage(error) }, count))
        } else {
          reportOutcome(outcome, count)
        }
      } catch (error) {
        onWarn(`dsh-orchestrator: 空闲看门狗告警失败：${errorMessage(error)}`)
      }
    }
    return scanResult({ checked: running.length, idle: idleIds, alerted: fresh.map(entry => entry.task.id) })
  }

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    alerted.clear()
  }

  return {
    /** 启动即巡检一次，之后每 interval 巡检；返回卸载用清理函数（也可显式 stop()）。 */
    start: () => {
      if (enabled === true && timer === null) {
        scan()
        timer = setInterval(() => { scan() }, interval)
        timer.unref?.()
      }
      return stop
    },
    stop,
    scan,
    notifiedCount: () => alerted.size,
    enabled: enabled === true,
    config: { idleMinutes: idleThreshold, intervalMs: interval },
  }
}

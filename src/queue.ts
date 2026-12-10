// 派发队列：平台不排队（满了抛 ACTIVATION_LIMIT_REACHED），插件自己排。
// 单锁串行：同一时刻只有一个 pump 在跑；spawn 成功 / 子会话结算 / 任务终态都会唤醒。
import type { DatabaseSync } from 'node:sqlite'
import {
  clearQueued, countPending, getTask, listPendingQueue, markQueued, titleCountsOf, transition,
} from './ledger.ts'
import { promoteDependents } from './deps.ts'
import { renderBriefForTask } from './brief.ts'
import { taskLabel } from './task/label.ts'
import { noticeIdentity } from './notify.ts'
import { WORKTREE_DISPATCH_STATES, prepareTaskWorktree, type WorktreeService } from './worktree.ts'
import { resolveWorkerOf } from './roles.ts'
import type { Task } from './ledger.ts'
// 派发层拒绝码：写域被占 = 可重试冲突（占用方释放后就能派），与「内容/权限类」拒绝分开处理。
import { WRITE_DOMAIN_DENIED } from './action-errors.ts'
// A8b：会话释放的唯一推导（空 id 不调用释放，异常吞掉）。
import { releaseTaskSession } from './delivered.ts'

/**
 * 写域被占的延迟重试（C 链可靠推进）：12 次 × 30 秒 ≈ 12 分钟。
 * 到上限**仍不判 failed**：只通知一次，任务留在 `waiting_dep`/`pending`，释放后任何一次 pump 都能成功。
 * 常量而非配置键（与「stall 固定 3 次」「合并窗口固定」同口径）；计数只在内存，重启由 `queue.load()` 兜底。
 */
export const WRITE_DEFER_MAX = 12
export const WRITE_DEFER_DELAY_MS = 30_000

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined

const errorTextOf = (error: unknown): string => {
  const message = recordOf(error)?.message
  return typeof message === 'string' ? message : String(error)
}

/** 写域判定的返回形状（`write/gate` 门面的结论；字段按读取方收窄）。 */
export interface WriteDomainVerdict {
  ok?: unknown
  code?: unknown
  text?: unknown
  conflicts?: unknown
}

export interface WriteDomainJudgeInput {
  taskId: string
  directory: string | undefined
}

/** 派发层 `spawn` 的请求。 */
export interface QueueSpawnRequest {
  name: string
  label: string
  prompt: string
  signal: AbortSignal
  taskId: string
  cwd: string | undefined
  readOnly: boolean
  access: 'full' | undefined
  planFirst: boolean
  goal: string
  coordinatorSession: string
  agentPreset: string | undefined
  worker?: unknown
  canStart?: () => boolean
}

/** 派发层 `spawn` 的返回（与 `SpawnResult` 同形：四字段都由派发层保证）。 */
export interface QueueMember {
  sessionId: string
  id: string
  target: string
  name: string
}

/** 队列用到的派发层接口。 */
export interface QueueDispatcher {
  spawn: (request: QueueSpawnRequest) => Promise<QueueMember>
  stop: (target: string, taskId: string, coordinatorSession?: string) => unknown
  releaseWritableRoots?: (taskId: string) => unknown
  rolePresetOf?: (task: Task) => string | undefined
  slug?: (title: string) => string
}

export interface QueueLogger {
  log?: (event: string, fields?: Record<string, unknown>) => unknown
}

export interface QueueNotifier {
  push?: (item: Record<string, unknown>) => unknown
}

export type QueueWorktreeService = WorktreeService

/** 被推迟任务的记账（只在内存）。 */
interface DeferredEntry {
  count: number
  lastAt: number
  notifiedMax?: boolean
}

export interface CreateQueueOptions {
  db: DatabaseSync
  dispatcher: QueueDispatcher
  config?: Partial<import('./config.ts').ConfigShape>
  logger?: QueueLogger
  notifier?: QueueNotifier
  worktree?: QueueWorktreeService
  cleanupWorktree?: (task: Task | undefined) => unknown
  retryDelaysMs?: number[]
  writableRootJudge?: (input: WriteDomainJudgeInput) => WriteDomainVerdict | undefined
}

export interface EnqueueAndPumpResult {
  task: Task | undefined
  position: number
}

export interface QueueHandle {
  enqueue: (id: string) => void
  enqueueAndPump: (id: string) => Promise<EnqueueAndPumpResult>
  remove: (id: string) => void
  position: (id: string) => number
  pump: () => Promise<void>
  load: () => void
  stop: () => void
  size: () => number
  pendingCount: () => number
}

export function createQueue({
  db,
  dispatcher,
  config = {},
  logger,
  notifier,
  worktree,
  cleanupWorktree,
  retryDelaysMs = [2000, 5000, 10000, 30000],
  writableRootJudge,
}: CreateQueueOptions): QueueHandle {
  void config
  const log = (event: string, fields?: Record<string, unknown>): void => {
    try { logger?.log?.(event, fields) } catch { /* 日志不能打断派发 */ }
  }
  // 写域 chokepoint（派发前 preflight）：与 dispatch 内那道判定同源（index 注入 write/gate 的同一个闭包）。
  // 拒绝 → 标 failed + 通知，**不建检出、不起会话**：避免「会话已起再收掉」那一圈副作用。
  const judge = (taskId: string, directory: string | undefined): WriteDomainVerdict | undefined => {
    if (typeof writableRootJudge !== 'function') return undefined
    try {
      return writableRootJudge({ taskId, directory }) ?? undefined
    } catch (error) {
      log('task.spawn.write-judge-failed', { taskId, detail: { error: errorTextOf(error) } })
      return undefined
    }
  }
  const ids: string[] = []
  // C：写域被占而推迟的任务（taskId → { count, lastAt, notifiedMax }）。只在内存：重启后由 load() 重新入队兜底。
  const deferred = new Map<string, DeferredEntry>()
  // 晋升被写域挡住时那次判定的原始结论（`conflicts` 是占用方 id）：只用来识别「互推死锁」。
  const verdicts = new Map<string, WriteDomainVerdict>()
  // 互推死锁已经通知过的任务组（只推一次；任务晋升成功后自然不再命中）。
  const deadlockNotified = new Set<string>()
  let pumpPromise: Promise<void> | null = null
  let stopped = false
  let attempt = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  // pump 是异步派发，不能复用 task_create 那次工具调用的 signal（回合结束会被 abort）。
  const abort = new AbortController()

  const position = (id: string): number => {
    const index = ids.indexOf(id)
    return index === -1 ? 0 : index + 1
  }
  const enqueue = (id: string): void => {
    if (ids.includes(id)) return
    ids.push(id)
    // 优先级高的先派；同优先级按创建时间 FIFO（JS sort 稳定，等值时保留入队顺序）。
    ids.sort((left, right) => {
      const a = getTask(db, left)
      const b = getTask(db, right)
      const priorityDelta = (b?.priority ?? 0) - (a?.priority ?? 0)
      if (priorityDelta !== 0) return priorityDelta
      return (a?.created_at ?? 0) - (b?.created_at ?? 0)
    })
  }
  const remove = (id: string): void => {
    const index = ids.indexOf(id)
    if (index !== -1) ids.splice(index, 1)
  }
  const schedule = (delay: number): void => {
    if (stopped) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; void pump() }, delay)
    timer.unref?.()
  }
  // 容量满了 / 协调者还没加载：都算可重试，任务留在队列里，别标 failed。
  const retryable = (error: unknown): boolean => recordOf(error)?.code === 'ACTIVATION_LIMIT_REACHED'
    || /未找到协调者会话|尚未就绪/.test(errorTextOf(error))

  // C：晋升前判写域——目标目录还被别的活跃任务占着就留在 waiting_dep 等释放（不迁移、不连坐）。
  // 与 spawn 前的 preflight 是同一份判定（`writableRootJudge` 就是 write/gate 的门面）。
  const canPromote = (task: Task): boolean => {
    const verdict = judge(task.id, task.target_dir ?? undefined)
    if (verdict?.ok === false) verdicts.set(task.id, verdict)
    return verdict?.ok !== false
  }

  /** 写域类「卡住」通知（不判失败、不改状态）：spawn 推迟 / 晋升推迟 / 互推死锁共用一条形状。 */
  const pushStalled = (task: Task, summary: string): unknown => notifier?.push?.({
    ...noticeIdentity(task, taskLabel(task, { counts: titleCountsOf(db) })),
    status: 'stalled',
    summary,
    system: true,
  })

  /**
   * 写域被占：记一次延迟、留任务，必要时通知；到上限只通知一次、不再自己排重试（外部 pump 仍会再试）。
   * `where` 只影响用词：`spawn`（preflight 挡下，任务留 pending）/ `promotion`（晋升挡下，任务留 waiting_dep）。
   */
  const noteWriteDefer = (task: Task, { where, message }: { where: 'spawn' | 'promotion'; message: string }): void => {
    const now = Date.now()
    const entry = deferred.get(task.id) ?? { count: 0, lastAt: 0 }
    // 只在新的 30 秒窗口里 +1：外部的 pump（结算/确认/工具）也在重试，不能让它们把预算吃光。
    if (entry.count === 0 || now - entry.lastAt >= WRITE_DEFER_DELAY_MS) {
      entry.count = Math.min(entry.count + 1, WRITE_DEFER_MAX)
      entry.lastAt = now
    }
    deferred.set(task.id, entry)
    log(where === 'spawn' ? 'task.spawn.write-deferred' : 'task.dep.deferred-wait', {
      taskId: task.id,
      detail: { count: entry.count, max: WRITE_DEFER_MAX, where, error: message },
    })
    const push = (summary: string): unknown => pushStalled(task, summary)
    if (entry.count === 1) {
      push(where === 'spawn'
        ? `目标目录被其他任务占用，暂不派发：任务保持待派发，插件每 30 秒自动重试（最多 ${WRITE_DEFER_MAX} 次）；不判失败、不动下游`
        : `前置已全部完成，但目标目录被其他任务占用，暂不晋升：任务保持等待前置（下游不受影响），插件每 30 秒自动重试（最多 ${WRITE_DEFER_MAX} 次）；占用方释放后下一次队列唤醒就会派发`)
    } else if (entry.count === WRITE_DEFER_MAX && entry.notifiedMax !== true) {
      // 上限通知只推一次：`count` 会一直封顶在 MAX，若不记标记，每个 ≥30s 窗口都会再推一条。
      entry.notifiedMax = true
      push(`目标目录一直被占用（已重试 ${WRITE_DEFER_MAX} 次，约 12 分钟）：任务仍保留、不判失败；占用方释放后下一次队列唤醒就会派发`)
    }
    if (entry.count < WRITE_DEFER_MAX) schedule(WRITE_DEFER_DELAY_MS)
  }

  const deferWriteDomain = (task: Task, message: string): void => {
    remove(task.id)
    noteWriteDefer(task, { where: 'spawn', message })
  }

  /**
   * 晋升被写域挡住（S1 竞态）：两个依赖已就绪的 `waiting_dep` 在同一目标目录会**互相推迟**——
   * 各自都把对方当占用方，谁都不晋升、也不会有「占用方交付」来解锁。只按判定给的占用方 id 判断，
   * 有第三方在跑（真占用）时不会误报；同一组只通知一次。
   */
  const reportPromotionDeadlock = (blockedIds: string[]): void => {
    const waiting = new Set(blockedIds)
    const groups = new Map<string, string[]>()
    for (const id of blockedIds) {
      const conflicts = verdicts.get(id)?.conflicts
      if (!Array.isArray(conflicts) || conflicts.length === 0) continue
      // 占用方全是「同一轮被挡住的等待任务」= 互推，而不是等某个在跑的任务。
      if (!(conflicts as unknown[]).every(item => waiting.has(String(item)))) continue
      const key = [id, ...(conflicts as string[]).map(String)].sort().join(',')
      const group = groups.get(key)
      if (group === undefined) groups.set(key, [id])
      else group.push(id)
    }
    for (const group of groups.values()) {
      const key = group.join(',')
      if (deadlockNotified.has(key)) continue
      deadlockNotified.add(key)
      const tasks = group.map(id => getTask(db, id)).filter((task): task is Task => task !== undefined)
      if (tasks.length === 0) continue
      // 上一行已排除空数组。
      const lead = tasks[0]!
      log('task.dep.deadlock', { taskId: lead.id, detail: { tasks: group, targetDir: lead.target_dir ?? null } })
      pushStalled(lead,
        `检测到 ${tasks.length} 个依赖已就绪的任务在同一目标目录互相等待（各自都把对方当成占用方），都不会自动晋升：`
        + `给它们加 dependsOn 串起来，或先停掉其中一个（插件仍每 30 秒重试，最多 ${WRITE_DEFER_MAX} 次）`,
      )
    }
  }

  /** 把「到点的」被推迟任务放回队列：外部 pump（结算/确认/工具）也会走到这里，释放后立即生效。 */
  const requeueDeferred = (): void => {
    if (deferred.size === 0) return
    for (const id of [...deferred.keys()]) {
      const task = getTask(db, id)
      if (task === undefined) { deferred.delete(id); continue }
      // 等前置的与已被别的动作改走的都不再重试；真正入队的只有 pending（晋升/派发路径各管一段）。
      if (task.status === 'waiting_dep') continue
      if (task.status !== 'pending' || task.session_id !== null) { deferred.delete(id); continue }
      enqueue(id)
    }
  }

  async function pump(): Promise<void> {
    if (stopped) return
    // 先把依赖已完成的 waiting_dep 晋升为 pending；晋升动作只会发生在等待中的任务上。
    verdicts.clear()
    try {
      const outcome = promoteDependents(db, { enqueue, log, canPromote })
      for (const id of outcome.promoted) deferred.delete(id)
      // 晋升被写域挡住：与 spawn 前置同一份 12×30s 预算（首次一条通知、到上限只再通知一次、之后不再自排），
      // 原来这里只写日志 + 每次 pump 无条件 schedule(30s)，会永久空转且协调者零感知。
      for (const id of outcome.deferred) {
        const task = getTask(db, id)
        if (task !== undefined) noteWriteDefer(task, { where: 'promotion', message: '目标目录被其他任务占用' })
      }
      if (outcome.deferred.length > 0) reportPromotionDeadlock(outcome.deferred)
    } catch (error) {
      log('task.dep.promote-failed', { detail: { error: errorTextOf(error) } })
    }
    requeueDeferred()
    // 单锁：已有 pump 在跑时，新调用等同一个 promise，避免并发 create 各自提前返回导致漏派。
    if (pumpPromise !== null) return pumpPromise
    pumpPromise = runPump().finally(() => { pumpPromise = null })
    return pumpPromise
  }

  async function runPump(): Promise<void> {
    let dispatched = 0
    try {
      while (ids.length > 0 && !stopped) {
        // while 条件保证队首存在；循环内只在 continue 前 shift，id 在整轮里保持有效。
        const id = ids[0]!
        const task = getTask(db, id)
        if (task === undefined || task.status !== 'pending' || task.session_id !== null) {
          ids.shift()
          continue
        }
        // T1：派发提示词就是 brief 本身（任务编号 + task_detail 指引）；详情由子会话读台账，
        // 前置任务/产物也走 task_detail 现读，不再在派发时拼一段快照。
        // P1：台账 messages 里 brief 只剩借条（摘要），派发一律按任务行现渲染（同一函数、确定性输出）。
        const rendered = renderBriefForTask(task)
        // P9：worktree 任务在派发前建检出，子会话 cwd = 检出目录 + 原 target 偏移；普通任务一次 git 都不调。
        let dispatchCwd = task.target_dir ?? undefined
        // P0-2：派发前写域 preflight（chokepoint 在 spawn 前的同源快速失败）。
        // C：写域被占 = 可重试冲突 → 留在 pending 等释放（30 秒 × 12 次），不判 failed、不连坐；
        // 其余拒绝（内容/权限类）仍标 failed + 通知，下游按依赖链传播。
        const verdict = task.read_only === true ? undefined : judge(id, dispatchCwd)
        if (verdict !== undefined && verdict.ok !== true) {
          const code = typeof verdict.code === 'string' ? verdict.code : WRITE_DOMAIN_DENIED
          const message = typeof verdict.text === 'string' ? verdict.text : '写域被其他任务占用：稍后重试，或先关闭占用任务'
          if (code === WRITE_DOMAIN_DENIED) {
            deferWriteDomain(task, message)
            continue
          }
          remove(id)
          log('task.spawn.write-denied', { taskId: id, detail: { code, error: message } })
          try {
            transition(db, id, 'failed', { error: message })
          } catch (error) {
            log('task.spawn.transition-failed', { taskId: id, detail: { error: errorTextOf(error) } })
          }
          releaseTaskSession(task, taskId => dispatcher.releaseWritableRoots?.(taskId))
          notifier?.push?.({
            ...noticeIdentity(task, taskLabel(task, { counts: titleCountsOf(db) })),
            status: 'failed',
            summary: message,
            system: true,
          })
          try { promoteDependents(db, { enqueue, log }) } catch { /* 传播失败只影响下游，不打断队列 */ }
          continue
        }
        if (worktree !== undefined && WORKTREE_DISPATCH_STATES.includes(task.worktree_state)) {
          const prepared = await prepareTaskWorktree({ db, task, service: worktree, log })
          if (prepared.ok !== true) {
            // 用户显式要的隔离没做成 → 标 failed 并写明原因，不静默降级（产物落回工作树才是灾难）。
            remove(id)
            const failureCode = prepared.failure.code
            const failureMessage = prepared.failure.message
            const message = `隔离创建失败（${failureCode}）：${failureMessage}`
            log('task.spawn.failed', { taskId: id, detail: { error: message, code: prepared.failure.code } })
            try {
              transition(db, id, 'failed', { error: message })
            } catch (error) {
              log('task.spawn.transition-failed', { taskId: id, detail: { error: errorTextOf(error) } })
            }
            releaseTaskSession(task, taskId => dispatcher.releaseWritableRoots?.(taskId))
            notifier?.push?.({
              ...noticeIdentity(task, taskLabel(task, { counts: titleCountsOf(db) })),
              status: 'failed',
              summary: message,
              worktree: {
                state: 'failed',
                branch: task.worktree_branch ?? null,
                path: task.worktree_path ?? null,
                error: prepared.failure.message,
              },
              system: true,
            })
            try { promoteDependents(db, { enqueue, log }) } catch { /* 传播失败只影响下游，不打断队列 */ }
            continue
          }
          dispatchCwd = typeof prepared.cwd === 'string' ? prepared.cwd : dispatchCwd
        }
        let member: QueueMember
        // 显式 worker 永远优先；没给（undefined）就用专家角色的默认路由（R6，同一份形状校验与授权链）。
        // 读法收在 src/roles.js（角色库唯一入口）：`!== undefined` 的语义在那里逐字保留。
        const worker = resolveWorkerOf(task)
        // 角色预设通道（阶段 1）：任务角色在本进程已注册成预设时，把预设 id 交给派发层；否则 undefined（worker 预设）。
        const agentPreset = typeof dispatcher.rolePresetOf === 'function' ? dispatcher.rolePresetOf(task) : undefined
        const canStart = (): boolean => {
          const current = getTask(db, id)
          return !stopped && current?.status === 'pending' && current.session_id === null
        }
        try {
          member = await dispatcher.spawn({
            name: dispatcher.slug?.(task.title) ?? task.title,
            label: task.title,
            prompt: rendered,
            signal: abort.signal,
            taskId: id,
            cwd: dispatchCwd,
            readOnly: task.read_only === true,
            // per-task 访问级别：只把显式的 'full' 往派发层传；其余（含 undefined）一律沿用会话策略。
            access: task.access === 'full' ? 'full' : undefined,
            // P8：计划任务在派发时就进只读沙箱 + plan mode（见 dispatch.spawn）。
            planFirst: task.plan_first === true,
            goal: task.goal,
            // 0.36.0 多协调者：parent 必须是派这条任务的协调者；它没打开 → 可读失败（不回落主协调者）。
            coordinatorSession: task.coordinator_session,
            agentPreset,
            ...(worker === undefined ? {} : { worker, canStart }),
          })
        } catch (error) {
          if (worker !== undefined && !canStart()) {
            remove(id)
            continue
          }
          if (retryable(error)) {
            // 容量满：整条队列都算「排队中」，不能只标队首，否则重启时后面的任务会被当派发中断误杀。
            for (const queuedId of [...ids]) {
              const queuedTask = getTask(db, queuedId)
              if (queuedTask !== undefined && queuedTask.status === 'pending') markQueued(db, queuedId)
            }
            log('task.spawn.blocked', {
              taskId: id,
              detail: { reason: errorTextOf(error), queued: ids.length },
            })
            // 调用方传空数组是既有未定义行为（setTimeout 收到 undefined 即 0ms），这里按 0 显式收口。
            const delay = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0
            attempt += 1
            schedule(delay)
            return
          }
          remove(id)
          const reason = errorTextOf(error)
          const message = /^未找到协调者会话|^协调者会话尚未就绪|^创建这条任务的协调者会话/.test(reason) ? reason : `子会话创建失败：${reason}`
          const stackValue = recordOf(error)?.stack
          const stack = typeof stackValue === 'string' ? stackValue.split('\n').slice(0, 3).join(' | ') : null
          log('task.spawn.failed', { taskId: id, detail: { error: reason, ...(stack === null ? {} : { stack }) } })
          try {
            transition(db, id, 'failed', { error: message })
          } catch (failure) {
            log('task.spawn.transition-failed', {
              taskId: id,
              detail: { error: errorTextOf(failure) },
            })
          }
          // 终态释放 target 可写根（异常路径也不能留授权）。
          releaseTaskSession(task, taskId => dispatcher.releaseWritableRoots?.(taskId))
          // P9：派发失败也可能已经建了检出 → 按 worktreeCleanup 档位清理（默认 off = 保留）。
          try { cleanupWorktree?.(getTask(db, id)) } catch { /* 清理失败只影响磁盘，不影响失败通知 */ }
          // 失败必须让主会话看见（不能静默 failed）；sender 缺失时由 index 用主会话自身投递。
          notifier?.push?.({
            ...noticeIdentity(task, taskLabel(task, { counts: titleCountsOf(db) })),
            status: 'failed',
            summary: message,
            system: true,
          })
          // 失败沿依赖链传播：下游 waiting_dep 立即失败，不再假装在等。
          try { promoteDependents(db, { enqueue, log }) } catch { /* 传播失败只影响下游，不打断队列 */ }
          continue
        }

        // spawn 在途时任务可能已被 stop（task_message action:stop）/取消：把刚起的子会话收掉，别让它白占一个并发位，
        // 也不能把队列里后面的任务一起 shift 掉（审查 probe-queue-race）。
        const sessionId = member.sessionId ?? member.id
        const target = member.target ?? member.name
        const current = getTask(db, id)
        if (current === undefined || current.status !== 'pending') {
          remove(id)
          try {
            await dispatcher.stop(target ?? undefined, id, task.coordinator_session)
          } catch (error) {
            log('task.spawn.discarded', { taskId: id, detail: { target, disposeError: errorTextOf(error) } })
            continue
          }
          log('task.spawn.discarded', {
            taskId: id,
            sessionId,
            detail: { target, status: current?.status ?? 'missing' },
          })
          continue
        }
        try {
          clearQueued(db, id)
          transition(db, id, 'running', { sessionId, target })
          deferred.delete(id)
          remove(id)
          log('task.spawn.ok', { taskId: id, sessionId, detail: { target } })
          dispatched += 1
          attempt = 0
        } catch (error) {
          // 状态迁移失败：子会话已经起出来了，best-effort 收掉，别白占并发位。
          // 这时任务 session_id 还是空的，孤儿对账筛不到它，所以这里必须自己收。
          remove(id)
          try {
            await dispatcher.stop(target ?? undefined, id, task.coordinator_session)
          } catch (stopError) {
            log('task.spawn.stop-failed', {
              taskId: id,
              sessionId,
              detail: { target, error: errorTextOf(stopError) },
            })
          }
          log('task.spawn.transition-failed', {
            taskId: id,
            sessionId,
            detail: { target, error: errorTextOf(error) },
          })
        }
      }
      if (dispatched > 0) log('task.queue.drained', { detail: { dispatched } })
    } catch (error) {
      // runPump 自身异常（台账写失败等）不能把插件带崩，也不能卡住队列。
      log('task.queue.error', { detail: { error: errorTextOf(error) } })
    }
  }

  async function enqueueAndPump(id: string): Promise<EnqueueAndPumpResult> {
    enqueue(id)
    await pump()
    return { task: getTask(db, id), position: position(id) }
  }

  /** 启动恢复：把 pending 且没有子会话的任务放进内存队列（是否立刻 pump 由调用方决定）。 */
  function load(): void {
    for (const task of listPendingQueue(db)) enqueue(task.id)
  }

  function stop(): void {
    stopped = true
    if (timer !== null) clearTimeout(timer)
    ids.length = 0
    deferred.clear()
    verdicts.clear()
    deadlockNotified.clear()
    try { abort.abort() } catch { /* 卸载期 abort 失败不阻断 */ }
  }

  return {
    enqueue,
    enqueueAndPump,
    remove,
    position,
    pump,
    load,
    stop,
    size: () => ids.length,
    pendingCount: () => countPending(db),
  }
}

// 写域瞬时占位（write-hold）：追问 / 续跑 / 批准在「guard 通过」与「真正投递」之间要先占住目标，
// 否则 `await send` 的窗口里另一条 `task_create` 能通过判定，两个子会话同时写同一份工作树。
// 内存态、不动状态机（投递成功才迁状态，失败时状态与死因原样保留；重启即清）。
import { sep } from 'node:path'
import { z } from 'zod'
import { loose } from './boundary.ts'
import { LooseText, normalizePath, normalizeScope, pathsOverlap } from './paths.ts'

const TTL_MS = 120_000
const HEARTBEAT_MS = 30_000

/** 一个持有者（按 ownerToken 记账）：占住的路径、写域与到期时间。 */
const WriteHoldOwnerSchema = z.object({
  token: z.string(), targetDir: z.string(), writeScopes: z.array(z.string()), checkoutPath: z.string(), acquiredAt: z.number(), expiresAt: z.number(),
})
export type WriteHoldOwner = z.infer<typeof WriteHoldOwnerSchema>

/** 对外 hold 视图（`activeHolds` 的元素；同一 taskId 可能有多条并列视图）。 */
const WriteHoldViewSchema = z.object({
  taskId: z.string(), targetDir: z.string(), writeScopes: z.array(z.string()), checkoutPath: z.string(),
  expiresAt: z.number(), ownerCount: z.number(), ownerTokens: z.array(z.string()),
})
export type WriteHoldView = z.infer<typeof WriteHoldViewSchema>

/** hold → 虚拟任务行（只实现判定用到的字段，别假装是台账行）。 */
const HeldTaskViewSchema = z.object({
  id: z.string(), target_dir: z.string(), write_scopes: z.array(z.string()), worktree_path: z.string(),
  status: z.literal('running'), read_only: z.literal(false),
})
export type HeldTaskView = z.infer<typeof HeldTaskViewSchema>

const clockShape = {
  ttlMs: loose(z.number().positive(), TTL_MS),
  now: loose(z.number(), Date.now),
}

/** 外部入参：非字符串字段一律归一成空串，非法 TTL / 时间回落默认值（不抛）。 */
const acquireShape = {
  taskId: LooseText,
  ownerToken: LooseText,
  targetDir: LooseText,
  checkoutPath: LooseText,
  writeScopes: loose(z.array(z.unknown()), []).transform(list => [...new Set(list.map(normalizeScope).filter(scope => scope !== ''))]),
  ...clockShape,
}
const AcquireSchema = z.object(acquireShape)
export type WriteHoldAcquireOptions = z.input<typeof AcquireSchema>

const TouchSchema = z.object({ taskId: LooseText, ownerToken: LooseText, ...clockShape })

const WithHoldSchema = z.object({
  ...acquireShape,
  heartbeatMs: loose(z.number().positive(), HEARTBEAT_MS),
  onReleaseError: z.custom<(error: unknown) => void>(value => typeof value === 'function').optional(),
})
export type WriteHoldWithOptions = z.input<typeof WithHoldSchema>

const LogSinkSchema = z.custom<(event: string, fields: Record<string, unknown>) => void>(value => typeof value === 'function').catch(() => {})

interface HoldSlot { taskId: string, owners: Map<string, WriteHoldOwner> }

/** 组件内取「最宽」的路径（是所有其它路径的祖先）；不存在这样的唯一祖先时 `ok:false`（调用方拆子视图）。 */
const widestPath = (values: readonly unknown[]): { ok: boolean, value: string } => {
  const pairs = values
    .map(value => ({ raw: LooseText.parse(value), norm: normalizePath(value) }))
    .filter(pair => pair.norm !== '')
  if (pairs.length <= 1) return { ok: true, value: pairs[0]?.raw ?? '' }
  const candidates = pairs.filter(pair => pairs.every(other => other.norm === pair.norm || other.norm.startsWith(`${pair.norm}${sep}`)))
  candidates.sort((left, right) => left.norm.length - right.norm.length)
  return { ok: candidates.length > 0, value: candidates[0]?.raw ?? '' }
}

const viewOf = (taskId: string, owners: readonly WriteHoldOwner[]): WriteHoldView => ({
  taskId,
  targetDir: widestPath(owners.map(owner => owner.targetDir)).value,
  checkoutPath: widestPath(owners.map(owner => owner.checkoutPath)).value,
  writeScopes: [...new Set(owners.flatMap(owner => owner.writeScopes))],
  expiresAt: Math.max(...owners.map(owner => owner.expiresAt)),
  ownerCount: owners.length,
  ownerTokens: owners.map(owner => owner.token),
})

/** 把同一 task 的 owner 按「路径重叠」分组（重叠才有资格合并）；组按首个成员的下标保序。 */
const componentsOf = (owners: readonly WriteHoldOwner[]): WriteHoldOwner[][] => {
  const groups: WriteHoldOwner[][] = []
  owners.forEach(owner => {
    const hits = groups.filter(group => group.some(other => pathsOverlap(owner.targetDir, other.targetDir) || pathsOverlap(owner.checkoutPath, other.checkoutPath)))
    const base = hits[0] ?? []
    base.push(owner, ...hits.slice(1).flatMap(group => group))
    for (const group of hits.slice(1)) groups.splice(groups.indexOf(group), 1)
    if (hits.length === 0) groups.push(base)
  })
  return groups.map(group => group.sort((left, right) => owners.indexOf(left) - owners.indexOf(right)))
}

// 盘符：`C:\ws` 与盘根 `C:\` 都算（后者归一后是裸 `c:`），否则盘根视图会被误判成「没有盘符」。
const driveOf = (path: string): string => /^([a-z]:)(?:[\\/]|$)/i.exec(path)?.[1]?.toLowerCase() ?? ''

/**
 * 新建一个独立的 write-hold 上下文：自带的 `holds` Map 与日志出口，与其它实例互不可见。
 * 生产装配走模块级默认实例；测试 / 多装配需要隔离时各建一个。
 */
export function createWriteHolds() {
  const holds = new Map<string, HoldSlot>()
  let logSink: z.output<typeof LogSinkSchema> = () => {}
  const log = (event: string, fields: Record<string, unknown>): void => {
    try { logSink(event, fields) } catch { /* 日志失败不影响占位 */ }
  }

  /** 过期 owner 一律剔除；只剩过期 owner 的任务直接删除（过期 token 不得继续占路径）。 */
  const prune = (now: number): void => {
    for (const [id, hold] of holds) {
      for (const [token, owner] of hold.owners) if (owner.expiresAt <= now) hold.owners.delete(token)
      if (hold.owners.size === 0) holds.delete(id)
    }
  }

  /** 占住一个任务的写域；taskId 为空时不占位（返回 undefined）。 */
  const acquire = (options: WriteHoldAcquireOptions = {}): (WriteHoldOwner & { taskId: string }) | undefined => {
    const { taskId: id, ownerToken, targetDir, writeScopes, checkoutPath, ttlMs, now } = AcquireSchema.parse(options)
    if (id === '') return undefined
    const token = ownerToken === '' ? `anon:${id}:${now}:${Math.random().toString(36).slice(2, 8)}` : ownerToken
    const hold = holds.get(id) ?? { taskId: id, owners: new Map<string, WriteHoldOwner>() }
    holds.set(id, hold)
    const existing = hold.owners.get(token)
    const owner: WriteHoldOwner = {
      token,
      targetDir,
      writeScopes,
      checkoutPath,
      acquiredAt: existing?.acquiredAt ?? now,
      expiresAt: Math.max(now + ttlMs, existing?.expiresAt ?? 0),
    }
    hold.owners.set(token, owner)
    return { ...owner, taskId: id }
  }

  /** 带 `ownerToken`：只释放自己的 owner（清空才删任务）；不带：强制清空整个任务（只允许 stop/close/终态）。 */
  const release = (taskId: unknown, ownerToken?: unknown): boolean => {
    const id = LooseText.parse(taskId)
    const hold = holds.get(id)
    if (id === '' || hold === undefined) return false
    if (ownerToken === undefined) return holds.delete(id)
    const removed = hold.owners.delete(LooseText.parse(ownerToken))
    if (hold.owners.size === 0) holds.delete(id)
    return removed
  }

  /** 续期：只更新自己 token 的 `expiresAt`（心跳用；别的 owner 的到期时间不受影响）。 */
  const touch = (taskId: unknown, ownerToken: unknown, ttlMs?: number, now?: number): boolean => {
    const parsed = TouchSchema.parse({ taskId, ownerToken, ttlMs, now })
    const owner = holds.get(parsed.taskId)?.owners.get(parsed.ownerToken)
    if (owner === undefined) return false
    owner.expiresAt = Math.max(parsed.now + parsed.ttlMs, owner.expiresAt)
    return true
  }

  /** `acquire` + 定时心跳 + 幂等释放的组合子；`releaseFn` 是实际释放动作（通常绑定本实例的 release）。 */
  const withHold = (options: WriteHoldWithOptions = {}, releaseFn: () => void = () => {}): (() => void) => {
    const { heartbeatMs, onReleaseError, ...acquireOptions } = WithHoldSchema.parse(options)
    // 心跳必须用 acquire 实际生成的 token（不传 ownerToken 时是匿名 token），否则 hold 到 TTL 就失效。
    const token = acquire(acquireOptions)?.token ?? acquireOptions.ownerToken
    const heartbeat = setInterval(() => {
      try { touch(acquireOptions.taskId, token) } catch { /* 续期失败只影响 TTL */ }
    }, heartbeatMs)
    heartbeat.unref?.()
    let released = false
    return () => {
      if (released) return
      released = true
      clearInterval(heartbeat)
      try { releaseFn() } catch (error) { onReleaseError?.(error) }
    }
  }

  /** 当前有效的 hold 视图（顺手剔除过期 owner）；同一 taskId 可能有多条并列视图。 */
  const activeHolds = (now = Date.now()): WriteHoldView[] => {
    prune(now)
    const views: WriteHoldView[] = []
    for (const hold of holds.values()) {
      const taskViews: WriteHoldView[] = []
      for (const component of componentsOf([...hold.owners.values()])) {
        const tokens = component.map(owner => owner.token)
        const values = component.map(owner => ({ targetDir: owner.targetDir, checkoutPath: owner.checkoutPath }))
        if (component.length === 1) {
          taskViews.push(viewOf(hold.taskId, component))
          continue
        }
        const target = widestPath(values.map(value => value.targetDir))
        const checkout = widestPath(values.map(value => value.checkoutPath))
        if (target.ok && checkout.ok) {
          log('write-hold.merge', { taskId: hold.taskId, detail: { tokens, values, chosen: { targetDir: target.value, checkoutPath: checkout.value }, reason: 'overlap-merged' } })
          taskViews.push(viewOf(hold.taskId, component))
          continue
        }
        // 组件内有路径但没有唯一祖先（异常形状）：拆成每条 owner 一个子视图，宁可少并一条，不多拦一片。
        log('write-hold.split', { taskId: hold.taskId, detail: { tokens, values: values.map(value => value.targetDir), chosen: null, reason: 'split-no-common-ancestor' } })
        for (const owner of component) taskViews.push(viewOf(hold.taskId, [owner]))
      }
      if (taskViews.length > 1) {
        const drives = new Set(taskViews.flatMap(view => [driveOf(normalizePath(view.targetDir)), driveOf(normalizePath(view.checkoutPath))]).filter(drive => drive !== ''))
        log('write-hold.parallel-views', { taskId: hold.taskId, detail: { views: taskViews.length, drives: [...drives], reason: drives.size > 1 ? 'cross-drive' : 'no-overlap' } })
      }
      views.push(...taskViews)
    }
    return views
  }

  /** hold 的每条 owner 明细（诊断/测试用；不含过期项）。 */
  const owners = (taskId: unknown, now = Date.now()): WriteHoldOwner[] => {
    prune(now)
    return [...(holds.get(LooseText.parse(taskId))?.owners.values() ?? [])].map(owner => ({ ...owner, writeScopes: [...owner.writeScopes] }))
  }

  /** 任务此刻是否仍被 hold（动作层只问这个，不直接碰 `activeHolds`）。 */
  const isHeld = (taskId: unknown, now = Date.now()): boolean => {
    prune(now)
    return holds.has(LooseText.parse(taskId))
  }

  return {
    acquire, release, touch, withHold, activeHolds, owners, isHeld,
    count: (): number => holds.size,
    reset: (): void => { holds.clear() },
    setLogger: (sink: unknown): void => { logSink = LogSinkSchema.parse(sink) },
  }
}

// 默认实例：生产路径（guard / 工具 / 面板 / 自动续跑 / 结算）共用这一份，下面的导出都转调它。
const defaultWriteHolds = createWriteHolds()

export function setWriteHoldLogger(sink: unknown): void {
  defaultWriteHolds.setLogger(sink)
}
export function acquireWriteHold(options?: WriteHoldAcquireOptions): (WriteHoldOwner & { taskId: string }) | undefined {
  return defaultWriteHolds.acquire(options)
}
export function releaseWriteHold(taskId: unknown, ownerToken?: unknown): boolean {
  return defaultWriteHolds.release(taskId, ownerToken)
}
export function touchWriteHold(taskId: unknown, ownerToken: unknown, ttlMs?: number, now?: number): boolean {
  return defaultWriteHolds.touch(taskId, ownerToken, ttlMs, now)
}
export function withWriteHold(options?: WriteHoldWithOptions, release?: () => void): () => void {
  return defaultWriteHolds.withHold(options, release)
}
export function activeWriteHolds(now = Date.now()): WriteHoldView[] {
  return defaultWriteHolds.activeHolds(now)
}
export function writeHoldOwners(taskId: unknown, now = Date.now()): WriteHoldOwner[] {
  return defaultWriteHolds.owners(taskId, now)
}
export function isWriteHeld(taskId: unknown, now = Date.now()): boolean {
  return defaultWriteHolds.isHeld(taskId, now)
}
export const writeHoldCount = (): number => defaultWriteHolds.count()
export function __resetHolds(): void {
  defaultWriteHolds.reset()
}
export function heldTaskView(hold: WriteHoldView): HeldTaskView {
  return HeldTaskViewSchema.parse({ id: hold.taskId, target_dir: hold.targetDir, write_scopes: hold.writeScopes, worktree_path: hold.checkoutPath, status: 'running', read_only: false })
}

// 写域瞬时占位（write-hold）：追问 / 续跑 / 批准在「guard 通过」与「真正投递」之间要先占住目标，
// 否则 `await send` 的窗口里另一条 `task_create` 能通过判定，两个子会话同时写同一份工作树。
//
// 为什么是内存 hold 而不是「先迁 running」：
// - `running → done` 没有合法回边（`status-facts.js` 已刻意删死边），resume 的 `done(timeout)` 来源
//   无法「先迁 running 再回滚」；
// - 保持既有纪律「**投递成功才迁状态**」：失败时状态与死因原样保留，不需要新的回滚分支；
// - hold 只是「这 120 秒内这个 taskId 占着这些路径」，不污染台账、不新增状态、重启即清（无残留）。
//
// 引用计数（P0-3，v6 规格）：
// - 每个 hold 按 **ownerToken** 记账（工具 `tool:<callId>`、面板 `panel:<requestId>`）；同一 task 的
//   工具投递与面板投递**互不覆盖**：先 release 一侧，另一侧仍占着（否则 finally 一次就误放）。
// - 过期 owner 在读取时剔除（`expiresAt <= now`），只剩过期 owner 的 hold 直接删除——过期 token 不得继续占路径。
// - 合并：**仅路径重叠才合并**（`C:\a\b` + `C:\a\c` 不得合成 `C:\a` 去误拦 `C:\a\d`），不重叠就并列视图；
//   跨盘符天然并列。`activeWriteHolds` 因此返回**数组**，同一 taskId 可能出现多条视图。
//
// 展开成「虚拟任务」后交给 write/guard 的既有谓词（`occupiesTarget` / `occupiesCheckout` 等），
// 所以判定函数一行都不用改：hold 的 status 固定 `running`（活跃且未交付），read_only=false。
//
// 状态归属：hold 表与日志出口是**实例状态**，不再是裸的模块级变量。模块级 `defaultWriteHolds` 是
// 默认实例，面向生产的导出（`acquireWriteHold` / `activeWriteHolds` / `setWriteHoldLogger` …）全部
// 转调它，现有调用方无需改动；需要互不可见的 hold 表（测试、多装配）用 `createWriteHolds()` 各建一个实例。
import { sep } from 'node:path'
import { normalizePath as normalizedPath, normalizeScope, pathsOverlap } from './paths.ts'
import { text } from '../../../kernel/src/util.ts'

const DEFAULT_WRITE_HOLD_TTL_MS = 120_000
/** 投递期间续期 hold 的心跳间隔（`await send` 可能跨多秒，TTL 靠心跳续上）。 */
const HOLD_HEARTBEAT_MS = 30_000

/** 一个持有者（按 ownerToken 记账）：占住的路径、写域与到期时间。 */
export interface WriteHoldOwner {
  token: string
  targetDir: string
  writeScopes: string[]
  checkoutPath: string
  acquiredAt: number
  expiresAt: number
}

/** 对外 hold 视图（`activeHolds` 的元素；同一 taskId 可能有多条并列视图）。 */
export interface WriteHoldView {
  taskId: string
  targetDir: string
  writeScopes: string[]
  checkoutPath: string
  expiresAt: number
  ownerCount: number
  ownerTokens: string[]
}

/** `acquire` 的入参（外部输入按 unknown 收，内部用 `text` / `normalizeScope` 守卫）。 */
export interface WriteHoldAcquireOptions {
  taskId?: unknown
  ownerToken?: unknown
  targetDir?: unknown
  writeScopes?: unknown
  checkoutPath?: unknown
  ttlMs?: number
  now?: number
}

/** `withHold` 的入参：acquire 的参数外加心跳间隔与释放失败回调。 */
export interface WriteHoldWithOptions extends WriteHoldAcquireOptions {
  heartbeatMs?: number
  onReleaseError?: (error: unknown) => void
}

/** 一个 write-hold 上下文（`createWriteHolds()` 的返回）。 */
export interface WriteHoldSet {
  acquire: (options?: WriteHoldAcquireOptions) => (WriteHoldOwner & { taskId: string }) | undefined
  release: (taskId: unknown, ownerToken?: unknown) => boolean
  touch: (taskId: unknown, ownerToken: unknown, ttlMs?: number, now?: number) => boolean
  withHold: (options?: WriteHoldWithOptions, releaseFn?: () => void) => () => void
  activeHolds: (now?: number) => WriteHoldView[]
  owners: (taskId: unknown, now?: number) => WriteHoldOwner[]
  isHeld: (taskId: unknown, now?: number) => boolean
  count: () => number
  reset: () => void
  setLogger: (sink: unknown) => void
}

/** hold → 虚拟任务行（只实现判定用到的字段，别假装是台账行）。 */
export interface HeldTaskView {
  id: string
  target_dir: string
  write_scopes: string[]
  worktree_path: string
  status: 'running'
  read_only: false
}

/** 内部视图：带「组件内是否存在唯一祖先」标记（`_` 前缀字段不对外承诺）。 */
interface HoldView extends WriteHoldView {
  _targetAncestor: boolean
  _checkoutAncestor: boolean
}

/** 一个 taskId 的 hold 槽：按 ownerToken 记账。 */
interface HoldSlot {
  taskId: string
  owners: Map<string, WriteHoldOwner>
}

// 路径 / 写域归一口径与 write/guard 共用同一份叶子模块 `./paths.ts`（`normalizePath` / `pathsOverlap` /
// `normalizeScope`）：guard 依赖本模块的 `heldTaskView`，反向 import 会成环，所以口径放在既不依赖
// guard 也不依赖 hold 的 `paths.ts` 里，两边都从那里取。
const normalizeScopes = (scopes: unknown): string[] => {
  const list = (Array.isArray(scopes) ? scopes : [])
    .map(normalizeScope)
    .filter(scope => scope !== '')
  return [...new Set(list)]
}

/**
 * 组件内取「最宽」的路径（是所有其它路径的祖先）；不存在这样的唯一祖先时 `ok:false`（调用方拆子视图）。
 */
const widestPath = (values: readonly unknown[]): { ok: boolean, value: string } => {
  const pairs = values
    .map(value => ({ raw: text(value), norm: normalizedPath(value) }))
    .filter(pair => pair.norm !== '')
  if (pairs.length <= 1) return { ok: true, value: pairs[0]?.raw ?? '' }
  const candidates = pairs.filter(pair => pairs.every(other => other.norm === pair.norm || other.norm.startsWith(`${pair.norm}${sep}`)))
  if (candidates.length === 0) return { ok: false, value: '' }
  candidates.sort((left, right) => left.norm.length - right.norm.length)
  // 上面已排除空数组。
  return { ok: true, value: candidates[0]!.raw }
}

const viewOf = (taskId: string, owners: readonly WriteHoldOwner[]): HoldView => {
  const target = widestPath(owners.map(owner => owner.targetDir))
  const checkout = widestPath(owners.map(owner => owner.checkoutPath))
  const scopes = [...new Set(owners.flatMap(owner => owner.writeScopes))]
  return {
    taskId,
    targetDir: target.value,
    writeScopes: scopes,
    checkoutPath: checkout.value,
    expiresAt: Math.max(...owners.map(owner => owner.expiresAt)),
    ownerCount: owners.length,
    ownerTokens: owners.map(owner => owner.token),
    // 内部标记（不对外承诺）：false = 组件内不存在唯一祖先，调用方拆子视图。
    _targetAncestor: target.ok,
    _checkoutAncestor: checkout.ok,
  }
}

/** 把同一 task 的 owner 按「路径重叠」分组（重叠才有资格合并）。 */
const componentsOf = (owners: readonly WriteHoldOwner[]): WriteHoldOwner[][] => {
  const parent = owners.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    // parent 与 owners 同长，下标由并查集自身维护。
    while (parent[root]! !== root) root = parent[root]!
    let cursor = index
    while (parent[cursor]! !== cursor) {
      const next = parent[cursor]!
      parent[cursor] = root
      cursor = next
    }
    return root
  }
  const union = (left: number, right: number): void => {
    const a = find(left)
    const b = find(right)
    if (a !== b) parent[b] = a
  }
  for (let i = 0; i < owners.length; i += 1) {
    for (let j = i + 1; j < owners.length; j += 1) {
      // 双下标都受 owners.length 约束。
      if (pathsOverlap(owners[i]!.targetDir, owners[j]!.targetDir)
        || pathsOverlap(owners[i]!.checkoutPath, owners[j]!.checkoutPath)) {
        union(i, j)
      }
    }
  }
  const groups = new Map<number, WriteHoldOwner[]>()
  owners.forEach((owner, index) => {
    const root = find(index)
    const list = groups.get(root) ?? []
    list.push(owner)
    groups.set(root, list)
  })
  return [...groups.values()]
}

// 盘符：`C:\ws` 与盘根 `C:\` 都算（后者被 normalizePath 去掉尾部分隔符后就是裸 `c:`），
// 否则盘根视图会被误判成「没有盘符」，把跨盘符并列误报成 no-overlap。
const driveOf = (path: string): string => {
  const match = /^([a-z]:)(?:[\\/]|$)/i.exec(path)
  // 正则含第一捕获组，匹配成功时必然存在。
  return match === null ? '' : match[1]!.toLowerCase()
}

// 去掉内部标记后的对外视图（`_` 前缀字段不对外承诺）。
const publicView = ({ _targetAncestor, _checkoutAncestor, ...view }: HoldView): WriteHoldView => view

/**
 * 新建一个独立的 write-hold 上下文：自带的 `holds` Map 与日志出口，与其它实例互不可见。
 *
 * 生产装配走模块级默认实例（下面的导出全部转调它）；测试 / 多装配需要隔离时各建一个。
 */
export function createWriteHolds(): WriteHoldSet {
  // taskId → { taskId, owners: Map<ownerToken, {token,targetDir,writeScopes,checkoutPath,acquiredAt,expiresAt}> }
  const holds = new Map<string, HoldSlot>()
  // 诊断日志出口（index.js 注入 logger；未注入时静默）。合并/并列视图只在这里留痕，不影响判定。
  let logSink: (event: string, fields: Record<string, unknown>) => void = () => {}
  const log = (event: string, fields: Record<string, unknown>): void => {
    try { logSink(event, fields) } catch { /* 日志失败不影响占位 */ }
  }

  /** 剔除过期 owner（只剩过期 owner 的 hold 直接删除）；返回仍存活的 hold 列表。 */
  const liveHolds = (now: number): HoldSlot[] => {
    const live: HoldSlot[] = []
    for (const [id, hold] of holds) {
      for (const [token, owner] of hold.owners) {
        if (owner.expiresAt <= now) hold.owners.delete(token)
      }
      if (hold.owners.size === 0) {
        holds.delete(id)
        continue
      }
      live.push(hold)
    }
    return live
  }

  /**
   * 占住一个任务的写域（语义同 `acquireWriteHold`：`ownerToken` 缺省时生成一次性 token）。
   * @returns 归一后的 owner 视图；taskId 非法时返回 undefined（不占位）。
   */
  const acquire = ({
    taskId,
    ownerToken,
    targetDir,
    writeScopes = [],
    checkoutPath = '',
    ttlMs = DEFAULT_WRITE_HOLD_TTL_MS,
    now = Date.now(),
  }: WriteHoldAcquireOptions = {}): (WriteHoldOwner & { taskId: string }) | undefined => {
    const id = text(taskId)
    if (id === '') return undefined
    const ttl = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_WRITE_HOLD_TTL_MS
    const token = text(ownerToken) === '' ? `anon:${id}:${now}:${Math.random().toString(36).slice(2, 8)}` : text(ownerToken)
    let hold = holds.get(id)
    if (hold === undefined) {
      hold = { taskId: id, owners: new Map() }
      holds.set(id, hold)
    }
    const existing = hold.owners.get(token)
    const expiresAt = Math.max(now + ttl, existing?.expiresAt ?? 0)
    const owner: WriteHoldOwner = {
      token,
      targetDir: text(targetDir),
      writeScopes: normalizeScopes(writeScopes),
      checkoutPath: text(checkoutPath),
      acquiredAt: existing?.acquiredAt ?? now,
      expiresAt,
    }
    hold.owners.set(token, owner)
    return { ...owner, taskId: id }
  }

  /**
   * 释放占位（幂等：没有也当成功）。
   * - 带 `ownerToken`：只释放自己的 owner；owner 清空才删 hold；
   * - 不带 `ownerToken`：强制清空整个任务（**只允许** stop/close/终态）。
   */
  const release = (taskId: unknown, ownerToken?: unknown): boolean => {
    const id = text(taskId)
    if (id === '') return false
    const hold = holds.get(id)
    if (hold === undefined) return false
    if (ownerToken === undefined) return holds.delete(id)
    const token = text(ownerToken)
    if (token === '') return false
    const removed = hold.owners.delete(token)
    if (hold.owners.size === 0) holds.delete(id)
    return removed
  }

  /** 续期：只更新自己 token 的 `expiresAt`（心跳用；别的 owner 的到期时间不受影响）。 */
  const touch = (taskId: unknown, ownerToken: unknown, ttlMs = DEFAULT_WRITE_HOLD_TTL_MS, now = Date.now()): boolean => {
    const id = text(taskId)
    const token = text(ownerToken)
    if (id === '' || token === '') return false
    const hold = holds.get(id)
    if (hold === undefined) return false
    const owner = hold.owners.get(token)
    if (owner === undefined) return false
    const ttl = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_WRITE_HOLD_TTL_MS
    owner.expiresAt = Math.max(now + ttl, owner.expiresAt)
    return true
  }

  /**
   * `acquire` + 定时心跳 + **幂等释放**的组合子（语义同 `withWriteHold`）。
   * @param options acquire 的参数外加 `heartbeatMs` / `onReleaseError`
   * @param releaseFn 实际释放动作（通常绑定本实例自己的 release）
   * @returns 幂等释放：重复调用只释放一次。
   */
  const withHold = ({
    taskId,
    ownerToken,
    targetDir,
    writeScopes,
    checkoutPath,
    ttlMs,
    now,
    heartbeatMs = HOLD_HEARTBEAT_MS,
    onReleaseError,
  }: WriteHoldWithOptions = {}, releaseFn: () => void = () => {}): (() => void) => {
    // 必须用 acquire **实际生成**的 token 续期：不传 ownerToken 时 acquire 会造一个匿名 token，
    // 若心跳仍拿原始的 undefined 去 touch，这条 hold 到 TTL 就失效（先前就是这么漏的）。
    const held = acquire({ taskId, ownerToken, targetDir, writeScopes, checkoutPath, ttlMs, now })
    const token = held?.token ?? ownerToken
    const interval = typeof heartbeatMs === 'number' && Number.isFinite(heartbeatMs) && heartbeatMs > 0 ? heartbeatMs : HOLD_HEARTBEAT_MS
    const heartbeat = setInterval(() => {
      try { touch(taskId, token) } catch { /* 续期失败只影响 TTL */ }
    }, interval)
    heartbeat.unref?.()
    let released = false
    return () => {
      if (released) return
      released = true
      clearInterval(heartbeat)
      try {
        releaseFn()
      } catch (error) {
        onReleaseError?.(error)
      }
    }
  }

  /**
   * 当前有效的 hold 视图（顺手剔除过期 owner）；同一 taskId 可能有多条视图。
   */
  const activeHolds = (now = Date.now()): WriteHoldView[] => {
    const views: WriteHoldView[] = []
    for (const hold of liveHolds(now)) {
      const components = componentsOf([...hold.owners.values()])
      const taskViews: HoldView[] = []
      for (const component of components) {
        const view = viewOf(hold.taskId, component)
        if (component.length > 1 && (view._targetAncestor !== true || view._checkoutAncestor !== true)) {
          // 组件内有路径但没有唯一祖先（异常形状）：拆成每条 owner 一个子视图，宁可少并一条，不多拦一片。
          log('write-hold.split', {
            taskId: hold.taskId,
            detail: { tokens: component.map(owner => owner.token), values: component.map(owner => owner.targetDir), chosen: null, reason: 'split-no-common-ancestor' },
          })
          for (const owner of component) taskViews.push(viewOf(hold.taskId, [owner]))
          continue
        }
        if (component.length > 1) {
          log('write-hold.merge', {
            taskId: hold.taskId,
            detail: {
              tokens: component.map(owner => owner.token),
              values: component.map(owner => ({ targetDir: owner.targetDir, checkoutPath: owner.checkoutPath })),
              chosen: { targetDir: view.targetDir, checkoutPath: view.checkoutPath },
              reason: 'overlap-merged',
            },
          })
        }
        taskViews.push(view)
      }
      if (taskViews.length > 1) {
        const drives = new Set(taskViews.flatMap(view => [driveOf(normalizedPath(view.targetDir)), driveOf(normalizedPath(view.checkoutPath))]).filter(drive => drive !== ''))
        log('write-hold.parallel-views', {
          taskId: hold.taskId,
          detail: { views: taskViews.length, drives: [...drives], reason: drives.size > 1 ? 'cross-drive' : 'no-overlap' },
        })
      }
      views.push(...taskViews.map(publicView))
    }
    return views
  }

  /** hold 的每条 owner 明细（诊断/测试用；不含过期项）。 */
  const owners = (taskId: unknown, now = Date.now()): WriteHoldOwner[] => {
    const hold = holds.get(text(taskId))
    if (hold === undefined) return []
    return [...hold.owners.values()]
      .filter(owner => owner.expiresAt > now)
      .map(owner => ({ ...owner, writeScopes: [...owner.writeScopes] }))
  }

  /** 任务此刻是否仍被 hold（动作层只问这个，不直接碰 `activeHolds`）。 */
  const isHeld = (taskId: unknown, now = Date.now()): boolean => {
    const hold = holds.get(text(taskId))
    if (hold === undefined) return false
    for (const [token, owner] of hold.owners) {
      if (owner.expiresAt <= now) hold.owners.delete(token)
    }
    if (hold.owners.size === 0) {
      holds.delete(text(taskId))
      // 全部 owner 都过期 = 已经不被占：旧实现删空后仍 return true，会让「过期剔除」多误判一次。
      return false
    }
    return true
  }

  /** 当前 hold 数量（按任务，不按 owner）。 */
  const count = (): number => holds.size

  /** 测试用：清空本实例的全部 hold。 */
  const reset = (): void => {
    holds.clear()
  }

  /** 接上诊断日志出口；非函数视为「静默」。 */
  const setLogger = (sink: unknown): void => {
    logSink = typeof sink === 'function' ? sink as (event: string, fields: Record<string, unknown>) => void : () => {}
  }

  return { acquire, release, touch, withHold, activeHolds, owners, isHeld, count, reset, setLogger }
}

// 默认实例：生产路径（guard / 工具 / 面板 / 自动续跑 / 结算）共用这一份，下面的导出都转调它。
const defaultWriteHolds = createWriteHolds()

/** 接上诊断日志出口（index.js 启动时调一次）；作用在默认实例上。 */
export function setWriteHoldLogger(sink: unknown): void {
  defaultWriteHolds.setLogger(sink)
}

// —— 兼容导出：保持既有名字与行为，全部委托给默认实例 ——

/** 占住一个任务的写域（默认实例）。 */
export function acquireWriteHold(options?: WriteHoldAcquireOptions): (WriteHoldOwner & { taskId: string }) | undefined {
  return defaultWriteHolds.acquire(options)
}

/** 释放占位（默认实例；`ownerToken` 缺省 = 强制清空整条任务）。 */
export function releaseWriteHold(taskId: unknown, ownerToken?: unknown): boolean {
  return defaultWriteHolds.release(taskId, ownerToken)
}

/** 续期（默认实例）。 */
export function touchWriteHold(taskId: unknown, ownerToken: unknown, ttlMs?: number, now?: number): boolean {
  return defaultWriteHolds.touch(taskId, ownerToken, ttlMs, now)
}

/** acquire + 心跳 + 幂等释放的组合子（默认实例）。 */
export function withWriteHold(options?: WriteHoldWithOptions, release?: () => void): () => void {
  return defaultWriteHolds.withHold(options, release)
}

/** 当前有效的 hold 视图（默认实例）。 */
export function activeWriteHolds(now = Date.now()): WriteHoldView[] {
  return defaultWriteHolds.activeHolds(now)
}

/** hold 的每条 owner 明细（默认实例；不含过期项）。 */
export function writeHoldOwners(taskId: unknown, now = Date.now()): WriteHoldOwner[] {
  return defaultWriteHolds.owners(taskId, now)
}

/** 任务此刻是否仍被 hold（默认实例）。 */
export function isWriteHeld(taskId: unknown, now = Date.now()): boolean {
  return defaultWriteHolds.isHeld(taskId, now)
}

/** 测试 / 诊断用：默认实例当前 hold 数量（按任务，不按 owner）。 */
export const writeHoldCount = (): number => defaultWriteHolds.count()

/** 测试用：清空默认实例的全部 hold（避免用例之间互相污染）。 */
export function __resetHolds(): void {
  defaultWriteHolds.reset()
}

/** hold → 虚拟任务行（只实现判定用到的字段，别假装是台账行）。 */
export function heldTaskView(hold: WriteHoldView): HeldTaskView {
  return {
    id: hold.taskId,
    target_dir: hold.targetDir,
    write_scopes: hold.writeScopes,
    worktree_path: hold.checkoutPath,
    status: 'running',
    read_only: false,
  }
}

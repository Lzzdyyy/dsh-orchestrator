// 任务依赖：只允许依赖已存在的任务；创建时把未就绪的任务放进 waiting_dep，
// 依赖完成后再晋升为 pending 入队；依赖失败/丢失则向下游传播失败。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { getTask, listTasks, recentMessages, transition, type Task } from './ledger.ts'
import { taskLabelWithRef } from '../../kernel/src/task/label.ts'
// 版本 B《ID 出口网关》：依赖既可以写台账编号，也可以写引用（tk-）——回执/brief 里给的是 tk-，
// 协调者照着抄进 dependsOn 必须能用，否则任务链直接断掉。两种值都归一成台账 id 再落库。
import { resolveTaskInput } from '../../kernel/src/task/ref.ts'
import { statusLabel } from '../../kernel/src/state.ts'
import type { TaskStatus } from '../../kernel/src/status-facts.ts'
// P1-C 文案单源：「已交付待确认」这个状态名只在 kernel/src/copy.ts 定义。
import { DELIVERY_LINES } from '../../kernel/src/copy.ts'

const FAILED_DEP: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['failed', 'cancelled', 'orphaned'])
const MAX_DEPENDS = 20

/** `dependsOn` 入参（工具边界）：缺省 = 没有依赖；给了就必须是任务引用字符串数组。 */
const DependsInput = z.array(
  z.string({ error: 'dependsOn 里每一项都必须是任务引用字符串（tk-xxxxxx）' }),
  { error: 'dependsOn 必须是任务引用数组（tk-xxxxxx，也接受台账编号）' },
)
/** 归一后的台账 id 清单：上限按**去重后**计，与旧口径一致。 */
const DependsIds = z.array(z.string()).max(MAX_DEPENDS, { error: `dependsOn 最多 ${MAX_DEPENDS} 个任务` })
/** 台账 `depends_on` 列（历史行可能留数字）：坏元素单独丢弃（不整列作废），统一成字符串 id。 */
const DependsOnRead = z.array(z.unknown()).catch([]).transform(items =>
  items.flatMap(id => (typeof id === 'string' || typeof id === 'number' ? [String(id)] : [])))
/** 依赖判定只读任务行的这一列（台账 Task 与测试夹具都满足）。 */
const DependsTask = z.object({ depends_on: z.unknown().optional() })
/** 前置任务摘要块只读产物路径。 */
const ArtifactsRead = z.array(z.object({ path: z.string() })).catch([])

export type DependsTaskLike = z.infer<typeof DependsTask>

/** 依赖校验结果：通过给归一后的台账 id；不通过给可读原因。 */
export type ValidateDependsResult = { ok: true; ids: string[] } | { ok: false; error: string }

/** `dependencyState` 的判定结果。 */
export interface DependencyState { deps: Task[]; missing: Array<{ id: string }>; failed: Task[]; ready: boolean }

/** waiting_dep 单任务该走哪条路（纯判定结果）。 */
export type DependencyDecision = 'fail-missing' | 'fail-failed' | 'wait' | 'defer' | 'promote'

/** `promoteDependents` 的端口（入队 / 日志 / 晋升前写域判定）。 */
export interface PromoteDependentsOptions {
  enqueue?: (id: string) => unknown; log?: (event: string, fields?: Record<string, unknown>) => void; canPromote?: (task: Task) => boolean
}

/** `promoteDependents` 的返回值：本轮晋升 / 失败 / 被写域推迟的任务 id。 */
export interface PromoteDependentsResult { promoted: string[]; failed: string[]; deferred: string[] }

/**
 * 摘要：只取第一行、去首尾空白，超长截断加省略号。
 *
 * 这里是**唯一实现**（`tools/shared.ts` 那份默认上限 40 的同名副本从这里取；别直接 re-export——
 * `task-list.ts` 有两处依赖默认上限 40）。`panel-actions.ts` 的同名小工具**不合并**：它把全部空白
 * 压成一个空格（跨行摘要），与这里「只取第一行」语义不同。
 */
export const short = (value: unknown, max = 100): string => {
  const text = (String(value ?? '').split('\n')[0] ?? '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 校验 dependsOn：去重、最多 20 条、必须存在，且不能依赖已经失败/取消/丢失的任务。
 * 每一项可以是台账编号，也可以是任务引用（tk-xxxxxx）；**归一成台账 id 再返回**（落库统一口径）。
 */
export function validateDepends(db: DatabaseSync, values: unknown): ValidateDependsResult {
  if (values === undefined || values === null) return { ok: true, ids: [] }
  const parsed = DependsInput.safeParse(values)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'dependsOn 不合法' }
  const ids: string[] = []
  for (const value of parsed.data) {
    const trimmed = value.trim()
    if (trimmed === '') continue
    const resolved = resolveTaskInput(db, trimmed)
    if (resolved?.ok === false) return { ok: false, error: '前置任务引用无效：找不到这个任务，用 task_query 看任务的名称与引用' }
    if (resolved?.ok === true && !ids.includes(resolved.taskId)) ids.push(resolved.taskId)
  }
  const bounded = DependsIds.safeParse(ids)
  if (!bounded.success) return { ok: false, error: bounded.error.issues[0]?.message ?? `dependsOn 最多 ${MAX_DEPENDS} 个任务` }
  for (const id of ids) {
    const task = getTask(db, id)
    if (task === undefined) return { ok: false, error: '前置任务引用无效：找不到这个任务，用 task_query 看任务的名称与引用' }
    if (FAILED_DEP.has(task.status)) {
      return { ok: false, error: `前置任务「${taskLabelWithRef(task)}」当前是${statusLabel(task.status)}，不能作为依赖；先 task_message({ action: 'retry' }) 或新建一个可用的前置任务` }
    }
  }
  return { ok: true, ids }
}

/** 依赖状态：missing（不存在）/ failed（终态失败）/ ready（全部 done）。 */
export function dependencyState(db: DatabaseSync, task: DependsTaskLike | null | undefined): DependencyState {
  const ids = DependsOnRead.parse(task?.depends_on)
  const deps: Task[] = []
  const missing: Array<{ id: string }> = []
  const failed: Task[] = []
  for (const id of ids) {
    const dep = getTask(db, id)
    if (dep === undefined) missing.push({ id })
    else {
      deps.push(dep)
      if (FAILED_DEP.has(dep.status)) failed.push(dep)
    }
  }
  return { deps, missing, failed, ready: ids.length === 0 || (missing.length === 0 && deps.every(dep => dep.status === 'done')) }
}

/**
 * 单个 waiting_dep 任务的判定（纯）：只回答「该走哪条路」，写库 / 入队 / 日志全留在调用点。
 * `blockedByWriteDomain` 是**惰性**回调：只有依赖全部就绪（ready）时才调用——缺前置 / 前置失败 /
 * 还没就绪的任务根本不会去问写域。
 */
function promoteDecision(state: DependencyState, blockedByWriteDomain: () => boolean): DependencyDecision {
  if (state.missing.length > 0) return 'fail-missing'
  if (state.failed.length > 0) return 'fail-failed'
  if (!state.ready) return 'wait'
  return blockedByWriteDomain() === true ? 'defer' : 'promote'
}

/**
 * 把 waiting_dep 任务推进到 pending（依赖全 done）或 failed（依赖失败/丢失）；循环到稳定，
 * 才能把失败沿依赖链传播下去。
 *
 * `canPromote(task)`（可选，C 链可靠推进）：晋升**前**再判一次写域——目标目录还被活跃任务占着就
 * **不迁移、不入队**，收进返回值的 `deferred`（任务留在 `waiting_dep`，下游不连坐），释放后下一次
 * pump 再晋升。不传回调 = 旧行为（只看依赖是否 done）。
 */
export function promoteDependents(
  db: DatabaseSync,
  { enqueue = () => {}, log = () => {}, canPromote }: PromoteDependentsOptions = {},
): PromoteDependentsResult {
  const promoted: string[] = []
  const failed: string[] = []
  const deferred: string[] = []
  for (let pass = 0; pass < 20; pass += 1) {
    const waiting = listTasks(db).filter(task => task.status === 'waiting_dep')
    if (waiting.length === 0) break
    let changed = false
    for (const task of waiting) {
      const state = dependencyState(db, task)
      const decision = promoteDecision(state, () => typeof canPromote === 'function' && canPromote(task) === false)
      const dependsOn = { dependsOn: task.depends_on }
      if (decision === 'wait') continue
      if (decision === 'defer') {
        deferred.push(task.id)
        log('task.dep.deferred', { taskId: task.id, detail: { reason: 'write-domain', ...dependsOn } })
      } else if (decision === 'promote') {
        transition(db, task.id, 'pending')
        enqueue(task.id)
        promoted.push(task.id)
        changed = true
        log('task.dep.ready', { taskId: task.id, detail: dependsOn })
      } else {
        // 用户面零裸编号：缺前置时**不**把 id 写进原因（它还会出现在 task_status 的「原因」行）。
        const reason = decision === 'fail-missing'
          ? `前置任务已不存在（可能被删除）：${state.missing.length} 个`
          : `前置任务未完成：${state.failed.map(dep => `「${taskLabelWithRef(dep)}」（${statusLabel(dep.status)}）`).join('、')}`
        transition(db, task.id, 'failed', { error: reason })
        failed.push(task.id)
        changed = true
        log('task.dep.failed', {
          taskId: task.id,
          detail: decision === 'fail-missing' ? { reason, missing: state.missing.map(item => item.id) } : { reason },
        })
      }
    }
    if (!changed) break
  }
  return { promoted, failed, deferred }
}

/**
 * 还在 `waiting_dep`、且依赖里包含这个任务的下游（只读）。链式自动放行的唯一判据是「有没有下游在等」，
 * 这里只按台账现读，不猜「将来会不会有人建下游」。返回下游任务的台账 id。
 */
export function listWaitingDependents(db: DatabaseSync, taskId: unknown): string[] {
  const id = String(taskId ?? '')
  if (id === '') return []
  return listTasks(db)
    .filter(task => task.status === 'waiting_dep' && DependsOnRead.parse(task.depends_on).includes(id))
    .map(task => task.id)
}

/** 前置任务摘要块：task_detail 现读时用（创建时依赖可能还没完成，所以按当前台账渲染）。 */
export function upstreamBrief(db: DatabaseSync, dependsOn: unknown): string {
  const ids = DependsOnRead.parse(dependsOn)
  if (ids.length === 0) return ''
  const lines = ['【前置任务】']
  for (const id of ids) {
    const dep = getTask(db, id)
    if (dep === undefined) {
      lines.push(`- ${id}：不存在`)
      continue
    }
    const settled = dep.status === 'done' ? '已完成' : (dep.status === 'delivered' ? DELIVERY_LINES.state : `当前${statusLabel(dep.status)}`)
    const report = recentMessages(db, dep.id, 5).find(row => row.kind === 'report')
    const summary = report === undefined
      ? (dep.status === 'done' || dep.status === 'delivered' ? dep.goal : `（当前${statusLabel(dep.status)}）`)
      : String(report.rendered).replace(/^\[[^\]]+\]\s*/, '')
    lines.push(`- 任务「${dep.title}」${settled}：${short(summary)}`)
    const artifacts = ArtifactsRead.parse(dep.artifacts)
    if (artifacts.length > 0) lines.push(`  产物：${artifacts.slice(0, 8).map(item => item.path).join('、')}`)
  }
  const block = lines.join('\n')
  return block.length > 1600 ? `${block.slice(0, 1599)}…` : block
}

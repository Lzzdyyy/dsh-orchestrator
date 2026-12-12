// 同写域并发防护：两个**未隔离**的活跃任务写同一批文件 = 迟早互相覆盖。
//
// 口径（默认安全、可显式放宽）：
// - 建任务：新任务 target 与活跃未隔离任务的 target 相同或互相包含，或 writeScopes 重叠；
//   档位 `config.sameDirGuard` = require（默认拒绝）/ warn（只警告）/ off（关闭）；
//   四条显式出路：allowConcurrent、worktree 隔离、dependsOn 串行、先 close 旧任务。
// - 已交付（delivered）不占写域；只读任务不参与判定；隔离任务（requested/created/reused）在检出里跑，
//   不算冲突方；degraded（目标不是 git 仓库）仍在原工作树写，继续占目录。
// - 隔离任务重新拿写根：写域是它那份检出，只判「同一份检出」与「别人写进我的检出」，
//   原 target 不算（检出天生在仓库根内，父子包含不是同一份工作树）。
//
// 本模块只做纯计算与文案，不读库、不跑 git；全部判定收口在 `findConflicts` 一个纯函数里。
import { z } from 'zod'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { worktreeStatesWithout } from '../../../kernel/src/worktree/facts.ts'
import { statusLabel } from '../../../kernel/src/state.ts'
import { hasCap, type TaskStatus } from '../../../kernel/src/status-facts.ts'
import { loose } from '../../../runtime-core/src/write/boundary.ts'
import { heldTaskView, type WriteHoldView } from './hold.ts'
import { LooseText, ScopeText, normalizePath, pathWithin, pathsOverlap } from './paths.ts'

export { normalizePath, pathWithin, pathsOverlap }

/** 防护档位：require（默认，拒绝）/ warn（只警告）/ off（关闭）。 */
export const SAME_DIR_GUARD_MODES = Object.freeze(['require', 'warn', 'off'] as const)
export type SameDirGuardMode = (typeof SAME_DIR_GUARD_MODES)[number]
export const DEFAULT_SAME_DIR_GUARD: SameDirGuardMode = 'require'

/** 配置档位归一：非法值（含拼错）一律回落 require —— 默认必须安全。 */
const ModeSchema = loose(z.enum(SAME_DIR_GUARD_MODES), DEFAULT_SAME_DIR_GUARD)
export const guardModeOf = (value: unknown): SameDirGuardMode => ModeSchema.parse(value)

const isRow = (value: unknown): boolean => typeof value === 'object' && value !== null

/** 判定用的任务形状：台账行与 hold 展开的虚拟行都能直接传入（只声明判定真正读到的字段）。 */
const TaskLikeSchema = z.object({
  id: z.string(), status: z.custom<TaskStatus>(value => typeof value === 'string'),
  target_dir: z.string().nullish(), worktree_path: z.string().nullish(), worktree_state: z.string().nullish(),
  write_scopes: z.array(z.string()).optional(), depends_on: z.array(z.string()).optional(),
  read_only: z.boolean().optional(), brief: z.record(z.string(), z.unknown()).nullish(),
})
export type TaskLike = z.infer<typeof TaskLikeSchema>

/** hold 视图的判定形状（`WriteHoldView` 可直接传入；字段保持可选以便运行时守卫）。 */
const HoldViewLikeSchema = z.object({
  taskId: z.string().optional(), targetDir: z.string().optional(),
  writeScopes: z.array(z.string()).optional(), checkoutPath: z.string().optional(),
})
export type HoldViewLike = z.infer<typeof HoldViewLikeSchema>

const taskField = z.custom<TaskLike>(isRow)
/** 同 target 冲突：占用方任务 + 它的目标目录。 */
const TargetConflictSchema = z.object({ task: taskField, target: z.string() })
export type TargetConflict = z.infer<typeof TargetConflictSchema>
/** 写域冲突：占用方任务 + 重叠的写域（本次 / 对方）。 */
const ScopeConflictSchema = z.object({ task: taskField, scope: z.string(), other: z.string() })
export type ScopeConflict = z.infer<typeof ScopeConflictSchema>
/** 检出冲突：占用方任务 + 它占着的检出路径。 */
const CheckoutConflictSchema = z.object({ task: taskField, path: z.string() })
export type CheckoutConflict = z.infer<typeof CheckoutConflictSchema>

interface Conflicts { targets: TargetConflict[], scopes: ScopeConflict[], checkouts: CheckoutConflict[] }

/** 判定结果按 `action` 分叉成判别联合（两支字段相同，便于收窄与同源渲染）。 */
interface VerdictFields {
  mode: SameDirGuardMode
  targetConflicts: TargetConflict[]
  scopeConflicts: ScopeConflict[]
  note: string
  text: string
}
type VerdictOf<A extends 'pass' | 'reject'> = VerdictFields & { action: A }
/** 建任务判定的结果。 */
export type WriteGuardVerdict = VerdictOf<'pass'> | VerdictOf<'reject'>
/** 重新拿写根判定的结果（比建任务多一组检出冲突）。 */
export type RegrantVerdict = WriteGuardVerdict & { checkoutConflicts: CheckoutConflict[] }

/** 两个写域是否重叠（相等或一方是另一方的父目录）。 */
export function scopesOverlap(left: unknown, right: unknown): boolean {
  const a = ScopeText.parse(left)
  const b = ScopeText.parse(right)
  return a !== '' && b !== '' && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`))
}

/**
 * 「已隔离」状态：这些任务在独立检出目录里跑，不写原目录，因此既不算冲突方、也不该被拦。
 * `degraded` 不在此列（降级后仍在原工作树写）。这份列表是唯一事实来源，tools 判「新任务自己是否隔离」也引用它。
 */
export const ISOLATED_WORKTREE_STATES: readonly string[] = Object.freeze(worktreeStatesWithout('occupiesTarget'))

/** 隔离任务：在独立检出目录里跑，不算同写域。 */
export const isolatedTask = (task: TaskLike | null | undefined): boolean =>
  typeof task?.worktree_state === 'string' && ISOLATED_WORKTREE_STATES.includes(task.worktree_state)

/** 只读任务不写文件，不占写域。计划阶段虽然只读，但批准后会转可写，所以照常占。 */
const readOnlyTask = (task: TaskLike | null | undefined): boolean => task?.read_only === true

/** 已交付待确认：写根已释放，不再占写域（但会话还在、仍能被追问）。 */
export const deliveredTask = (task: TaskLike | null | undefined): boolean => task?.status === 'delivered'

/** 任务是否「占着」写域：写文件 ∧ 未隔离 ∧ 还没交付释放。 */
export const occupiesTarget = (task: TaskLike | null | undefined): boolean =>
  !readOnlyTask(task) && !isolatedTask(task) && !deliveredTask(task)

/** 追问视角的占用：`delivered` 也可能被追问重新拿到写根，判「能不能追问」时它仍是潜在写者。 */
export const occupiesTargetOnFollowup = (task: TaskLike | null | undefined): boolean =>
  !readOnlyTask(task) && !isolatedTask(task)

/** 任务对外的目标目录：优先 target_dir，退回 brief.target / brief.inheritedTarget（无 target 的任务按派发时的父 cwd 归一）。 */
export const taskTargetDir = (task: TaskLike | null | undefined): string => {
  const dir = LooseText.parse(task?.target_dir)
  return dir !== '' ? dir : LooseText.parse(task?.brief?.target) || LooseText.parse(task?.brief?.inheritedTarget)
}

/** 任务的检出目录（没有检出/未隔离为空串）。 */
const checkoutPath = (task: TaskLike | null | undefined): string => LooseText.parse(task?.worktree_path)

/**
 * 检出被「活跃」任务占着：`worktreeMode:'continue'` 复用它之前必须判。
 * 用 `active` 状态能力而不是「有没有 session」：排队中的复用任务同样会写这份检出。
 */
export const occupiesCheckout = (task: TaskLike | null | undefined): boolean =>
  checkoutPath(task) !== '' && hasCap(task?.status, 'active')

/**
 * 新任务经 dependsOn 串起来的祖先任务 id（含间接前置）：它们不会与新任务同时跑，同目录不算并发写。
 */
export function serializedIdsOf(tasks: TaskLike[] | undefined, dependsOn: unknown = []): Set<string> {
  const byId = new Map((Array.isArray(tasks) ? tasks : []).map(task => [task?.id, task]))
  const seen = new Set<string>()
  const queue = (Array.isArray(dependsOn) ? dependsOn : []).filter(id => typeof id === 'string')
  while (queue.length > 0) {
    const id = queue.shift()
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const upstream = byId.get(id)?.depends_on
    for (const next of Array.isArray(upstream) ? upstream : []) if (!seen.has(next)) queue.push(next)
  }
  return seen
}

/**
 * 以 taskId 为前置的下游任务 id（含间接前置链）：它们只会在本任务 `done` 之后才派发，不算并发写。
 */
export function downstreamSerializedIds(tasks: TaskLike[] | undefined, taskId: string): Set<string> {
  const list = Array.isArray(tasks) ? tasks : []
  const seen = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    for (const task of list) {
      const deps = Array.isArray(task?.depends_on) ? task.depends_on : []
      if (task && task.id !== taskId && !seen.has(task.id) && deps.some(id => id === taskId || seen.has(id))) {
        seen.add(task.id)
        grew = true
      }
    }
  }
  return seen
}

/**
 * 把内存 hold 展开成虚拟任务行合并进 tasks（同一 taskId 可以有多条并列视图）：
 * 台账里同 id 的行换成「hold 说正在写」的合并行（空字段回退台账行），台账里没有的 id 追加虚拟行。
 */
export function tasksWithHolds(tasks: TaskLike[] | undefined, holds: readonly HoldViewLike[] | undefined): TaskLike[] {
  const base = Array.isArray(tasks) ? tasks : []
  const viewsByTask = new Map<string, HoldViewLike[]>()
  for (const hold of Array.isArray(holds) ? holds : []) {
    if (!isRow(hold) || hold.taskId === undefined) continue
    viewsByTask.set(hold.taskId, [...(viewsByTask.get(hold.taskId) ?? []), hold])
  }
  if (viewsByTask.size === 0) return base
  const merged: TaskLike[] = base.filter(task => !viewsByTask.has(task?.id))
  for (const [id, views] of viewsByTask) {
    const ledger = base.find(task => task?.id === id)
    for (const view of views) {
      merged.push(ledger === undefined ? heldTaskView(view as WriteHoldView) : {
        ...ledger,
        status: 'running',
        read_only: false,
        target_dir: LooseText.parse(view.targetDir) !== '' ? view.targetDir : ledger.target_dir,
        write_scopes: Array.isArray(view.writeScopes) && view.writeScopes.length > 0 ? view.writeScopes : ledger.write_scopes,
        worktree_path: LooseText.parse(view.checkoutPath) !== '' ? view.checkoutPath : ledger.worktree_path,
      })
    }
  }
  return merged
}

/** 一次判定读的事实：谁要写哪里。`isolated` = 写域是检出目录，原 target 不算。 */
interface WriteFacts {
  target: string
  scopes: readonly unknown[]
  checkout: string
  isolated: boolean
  excludeId?: string
  serializedIds?: Set<string>
  includeDelivered?: boolean
}

const HIT_LIMIT = 5

/**
 * 写域判定的唯一纯函数：活跃任务 + 内存 hold → 三类冲突（每类至多 5 条）。
 * 隔离任务的写域是检出：只报「同一份检出」与「别人写进我的检出」，没有检出路径时判不出写域，一律放行。
 */
function findConflicts(tasks: TaskLike[] | undefined, holds: readonly HoldViewLike[] | undefined, facts: WriteFacts): Conflicts {
  const hits: Conflicts = { targets: [], scopes: [], checkouts: [] }
  const wanted = facts.target
  const scopes = facts.scopes.map(scope => ScopeText.parse(scope)).filter(scope => scope !== '')
  const owned = normalizePath(facts.checkout)
  const skip = new Set([...(facts.serializedIds ?? []), ...(facts.excludeId === undefined ? [] : [facts.excludeId])])
  const occupies = facts.includeDelivered === true ? occupiesTargetOnFollowup : occupiesTarget
  for (const task of tasksWithHolds(tasks, holds)) {
    if (!isRow(task) || skip.has(task.id)) continue
    const other = taskTargetDir(task)
    const checkout = checkoutPath(task)
    const sameCheckout = owned !== '' && normalizePath(checkout) === owned && occupiesCheckout(task)
    const listed = sameCheckout && hits.checkouts.length < HIT_LIMIT
    if (listed) hits.checkouts.push({ task, path: checkout })
    if (facts.isolated) {
      if (owned === '' || listed || readOnlyTask(task) || (facts.includeDelivered !== true && deliveredTask(task))) continue
      const domain = checkout || other
      if (pathWithin(domain, owned) && hits.targets.length < HIT_LIMIT) hits.targets.push({ task, target: domain })
      continue
    }
    if (!occupies(task)) continue
    if (wanted !== '' && other !== '' && pathsOverlap(wanted, other)) {
      if (hits.targets.length < HIT_LIMIT) hits.targets.push({ task, target: other })
    } else if (scopes.length > 0 && hits.scopes.length < HIT_LIMIT) {
      const own = Array.isArray(task.write_scopes) ? task.write_scopes : []
      const scope = scopes.find(item => own.some(candidate => scopesOverlap(item, candidate)))
      if (scope !== undefined) hits.scopes.push({ task, scope, other: own.find(candidate => scopesOverlap(scope, candidate)) ?? scope })
    }
  }
  return hits
}

/** 冲突任务名 + 状态；降级任务额外标注（它看起来像开了隔离，实际仍在原工作树里写）。 */
const taskLine = ({ task, target }: { task: TaskLike, target?: unknown }): string => {
  const degraded = task?.worktree_state === 'degraded' ? '｜隔离已降级：目标不是 git 仓库，仍在原工作树写' : ''
  return `- 「${taskLabelWithRef(task)}」（${statusLabel(task.status)}）：${LooseText.parse(target) || '目标目录未记录'}${degraded}`
}
const scopeLine = ({ task, scope, other }: ScopeConflict): string =>
  `- 「${taskLabelWithRef(task)}」（${statusLabel(task.status)}）：重叠 ${other}（本次 ${scope}）`
type CheckoutLineInput = { task: TaskLike, path?: string | null }
const checkoutLine = ({ task, path }: CheckoutLineInput): string =>
  `- 「${taskLabelWithRef(task)}」（${statusLabel(task.status)}）：同一个检出 ${LooseText.parse(path) || '(未记录)'}`

/** 冲突类型（判别联合）：每个变体自带精确载荷；渲染只做穷尽匹配，不再回读调用方参数。 */
type WriteConflict =
  | { kind: 'checkout', path: string, conflicts: readonly CheckoutLineInput[] } | { kind: 'same-dir', target: string, conflicts: readonly TargetConflict[] }
  | { kind: 'scope', scopes: readonly unknown[], conflicts: readonly ScopeConflict[] }
  | { kind: 'regrant', target: string, label: string, conflicts: readonly TargetConflict[], scopes: readonly ScopeConflict[], checkouts: readonly CheckoutConflict[] }

/** 检出被占用：两条出路（dependsOn 串行 / 新建检出）。 */
const describeCheckoutConflict = ({ path, conflicts }: Extract<WriteConflict, { kind: 'checkout' }>): string => [
  `未创建任务：worktreeMode:"continue" 要复用的检出 ${LooseText.parse(path) || '(未指定)'} 正被下面这些任务占着——两个子会话会同时写同一份检出，git 索引也会互相踩：`,
  ...conflicts.map(checkoutLine), '两种做法（任选其一）：',
  '1. 串行复用：把占用任务设为 dependsOn 前置（等它 done 再复用同一检出；已交付待确认的先 task_message({ action: \'close\' }) 确认），再重派；',
  '2. 并行新建：改传 worktreeMode:"new"，让新任务在自己的分支/检出里跑（合并由你决定）。',
].join('\n')

/** 同 target：说清「为什么被拒 + 四条出路」。（delivered 交付即释放，不会出现在冲突方里。） */
const describeSameDirConflict = ({ target, conflicts }: Extract<WriteConflict, { kind: 'same-dir' }>): string => [
  `未创建任务：目标目录 ${LooseText.parse(target) || '(未指定)'} 与活跃任务相同或互相包含，且新任务没有 worktree 隔离——两个子会话会同时写同一份工作树。`,
  '冲突任务（已在独立检出里跑的任务不在此列，它们不写这个目录）：', ...conflicts.map(taskLine),
  '四种做法（任选其一）：',
  '1. 先 task_message({ action: \'close\' }) 关闭旧任务（或 task_message({ action: \'stop\' }) 取消），再重派；',
  '2. 有先后关系就传 dependsOn:[旧任务] 串行（等它 done 才派发，不并发写）；',
  '3. 互不依赖就传 worktree:true 隔离并行（独立检出跑，合并由你决定；worktreeBranch 缺了报 BRANCH_REQUIRED，非 git 仓库降级仍占目录、回执再来，只能 dependsOn 串行或 allowConcurrent）；',
  '4. 确认确实要并发写同一目录时，显式传 allowConcurrent:true 放行（冲突风险自负）。',
].join('\n')

/** 写域重叠：列出重叠路径与冲突任务。 */
const describeScopeConflict = ({ scopes, conflicts }: Extract<WriteConflict, { kind: 'scope' }>): string => [
  `未创建任务：写域 ${scopes.map(scope => `「${scope}」`).join('、')} 与活跃任务重叠，且双方都没有 worktree 隔离。`,
  '冲突任务与重叠路径：', ...conflicts.map(scopeLine), '三种做法（任选其一）：',
  '1. 先 task_message({ action: \'close\' }) 关闭旧任务，再重派；',
  '2. 传 worktree:true 隔离，或用 dependsOn 把两个任务串起来（串行写入）；',
  '3. 确认确实要并发写同一批文件时，显式传 allowConcurrent:true 放行（冲突风险自负）。',
].join('\n')

/** 重新拿写根：说清「谁占着 + 两条出路」，开头按动作区分。追问只能投回原会话，所以没有 allowConcurrent 那条路。 */
const describeRegrantConflict = ({ target, label, conflicts, scopes, checkouts }: Extract<WriteConflict, { kind: 'regrant' }>): string => [
  `不能${label}：目标目录 ${LooseText.parse(target) || '(未指定)'}${checkouts.length > 0 ? '（或它所在的检出）' : ''} 正被下面这些任务占着——现在${label}会让两个子会话同时写同一份工作树/检出：`,
  ...conflicts.map(taskLine), ...scopes.map(scopeLine), ...checkouts.map(checkoutLine), '两种做法（任选其一）：',
  '1. 等占用任务交付并确认（task_message({ action: \'close\' })）或取消（task_message({ action: \'stop\' })）之后再试；',
  '2. 这次改动确实要并行 → 新派一个带 worktree:true 的任务（原会话无法中途加隔离，追问/续跑也不改变它的目录）。',
].join('\n')

const describeConflict = (conflict: WriteConflict): string => {
  switch (conflict.kind) {
    case 'checkout': return describeCheckoutConflict(conflict)
    case 'same-dir': return describeSameDirConflict(conflict)
    case 'scope': return describeScopeConflict(conflict)
    case 'regrant': return describeRegrantConflict(conflict)
    default: return assertNever(conflict)
  }
}

/** 检出冲突查询的入参。 */
const holdsField = loose(z.array(HoldViewLikeSchema.catch({})), [])
const CheckoutQuerySchema = z.object({
  path: LooseText,
  excludeId: loose(z.string(), ''),
  serializedIds: loose(z.custom<Set<string>>(value => value instanceof Set).optional(), undefined),
  holds: holdsField,
})
export type CheckoutQuery = z.input<typeof CheckoutQuerySchema>

/** 同一个 worktree_path 的并发占用：两个子会话写同一份检出，git 索引会互相踩。 */
export function checkoutConflicts(tasks: TaskLike[] | undefined, options: CheckoutQuery = {}): CheckoutConflict[] {
  const { path, excludeId, serializedIds, holds } = CheckoutQuerySchema.parse(options)
  return findConflicts(tasks, holds, { target: '', scopes: [], checkout: path, isolated: false, excludeId, serializedIds }).checkouts
}

/** 复用检出被占用时的拒绝文案（两条出路：dependsOn 串行 / 新建检出）。 */
export const checkoutRejection = (input: { path?: string | null, conflicts?: readonly CheckoutLineInput[] } = {}): string =>
  describeConflict({ kind: 'checkout', path: LooseText.parse(input.path), conflicts: input.conflicts ?? [] })

/** 同 target 拒绝文案：说清「为什么被拒 + 四条出路」。（delivered 交付即释放，不会出现在冲突方里。） */
export const sameDirRejection = (input: { target?: string | null, conflicts?: readonly TargetConflict[] } = {}): string =>
  describeConflict({ kind: 'same-dir', target: LooseText.parse(input.target), conflicts: input.conflicts ?? [] })

/** 写域重叠拒绝文案：列出重叠路径与冲突任务。 */
export const scopeRejection = (input: { scopes?: readonly unknown[], conflicts?: readonly ScopeConflict[] } = {}): string =>
  describeConflict({ kind: 'scope', scopes: input.scopes ?? [], conflicts: input.conflicts ?? [] })

/** 放行 / 降级时写进返回文本的风险标注（require 档被 allowConcurrent 放行、warn 档照常创建）。 */
function concurrentRiskNote({ target, targetConflicts: same = [], scopeConflicts: scopes = [], checkoutConflicts: checkouts = [], mode = DEFAULT_SAME_DIR_GUARD, allowed = false }: {
  target?: string
  targetConflicts?: readonly TargetConflict[]
  scopeConflicts?: readonly ScopeConflict[]
  checkoutConflicts?: readonly CheckoutConflict[]
  mode?: SameDirGuardMode
  allowed?: boolean
} = {}): string {
  const lines: string[] = []
  const head = allowed ? '并发风险（allowConcurrent:true 已放行）' : `并发风险（配置 sameDirGuard="${mode}"，本应拒绝，已降级为警告）`
  if (same.length > 0) {
    lines.push(`${head}：目标目录 ${LooseText.parse(target) || '(未指定)'} 与活跃任务重叠——两个子会话可能同时改同一份工作树，冲突要你/用户自己兜。`, ...same.map(taskLine))
  }
  if (scopes.length > 0) {
    lines.push(`${head}：写域 ${scopes.map(scope => `「${scope}」`).join('、')} 与活跃任务重叠——两个子会话可能同时改同一批文件。`, ...scopes.map(scopeLine))
  }
  if (checkouts.length > 0) {
    lines.push(`${head}：检出 ${LooseText.parse(checkouts[0]?.path) || '(未指定)'} 正被下面这些任务占着——两个子会话会同时写同一份检出，git 索引也会互相踩。`, ...checkouts.map(checkoutLine))
  }
  return lines.join('\n')
}

/** `decideWriteGuard` 的入参。 */
export const DecideWriteGuardSchema = z.object({
  tasks: loose(z.array(taskField), []),
  target: LooseText,
  scopes: loose(z.array(z.unknown()), []),
  dependsOn: loose(z.array(z.unknown()), []),
  excludeId: loose(z.string(), ''),
  mode: ModeSchema,
  allowConcurrent: loose(z.boolean(), false),
  skipChecks: loose(z.boolean(), false),
  holds: holdsField,
})
export type DecideWriteGuardOptions = z.input<typeof DecideWriteGuardSchema>

/**
 * 建任务的一次性判定：把「冲突 + 档位 + 覆盖开关」折成动作。
 * action='pass'：可创建，note 是风险提示（可能为空）；action='reject'：不创建，text 是可操作错误信息。
 */
export function decideWriteGuard(options: DecideWriteGuardOptions = {}): WriteGuardVerdict {
  const { tasks, target, scopes, dependsOn, excludeId, mode, allowConcurrent, skipChecks, holds } = DecideWriteGuardSchema.parse(options)
  const empty: VerdictFields = { mode, targetConflicts: [], scopeConflicts: [], note: '', text: '' }
  if (skipChecks || mode === 'off') return { action: 'pass', ...empty }
  const hits = findConflicts(tasks, holds, { target, scopes, checkout: '', isolated: false, excludeId, serializedIds: serializedIdsOf(tasks, dependsOn) })
  const conflicts = { ...empty, targetConflicts: hits.targets, scopeConflicts: hits.scopes }
  if (hits.targets.length + hits.scopes.length === 0) return { action: 'pass', ...empty }
  // allowConcurrent 与 warn 档的结局相同（放行 + 风险提示），只有提示措辞的 allowed 不同。
  if (allowConcurrent || mode === 'warn') {
    return { action: 'pass', ...conflicts, note: concurrentRiskNote({ target, targetConflicts: hits.targets, scopeConflicts: hits.scopes, mode, allowed: allowConcurrent }) }
  }
  const text = hits.targets.length > 0 ? sameDirRejection({ target, conflicts: hits.targets }) : scopeRejection({ scopes, conflicts: hits.scopes })
  return { action: 'reject', ...conflicts, text }
}

/** 重新拿写根的动作名（开头按动作区分；追问只能投回原会话，所以没有 allowConcurrent 那条路）。 */
const REGRANT_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  followup: '追问',
  resume: '续跑',
  retry: '重派',
  approve: '批准',
  dispatch: '派发',
})


/** `decideRegrantGuard` 的入参。 */
export const DecideRegrantGuardSchema = z.object({
  tasks: loose(z.array(taskField), []),
  task: loose(taskField.nullish(), null),
  mode: ModeSchema,
  kind: loose(z.string(), 'followup'),
  holds: holdsField,
  fallbackTarget: LooseText,
})
export type DecideRegrantGuardOptions = z.input<typeof DecideRegrantGuardSchema>

/**
 * 「重新拿写根」的唯一判定：**任何把写权限交回某个任务的路径都走这里**
 * （追问 delivered→running、resume 冷恢复、retry、批准回切沙箱、派发前的 chokepoint）。
 *
 * `includeDelivered` 跟着任务自身的状态走：delivered 的写根已释放，复判时要把别的 delivered 也算潜在写者；
 * 已占着写域的任务不必（反过来「我一定是当前写者」）。
 * `serializedIds` = 上游祖先 ∪ 下游：两类都不会与我同时写。
 */
export function decideRegrantGuard(options: DecideRegrantGuardOptions = {}): RegrantVerdict {
  const { tasks, task, mode, kind, holds, fallbackTarget } = DecideRegrantGuardSchema.parse(options)
  const empty: VerdictFields & { checkoutConflicts: CheckoutConflict[] } = { mode, targetConflicts: [], scopeConflicts: [], checkoutConflicts: [], note: '', text: '' }
  if (mode === 'off' || task === undefined || task === null || readOnlyTask(task)) return { action: 'pass', ...empty }
  // 无 target 的任务按父 cwd 归一（调用方给 `fallbackTarget`）。
  const target = taskTargetDir(task) || fallbackTarget
  const hits = findConflicts(tasks, holds, {
    target,
    scopes: Array.isArray(task.write_scopes) ? task.write_scopes : [],
    checkout: checkoutPath(task),
    isolated: isolatedTask(task),
    excludeId: task.id,
    serializedIds: new Set([...serializedIdsOf(tasks, task.depends_on), ...downstreamSerializedIds(tasks, task.id)]),
    includeDelivered: deliveredTask(task),
  })
  const conflicts = { ...empty, targetConflicts: hits.targets, scopeConflicts: hits.scopes, checkoutConflicts: hits.checkouts }
  if (hits.targets.length + hits.scopes.length + hits.checkouts.length === 0) return { action: 'pass', ...empty }
  return mode === 'warn'
    ? { action: 'pass', ...conflicts, note: concurrentRiskNote({ target, targetConflicts: hits.targets, scopeConflicts: hits.scopes, checkoutConflicts: hits.checkouts, mode, allowed: false }) }
    : { action: 'reject', ...conflicts, text: describeConflict({ kind: 'regrant', target, label: REGRANT_KIND_LABELS[kind] ?? REGRANT_KIND_LABELS.followup ?? kind, conflicts: hits.targets, scopes: hits.scopes, checkouts: hits.checkouts }) }
}

/**
 * 追问（delivered → running）前的写域复判：只保留「delivered 特例」这条历史语义
 * （其它状态本来就占着写域、由建任务那侧拦），判定本体一律委派给 `decideRegrantGuard`。
 */
export function decideFollowupGuard(options: DecideRegrantGuardOptions = {}): RegrantVerdict {
  const { task, ...rest } = DecideRegrantGuardSchema.parse(options)
  return decideRegrantGuard({ ...rest, task: deliveredTask(task) ? task : undefined })
}

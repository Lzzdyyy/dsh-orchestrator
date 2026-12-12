// 任务动作的**判定序列**（工具层 `task_message` 与面板动作共用）。
//
// 为什么只抽判定、不抽投递：两层的差异全是**刻意的**（面板在主会话失效时先拒绝、工具层建完再标 failed；
// 产物根、归属会话、日志事件名、返回形状都不同），把投递也合并就会把差异抹平。
// 但「能不能重派 / 会不会撞写域 / 复用检出有没有被占」这串判定必须只有一份——两份已经各漏过一次闸门。
//
// 本模块**不投递、不迁状态、不写日志**（拒绝时把日志细节交给调用方自己记）；只读台账与写域门面，
// 外加重派那条「照原任务抄一遍」的建任务载荷与 brief 借条行——那两处是逐字同构的，抄两份必然漏字段。
import type { DatabaseSync } from 'node:sqlite'
import { addMessage, listTasks, retryChainIds } from '../../../runtime-core/src/ledger.ts'
import type { Task } from '../../../runtime-core/src/ledger/tasks.ts'
import type { TaskCreateOptions } from '../../../runtime-core/src/ledger/create.ts'
import { renderBriefForTask } from '../../../runtime-core/src/brief.ts'
import { compactMessage } from '../../../runtime-core/src/message-body.ts'
import { dependencyState, validateDepends } from '../../../runtime-core/src/deps.ts'
import { retryWorktreeOf, type RetryWorktree } from '../worktree.ts'
import { decideCreate, decideRegrant } from '../write/gate.ts'
import { checkoutRejection } from '../write/guard.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { statusesWith } from '../../../kernel/src/status-facts.ts'

export type { RetryWorktree } from '../worktree.ts'

const RETRYABLE = new Set(statusesWith('retryable'))

/** 通过全部判定后的重派计划。 */
export interface RetryReady {
  ok: true; depends: { ok: true; ids: string[] }; depState: ReturnType<typeof dependencyState>
  retryWorktree: RetryWorktree | null; retryTarget: string | null | undefined; note?: string; mode: string
}

/** 幂等命中：同一失败任务已有活跃重派。 */
export interface RetryExisting { ok: true; existing: Task }

/** 拒绝（code/fields 供调用方记日志与拼文案）。 */
export interface RetryRejection { ok: false; code: string; fields: Record<string, unknown>; log?: Record<string, unknown> }

export type RetryPlan = RetryReady | RetryExisting | RetryRejection

export interface PlanRetryOptions {
  db: DatabaseSync
  /** 台账任务行。 */
  task: Task
  /** `config.sameDirGuard`。 */
  mode: string | undefined
  /** 无 target 的老任务按协调者 cwd 归一。 */
  defaultDir: string | undefined
  /** 显示名（两层各自的算式）。 */
  labelFor: (task: Task) => string
  statusLabelOf: (status: string) => string
  /** 传了才判「主会话失效先拒绝」（只有面板层这样判）。 */
  live?: boolean
}

/**
 * 重派判定（工具层与面板层同一份）。
 *
 * 顺序固定：门控 → 已有活跃重派（幂等）→ 链外同名重复 → 依赖校验 →（面板）主会话是否还在
 * → 写域 → 复用检出是否被占。全部是纯读，调用方在同一个同步段里接着 `createTask`（中间不许 await）。
 */
export function planRetry({ db, task, mode, defaultDir, labelFor, statusLabelOf, live }: PlanRetryOptions): RetryPlan {
  // 门控：只允许能力表标了 retryable 的状态（failed / orphaned / waiting_user）。
  if (!RETRYABLE.has(task.status)) {
    return { ok: false, code: 'RETRY_NOT_ALLOWED', fields: { label: labelFor(task), statusLabel: statusLabelOf(task.status) } }
  }
  // 幂等：同一失败任务已有活跃重派 → 直接返回那一条，双击不会建第二条。
  const active = listTasks(db, { active: true })
  const existing = active.find(item => item.retry_of === task.id)
  if (existing !== undefined) return { ok: true, existing }
  // 排除自己 + `retry_of` 链上的祖先/子孙：链上旧尝试与当前任务 title/goal 逐字相同，只有链外的才算重复。
  const chain = retryChainIds(db, task.id)
  const duplicate = active.find(item => !chain.has(item.id) && item.title.trim() === task.title.trim() && item.goal.trim() === task.goal.trim())
  if (duplicate !== undefined) {
    return {
      ok: false,
      code: 'RETRY_DUPLICATE_ACTIVE',
      fields: { label: taskLabelWithRef(duplicate), statusLabel: statusLabelOf(duplicate.status) },
    }
  }
  const depends = validateDepends(db, task.depends_on)
  if (depends.ok === false) return { ok: false, code: 'RETRY_DEPENDS_INVALID', fields: { reason: depends.error } }
  // 与工具层重派的口径差异：面板在主会话失效时先拒绝，避免建一条必失败的 ghost；
  // 工具层保持历史行为（创建后标 failed 再抛错），所以只有传了 `live` 才判。
  if (live === false) return { ok: false, code: 'MAIN_SESSION_UNAVAILABLE', fields: {} }
  const depState = dependencyState(db, { depends_on: depends.ids })
  // P9：隔离任务重派复用原检出（目录还在就复用，被清理过按原基线重建）；普通任务零变化。
  const retryWorktree: RetryWorktree | null = retryWorktreeOf(task)
  const retryTarget = retryWorktree === null ? task.target_dir : (task.brief?.target ?? task.target_dir)
  // P0-2：重派等于给新任务写权限，必须在建任务前判（同一个同步段，中间没有 await）。
  // 隔离任务不占原 target → 跳过 target/写域判定，改判它要复用的检出有没有被占。
  const isolatedRetry = retryWorktree !== null
  const guard = decideCreate({
    db,
    target: retryTarget ?? defaultDir,
    scopes: task.write_scopes,
    dependsOn: depends.ids,
    mode,
    skipChecks: isolatedRetry || task.read_only === true,
  })
  if (guard.action === 'reject') {
    return {
      ok: false,
      code: 'RETRY_WRITE_CONFLICT',
      fields: { label: labelFor(task), reason: guard.text },
      log: {
        reason: guard.targetConflicts.length > 0 ? 'same-dir' : 'write-scope',
        mode: guard.mode,
        targetDir: retryTarget ?? null,
        conflicts: [...guard.targetConflicts, ...guard.scopeConflicts].map(({ task: item }) => item.id),
      },
    }
  }
  // 复用检出被另一条活跃任务占着 → 拒绝（两个子会话会互相踩 git 索引）。
  if (isolatedRetry && retryWorktree.state === 'reused') {
    const regrant = decideRegrant({ db, task, kind: 'retry', mode, fallbackTarget: defaultDir })
    if (regrant.action === 'reject' && regrant.checkoutConflicts.length > 0) {
      return {
        ok: false,
        code: 'RETRY_WRITE_CONFLICT',
        fields: { label: labelFor(task), reason: checkoutRejection({ path: retryWorktree.path, conflicts: regrant.checkoutConflicts }) },
        log: {
          reason: 'checkout-busy',
          path: retryWorktree.path ?? null,
          conflicts: regrant.checkoutConflicts.map(({ task: item }) => item.id),
        },
      }
    }
  }
  return { ok: true, depends, depState, retryWorktree, retryTarget, note: guard.note, mode: guard.mode }
}

export interface RetryTaskPayloadInput {
  /** 台账任务行（原任务）。 */
  task: Task
  /** `planRetry` 的成功返回值。 */
  plan: RetryReady
  artifactRoot?: string
  coordinatorSession?: string
}

/**
 * 重派建任务的载荷（工具层与面板层同一份）。
 *
 * 「照原任务抄一遍 + 换掉重派专属字段」原本两层各抄 15 个字段：漏一个就是一次静默降级
 * （面板曾漏带 `goalRounds` / `teamTask`，重派后续跑预算与官方板关联悄悄丢了）。
 * 刻意差异只有两处，全部走参数：产物根（面板 `artifactCwd()` / 工具 `workspaceRoot()`）与
 * 归属会话（面板沿用原协调者 / 工具 `attributorOf(exec)`）。
 *
 * 纯函数：不碰台账，调用方自己在同一个同步段里 `createTask(db, retryTaskPayload(...))`。
 */
export function retryTaskPayload({ task, plan, artifactRoot, coordinatorSession }: RetryTaskPayloadInput): TaskCreateOptions {
  return {
    artifactRoot,
    brief: task.brief,
    coordinatorSession,
    targetDir: plan.retryTarget,
    readOnly: task.read_only === true,
    // P8：计划任务重派后重新走一次计划阶段（新会话要重新探索/批准）。
    planFirst: task.plan_first === true,
    planState: task.plan_first === true ? 'planning' : 'none',
    // per-task 访问级别跟着原任务走（重派是同一次尝试的延续，不该静默降级成默认策略）。
    access: task.access === 'full' ? 'full' : null,
    // P2-2：续跑预算同样跟着原任务走（重派不改续跑语义）。
    goalRounds: task.goal_rounds ?? 0,
    // P2-4：官方 Team 板关联跟着原任务走（重派是同一次尝试的延续；CAS 基线仍用创建时的 revision，
    // 真冲突时反写会重读一次再试一次，不会因为重派就永远写不进去）。
    teamTask: task.team_task_id === null ? null : { id: task.team_task_id, revision: task.team_task_revision },
    worktree: plan.retryWorktree,
    retryOf: task.id,
    dependsOn: plan.depends.ids,
    groupId: task.group_id,
    writeScopes: task.write_scopes,
    priority: task.priority,
    status: plan.depState.ready ? 'pending' : 'waiting_dep',
  }
}

/**
 * 重派任务的 brief 借条行（两层同一份）。
 *
 * T1：brief 只留任务编号 + task_detail 指引；P1：正文不进台账（借条 = digest + 摘要）。
 * 单独成一个函数而不是并进 `retryTaskPayload`：两层「建任务 → 记日志 → 写借条」的语句顺序不同，
 * 合并会改动日志与借条行的先后。
 */
export function writeRetryBrief(db: DatabaseSync, retried: Task): void {
  const brief = compactMessage('brief', renderBriefForTask(retried))
  addMessage(db, retried.id, { kind: 'brief', rendered: brief.rendered, meta: brief.meta })
}

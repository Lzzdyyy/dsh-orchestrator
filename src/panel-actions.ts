// 面板动作：/api/orchestrator 的 stop/retry/message/delete/detail/artifacts/preview。
// 与工具层共享同一台账/队列/派发器；鉴权由连接层 owner-only 负责。
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { compactMessage } from './message-body.ts'
import { resolveLastMessage } from './last-message.ts'
import type { LastMessageBodyPort } from './last-message.ts'
import {
  addMessage, clearTaskQuestion, createTask, deleteTask, findRecentDeliveredFollowup, getTask, listTasks,
  recentMessages, setMessageDelivery, setTaskError, transition, touchTask, incrementAttempts, markReportExpected,
} from './ledger.ts'
import type { MessageDelivery, RecentMessage, Task } from './ledger.ts'
import type { QueueHandle } from './queue.ts'
import type { SendOptions } from './dispatch.ts'
import { taskLabel } from './task/label.ts'
import { refsInText, taskRefInfo, taskRefTokenOfAny } from './task/ref.ts'
import { ensureArtifactDirectory } from './artifact/store.ts'
import { canTransition, statusLabel } from './state.ts'
import { panelFailure } from './action-errors.ts'
import type { PanelFailure } from './action-errors.ts'
// P0-2/P0-3：面板「追加」与 task_message 同口径——判定走 write/gate 门面（共用同一份判定 + 内存占位），
// 面板重派（retry）同样必须在建任务前判写域（以前这里完全绕过）。
import { decideFollowup } from './write/gate.ts'
import { releaseWriteHold, withWriteHold } from './write/hold.ts'
import { WRITE_DOMAIN_DENIED } from './action-errors.ts'
import { isUnreachable } from './unreachable.ts'
import { taskTargetDir } from './write/guard.ts'
import { objectiveForMessage } from './goal.ts'
// P0-4：面板**没有**批准入口（plan-approve 仍是 UNKNOWN_ENDPOINT 的反例清单），message 只记讨论/修订。
// 已批准计划任务的写入意图走 `send(..., { planApproved:true })`（授权在 post-send），面板不再有切沙箱前置。
import { dispatchReadOnly, isPlanTask, needsPlanWriteSwitch, planPhaseMode, planStateOf } from './plan-mode.ts'
import { normalizeMessageId } from './dispatch.ts'
import { PLAN_MESSAGE_NOTES } from './copy.ts'
import {
  canClose, canDelete, canFollowup,
  closeGate, deleteGate, followupGate, stopIsIdempotent,
} from './panel-gates.ts'
import { hasCap, statusSet } from './status-facts.ts'
import { CLOSE_REASONS, closeDelivered, closeReasonLabel, releaseTaskSession } from './delivered.ts'
// 统一资源释放：面板追问失败 / 子会话不可达落到终态时，与工具层走同一份状态策略。
import { planRelease } from './task/resources.ts'
import { applyReleasePlan } from './task/commit.ts'
// P2-3 交接契约 v1：抽屉里的交接对象与 task_status / JSONL 同源（src/handoff.js 是唯一字段真源）。
import { handoffOfTask } from './handoff.ts'
import { planRetry, retryTaskPayload, writeRetryBrief } from './task/actions.ts'

// 状态集合一律从 status-facts 派生（唯一事实源）；本文件不再写本地 Set。
const ACTIVE = statusSet('active')
// 可续派（追问）的状态：投递成功后从这些状态回到 running（running 上续派不改状态，所以不是它）。
const RESUMABLE = statusSet('resumable')
// message 幂等窗口：同任务、同文本、上一次已成功投递时，窗口内重复提交视为同一次操作。
// 窗口故意取短（面板双击/重试），代价是「3 秒内故意发两条一模一样的消息」会被吞掉（见 docs/LIMITATIONS.md）。
const MESSAGE_DEDUPE_MS = 3000
// 详情一次最多回 50 条消息、50 个下游任务；面板只展示最近 20 条消息（更早的靠台账/日志）。
const DETAIL_MESSAGE_LIMIT = 50
const DETAIL_DEPENDENT_LIMIT = 50
// 详情里「消息正文提到的任务引用」索引上限：抽屉把这些 `tk-xxxxxx` 渲染成「名称」chip，
// 一条回复里可能引用很多任务，超过上限的仍按原样显示引用（不丢、只是不查表）。
const DETAIL_REF_LIMIT = 40
// 预览只读前 64 KiB：足够看文本产物，避免把大文件整个读进内存。
const PREVIEW_BYTES = 64 * 1024

/** 面板日志口（与 DeliveredLogger / QueueLogger 同形）。 */
export interface PanelLogger {
  log?: (event: string, fields?: Record<string, unknown>) => unknown
}

/** 面板读取的协调者状态（只读子集；`ids`/`id` 供重派归属判定）。 */
export interface PanelCoordinatorStatus {
  id?: string
  live?: boolean
  ids?: string[]
}

/** 面板动作依赖的派发器子集（与队列/工具共用同一实例）。 */
export interface PanelDispatcher {
  send(target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: string | undefined, access: string | undefined, options?: SendOptions): Promise<unknown>
  sendReliable?: (target: string, message: string, signal: AbortSignal | undefined, targetDir: string | undefined, taskId: string | undefined, readOnly: boolean | undefined, objective: string | undefined, access: string | undefined, options?: SendOptions) => Promise<unknown>
  stop(target: string, taskId?: string, coordinatorSession?: string): Promise<unknown>
  releaseWritableRoots?: (taskId: string) => unknown
}

/** 面板动作读取的配置子集（`messageDedupeMs` 可能来自旧配置对象）。 */
export interface PanelConfig {
  sameDirGuard?: string
  messageDedupeMs?: number
}

/** 面板动作用到的 goal 桥子集（失败不影响 UI 动作）。 */
export interface PanelGoalBridge {
  clear?(taskId: unknown, sessionId: unknown): unknown
  complete?(taskId: unknown, sessionId: unknown): unknown
}

/** `createPanelActions` 的装配依赖。 */
export interface PanelActionsDeps {
  db: DatabaseSync
  dispatcher: PanelDispatcher
  queue: Pick<QueueHandle, 'remove' | 'pump' | 'enqueueAndPump'>
  config?: PanelConfig
  coordinatorStatus?: () => PanelCoordinatorStatus
  logger?: PanelLogger
  goalBridge?: PanelGoalBridge
  cleanupWorktree?: (task?: unknown) => unknown
  teamBoard?: (task: Task) => unknown
  bodySource?: LastMessageBodyPort
  defaultCwd?: string | (() => unknown)
  artifactCwd?: string | (() => unknown)
}

/** 错误的可读文本（与原 `error?.message ?? String(error)` 等价）。 */
const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return message === undefined ? String(error) : String(message)
}

/** 错误的 `code`（非对象/无 code 时 undefined）。 */
const errorCodeOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined

const projectOf = (task: Task): string | null => {
  const dir = typeof task.target_dir === 'string' ? task.target_dir.trim() : ''
  if (dir === '') return null
  const tail = dir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop()
  return tail === undefined || tail === '' ? dir : tail
}

const short = (value: unknown, max = 100): string => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * A7：`delivery_pending` 的**唯一**判定口径（台账保证它是 `null` 或对象，见 src/ledger/tasks.ts:84）。
 * 读侧一律走这个谓词，别再各自写 `!== null`——手工 fixture 里 `undefined` 会被 `!== null` 误判成
 * 「交付收集中」。导出给其它读侧（src/host-route.js 的 snapshot）统一改用；
 * 8 条中文拒绝文案是动作专属、用户可见，**不合并**。
 */
export const isDeliveryPending = (task: Task | null | undefined): boolean => Boolean(task?.delivery_pending)

/** 消息投递状态：pending 待发 / delivered 已投递 / failed 投递失败。
 *  新行带 meta.delivery；旧行（A3 之前）没有 meta，按紧随其后的 delivery_failed 行推断，
 *  没有任何失败行就按已投递算（与幂等查询 findRecentDeliveredFollowup 同口径）。 */
const messageDeliveries = (rows: RecentMessage[]): Array<MessageDelivery | null> => {
  const deliveries: Array<MessageDelivery | null> = rows.map(() => null)
  rows.forEach((row, index) => {
    if (row.kind !== 'delivery_failed') return
    // 失败行只归给最近的、还没定论的那条 followup；已经 delivered/failed 的不再改。
    for (let back = index - 1; back >= 0; back -= 1) {
      // back 受 index 约束，下标必然存在。
      const previous = rows[back]!
      if (previous.kind !== 'followup') continue
      const stored = previous.meta?.delivery
      if (stored === 'delivered' || stored === 'failed') break
      deliveries[back] = 'failed'
      break
    }
  })
  return rows.map((row, index) => {
    if (row.kind !== 'followup') return null
    // deliveries 与 rows 同长（同一 rows.map 产出），下标必然存在。
    const delivery = deliveries[index]!
    if (delivery !== null) return delivery
    const stored = row.meta?.delivery
    return stored === 'pending' || stored === 'delivered' || stored === 'failed' ? stored : 'delivered'
  })
}

/** 续派门控的 reason → 面板错误码（工具层用同一 reason 映射到 toolFailure，判定本身在 panel-gates）。 */
const followupFailure = (task: Task): PanelFailure | undefined => {
  const gate = followupGate(task)
  if (gate.ok === true) return undefined
  const label = taskLabel(task)
  const statusText = statusLabel(task.status)
  switch (gate.reason) {
    case 'waiting_dep':
      return panelFailure('MESSAGE_WAITING_DEP', { label, depends: task.depends_on.join('、') })
    // 排队/待派发/没有子会话：面板统一给「先停止再重建」，不细分排队位置（面板没有 ahead 信息）。
    case 'queued':
    case 'pending':
    case 'no_session':
      return panelFailure('MESSAGE_NO_SESSION', { label })
    case 'failed':
    case 'not_followable':
      return panelFailure('MESSAGE_NOT_FOLLOWABLE', { label, statusLabel: statusText })
    default:
      return panelFailure('MESSAGE_TASK_ENDED', { label, statusLabel: statusText })
  }
}

export function createPanelActions({
  db, dispatcher, queue, config, coordinatorStatus, logger, goalBridge, cleanupWorktree, teamBoard, bodySource, defaultCwd, artifactCwd,
}: PanelActionsDeps) {
  const log = (event: string, fields?: Record<string, unknown>): void => {
    try { logger?.log?.(event, fields) } catch { /* 日志不能影响 UI 动作 */ }
  }
  // A8a/A8b：释放子会话可写根的**唯一**口径（共享 `releaseTaskSession`：空 id 提前返回、异常吞掉）——
  // close 与 B1 的会话丢失共用。
  const releaseSession = (target: string | null | undefined) => releaseTaskSession(target, id => dispatcher.releaseWritableRoots?.(id))
  // 追问失败 / 会话不可达 → 终态收尾：释放写根、清 goal、强清写占位、按档位清检出（端口逐个执行）。
  const releaseResources = (task: Task, to: string) => applyReleasePlan(planRelease(task, to), {
    // S10'：追问失败 / 会话不可达 = 终态，允许无 token 强清该任务的写域占位。
    writeHold: op => releaseWriteHold(op.taskId),
    // 写根释放统一走 releaseSession（空 id 提前返回、异常吞掉），不在这里另开一条口径。
    writeRoots: op => releaseSession(op.sessionId),
    goal: op => { if (op.action === 'clear') void goalBridge?.clear?.(op.task.id, op.task.session_id) },
    checkout: op => cleanupWorktree?.(op.task),
  }, {
    onError: (error, op) => log('ui.release.failed', {
      taskId: task.id,
      detail: { kind: op.kind, error: errorTextOf(error) },
    }),
  })
  // F：面板动作的「无 target 归一目录」与工具层 defaultCwd 同源（message/retry 的写域判定用它）。
  const defaultDir = (): string | undefined => {
    try {
      const value = typeof defaultCwd === 'function' ? defaultCwd() : defaultCwd
      return typeof value === 'string' && value.trim() !== '' ? value : undefined
    } catch {
      return undefined
    }
  }
  // 产物根与工具层同源（`<state>/workspace`，见 src/tools.ts 的 workspaceRoot）：不跟协调者 cwd 漂移，
  // 否则跨工作区的协调者一点「重派/追问」就往用户仓库里写 `artifacts/<taskId>/`。没装配时回落 defaultCwd。
  const artifactDir = (): string | undefined => {
    try {
      const value = typeof artifactCwd === 'function' ? artifactCwd() : artifactCwd
      if (typeof value === 'string' && value.trim() !== '') return value
    } catch { /* 取不到就走下面的回落 */ }
    return defaultDir()
  }
  const current = (): PanelCoordinatorStatus => typeof coordinatorStatus === 'function' ? coordinatorStatus() : { id: undefined, live: true }
  // 正文读取器（P1）：细节接口按需冷读宿主会话日志；没装配时一律按摘要降级（不报错）。
  const readBody = (task: Task) => resolveLastMessage(task.last_message, { body: bodySource, sessionId: task.session_id ?? undefined })
  // P2-4（D6）：官方 Team 板关联视图。读失败只让这一块消失，不能让抽屉 500。
  const teamOf = (task: Task): unknown => {
    if (typeof teamBoard !== 'function') return null
    try { return teamBoard(task) } catch { return null }
  }

  const detailOf = (taskId: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    // recentMessages 是倒序，翻成时间顺序再按「失败行跟随的 followup」推投递状态。
    const rows = recentMessages(db, task.id, DETAIL_MESSAGE_LIMIT).reverse()
    const deliveries = messageDeliveries(rows)
    // P1：正文类消息在台账里只有借条（`meta.body === 'host'`）；旧行 meta 里没有这个标记 = 自带全文。
    const messages = rows.map((row, index) => ({
      seq: row.seq,
      kind: row.kind,
      text: row.rendered,
      at: row.at,
      delivery: deliveries[index],
      body: row.meta?.body === 'host' ? 'host' : 'inline',
      ...(row.meta?.body === 'host' && Number.isFinite(row.meta?.chars) ? { chars: row.meta.chars } : {}),
    }))
    const dependencies = task.depends_on.map(id => {
      const dep = getTask(db, id)
      // R1：前置任务查不到时**不回落内部编号**（`t-xxxx` 只该留在台账/日志）。带上它的引用
      // （墓碑引用也带上）与一句可读占位，面板就能显示「（任务已删除）tk-xxxxxx」。
      return dep === undefined
        ? { id, ref: taskRefTokenOfAny(db, id), title: '', status: 'missing', deleted: true }
        : { id, ref: dep.ref ?? null, title: dep.title, status: dep.status, error: dep.error ?? null }
    })
    // 下游 = 依赖链上引用本任务的任务；失败会沿依赖链传播，面板要能看到「谁会被我拖住」。
    const dependentTasks = listTasks(db, { active: false }).filter(item => item.depends_on.includes(task.id))
    const dependents = dependentTasks
      .slice(0, DETAIL_DEPENDENT_LIMIT)
      .map(item => ({ id: item.id, ref: item.ref ?? null, title: item.title, status: item.status, error: item.error ?? null }))
    // R3：消息正文里的 `tk-xxxxxx` 要在抽屉里显示成任务名（而不是一串引用）——这里把出现过的引用
    // 按台账现名解析一次，随详情下发。已删除任务（引用置墓碑）如实标 deleted=true，客户端据此
    // 把它原样显示并提示「引用已失效」；查不到的引用不在索引里，客户端同样原样显示。
    const refs: Array<{ ref: string; title: string; status: string; deleted: boolean }> = []
    for (const row of rows) {
      for (const token of refsInText(row.rendered, { limit: DETAIL_REF_LIMIT })) {
        if (refs.some(item => item.ref === token)) continue
        const info = taskRefInfo(db, token)
        const target = info === null ? undefined : getTask(db, info.taskId)
        refs.push(target === undefined
          ? { ref: token, title: '', status: 'missing', deleted: info === null ? false : info.retired }
          : { ref: token, title: target.title, status: target.status, deleted: false })
      }
    }
    // 活跃下游会挡住删除：与 snapshot/动作同源（panel-gates.deleteGate）。
    const activeDependents = dependentTasks.filter(item => ACTIVE.has(item.status)).length
    return {
      ok: true,
      task: {
        id: task.id,
        // 版本 B：抽屉「引用」一栏显示 tk-；`id` 仍是动作键（不渲染）。
        ref: task.ref ?? null,
        title: task.title,
        goal: task.goal,
        status: task.status,
        targetDir: task.target_dir ?? null,
        target: task.target ?? null,
        readOnly: task.read_only === true,
        // P8：计划模式（面板小标 / 抽屉概览/状态行）。
        planFirst: task.plan_first === true,
        planState: planStateOf(task),
        // P9：worktree 隔离（抽屉概览显示分支/检出/基线/决定者；普通任务 worktreeState='none'）。
        worktreeState: task.worktree_state ?? 'none',
        worktreeBranch: task.worktree_branch ?? null,
        worktreePath: task.worktree_path ?? null,
        worktreeBase: task.worktree_base ?? null,
        worktreeSource: task.worktree_source ?? 'default',
        group: task.group_id ?? null,
        priority: task.priority ?? 0,
        dependsOn: task.depends_on,
        writeScopes: task.write_scopes,
        question: task.question ?? null,
        options: task.options,
        error: task.error ?? null,
        createdAt: task.created_at,
        updatedAt: task.updated_at,
        artifacts: task.artifacts,
        artifactDir: task.artifact_dir,
        artifactStoreDir: task.artifact_store_dir,
        artifactStage: task.artifact_stage,
        deliveryPending: isDeliveryPending(task),
        brief: task.brief,
        // 平台 goal 只读镜像：面板只展示，不提供暂停/恢复/清除动作。
        goalState: task.goal_state ?? null,
        // B1 最新返回消息：台账只存借条（P1）；正文由 detailBody 冷读宿主会话日志后补 `text`。
        lastMessage: task.last_message ?? null,
        // delivered 两段式：交付时间与关闭原因（协调者确认 / 超时自动完成）；旧行都是 null。
        deliveredAt: task.delivered_at ?? null,
        closeReason: task.close_reason ?? null,
        closeReasonLabel: task.close_reason === null || task.close_reason === undefined ? null : closeReasonLabel(task.close_reason),
        // P2-3 交接契约 v1：完整交接对象（谁/何时确认、轮次、验收与产物证据）；没交付过是 null。
        handoff: handoffOfTask(db, task),
        // P2-4（D6）：官方 Team 板关联视图（台账 id/revision + 官方当前行，只读）；没关联是 null。
        // 读不到官方板时退化成「只有台账那一半 + degraded」，抽屉照样能打开。
        teamTask: teamOf(task),
        // P2-1 A1：交付前机器验收的完整证据（spec + 每条 check 的退出码/耗时/输出尾部）；没跑过是 null。
        acceptance: task.acceptance ?? null,
        // 面板按钮可见性与动作门控同源（src/panel-gates.js）：前端只读这三个字段，不抄状态表。
        canFollowup: canFollowup(task),
        canClose: canClose(task),
        canDelete: canDelete(task, { activeDependents }),
        count: {
          messages: messages.length,
          artifacts: task.artifacts.length,
          dependencies: dependencies.length,
          dependents: dependents.length,
        },
      },
      dependencies,
      dependents,
      // R3：消息里提到的引用 → 台账现名/墓碑状态（客户端 RefText 查表用，不认识的引用原样显示）。
      refs,
      messages,
    }
  }

  /**
   * 面板详情 + 正文（P1 读侧）：在同步 `detailOf` 之上按需冷读宿主会话日志，把
   * `lastMessage.text` 填成全文，并给出 `body:{source, unavailable?}` 说明来源。
   *
   * 为什么不在 `detailOf` 里直接 await：面板动作层其余入口（stop/retry/message/delete）
   * 与测试都用同步详情；把异步只留在这一条读路径上，失败时仍能拿到「只有摘要」的完整抽屉。
   */
  const detailBody = async (taskId: unknown) => {
    const base = detailOf(taskId)
    if (base?.ok !== true) return base
    const task = getTask(db, base.task.id)
    if (task === undefined) return base
    const resolved = await readBody(task)
    return {
      ...base,
      task: {
        ...base.task,
        lastMessage: task.last_message === null || task.last_message === undefined
          ? null
          : { ...task.last_message, ...(resolved === null ? {} : { text: resolved.text }) },
      },
      // 读侧降级口径：source=host（宿主会话日志冷读）/ inline|file（旧行自带正文）/
      // summary（读不到，只剩摘要 + unavailable）。
      body: resolved === null
        ? { source: 'none' }
        : { source: resolved.source, ...(resolved.unavailable === undefined ? {} : { unavailable: resolved.unavailable }) },
    }
  }

  const artifactsOf = (limit: unknown = 200) => {
    const numeric = typeof limit === 'number' && Number.isFinite(limit) ? limit : 200
    const max = Math.max(1, Math.min(500, Math.floor(numeric)))
    const items = []
    for (const task of listTasks(db, { active: false })) {
      for (const artifact of Array.isArray(task.artifacts) ? task.artifacts : []) {
        items.push({
          taskId: task.id,
          title: task.title,
          status: task.status,
          childSessionId: task.session_id ?? null,
          targetDir: task.target_dir ?? null,
          project: projectOf(task),
          path: artifact.path,
          label: artifact.label ?? '',
          exists: artifact.exists !== false,
          at: task.updated_at,
          group: task.group_id ?? null,
        })
      }
    }
    // 产物库按任务最近更新倒序；同时回传项目/分组/会话，前端可切「项目 / 日期」视图。
    items.sort((left, right) => (right.at ?? 0) - (left.at ?? 0) || left.path.localeCompare(right.path))
    return { ok: true, items: items.slice(0, max), total: items.length }
  }

  const preview = (taskId: unknown, path: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    const target = typeof path === 'string' ? path : ''
    const artifact = task.artifacts.find(item => item?.path === target)
    if (artifact === undefined) return panelFailure('ARTIFACT_NOT_FOUND', { path: target })
    let stats
    try {
      stats = statSync(artifact.path)
    } catch {
      return panelFailure('ARTIFACT_MISSING', { path: artifact.path })
    }
    if (stats.isDirectory()) return { ok: true, kind: 'directory', path: artifact.path, size: null, text: '' }
    if (!stats.isFile()) return panelFailure('ARTIFACT_NOT_FILE', { path: artifact.path })
    const length = Math.min(stats.size, PREVIEW_BYTES)
    const buffer = Buffer.alloc(length)
    let fd
    let read = 0
    try {
      fd = openSync(artifact.path, 'r')
      read = readSync(fd, buffer, 0, length, 0)
    } catch (error) {
      return panelFailure('ARTIFACT_READ_FAILED', { reason: errorTextOf(error) })
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 关闭失败不覆盖已读内容 */ }
      }
    }
    const body = buffer.subarray(0, read)
    if (body.includes(0)) {
      return { ok: true, kind: 'binary', path: artifact.path, size: stats.size, text: '', truncated: stats.size > read }
    }
    return {
      ok: true,
      kind: 'text',
      path: artifact.path,
      size: stats.size,
      truncated: stats.size > read,
      text: body.toString('utf8'),
    }
  }

  const stop = async (taskId: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    // 幂等：已收尾（done/failed/cancelled/orphaned）都按成功返回（already:true），
    // 面板显示「已是该状态」而不是报错。
    // 判据是 `releases` 能力，不是「流程终态」：0.19.x 用后者（不含 failed），于是对失败任务再点
    // 「停止」会走 failed → cancelled，把「失败」抹成「已取消」（审计 §2.3.2 第 3 条，可触发）。
    if (stopIsIdempotent(task)) {
      return { ok: true, taskId: task.id, status: task.status, already: true }
    }
    const warnings: Array<{ code: string; error: string }> = []
    const warn = (code: string, error: unknown): string => {
      const reason = errorTextOf(error)
      warnings.push({ code, error: reason })
      return reason
    }
    if (task.target !== null && task.target !== undefined) {
      try { await dispatcher.stop(task.target, task.id, task.coordinator_session) } catch (error) {
        log('ui.stop.failed', { taskId: task.id, detail: { error: warn('STOP_DISPATCH_FAILED', error) } })
        void goalBridge?.clear?.(task.id, task.target)
      }
    }
    try { queue.remove(task.id) } catch (error) {
      // 内存队列删不掉不阻断取消：任务已是 cancelled，pump 不会再派发它。
      log('ui.stop.queue.failed', { taskId: task.id, detail: { error: warn('STOP_QUEUE_FAILED', error) } })
    }
    try {
      transition(db, task.id, 'cancelled')
    } catch (error) {
      // 并发双 stop：另一个请求已迁到 cancelled，按幂等成功返回，不要把第二次点击报成失败。
      const latest = getTask(db, task.id)
      if (latest?.status === 'cancelled') {
        return { ok: true, taskId: task.id, status: 'cancelled', already: true, ...(warnings.length > 0 ? { warnings } : {}) }
      }
      return panelFailure('STOP_FAILED', { reason: errorTextOf(error) }, { taskId: task.id })
    }
    releaseTaskSession(task, id => dispatcher.releaseWritableRoots?.(id), {
      onError: error => log('ui.stop.release.failed', { taskId: task.id, detail: { error: warn('STOP_RELEASE_FAILED', error) } }),
    })
    // S10'：stop 是终态动作，允许**无 token 强清**该任务的全部占位（不在途投递会由 dispatch.stop 收口）。
    try { releaseWriteHold(task.id) } catch { /* 占位释放失败只影响 TTL */ }
    // P9：终态按 worktreeCleanup 档位清理（默认 off = 全保留）。
    try { cleanupWorktree?.(getTask(db, task.id) ?? task) } catch (error) {
      log('ui.stop.cleanup.failed', { taskId: task.id, detail: { error: warn('STOP_CLEANUP_FAILED', error) } })
    }
    log('ui.stop', { taskId: task.id })
    try { queue.pump() } catch (error) {
      log('ui.stop.pump.failed', { taskId: task.id, detail: { error: warn('STOP_QUEUE_FAILED', error) } })
    }
    return { ok: true, taskId: task.id, status: 'cancelled', ...(warnings.length > 0 ? { warnings } : {}) }
  }

  const retry = async (taskId: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    const status = current()
    // 判定序列与工具层同一份（src/task/actions.ts）：门控 / 幂等 / 链外重复 / 依赖 / 写域 / 复用检出占用。
    // 面板与工具层的差异只有两处：这里多判一次「主会话失效先拒绝」（live），以及建任务时的产物根与归属。
    const plan = planRetry({
      db,
      task,
      mode: config?.sameDirGuard,
      defaultDir: defaultDir(),
      labelFor: taskLabel,
      statusLabelOf: statusLabel,
      live: status.live,
    })
    if (plan.ok !== true) {
      if (plan.log !== undefined) log('ui.retry.rejected', { taskId: task.id, detail: plan.log })
      return panelFailure(plan.code, plan.fields)
    }
    if ('existing' in plan) {
      return { ok: true, taskId: plan.existing.id, status: plan.existing.status, already: true, retryOf: task.id }
    }
    if (plan.note !== '') {
      log('ui.retry.concurrent-write', { taskId: task.id, detail: { mode: plan.mode, targetDir: plan.retryTarget ?? null } })
    }
    // G1：旧尝试进入终态，清掉平台 goal；新任务派发时会重新 create+disarm。
    void goalBridge?.clear?.(task.id, task.session_id)
    let retried: Task
    try {
      const created = createTask(db, retryTaskPayload({
        task,
        plan,
        artifactRoot: artifactDir(),
        // 0.36.0：重派沿用原任务的协调者归属（同一次需求的延续）；创建者已不在名单时才回落主协调者。
        coordinatorSession: (() => {
          const owner = task.coordinator_session
          const ids = Array.isArray(status.ids) ? status.ids : []
          return typeof owner === 'string' && ids.includes(owner) ? owner : (status.id ?? owner)
        })(),
      }))
      if (created === undefined) throw new Error('创建任务失败')
      retried = created
      writeRetryBrief(db, retried)
    } catch (error) {
      return panelFailure('RETRY_FAILED', { reason: errorTextOf(error) })
    }
    log('ui.retry', { taskId: retried.id, detail: { retryOf: task.id, status: retried.status } })
    if (retried.status === 'waiting_dep') return { ok: true, taskId: retried.id, status: retried.status }
    let outcome
    try {
      outcome = await queue.enqueueAndPump(retried.id)
    } catch (error) {
      // 排队/派发异常：任务已建，返回新任务 id 方便面板定位；错误码仍是 RETRY_FAILED。
      return panelFailure('RETRY_FAILED', { reason: errorTextOf(error) }, { taskId: retried.id })
    }
    if (outcome.task?.status === 'failed') {
      // P9：重派也可能在建检出之后失败 → 按档位清理（默认 off = 保留）。
      try { cleanupWorktree?.(outcome.task) } catch { /* 清理失败只影响磁盘 */ }
      // 终态：强清新任务的占位（旧任务在失败态也无法再投递）——S10' 允许终态无 token 释放。
      try { releaseWriteHold(retried.id) } catch { /* ignore */ }
      return panelFailure('RETRY_FAILED', { reason: outcome.task.error ?? '子会话创建失败' }, { taskId: retried.id })
    }
    return { ok: true, taskId: retried.id, status: outcome.task?.status ?? 'pending' }
  }

  const message = async (taskId: unknown, text: unknown, requestId?: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    const content = typeof text === 'string' ? text.trim() : ''
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    if (content === '') return panelFailure('MESSAGE_EMPTY')
    // 与面板按钮同源（panel-gates.followupGate）：终态/等前置/待派发/失败/无会话一律拒绝。
    const denied = followupFailure(task)
    if (denied !== undefined) return denied
    const target = task.target
    if (target === null) return panelFailure('MESSAGE_NO_SESSION', { label: taskLabel(task) })
    ensureArtifactDirectory(db, task, artifactDir())
    // 幂等：同任务 + 同文本 + 窗口内已成功投递过 → 视为同一次点击，不重复发、不重复累计 attempts。
    // 上一次投递失败（后面有 delivery_failed 行）不算成功，窗口内允许立刻重发。
    const configuredDedupe = config?.messageDedupeMs
    const dedupeMs = typeof configuredDedupe === 'number' && Number.isFinite(configuredDedupe)
      ? Math.max(0, Math.trunc(configuredDedupe))
      : MESSAGE_DEDUPE_MS
    if (dedupeMs > 0) {
      const duplicate = findRecentDeliveredFollowup(db, task.id, content, Date.now() - dedupeMs)
      if (duplicate !== undefined) {
        log('ui.message.duplicate', { taskId: task.id, detail: { seq: duplicate.seq } })
        return { ok: true, taskId: task.id, already: true, duplicate: true }
      }
    }
    // P0-3：与工具层 task_message 同口径——交付过的任务写根已释放，追问前复判写域；
    // 被占用就不投递、不改状态、不写 followup 行（否则面板会绕过并发判定）。
    const guard = decideFollowup({ db, task, mode: config?.sameDirGuard, fallbackTarget: defaultDir() })
    if (guard.action === 'reject') {
      log('ui.message.rejected', {
        taskId: task.id,
        detail: {
          mode: guard.mode,
          targetDir: task.target_dir ?? null,
          conflicts: [...guard.targetConflicts, ...guard.scopeConflicts, ...guard.checkoutConflicts].map(({ task: item }) => item.id),
        },
      })
      return panelFailure('MESSAGE_WRITE_CONFLICT', { label: taskLabel(task), reason: guard.text })
    }
    if (guard.note !== '') {
      log('ui.message.concurrent-write', {
        taskId: task.id,
        detail: {
          mode: guard.mode,
          targetDir: task.target_dir ?? null,
          conflicts: [...guard.targetConflicts, ...guard.scopeConflicts, ...guard.checkoutConflicts].map(({ task: item }) => item.id),
        },
      })
    }
    // followup 先落 pending（待发），投递成功改 delivered，失败改 failed 再补一行 delivery_failed。
    // 详情抽屉据此显示「待发/已投递/投递失败」，不必猜。
    // P1-4（审计 2026-11-23）：借条行先落、hold 后占 —— addMessage 抛错时不再泄漏 hold 与 30s 心跳。
    // 已批准计划任务：写权限在 dispatch.send 的 post-send 授予（投递即记账，投递前不再切沙箱）。
    const planApproved = needsPlanWriteSwitch(task)
    // P1：正文不进台账（真源 = 子会话在宿主的 user/message），只留 digest + 摘要。
    const panelBody = compactMessage('followup', content)
    const seq = addMessage(db, task.id, { kind: 'followup', rendered: panelBody.rendered, meta: { ...(panelBody.meta ?? {}), delivery: 'pending' } })
    // guard 通过 → 先占住写域（内存 hold，owner token = panel:<requestId>），再 await 投递；
    // 失败/成功都只释放自己那一条（工具同时投递时不会互放）。
    const holdToken = `panel:${typeof requestId === 'string' && requestId !== '' ? requestId : randomUUID()}`
    const releaseHold = withWriteHold({
      taskId: task.id,
      ownerToken: holdToken,
      targetDir: taskTargetDir(task),
      writeScopes: task.write_scopes,
      checkoutPath: task.worktree_path,
    }, () => releaseWriteHold(task.id, holdToken))
    let messageId: string | undefined
    try {
      // P2（审计）：没有 sendReliable 的回退也必须带全参数——少传 targetDir/readOnly/attemptKey 会绕过
      // 写域口径与幂等键（面板「追加」与工具 task_message 必须是同一条投递链）。
      // P0-2（审计）：计划任务未批准时按只读投递（= 不注册可写根），否则批准前就会注册可写根。
      // planPhase：计划阶段把沙箱补成 workspace-write（$TMPDIR/scratch 可写），但仍不注册可写根。
      // coordinatorSession（0.36.0）：parent/默认 cwd 用任务自己的协调者；它没打开时给可读失败。
      const sendArgs: [string, string, AbortSignal | undefined, string | undefined, string, boolean | undefined, string | undefined, string | undefined, SendOptions] = [target, content, undefined, taskTargetDir(task) || undefined, task.id, dispatchReadOnly(task), objectiveForMessage(task.goal, content), task.access === 'full' ? 'full' : undefined, { planApproved, planPhase: planPhaseMode(task), attemptKey: `followup:${task.id}:${seq}`, coordinatorSession: task.coordinator_session }]
      const sent = typeof dispatcher.sendReliable === 'function'
        ? await dispatcher.sendReliable(...sendArgs)
        : await dispatcher.send(...sendArgs)
      messageId = normalizeMessageId(sent)
    } catch (error) {
      if (errorCodeOf(error) === WRITE_DOMAIN_DENIED) {
        setMessageDelivery(db, task.id, seq, 'failed', { error: errorTextOf(error) })
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${errorTextOf(error)}` })
        log('ui.message.rejected', { taskId: task.id, detail: { reason: 'write-domain-denied' } })
        return panelFailure('MESSAGE_WRITE_CONFLICT', { label: taskLabel(task), reason: errorTextOf(error) })
      }
      const reason = errorTextOf(error)
      // 0.36.0（多协调者，用户拍板决策 3）：创建者协调者没打开 → 明确 409 码，不改任务状态。
      if (errorCodeOf(error) === 'COORDINATOR_OFFLINE') {
        setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
        addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reason}` })
        log('ui.message.failed', { taskId: task.id, detail: { reason: 'coordinator-offline' } })
        return panelFailure('TASK_DISPATCH_COORDINATOR_OFFLINE', { sessionId: task.coordinator_session })
      }
      setMessageDelivery(db, task.id, seq, 'failed', { error: reason })
      addMessage(db, task.id, { kind: 'delivery_failed', rendered: `[投递失败] ${reason}` })
      const latest = getTask(db, task.id)
      // B1：与工具层 task_message 的失败分支同口径（src/tools/task-message.ts:215-232）：
      // 不可达 → orphaned + 释放会话；waiting_user / delivered → 只记原因；能转 waiting_user → 转；
      // 其余 → failed + 释放会话。面板原来既没有 unreachable 分支也没有 failed 兜底。
      if (latest !== undefined && isUnreachable(error) && canTransition(latest.status, 'orphaned')) {
        log('ui.orphaned', { taskId: task.id, sessionId: task.session_id, detail: { reason } })
        transition(db, task.id, 'orphaned', { error: `子会话不可达：${reason}` })
        releaseResources(task, 'orphaned')
        return panelFailure('MESSAGE_UNREACHABLE', { label: taskLabel(task), reason })
      }
      // 「等你确认」上追问失败：保持原状态只记原因。
      if (latest !== undefined && latest.status === 'waiting_user') {
        setTaskError(db, task.id, reason)
      } else if (latest !== undefined && latest.status === 'delivered') {
        // 待确认任务追问失败：交付结果还在，保持 delivered 只记原因，别把它降级成等待/失败。
        setTaskError(db, task.id, reason)
      } else if (latest !== undefined && canTransition(latest.status, 'waiting_user')) {
        transition(db, task.id, 'waiting_user', { error: reason })
      } else if (latest !== undefined) {
        transition(db, task.id, 'failed', { error: reason })
        releaseResources(task, 'failed')
      }
      log('ui.message.failed', { taskId: task.id, detail: { error: reason } })
      return panelFailure('MESSAGE_DELIVERY_FAILED', { reason })
    } finally {
      releaseHold()
    }
    // —— post-send：消息已是事实，记账失败只 log（不能变成「投递失败」让用户重发）——
    let plan: { approved: boolean; revising: boolean; note: string } | undefined
    try {
      setMessageDelivery(db, task.id, seq, 'delivered', { messageId: messageId ?? null })
      touchTask(db, task.id)
      // 追问必达（与工具层 task_message 同口径）：面板「追加」投递成功 = 在等这条任务的下一条回报，
      // 下一份 progress 跳过通知水位立刻送达（t-99d4a98c）。
      markReportExpected(db, task.id)
      const latest = getTask(db, task.id)
      // 「待确认」上追问 = 回到 running 复用同一个子会话（可写根没释放）。
      if (latest !== undefined && RESUMABLE.has(latest.status)) {
        try { transition(db, task.id, 'running', { error: null }) } catch { /* ignore */ }
      }
      clearTaskQuestion(db, task.id)
      incrementAttempts(db, task.id)
      // P0-4：面板「追加」**不再批准计划**（用户 2026-11-23 拍板：面板不加批准入口、message 不改 plan_state）。
      // 与工具 message 同口径：只记讨论/修订，沙箱与 plan_state 都不动；批准只在协调者侧 task_message({action:'approve'})。
      if (isPlanTask(task)) {
        const planState = planStateOf(task)
        if (planState === 'planning' || planState === 'waiting_user' || planState === 'revising') {
          plan = {
            approved: false,
            revising: planState === 'waiting_user' || planState === 'revising',
            note: planState === 'planning' ? PLAN_MESSAGE_NOTES.discussion : PLAN_MESSAGE_NOTES.revising,
          }
        }
      }
    } catch (error) {
      log('ui.message.post-send-failed', { taskId: task.id, detail: { error: errorTextOf(error) } })
    }
    log('ui.message', { taskId: task.id })
    return {
      ok: true,
      taskId: task.id,
      ...(plan === undefined ? {} : { plan }),
      ...(guard.note === '' ? {} : { warning: guard.note }),
    }
  }

  // 确认交付（delivered → done）：与工具 task_message action:close 共用 closeDelivered，二次确认在 client。
  const close = async (taskId: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    const gate = closeGate(task)
    if (gate.ok !== true) {
      const statusText = statusLabel(task.status)
      // A10：只共用这一个谓词（工具层 tools/task-message.ts 的 post-hoc 映射改用同一份能力判定）。
      return hasCap(task.status, 'terminal')
        ? panelFailure('CLOSE_TASK_ENDED', { label: taskLabel(task), statusLabel: statusText })
        : panelFailure('CLOSE_NOT_DELIVERED', { label: taskLabel(task), statusLabel: statusText })
    }
    const outcome = closeDelivered({
      db,
      taskId: task.id,
      reason: CLOSE_REASONS.coordinator,
      // P2-3：面板确认 = `panel`（与工具 coordinator / 超时 timeout 区分，落 accepted_by）。
      by: 'panel',
      releaseSession,
      completeGoal: closed => { void goalBridge?.complete?.(closed.id, closed.session_id) },
      cleanupWorktree,
      pump: () => queue.pump(),
      logger,
    })
    if (outcome.ok !== true) {
      const latest = outcome.task ?? task
      return panelFailure('CLOSE_NOT_DELIVERED', { label: taskLabel(latest), statusLabel: statusLabel(latest.status) })
    }
    log('ui.close', { taskId: task.id, detail: { already: outcome.already === true } })
    return { ok: true, taskId: task.id, status: 'done', ...(outcome.already === true ? { already: true } : {}) }
  }

  // 删除任务（面板「删除子会话/任务」）：门控 = 终态 + 没有活跃下游依赖。
  // 二次确认在 client（confirmDelete）做；这里不信任前端，任何状态都重新判定。
  const remove = async (taskId: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    // 活跃下游依赖删掉前置后会变「缺前置」直接失败（deps.js 的 missing 分支），所以只挡活跃的。
    const dependents = listTasks(db, { active: true }).filter(item => item.depends_on.includes(task.id))
    const gate = deleteGate(task, { activeDependents: dependents.length })
    if (gate.ok !== true) {
      if (gate.reason === 'has_dependents') {
        const links = dependents.slice(0, 3).map(item => taskLabel(item)).join('、')
        return panelFailure('DELETE_HAS_ACTIVE_DEPENDENTS', {
          label: taskLabel(task),
          links: dependents.length > 3 ? `${links} 等 ${dependents.length} 个` : links,
        })
      }
      // 活跃任务先停止；unknown 状态按「不是终态」拒绝，不猜可删。
      return panelFailure('DELETE_TASK_ACTIVE', { label: taskLabel(task), statusLabel: statusLabel(task.status) })
    }
    const removed = deleteTask(db, task.id)
    if (removed === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    log('ui.delete', { taskId: task.id, detail: { status: task.status, ...removed.deleted } })
    return { ok: true, taskId: task.id, deleted: removed.deleted }
  }

  return { detail: detailOf, detailBody, artifacts: artifactsOf, preview, stop, retry, message, close, delete: remove, short }
}

/** 面板动作门面（host-route / wiring 按此形状消费）。 */
export type PanelActions = ReturnType<typeof createPanelActions>

// 面板动作：/api/orchestrator 的 stop/retry/message/delete/detail/artifacts/preview。
// 与工具层共享同一台账/队列/派发器；鉴权由连接层 owner-only 负责。
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { compactMessage } from '../../runtime-core/src/message-body.ts'
import { assertNever } from '../../kernel/src/result.ts'
import { resolveLastMessage } from '../../runtime-core/src/last-message.ts'
import type { LastMessageBodyPort } from '../../runtime-core/src/last-message.ts'
import {
  addMessage, clearTaskQuestion, createTask, deleteTask, findRecentDeliveredFollowup, getTask, listTasks,
  recentMessages, setMessageDelivery, setTaskError, transition, touchTask, incrementAttempts, markReportExpected,
} from '../../runtime-core/src/ledger.ts'
import type { MessageDelivery, RecentMessage, Task } from '../../runtime-core/src/ledger.ts'
import type { QueueHandle } from '../../runtime-flow/src/queue.ts'
import type { SendOptions } from '../../runtime-task/src/dispatch.ts'
import { taskLabel } from '../../kernel/src/task/label.ts'
import { refsInText, taskRefInfo, taskRefTokenOfAny } from '../../kernel/src/task/ref.ts'
import { ensureArtifactDirectory } from '../../runtime-core/src/artifact/store.ts'
import { statusLabel } from '../../kernel/src/state.ts'
import { panelFailure } from '../../kernel/src/action-errors.ts'
import type { PanelFailure } from '../../kernel/src/action-errors.ts'
import { coordinatorIdsOf, type CoordinatorStatus } from '../../kernel/src/coordinator-set.ts'
// P0-2/P0-3：面板「追加」与 task_message 同口径——判定走 write/gate 门面（共用同一份判定 + 内存占位），
// 面板重派（retry）同样必须在建任务前判写域（以前这里完全绕过）。
import { decideFollowup } from '../../runtime-task/src/write/gate.ts'
// P0-4：面板**没有**批准入口（plan-approve 仍是 UNKNOWN_ENDPOINT 的反例清单），message 只记讨论/修订。
// 已批准计划任务的写入意图走 `send(..., { planApproved:true })`（授权在 post-send），面板不再有切沙箱前置。
import { dispatchReadOnly, isPlanTask, needsPlanWriteSwitch, planPhaseMode, planStateOf } from '../../runtime-agents/src/plan-mode.ts'
import { PLAN_MESSAGE_NOTES } from '../../kernel/src/copy.ts'
import { closeGate, deleteGate, followupGate, stopIsIdempotent } from '../../surfaces-core/src/panel-gates.ts'
import {
  attemptKeyOf, commitFollowup, deliverFollowup, holdTokenOf, registerFollowup,
  retryTask, settleDeliveryFailure, stopTask,
} from '../../surfaces-core/src/followup.ts'
import type { FollowupPorts } from '../../surfaces-core/src/followup.ts'
import { hasCap, statusSet } from '../../kernel/src/status-facts.ts'
import { CLOSE_REASONS, closeDelivered, closeReasonLabel, releaseTaskSession } from '../../runtime-flow/src/delivered.ts'
// 统一资源释放：面板追问失败 / 子会话不可达落到终态时，与工具层走同一份状态策略。
// P2-3 交接契约 v1：抽屉里的交接对象与 task_status / JSONL 同源（src/handoff.js 是唯一字段真源）。
import { handoffOfTask } from '../../runtime-agents/src/handoff.ts'
import { errorMessage, isObject, safeLogOf } from '../../kernel/src/util.ts'
import { taskCore, taskDetail, taskGates } from '../../surfaces-core/src/task-view.ts'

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
  coordinatorStatus?: () => CoordinatorStatus
  logger?: PanelLogger
  goalBridge?: PanelGoalBridge
  cleanupWorktree?: (task?: unknown) => unknown
  teamBoard?: (task: Task) => unknown
  bodySource?: LastMessageBodyPort
  defaultCwd?: string | (() => unknown)
  artifactCwd?: string | (() => unknown)
}

/** 错误的 `code`（非对象/无 code 时 undefined）。 */
const projectOf = (task: Task): string | null => {
  const dir = typeof task.target_dir === 'string' ? task.target_dir.trim() : ''
  if (dir === '') return null
  const tail = dir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop()
  return tail === undefined || tail === '' ? dir : tail
}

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
    case 'ended':
    case 'not_found':
      return panelFailure('MESSAGE_TASK_ENDED', { label, statusLabel: statusText })
    default:
      return assertNever(gate)
  }
}

export function createPanelActions({
  db, dispatcher, queue, config, coordinatorStatus, logger, goalBridge, cleanupWorktree, teamBoard, bodySource, defaultCwd, artifactCwd,
}: PanelActionsDeps) {
  const log = safeLogOf(logger)
  // A8a/A8b：释放子会话可写根的**唯一**口径（共享 `releaseTaskSession`：空 id 提前返回、异常吞掉）——
  // close / stop / B1 的会话丢失共用；需要审计的调用点通过 onError 记日志。
  const releaseSession = (target: string | Task | null | undefined, onError?: (error: unknown) => void) =>
    releaseTaskSession(target, id => dispatcher.releaseWritableRoots?.(id), onError === undefined ? {} : { onError })
  // 追问 / 续跑 / 停止 / 重派与 task_message 共用同一条管线（台账写序与占位锁同源）。
  const ports: FollowupPorts = { db, dispatcher, queue, goalBridge, cleanupWorktree, log }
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
  const current = (): CoordinatorStatus => typeof coordinatorStatus === 'function' ? coordinatorStatus() : { live: true }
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
        ...taskDetail({
          ...taskCore(task),
          ...taskGates(task, activeDependents),
        }, [
          {
            kind: 'goal',
            payload: { goal: task.goal, target: task.target, goalState: task.goal_state, brief: task.brief, lastMessage: task.last_message ?? null },
          },
          {
            kind: 'group',
            payload: {
              group: task.group_id,
              closeReasonLabel: task.close_reason === null || task.close_reason === undefined ? null : closeReasonLabel(task.close_reason),
            },
          },
          { kind: 'handoff', payload: { handoff: handoffOfTask(db, task) } },
          { kind: 'acceptance', payload: { acceptance: task.acceptance } },
          { kind: 'team', payload: { teamTask: teamOf(task) } },
        ]),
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
      return panelFailure('ARTIFACT_READ_FAILED', { reason: errorMessage(error) })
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
    const outcome = await stopTask(ports, task)
    if (!outcome.ok) {
      const error = outcome.warnings.find(item => item.code === 'STOP_FAILED')?.error ?? '停止失败'
      return panelFailure('STOP_FAILED', { reason: error }, { taskId: task.id })
    }
    const warnings = outcome.warnings.filter(item => item.code !== 'STOP_FAILED')
    return { ok: true as const, taskId: task.id, status: outcome.status, ...(outcome.already ? { already: true } : {}), ...(warnings.length > 0 ? { warnings } : {}) }
  }

  const retry = async (taskId: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    const status = current()
    const owner = task.coordinator_session
    const coordinatorSession = typeof owner === 'string' && coordinatorIdsOf(status).includes(owner)
      ? owner
      : (status.id ?? owner)
    const outcome = await retryTask(ports, {
      task,
      mode: config?.sameDirGuard,
      defaultDir: defaultDir(),
      labelFor: taskLabel,
      statusLabelOf: statusLabel,
      live: status.live,
      artifactRoot: artifactDir(),
      coordinatorSession,
      eventPrefix: 'ui',
    })
    if (outcome.kind === 'rejected') return panelFailure(outcome.code, outcome.fields)
    if (outcome.kind === 'existing') {
      return { ok: true as const, taskId: outcome.task.id, status: outcome.task.status, already: true, retryOf: task.id }
    }
    if (outcome.kind === 'unavailable') return panelFailure('MAIN_SESSION_UNAVAILABLE')
    if (outcome.kind === 'failed') return panelFailure('RETRY_FAILED', { reason: outcome.reason }, { taskId: outcome.task.id })
    return { ok: true as const, taskId: outcome.task.id, status: outcome.task.status }
  }

  const message = async (taskId: unknown, text: unknown, requestId?: unknown) => {
    const task = getTask(db, String(taskId ?? ''))
    const content = typeof text === 'string' ? text.trim() : ''
    if (task === undefined) return panelFailure('TASK_NOT_FOUND', { taskId })
    if (content === '') return panelFailure('MESSAGE_EMPTY')
    // 与面板按钮同源（panel-gates.followupGate）：终态/等前置/待派发/失败/无会话一律拒绝。
    const denied = followupFailure(task)
    if (denied !== undefined) return denied
    ensureArtifactDirectory(db, task, artifactDir())
    // 幂等：同任务 + 同文本 + 窗口内已成功投递过 → 视为同一次点击，不重复发、不重复累计 attempts。
    const configuredDedupe = config?.messageDedupeMs
    const dedupeMs = typeof configuredDedupe === 'number' && Number.isFinite(configuredDedupe)
      ? Math.max(0, Math.trunc(configuredDedupe))
      : MESSAGE_DEDUPE_MS
    if (dedupeMs > 0) {
      const duplicate = findRecentDeliveredFollowup(db, task.id, content, Date.now() - dedupeMs)
      if (duplicate !== undefined) {
        log('ui.message.duplicate', { taskId: task.id, detail: { seq: duplicate.seq } })
        return { ok: true as const, taskId: task.id, already: true, duplicate: true }
      }
    }
    // P0-3：与工具层 task_message 同口径——交付过的任务写根已释放，追问前复判写域。
    const guard = decideFollowup({ db, task, mode: config?.sameDirGuard, fallbackTarget: defaultDir() })
    const conflicts = [...guard.targetConflicts, ...guard.scopeConflicts, ...guard.checkoutConflicts].map(({ task: item }) => item.id)
    if (guard.action === 'reject') {
      log('ui.message.rejected', { taskId: task.id, detail: { mode: guard.mode, targetDir: task.target_dir ?? null, conflicts } })
      return panelFailure('MESSAGE_WRITE_CONFLICT', { label: taskLabel(task), reason: guard.text })
    }
    if (guard.note !== '') {
      log('ui.message.concurrent-write', { taskId: task.id, detail: { mode: guard.mode, targetDir: task.target_dir ?? null, conflicts } })
    }
    // 借条行先落、hold 后占；失败先标借条再出回执（顺序不变，实现与 task_message 共用）。
    const seq = registerFollowup(db, task, { kind: 'followup', body: content })
    const delivery = await deliverFollowup(ports, {
      task,
      body: content,
      seq,
      attemptKey: attemptKeyOf('followup', task.id, seq),
      planApproved: needsPlanWriteSwitch(task),
      holdToken: holdTokenOf('panel', requestId),
      failurePrefix: '[投递失败]',
      holdReleaseEvent: 'ui.message.hold-release-failed',
    })
    if (!delivery.ok) {
      const disposition = settleDeliveryFailure(ports, task, delivery)
      if (disposition === 'write-conflict') {
        log('ui.message.rejected', { taskId: task.id, detail: { reason: 'write-domain-denied' } })
        return panelFailure('MESSAGE_WRITE_CONFLICT', { label: taskLabel(task), reason: delivery.reason })
      }
      if (disposition === 'coordinator-offline') {
        log('ui.message.failed', { taskId: task.id, detail: { reason: 'coordinator-offline' } })
        return panelFailure('TASK_DISPATCH_COORDINATOR_OFFLINE', { sessionId: task.coordinator_session })
      }
      if (disposition === 'unreachable') {
        log('ui.orphaned', { taskId: task.id, sessionId: task.session_id, detail: { reason: delivery.reason } })
        return panelFailure('MESSAGE_UNREACHABLE', { label: taskLabel(task), reason: delivery.reason })
      }
      log('ui.message.failed', { taskId: task.id, detail: { error: delivery.reason } })
      return panelFailure('MESSAGE_DELIVERY_FAILED', { reason: delivery.reason })
    }
    // —— post-send：消息已是事实，记账失败只 log（不能变成「投递失败」让用户重发）——
    let plan: { approved: boolean; revising: boolean; note: string } | undefined
    try {
      commitFollowup(ports, { task, seq, messageId: delivery.messageId })
      // P0-4：面板「追加」不再批准计划，只记讨论/修订；批准只在协调者侧 task_message({action:'approve'})。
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
      log('ui.message.post-send-failed', { taskId: task.id, detail: { error: errorMessage(error) } })
    }
    log('ui.message', { taskId: task.id })
    return {
      ok: true as const,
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

  return { detail: detailOf, detailBody, artifacts: artifactsOf, preview, stop, retry, message, close, delete: remove }
}

/** 面板动作门面（host-route / wiring 按此形状消费）。 */
export type PanelActions = ReturnType<typeof createPanelActions>

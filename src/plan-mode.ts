// 子任务计划模式（P8）：planFirst 任务「只读沙箱 + plan-mode 提示」起步，**显式批准**后才切回可写。
//
// 职责切分（与 docs/ARCHITECTURE.md「计划阶段」一致）：
// - 进入/退出运行期状态（sandbox/mode、planMode.set、exit_plan_mode guard）在 src/dispatch.ts；
// - 台账只存编排视图：plan_first（是否计划任务）+ plan_state（六值 = 四态 + none/rejected）；
// - 本模块放纯映射、批准前置判定与**纯记账**函数，tools.js 复用，避免两处口径。
//
// P0-4（2026-11-23 用户拍板）：批准是**显式动作** `task_message({ action:'approve' })`。
// 普通 `message` 在计划任务上只记讨论/修订，不会批准；前置三条见 planApproveGate。
// v6/v7：首批准只记账（`recordApproval`），写权限在**续派投递的 post-send** 由 dispatch 授予。
import type { DatabaseSync } from 'node:sqlite'
import { clearTaskQuestion, setPlanState, setTaskAccepted } from './ledger.ts'
import type { PlanState, Task } from './ledger/tasks.ts'
// P1-C 文案单源：计划阶段的原子句在 src/copy.ts，这里只做本域的映射与一次「批准后恢复执行」。
import { EXIT_PLAN_MODE_DENIAL, PLAN_FIRST_DETAIL, PLAN_PHASE_LINES, PLAN_STATUS_LINES } from './copy.ts'

export { EXIT_PLAN_MODE_DENIAL, PLAN_FIRST_DETAIL, PLAN_PHASE_LINES, PLAN_STATUS_LINES }

/**
 * 台账 plan_state 的合法值（四态 + none/rejected，与 docs/ARCHITECTURE.md 的迁移表一致）。
 *
 * planning →（blocked）waiting_user →（调整）revising →（approve）approved；
 * 未批准就进终态 / delivered 的三个态统一收口成 rejected（见 ledger.nextPlanStateOnTransition）。
 */
export const PLAN_STATES = Object.freeze(['none', 'planning', 'waiting_user', 'revising', 'approved', 'rejected'] as const)

/** 面板 / `task_status` / `task_detail` 用的计划状态文案（客户端 constants.js 必须同值）。 */
export const PLAN_STATE_LABEL = {
  none: '无计划状态',
  planning: '计划中（仓库只读探索）',
  waiting_user: '计划待拍板（已提交计划）',
  revising: '修订中（子会话只读改计划）',
  approved: '已批准执行',
  rejected: '计划未通过',
} satisfies Readonly<Record<PlanState, string>>

/** 列表行「计划中」小标（只在未批准的三态出现；已批准/已结束不加）。 */
const PLAN_LIST_MARKER = '计划中'

/**
 * 批准前的三个态：运行期都还是只读（`task_detail` 权限、并行策略例外、消息回执都按它判断）。
 * 与 `PLAN_STATES` 分开导出：调用方要的是「还没批准」这个语义，不是状态全集。
 */
export const UNAPPROVED_PLAN_STATES: readonly PlanState[] = Object.freeze(['planning', 'waiting_user', 'revising'] as const)

/** 每个未批准态在列表行尾的小标（`approved`/`rejected`/`none` 不加字样）。 */
const PLAN_LIST_MARKERS: Readonly<Partial<Record<PlanState, string>>> = Object.freeze({
  planning: `·${PLAN_LIST_MARKER}`,
  waiting_user: '·计划待批',
  revising: '·计划修订',
})

/** 外部任务对象（台账行/测试夹具）：字段按 unknown 收窄。 */
interface TaskView {
  plan_first?: unknown
  plan_state?: unknown
  read_only?: unknown
  status?: unknown
  plan_path?: unknown
  brief?: unknown
  id?: unknown
  target?: unknown
  session_id?: unknown
}

const taskViewOf = (task: unknown): TaskView =>
  task !== null && typeof task === 'object' ? task as TaskView : {}

/** 是否计划任务（台账列优先，兼容旧 brief 快照）。 */
export const isPlanTask = (task: unknown): boolean => {
  const view = taskViewOf(task)
  const brief = view.brief !== null && typeof view.brief === 'object' ? view.brief as { planFirst?: unknown } : {}
  return view.plan_first === true || brief.planFirst === true
}

/** 台账 plan_state 归一：坏值/旧行按 none。 */
export const planStateOf = (task: unknown): PlanState => {
  const state = taskViewOf(task).plan_state
  return typeof state === 'string' && (PLAN_STATES as readonly string[]).includes(state) ? state as PlanState : 'none'
}

/**
 * 投递参数用的运行期沙箱口径（P0-2，审计 2026-11-23）：`dispatch.send` 的 `readOnly` 该传什么。
 *
 * 返回 true：
 * - 只读任务（台账 `read_only` 列）；
 * - **计划任务尚未批准**（plan_state 不是 approved，含 planning/waiting_user/revising/rejected/none）——
 *   这几态子会话**不注册 target 可写根**，续派/续跑必须按「不授权」投递；
 *   否则 `dispatch.send` 会当「可写任务」走 preflight + post-send `ensureWritableRoot`，
 *   在**批准前**就把目标目录登记成可写根（违反「批准前不注册」）。
 *
 * 语义（2026-11-25 解耦后）只表达「不注册可写根 + 不 preflight」这一件事；
 * 沙箱**模式**另由 `planPhaseMode` 决定（计划阶段是 workspace-write，只为让 $TMPDIR/scratch 可写）。
 *
 * 已批准计划任务返回 false：可写由 `send({ planApproved: true })` 的 post-send 授予。
 */
export const dispatchReadOnly = (task: unknown): boolean =>
  taskViewOf(task).read_only === true || (isPlanTask(task) === true && planStateOf(task) !== 'approved')

/**
 * 计划阶段的**沙箱模式**（P8 解耦，2026-11-25）：与 `dispatchReadOnly` 的「不注册可写根」正交。
 *
 * 返回 `'workspace-write'`：计划任务且未批准（`planning`/`waiting_user`/`revising`/`rejected`/`none`）——
 *   宿主的 workspace-write 可写面固定含 `/tmp` 与 `os.tmpdir()`，所以 scratch 可写；而 target 可写根
 *   仍然不注册 ⇒ **仓库物理不可写**。返回值给 `dispatch.send` 的 `options.planPhase`，只在
 *   `readOnly === true` 时生效（漏传即回落只读，是安全方向的降级）。
 * 返回 `'read-only'`：其余（已批准计划任务 / 只读任务 / 普通任务）。
 *
 * 判定口径必须与 `dispatchReadOnly` 的 plan 半边**逐字对齐**（同样是 `!== 'approved'`）：
 * 只按「未批准三态」判定会在 `plan_state='none'` 的旧行上留下「readOnly===true 但模式 read-only」
 * 的空档——那不是安全问题，但会让这些旧计划任务继续写不了 scratch。
 */
export const planPhaseMode = (task: unknown): 'workspace-write' | 'read-only' =>
  isPlanTask(task) === true && planStateOf(task) !== 'approved' ? 'workspace-write' : 'read-only'

/** `task_list` 行尾标记：只有未批准的三态加小标，其它状态不加字样。 */
export function planListMarker(task: unknown): string {
  if (!isPlanTask(task)) return ''
  return PLAN_LIST_MARKERS[planStateOf(task)] ?? ''
}

/** `task_status` 的计划状态行；非计划任务返回 undefined（调用方不追加）。 */
export function planStatusLine(task: unknown): string | undefined {
  if (!isPlanTask(task)) return undefined
  return PLAN_STATUS_LINES[planStateOf(task)] ?? PLAN_STATUS_LINES.none
}

/** 批准前置判定的拒绝码（`task_message` 的 toolFailure 文案按它取）。 */
export type PlanApproveCode =
  | 'PLAN_APPROVE_NOT_PLAN'
  | 'PLAN_APPROVE_NO_BLOCKED'
  | 'PLAN_APPROVE_NOT_WAITING'
  | 'PLAN_APPROVE_NO_PLAN_PATH'

/** 批准前置判定的结果：可批（首批准 / 幂等重批）或拒绝（带错误码与当前计划状态）。 */
export type PlanApproveGateResult =
  | { ok: true; already: false; planState: PlanState }
  | { ok: true; already: true; planState: 'approved' }
  | { ok: false; code: PlanApproveCode; planState?: PlanState }

/**
 * 显式批准的前置判定（纯函数，tools.js 与测试共用，拒绝时不动任何运行期/台账状态）。
 *
 * 三条前置（用户 2026-11-23 拍板；「存在 blocked 报告」用 `plan_state==='waiting_user'` 表达——
 * 这个值只由插件在收到 `task_report blocked` 时写入，是本插件自己的持久事实，不需要新增列）：
 *   1. `isPlanTask`；
 *   2. `plan_state === 'waiting_user'`（已完成探索、交回过计划，且此刻不在修订中）；
 *   3. `status === 'waiting_user'`（子会话空闲等你，避开「跑着的时候被批」）；
 *   4. `plan_path` 非空（计划文档已落盘）。
 * `plan_state === 'approved'` 走幂等成功（`already`），不重复写审计。
 *
 * @returns {{ok: boolean, already?: boolean, code?: string, planState?: string}}
 */
export function planApproveGate(task: unknown): PlanApproveGateResult {
  if (!isPlanTask(task)) return { ok: false, code: 'PLAN_APPROVE_NOT_PLAN' }
  const state = planStateOf(task)
  if (state === 'approved') return { ok: true, already: true, planState: state }
  if (state === 'planning') return { ok: false, code: 'PLAN_APPROVE_NO_BLOCKED', planState: state }
  if (state !== 'waiting_user') return { ok: false, code: 'PLAN_APPROVE_NOT_WAITING', planState: state }
  const view = taskViewOf(task)
  if (view.status !== 'waiting_user') return { ok: false, code: 'PLAN_APPROVE_NOT_WAITING', planState: state }
  if (typeof view.plan_path !== 'string' || view.plan_path === '') {
    return { ok: false, code: 'PLAN_APPROVE_NO_PLAN_PATH', planState: state }
  }
  return { ok: true, already: false, planState: state }
}

/** `recordApproval` 的入参。 */
export interface RecordApprovalOptions {
  db: DatabaseSync
  task?: Task
  log?: (event: string, fields?: Record<string, unknown>) => void
  acceptedBy?: string
  now?: number
}

/** 批准记账的结果。 */
export type RecordApprovalResult =
  | { ok: true, already: false, deferred: true }
  | { ok: false, reason: string }

const errorMessageOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'message' in error ? (error as { message?: unknown }).message : undefined

/**
 * 显式批准 = **纯记账**（B 语义，2026-11-23 用户拍板；v6/v7 收口：投递即记账 + post-send 权威授予）。
 *
 * 只做三件事：`plan_state='approved'` + 审批审计（`accepted_by/accepted_at` + `accepted_kind='plan'`）
 * + 清 `question`（面板「需要你」横幅随之消失，客户端零字节改动）。
 *
 * **不投递、不碰沙箱、不改 status、不调 dispatcher**：批准是台账事实；写权限在**下一次续派投递**时按
 * `planApproved` 走 `dispatch.send` 的 post-send 授予（`grantApprovedWrite` 内部才判写域 + append + 注册）。
 * 因此「批准成功」不等于「当场可写」——回执由 `approvalNote` 如实说明。
 *
 * 幂等：调用方按 `planApproveGate(task).already` 分流——`already` 走 `dispatcher.retryPlanGrant`
 * 重试授予，**不重写审计**（`accepted_at` 保留首次）。
 *
 * @returns {{ok:true, already:false, deferred:true}}
 */
export function recordApproval({ db, task, log = () => {}, acceptedBy = 'coordinator', now = Date.now() }: RecordApprovalOptions): RecordApprovalResult {
  if (task === undefined || task === null) return { ok: false, reason: 'no-task' }
  try {
    setPlanState(db, task.id, 'approved')
  } catch (error) {
    log('task.plan.state-failed', { taskId: task.id, detail: { error: errorMessageOf(error) ?? String(error) } })
  }
  try {
    // 审批审计：与交付确认共用 accepted_by/accepted_at，用 accepted_kind='plan' 区分。
    setTaskAccepted(db, task.id, { acceptedBy, kind: 'plan', acceptedAt: now })
  } catch (error) {
    log('task.plan.audit-failed', { taskId: task.id, detail: { error: errorMessageOf(error) ?? String(error) } })
  }
  // 横幅跟随：批准成功即清问题/选项（host-route 下发 question:null，列表卡/抽屉 Banner/工作台 chip 自动不渲染）。
  try {
    clearTaskQuestion(db, task.id)
  } catch (error) {
    log('task.plan.question-failed', { taskId: task.id, detail: { error: errorMessageOf(error) ?? String(error) } })
  }
  log('task.plan.approved', {
    taskId: task.id,
    sessionId: task.target ?? task.session_id ?? null,
    detail: {
      // 审计三件套：谁批的、何时批的、批的是哪份计划（logs 是审批历史的真源）。
      acceptedBy,
      acceptedAt: now,
      planPath: task.plan_path ?? null,
      // 批准只记账：沙箱/写根都还没动，等下一次续派投递的 post-send 授予。
      granted: false,
    },
  })
  return { ok: true, already: false, deferred: true }
}

/**
 * 续派前是否需要「批准后写入」语义（同步判据，供调用方在 `await` 之前分流）：
 * 只有「计划任务 ∧ plan_state==='approved'」需要——`send(..., { planApproved:true })` 才会先关 plan mode、
 * 再在 post-send 授予可写根。其余任务（含未批准的计划任务）保持原时序。
 */
export const needsPlanWriteSwitch = (task: unknown): boolean =>
  isPlanTask(task) === true && planStateOf(task) === 'approved'

/** 工具结果里补一句「批准已生效 / 沙箱何时切 / 已经批过」，不让协调者以为批完就能写。 */
export function approvalNote(result: unknown): string {
  const view = result !== null && typeof result === 'object' ? result as Record<string, unknown> : {}
  const deferred = view.deferred === true
  if (view.already === true) {
    return deferred
      ? '计划已经是「已批准执行」，无需重复批准（这次重试授予仍未切回可写——续派投递时会再授予一次）。下一步用 task_message 续派实现。'
      : '计划已经是「已批准执行」，无需重复批准（本次重试授予已确认可写根）。下一步用 task_message 续派实现。'
  }
  if (view.ok === true) {
    return deferred
      ? '计划已批准（沙箱待续派时切换）：批准只记账，这次没有改沙箱，也不影响批准生效；'
        + '下一步用 task_message 续派实现——**续派投递后才切可写**，批完还不能直接写。'
      : '计划已批准；下一步用 task_message 续派实现（子会话按计划继续执行）。'
  }
  const reason = view.reason ?? '未知原因'
  return `计划未批准：${String(reason)}。子会话仍是只读；先补前置（计划落盘 / blocked 报告），或 task_message({ action: 'stop' }) 后重派。`
}

// 任务投影的唯一核心：snapshot（列表）与 detail（抽屉）共用 `taskCore`，各自再组合附加字段。
// 客户端 PanelTask 读取的字段必须全部保留；gates 与 panel-gates.ts 同源。
import { taskCard } from '../../kernel/src/card.ts'
import { assertNever } from '../../kernel/src/result.ts'
import { handoffSnapshot } from '../../runtime-agents/src/handoff.ts'
import { planStateOf } from '../../runtime-agents/src/plan-mode.ts'
import { ACTIVE_STATUSES, canClose, canDelete, canFollowup, canSetPlan } from './panel-gates.ts'
import type { Task } from '../../runtime-core/src/ledger.ts'

const ACTIVE: ReadonlySet<string> = new Set(ACTIVE_STATUSES)

/** 快照 / 详情共有的任务字段（读侧只从这一份投影取值）。 */
export function taskCore(task: Task) {
  return {
    id: task.id,
    ref: task.ref ?? null,
    title: task.title,
    status: task.status,
    targetDir: task.target_dir ?? null,
    artifactDir: task.artifact_dir ?? null,
    artifactStoreDir: task.artifact_store_dir ?? null,
    artifactStage: task.artifact_stage ?? null,
    deliveryPending: Boolean(task.delivery_pending),
    readOnly: task.read_only === true,
    planFirst: task.plan_first === true,
    planState: planStateOf(task),
    worktreeState: task.worktree_state ?? 'none',
    worktreeBranch: task.worktree_branch ?? null,
    worktreePath: task.worktree_path ?? null,
    worktreeBase: task.worktree_base ?? null,
    worktreeSource: task.worktree_source ?? 'default',
    retryOf: task.retry_of ?? null,
    groupId: task.group_id ?? null,
    plannedAt: task.planned_at ?? null,
    dependsOn: Array.isArray(task.depends_on) ? task.depends_on : [],
    writeScopes: Array.isArray(task.write_scopes) ? task.write_scopes : [],
    priority: task.priority ?? 0,
    question: task.question ?? null,
    options: Array.isArray(task.options) ? task.options : [],
    artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
    createdAt: Number.isFinite(task.created_at) ? task.created_at : null,
    deliveredAt: task.delivered_at ?? null,
    closeReason: task.close_reason ?? null,
    handoff: handoffSnapshot(task),
    teamTask: task.team_task_id === null
      ? null
      : { id: task.team_task_id, revision: task.team_task_revision ?? null },
    acceptance: task.acceptance === null || task.acceptance === undefined
      ? null
      : {
        ok: task.acceptance.ok === true,
        total: Number.isFinite(task.acceptance.total) ? task.acceptance.total : 0,
        passed: Number.isFinite(task.acceptance.passed) ? task.acceptance.passed : 0,
        skipped: Number.isFinite(task.acceptance.skipped) ? task.acceptance.skipped : 0,
        failed: Number.isFinite(task.acceptance.failed) ? task.acceptance.failed : 0,
        ranAt: Number.isFinite(task.acceptance.ranAt) ? task.acceptance.ranAt : null,
      },
    updatedAt: task.updated_at,
    lastEventAt: task.last_event_at,
    error: task.error ?? null,
    goalState: task.goal_state === null || task.goal_state === undefined
      ? null
      : {
        phase: task.goal_state.phase ?? null,
        activation: task.goal_state.activation ?? null,
        revision: task.goal_state.revision ?? null,
        roundsStarted: task.goal_state.roundsStarted ?? 0,
        updatedAt: task.goal_state.updatedAt ?? null,
      },
  }
}

/** 按钮可见性：与 panel-gates 同源（快照与详情都只读这三个布尔值）。 */
export function taskGates(task: Task, activeDependents: number) {
  return {
    canFollowup: canFollowup(task),
    canClose: canClose(task),
    canDelete: canDelete(task, { activeDependents }),
  }
}

/** 列表行附加字段（卡片文案、会话归属、排队/超时提示）。 */
export function taskListFields(task: Task, { at, staleMinutes }: { at: number; staleMinutes: number }) {
  const card = taskCard(task)
  return {
    label: card.label,
    tone: card.tone,
    childSessionId: task.session_id ?? null,
    coordinatorSession: task.coordinator_session ?? null,
    canPlan: canSetPlan(task),
    queued: task.status === 'pending' && task.queued_at !== null && task.queued_at !== undefined,
    stale: ACTIVE.has(task.status) && at - task.last_event_at > staleMinutes * 60_000,
  }
}

/** 详情附加字段（每个块给出自己的载荷；taskDetail 合并成完整详情）。 */
export interface DetailSections {
  goal: Task['goal']
  target: Task['target']
  goalState: Task['goal_state']
  brief: Task['brief']
  lastMessage: Task['last_message'] | null
  group: Task['group_id']
  closeReasonLabel: string | null
  handoff: unknown
  acceptance: Task['acceptance']
  teamTask: unknown
}

/** 详情附加块：判别联合，dispatch 处穷尽匹配。 */
export type DetailSection =
  | { kind: 'goal'; payload: Pick<DetailSections, 'goal' | 'target' | 'goalState' | 'brief' | 'lastMessage'> }
  | { kind: 'group'; payload: Pick<DetailSections, 'group' | 'closeReasonLabel'> }
  | { kind: 'handoff'; payload: Pick<DetailSections, 'handoff'> }
  | { kind: 'acceptance'; payload: Pick<DetailSections, 'acceptance'> }
  | { kind: 'team'; payload: Pick<DetailSections, 'teamTask'> }

const applySection = (base: Record<string, unknown>, section: DetailSection): Record<string, unknown> => {
  switch (section.kind) {
    case 'goal':
      return { ...base, ...section.payload }
    case 'group':
      return { ...base, ...section.payload }
    case 'handoff':
      return { ...base, ...section.payload }
    case 'acceptance':
      return { ...base, ...section.payload }
    case 'team':
      return { ...base, ...section.payload }
    default:
      return assertNever(section)
  }
}

/** 详情任务 = 公共核心 + 各附加块（块的顺序不影响字段集合）。 */
export function taskDetail<T extends Record<string, unknown>>(core: T, sections: readonly DetailSection[]): T & DetailSections {
  return sections.reduce(applySection, core as Record<string, unknown>) as T & DetailSections
}

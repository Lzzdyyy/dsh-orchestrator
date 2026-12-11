// tasks 表的列元数据单一真源：列名、解码 schema、迁移补列定义。
//
// 行 schema、读取列清单、补列清单与可写列白名单全部由本表派生，避免同一份列知识在
// tasks.ts 与 db.ts 各维护一遍而漂移。列行同构（列名 + schema + 迁移 DDL），因此是表不是判别联合；
// 建表 DDL（CREATE TABLE 的列顺序/默认值）与已落库 JSON 形状仍以 db.ts 的字面 SQL 为准，不在本表改动。
import { z } from 'zod'
import type { TaskStatus } from '../../../kernel/src/status-facts.ts'
import { WORKTREE_STATES } from '../../../kernel/src/worktree/facts.ts'
import { column, counter, flag, nonEmptyText, nullableNumber, nullableText, number, orNull, text } from './sql.ts'

/** 隔离状态（与 worktree/facts.ts 的 WORKTREE_STATES 同集合）。 */
const worktreeStateShape = z.enum(WORKTREE_STATES)
export type WorktreeState = z.infer<typeof worktreeStateShape>
/** 隔离来源：任务自己决定 / 配置兜底 / 默认。 */
const worktreeSourceShape = z.enum(['default', 'task', 'config'])
export type WorktreeSource = z.infer<typeof worktreeSourceShape>
/** 计划状态六值（四态 + none/rejected，与 plan-mode.ts 的 PLAN_STATES 同集合）。 */
const planStateShape = z.enum(['none', 'planning', 'waiting_user', 'revising', 'approved', 'rejected'])
export type PlanState = z.infer<typeof planStateShape>

/** 有限取值列的回落：旧库/手改值原样保留（只做类型收窄），空值回落默认。 */
const defaulted = <T extends string>(fallback: T) => z.custom<T>(value => typeof value === 'string' && value !== '').catch(fallback)

/**
 * 列名 → 解码 schema。取值与归一由 sql.ts 的收窄助手决定（与旧的行读取口径逐字一致）：
 * 缺列/空值/类型不符都落到该列的默认，读取路径不抛错。
 */
const TASK_SHAPES = {
  id: text, title: text, goal: text, brief_json: text, status: z.custom<TaskStatus>(), session_id: nullableText,
  target: nullableText, target_dir: nullableText, artifacts_json: nullableText, coordinator_session: text,
  attempts: number, created_at: number, updated_at: number, last_event_at: number, error: nullableText,
  queued_at: nullableNumber, read_only: flag, retry_of: nullableText, depends_json: nullableText,
  group_id: nullableText, write_scopes_json: nullableText, priority: counter, question: nullableText,
  question_options_json: nullableText, progress_count: counter, stall_notified_at: nullableNumber,
  report_expected_at: nullableNumber, goal_state_json: nullableText, last_message_json: nullableText,
  keep_alive_rounds: counter, goal_rounds: counter, plan_first: flag, plan_state: defaulted<PlanState>('none'),
  plan_path: nonEmptyText, access: column(value => value === 'full' ? 'full' : null), artifact_dir: nullableText,
  artifact_store_dir: nullableText, delivery_pending_json: nullableText, artifact_stage_json: nullableText,
  worktree_path: nullableText, worktree_branch: nullableText, repo_root: nullableText, worktree_base: nullableText,
  worktree_mode: nullableText, worktree_source: defaulted<WorktreeSource>('default'),
  worktree_state: defaulted<WorktreeState>('none'), delivered_at: nullableNumber, close_reason: nonEmptyText,
  acceptance_json: nullableText, accepted_by: nonEmptyText, accepted_at: nullableNumber,
  accepted_kind: column(value => value === 'delivery' || value === 'plan' ? value : null),
  resume_count: counter, last_stop_reason: nonEmptyText, team_task_id: nonEmptyText,
  team_task_revision: orNull(z.number().int().nonnegative()), last_failure_json: nullableText,
  planned_at: orNull(z.number().positive()),
} satisfies Record<string, z.ZodTypeAny>

/**
 * 旧库补列的分组（列名 → 迁移 DDL）。定义必须与历史补列逐字一致：只在 PRAGMA 里缺列时才 ALTER，
 * 所以对新建库是零操作，对旧库是幂等补齐。
 */
const TASK_ADDED_COLUMNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['TEXT', [
    'target_dir', 'artifacts_json', 'retry_of', 'depends_json', 'group_id', 'write_scopes_json', 'question',
    'question_options_json', 'goal_state_json', 'last_message_json', 'plan_state', 'plan_path', 'access', 'artifact_dir',
    'artifact_store_dir', 'delivery_pending_json', 'artifact_stage_json', 'worktree_path', 'worktree_branch', 'repo_root',
    'worktree_base', 'worktree_mode', 'worktree_source', 'worktree_state', 'close_reason', 'acceptance_json',
    'accepted_by', 'accepted_kind', 'team_task_id', 'last_failure_json', 'last_stop_reason',
  ]],
  ['INTEGER', ['queued_at', 'stall_notified_at', 'report_expected_at', 'delivered_at', 'accepted_at', 'team_task_revision', 'planned_at']],
  ['INTEGER NOT NULL DEFAULT 0', ['read_only', 'priority', 'progress_count', 'keep_alive_rounds', 'goal_rounds', 'plan_first', 'resume_count']],
]

const ddlOf = new Map(TASK_ADDED_COLUMNS.flatMap(([ddl, columns]) => columns.map(column => [column, ddl] as const)))

/** 一列 = 列名 + 解码 schema + 旧库补列定义（新建库的列没有 ddl）。 */
export interface TaskColumn { col: string; schema: z.ZodTypeAny; ddl?: string }

/** 唯一列清单：顺序即 SELECT 顺序。 */
export const TASK_COLUMNS: readonly TaskColumn[] = Object.entries(TASK_SHAPES)
  .map(([col, schema]) => ({ col, schema, ddl: ddlOf.get(col) }))

/** 任务行读取 SQL：只取清单里的列，外加引用表 LEFT JOIN 出来的 `ref`。 */
export const TASK_SELECT = `SELECT ${TASK_COLUMNS.map(item => `t.${item.col}`).join(', ')}, r.token AS ref FROM tasks t LEFT JOIN task_refs r ON r.task_id = t.id`

/** 台账行 schema：键即列名，`ref` 来自读取 SQL 的 LEFT JOIN（旧库/未回填时是 null）。 */
export const TaskRowSchema = z.object({ ...TASK_SHAPES, ref: nonEmptyText })

/** 可写列白名单（补丁键必须命中这里）：拦截调用方拼错列名，而不是把错名静默带进 SQL。 */
export const TASK_COLUMN_NAMES: ReadonlySet<string> = new Set(TASK_COLUMNS.map(item => item.col))

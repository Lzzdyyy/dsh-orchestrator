// 任务台账的创建入口（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
// 单独成文件而不是并进 ./tasks.ts：创建要落产物目录（../artifact/store.ts），而 store 反过来读任务行，
// 拆开后依赖方向是 create → store → tasks，不成环。
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { STATUSES } from '../../../kernel/src/status-facts.ts'
// 版本 B《ID 出口网关》：引用 token 的生成（本模块只单向依赖它，它不 import 本模块）。
import { ensureTaskRef } from '../../../kernel/src/task/ref.ts'
import { isObject } from '../../../kernel/src/util.ts'
import { ensureArtifactDirectory } from '../artifact/store.ts'
import { getTask, type BriefSnapshot, type Task, type WorktreeSnapshot } from './tasks.ts'
import { insertRow, optionNumber } from './sql.ts'

/** 可选关联官方 Team 板任务（revision = 创建时读到的 CAS 基线）。 */
const teamTaskShape = z.object({ id: z.unknown().optional(), revision: z.unknown().optional() })
export type TeamTaskInput = z.input<typeof teamTaskShape>

/**
 * `createTask` 的入参：缺省与类型收窄由 schema 负责；`brief` / `worktree` / `teamTask` 只在边界验「是对象」
 * （字段形状由各自的 schema 与下游判定负责，创建期不预校验同一份数据）。
 */
const createShape = z.object({
  brief: z.custom<BriefSnapshot>(value => isObject(value)),
  coordinatorSession: z.unknown().transform(value => value === null || value === undefined ? '' : String(value)).default(''),
  targetDir: z.string().nullable().optional(), artifactRoot: z.string().optional(),
  readOnly: z.boolean().catch(false).default(false), planFirst: z.boolean().catch(false).default(false),
  planState: z.unknown().transform(value => typeof value === 'string' && value !== '' ? value : undefined).optional(),
  /** P2-2：续跑轮次预算（1–50，默认 0 = 不续跑）；派发时作为平台 goal 的 maxGoalRounds。 */
  goalRounds: optionNumber(0),
  /** per-task 访问级别：null（默认）= 沿用会话策略；'full' = 子会话 danger-full-access。 */
  access: z.literal('full').nullable().catch(null).default(null),
  /** P9：隔离请求/结果快照（path/branch/repoRoot/base/mode/source/state）。 */
  worktree: z.custom<WorktreeSnapshot | null>(value => value === null || isObject(value)).default(null),
  /** P2-4（D6）：可选关联官方 Team 板任务 `{ id, revision }`（revision = 创建时读到的 CAS 基线）。 */
  teamTask: z.custom<TeamTaskInput | null>(value => value === null || isObject(value)).default(null),
  retryOf: z.string().nullable().default(null), dependsOn: z.array(z.unknown()).catch([]).default([]),
  groupId: z.string().nullable().default(null), writeScopes: z.array(z.unknown()).catch([]).default([]),
  priority: optionNumber(0), status: z.enum(STATUSES).default('pending'),
})
export type TaskCreateOptions = z.input<typeof createShape>

export function createTask(db: DatabaseSync, options: TaskCreateOptions = {} as TaskCreateOptions): Task | undefined {
  const {
    brief, coordinatorSession, targetDir, artifactRoot, readOnly, planFirst, planState, goalRounds,
    access, worktree, teamTask, retryOf, dependsOn, groupId, writeScopes, priority, status,
  } = createShape.parse(options)
  const now = Date.now()
  const id = `t-${randomUUID().slice(0, 8)}`
  const wt = worktree ?? {}
  const teamId = teamTask !== null && typeof teamTask.id === 'string' && teamTask.id !== '' ? teamTask.id : null
  const teamRevision = teamId !== null && typeof teamTask?.revision === 'number' && Number.isSafeInteger(teamTask.revision) && teamTask.revision >= 0
    ? teamTask.revision : null
  // 版本 B：任务行与它的引用 token 同一个事务落库（「新建任务即有 tk-」，不留无引用的窗口）。
  // SAVEPOINT 而不是 BEGIN：createTask 可能被将来的批量迁移包在外层事务里，嵌套 BEGIN 会直接抛。
  db.exec('SAVEPOINT create_task')
  try {
    insertRow(db, 'tasks', {
      id, title: String(brief.title), goal: String(brief.goal), brief_json: JSON.stringify(brief), status,
      coordinator_session: coordinatorSession, target_dir: targetDir ?? null, read_only: readOnly ? 1 : 0,
      retry_of: retryOf, depends_json: JSON.stringify(dependsOn), group_id: groupId,
      write_scopes_json: JSON.stringify(writeScopes), priority: Math.trunc(priority), plan_first: planFirst ? 1 : 0,
      plan_state: planState ?? (planFirst ? 'planning' : 'none'), access, worktree_path: wt.path ?? null,
      worktree_branch: wt.branch ?? null, repo_root: wt.repoRoot ?? null, worktree_base: wt.base ?? null,
      worktree_mode: wt.mode ?? null, worktree_source: wt.source ?? null, worktree_state: wt.state ?? null,
      goal_rounds: goalRounds > 0 ? Math.trunc(goalRounds) : 0, team_task_id: teamId, team_task_revision: teamRevision,
      created_at: now, updated_at: now, last_event_at: now,
    })
    ensureTaskRef(db, id, { now })
    if (artifactRoot) ensureArtifactDirectory(db, getTask(db, id), artifactRoot)
    db.exec('RELEASE create_task')
  } catch (error) {
    try { db.exec('ROLLBACK TO create_task') } catch { /* 回滚失败保留原始错误 */ }
    try { db.exec('RELEASE create_task') } catch { /* 同上 */ }
    throw error
  }
  return getTask(db, id)
}

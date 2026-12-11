// 任务台账的创建入口（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
// 单独成文件而不是并进 ./tasks.ts：创建要落产物目录（../artifact/store.ts），而 store 反过来读任务行，
// 拆开后依赖方向是 create → store → tasks，不成环。
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TaskStatus } from '../../../kernel/src/status-facts.ts'
// 版本 B《ID 出口网关》：引用 token 的生成（本模块只单向依赖它，它不 import 本模块）。
import { ensureTaskRef } from '../../../kernel/src/task/ref.ts'
import { ensureArtifactDirectory } from '../artifact/store.ts'
import { getTask, type BriefSnapshot, type Task } from './tasks.ts'

/** 隔离请求/结果快照（path/branch/repoRoot/base/mode/source/state）。 */
export interface WorktreeSnapshot {
  path?: string | null
  branch?: string | null
  repoRoot?: string | null
  base?: string | null
  mode?: string | null
  source?: string | null
  state?: string | null
}

/** 可选关联官方 Team 板任务（revision = 创建时读到的 CAS 基线）。 */
export interface TeamTaskInput {
  id?: unknown
  revision?: unknown
}

export interface TaskCreateOptions {
  brief: BriefSnapshot
  coordinatorSession?: string
  targetDir?: string | null
  artifactRoot?: string
  readOnly?: boolean
  planFirst?: boolean
  planState?: string
  /** P2-2：续跑轮次预算（1–50，默认 0 = 不续跑）。派发时作为平台 goal 的 maxGoalRounds。 */
  goalRounds?: number
  /** per-task 访问级别：null（默认）= 沿用会话策略；'full' = 子会话 danger-full-access。 */
  access?: 'full' | null
  worktree?: WorktreeSnapshot | null
  teamTask?: TeamTaskInput | null
  retryOf?: string | null
  dependsOn?: readonly unknown[]
  groupId?: string | null
  writeScopes?: readonly unknown[]
  priority?: number
  status?: TaskStatus
}

export function createTask(db: DatabaseSync, {
  brief,
  coordinatorSession,
  targetDir,
  artifactRoot,
  readOnly = false,
  planFirst = false,
  planState,
  // P2-2：续跑轮次预算（1–50，默认 0 = 不续跑）。派发时作为平台 goal 的 maxGoalRounds。
  goalRounds = 0,
  // per-task 访问级别：null（默认）= 沿用会话策略；'full' = 子会话 danger-full-access。
  access = null,
  // P9：隔离请求/结果快照（path/branch/repoRoot/base/mode/source/state）。
  worktree = null,
  // P2-4（D6）：可选关联官方 Team 板任务 `{ id, revision }`（revision = 创建时读到的 CAS 基线）。
  teamTask = null,
  retryOf = null,
  dependsOn = [],
  groupId = null,
  writeScopes = [],
  priority = 0,
  status = 'pending',
}: TaskCreateOptions = {} as TaskCreateOptions): Task | undefined {
  const now = Date.now()
  const id = `t-${randomUUID().slice(0, 8)}`
  const plan = planFirst === true
  const initialPlanState = typeof planState === 'string' && planState !== ''
    ? planState
    : (plan ? 'planning' : 'none')
  const wt: WorktreeSnapshot = worktree !== null && typeof worktree === 'object' ? worktree : {}
  const team = teamTask !== null && teamTask !== undefined && typeof teamTask === 'object' && typeof teamTask.id === 'string' && teamTask.id !== ''
    ? {
        id: teamTask.id,
        revision: typeof teamTask.revision === 'number' && Number.isSafeInteger(teamTask.revision) && teamTask.revision >= 0
          ? teamTask.revision
          : null,
      }
    : null
  // 版本 B：任务行与它的引用 token 同一个事务落库（「新建任务即有 tk-」，不留无引用的窗口）。
  // SAVEPOINT 而不是 BEGIN：createTask 可能被将来的批量迁移包在外层事务里，嵌套 BEGIN 会直接抛。
  db.exec('SAVEPOINT create_task')
  try {
    db.prepare(`INSERT INTO tasks
      (id, title, goal, brief_json, status, coordinator_session, target_dir, read_only, retry_of,
       depends_json, group_id, write_scopes_json, priority, plan_first, plan_state, access,
       worktree_path, worktree_branch, repo_root, worktree_base, worktree_mode, worktree_source, worktree_state,
       goal_rounds, team_task_id, team_task_revision, created_at, updated_at, last_event_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id, String(brief.title), String(brief.goal), JSON.stringify(brief), status,
        String(coordinatorSession ?? ''), targetDir ?? null, readOnly === true ? 1 : 0, retryOf ?? null,
        JSON.stringify(Array.isArray(dependsOn) ? dependsOn : []), groupId ?? null,
        JSON.stringify(Array.isArray(writeScopes) ? writeScopes : []),
        Number.isFinite(priority) ? Math.trunc(priority) : 0,
        plan ? 1 : 0, initialPlanState, access === 'full' ? 'full' : null,
        wt.path ?? null, wt.branch ?? null, wt.repoRoot ?? null, wt.base ?? null,
        wt.mode ?? null, wt.source ?? null, wt.state ?? null,
        Number.isFinite(goalRounds) && goalRounds > 0 ? Math.trunc(goalRounds) : 0,
        team?.id ?? null, team?.revision ?? null,
        now, now, now,
      )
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

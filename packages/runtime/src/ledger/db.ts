// 任务台账的库层：schema、打开/迁移、产物仓库根（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
// SQLite，WAL，单写者串行化；所有状态迁移都过状态机（在 ./tasks.ts）。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateLegacyTaskDone } from '../memory.ts'
// 版本 B《ID 出口网关》：引用 token 的生成/回填/墓碑（本模块只单向依赖它，它不 import 本模块）。
import { backfillTaskRefs } from '../../../kernel/src/task/ref.ts'
import { backfillGroups } from './groups.ts'

const artifactStoreRoots = new WeakMap<DatabaseSync, string>()
export const artifactStoreRootOf = (db: DatabaseSync): string | undefined => artifactStoreRoots.get(db)

/**
 * 旧库补列的工厂：只补缺的列。列名与定义必须是代码里的常量（只用于 schema 迁移，不接受外部输入），
 * 表名限定为本模块建的三张表，避免把动态片段带进 SQL。
 */
const columnAdder = (db: DatabaseSync, table: 'tasks' | 'memories' | 'notifications') => {
  const known = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)))
  return (column: string, definition: string): void => {
    if (!known.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

// 建表 DDL（列名、类型、默认值、主键/唯一约束与历史版本逐字一致；换行只是排版）。
// groups_v1.id 就是 tasks.group_id 字符串且**不可变**（改名只改 name）：worktree 复用与 task_list({group})
// 都按这个字符串判定，改键会让历史结论静默漂移；要改键只能走显式的批量迁移动作（事务 + 审计）。
// automations 是宿主 ctx.schedule 的**镜像 + 授权审计**：触发/暂停/删除一律以宿主为准（docs/TOOLS.md）。
// task_refs 是任务引用 token（tk-xxxxxx）的独立映射表：token 主键、task_id 唯一、retired_at 是墓碑
// （任务删除时置位、永不复用——旧引用必须失效，绝不能指向后来新建的任务）。
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL, status TEXT NOT NULL,
  session_id TEXT, target TEXT, target_dir TEXT, artifacts_json TEXT, coordinator_session TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER, read_only INTEGER NOT NULL DEFAULT 0,
  retry_of TEXT, depends_json TEXT, group_id TEXT, write_scopes_json TEXT, priority INTEGER NOT NULL DEFAULT 0,
  question TEXT, question_options_json TEXT, progress_count INTEGER NOT NULL DEFAULT 0, stall_notified_at INTEGER,
  report_expected_at INTEGER, goal_state_json TEXT, last_message_json TEXT, keep_alive_rounds INTEGER NOT NULL DEFAULT 0,
  goal_rounds INTEGER NOT NULL DEFAULT 0, plan_first INTEGER NOT NULL DEFAULT 0, plan_state TEXT, plan_path TEXT,
  access TEXT, artifact_dir TEXT, artifact_store_dir TEXT, delivery_pending_json TEXT, artifact_stage_json TEXT,
  worktree_path TEXT, worktree_branch TEXT, repo_root TEXT, worktree_base TEXT, worktree_mode TEXT,
  worktree_source TEXT, worktree_state TEXT, delivered_at INTEGER, close_reason TEXT, acceptance_json TEXT,
  accepted_by TEXT, accepted_at INTEGER, accepted_kind TEXT, resume_count INTEGER NOT NULL DEFAULT 0,
  last_stop_reason TEXT, team_task_id TEXT, team_task_revision INTEGER, last_failure_json TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  task_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  rendered TEXT NOT NULL, meta_json TEXT, at INTEGER NOT NULL, PRIMARY KEY (task_id, seq)
);
CREATE TABLE IF NOT EXISTS notifications (
  task_id TEXT NOT NULL, level TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, delivered_at INTEGER, merged_into INTEGER, reason TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, project_key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  source_task_id TEXT, source_session_id TEXT, source TEXT, hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, last_used_at INTEGER, use_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', expires_at INTEGER, last_confirmed_at INTEGER,
  superseded_by TEXT, truncated INTEGER NOT NULL DEFAULT 0, invalid_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_key, created_at DESC);
CREATE TABLE IF NOT EXISTS groups_v1 (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT, color TEXT,
  archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_groups_archived ON groups_v1(archived);
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id TEXT, title TEXT NOT NULL, prompt TEXT NOT NULL,
  timing_json TEXT NOT NULL, schedule_id TEXT, target_session TEXT, active INTEGER NOT NULL DEFAULT 1,
  authorized_by TEXT NOT NULL DEFAULT 'user', authorized_at INTEGER, expected_updated_at TEXT,
  last_fired_at INTEGER, last_result TEXT, deleted_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automations_ref ON automations(kind, ref_id);
CREATE TABLE IF NOT EXISTS task_refs (
  token TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, retired_at INTEGER
);`

// 旧库补列（阶段 1 早期版本没有）。索引必须建在补列之后（旧库上先建会因列不存在直接抛）。
// 记忆来源（2026-11-21）：子会话也能写项目记忆后，行上要能区分「谁写的」（worker + taskId/sessionId）。
// 记忆生命周期（2026-11-29）：逐列补齐 6 列，全部带默认值（SQLite 才能在非空表上 ADD）；
// 存量行因此自动是 active / 无过期 / 未截断——升级当天不产生可见行为变化，失效由启动的整理完成。
const MEMORY_COLUMNS: Readonly<Record<string, string>> = {
  source: 'TEXT', status: "TEXT NOT NULL DEFAULT 'active'", expires_at: 'INTEGER', last_confirmed_at: 'INTEGER',
  superseded_by: 'TEXT', truncated: 'INTEGER NOT NULL DEFAULT 0', invalid_reason: 'TEXT',
}

// tasks 的三组补列（创建参数/计划/隔离/确认与审计、时间/版本、计数/开关），顺序与历史补列一致。
// TEXT 列：NULL 一律表示该功能历史上没写过；含 plan_path（二次 plan_save 覆写的幂等依据）与 team_task_id。
// 无默认值的时间列：NULL = 没有记录（排队、停滞提醒、追问必达、交付与确认时间、CAS 基线 revision、计划日）。
// 带 0 默认值的计数/开关列：旧行因此自动是 0/false，升级当天不产生可见行为变化。
const TASK_TEXT_COLUMNS: readonly string[] = [
  'target_dir', 'artifacts_json', 'retry_of', 'depends_json', 'group_id', 'write_scopes_json', 'question',
  'question_options_json', 'goal_state_json', 'last_message_json', 'plan_state', 'plan_path', 'access', 'artifact_dir',
  'artifact_store_dir', 'delivery_pending_json', 'artifact_stage_json', 'worktree_path', 'worktree_branch', 'repo_root',
  'worktree_base', 'worktree_mode', 'worktree_source', 'worktree_state', 'close_reason', 'acceptance_json',
  'accepted_by', 'accepted_kind', 'team_task_id', 'last_failure_json', 'last_stop_reason',
]
const TASK_INTEGER_COLUMNS: readonly string[] = [
  'queued_at', 'stall_notified_at', 'report_expected_at', 'delivered_at', 'accepted_at', 'team_task_revision', 'planned_at',
]
const TASK_COUNTER_COLUMNS: readonly string[] = [
  'read_only', 'priority', 'progress_count', 'keep_alive_rounds', 'goal_rounds', 'plan_first', 'resume_count',
]

export async function openLedger(stateDir: string): Promise<DatabaseSync> {
  const dbPath = join(stateDir, 'tasks.sqlite')
  let db: DatabaseSync | undefined
  try {
    mkdirSync(stateDir, { recursive: true })
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    const addNotificationColumn = columnAdder(db, 'notifications')
    addNotificationColumn('reason', 'TEXT')
    const addMemoryColumn = columnAdder(db, 'memories')
    for (const [column, definition] of Object.entries(MEMORY_COLUMNS)) addMemoryColumn(column, definition)
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(project_key, status, created_at DESC)')
    const addTaskColumn = columnAdder(db, 'tasks')
    for (const column of TASK_TEXT_COLUMNS) addTaskColumn(column, 'TEXT')
    for (const column of TASK_INTEGER_COLUMNS) addTaskColumn(column, 'INTEGER')
    for (const column of TASK_COUNTER_COLUMNS) addTaskColumn(column, 'INTEGER NOT NULL DEFAULT 0')
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_planned ON tasks(planned_at)')
    // 组 backfill：存量 group_id 落一行元数据（name 默认等于 id），幂等、只补缺的。
    backfillGroups(db)
    // 引用回填（版本 B）：存量任务逐条补 tk-（幂等、只补缺的；已删除任务的墓碑行不会被补）。
    // 打开台账就做，保证「面板/回执/详情读到的任务行永远有 ref」，读取方不必各自兜底。
    backfillTaskRefs(db)
    // P0-4 计划四态：升级前停在「等批准」的旧行 plan_state 还是两态时代的 'planning'，
    // 而 'waiting_user' 只可能来自子会话的 blocked 报告 —— 它本身就是 blocked 证据，
    // 这里按状态回填一次（幂等、零新列），否则旧行永远批不了（approve 前置要求 plan_state==='waiting_user'）。
    db.exec("UPDATE tasks SET plan_state = 'waiting_user' WHERE plan_first = 1 AND plan_state = 'planning' AND status = 'waiting_user'")
    // M1 记忆分层：旧版 done 沉淀是 kind='task-done'，迁到日志层 task-log（迁移本身幂等）。
    migrateLegacyTaskDone(db)
    artifactStoreRoots.set(db, join(stateDir, 'artifact-store'))
    return db
  } catch (error) {
    try { db?.close() } catch { /* 打不开的库不需要再抛关闭错误 */ }
    const reason = error instanceof Error ? error.message : String(error)
    const errcode = typeof error === 'object' && error !== null && 'errcode' in error ? error.errcode : undefined
    if (errcode === 11 || errcode === 26 || /not a database|malformed|corrupt/i.test(reason)) {
      throw new Error(`台账损坏：${dbPath}（可尝试从 snapshots 目录恢复）：${reason}`)
    }
    if (errcode === 5 || errcode === 6 || /database is locked|database table is locked/i.test(reason)) {
      throw new Error(`台账暂时不可用（被占用）：${dbPath}：${reason}`)
    }
    throw new Error(`台账不可用：${dbPath}：${reason}`)
  }
}

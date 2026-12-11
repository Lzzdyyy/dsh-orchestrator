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

/** 从异常里取可读原因（未知来源按 String 兜底）。 */
const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 从宿主 sqlite 异常里取 errcode（没有就 undefined）。 */
const errcodeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'errcode' in error ? error.errcode : undefined

/**
 * 旧库补列的工厂：只补缺的列。列名与定义必须是代码里的常量（只用于 schema 迁移，不接受外部输入），
 * 表名限定为本模块建的三张表，避免把动态片段带进 SQL。
 */
const columnAdder = (db: DatabaseSync, table: 'tasks' | 'memories' | 'notifications', columns: readonly unknown[]) => {
  const known = new Set(columns.map(String))
  return (column: string, definition: string): void => {
    if (!known.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
  status TEXT NOT NULL, session_id TEXT, target TEXT, target_dir TEXT, artifacts_json TEXT, coordinator_session TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER, read_only INTEGER NOT NULL DEFAULT 0,
  retry_of TEXT, depends_json TEXT, group_id TEXT, write_scopes_json TEXT, priority INTEGER NOT NULL DEFAULT 0,
  question TEXT, question_options_json TEXT, progress_count INTEGER NOT NULL DEFAULT 0, stall_notified_at INTEGER,
  report_expected_at INTEGER,
  goal_state_json TEXT, last_message_json TEXT, keep_alive_rounds INTEGER NOT NULL DEFAULT 0,
  goal_rounds INTEGER NOT NULL DEFAULT 0,
  plan_first INTEGER NOT NULL DEFAULT 0, plan_state TEXT, plan_path TEXT,
  access TEXT, artifact_dir TEXT, artifact_store_dir TEXT, delivery_pending_json TEXT, artifact_stage_json TEXT,
  worktree_path TEXT, worktree_branch TEXT, repo_root TEXT, worktree_base TEXT,
  worktree_mode TEXT, worktree_source TEXT, worktree_state TEXT,
  delivered_at INTEGER, close_reason TEXT, acceptance_json TEXT,
  accepted_by TEXT, accepted_at INTEGER, accepted_kind TEXT,
  resume_count INTEGER NOT NULL DEFAULT 0, last_stop_reason TEXT,
  team_task_id TEXT, team_task_revision INTEGER, last_failure_json TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  task_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  rendered TEXT NOT NULL, meta_json TEXT, at INTEGER NOT NULL, PRIMARY KEY (task_id, seq)
);
CREATE TABLE IF NOT EXISTS notifications (
  task_id TEXT NOT NULL, level TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, delivered_at INTEGER, merged_into INTEGER, reason TEXT
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
);
-- 记忆生命周期（v2 计划 §1.1）：失效状态 + 过期 + 最后确认 + 取代来源 + 截断标记。
-- 全部是**软失效**列：status 只改状态不删行；expired 是读侧派生态（active 且 expires_at<=now），不落库。
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, project_key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  source_task_id TEXT, source_session_id TEXT, source TEXT, hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, last_used_at INTEGER, use_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', expires_at INTEGER, last_confirmed_at INTEGER,
  superseded_by TEXT, truncated INTEGER NOT NULL DEFAULT 0, invalid_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_key, created_at DESC);
-- 工作台 v1（P11）：组元数据。id 就是 tasks.group_id 字符串且**不可变**（改名只改 name）：
-- worktree 复用（src/worktree/request.js 的 findReusableCheckout）与 task_list({group}) 都按这个字符串判定，
-- 改键会让历史结论静默漂移；要改键只能走显式的批量迁移动作（事务 + 审计）。
CREATE TABLE IF NOT EXISTS groups_v1 (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT, color TEXT,
  archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_groups_archived ON groups_v1(archived);
-- 工作台 v1：原生自动化的**镜像 + 授权审计**（真身在宿主 ctx.schedule）。
-- 本表只回答「这条自动化是谁在什么时候授权建的、绑在哪个组、最近一次投递如何」；
-- 触发/暂停/删除一律以宿主 schedule 服务为准（docs/TOOLS.md「原生自动化工具」）。
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id TEXT, title TEXT NOT NULL, prompt TEXT NOT NULL,
  timing_json TEXT NOT NULL, schedule_id TEXT, target_session TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  authorized_by TEXT NOT NULL DEFAULT 'user', authorized_at INTEGER,
  expected_updated_at TEXT,
  last_fired_at INTEGER, last_result TEXT,
  deleted_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automations_ref ON automations(kind, ref_id);
-- 版本 B《ID 出口网关》：任务引用 token（tk-xxxxxx）。**独立映射表**，不动 tasks.id 主键。
-- token 是主键（撞号由主键挡）、task_id 唯一（一条任务只一个引用）、retired_at 是墓碑：
-- 任务删除时置位、永不复用——旧引用必须失效，绝不能指向后来新建的任务。
CREATE TABLE IF NOT EXISTS task_refs (
  token TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, retired_at INTEGER
);`

export async function openLedger(stateDir: string): Promise<DatabaseSync> {
  const dbPath = join(stateDir, 'tasks.sqlite')
  let db: DatabaseSync | undefined
  try {
    mkdirSync(stateDir, { recursive: true })
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    // 旧库补列（阶段 1 早期版本没有）。
    const addNotificationColumn = columnAdder(db, 'notifications', db.prepare('PRAGMA table_info(notifications)').all().map(row => row.name))
    addNotificationColumn('reason', 'TEXT')
    // 记忆来源（2026-11-21）：子会话也能写项目记忆后，行上要能区分「谁写的」（worker + taskId/sessionId）。
    // 旧库/存量行 NULL = 协调者或早期版本写入。
    const addMemoryColumn = columnAdder(db, 'memories', db.prepare('PRAGMA table_info(memories)').all().map(row => row.name))
    addMemoryColumn('source', 'TEXT')
    // 记忆生命周期（2026-11-29）：旧库逐列补齐 6 列，全部带默认值（SQLite 才能在非空表上 ADD）；
    // 存量行因此自动是 active / 无过期 / 未截断——升级当天不产生可见行为变化，失效由启动的整理完成。
    for (const [column, definition] of Object.entries({
      status: "TEXT NOT NULL DEFAULT 'active'",
      expires_at: 'INTEGER',
      last_confirmed_at: 'INTEGER',
      superseded_by: 'TEXT',
      truncated: 'INTEGER NOT NULL DEFAULT 0',
      invalid_reason: 'TEXT',
    })) addMemoryColumn(column, definition)
    // 索引必须建在补列之后（旧库上先建会因列不存在直接抛）。
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(project_key, status, created_at DESC)')
    const addTaskColumn = columnAdder(db, 'tasks', db.prepare('PRAGMA table_info(tasks)').all().map(row => row.name))
    // TEXT 列（创建参数、计划、隔离、确认与审计）：NULL 一律表示该功能历史上没写过；
    // 含 plan_path（二次 plan_save 覆写原文件的幂等依据）与 team_task_id（官方板只读关联）。
    for (const column of [
      'target_dir', 'artifacts_json', 'retry_of', 'depends_json', 'group_id',
      'write_scopes_json', 'question', 'question_options_json', 'goal_state_json',
      'last_message_json', 'plan_state', 'plan_path', 'access', 'artifact_dir',
      'artifact_store_dir', 'delivery_pending_json', 'artifact_stage_json',
      'worktree_path', 'worktree_branch', 'repo_root', 'worktree_base', 'worktree_mode',
      'worktree_source', 'worktree_state', 'close_reason', 'acceptance_json',
      'accepted_by', 'accepted_kind', 'team_task_id', 'last_failure_json', 'last_stop_reason',
    ]) addTaskColumn(column, 'TEXT')
    // 无默认值的时间 / 版本列（NULL = 没有记录）：排队、停滞提醒、追问必达、交付与确认时间、
    // 官方板 CAS 基线 revision、计划日（L1 纯展示，与自动化互不推导）。
    for (const column of [
      'queued_at', 'stall_notified_at', 'report_expected_at', 'delivered_at',
      'accepted_at', 'team_task_revision', 'planned_at',
    ]) addTaskColumn(column, 'INTEGER')
    // 带 0 默认值的计数 / 开关列（旧行因此自动是 0/false，升级当天不产生可见行为变化）：
    // keep_alive_rounds 自 P2-2 起停写、只读恒为 0；goal_rounds 是续跑预算；plan_first 是计划模式开关。
    for (const column of [
      'read_only', 'priority', 'progress_count', 'keep_alive_rounds', 'goal_rounds',
      'plan_first', 'resume_count',
    ]) addTaskColumn(column, 'INTEGER NOT NULL DEFAULT 0')
    // 索引必须建在补列之后（旧库上 SCHEMA 里建会因列不存在直接抛）。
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
    const reason = reasonOf(error)
    const errcode = errcodeOf(error)
    const corrupt = errcode === 11 || errcode === 26
      || /not a database|malformed|corrupt/i.test(reason)
    if (corrupt) {
      throw new Error(`台账损坏：${dbPath}（可尝试从 snapshots 目录恢复）：${reason}`)
    }
    const busy = errcode === 5 || errcode === 6 || /database is locked|database table is locked/i.test(reason)
    if (busy) throw new Error(`台账暂时不可用（被占用）：${dbPath}：${reason}`)
    throw new Error(`台账不可用：${dbPath}：${reason}`)
  }
}

// 任务台账的库层：schema、打开/迁移、产物仓库根（从 src/ledger.js 按域拆出，src/ledger.js 仍原样再导出）。
// SQLite，WAL，单写者串行化；所有状态迁移都过状态机（在 ./tasks.js）。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateLegacyTaskDone } from '../memory.js'
// 版本 B《ID 出口网关》：引用 token 的生成/回填/墓碑（本模块只单向依赖它，它不 import 本模块）。
import { backfillTaskRefs } from '../task/ref.js'
import { backfillGroups } from './groups.js'

const artifactStoreRoots = new WeakMap()
export const artifactStoreRootOf = db => artifactStoreRoots.get(db)

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, brief_json TEXT NOT NULL,
  status TEXT NOT NULL, session_id TEXT, target TEXT, target_dir TEXT, artifacts_json TEXT, coordinator_session TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_event_at INTEGER NOT NULL, error TEXT, queued_at INTEGER, read_only INTEGER NOT NULL DEFAULT 0,
  retry_of TEXT, depends_json TEXT, group_id TEXT, write_scopes_json TEXT, priority INTEGER NOT NULL DEFAULT 0,
  question TEXT, question_options_json TEXT, progress_count INTEGER NOT NULL DEFAULT 0, stall_notified_at INTEGER,
  question_version INTEGER NOT NULL DEFAULT 0, question_kind TEXT,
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
CREATE TABLE IF NOT EXISTS decision_requests (
  task_id TEXT NOT NULL, version INTEGER NOT NULL, action TEXT NOT NULL, request_id TEXT NOT NULL,
  actor TEXT NOT NULL, digest TEXT NOT NULL, phase TEXT NOT NULL, message_id TEXT,
  PRIMARY KEY (task_id, version, action, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_decision_active ON decision_requests(task_id, version, action)
  WHERE phase IN ('sending', 'unknown', 'received');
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

export async function openLedger(stateDir) {
  const dbPath = join(stateDir, 'tasks.sqlite')
  let db
  try {
    mkdirSync(stateDir, { recursive: true })
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    // 旧库补列（阶段 1 早期版本没有）。
    const columns = db.prepare('PRAGMA table_info(notifications)').all().map(row => row.name)
    if (!columns.includes('reason')) db.exec('ALTER TABLE notifications ADD COLUMN reason TEXT')
    // 记忆来源（2026-11-21）：子会话也能写项目记忆后，行上要能区分「谁写的」（worker + taskId/sessionId）。
    // 旧库/存量行 NULL = 协调者或早期版本写入。
    const memoryColumns = db.prepare('PRAGMA table_info(memories)').all().map(row => row.name)
    if (!memoryColumns.includes('source')) db.exec('ALTER TABLE memories ADD COLUMN source TEXT')
    // 记忆生命周期（2026-11-29）：旧库逐列补齐 6 列，全部带默认值（SQLite 才能在非空表上 ADD）；
    // 存量行因此自动是 active / 无过期 / 未截断——升级当天不产生可见行为变化，失效由启动的整理完成。
    for (const [column, definition] of Object.entries({
      status: "TEXT NOT NULL DEFAULT 'active'",
      expires_at: 'INTEGER',
      last_confirmed_at: 'INTEGER',
      superseded_by: 'TEXT',
      truncated: 'INTEGER NOT NULL DEFAULT 0',
      invalid_reason: 'TEXT',
    })) {
      if (!memoryColumns.includes(column)) db.exec(`ALTER TABLE memories ADD COLUMN ${column} ${definition}`)
    }
    // 索引必须建在补列之后（旧库上先建会因列不存在直接抛）。
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(project_key, status, created_at DESC)')
    const taskColumns = db.prepare('PRAGMA table_info(tasks)').all().map(row => row.name)
    if (!taskColumns.includes('queued_at')) db.exec('ALTER TABLE tasks ADD COLUMN queued_at INTEGER')
    if (!taskColumns.includes('target_dir')) db.exec('ALTER TABLE tasks ADD COLUMN target_dir TEXT')
    if (!taskColumns.includes('artifacts_json')) db.exec('ALTER TABLE tasks ADD COLUMN artifacts_json TEXT')
    if (!taskColumns.includes('read_only')) db.exec('ALTER TABLE tasks ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0')
    if (!taskColumns.includes('retry_of')) db.exec('ALTER TABLE tasks ADD COLUMN retry_of TEXT')
    if (!taskColumns.includes('depends_json')) db.exec('ALTER TABLE tasks ADD COLUMN depends_json TEXT')
    if (!taskColumns.includes('group_id')) db.exec('ALTER TABLE tasks ADD COLUMN group_id TEXT')
    if (!taskColumns.includes('write_scopes_json')) db.exec('ALTER TABLE tasks ADD COLUMN write_scopes_json TEXT')
    if (!taskColumns.includes('priority')) db.exec('ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0')
    if (!taskColumns.includes('question')) db.exec('ALTER TABLE tasks ADD COLUMN question TEXT')
    if (!taskColumns.includes('question_options_json')) db.exec('ALTER TABLE tasks ADD COLUMN question_options_json TEXT')
    if (!taskColumns.includes('question_version')) db.exec('ALTER TABLE tasks ADD COLUMN question_version INTEGER NOT NULL DEFAULT 0')
    if (!taskColumns.includes('question_kind')) db.exec('ALTER TABLE tasks ADD COLUMN question_kind TEXT')
    if (!taskColumns.includes('progress_count')) db.exec('ALTER TABLE tasks ADD COLUMN progress_count INTEGER NOT NULL DEFAULT 0')
    if (!taskColumns.includes('stall_notified_at')) db.exec('ALTER TABLE tasks ADD COLUMN stall_notified_at INTEGER')
    // 追问必达（t-99d4a98c）：追问/续跑投递成功后置位、任何回报到达后清空。旧库/存量行 NULL = 没在等回报。
    if (!taskColumns.includes('report_expected_at')) db.exec('ALTER TABLE tasks ADD COLUMN report_expected_at INTEGER')
    if (!taskColumns.includes('goal_state_json')) db.exec('ALTER TABLE tasks ADD COLUMN goal_state_json TEXT')
    if (!taskColumns.includes('last_message_json')) db.exec('ALTER TABLE tasks ADD COLUMN last_message_json TEXT')
    // K2 的轮数列：P2-2 删掉自建续跑器后**停写**，列保留只为旧库/历史导出一致
    // （新库照建，旧库照补，读出来恒为 0；轮次真源改由平台 goal 的 roundsStarted/maxGoalRounds 提供）。
    if (!taskColumns.includes('keep_alive_rounds')) db.exec('ALTER TABLE tasks ADD COLUMN keep_alive_rounds INTEGER NOT NULL DEFAULT 0')
    // P2-2 续跑预算：goalRounds（1–50，默认 0 = 不续跑）。派发时传给平台 goal 的 maxGoalRounds。
    if (!taskColumns.includes('goal_rounds')) db.exec('ALTER TABLE tasks ADD COLUMN goal_rounds INTEGER NOT NULL DEFAULT 0')
    // P8 计划模式：旧库补两列；历史行 plan_first=0 → taskOf 归一成 false / plan_state='none'。
    if (!taskColumns.includes('plan_first')) db.exec('ALTER TABLE tasks ADD COLUMN plan_first INTEGER NOT NULL DEFAULT 0')
    if (!taskColumns.includes('plan_state')) db.exec('ALTER TABLE tasks ADD COLUMN plan_state TEXT')
    // 版本 B：计划文档落盘路径（文件名=任务名，见 src/plan-doc.js）。NULL = 还没落过计划；
    // 存整条绝对路径是为了「同一任务二次 plan_save 覆写原文件、不生成 -2」（幂等）。
    if (!taskColumns.includes('plan_path')) db.exec('ALTER TABLE tasks ADD COLUMN plan_path TEXT')
    // per-task 访问级别：NULL = 沿用会话策略（默认，老库/老行都是这条），'full' = 子会话 danger-full-access。
    if (!taskColumns.includes('access')) db.exec('ALTER TABLE tasks ADD COLUMN access TEXT')
    for (const column of ['artifact_dir', 'artifact_store_dir', 'delivery_pending_json', 'artifact_stage_json']) {
      if (!taskColumns.includes(column)) db.exec(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`)
    }
    // P9 worktree 隔离：七列（哪份检出 / 哪个分支 / 源仓库 / 基线 / 请求档位 / 谁决定的 / 当前状态）。
    // `worktree_source` 取 task/config/default（v2：不再有 agents-md 这类来源枚举）。
    if (!taskColumns.includes('worktree_path')) db.exec('ALTER TABLE tasks ADD COLUMN worktree_path TEXT')
    if (!taskColumns.includes('worktree_branch')) db.exec('ALTER TABLE tasks ADD COLUMN worktree_branch TEXT')
    if (!taskColumns.includes('repo_root')) db.exec('ALTER TABLE tasks ADD COLUMN repo_root TEXT')
    if (!taskColumns.includes('worktree_base')) db.exec('ALTER TABLE tasks ADD COLUMN worktree_base TEXT')
    if (!taskColumns.includes('worktree_mode')) db.exec('ALTER TABLE tasks ADD COLUMN worktree_mode TEXT')
    if (!taskColumns.includes('worktree_source')) db.exec('ALTER TABLE tasks ADD COLUMN worktree_source TEXT')
    if (!taskColumns.includes('worktree_state')) db.exec('ALTER TABLE tasks ADD COLUMN worktree_state TEXT')
    // delivered 两段式终态：交付时间（超时自动 done 的判据）与关闭原因（coordinator / timeout，审计用）。
    // 旧库/存量行都是 NULL：面板与 task_status 按「没有交付/关闭记录」显示，存量 done 一律不动。
    if (!taskColumns.includes('delivered_at')) db.exec('ALTER TABLE tasks ADD COLUMN delivered_at INTEGER')
    if (!taskColumns.includes('close_reason')) db.exec('ALTER TABLE tasks ADD COLUMN close_reason TEXT')
    // P2-1 A1 机器可判定验收：spec + 每次交付前的结果 JSON（旧库/存量行 NULL = 没跑过验收）。
    if (!taskColumns.includes('acceptance_json')) db.exec('ALTER TABLE tasks ADD COLUMN acceptance_json TEXT')
    // P2-3 交接契约 v1：谁确认（coordinator / panel / timeout / chain）、何时确认（毫秒）。
    // 旧库/存量行都是 NULL：读出来是「没确认记录」，面板与 task_status 按「未确认」显示，存量行一律不动。
    if (!taskColumns.includes('accepted_by')) db.exec('ALTER TABLE tasks ADD COLUMN accepted_by TEXT')
    if (!taskColumns.includes('accepted_at')) db.exec('ALTER TABLE tasks ADD COLUMN accepted_at INTEGER')
    // P0-4：确认的种类 —— 'delivery'（两段式交付确认）或 'plan'（显式计划批准）。
    // 复用 accepted_by/accepted_at 两列（用户 2026-11-23 拍板：不新增 plan_approved_*）；旧行 NULL。
    if (!taskColumns.includes('accepted_kind')) db.exec('ALTER TABLE tasks ADD COLUMN accepted_kind TEXT')
    // P2-4（D6）：可选关联官方 Team 板任务 —— id 与「创建时读到的 revision」（确认反写时的 CAS 基线）。
    // 旧库/存量行都是 NULL = 没关联官方任务，确认时不做任何反写。
    if (!taskColumns.includes('team_task_id')) db.exec('ALTER TABLE tasks ADD COLUMN team_task_id TEXT')
    if (!taskColumns.includes('team_task_revision')) db.exec('ALTER TABLE tasks ADD COLUMN team_task_revision INTEGER')
    // 子会话工具失败的结构化快照（最近一次）：只写这一列，不参与状态机、不伪造活跃时间。
    // 旧库/存量行 NULL = 没有记录；坏 JSON 读取侧按 null 处理（见 src/failure-record.js）。
    if (!taskColumns.includes('last_failure_json')) db.exec('ALTER TABLE tasks ADD COLUMN last_failure_json TEXT')
    // v0.24 resume：resume_count 数**自动续跑**的次数（发起即 +1，是 1 次预算的唯一证据；协调者手动 resume
    // 不占预算、也不写这一列）；与 activation 轮数 attempts 分开。last_stop_reason 记最近一次结算的 stopReason
    // （旧库存量行都是 NULL）。
    if (!taskColumns.includes('resume_count')) db.exec('ALTER TABLE tasks ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0')
    if (!taskColumns.includes('last_stop_reason')) db.exec('ALTER TABLE tasks ADD COLUMN last_stop_reason TEXT')
    // 工作台 v1（P11）L1：计划日（人工排期，纯展示）。旧库/存量行 NULL = 未排期。
    // 与 L2（automations + 宿主 schedule 的到点触发）**互不推导**：日历上排一天不等于授权定时派单。
    if (!taskColumns.includes('planned_at')) db.exec('ALTER TABLE tasks ADD COLUMN planned_at INTEGER')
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
    const reason = error?.message ?? String(error)
    const corrupt = error?.errcode === 11 || error?.errcode === 26
      || /not a database|malformed|corrupt/i.test(reason)
    if (corrupt) {
      throw new Error(`台账损坏：${dbPath}（可尝试从 snapshots 目录恢复）：${reason}`)
    }
    const busy = error?.errcode === 5 || error?.errcode === 6 || /database is locked|database table is locked/i.test(reason)
    if (busy) throw new Error(`台账暂时不可用（被占用）：${dbPath}：${reason}`)
    throw new Error(`台账不可用：${dbPath}：${reason}`)
  }
}

// 工作台 v1（P11）的组元数据（从 src/ledger.ts 按域拆出，src/ledger.ts 仍原样再导出）。
//
// 三条边界（设计稿 §4，实施时不得放宽）：
// 1. 组表只是**元数据**：`groups_v1.id` 就是 `tasks.group_id`，不可变；改名只改 `name`。
//    （表名带 `_v1` 是因为 `GROUPS` 是 SQLite 的窗口帧关键字，不加引号会撞语法。）
// 2. `planned_at`（L1）与 `automations`（L2）互不推导：排一天不会自动派任务，也不会创建自动化。
// 3. 自动化的真身是宿主 `ctx.schedule`；镜像表只存镜像 + 授权审计（见 ./automations.ts）。
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { getSetting, setSetting } from './settings.ts'

/** 组元数据行（`groups_v1` 的读取视图）。 */
export interface GroupMeta {
  id: string
  name: string
  goal: string | null
  color: string | null
  archived: boolean
  created_at: number
  updated_at: number
}

/** 组内按状态计数：`Map<groupId, {active, delivered, done, failed, cancelled, orphaned, missing, total}>`。 */
export type GroupStatusCounts = Record<string, number>

/** 组 backfill 只跑一次（幂等标记）；之后新建的组由列表读时并集补上，不靠写时维护。 */
export const GROUPS_BACKFILLED_KEY = 'groups_backfilled_at'

const groupOf = (row: Record<string, SQLOutputValue> | undefined): GroupMeta | undefined => row === undefined ? undefined : ({
  id: typeof row.id === 'string' ? row.id : String(row.id ?? ''),
  name: typeof row.name === 'string' && row.name !== '' ? row.name : String(row.id ?? ''),
  goal: typeof row.goal === 'string' ? row.goal : null,
  color: typeof row.color === 'string' ? row.color : null,
  archived: row.archived === 1 || (typeof row.archived === 'boolean' && row.archived),
  created_at: typeof row.created_at === 'number' && Number.isFinite(row.created_at) ? row.created_at : 0,
  updated_at: typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : 0,
})

/**
 * 把存量 `tasks.group_id` 补成组元数据行（`name` 默认等于 id）。
 * 幂等：`INSERT OR IGNORE` + 一次性 settings 标记；重复调用不会覆盖用户改过的名字。
 */
export function backfillGroups(db: DatabaseSync, now = Date.now()): { created: number } {
  if (typeof getSetting(db, GROUPS_BACKFILLED_KEY) === 'string' && getSetting(db, GROUPS_BACKFILLED_KEY) !== '') {
    return { created: 0 }
  }
  const rows = db.prepare("SELECT DISTINCT group_id FROM tasks WHERE group_id IS NOT NULL AND group_id <> ''").all()
  // 没有任何组时不写标记：保持「仅仅打开台账不写 settings」这条既有不变量（test/plugin/index.test.js 锁着）。
  if (rows.length === 0) return { created: 0 }
  const insert = db.prepare('INSERT OR IGNORE INTO groups_v1 (id, name, goal, color, archived, created_at, updated_at) VALUES (?, ?, NULL, NULL, 0, ?, ?)')
  let created = 0
  for (const row of rows) {
    const result = insert.run(String(row.group_id), String(row.group_id), now, now)
    created += Number(result.changes) > 0 ? 1 : 0
  }
  setSetting(db, GROUPS_BACKFILLED_KEY, String(now))
  return { created }
}

export function listGroupMeta(db: DatabaseSync): GroupMeta[] {
  return db.prepare('SELECT * FROM groups_v1 ORDER BY archived ASC, updated_at DESC, id ASC').all()
    .map(row => groupOf(row))
    .flatMap(group => group === undefined ? [] : [group])
}

export function getGroupMeta(db: DatabaseSync, id: unknown): GroupMeta | undefined {
  return groupOf(db.prepare('SELECT * FROM groups_v1 WHERE id = ?').get(String(id)))
}

/** 已有的组键（含没有元数据行的「虚拟组」）：组列表与校验都用它，避免两套口径。 */
export function listGroupKeys(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT DISTINCT group_id FROM tasks WHERE group_id IS NOT NULL AND group_id <> ''").all()
  return rows.map(row => String(row.group_id))
}

/** 组内按状态计数。 */
export function groupStatusCounts(db: DatabaseSync): Map<string, GroupStatusCounts> {
  const rows = db.prepare('SELECT group_id, status, COUNT(*) AS n FROM tasks WHERE group_id IS NOT NULL AND group_id <> \'\' GROUP BY group_id, status').all()
  const out = new Map<string, GroupStatusCounts>()
  for (const row of rows) {
    const key = String(row.group_id)
    const entry = out.get(key) ?? { total: 0 }
    const n = typeof row.n === 'number' ? row.n : 0
    entry[String(row.status)] = n
    // total 是 GroupStatusCounts 的普通键，初值 0；显式兜底只为下标类型收口。
    entry.total = (entry.total ?? 0) + n
    out.set(key, entry)
  }
  return out
}

/** 组元数据 upsert（新建虚拟组的元数据 / 改名 / 改目标或颜色）。 */
export function upsertGroupMeta(
  db: DatabaseSync,
  { id, name, goal = null, color = null, now = Date.now() }: {
    id: unknown
    name: unknown
    goal?: string | null
    color?: string | null
    now?: number
  } = { id: undefined, name: undefined },
): GroupMeta | undefined {
  db.prepare(`INSERT INTO groups_v1 (id, name, goal, color, archived, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, goal = excluded.goal, color = excluded.color, updated_at = excluded.updated_at`)
    .run(String(id), String(name), goal ?? null, color ?? null, now, now)
  return getGroupMeta(db, id)
}

export function setGroupArchived(db: DatabaseSync, id: unknown, archived: unknown, now = Date.now()): GroupMeta | undefined {
  const result = db.prepare('UPDATE groups_v1 SET archived = ?, updated_at = ? WHERE id = ?')
    .run(archived === true ? 1 : 0, now, String(id))
  return Number(result.changes) > 0 ? getGroupMeta(db, id) : undefined
}

// 台账快照：每天一份 VACUUM INTO 的完整副本，保留最近 N 天。
// 只读目录、只新增快照，不改台账；失败由调用方降级成 warn，不能影响主流程。
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { pad } from '../../kernel/src/util.ts'

const SNAPSHOT_FILE = /^tasks-(\d{4})-(\d{2})-(\d{2})\.sqlite$/
const DAY_MS = 86_400_000
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000
const DEFAULT_RETENTION_DAYS = 7

const dayKey = (now: number): string => {
  const date = new Date(now)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const sqlString = (value: unknown): string => `'${String(value).replace(/'/g, "''")}'`

/** 快照需要的台账能力（`VACUUM INTO` 走 `exec`；其余交给 SQLite）。 */
export interface SnapshotDatabase {
  exec: (sql: string) => unknown
}

/** 一份快照的结果（`pruned` 是本次删掉的旧快照文件名）。 */
export interface SnapshotResult {
  path: string
  created: boolean
  pruned: string[]
}

/** `takeDailySnapshot` 的可注入时钟 / 保留天数（可选参数缺省由 schema 给）。 */
const snapshotOptionsSchema = z.object({
  now: z.number().finite().default(Date.now),
  retentionDays: z.number().finite().positive().transform(value => Math.floor(value)).catch(DEFAULT_RETENTION_DAYS).default(DEFAULT_RETENTION_DAYS),
})
export type SnapshotOptions = z.input<typeof snapshotOptionsSchema>

/** `startSnapshotLoop` 的可注入依赖（回调缺省静默，失败不打断主流程）。 */
const snapshotLoopSchema = z.object({
  retentionDays: z.number().finite().positive().transform(value => Math.floor(value)).catch(DEFAULT_RETENTION_DAYS).default(DEFAULT_RETENTION_DAYS),
  intervalMs: z.number().finite().positive().catch(DEFAULT_INTERVAL_MS).default(DEFAULT_INTERVAL_MS),
  onCreated: z.custom<(result: SnapshotResult) => void>().default(() => () => {}),
  onError: z.custom<(error: unknown) => void>().default(() => () => {}),
})
export type SnapshotLoopOptions = z.input<typeof snapshotLoopSchema>

/** 生成当天快照；同一天已存在就复用，不覆盖。 */
export function takeDailySnapshot(db: SnapshotDatabase, stateDir: string, options: SnapshotOptions = {}): SnapshotResult {
  const { now, retentionDays } = snapshotOptionsSchema.parse(options)
  const dir = join(stateDir, 'snapshots')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `tasks-${dayKey(now)}.sqlite`)
  let created = false
  if (!existsSync(path)) {
    // VACUUM INTO 要求目标文件不存在；WAL 模式下会先做一致性检查点。
    try {
      db.exec(`VACUUM INTO ${sqlString(path)}`)
      created = true
    } catch (error) {
      // 并发调用时另一端可能刚好生成了同一份快照；文件存在就算成功。
      if (!existsSync(path)) throw error
    }
  }
  // 只清理自己命名的快照；README/手工文件等一律不动。
  const cutoff = now - retentionDays * DAY_MS
  const pruned: string[] = []
  for (const name of readdirSync(dir)) {
    const match = SNAPSHOT_FILE.exec(name)
    if (match === null) continue
    const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
    if (!Number.isFinite(at) || at >= cutoff) continue
    try {
      rmSync(join(dir, name))
      pruned.push(name)
    } catch { /* 单个旧快照删不掉不影响新快照 */ }
  }
  return { path, created, pruned }
}

/** 启动时立即快照一次，之后每 intervalMs 检查一次；返回同步清理函数，定时器 unref。 */
export function startSnapshotLoop(db: SnapshotDatabase, stateDir: string, options: SnapshotLoopOptions = {}): () => void {
  const { retentionDays, intervalMs, onCreated, onError } = snapshotLoopSchema.parse(options)
  const run = (): void => {
    try {
      const result = takeDailySnapshot(db, stateDir, { retentionDays })
      if (result.created) onCreated(result)
    } catch (error) {
      onError(error)
    }
  }
  run()
  const timer = setInterval(run, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

// 写域门面（write/gate）：**动作层只调这里**，不再各自拼 `tasks` / `holds` / `config.sameDirGuard`。
// 判定本体在 `write/guard.ts`（纯函数），占位原语在 `write/hold.ts`（内存、不动状态机）；
// 这里只做三件事：补活跃任务与 hold、补配置档位、把结果翻译成动作层能用的形状。
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Task } from '../../../runtime-core/src/ledger/tasks.ts'
import { getTask, listTasks } from '../../../runtime-core/src/ledger.ts'
import { DEFAULT_SAME_DIR_GUARD, DecideRegrantGuardSchema, DecideWriteGuardSchema, decideFollowupGuard, decideRegrantGuard, decideWriteGuard, guardModeOf, isolatedTask } from './guard.ts'
import type { RegrantVerdict, WriteGuardVerdict } from './guard.ts'
import { loose } from '../../../runtime-core/src/write/boundary.ts'
import { activeWriteHolds } from './hold.ts'
import { LooseText } from './paths.ts'
import { WRITE_DOMAIN_DENIED } from '../../../kernel/src/action-errors.ts'

/** 活跃任务快照（`db` 按调用契约必填；缺省时的行为与原先一致——读取直接抛错）。 */
const activeTasks = (db: DatabaseSync | undefined): Task[] => listTasks(db as DatabaseSync, { active: true })

/** 门面入参 = 判定入参 + `db`；`db` 是宿主句柄，schema 只放行不校验。 */
const gateShape = {
  db: loose(z.custom<DatabaseSync | undefined>(), undefined),
  holds: loose(z.array(z.unknown()), () => activeWriteHolds()),
}

const DecideCreateSchema = DecideWriteGuardSchema.extend(gateShape)
export type DecideCreateOptions = z.input<typeof DecideCreateSchema>
/** 建任务判定（task_create / retry / 面板重派共用）：新任务 vs 活跃任务 + 内存 hold。 */
export function decideCreate(options: DecideCreateOptions = {}): WriteGuardVerdict {
  const { db, ...rest } = DecideCreateSchema.parse(options)
  return decideWriteGuard({ ...rest, tasks: activeTasks(db) })
}

const DecideRegrantSchema = DecideRegrantGuardSchema.extend(gateShape)
export type DecideRegrantOptions = z.input<typeof DecideRegrantSchema>
/** 「重新拿写根」判定（resume / retry 复用检出 / 派发 chokepoint 共用）；`fallbackTarget`：任务自己没有 target 时的归一目录。 */
export function decideRegrant(options: DecideRegrantOptions = {}): RegrantVerdict {
  const { db, ...rest } = DecideRegrantSchema.parse(options)
  return decideRegrantGuard({ ...rest, tasks: activeTasks(db) })
}

/** 追问判定（delivered 特例，薄包装 `decideRegrantGuard`）：`task_message` / 面板「追加」共用。 */
export function decideFollowup(options: DecideRegrantOptions = {}): RegrantVerdict {
  const { db, ...rest } = DecideRegrantSchema.parse(options)
  return decideFollowupGuard({ ...rest, tasks: activeTasks(db) })
}

const DecideDispatchGrantSchema = z.object({
  ...gateShape,
  /** 本次派发/授予真正要写的目录（非 isolated / 无 target fallback 用）。 */
  directory: LooseText,
  taskId: loose(z.string().min(1), ''),
  mode: loose(z.string(), DEFAULT_SAME_DIR_GUARD).transform(guardModeOf),
  holds: gateShape.holds,
})
export type DecideDispatchGrantOptions = z.input<typeof DecideDispatchGrantSchema>

/** 派发 chokepoint 的判定结果（判别联合：`ok` 是唯一分叉点）。 */
export type DispatchGrantDecision =
  | { ok: true }
  | { ok: false, code: string, text: string, conflicts: string[] }

/**
 * 派发层 chokepoint 判定：`dispatch.spawn` / `dispatch.send` / `grantApprovedWrite` / `queue.pump` 注入用。
 * 与动作层同源同参数：任务不在台账 / 只读 / 创建时显式 `allowConcurrent` → 放行；
 * 隔离任务在派发 chokepoint 不看配置档位（检出被占一定拒绝）；其余走 `decideRegrantGuard`。
 */
export function decideDispatchGrant(options: DecideDispatchGrantOptions = {}): DispatchGrantDecision {
  const { db, taskId, directory, mode, holds } = DecideDispatchGrantSchema.parse(options)
  if (taskId === '') return { ok: true }
  const task = getTask(db as DatabaseSync, taskId)
  if (task === undefined || task.read_only === true || task.brief?.allowConcurrent === true) return { ok: true }
  const verdict = decideRegrantGuard({ tasks: activeTasks(db), task, mode: isolatedTask(task) ? 'require' : mode, kind: 'dispatch', holds, fallbackTarget: directory })
  if (verdict.action !== 'reject') return { ok: true }
  // `conflicts`：占用方任务 id（队列用它判断「同写域的等待任务互相推迟」的竞态，文案仍只用 text）。
  const { targetConflicts, scopeConflicts, checkoutConflicts } = verdict
  return { ok: false, code: WRITE_DOMAIN_DENIED, text: verdict.text, conflicts: [...targetConflicts, ...scopeConflicts, ...checkoutConflicts].map(({ task: item }) => item.id) }
}

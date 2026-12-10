// 写域门面（write/gate）：**动作层只调这里**，不再各自拼 `tasks` / `holds` / `config.sameDirGuard`。
//
// 为什么要有这一层（事故背景：判定散在 create / followup 两处，resume / retry / 追问 await 窗口全绕过）：
// - 判定本体在 `src/write/guard.ts`（纯函数），占位原语在 `src/write/hold.ts`（内存、不动状态机）；
// - 这里只做三件事：补活跃任务与 hold、补配置档位、把结果翻译成动作层能用的形状；
// - 于是「新增动作忘了拼 tasks/holds」这种漏判**不可能发生**——调用点只需 `decideCreate` / `decideRegrant`。
//
// 「每个写权限动作都真的过了这道门」由行为用例守住（写域被占就拒绝、投递窗口内真的占住写域）：
// 见 `test/write/write-guard.test.js` 与 `test/panel/panel-actions.test.js` 的写域场景用例。
import type { DatabaseSync } from 'node:sqlite'
import type { Task } from '../ledger/tasks.ts'
import { getTask, listTasks } from '../ledger.ts'
import {
  DEFAULT_SAME_DIR_GUARD, isolatedConflicts, isolatedTask, checkoutRejection, decideFollowupGuard, decideRegrantGuard,
  decideWriteGuard, downstreamSerializedIds, serializedIdsOf,
} from './guard.ts'
import type { HoldViewLike, RegrantVerdict, TaskLike, WriteGuardVerdict } from './guard.ts'
import { activeWriteHolds, isWriteHeld } from './hold.ts'
import { WRITE_DOMAIN_DENIED } from '../action-errors.ts'

export { WRITE_DOMAIN_DENIED, isWriteHeld }

/** 活跃任务快照（`db` 按调用契约必填；缺省时的行为与原先一致——读取直接抛错）。 */
const activeTasks = (db: DatabaseSync | undefined): Task[] => listTasks(db as DatabaseSync, { active: true })

/** 建任务判定（task_create / retry / 面板重派共用）：新任务 vs 活跃任务 + 内存 hold。 */
export interface DecideCreateOptions {
  db?: DatabaseSync
  target?: string
  scopes?: string[]
  dependsOn?: string[]
  mode?: unknown
  allowConcurrent?: boolean
  skipChecks?: boolean
  holds?: readonly HoldViewLike[]
}

/**
 * 建任务判定（task_create / retry / 面板重派共用）：新任务 vs 活跃任务 + 内存 hold。
 * 返回同 `decideWriteGuard`。
 */
export function decideCreate({
  db,
  target,
  scopes = [],
  dependsOn = [],
  mode = DEFAULT_SAME_DIR_GUARD,
  allowConcurrent = false,
  skipChecks = false,
  holds = activeWriteHolds(),
}: DecideCreateOptions = {}): WriteGuardVerdict {
  return decideWriteGuard({
    tasks: activeTasks(db),
    target,
    scopes,
    dependsOn,
    mode,
    allowConcurrent,
    skipChecks,
    holds,
  })
}

/** 「重新拿写根」判定的入参。 */
export interface DecideRegrantOptions {
  db?: DatabaseSync
  task?: TaskLike | null
  kind?: string
  mode?: unknown
  holds?: readonly HoldViewLike[]
  fallbackTarget?: string
}

/**
 * 「重新拿写根」判定（resume / retry 复用检出 / 派发 chokepoint 共用）。
 * `fallbackTarget`：任务自己没有 target 时的归一目录（动作层传 defaultCwd，派发层传会话 cwd）。
 * 返回同 `decideRegrantGuard`。
 */
export function decideRegrant({ db, task, kind = 'followup', mode = DEFAULT_SAME_DIR_GUARD, holds = activeWriteHolds(), fallbackTarget }: DecideRegrantOptions = {}): RegrantVerdict {
  return decideRegrantGuard({ tasks: activeTasks(db), task, mode, kind, holds, fallbackTarget })
}

/**
 * 追问判定（delivered 特例，薄包装 `decideRegrantGuard`）：`task_message` / 面板「追加」共用。
 * 返回同 `decideFollowupGuard`。
 */
export function decideFollowup({ db, task, mode = DEFAULT_SAME_DIR_GUARD, holds = activeWriteHolds(), fallbackTarget }: DecideRegrantOptions = {}): RegrantVerdict {
  return decideFollowupGuard({ tasks: activeTasks(db), task, mode, holds, fallbackTarget })
}

/** 派发层 chokepoint 判定的入参。 */
export interface DecideDispatchGrantOptions {
  db?: DatabaseSync
  /** 本次派发/授予真正要写的目录（非 isolated / 无 target fallback 用）。 */
  directory?: string
  taskId?: string
  mode?: unknown
  holds?: readonly HoldViewLike[]
}

/** 派发 chokepoint 的判定结果（判别联合：`ok` 是唯一分叉点）。 */
export type DispatchGrantDecision =
  | { ok: true }
  | { ok: false, code: string, text: string, conflicts: string[] }

/**
 * 派发层 chokepoint 判定：`dispatch.spawn` / `dispatch.send` / `grantApprovedWrite` / `queue.pump` 注入用。
 *
 * 口径（与动作层同源同参数）：
 * - 任务不在台账（非编排会话）/ 只读 / 创建时显式 `allowConcurrent` → 放行（不重复拦）；
 * - **隔离任务**（requested/created/reused）：只看 `worktree_path`，不看 `directory`——它在检出里跑，
 *   原 target 不占；判定与动作层共用 `isolatedConflicts`（同一份检出 / 别人写进我的检出），
 *   dependsOn 上游与下游都靠 `serializedIds` 排除（串行不并发），不会误拒；
 * - 其余走 `decideRegrant`（`fallbackTarget = directory`：无 target 任务按派发 cwd 归一），拒绝就返回
 *   `{ok:false, code, text}`，调用方**不授予**。
 */
export function decideDispatchGrant({ db, taskId, directory, mode = DEFAULT_SAME_DIR_GUARD, holds = activeWriteHolds() }: DecideDispatchGrantOptions = {}): DispatchGrantDecision {
  if (typeof taskId !== 'string' || taskId === '') return { ok: true }
  const task = getTask(db as DatabaseSync, taskId)
  if (task === undefined) return { ok: true }
  if (task.read_only === true) return { ok: true }
  // 创建时显式 allowConcurrent:true 的任务：允许并发是用户当刻的决定，派发环节不再翻案。
  if (task.brief?.allowConcurrent === true) return { ok: true }
  if (isolatedTask(task)) {
    const tasks = activeTasks(db)
    const serializedIds = new Set([
      ...serializedIdsOf(tasks, Array.isArray(task.depends_on) ? task.depends_on : []),
      ...downstreamSerializedIds(tasks, task.id),
    ])
    const { checkouts, targets } = isolatedConflicts(tasks, {
      checkout: task.worktree_path, excludeId: task.id, serializedIds, holds,
    })
    if (checkouts.length === 0 && targets.length === 0) return { ok: true }
    const conflicts = [...checkouts, ...targets].map(({ task: item }) => item.id)
    return {
      ok: false,
      code: WRITE_DOMAIN_DENIED,
      text: checkoutRejection({
        path: task.worktree_path,
        conflicts: [
          ...checkouts,
          ...targets.map(({ task: item, target }) => ({ task: item, path: target })),
        ],
      }),
      conflicts,
    }
  }
  const verdict = decideRegrant({ db, task, kind: 'dispatch', mode, holds, fallbackTarget: directory })
  if (verdict.action !== 'reject') return { ok: true }
  // `conflicts`：占用方任务 id（队列用它判断「同写域的等待任务互相推迟」的竞态，文案仍只用 text）。
  return {
    ok: false,
    code: WRITE_DOMAIN_DENIED,
    text: verdict.text,
    conflicts: [...verdict.targetConflicts, ...verdict.scopeConflicts].map(({ task: item }) => item.id),
  }
}

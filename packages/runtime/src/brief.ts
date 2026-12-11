// brief 是内部结构化数据；发给子会话的永远是 renderBrief 渲染出的文字。
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
// P1-C 文案单源：访问级别这一行与 task_detail / 工具回执 / 状态行是同一句（src/copy.ts）。
import { ACCESS_FULL } from '../../kernel/src/copy.ts'
import { text } from '../../kernel/src/util.ts'
// 兼容出口：这些常量曾经分别住在 brief.ts / prompt-layers.ts，外部按旧路径 import 仍然可用。
import { BLOCKED_HINT, CONFIRM_HINT, SUMMARY_FIELDS, WORKTREE_INSTALL_HINT } from '../../kernel/src/copy.ts'

export { BLOCKED_HINT, CONFIRM_HINT, SUMMARY_FIELDS, WORKTREE_INSTALL_HINT }

// t-4f7ce108（用户原话：「将静态提示词内容都统一移入任务执行者的 policy，这样每次跑都会注入」）：
// brief 只剩**这一次派发才知道的参数**——任务引用（task_detail 的入参）、访问级别、一行详情指针。
// 三条静态提示（执行中怎么上报 / 交付怎么回报 / worktree 装依赖）已经全部迁到 W1：
// `src/copy.ts` 定义句子 → `src/prompt-layers.ts` 的 `renderWorkerPolicy` 渲染 →
// `index.js` 的 `systemPrompt.context` 按任务子会话每回合注入。同一句不许在两层各写一份
// （`test/prompt/prompt-layers.test.js` 的 `layerViolations('L2', ...)` 探针锁住）。
//
// 为什么 task_detail 指引还留一行指针：派发那一刻子会话必须知道「先读详情、参数是哪个引用」；
// 字段清单与「不要凭 brief 猜任务内容」属 W1（WORKER_DETAIL_HINT），这里不重复。
//
// 版本 B《ID 出口网关》：brief 写**任务引用**（tk-xxxxxx），不写台账内部编号——子会话手里没有
// t-xxxx，也就抄不进它给用户的回复（这是「结构性去 id」的第一层）。

/** 单行化 / 列表化：brief 与 task_detail 的文案组装共用（同口径，别各写一份）。 */
export const single = (value: unknown): string => text(value).replace(/[\r\n]+/g, ' ')
export const list = (value: unknown): string[] => Array.isArray(value) ? value.map(text).filter(Boolean) : []

/** 校验用的 brief 快照（外部 JSON，字段按 unknown 收窄）。 */
export interface BriefInput {
  title?: unknown
  goal?: unknown
  acceptance?: unknown
}

/** 派发 brief 的一次性参数。 */
export interface BriefRenderOptions {
  taskRef?: unknown
  taskName?: unknown
  access?: unknown
}

/** 台账任务行的最小形状（只读 `ref` / `title` / `access`）。 */
export interface BriefTask {
  ref?: unknown
  title?: unknown
  access?: unknown
}

/** 目标目录校验的注入点。 */
export interface TargetDirOptions {
  isDirectory?: (value: string) => boolean
}

// 一行指针：任务引用就是 task_detail 的 task_id（一次性的派发参数），其余字段清单在 W1。
export const DETAIL_POINTER_TEXT = '先调 task_detail 读完整详情（task_id 就是上面的任务引用）。'

/** 返回错误列表；空数组表示合法。 */
export function validateBrief(brief: BriefInput = {}): string[] {
  const errors: string[] = []
  if (text(brief.title) === '') errors.push('title 必填')
  if (text(brief.goal) === '') errors.push('goal 必填')
  if (list(brief.acceptance).length === 0) errors.push('acceptance 至少一条')
  return errors
}

/** 目标目录：可选；给了就必须是存在的绝对目录。返回可读错误或 undefined。 */
export function validateTargetDir(target: unknown, { isDirectory = value => statSync(value).isDirectory() }: TargetDirOptions = {}): string | undefined {
  const value = text(target)
  if (value === '') return undefined
  if (!isAbsolute(value)) return 'target 必须是绝对路径'
  let ok = false
  try { ok = isDirectory(value) } catch { ok = false }
  return ok ? undefined : 'target 目录不存在或不是目录'
}

/**
 * 渲染派发给子会话的 brief（只留一次性参数）。
 *
 * 输出【任务引用】+【任务名】（有名字时）+【访问级别】（仅完整访问任务）+【任务详情】指针：
 * 静态提示（上报/交付/worktree 装依赖/主动读 context）都在 W1 每回合注入，brief 不再内联。
 *
 * 为什么带任务名：子会话给用户的回复要用**名字**称呼任务（L1 的口径是「只用任务名 + 引用」），
 * 它手里必须先有名字；只在 task_detail 里给的话，第一句话就得先把详情读一遍才知道怎么称呼。
 *
 * @param {{ taskRef?: string, taskName?: string, access?: string }} [options]
 *   taskRef 是任务引用（tk-xxxxxx，如 tk-7f3a2c），也是 task_detail 的参数；
 *   taskName 是任务名（人类友好展示用，可为空）；
 *   access='full' 时多一行访问级别，子会话一开始就知道自己不在沙箱里跑（不必试探写权限）。
 */
export function renderBrief({ taskRef, taskName, access }: BriefRenderOptions = {}): string {
  const ref = single(taskRef)
  const name = single(taskName)
  const lines: string[] = []
  if (ref !== '') lines.push(`【任务引用】${ref}`)
  if (name !== '') lines.push(`【任务名】${name}`)
  if (access === 'full') lines.push(ACCESS_FULL.briefLine)
  lines.push(`【任务详情】${DETAIL_POINTER_TEXT}`)
  return lines.join('\n')
}

/**
 * 台账任务行 → 它自己的 brief（task_create / 重派（task_message action:retry）/ 面板 retry / 队列兜底四个调用点共用）。
 *
 * 字段映射只写在这里：`tasks.access` 是唯一真相，四个入口各自拼一遍参数必然漂移
 * （此前 access 就在四处各写了一份三元表达式）。`worktree_state` 不进 brief：装依赖提示归 W1，
 * 按同一个台账字段在 policy 里条件渲染。
 *
 * @param {object} task 台账任务行（`ref` / `access`）
 */
export function renderBriefForTask(task: BriefTask = {}): string {
  return renderBrief({
    taskRef: task?.ref,
    // R2（brief 补名字）：名字来自台账 title，与 task_detail / 面板 / 通知同一个来源。
    taskName: task?.title,
    access: task?.access === 'full' ? 'full' : undefined,
  })
}

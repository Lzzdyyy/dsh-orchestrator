// brief 是内部结构化数据；发给子会话的永远是 renderBrief 渲染出的文字。
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
// P1-C 文案单源：访问级别这一行与 task_detail / 工具回执 / 状态行是同一句（kernel/copy.ts）。
import {
  ACCESS_FULL, BLOCKED_HINT, CONFIRM_HINT, SUMMARY_FIELDS, WORKTREE_INSTALL_HINT,
} from '../../kernel/src/copy.ts'
import { text } from '../../kernel/src/util.ts'
// 兼容出口：这些常量曾经分别住在 brief.ts / prompt-layers.ts，外部按旧路径 import 仍然可用。
export { BLOCKED_HINT, CONFIRM_HINT, SUMMARY_FIELDS, WORKTREE_INSTALL_HINT }

// t-4f7ce108（用户原话：「将静态提示词内容都统一移入任务执行者的 policy，这样每次跑都会注入」）：
// brief 只剩**这一次派发才知道的参数**——任务引用（task_detail 的入参）、访问级别、一行详情指针。
// 三条静态提示（执行中怎么上报 / 交付怎么回报 / worktree 装依赖）已经全部迁到 W1
// （kernel/copy.ts 定句子 → prompt-layers.ts 的 `renderWorkerPolicy` 渲染 → index.ts 每回合注入）。
// 为什么 task_detail 指引还留一行指针：派发那一刻子会话必须知道「先读详情、参数是哪个引用」。
//
// 版本 B《ID 出口网关》：brief 写**任务引用**（tk-xxxxxx），不写台账内部编号——子会话手里没有
// t-xxxx，也就抄不进它给用户的回复（这是「结构性去 id」的第一层）。

/** 单行化 / 列表化：brief 与 task_detail 的文案组装共用（同口径，别各写一份）。 */
export const single = (value: unknown): string => text(value).replace(/[\r\n]+/g, ' ')
export const list = (value: unknown): string[] => Array.isArray(value) ? value.map(text).filter(Boolean) : []

/** brief 的输入接口（外部 JSON 边界）：字段按 unknown 收窄，取值域由下面的 schema 判。 */
const briefInputSchema = z.object({
  title: z.unknown().optional(),
  goal: z.unknown().optional(),
  acceptance: z.unknown().optional(),
})
export type BriefInput = z.infer<typeof briefInputSchema>

/** 校验用的 brief 快照：issue 文案就是既有拒绝文案。 */
const briefSchema = z.object({
  title: z.string({ error: 'title 必填' }).trim().min(1, 'title 必填'),
  goal: z.string({ error: 'goal 必填' }).trim().min(1, 'goal 必填'),
  acceptance: z.array(z.unknown(), { error: 'acceptance 至少一条' }).transform(list)
    .refine(items => items.length > 0, { error: 'acceptance 至少一条' }),
})

/** 台账任务行的最小形状（只读 `ref` / `title` / `access`）。 */
const briefTaskSchema = z.object({ ref: z.unknown().optional(), title: z.unknown().optional(), access: z.unknown().optional() })
export type BriefTask = z.infer<typeof briefTaskSchema>

// 一行指针：任务引用就是 task_detail 的 task_id（一次性的派发参数），其余字段清单在 W1。
export const DETAIL_POINTER_TEXT = '先调 task_query（view: \'detail\'，task_id 就是上面的任务引用）读完整详情。'

/** 返回错误列表；空数组表示合法（issue 文案就是既有拒绝文案）。 */
export function validateBrief(brief: BriefInput = {}): string[] {
  const parsed = briefSchema.safeParse(brief)
  return parsed.success ? [] : parsed.error.issues.map(issue => issue.message)
}

const targetDirSchema = z.unknown().transform(text).pipe(
  z.string().refine(value => value === '' || isAbsolute(value), { error: 'target 必须是绝对路径' }),
)

/** 目标目录：可选；给了就必须是存在的绝对目录。返回可读错误或 undefined。 */
export function validateTargetDir(
  target: unknown,
  { isDirectory = value => statSync(value).isDirectory() }: { isDirectory?: (value: string) => boolean } = {},
): string | undefined {
  const parsed = targetDirSchema.safeParse(target)
  if (!parsed.success) return parsed.error.issues[0]?.message
  if (parsed.data === '') return undefined
  const exists = z.string().refine(value => {
    try {
      return isDirectory(value)
    } catch {
      return false
    }
  }, { error: 'target 目录不存在或不是目录' }).safeParse(parsed.data)
  return exists.success ? undefined : exists.error.issues[0]?.message
}

/**
 * 渲染派发给子会话的 brief（只留一次性参数）。
 *
 * 输出【任务引用】+【任务名】（有名字时）+【访问级别】（仅完整访问任务）+【任务详情】指针：
 * 静态提示（上报/交付/worktree 装依赖/主动读 context）都在 W1 每回合注入，brief 不再内联。
 *
 * 为什么带任务名：子会话给用户的回复要用**名字**称呼任务（L1 的口径是「只用任务名 + 引用」），
 * 它手里必须先有名字；只在 task_detail 里给的话，第一句话就得先把详情读一遍才知道怎么称呼。
 */
export function renderBrief({ taskRef, taskName, access }: { taskRef?: unknown, taskName?: unknown, access?: unknown } = {}): string {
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
 * 字段映射只写在这里：`tasks.access` 是唯一真相，四个入口各自拼一遍参数必然漂移。
 * `worktree_state` 不进 brief：装依赖提示归 W1，按同一个台账字段在 policy 里条件渲染。
 */
export function renderBriefForTask(task: BriefTask = {}): string {
  return renderBrief({
    taskRef: task?.ref,
    // R2（brief 补名字）：名字来自台账 title，与 task_detail / 面板 / 通知同一个来源。
    taskName: task?.title,
    access: task?.access === 'full' ? 'full' : undefined,
  })
}

// 续跑（resume）：收尾任务的原会话冷恢复。
//
// **判定、阈值、投递文案**必须同源——工具层（task_message action:'resume'）、面板（第二批）、提示词（L1
// 「复用优先」）都从这里取，避免「工具让续跑、面板不让」的分叉（0.19.x 的 followupGate 就分叉过）。
// 与 retry 分工：resume = 同 task_id + 同子会话冷恢复（失败/重启/额度中断的默认出口）；retry = 新任务 +
// 新子会话（污染、换检出/权限、不可达时用）。平台依据：本地子级 durable，sendMessage 可冷恢复
// （docs/probes/subagent-probe.md §3），可写根/沙箱由 dispatch.send 幂等补。
//
// 边界归一交给 zod：任务行按只读投影（任意对象，字段逐个收窄）解析，门控结果的形状由 schema 派生。
import { z } from 'zod'
import { CLOSE_REASONS } from './delivered.ts'
import { canTransition, hasCap } from '../../kernel/src/status-facts.ts'
import { statusLabel } from '../../kernel/src/state.ts'

/**
 * 历史消息阈值：超过它**建议** retry（新会话），但不拦截。冷恢复要重放整段会话历史，长会话比新开更贵；
 * 实测 287 条任务里 99% 总消息数 < 20，> 60 基本是长跑任务。为什么软阈值：硬拦会把「额度中断的长任务」
 * 正好挡在最需要续跑的那一类之外，反而逼出新派。
 */
export const RESUME_HISTORY_THRESHOLD = 60

/** 续跑门控用到的任务行只读投影（台账任务行 / 测试夹具都能传：非对象一律当「没有这个任务」）。 */
const ResumeTaskSchema = z.record(z.string(), z.unknown())
export type ResumeTaskLike = z.infer<typeof ResumeTaskSchema>
const TextField = z.string().catch('')
const CountField = z.number().catch(0)

/** 续跑门控的拒绝原因。 */
const ResumeGateReasonSchema = z.enum(['not_found', 'state', 'closed', 'no_session', 'checkout_cleaned'])
export type ResumeGateReason = z.infer<typeof ResumeGateReasonSchema>

/** 续跑门控结果：放行带历史计数与软阈值提示；拒绝只给原因。 */
const ResumeGateSchema = z.union([
  z.object({ ok: z.literal(true), reason: z.null(), history: z.number(), warn: z.enum(['history_too_long']).nullable() }),
  z.object({ ok: z.literal(false), reason: ResumeGateReasonSchema }),
])
export type ResumeGateResult = z.infer<typeof ResumeGateSchema>

/** 门控结果只有一个构造点（形状由 schema 保证）。 */
const verdict = (value: unknown): ResumeGateResult => ResumeGateSchema.parse(value)

/**
 * 能不能续跑（纯函数，不碰台账）：状态能力 + done 行级白名单 + 会话/检出可用性 + 阈值提示。
 */
export function resumeGate(task: unknown, { history = 0 }: { history?: number } = {}): ResumeGateResult {
  const row = ResumeTaskSchema.safeParse(task)
  if (!row.success) return verdict({ ok: false, reason: 'not_found' })
  const data = row.data
  const status = TextField.parse(data.status)
  // 状态级判据一律查能力表（failed / orphaned / done），别在这里再写一份状态集合。
  if (hasCap(status, 'resume') !== true || canTransition(status, 'running') !== true) return verdict({ ok: false, reason: 'state' })
  // done 的行级白名单：只有「没有经过人确认就被自动收走」的交付能续跑；
  // - `timeout`：交付超时自动完成；
  // - `chain`：链式自动放行（`chain:'auto'` 交付时仍有下游在等 → 自动确认完成）——同样没人确认过内容。
  // 确认过的完成（coordinator / panel）与取消不改写。写域由 `write/gate.decideRegrant` 兜底：
  // 自动放行后下游可能已经在跑，此时续跑会被判「目录被占」而拒绝。
  const closeReason = TextField.parse(data.close_reason)
  if (status === 'done' && closeReason !== CLOSE_REASONS.timeout && closeReason !== CLOSE_REASONS.chain) {
    return verdict({ ok: false, reason: 'closed' })
  }
  if (data.target === null || data.target === undefined || data.target === '') return verdict({ ok: false, reason: 'no_session' })
  // 检出已清理：原会话的 cwd 目录没了，冷恢复也写不进去（retry 会按原基线重建）。
  if (data.worktree_state === 'cleaned') return verdict({ ok: false, reason: 'checkout_cleaned' })
  const count = CountField.parse(history)
  return verdict({ ok: true, reason: null, history: count, warn: count > RESUME_HISTORY_THRESHOLD ? 'history_too_long' : null })
}

export interface ResumePromptOptions {
  history?: number
  message?: string
  fromLabel?: string
}

/**
 * 续跑投递文案（L2 brief 层第二批收口，这里先由工具层直接发）：只讲「接着做什么、别重做、跑偏就上报」，
 * 不复述任务详情（详情在 task_detail，原文在会话历史里）。
 *
 * `fromLabel`：上一轮怎么收尾的那半句（默认「以『<状态>』收尾」）。自动续跑（`src/auto-resume.js`）
 * 传「因会话异常结束（stopReason=error）中断」——那时任务仍是 running，用状态名会说成「以『进行中』收尾」。
 */
export function resumePrompt(task: unknown, { history = 0, message = '', fromLabel }: ResumePromptOptions = {}): string {
  const data = ResumeTaskSchema.catch({}).parse(task)
  // 版本 B：续跑文案里写**任务引用**（tk-），不写台账内部编号（模型会把它抄进给用户的回复）。
  const ref = typeof data.ref === 'string' && data.ref !== '' ? `（${data.ref}）` : ''
  const ending = typeof fromLabel === 'string' && fromLabel.trim() !== '' ? fromLabel.trim() : `以「${statusLabel(String(data.status))}」收尾`
  const note = String(message ?? '').trim()
  return [
    `【续跑】任务「${data.title ?? ''}」${ref}。上一轮${ending}，这个子会话已冷恢复，接着这条任务继续——**不要重做已经完成的部分**。`,
    ...(data.last_stop_reason == null ? [] : [`- 上次结束原因：${data.last_stop_reason}`]),
    '- 先核对现状再动手：产物/改动还在不在（git status、目标文件）、上次做到哪一步（必要时调 task_query({ view: "detail", task_id })）。',
    `- 已有 ${Number.isFinite(history) ? history : 0} 条历史消息；如果上下文已跑偏、或结论已被推翻，不要在旧结论上硬续：直接 task_report blocked 说明「需要新会话重派」。`,
    '- 完成后照旧 task_report（done / blocked / needs_auth），summary 写清这一轮做了什么。',
    ...(note === '' ? [] : [`- 本次指示：${note}`]),
  ].join('\n')
}

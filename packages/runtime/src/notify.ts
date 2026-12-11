// 通知分级：progress **默认送达**（同任务合并 + 水位节流；追问后的第一条必达），done 批量合并，
// blocked/needs_auth 立即打断。cancelled/orphaned 来自结算自动上报（S1）：异常收场，按 notify 合并窗口提醒。
//
// progress 为什么不再 silent（0.25.x）：它是「任务还在跑」的协调信号——协调者据此决定 task_message
// 追问同一子会话 / resume，而不是重派新任务。静默时「追问 → 子会话先报部分结论 → 继续跑」这条
// 最需要被看见的路径对主会话永久不可见（t-1f70bedb：追问后子会话回了 [progress]，主会话 0 消息，
// 15 分钟后只有看门狗）。一条都不送会刷屏，所以按「合并窗口 + 同任务水位 + 尾沿补投」送达：
// 见 levelOf('progress') 与 createNotifier 的 pushCoalesced。
//
// 产物 → 交付（P6）：通知里只列「present 能接住」的绝对路径，并明确要求协调者在自己回合里交付。
// 判据与平台一致（reports/t0.1-probes.md §3.3 + D6/D7）：present 用 lstat 判 type，目录 / 符号链接 /
// 不存在一律被拒；平台单次硬上限 8，本插件按「1-4 个最关键的、最多 4 个」收敛成产品上限。
//
// 结构：通知条目、落库记录、事件载荷三处边界都由 zod schema 派生类型（`NotifyItemSchema` 等）；其余是
// 纯渲染函数 + 薄壳（`createNotifier`：合并窗口、同任务水位、尾沿补投、投递与审计）。
import { z } from 'zod'
import { deliverableOf as artifactKindOf } from './artifact/location.ts'
import type { DeliverableKind } from './artifact/location.ts'
// P1-C 文案单源：交付指令与 task_detail / 文档 / 协调者 policy 共用 src/copy.ts 的句子。
import { ADVANCE_NOTICE_HINT, DELIVERED_HINT, DELIVERY_LINES, PENDING_DECISION_NOTICE, PROGRESS_NOTICE_HINT } from '../../kernel/src/copy.ts'
// worktree 状态问「哪几个状态算有检出路径」——查事实表，不在这里再写一份状态列表。
import { worktreeHasCap } from '../../kernel/src/worktree/facts.ts'
import { asArray, errorMessage } from '../../kernel/src/util.ts'

export { DELIVERED_HINT }

/** 通知档位（zod 真源；未登记的状态回落 `silent`）。 */
const LevelSchema = z.enum(['coalesce', 'notify', 'interrupt', 'silent'])
export type NotifyLevel = z.infer<typeof LevelSchema>

/** 通知条目里 worktree 段的只读面。 */
const WorktreeSchema = z.looseObject({
  state: z.unknown().optional(),
  branch: z.unknown().optional(),
  path: z.unknown().optional(),
  error: z.unknown().optional(),
})
export type NotifyWorktree = z.infer<typeof WorktreeSchema>

/**
 * 通知条目的最小结构面（zod 真源；推送点自己拼，渲染层按字段有无决定文案）。
 *
 * 差异字段保持 `unknown`：有的推送点给台账行，有的给工具入参，语义由渲染层逐个收窄；
 * `taskId` / `status` / `sender` 有明确类型，脏值归一成「没给」而不是整条丢掉。
 */
const NotifyItemSchema = z.looseObject({
  taskId: z.string().optional().catch(undefined),
  title: z.unknown().optional(),
  displayName: z.unknown().optional(),
  ref: z.unknown().optional(),
  readOnly: z.unknown().optional(),
  access: z.unknown().optional(),
  status: z.string().optional().catch(undefined),
  summary: z.unknown().optional(),
  question: z.unknown().optional(),
  options: z.unknown().optional(),
  artifacts: z.unknown().optional(),
  artifactsTruncated: z.unknown().optional(),
  worktree: WorktreeSchema.nullable().optional().catch(undefined),
  sender: z.object({ id: z.union([z.string(), z.number()]).optional() }).optional(),
  system: z.unknown().optional(),
  answeredFollowup: z.unknown().optional(),
})
export type NotifyItem = z.infer<typeof NotifyItemSchema>

/** 可交付产物的渲染行。 */
const DeliverableFileSchema = z.object({ path: z.string(), label: z.string() })
export type DeliverableFile = z.infer<typeof DeliverableFileSchema>

/** 通知记录的落库形状（zod 真源；wiring 适配到 ledger.addNotification）。 */
const NotifyRecordEntrySchema = z.object({
  taskId: z.string().optional(),
  level: LevelSchema,
  status: z.string(),
  deliveredAt: z.number().nullable(),
  mergedInto: z.unknown(),
  reason: z.string().nullable(),
})
export type NotifyRecordEntry = z.infer<typeof NotifyRecordEntrySchema>

/** 通知事件载荷（审计口径：detail 里至少带档位，具体原因由调用点补）。 */
const NotifyEventSchema = z.object({
  taskId: z.string().optional(),
  sessionId: z.union([z.string(), z.number()]).optional(),
  detail: z.record(z.string(), z.unknown()),
})

/** `createNotifier` 的装配参数。 */
export interface CreateNotifierOptions {
  /** 投递出口（index.js 直接 steer 协调者；测试可注入异步通道）。返回值按 unknown 收窄。 */
  send: (text: string, items: NotifyItem[], target: string | undefined) => unknown
  record?: (entry: NotifyRecordEntry) => unknown
  mergeWindowMs?: number
  progressWatermarkMs?: number
  targetOf?: (item: NotifyItem) => unknown
  onWarn?: (message: string) => void
  onEvent?: (event: string, fields: Record<string, unknown>) => void
}

/** 通知器对外句柄（队列 / 结算 / 对账 / 看门狗共用）。 */
export interface NotifierHandle {
  push: (item: NotifyItem) => void
  summary: (items: NotifyItem[], text: string | null, target?: string) => unknown
  drain: () => Promise<void>
  flushNow: () => unknown
}

const LEVEL: Readonly<Record<string, NotifyLevel>> = {
  // coalesce：默认送达 + 同任务合并/节流（progress）。与 notify 的区别只是「有水位、可被后续同类合并」。
  progress: 'coalesce', done: 'notify', delivered: 'notify', blocked: 'interrupt', needs_auth: 'interrupt',
  failed: 'notify', stalled: 'notify', cancelled: 'notify', orphaned: 'notify',
}

const DONE_LABEL: Readonly<Record<string, string>> = {
  failed: '失败', stalled: '可能卡住', cancelled: '已取消', orphaned: '会话已结束但没有终态回报',
  done: '完成', delivered: DELIVERY_LINES.state,
}

export function levelOf(status: unknown): NotifyLevel {
  return LEVEL[String(status)] ?? 'silent'
}

/** `noticeIdentity` 只读的任务行字段（台账 Task 结构上满足）。 */
const NoticeTaskSchema = z.looseObject({
  id: z.unknown().optional(),
  title: z.unknown().optional(),
  read_only: z.unknown().optional(),
  access: z.unknown().optional(),
})
export type NoticeTask = z.infer<typeof NoticeTaskSchema>

/** 通知条目的公共身份段（zod 真源）。 */
const NoticeIdentitySchema = z.object({
  taskId: z.string().optional(),
  title: z.unknown(),
  displayName: z.unknown(),
  readOnly: z.boolean(),
  access: z.literal('full').nullable(),
})
export type NoticeIdentity = z.infer<typeof NoticeIdentitySchema>

/**
 * 通知条目的公共身份段（各推送点逐字一致）：编号 / 名称 / 只读 / 完整访问。
 *
 * 差异字段（`ref` / `status` / `summary` / `artifacts` / `worktree` / `sender` / `system`）由调用点自己给——
 * 渲染层按「有没有这个键」决定要不要追加引用、产物与交付提示，所以这里**不能**替调用点补键。
 */
export const noticeIdentity = (task: unknown, displayName: unknown): NoticeIdentity => {
  const row = NoticeTaskSchema.catch({}).parse(task)
  return NoticeIdentitySchema.parse({
    taskId: z.string().optional().catch(undefined).parse(row.id),
    title: row.title,
    displayName,
    readOnly: row.read_only === true,
    access: row.access === 'full' ? 'full' : null,
  })
}

/** present 单次调用的产品上限（平台硬上限 8：reports/t0.1-probes.md D6）。 */
const PRESENT_MAX_FILES = 4

/**
 * 完成通知的合并窗口（毫秒）。P2-2 起**固定**：配置键 `mergeWindowMs` 已删除——
 * 5 秒是 UX 阈值（同批任务合并成一条消息），不是需要现场调参的策略。
 */
const NOTIFY_MERGE_WINDOW_MS = 5000

/**
 * 环境变量旁路的毫秒窗口：生产恒为 `fallback`；测试用它**只调窗口、不改语义**。
 * 通知合并窗口、progress 水位、工具失败去重窗口共用这一条口径。
 */
const EnvMsSchema = z.coerce.number().min(0).transform(value => Math.floor(value))
export function envMsOf(value: string | undefined, fallback: number): number {
  return EnvMsSchema.catch(fallback).parse(value)
}

/**
 * 合并窗口的生效值：生产恒为 {@link NOTIFY_MERGE_WINDOW_MS}。
 *
 * 唯一的旁路是环境变量 `DSH_ORCH_NOTIFY_MERGE_MS`（单测/冒烟用）：观察「合并后的一条消息」
 * 不必真等 5 秒。它**只调窗口、不改语义**，也不进插件配置面（配置键已删，不再有用户可调项）。
 */
const notifyMergeWindowMs = (env: NodeJS.ProcessEnv = process.env): number => envMsOf(env.DSH_ORCH_NOTIFY_MERGE_MS, NOTIFY_MERGE_WINDOW_MS)

/**
 * 同任务 progress 的**水位**（毫秒）：窗口内同一任务最多单独送一条，被压住的只留最新一条，
 * 到水位线再补投（trailing edge）——既不会把长任务的每条心跳都变成一次唤醒，也不会漏掉
 * 「任务最后到哪了」。60 秒的依据：一次真实追问的往返通常以分钟计；比它更密的 progress
 * 对协调者没有新信息（同一回合内的多条 progress 本来就在 5 秒合并窗口里并成一条）。
 *
 * 与 `NOTIFY_MERGE_WINDOW_MS` 一样**固定**、不进插件配置面（不是需要现场调参的策略）；
 * 单测/冒烟用环境变量 `DSH_ORCH_PROGRESS_MS` 只调窗口、不改语义。
 */
const NOTIFY_PROGRESS_WATERMARK_MS = 60_000

/** 水位生效值：生产恒为 {@link NOTIFY_PROGRESS_WATERMARK_MS}，只有测试环境变量旁路。 */
const notifyProgressWatermarkMs = (env: NodeJS.ProcessEnv = process.env): number => envMsOf(env.DSH_ORCH_PROGRESS_MS, NOTIFY_PROGRESS_WATERMARK_MS)

/**
 * coalesce（progress）被合并/节流的审计原因。每一条 progress 都会在 `notifications` 里留下**一行**
 * （delivered 或 skipped + 原因）：排查「主会话为什么没收到这条」时不必再靠猜（旧口径 silent 连行都不写）。
 */
const COALESCE_REASON = {
  /** 同任务水位内压住，尾沿补投最新一条。 */
  watermark: 'progress_watermark',
  /** 5 秒合并窗口内同一任务的第二条 progress 覆盖了前一条（同一件事的重复汇报）。 */
  merge: 'progress_merged',
  /** 同任务的 done/blocked 等已在队列里：旧 progress 被取代（同一批里既列「有新进展」又列「完成」是噪音）。 */
  superseded: 'progress_superseded',
}

/** 非交付项的分类文案：告诉模型「为什么这条没进交付候选」。 */
const SKIP_LABEL: Readonly<Record<string, string>> = {
  directory: '目录',
  symlink: '符号链接',
  missing: '不存在',
  relative: '非绝对路径',
  other: '不是普通文件',
}

// present 先 lstat 判 type、再 stat 判存在（dsh-tool-present/src/index.ts:88-93）：
// 只有「存在的普通文件」能交付；目录、符号链接、缺失的路径都会让整次 present 失败。
// 判定在 src/artifact/location.ts 的 deliverableOf：与 read_workspace 的产物判定同一模块，
// 否则「能不能交付」和「能不能读」会各写一份类型表（审计 §2.5 指出的三套口径）。
const classifyPath = artifactKindOf

/** 投递结果的 reason：契约是 `string | null`（脏值归一成 null）。 */
const ReasonField = z.string().nullable().catch(null)

/** 可 then 的值（异步投递通道）。 */
const isThenable = (value: unknown): value is Promise<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function'

/** send 返回 `{skipped:true, reason}` 时的收窄。 */
const SkippedSchema = z.looseObject({ skipped: z.literal(true), reason: z.unknown().optional() })

/** 投递结果的 `delivered` 判定。 */
const DeliveredSchema = z.looseObject({ delivered: z.literal(true) })
const deliveredOf = (outcome: unknown): boolean => DeliveredSchema.safeParse(outcome).success

/**
 * 把 item.artifacts 拆成「可交付的普通文件」与「跳过原因计数」。
 * 按路径去重（同一文件被显式回报和自动收集各报一次时只列一条）。
 */
const ArtifactEntrySchema = z.looseObject({ path: z.unknown().optional(), label: z.unknown().optional() })
const deliverableOf = (item: NotifyItem): { files: DeliverableFile[]; skipped: Map<DeliverableKind, number> } => {
  const artifacts = asArray(item.artifacts).flatMap(value => {
    const parsed = ArtifactEntrySchema.safeParse(value)
    return parsed.success ? [parsed.data] : []
  })
  const files: DeliverableFile[] = []
  const seen = new Set<string>()
  const skipped = new Map<DeliverableKind, number>()
  for (const record of artifacts) {
    const path = typeof record.path === 'string' ? record.path.trim() : ''
    const kind = classifyPath(path)
    if (kind !== 'file') {
      skipped.set(kind, (skipped.get(kind) ?? 0) + 1)
      continue
    }
    if (seen.has(path)) continue
    seen.add(path)
    files.push({ path, label: typeof record.label === 'string' ? record.label.trim() : '' })
  }
  return { files, skipped }
}

const artifactRow = (entry: DeliverableFile): string => `- ${entry.path}${entry.label ? ` — ${entry.label}` : ''}`

const skipLine = (skipped: Map<DeliverableKind, number>): string => {
  const entries = [...skipped.entries()]
  if (entries.length === 0) return ''
  const total = entries.reduce((sum, [, count]) => sum + count, 0)
  const parts = entries.map(([kind, count]) => `${SKIP_LABEL[kind] ?? kind} ${count}`)
  return `另有 ${total} 条产物不能交付（${parts.join('、')}）`
}

// 指令写进通知文案（不是系统提示）：插件不代调 present（它要求 open turn，见 T0.1 探针 ③），
// 只负责把「已 stat 校验过存在、是普通文件」的绝对路径交到协调者手上并说清怎么交付。
export const PRESENT_HINT = '交付：在你自己的回合里调用 present，files 里每项 path 填上面这些绝对路径（它们都是**已登记的产物**；1-4 个最关键的，最多 4 个）；插件已 stat 校验存在且是普通文件，不要另找路径，也不要临时拼别的路径。'

/** `artifactLines` 的渲染选项。 */
export interface ArtifactLinesOptions {
  /** hint=false：多任务合并通知里交付指令只在整条消息末尾写一次。 */
  hint?: boolean
  /** counts=true：首行带总条数 / 可交付条数（task_status 用，通知里保持短语）。 */
  counts?: boolean
}

/**
 * 产物区块的行（通知与 task_status 共用同一份渲染，避免两处清单口径漂移：风险 R17）。
 * 返回不带缩进的行；`[]` 表示没有产物（调用方不要渲染区块）。
 * @param item 含 artifacts / artifactsTruncated 的条目（台账行也满足）
 */
export function artifactLines(item: NotifyItem, { hint = true, counts = false }: ArtifactLinesOptions = {}): string[] {
  const artifacts = asArray(item.artifacts)
  if (artifacts.length === 0) return []
  const { files, skipped } = deliverableOf(item)
  const shown = files.slice(0, PRESENT_MAX_FILES)
  const truncated = z.number().min(0).transform(value => Math.trunc(value)).catch(0).parse(item.artifactsTruncated)
  // 折叠数 = 超上限的候选 + 台账层截断（artifactsTruncated 是根本没进 item.artifacts 的条数）。
  const hidden = files.length - shown.length + truncated
  const lines: string[] = []
  if (shown.length > 0) {
    lines.push(counts ? `产物：共 ${artifacts.length} 条（可交付 ${files.length} 条）` : '产物：')
    lines.push(...shown.map(artifactRow))
  } else {
    lines.push(counts ? `产物：共 ${artifacts.length} 条，没有可直接交付的普通文件` : '产物：没有可直接交付的普通文件')
  }
  if (hidden > 0) lines.push(`另有 ${hidden} 条产物未列出`)
  const skippedText = skipLine(skipped)
  if (skippedText !== '') lines.push(skippedText)
  if (shown.length > 0 && hint) lines.push(PRESENT_HINT)
  return lines
}

/**
 * 产物区块（通知用）：两空格缩进挂在任务行下面。
 * @param item 通知条目（artifacts / artifactsTruncated）
 * @param options hint=false 用于多条任务合并的通知：只在整条消息末尾写一次交付指令。
 */
const artifactBlock = (item: NotifyItem, { hint = true }: { hint?: boolean } = {}): string => {
  const lines = artifactLines(item, { hint })
  return lines.length === 0 ? '' : `\n  ${lines.join('\n  ')}`
}

const hasDeliverable = (item: NotifyItem): boolean => deliverableOf(item).files.length > 0

/**
 * blocked 的 question 里点一下待拍板项数（子会话按 W1 的指引以「待拍板：」开头逐条列）。
 *
 * 这是通知文案的**粗算**，不是文档解析、也不是格式校验：没有「待拍板」标记就返回 0，
 * 普通 blocked 不会被误标；有标记但没有 `- ` 条目也不硬凑数字。
 */
const pendingCountOf = (question: string): number => {
  const index = question.indexOf('待拍板')
  if (index === -1) return 0
  return (question.slice(index).match(/^\s*[-*+]\s+\S/gm) ?? []).length
}

const questionBlock = (item: NotifyItem): string => {
  const question = typeof item.question === 'string' && item.question.trim() !== '' ? item.question.trim() : ''
  const options = asArray(item.options).filter(Boolean)
  if (question === '' && options.length === 0) return ''
  const parts: string[] = []
  if (question !== '') parts.push(`\n  问题：${question}`)
  if (options.length > 0) parts.push(`\n  选项：${options.join(' / ')}`)
  // 拍板流程（版本 A，只改文案）：通知里盯住提问方式，避免协调者把多项合成一个总批准。
  const pending = pendingCountOf(question)
  if (pending > 0) parts.push(`\n  ${PENDING_DECISION_NOTICE(pending)}`)
  return parts.join('')
}

// P9：隔离任务的通知必须写明「产物在检出目录里，合并由你决定」——
// 否则用户会以为文件已经落在自己的工作树（这是本阶段最大的产品级风险，R9/R10）。
const worktreeBlock = (item: NotifyItem): string => {
  const worktree = item.worktree
  if (worktree === null || worktree === undefined) return ''
  const state = worktree.state
  if (worktreeHasCap(state, 'hasCheckout')) {
    const branch = typeof worktree.branch === 'string' && worktree.branch !== '' ? worktree.branch : '未知'
    const path = typeof worktree.path === 'string' && worktree.path !== '' ? worktree.path : '未知'
    return `\n  隔离：产物在分支 ${branch} 的检出目录 ${path}，合并到你当前分支由你决定`
  }
  if (state === 'degraded') return '\n  隔离：未隔离（目标不是 git 仓库，已降级）；产物落在当前工作树'
  if (state === 'failed') return `\n  隔离：创建失败（${String(worktree.error ?? '未知原因')}）`
  return ''
}

// 显示名由 tools 算好放进 item.displayName（重名短后缀也在那里算）；没有就回落 title。
// R3：标题带**任务引用**（tk-xxxxxx）——用户看到「任务「X（tk-7f3a2c）」完成」才能对上 task_list 里的那条；
// displayName 里已经带引用（重名后缀）时不重复追加。没有引用（旧行 / 未生成）就只写名称。
const nameOf = (item: NotifyItem): string => {
  const base = String(item.displayName ?? item.title ?? '').trim() || '任务'
  const ref = typeof item.ref === 'string' ? item.ref.trim() : ''
  const named = ref === '' || base.includes(ref) ? base : `${base}（${ref}）`
  // 权限在通知标题里明确标出来：只读（不会写文件）/ 完整访问（沙箱不拦写，破坏了可能更大）。
  if (item.readOnly === true) return `${named}（只读）`
  if (item.access === 'full') return `${named}（完整访问）`
  return named
}
// progress 是一档独立语义：没有产物、没有交付确认、也没有「等你决定」的问题，只有「还在跑 + 到哪了」。
// 追问后的第一条额外标「回答你的追问」——否则协调者会把它当成又一次心跳，追问等于没问。
const PROGRESS_LABEL = '有新进展'
const PROGRESS_ANSWERED_LABEL = `${PROGRESS_LABEL}（回答你的追问）`
const progressLabel = (item: NotifyItem): string => (item.answeredFollowup === true ? PROGRESS_ANSWERED_LABEL : PROGRESS_LABEL)
const isProgress = (item: NotifyItem): boolean => item.status === 'progress'
// 合并通知里每条任务只列产物；交付指令在整条消息末尾写一次（避免 N 条任务刷 N 遍指令）。
const line = (item: NotifyItem): string => (isProgress(item)
  ? `- ${nameOf(item)}（${progressLabel(item)}）：${String(item.summary)}`
  : `- ${nameOf(item)}：${String(item.summary)}${questionBlock(item)}${worktreeBlock(item)}${artifactBlock(item, { hint: false })}`)
const batchHint = (batch: readonly NotifyItem[]): string => (batch.some(hasDeliverable) ? `\n  ${PRESENT_HINT}` : '')
// progress 的动作指令：告诉协调者这是信号、出口是追问同一子会话（文案本体在 src/copy.ts）。
const progressHint = (batch: readonly NotifyItem[]): string => (batch.some(isProgress) ? `\n  ${PROGRESS_NOTICE_HINT}` : '')

// 两段式终态（delivered）：交付通知必须带动作指令，否则协调者只会转述「完成了」，
// 也会忘了 task_message 追问能复用原会话（用户随后只能新派任务）。
// 默认口径是「保持待确认、别急着关」（0.14.x 起）：关闭要用户明确确认，或等超时。
// 文案本体在 src/copy.ts（DELIVERED_HINT），本文件只负责把它贴进通知。
// 交付确认的动作指令：`task_id` 换成**任务的引用**（tk-xxxxxx），不把裸编号喂给协调者
// （否则它会原样抄进给用户的回复——版本 B《ID 出口网关》的根因）。
const deliveredBlock = (item: NotifyItem): string => item.status === 'delivered'
  ? `\n  交付确认：${DELIVERED_HINT.replace('<任务引用>', String(item.ref ?? ''))}`
  : ''

/** 批量交付确认最多列几个引用：文案要短（客户端/文档预算紧），其余交给 task_list。 */
const DELIVERED_BATCH_REF_MAX = 4

/**
 * 多条 delivered 合并成一条时的交付确认。
 *
 * 原先直接贴 `DELIVERED_HINT`，于是模板占位符 `<任务引用>` 原样漏到用户面前
 * （`task_id: '<任务引用>'` 比空串更糟：看着像参数，实际照抄会被拒）。这里把占位符所在的
 * close 示例整段换成「逐条 close + 真实引用清单」：引用多时只列前几个、其余指向 task_list；
 * 一条引用都拿不到时退回 task_list 指引——任何情况下都不输出未替换的占位符。
 */
const deliveredBatchHint = (batch: readonly NotifyItem[]): string => {
  const delivered = batch.filter(item => item.status === 'delivered')
  if (delivered.length === 0) return ''
  const refs: string[] = []
  for (const item of delivered) {
    const ref = typeof item.ref === 'string' ? item.ref.trim() : ''
    if (ref !== '' && !refs.includes(ref)) refs.push(ref)
  }
  const shown = refs.slice(0, DELIVERED_BATCH_REF_MAX)
  const rest = delivered.length - shown.length
  const targets = shown.length === 0
    ? `${DELIVERY_LINES.closeCall}，task_id 填该任务的引用（用 task_list 查）`
    : `${DELIVERY_LINES.closeCall}，task_id 逐条填对应引用（${shown.join('、')}`
      + `${rest > 0 ? `，其余 ${rest} 条用 task_list 查` : ''}）`
  return `\n  交付确认：${DELIVERED_HINT.replace(DELIVERY_LINES.closeCallWithTaskId, targets)}`
}

// 推进循环（用户反馈「报告后只汇报、不推进」）：done/delivered/blocked/needs_auth 的通知末尾
// 各贴一次动作指令，避免只讲状态、不讲下一步。progress 有自己的追问指令（PROGRESS_NOTICE_HINT），
// 不重复贴；结算异常（failed/cancelled/orphaned）由 L1 推进循环约束，通知只报事实。
// 文案本体在 src/copy.ts（ADVANCE_NOTICE_HINT），与 L1 的「推进循环」段逐字同源。
const ADVANCE_STATUSES: ReadonlySet<string> = new Set(['done', 'delivered', 'blocked', 'needs_auth'])
const advanceHint = (batch: readonly NotifyItem[]): string => (batch.some(item => item.status !== undefined && ADVANCE_STATUSES.has(item.status))
  ? `\n  ${ADVANCE_NOTICE_HINT}`
  : '')

/**
 * 一批（目标已一致）通知的文案：纯函数，只读 `batch`，不碰水位 / 定时器 / 投递。
 * 抽出来是为了把「渲染」和 flushGroup 里的「记水位 → 投递 → 失败撤回」分开。
 */
function renderBatchText(batch: readonly NotifyItem[]): string {
  const label = (status: string): string => DONE_LABEL[status] ?? '完成'
  const labelOfItem = (item: NotifyItem): string => (isProgress(item) ? progressLabel(item) : label(item.status ?? ''))
  // progress 没有产物交付/隔离/问题语义，只报「还在跑 + 到哪了」，别把中间文件写成交付候选。
  const detailOf = (item: NotifyItem): string => (isProgress(item)
    ? ''
    : `${questionBlock(item)}${worktreeBlock(item)}${artifactBlock(item)}${deliveredBlock(item)}`)
  const allDone = batch.every(item => item.status === 'done')
  const allProgress = batch.every(isProgress)
  const allSettled = batch.every(item => item.status === 'done' || item.status === 'delivered')
  const [only] = batch
  if (batch.length === 1 && only !== undefined) {
    return `任务「${nameOf(only)}」${labelOfItem(only)}：${String(only.summary)}${detailOf(only)}${progressHint(batch)}${advanceHint(batch)}`
  }
  return `${batch.length} 个任务${allDone ? '完成' : (allProgress ? PROGRESS_LABEL : (allSettled ? DELIVERY_LINES.state : '状态更新'))}：\n${batch.map(line).join('\n')}${batchHint(batch)}${deliveredBatchHint(batch)}${progressHint(batch)}${advanceHint(batch)}`
}

export function createNotifier({
  send,
  record = () => {},
  mergeWindowMs = notifyMergeWindowMs(),
  progressWatermarkMs = notifyProgressWatermarkMs(),
  // 0.36.0（多协调者，用户拍板决策 1）：单任务通知按 item 决定投给哪个协调者会话；
  // 返回 `undefined` 表示「投主协调者」（index.js 的 send 负责解析）。汇总/系统类通知固定投主协调者。
  targetOf = () => undefined,
  onWarn = () => {},
  onEvent = () => {},
}: CreateNotifierOptions): NotifierHandle {
  // 目标归一：只认非空字符串；targetOf 自身抛错不能让通知丢——按「主协调者」处理。
  const routeOf = (item: NotifyItem): string | undefined => {
    try {
      const value = typeof targetOf === 'function' ? targetOf(item) : undefined
      return typeof value === 'string' && value !== '' ? value : undefined
    } catch {
      return undefined
    }
  }
  let buffer: NotifyItem[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  // 同任务 progress 水位（进程内）：taskId → 最近一次尝试投递的时刻。
  // 不落库是有意的——进程重启后第一条 progress 会立刻送，正是重启后最需要的那条状态。
  const progressWatermark = new Map<string | undefined, number>()
  // 水位内被压住的 progress：taskId → { item, deadline }；只留最新一条，到点补投。
  const progressPending = new Map<string | undefined, { item: NotifyItem; deadline: number }>()
  let progressTimer: ReturnType<typeof setTimeout> | null = null

  const emit = (event: string, item: NotifyItem, detail: Record<string, unknown> = {}): void => {
    try {
      onEvent(event, NotifyEventSchema.parse({
        taskId: item.taskId,
        sessionId: item.sender?.id,
        detail: { level: levelOf(item.status), ...detail },
      }))
    } catch { /* 日志事件不能打断通知 */ }
  }

  const recordOne = (item: NotifyItem, status: string, mergedInto: unknown = null, reason: string | null = null): unknown => {
    try {
      return record(NotifyRecordEntrySchema.parse({
        taskId: item.taskId,
        level: levelOf(item.status),
        status,
        deliveredAt: status === 'delivered' ? Date.now() : null,
        mergedInto,
        reason,
      }))
    } catch (error) {
      onWarn(`通知记录失败：${errorMessage(error)}`)
      return undefined
    }
  }

  const recordDelivered = (items: readonly NotifyItem[]): void => {
    let firstId: unknown
    for (const item of items) {
      const id = recordOne(item, 'delivered', firstId ?? null)
      emit('notify.delivered', item, { mergedInto: firstId ?? null, notificationId: id })
      if (firstId === undefined) firstId = id
    }
  }
  const recordSkipped = (items: readonly NotifyItem[], reason: string | null = null): void => {
    for (const item of items) {
      recordOne(item, 'skipped', null, reason)
      emit('notify.skipped', item, { reason })
    }
  }
  // coalesce 的审计：压住/覆盖也是**一次明确的决定**，必须留一行（旧口径 silent 连行都不写，
  // 「主会话为什么没收到」只能靠猜）。status 用 skipped + reason 区分原因。
  const recordCoalesced = (item: NotifyItem, reason: string): void => {
    recordOne(item, 'skipped', null, reason)
    emit('notify.coalesced', item, { reason })
  }
  const recordFailed = (items: readonly NotifyItem[], error: unknown): void => {
    const reason = errorMessage(error)
    for (const item of items) {
      recordOne(item, 'failed', null, reason)
      emit('notify.failed', item, { reason })
    }
    onWarn(`通知投递失败：${reason}`)
  }

  // send 可以是同步注入（index.js 直接 steer 协调者），也可以是异步通道（测试/其他实现）。
  // 返回投递结果（同步 send 同步返回，异步 send 返回 Promise），汇总上报靠它决定要不要保留待发。
  // 第三个参数 target 是协调者会话 id（0.36.0）；`undefined` = 主协调者。
  const deliver = (text: string, items: NotifyItem[], target: string | undefined): unknown => {
    // send 的返回值（同步 / 异步同一口径）：false 与 `{skipped, reason}` 算未送达，其余算已送达。
    const settle = (value: unknown): { delivered: boolean; reason?: string | null } => {
      if (value === false) { recordSkipped(items); return { delivered: false, reason: null } }
      const skipped = SkippedSchema.safeParse(value)
      if (!skipped.success) { recordDelivered(items); return { delivered: true } }
      const reason = ReasonField.parse(skipped.data.reason)
      recordSkipped(items, reason)
      return { delivered: false, reason }
    }
    let result: unknown
    try {
      result = send(text, items, target)
    } catch (error) {
      const reason = errorMessage(error)
      recordFailed(items, error)
      return { delivered: false, reason }
    }
    if (isThenable(result)) {
      // 回调里的落库/告警也可能抛错；这里兜底，避免 `void deliver(...)` 变成未处理拒绝。
      return result.then(
        value => settle(value),
        error => {
          recordFailed(items, error)
          return { delivered: false, reason: errorMessage(error) }
        },
      ).catch(error => {
        try { onWarn(`通知收尾失败：${errorMessage(error)}`) } catch { /* 告警失败也不能外溢 */ }
        return { delivered: false, reason: errorMessage(error) }
      })
    }
    return settle(result)
  }

  // —— coalesce（progress）的小状态机：buffer（5 秒合并窗口） + progressPending（水位尾沿） ——

  /** 进合并窗口；同任务窗口内的第二条 progress 覆盖前一条（只留最新摘要），被覆盖的留审计行。 */
  const bufferize = (item: NotifyItem): void => {
    if (!isProgress(item)) {
      // 终态/等待类回报到了，同一任务积压的 progress 已过时：别再尾沿补投一条旧状态；
      // 已在合并窗口里的旧 progress 也撤掉，避免同一条消息里同任务既「有新进展」又「完成」。
      progressPending.delete(item.taskId)
      // 倒序下标恒在 [0, buffer.length)，可自证存在。
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        const entry = buffer[index]!
        if (entry.taskId === item.taskId && isProgress(entry)) {
          recordCoalesced(entry, COALESCE_REASON.superseded)
          buffer.splice(index, 1)
        }
      }
    }
    const existing = isProgress(item)
      ? buffer.findIndex(entry => entry.taskId === item.taskId && isProgress(entry))
      : -1
    if (existing === -1) {
      buffer.push(item)
    } else {
      // findIndex 命中的下标必然有元素。
      recordCoalesced(buffer[existing]!, COALESCE_REASON.merge)
      buffer[existing] = item
    }
    if (timer === null) timer = setTimeout(() => { void flush() }, mergeWindowMs)
  }

  const nextProgressDeadline = (): number => {
    let min = Infinity
    for (const entry of progressPending.values()) min = Math.min(min, entry.deadline)
    return min
  }

  const scheduleProgressRelease = (): void => {
    if (progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null }
    const deadline = nextProgressDeadline()
    if (!Number.isFinite(deadline)) return
    progressTimer = setTimeout(() => {
      progressTimer = null
      if (releasePendingProgress() > 0) void flush()
      scheduleProgressRelease()
    }, Math.max(0, deadline - Date.now()) + 1)
    // 不 unref 的话，一条等 60 秒的 progress 水位会把进程（以及测试进程）挂住：
    // 水位只是节流手段，不是「有活儿没干完」的信号——进程该退出时就退出，积压由 drain/flushNow 兜。
    progressTimer.unref?.()
  }

  /** 把到点的（或 `force` 时全部）待发 progress 放进合并窗口；返回释放条数。 */
  const releasePendingProgress = ({ force = false }: { force?: boolean } = {}): number => {
    const now = Date.now()
    let released = 0
    for (const [taskId, entry] of [...progressPending]) {
      if (!force && entry.deadline > now) continue
      progressPending.delete(taskId)
      bufferize(entry.item)
      released += 1
    }
    return released
  }

  /**
   * progress 的三条出路（顺序即优先级）：
   * 1. 追问必达：台账 `report_expected_at` 置位后的第一条回报（协调者刚追问/续跑过）→ 立刻送，
   *    不看水位、不等合并窗口。这一条是「追问石沉大海」的正面解答。
   * 2. 首条 / 已过水位 → 进 5 秒合并窗口（同批任务的 progress 并成一条）。
   * 3. 水位内 → 只留最新一条，到水位线补投；被压住的这一条写 `skipped + progress_watermark`。
   */
  const pushCoalesced = (item: NotifyItem): void => {
    const now = Date.now()
    const last = progressWatermark.get(item.taskId)
    // 1) 追问必达：追问的答案比水位重要，已经把积压的旧 progress 覆盖掉，还应该立刻送。
    if (item.answeredFollowup === true) {
      progressPending.delete(item.taskId)
      bufferize(item)
      if (timer !== null) { clearTimeout(timer); timer = null }
      void flush()
      return
    }
    // 2) 首条 / 已过水位 → 进 5 秒合并窗口。
    if (last === undefined || now - last >= progressWatermarkMs) {
      bufferize(item)
      return
    }
    // 3) 水位内 → 只留最新一条，到水位线补投。
    progressPending.set(item.taskId, { item, deadline: last + progressWatermarkMs })
    recordCoalesced(item, COALESCE_REASON.watermark)
    scheduleProgressRelease()
  }

  /** 投一批（目标已一致）：渲染文案 → 记水位 → 投递 → 失败撤回。 */
  const flushGroup = (batch: NotifyItem[]): unknown => {
    const text = renderBatchText(batch)
    // 水位按「尝试投递时刻」先记：异步 send 期间到达的同任务 progress 不该再单独送一条。
    // 投递没成功（skipped/failed）就撤回——否则一次「主会话没打开」会把接下来的 progress 也压住。
    const startedAt = Date.now()
    const progressItems = batch.filter(isProgress)
    if (progressItems.length > 0) {
      for (const item of progressItems) progressWatermark.set(item.taskId, startedAt)
    }
    const settleWatermark = (outcome: unknown): unknown => {
      if (deliveredOf(outcome)) return outcome
      for (const item of progressItems) {
        if (progressWatermark.get(item.taskId) === startedAt) progressWatermark.delete(item.taskId)
      }
      return outcome
    }
    // flush 已挡掉空批次，组内至少一条：首条用于取投递目标。
    const result = deliver(text, batch, routeOf(batch[0]!))
    if (isThenable(result)) return result.then(settleWatermark)
    return settleWatermark(result)
  }

  const flush = (): unknown => {
    // 尾沿补投/卸载路径会先 bufferize 再立刻 flush：这里把刚排上的合并定时器收掉，不留悬空定时器。
    if (timer !== null) clearTimeout(timer)
    timer = null
    const batch = buffer
    buffer = []
    if (batch.length === 0) return undefined
    // 0.36.0：一批里可能混着不同协调者的任务——按目标分组，每组一条渲染、分别投递
    // （合并窗口/水位仍按任务算；单个目标时走原路径，返回形状与旧版完全一致）。
    const groups = new Map<string, NotifyItem[]>()
    for (const item of batch) {
      const key = routeOf(item) ?? ''
      const list = groups.get(key)
      if (list === undefined) groups.set(key, [item])
      else list.push(item)
    }
    if (groups.size <= 1) return flushGroup(batch)
    const outcomes = [...groups.values()].map(group => flushGroup(group))
    const aggregate = (list: readonly unknown[]): { delivered: boolean } => ({ delivered: list.every(deliveredOf) })
    if (outcomes.some(isThenable)) {
      return Promise.all(outcomes).then(aggregate)
    }
    return aggregate(outcomes)
  }

  /** 入口归一：形状非法（非对象）的条目直接丢——它连 status 都没有，按 silent 处理与旧版一致。 */
  const itemOf = (value: unknown): NotifyItem | null => {
    const parsed = NotifyItemSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  }

  return {
    push(value: NotifyItem): void {
      const item = itemOf(value)
      if (item === null) return
      const level = levelOf(item.status)
      if (level === 'silent') return
      if (level === 'interrupt') {
        // 打断级（blocked / needs_auth）：问题必须当场回答 → 文案末尾直接带推进循环的动作指令。
        void deliver(`任务「${nameOf(item)}」需要你：${String(item.summary)}${questionBlock(item)}${worktreeBlock(item)}${artifactBlock(item)}${advanceHint([item])}`, [item], routeOf(item))
        return
      }
      if (level === 'coalesce') {
        pushCoalesced(item)
        return
      }
      bufferize(item)
    },
    /**
     * 汇总通知（启动对账等）：多条任务共用一条文案、只投递一次，notifications 仍按任务逐条落库。
     * 0.36.0：汇总文案默认投**主协调者**；调用方知道任务归属时可传 target（看门狗按协调者分组后分别投）。
     * 返回 { delivered, reason }（异步通道返回 Promise）；调用方据此决定是否保留待发。
     */
    summary(items: NotifyItem[], text: string | null, target?: string): unknown {
      const list = asArray(items).flatMap(value => {
        const item = itemOf(value)
        return item === null ? [] : [item]
      })
      const body = typeof text === 'string' ? text : ''
      if (list.length === 0 || body.trim() === '') return { delivered: false, reason: 'empty' }
      return deliver(body, list, target)
    },
    async drain(): Promise<void> {
      if (timer !== null) clearTimeout(timer)
      if (progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null }
      // 卸载/测试收尾时把水位里压着的 progress 一并送掉：进程都要走了，节流没有意义。
      releasePendingProgress({ force: true })
      await flush()
    },
    /** 卸载用：同步 flush；sync send 时通知与落库都在本调用内完成。 */
    flushNow(): unknown {
      if (timer !== null) clearTimeout(timer)
      if (progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null }
      releasePendingProgress({ force: true })
      return flush()
    },
  }
}

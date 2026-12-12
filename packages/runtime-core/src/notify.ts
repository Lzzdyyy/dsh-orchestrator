// 通知分级：progress 默认送达（同任务合并 + 水位节流；追问后的第一条必达），done 批量合并，
// blocked/needs_auth 立即打断。cancelled/orphaned 来自结算自动上报，按合并窗口提醒。
//
// 结构：条目 / 落库记录 / 事件载荷三处边界由 zod schema 派生类型；渲染是「组装判别联合的分段 →
// 穷尽匹配渲染」的纯函数；`createNotifier` 只做装配（投递、合并窗口、同任务水位、尾沿补投）。
import { z } from 'zod'
import { deliverableOf as artifactKindOf } from './artifact/location.ts'
import type { DeliverableKind } from './artifact/location.ts'
import { ADVANCE_NOTICE_HINT, DELIVERED_HINT, DELIVERY_LINES, PENDING_DECISION_NOTICE, PROGRESS_NOTICE_HINT } from '../../kernel/src/copy.ts'
import { worktreeHasCap } from '../../kernel/src/worktree/facts.ts'
import { assertNever } from '../../kernel/src/result.ts'
import { asArray, errorMessage, nonEmptyString } from '../../kernel/src/util.ts'
import { isThenable } from './shared.ts'

export { DELIVERED_HINT }

/** 通知档位（zod 真源；未登记的状态回落 `silent`）。 */
const LevelSchema = z.enum(['coalesce', 'notify', 'interrupt', 'silent'])
export type NotifyLevel = z.infer<typeof LevelSchema>

/** 通知条目里 worktree 段的只读面。 */
const WorktreeSchema = z.looseObject({ state: z.unknown().optional(), branch: z.unknown().optional(), path: z.unknown().optional(), error: z.unknown().optional() })
export type NotifyWorktree = z.infer<typeof WorktreeSchema>

/** 通知条目的最小结构面（zod 真源；差异字段保持 unknown，由渲染层逐个收窄）。 */
const NotifyItemSchema = z.looseObject({
  taskId: z.string().optional().catch(undefined), title: z.unknown().optional(), displayName: z.unknown().optional(), ref: z.unknown().optional(),
  readOnly: z.unknown().optional(), access: z.unknown().optional(), status: z.string().optional().catch(undefined), summary: z.unknown().optional(),
  question: z.unknown().optional(), options: z.unknown().optional(), artifacts: z.unknown().optional(), artifactsTruncated: z.unknown().optional(),
  worktree: WorktreeSchema.nullable().optional().catch(undefined), sender: z.object({ id: z.union([z.string(), z.number()]).optional() }).optional(),
  system: z.unknown().optional(), answeredFollowup: z.unknown().optional(),
})
export type NotifyItem = z.infer<typeof NotifyItemSchema>

/** 可交付产物的渲染行。 */
export interface DeliverableFile { path: string; label: string }

/** 通知记录的落库形状（wiring 适配到 ledger.addNotification）。 */
const NotifyRecordEntrySchema = z.object({
  taskId: z.string().optional(), level: LevelSchema, status: z.string(), deliveredAt: z.number().nullable(), mergedInto: z.unknown(), reason: z.string().nullable(),
})
export type NotifyRecordEntry = z.infer<typeof NotifyRecordEntrySchema>

/** 通知事件载荷（审计口径：detail 里至少带档位）。 */
const NotifyEventSchema = z.object({
  taskId: z.string().optional(), sessionId: z.union([z.string(), z.number()]).optional(), detail: z.record(z.string(), z.unknown()),
})

/** `createNotifier` 的装配参数。 */
export interface CreateNotifierOptions {
  send: (text: string, items: NotifyItem[], target: string | undefined) => unknown
  record?: (entry: NotifyRecordEntry) => unknown
  mergeWindowMs?: number; progressWatermarkMs?: number; targetOf?: (item: NotifyItem) => unknown
  onWarn?: (message: string) => void; onEvent?: (event: string, fields: Record<string, unknown>) => void
}

/** 通知器对外句柄（队列 / 结算 / 对账 / 看门狗共用）。 */
export interface NotifierHandle {
  push: (item: NotifyItem) => void; summary: (items: NotifyItem[], text: string | null, target?: string) => unknown
  drain: () => Promise<void>; flushNow: () => unknown
}

const LEVEL: Readonly<Record<string, NotifyLevel>> = {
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
  id: z.unknown().optional(), title: z.unknown().optional(), read_only: z.unknown().optional(), access: z.unknown().optional(),
})
export type NoticeTask = z.infer<typeof NoticeTaskSchema>

/** 通知条目的公共身份段（各推送点逐字一致）。 */
export interface NoticeIdentity { taskId?: string; title: unknown; displayName: unknown; readOnly: boolean; access: 'full' | null }

/** 各推送点逐字一致的身份段；差异字段由调用点自己给，渲染层按字段有无决定文案。 */
export const noticeIdentity = (task: unknown, displayName: unknown): NoticeIdentity => {
  const row = NoticeTaskSchema.catch({}).parse(task)
  return { taskId: typeof row.id === 'string' ? row.id : undefined, title: row.title, displayName,
    readOnly: row.read_only === true, access: row.access === 'full' ? 'full' : null }
}

/** present 单次调用的产品上限（平台硬上限 8，本插件收敛成 4）。 */
const PRESENT_MAX_FILES = 4

/** 完成通知的合并窗口（固定 5 秒；环境变量旁路只调窗口、不改语义）。 */
const NOTIFY_MERGE_WINDOW_MS = 5000
const NOTIFY_PROGRESS_WATERMARK_MS = 60_000

const EnvMsSchema = z.coerce.number().min(0).transform(value => Math.floor(value))
export function envMsOf(value: string | undefined, fallback: number): number {
  return EnvMsSchema.catch(fallback).parse(value)
}

/** coalesce 被合并/节流的审计原因（每条 progress 都留一行）。 */
const COALESCE_REASON = {
  watermark: 'progress_watermark',
  merge: 'progress_merged',
  superseded: 'progress_superseded',
}

/** 非交付项的分类文案：告诉模型「为什么这条没进交付候选」。 */
const SKIP_LABEL: Readonly<Record<string, string>> = {
  directory: '目录', symlink: '符号链接', missing: '不存在', relative: '非绝对路径', other: '不是普通文件',
}

const ReasonField = z.string().nullable().catch(null)
const SkippedSchema = z.looseObject({ skipped: z.literal(true), reason: z.unknown().optional() })
const DeliveredSchema = z.looseObject({ delivered: z.literal(true) })
const deliveredOf = (outcome: unknown): boolean => DeliveredSchema.safeParse(outcome).success

/** 把 item.artifacts 拆成「可交付的普通文件」与「跳过原因计数」，文件按路径去重。 */
const ArtifactEntrySchema = z.looseObject({ path: z.unknown().optional(), label: z.unknown().optional() })
const deliverableOf = (item: NotifyItem): { files: DeliverableFile[]; skipped: Map<DeliverableKind, number> } => {
  const files: DeliverableFile[] = []; const seen = new Set<string>(); const skipped = new Map<DeliverableKind, number>()
  for (const record of asArray(item.artifacts).flatMap(value => (ArtifactEntrySchema.safeParse(value).success ? [ArtifactEntrySchema.parse(value)] : []))) {
    const path = typeof record.path === 'string' ? record.path.trim() : ''; const kind = artifactKindOf(path)
    if (kind !== 'file') { skipped.set(kind, (skipped.get(kind) ?? 0) + 1); continue }
    if (seen.has(path)) continue
    seen.add(path); files.push({ path, label: typeof record.label === 'string' ? record.label.trim() : '' })
  }
  return { files, skipped }
}

const skipLine = (skipped: Map<DeliverableKind, number>): string => {
  const entries = [...skipped.entries()]
  if (entries.length === 0) return ''
  const total = entries.reduce((sum, [, count]) => sum + count, 0)
  const parts = entries.map(([kind, count]) => `${SKIP_LABEL[kind] ?? kind} ${count}`)
  return `另有 ${total} 条产物不能交付（${parts.join('、')}）`
}

export const PRESENT_HINT = '交付：在你自己的回合里调用 present，files 里每项 path 填上面这些绝对路径（它们都是**已登记的产物**；1-4 个最关键的，最多 4 个）；插件已 stat 校验存在且是普通文件，不要另找路径，也不要临时拼别的路径。'

/** `artifactLines` 的渲染选项：hint=false 用于合并通知（指令只在末尾写一次），counts=true 用于 task_status。 */
export interface ArtifactLinesOptions { hint?: boolean; counts?: boolean }

/** 产物区块的行（通知与 task_status 共用同一份渲染，避免两处清单口径漂移）。 */
export function artifactLines(item: NotifyItem, { hint = true, counts = false }: ArtifactLinesOptions = {}): string[] {
  const artifacts = asArray(item.artifacts)
  if (artifacts.length === 0) return []
  const { files, skipped } = deliverableOf(item)
  const shown = files.slice(0, PRESENT_MAX_FILES)
  const truncated = z.number().min(0).transform(value => Math.trunc(value)).catch(0).parse(item.artifactsTruncated)
  const hidden = files.length - shown.length + truncated
  const header = shown.length > 0
    ? (counts ? `产物：共 ${artifacts.length} 条（可交付 ${files.length} 条）` : '产物：')
    : (counts ? `产物：共 ${artifacts.length} 条，没有可直接交付的普通文件` : '产物：没有可直接交付的普通文件')
  const skippedText = skipLine(skipped)
  return [header, ...shown.map(entry => `- ${entry.path}${entry.label ? ` — ${entry.label}` : ''}`),
    ...(hidden > 0 ? [`另有 ${hidden} 条产物未列出`] : []), ...(skippedText === '' ? [] : [skippedText]),
    ...(shown.length > 0 && hint ? [PRESENT_HINT] : [])]
}

const artifactBlock = (item: NotifyItem, { hint = true }: { hint?: boolean } = {}): string => {
  const lines = artifactLines(item, { hint })
  return lines.length === 0 ? '' : `\n  ${lines.join('\n  ')}`
}

/** blocked 的 question 里点一下待拍板项数（粗算，不是文档解析）。 */
const pendingCountOf = (question: string): number => {
  const index = question.indexOf('待拍板')
  if (index === -1) return 0
  return (question.slice(index).match(/^\s*[-*+]\s+\S/gm) ?? []).length
}

const questionBlock = (question: string, options: readonly unknown[]): string => {
  const parts: string[] = []
  if (question !== '') parts.push(`\n  问题：${question}`)
  if (options.length > 0) parts.push(`\n  选项：${options.join(' / ')}`)
  const pending = pendingCountOf(question); if (pending > 0) parts.push(`\n  ${PENDING_DECISION_NOTICE(pending)}`)
  return parts.join('')
}

const worktreeBlock = (worktree: NotifyWorktree): string => {
  const state = worktree.state
  if (worktreeHasCap(state, 'hasCheckout')) {
    const branch = nonEmptyString(worktree.branch) ?? '未知'
    const path = nonEmptyString(worktree.path) ?? '未知'
    return `\n  隔离：产物在分支 ${branch} 的检出目录 ${path}，合并到你当前分支由你决定`
  }
  return state === 'degraded' ? '\n  隔离：未隔离（目标不是 git 仓库，已降级）；产物落在当前工作树'
    : state === 'failed' ? `\n  隔离：创建失败（${String(worktree.error ?? '未知原因')}）` : ''
}

/** 汇总行的名称 + 引用（对账 / 看门狗共用）：label 缺省回落任务名，空名回落「任务」。 */
export const nameRefOf = (task: Record<string, unknown> | undefined, labelFor?: (task: unknown) => string): string => {
  const base = typeof labelFor === 'function' ? labelFor(task) : String(task?.title ?? '').trim() || '任务'
  const ref = typeof task?.ref === 'string' && task.ref !== '' ? `（${task.ref}）` : ''
  return `${base}${ref}`
}

/** 截断后的汇总行 + 「另有 N 个任务未列出」尾行（对账 / 看门狗共用）。 */
export const summaryLinesOf = <T>(entries: readonly T[], max: number, lineOf: (entry: T) => string): string[] => {
  const shown = entries.slice(0, Math.max(0, Math.floor(max)))
  const hidden = entries.length - shown.length
  return [...shown.map(lineOf), ...(hidden > 0 ? [`- 另有 ${hidden} 个任务未列出`] : [])]
}

const nameOf = (item: NotifyItem): string => {
  const base = String(item.displayName ?? item.title ?? '').trim() || '任务'
  const ref = typeof item.ref === 'string' ? item.ref.trim() : ''
  const named = ref === '' || base.includes(ref) ? base : `${base}（${ref}）`
  return item.readOnly === true ? `${named}（只读）` : item.access === 'full' ? `${named}（完整访问）` : named
}

const PROGRESS_LABEL = '有新进展'
const progressLabelOf = (answered: boolean): string => (answered ? `${PROGRESS_LABEL}（回答你的追问）` : PROGRESS_LABEL)
const isProgress = (item: NotifyItem): boolean => item.status === 'progress'

const deliveredBlock = (ref: unknown): string => `\n  交付确认：${DELIVERED_HINT.replace('<任务引用>', String(ref ?? ''))}`

/** 批量交付确认最多列几个引用（其余指向 task_list）。 */
const DELIVERED_BATCH_REF_MAX = 4

const deliveredBatchHint = (batch: readonly NotifyItem[]): string => {
  const delivered = batch.filter(item => item.status === 'delivered')
  if (delivered.length === 0) return ''
  const refs: string[] = []
  for (const item of delivered) {
    const ref = typeof item.ref === 'string' ? item.ref.trim() : ''
    if (ref !== '' && !refs.includes(ref)) refs.push(ref)
  }
  const shown = refs.slice(0, DELIVERED_BATCH_REF_MAX); const rest = delivered.length - shown.length
  const targets = shown.length === 0
    ? `${DELIVERY_LINES.closeCall}，task_id 填该任务的引用（用 task_query 查）`
    : `${DELIVERY_LINES.closeCall}，task_id 逐条填对应引用（${shown.join('、')}${rest > 0 ? `，其余 ${rest} 条用 task_query 查` : ''}）`
  return `\n  交付确认：${DELIVERED_HINT.replace(DELIVERY_LINES.closeCallWithTaskId, targets)}`
}

/** 通知分段的判别联合：载荷各异，渲染由 `renderPart` 穷尽匹配。 */
type NotifyPart =
  | { kind: 'name'; item: NotifyItem } | { kind: 'question'; question: string; options: readonly unknown[] }
  | { kind: 'worktree'; worktree: NotifyWorktree } | { kind: 'artifacts'; item: NotifyItem; hint: boolean }
  | { kind: 'progress'; answered: boolean } | { kind: 'delivered'; ref: unknown } | { kind: 'advance' }

const renderPart = (part: NotifyPart): string => {
  switch (part.kind) {
    case 'name': return nameOf(part.item)
    case 'question': return questionBlock(part.question, part.options)
    case 'worktree': return worktreeBlock(part.worktree)
    case 'artifacts': return artifactBlock(part.item, { hint: part.hint })
    case 'progress': return progressLabelOf(part.answered)
    case 'delivered': return deliveredBlock(part.ref)
    case 'advance': return `\n  ${ADVANCE_NOTICE_HINT}`
    default: return assertNever(part)
  }
}

const joinParts = (parts: readonly NotifyPart[]): string => parts.map(renderPart).join('')

const detailPartsOf = (item: NotifyItem): NotifyPart[] => {
  const question = typeof item.question === 'string' ? item.question.trim() : ''
  const options = asArray(item.options).filter(Boolean); const worktree = item.worktree ?? undefined
  return [...(question !== '' || options.length > 0 ? [{ kind: 'question', question, options } as const] : []),
    ...(worktree === undefined ? [] : [{ kind: 'worktree', worktree } as const]),
    ...(asArray(item.artifacts).length === 0 ? [] : [{ kind: 'artifacts', item, hint: true } as const]),
    ...(item.status === 'delivered' ? [{ kind: 'delivered', ref: item.ref } as const] : [])]
}

const line = (item: NotifyItem): string => {
  const name = joinParts([{ kind: 'name', item }])
  if (isProgress(item)) return `- ${name}（${joinParts([{ kind: 'progress', answered: item.answeredFollowup === true }])}）：${String(item.summary)}`
  const detail = detailPartsOf(item)
    .filter(part => part.kind !== 'delivered')
    .map(part => (part.kind === 'artifacts' ? { ...part, hint: false } : part))
  return `- ${name}：${String(item.summary)}${joinParts(detail)}`
}

const progressHint = (batch: readonly NotifyItem[]): string => (batch.some(isProgress) ? `\n  ${PROGRESS_NOTICE_HINT}` : '')
const ADVANCE_STATUSES: ReadonlySet<string> = new Set(['done', 'delivered', 'blocked', 'needs_auth'])
const advanceHint = (batch: readonly NotifyItem[]): string => (batch.some(item => item.status !== undefined && ADVANCE_STATUSES.has(item.status))
  ? joinParts([{ kind: 'advance' }])
  : '')

/** 一批（目标已一致）通知的文案：纯函数，不碰水位 / 定时器 / 投递。 */
function renderBatchText(batch: readonly NotifyItem[]): string {
  const labelOfItem = (item: NotifyItem): string => (isProgress(item) ? progressLabelOf(item.answeredFollowup === true) : DONE_LABEL[item.status ?? ''] ?? '完成')
  const [only] = batch
  if (batch.length === 1 && only !== undefined) {
    const detail = isProgress(only) ? [] : detailPartsOf(only)
    return `任务「${nameOf(only)}」${labelOfItem(only)}：${String(only.summary)}${joinParts(detail)}${progressHint(batch)}${advanceHint(batch)}`
  }
  const allDone = batch.every(item => item.status === 'done'); const allProgress = batch.every(isProgress)
  const allSettled = batch.every(item => item.status === 'done' || item.status === 'delivered')
  const headline = allDone ? '完成' : (allProgress ? PROGRESS_LABEL : (allSettled ? DELIVERY_LINES.state : '状态更新'))
  const batchHint = batch.some(item => deliverableOf(item).files.length > 0) ? `\n  ${PRESENT_HINT}` : ''
  return `${batch.length} 个任务${headline}：\n${batch.map(line).join('\n')}${batchHint}${deliveredBatchHint(batch)}${progressHint(batch)}${advanceHint(batch)}`
}

/** 落库记录的小 ADT：四种状态共用一次 schema 归一与事件上报。 */
type RecordState =
  | { kind: 'delivered'; items: readonly NotifyItem[] } | { kind: 'skipped'; items: readonly NotifyItem[]; reason: string | null }
  | { kind: 'coalesced'; item: NotifyItem; reason: string } | { kind: 'failed'; items: readonly NotifyItem[]; reason: string }
type Recorder = (state: RecordState) => void

function createRecorder({ record, onEvent, onWarn }: {
  record: (entry: NotifyRecordEntry) => unknown
  onEvent: (event: string, fields: Record<string, unknown>) => void
  onWarn: (message: string) => void
}): Recorder {
  const emit = (event: string, item: NotifyItem, detail: Record<string, unknown> = {}): void => {
    try { onEvent(event, NotifyEventSchema.parse({ taskId: item.taskId, sessionId: item.sender?.id, detail: { level: levelOf(item.status), ...detail } })) } catch { return }
  }
  const recordOne = (item: NotifyItem, status: string, mergedInto: unknown, reason: string | null): unknown => {
    try {
      return record(NotifyRecordEntrySchema.parse({
        taskId: item.taskId, level: levelOf(item.status), status, deliveredAt: status === 'delivered' ? Date.now() : null, mergedInto, reason,
      }))
    } catch (error) { onWarn(`通知记录失败：${errorMessage(error)}`); return undefined }
  }
  const recordSkipped = (items: readonly NotifyItem[], reason: string | null): void => {
    for (const item of items) { recordOne(item, 'skipped', null, reason); emit('notify.skipped', item, { reason }) }
  }
  const recordFailed = (items: readonly NotifyItem[], reason: string): void => {
    for (const item of items) { recordOne(item, 'failed', null, reason); emit('notify.failed', item, { reason }) }
  }
  const recordCoalesced = (item: NotifyItem, reason: string): void => {
    recordOne(item, 'skipped', null, reason); emit('notify.coalesced', item, { reason })
  }
  return (state: RecordState): void => {
    switch (state.kind) {
      case 'delivered': {
        let firstId: unknown
        for (const item of state.items) {
          const id = recordOne(item, 'delivered', firstId ?? null, null)
          emit('notify.delivered', item, { mergedInto: firstId ?? null, notificationId: id })
          if (firstId === undefined) firstId = id
        }
        return
      }
      case 'skipped': recordSkipped(state.items, state.reason); return
      case 'coalesced': recordCoalesced(state.item, state.reason); return
      case 'failed': recordFailed(state.items, state.reason); onWarn(`通知投递失败：${state.reason}`); return
      default: return assertNever(state)
    }
  }
}

type Delivery = (text: string, items: NotifyItem[], target: string | undefined) => unknown

function createDelivery(send: CreateNotifierOptions['send'], record: Recorder, onWarn: (message: string) => void): Delivery {
  const settle = (items: NotifyItem[], value: unknown): { delivered: boolean; reason?: string | null } => {
    if (value === false) { record({ kind: 'skipped', items, reason: null }); return { delivered: false, reason: null } }
    const skipped = SkippedSchema.safeParse(value)
    if (!skipped.success) { record({ kind: 'delivered', items }); return { delivered: true } }
    const reason = ReasonField.parse(skipped.data.reason); record({ kind: 'skipped', items, reason })
    return { delivered: false, reason }
  }
  const failed = (items: NotifyItem[], error: unknown): { delivered: false; reason: string } => {
    const reason = errorMessage(error); record({ kind: 'failed', items, reason }); return { delivered: false, reason }
  }
  return (text, items, target) => {
    let result: unknown
    try { result = send(text, items, target) } catch (error) { return failed(items, error) }
    if (!isThenable(result)) return settle(items, result)
    return result.then(value => settle(items, value), error => failed(items, error)).catch(error => {
      try { onWarn(`通知收尾失败：${errorMessage(error)}`) } catch { return { delivered: false, reason: errorMessage(error) } }
      return { delivered: false, reason: errorMessage(error) }
    })
  }
}

/** 投一批（按目标分组）：渲染 → 记水位 → 投递 → 未送达则撤回水位。 */
function flushBatch(batch: NotifyItem[], deliver: Delivery, routeOf: (item: NotifyItem) => string | undefined, progressWatermark: Map<string | undefined, number>): unknown {
  const startedAt = Date.now(); const progressItems = batch.filter(isProgress)
  for (const item of progressItems) progressWatermark.set(item.taskId, startedAt)
  const settle = (outcome: unknown): unknown => {
    if (!deliveredOf(outcome)) for (const item of progressItems) if (progressWatermark.get(item.taskId) === startedAt) progressWatermark.delete(item.taskId)
    return outcome
  }
  const deliverPart = (items: NotifyItem[]): unknown => {
    const result = deliver(renderBatchText(items), items, routeOf(items[0]!))
    return isThenable(result) ? result.then(settle) : settle(result)
  }
  const groups = new Map<string, NotifyItem[]>()
  for (const item of batch) { const key = routeOf(item) ?? ''; const list = groups.get(key); if (list === undefined) groups.set(key, [item]); else list.push(item) }
  if (groups.size <= 1) return deliverPart(batch)
  const outcomes = [...groups.values()].map(deliverPart)
  return outcomes.some(isThenable) ? Promise.all(outcomes).then(list => ({ delivered: list.every(deliveredOf) })) : { delivered: outcomes.every(deliveredOf) }
}

function createProgressWindow({ mergeWindowMs, progressWatermarkMs, deliver, record, routeOf }: {
  mergeWindowMs: number
  progressWatermarkMs: number
  deliver: Delivery
  record: Recorder
  routeOf: (item: NotifyItem) => string | undefined
}) {
  let buffer: NotifyItem[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  const progressWatermark = new Map<string | undefined, number>()
  const progressPending = new Map<string | undefined, { item: NotifyItem; deadline: number }>()
  let progressTimer: ReturnType<typeof setTimeout> | null = null

  const bufferize = (item: NotifyItem): void => {
    if (!isProgress(item)) {
      progressPending.delete(item.taskId)
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        const entry = buffer[index]!
        if (entry.taskId === item.taskId && isProgress(entry)) { record({ kind: 'coalesced', item: entry, reason: COALESCE_REASON.superseded }); buffer.splice(index, 1) }
      }
    }
    const existing = isProgress(item) ? buffer.findIndex(entry => entry.taskId === item.taskId && isProgress(entry)) : -1
    if (existing === -1) buffer.push(item)
    else { record({ kind: 'coalesced', item: buffer[existing]!, reason: COALESCE_REASON.merge }); buffer[existing] = item }
    if (timer === null) timer = setTimeout(() => { void flush() }, mergeWindowMs)
  }

  const releasePendingProgress = ({ force = false }: { force?: boolean } = {}): number => {
    const now = Date.now(); let released = 0
    for (const [taskId, entry] of [...progressPending]) {
      if (!force && entry.deadline > now) continue
      progressPending.delete(taskId); bufferize(entry.item); released += 1
    }
    return released
  }

  const scheduleProgressRelease = (): void => {
    if (progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null }
    let deadline = Infinity
    for (const entry of progressPending.values()) deadline = Math.min(deadline, entry.deadline)
    if (!Number.isFinite(deadline)) return
    progressTimer = setTimeout(() => { progressTimer = null; if (releasePendingProgress() > 0) void flush(); scheduleProgressRelease() }, Math.max(0, deadline - Date.now()) + 1)
    progressTimer.unref?.()
  }

  const pushCoalesced = (item: NotifyItem): void => {
    const now = Date.now()
    const last = progressWatermark.get(item.taskId)
    if (item.answeredFollowup === true) {
      progressPending.delete(item.taskId); bufferize(item)
      if (timer !== null) { clearTimeout(timer); timer = null }
      void flush(); return
    }
    if (last === undefined || now - last >= progressWatermarkMs) { bufferize(item); return }
    progressPending.set(item.taskId, { item, deadline: last + progressWatermarkMs })
    record({ kind: 'coalesced', item, reason: COALESCE_REASON.watermark }); scheduleProgressRelease()
  }

  const flush = (): unknown => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    const batch = buffer; buffer = []
    return batch.length === 0 ? undefined : flushBatch(batch, deliver, routeOf, progressWatermark)
  }

  const clearTimers = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    if (progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null }
  }

  const releaseAll = (): unknown => { clearTimers(); releasePendingProgress({ force: true }); return flush() }
  return { bufferize, pushCoalesced, flush, drain: async (): Promise<void> => { await releaseAll() }, flushNow: releaseAll }
}

export function createNotifier({
  send,
  record = () => {},
  mergeWindowMs = envMsOf(process.env.DSH_ORCH_NOTIFY_MERGE_MS, NOTIFY_MERGE_WINDOW_MS),
  progressWatermarkMs = envMsOf(process.env.DSH_ORCH_PROGRESS_MS, NOTIFY_PROGRESS_WATERMARK_MS),
  targetOf = () => undefined,
  onWarn = () => {},
  onEvent = () => {},
}: CreateNotifierOptions): NotifierHandle {
  const routeOf = (item: NotifyItem): string | undefined => {
    try { const value = targetOf(item); return nonEmptyString(value) } catch { return undefined }
  }
  const recorder = createRecorder({ record, onEvent, onWarn })
  const deliver = createDelivery(send, recorder, onWarn)
  const window = createProgressWindow({ mergeWindowMs, progressWatermarkMs, deliver, record: recorder, routeOf })

  const itemOf = (value: unknown): NotifyItem | null => (NotifyItemSchema.safeParse(value).data ?? null)

  return {
    push(value: NotifyItem): void {
      const item = itemOf(value); if (item === null) return
      const level = levelOf(item.status)
      if (level === 'silent') return
      if (level === 'interrupt') {
        void deliver(`任务「${joinParts([{ kind: 'name', item }])}」需要你：${String(item.summary)}${joinParts(detailPartsOf(item))}${advanceHint([item])}`, [item], routeOf(item)); return
      }
      if (level === 'coalesce') window.pushCoalesced(item); else window.bufferize(item)
    },
    summary(items: NotifyItem[], text: string | null, target?: string): unknown {
      const list = asArray(items).flatMap(value => { const item = itemOf(value); return item === null ? [] : [item] })
      const body = typeof text === 'string' ? text : ''
      return list.length === 0 || body.trim() === '' ? { delivered: false, reason: 'empty' } : deliver(body, list, target)
    },
    drain: window.drain,
    flushNow: window.flushNow,
  }
}

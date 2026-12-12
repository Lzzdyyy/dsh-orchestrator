// `memory_note`：记忆写入/遗忘的唯一入口（协调者写任意项目与全局偏好；子会话只写自己任务目录的项目记忆）。
//
// 边界用 zod 判别联合（remember / forget）与写域 ADT（coordinator / worker）收窄；
// 两个写域各自一个纯函数，回执与审计日志共用一套。

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { findTaskBySession } from '../../../runtime-core/src/ledger.ts'
import type { Task } from '../../../runtime-core/src/ledger.ts'
import { DEFAULT_STATE_TTL_DAYS, GLOBAL_PROJECT, LESSON_KIND, MAX_FACT_CHARS, MAX_WORKER_MEMORIES_PER_TASK, MEMORY_SOURCE_WORKER, countWorkerMemories, distillText, forgetMemory, memoryLineLabel, projectKeyOf, remember } from '../../../runtime-core/src/memory.ts'
import type { MemoryWriteResult } from '../../../runtime-core/src/memory.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { findCorrectionTarget, findSimilarPreference, loadPreferences, preferenceSavedHint, setPreferenceEnabled, upsertPreference } from '../../../runtime-agents/src/preferences.ts'
import type { PreferenceEntry } from '../../../runtime-agents/src/preferences.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolExecContext, ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'
import { short } from '../../../surfaces-core/src/shared.ts'

const RememberCommand = z.object({
  action: z.literal('remember'), text: z.string(), project: z.string().optional(),
  kind: z.enum(['note', 'decision', 'preference', 'lesson']).optional(),
})
const ForgetCommand = z.object({
  action: z.literal('forget'), id: z.string().min(1), reason: z.string().optional(), hard: z.boolean().optional(), confirm: z.boolean().optional(),
})
const MemoryCommand = z.discriminatedUnion('action', [RememberCommand, ForgetCommand])
type MemoryCommand = z.infer<typeof MemoryCommand>
type RememberCommand = Extract<MemoryCommand, { action: 'remember' }>
type ForgetCommand = Extract<MemoryCommand, { action: 'forget' }>

/** 写域 ADT：协调者可写任意项目与全局偏好；子会话只写自己任务目录的项目记忆。 */
type MemoryScope = { role: 'coordinator'; callerId: string } | { role: 'worker'; callerId: string; task: Task; projectKey: string }

type ScopeResult = { ok: true; scope: MemoryScope } | { ok: false; message: string }

const WORKER_MEMORY_FALLBACK = '替代做法：把结论写进 task_report 的 summary（协调者会看到并决定是否沉淀），'
  + '也可以让协调者用 memory_note 记（协调者可写全局偏好或指定项目）。'

const preferenceOf = (value: unknown): PreferenceEntry | undefined => (
  value !== null && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string'
    ? value as PreferenceEntry
    : undefined
)

/** 已写入条目的回执上下文：where 是项目/全局标签，worker 额外带配额进度。 */
interface ReceiptContext { where: string; worker?: { used: number } }

/** 取代旧条的追加句（只在真的取代时出现）。 */
function supersededNote(saved: MemoryWriteResult): string {
  const superseded = (saved.outcome === 'written' || saved.outcome === 'revived'
    || saved.outcome === 'renewed') ? saved.superseded : []
  return superseded.length > 0
    ? `（同时取代 ${superseded.length} 条旧说法：${superseded.join('、')}；可在 context 审计视图查看）`
    : ''
}

/** 协调者与子会话共用的回执（同一结局一句话，避免两套文案漂移）。 */
function receiptOf(saved: MemoryWriteResult, context: ReceiptContext): string {
  const note = supersededNote(saved)
  const quota = context.worker === undefined ? '' : `｜本任务 ${context.worker.used + 1}/${MAX_WORKER_MEMORIES_PER_TASK} 条`
  switch (saved.outcome) {
    case 'empty':
      return '未写入：内容为空，或全是日志/代码/路径，已在蒸馏阶段被丢弃。'
    case 'duplicate':
      return context.worker === undefined
        ? '这条已经记过（active），未重复写入。'
        : '已存在（already）：这条项目记忆已经记过（active），未重复写入。'
    case 'superseded':
      return `未写入：这条说法已被 ${saved.supersededBy ?? '更新的结论'} 取代，保持失效；`
        + '如需重新确认，请写一条新的现状/更正事实。'
    case 'unknown':
      return '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。'
    case 'revived':
      return `已恢复（${context.where}${quota}）：原条已重新生效。${note}`
    case 'renewed':
      return `已续期（${context.where}${quota}）：原条已过期，按当前 TTL 重新生效。${note}`
    case 'written':
      return `已记住（${context.where}${quota}）。${note}`
    default:
      return assertNever(saved)
  }
}

/** 写入审计里与结局相关的公共字段（只有 written/revived/renewed 三态记 state 与取代数）。 */
function writeDetailOf(saved: MemoryWriteResult): { state: boolean, superseded: number, renewed: boolean } | null {
  switch (saved.outcome) {
    case 'written':
    case 'revived':
      return { state: saved.state, superseded: saved.superseded.length, renewed: false }
    case 'renewed':
      return { state: saved.state, superseded: saved.superseded.length, renewed: true }
    case 'empty':
    case 'duplicate':
    case 'superseded':
    case 'unknown':
      return null
    default:
      return assertNever(saved)
  }
}

function logWrite(deps: ToolDeps, saved: MemoryWriteResult, fields: Record<string, unknown>): void {
  const detail = writeDetailOf(saved)
  if (detail === null) return
  deps.log('memory.note', { detail: { ...fields, outcome: saved.outcome, ...detail } })
}

/** 子会话 → 任务的归属解析：优先注入映射，再退回台账 session_id。 */
function taskOfWorker(deps: ToolDeps, agentId: unknown): Task | undefined {
  if (typeof agentId !== 'string' || agentId === '') return undefined
  let mapped: Task | undefined
  try { mapped = typeof deps.taskOfAgent === 'function' ? deps.taskOfAgent(agentId) : undefined } catch { mapped = undefined }
  return mapped ?? findTaskBySession(deps.db, agentId)
}

/** 写域归一：协调者名单成员 → coordinator；否则按任务归属 → worker。 */
function resolveScope(deps: ToolDeps, exec: ToolExecContext | undefined): ScopeResult {
  const ids = deps.coordinatorIds()
  if (ids.length === 0) return { ok: false, message: deps.UNBOUND_HINT }
  const callerId = exec?.agent?.id
  if (typeof callerId === 'string' && ids.includes(callerId)) return { ok: true, scope: { role: 'coordinator', callerId } }
  const task = taskOfWorker(deps, callerId)
  if (task === undefined) {
    deps.log('memory.note.rejected', { agentId: callerId, detail: { reason: 'worker-no-task', tool: 'memory_note', callId: exec?.callId } })
    return {
      ok: false,
      message: `拒绝：找不到你的任务归属（会话 ${callerId ?? '未知'} 不在台账里），写不了项目记忆——项目键必须来自任务的 target_dir。${WORKER_MEMORY_FALLBACK}`,
    }
  }
  const projectKey = typeof task.target_dir === 'string' && task.target_dir.trim() !== ''
    ? projectKeyOf(task.target_dir)
    : undefined
  if (projectKey === undefined) {
    deps.log('memory.note.rejected', { agentId: callerId, detail: { reason: 'worker-no-target', taskId: task.id, callId: exec?.callId } })
    return {
      ok: false,
      message: `拒绝：任务「${taskLabelWithRef(task)}」没有 target 目录，写不了项目记忆（项目键必须来自任务的 target_dir）。${WORKER_MEMORY_FALLBACK}`,
    }
  }
  return { ok: true, scope: { role: 'worker', callerId: callerId ?? '', task, projectKey } }
}

/** 全局偏好：查重 + 近重复拦截 + 更正提示；只写 settings，不进 memories。 */
function rememberPreference(deps: ToolDeps, command: RememberCommand, callerId: string, callId: string | undefined): string {
  const text = distillText(command.text, MAX_FACT_CHARS)
  if (text === '') return '要记的内容不能为空。'
  const current = loadPreferences(deps.db)
  const similar = findSimilarPreference(current, text)
  if (similar.level === 'near') {
    const candidate = preferenceOf(similar.match)
    if (candidate !== undefined) {
        deps.log('memory.note', { agentId: callerId, detail: { projectKey: GLOBAL_PROJECT, kind: 'preference', route: 'preferences', outcome: 'duplicate-candidate', matched: candidate.id, callId } })
      return `未写入（近重复）：已存在 ${candidate.id}「${short(candidate.rule, 30)}」，与这条几乎相同`
        + '（主题词重合 ≥90% 且数字一致）。'
        + `要覆盖它请先 memory_note({ action: 'forget', id: '${candidate.id}' }) 停用旧条，再写新条。`
    }
  }
  const exactMatch = similar.level === 'exact' ? preferenceOf(similar.match) : undefined
  const base: Record<string, unknown> = exactMatch === undefined
    ? { category: 'general', priority: 50, source: 'user' }
    : { ...exactMatch }
  const saved = upsertPreference(deps.db, {
    ...base,
    id: exactMatch === undefined ? `p-${createHash('sha256').update(text).digest('hex').slice(0, 8)}` : exactMatch.id,
    rule: text,
    scope: 'global',
    appliesTo: 'coordinator',
    enabled: true,
    disabledAt: null,
    addedAt: Date.now(),
  })
  deps.log('memory.note', { agentId: callerId, detail: { projectKey: GLOBAL_PROJECT, kind: 'preference', route: 'preferences', count: saved.length, outcome: exactMatch === undefined ? 'written' : 'updated', callId } })
  const correction = preferenceOf(findCorrectionTarget(current.filter(entry => entry.id !== exactMatch?.id), text))
  const correctionNote = correction === undefined ? ''
    : `另：这条带更正词且与 ${correction.id}「${short(correction.rule, 30)}」主题重合，疑似改写/推翻它`
      + `——确认后可 memory_note({ action: 'forget', id: '${correction.id}' }) 停用旧条（本条已写入，不自动取代）。`
  if (exactMatch !== undefined) {
    return `已更新同义条目 ${exactMatch.id}（归一化后与原条相同，不新增条目）：每回合注入协调者提示词，改完下一回合生效。`
      + (correctionNote === '' ? '' : `\n${correctionNote}`)
  }
  return correctionNote === '' ? preferenceSavedHint('全局') : `${preferenceSavedHint('全局')}\n${correctionNote}`
}

/** 协调者写 memories：任意项目/全局，kind 原样（preference 走全局偏好入口）。 */
function rememberAsCoordinator(deps: ToolDeps, command: RememberCommand, scope: Extract<MemoryScope, { role: 'coordinator' }>): string {
  const kindText = command.kind ?? 'note'
  const hint = deps.resolveProjectHint(command.project)
  if (kindText === 'preference' && hint.key === GLOBAL_PROJECT) {
    return rememberPreference(deps, command, scope.callerId, undefined)
  }
  const text = distillText(command.text, MAX_FACT_CHARS)
  if (text === '') return '要记的内容不能为空。'
  const kind = ['note', 'decision', 'preference', LESSON_KIND].includes(kindText) ? kindText : 'note'
  const saved = remember(deps.db, {
    text,
    projectKey: hint.key,
    kind,
    sourceSessionId: scope.callerId,
    stateTtlDays: deps.config?.memoryStateTtlDays ?? DEFAULT_STATE_TTL_DAYS,
  })
  if (saved === undefined) return '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。'
  logWrite(deps, saved, { agentId: scope.callerId, projectKey: hint.key, kind, route: 'memories' })
  const where = hint.title ?? '全局'
  return kind === 'preference' ? receiptOf(saved, { where: `项目：${where}` }) : receiptOf(saved, { where })
}

/** 子会话写项目记忆：归属 → 项目 → kind → 配额全部硬护栏。 */
function rememberAsWorker(deps: ToolDeps, command: RememberCommand, callId: string | undefined, scope: Extract<MemoryScope, { role: 'worker' }>): string {
  if (command.kind === 'preference') {
    deps.log('memory.note.rejected', { agentId: scope.callerId, detail: { reason: 'worker-preference-denied', taskId: scope.task.id, callId } })
    return '拒绝：子会话不能写全局偏好（kind:"preference"）——偏好会每回合注入协调者 policy，只由协调者维护。'
      + `要沉淀的项目约定请用 kind:"note" / "lesson" / "decision"；${WORKER_MEMORY_FALLBACK}`
  }
  if (command.project !== undefined && command.project.trim() !== '') {
    const asked = deps.resolveProjectHint(command.project)
    if (asked.key !== scope.projectKey) {
      deps.log('memory.note.rejected', { agentId: scope.callerId, detail: { reason: 'worker-project-mismatch', taskId: scope.task.id, callId } })
      return `拒绝：子会话只能写自己任务的项目记忆——本任务的项目是 ${scope.projectKey}（task_query 的「工作目录」），收到的是 ${asked.key}。`
        + '不传 project 即写到本项目；要写别的项目/全局请让协调者 memory_note。'
    }
  }
  const used = countWorkerMemories(deps.db, scope.task.id)
  if (used >= MAX_WORKER_MEMORIES_PER_TASK) {
    deps.log('memory.note.rejected', { agentId: scope.callerId, detail: { reason: 'worker-quota-denied', taskId: scope.task.id, callId } })
    return `拒绝：本任务已经写过 ${used} 条项目记忆（单任务上限 ${MAX_WORKER_MEMORIES_PER_TASK} 条）。${WORKER_MEMORY_FALLBACK}`
  }
  const text = distillText(command.text, MAX_FACT_CHARS)
  if (text === '') return '要记的内容不能为空。'
  const kind = command.kind === 'decision' || command.kind === LESSON_KIND ? command.kind : 'note'
  const saved = remember(deps.db, {
    text,
    projectKey: scope.projectKey,
    kind,
    source: MEMORY_SOURCE_WORKER,
    sourceTaskId: scope.task.id,
    sourceSessionId: scope.callerId,
    stateTtlDays: deps.config?.memoryStateTtlDays ?? DEFAULT_STATE_TTL_DAYS,
  })
  if (saved === undefined) return '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。'
  logWrite(deps, saved, { agentId: scope.callerId, projectKey: scope.projectKey, kind, route: 'memories', source: MEMORY_SOURCE_WORKER, taskId: scope.task.id, written: used + 1, cap: MAX_WORKER_MEMORIES_PER_TASK })
  return receiptOf(saved, { where: `项目：${scope.projectKey}`, worker: { used } })
}

/** 遗忘（协调者专用）：默认软删，硬删必须 hard+confirm；偏好只做软停用。 */
function forgetMemoryAction(deps: ToolDeps, command: ForgetCommand, exec: ToolExecContext | undefined): string {
  const ids = deps.coordinatorIds()
  if (ids.length === 0) return deps.UNBOUND_HINT
  const callerId = exec?.agent?.id
  if (typeof callerId !== 'string' || !ids.includes(callerId)) {
    deps.log('memory.forget.rejected', { agentId: callerId ?? null, detail: { reason: 'worker-denied', callId: exec?.callId } })
    return '拒绝：遗忘只对协调者开放（子会话只能写自己任务的项目记忆，不能遗忘/删除记忆）。'
      + '如果这条是任务里写错的，请在 task_report 的 summary 里说明，由协调者处理。'
  }
  const preference = loadPreferences(deps.db).find(entry => entry.id === command.id)
  if (preference !== undefined) {
    if (command.hard === true) {
      return '拒绝硬删除偏好：偏好只做软停用（停用后不注入、条目保留、重写同一句即恢复），不提供物理删除。'
    }
    if (preference.enabled === false) return `这条偏好已经是停用状态，无需重复停用：${preference.id}（重写同一句即恢复注入）`
    const disabled = setPreferenceEnabled(deps.db, preference.id, false)
    if (disabled.ok !== true) return `没能停用偏好（${disabled.reason ?? '未知原因'}）：台账暂时不可用，稍后重试。`
    deps.log('memory.preferences.disabled', {
      agentId: callerId,
      detail: { id: preference.id, source: preference.source, reason: command.reason ?? null, callId: exec?.callId },
    })
    return `已停用偏好（软失效，条目保留；下一回合起不再注入）：${preference.id} ${short(preference.rule, 60)}`
      + '——这是偏好不是记忆，重写同一句即恢复注入。'
  }
  const result = forgetMemory(deps.db, {
    id: command.id,
    reason: command.reason,
    hard: command.hard === true,
    confirm: command.confirm === true,
  })
  switch (result.outcome) {
    case 'missing':
      return result.code === 'invalid-id'
        ? 'id 不合法：应形如 m-xxxxxxxx（在 context({ mode: "history" }) 的每行开头）。'
        : '找不到这条记忆（可能已被硬删除）：用 context({ mode: "history", includeInvalid: true }) 查现存 id。'
    case 'refused':
      return '拒绝硬删除：hard:true 必须同时给 confirm:true。推荐先用软删（只给 id），确认没问题再硬删。'
    case 'failed':
      return `没能完成遗忘（${result.code}）：台账暂时不可用，稍后重试。`
    case 'deleted':
    case 'forgotten': {
      const row = result.row
      const label = `[${memoryLineLabel(row)}] ${short(row.text, 60)}`
      deps.log('memory.forget', {
        agentId: callerId,
        detail: {
          id: row.id, kind: row.kind, projectKey: row.project_key, hard: result.outcome === 'deleted',
          reason: command.reason ?? null, callId: exec?.callId,
        },
      })
      if (result.outcome === 'deleted') return `已硬删除（不可恢复）：${row.id} ${label}`
      if (result.already === true) return `这条已经是失效/已遗忘状态，无需重复遗忘：${row.id} ${label}`
      return `已遗忘（软删，可审计可恢复）：${row.id} ${label}`
    }
    default:
      return assertNever(result)
  }
}

export function createMemoryNoteTool(deps: ToolDeps): ToolDefinition {
  return wrap(
    'memory_note',
    '记忆操作统一入口。action:"remember"（默认）：协调者可写任意项目与全局偏好；任务子会话只能写自己任务 target_dir 的项目记忆（note/lesson/decision，单任务最多 3 条、同 kind+text 幂等）；写 preference 与全局/跨项目记忆会被拒。action:"forget"（协调者专用）：默认软删，hard:true + confirm:true 才物理删。',
    objectSchema({
      action: { type: 'string', enum: ['remember', 'forget'], description: '默认 remember；forget 需要 id，协调者专用' },
      text: str('要记住的内容，一两句话'), project: str('可选：项目绝对路径或工作区名；不传记为全局'),
      kind: { type: 'string', enum: ['note', 'decision', 'preference', 'lesson'], description: '类型，默认 note' },
      id: str('forget：记忆 id 或偏好 id'), reason: str('forget：可选，遗忘原因'),
      hard: { type: 'boolean', description: 'forget：硬删除，默认 false = 软删，必须同时给 confirm:true' }, confirm: { type: 'boolean', description: 'forget：硬删除的二次确认' },
    }),
    async (args, exec) => {
      const rawAction = args.action === undefined || args.action === '' ? 'remember' : args.action
      const parsed = MemoryCommand.safeParse({ ...args, action: rawAction })
      if (!parsed.success) return `memory_note 入参不合法：action 只能是 remember / forget，forget 需要 id。`
      const command = parsed.data
      if (command.action === 'forget') return forgetMemoryAction(deps, command, exec)
      const scopeResult = resolveScope(deps, exec)
      if (!scopeResult.ok) return scopeResult.message
      const scope = scopeResult.scope
      switch (scope.role) {
        case 'coordinator': return rememberAsCoordinator(deps, command, scope)
        case 'worker': return rememberAsWorker(deps, command, exec?.callId, scope)
        default: return assertNever(scope)
      }
    },
  )
}

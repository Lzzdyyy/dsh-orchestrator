// `memory_note`：记忆写入/遗忘的唯一入口（协调者写任意项目与全局偏好；子会话只写自己任务目录的项目记忆）。
//
// 写入权与归属护栏（归属 → 项目 → kind → 去重/上限）在本文件；存储与检索口径在 src/memory.ts。

import { createHash } from 'node:crypto'
import { match } from 'ts-pattern'
import { findTaskBySession } from '../ledger.ts'
import type { Task } from '../ledger.ts'
import { DEFAULT_STATE_TTL_DAYS, GLOBAL_PROJECT, LESSON_KIND, MAX_FACT_CHARS, MAX_WORKER_MEMORIES_PER_TASK, MEMORY_SOURCE_WORKER, countWorkerMemories, distillText, forgetMemory, memoryLineLabel, projectKeyOf, remember } from '../memory.ts'
import type { MemoryWriteResult } from '../memory.ts'
import { assertNever } from '../result.ts'
import { findCorrectionTarget, findSimilarPreference, loadPreferences, preferenceSavedHint, projectPreferenceSavedHint, setPreferenceEnabled, upsertPreference } from '../preferences.ts'
import type { PreferenceEntry } from '../preferences.ts'
import { taskLabelWithRef } from '../task/label.ts'
import { objectSchema, str, wrap } from '../tool-kit.ts'
import type { ToolArgs, ToolExecContext, ToolDefinition } from '../tool-kit.ts'
import type { ToolDeps } from './deps.ts'
import { short } from './shared.ts'

/** 把 `findSimilarPreference` / `findCorrectionTarget` 的对象结果收窄成偏好条目（契约保证是它）。 */
const preferenceOf = (value: unknown): PreferenceEntry | undefined => (
  value !== null && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string'
    ? value as PreferenceEntry
    : undefined
)

/** `remember` 的入参（JS 模块的推断类型漏掉无默认值键，这里显式声明）。 */
interface RememberInput {
  text: unknown
  projectKey?: string
  kind?: string
  source?: string | null
  sourceTaskId?: string | null
  sourceSessionId?: string | null
  stateTtlDays?: number
}

interface ForgetInput {
  id: unknown
  reason?: string
  hard: boolean
  confirm: boolean
}

export function createMemoryNoteTool(deps: ToolDeps): ToolDefinition {
  const { db, config, log, coordinatorIds, UNBOUND_HINT, resolveProjectHint, taskOfAgent } = deps

  // 写记忆的角色口径（2026-11-21，用户方向：子会话执行任务时也读到很多项目背景与已有实践，应该能写项目记忆）：
  //   1. 协调者（主会话）：全局偏好 + 任意项目的 note/lesson/decision——原行为不变；
  //   2. 任务执行者（子会话）：只能写**自己任务 target_dir** 那个项目的 note/lesson/decision，单任务上限
  //      MAX_WORKER_MEMORIES_PER_TASK 条，行上记 `source='worker'` + taskId/sessionId；
  //      全局偏好（`kind:'preference'`）、`global` / 跨项目记忆、日志层一律拒绝，并给可执行替代路径。
  // 能力声明在预设层（worker 预设的 preset-tools 用 `keep` 正向声明 memory_note），这里做归属校验与硬护栏：
  // worker 的 project 只认台账 `tasks.target_dir`，不接受模型随便传（传错就拒，不静默纠正到别的项目）。
  const WORKER_MEMORY_FALLBACK = '替代做法：把结论写进 task_report 的 summary（协调者会看到并决定是否沉淀），'
    + '也可以让协调者用 memory_note 记（协调者可写全局偏好或指定项目）。'
  const rejectWorkerMemory = (exec: ToolExecContext | undefined, reason: string, text: string): string => {
    log('memory.note.rejected', {
      agentId: exec?.agent?.id,
      detail: { reason, tool: 'memory_note', callId: exec?.callId },
    })
    return text
  }
  // 子会话 → 任务的归属解析：优先用 index.js 注入的映射（首回合台账 session_id 可能还没回写），
  // 再退回台账 tasks.session_id（唯一真相）。
  const taskOfWorker = (agentId: unknown): Task | undefined => {
    if (typeof agentId !== 'string' || agentId === '') return undefined
    let mapped: Task | undefined
    try { mapped = typeof taskOfAgent === 'function' ? taskOfAgent(agentId) : undefined } catch { mapped = undefined }
    return mapped ?? findTaskBySession(db, agentId)
  }
  // 遗忘（memory_note 的 action:'forget'）：默认软删，硬删必须 hard+confirm；只对协调者开放。
  // 这是全仓唯一的物理删入口（v2 计划 §1.3 不变量 6），worker 调用一律拒绝并留审计日志。
  const forgetMemoryAction = (args: ToolArgs, exec?: ToolExecContext): string => {
    const callerId = exec?.agent?.id
    const ids = coordinatorIds()
    if (ids.length === 0) return UNBOUND_HINT
    if (typeof callerId !== 'string' || !ids.includes(callerId)) {
      log('memory.forget.rejected', {
        agentId: callerId ?? null,
        detail: { reason: 'worker-denied', callId: exec?.callId },
      })
      return '拒绝：遗忘只对协调者开放（子会话只能写自己任务的项目记忆，不能遗忘/删除记忆）。'
        + '如果这条是任务里写错的，请在 task_report 的 summary 里说明，由协调者处理。'
    }
    // ① 软删可用化（B 方案，评估 §四 ①）：id 命中偏好条目时停用偏好，而不是遗忘记忆。
    // 偏好没有物理删除（可审计性），所以 hard 直接拒绝；恢复靠「重写同一句」（同 id 覆盖 = enabled 回落 true）。
    const preference = loadPreferences(db).find(entry => entry.id === args.id)
    if (preference !== undefined) {
      if (args.hard === true) {
        return '拒绝硬删除偏好：偏好只做软停用（停用后不注入、条目保留、重写同一句即恢复），不提供物理删除。'
      }
      if (preference.enabled === false) {
        return `这条偏好已经是停用状态，无需重复停用：${preference.id}（重写同一句即恢复注入）`
      }
      const disabled = setPreferenceEnabled(db, preference.id, false)
      if (disabled.ok !== true) return `没能停用偏好（${disabled.reason ?? '未知原因'}）：台账暂时不可用，稍后重试。`
      log('memory.preferences.disabled', {
        agentId: callerId,
        detail: {
          id: preference.id,
          source: preference.source,
          reason: args.reason ?? null,
          callId: exec?.callId,
        },
      })
      return `已停用偏好（软失效，条目保留；下一回合起不再注入）：${preference.id} ${short(preference.rule, 60)}`
        + '——这是偏好不是记忆，重写同一句即恢复注入。'
    }
    const result = forgetMemory(db, {
      id: args.id,
      reason: typeof args.reason === 'string' ? args.reason : undefined,
      hard: args.hard === true,
      confirm: args.confirm === true,
    } as ForgetInput)
    switch (result.outcome) {
      case 'missing':
        if (result.code === 'invalid-id') return 'id 不合法：应形如 m-xxxxxxxx（在 context({ mode: "history" }) 的每行开头）。'
        return '找不到这条记忆（可能已被硬删除）：用 context({ mode: "history", includeInvalid: true }) 查现存 id。'
      case 'refused':
        return '拒绝硬删除：hard:true 必须同时给 confirm:true。推荐先用软删（只给 id），确认没问题再硬删。'
      case 'failed':
        return `没能完成遗忘（${result.code}）：台账暂时不可用，稍后重试。`
      case 'deleted':
      case 'forgotten': {
        const row = result.row
        const label = `[${memoryLineLabel(row)}] ${short(row.text, 60)}`
        log('memory.forget', {
          agentId: callerId,
          detail: {
            id: row.id,
            kind: row.kind,
            projectKey: row.project_key,
            hard: result.outcome === 'deleted',
            reason: args.reason ?? null,
            callId: exec?.callId,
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
  return (
    // 记忆写入的**单一路由**（审计 §5.3 待定项 2 的「不双写」）：
    //   全局偏好 → 只写 settings.orchestrator_preferences（每回合注入 L1 协调者 policy，不进 task_detail）；
    //   项目偏好 → 只写 memories（按任务 target 目录匹配后随 task_detail 注入；两条路径都供 context 检索）；
    //   其它 kind → 只写 memories（经验文件指针随 task_detail 给、正文供 context 检索）。
    // 一条事实只落一处，不存在「两份真相」。
    // 写入权（2026-11-21）：协调者可写全局偏好与任意项目；任务子会话可写**自己任务目录**的项目记忆
    // （note/lesson/decision，单任务 ≤3 条、去重、来源留痕），preference 与全局/跨项目记忆仍只属协调者。
    wrap('memory_note', '记忆操作统一入口。默认 action:"remember"：记住一条跨任务有效的决策/经验/偏好。协调者（主会话）可写任意项目与全局偏好；任务子会话只能写自己任务 target_dir 的项目记忆（note/lesson/decision，project 强制为本任务目录、单任务最多 3 条、重复内容幂等；写 preference 与全局/跨项目记忆会被拒并给替代路径）。版本/现状/快照类事实默认 7 天后过期，重新写同一条会按当前 TTL 续期；新状态自动取代同主题旧状态，带「更正/修正/推翻」等标记会取代同 kind 旧事实（旧条只软失效）。空内容/重复 active/已被取代分别回执，不会伪装成已写入。action:"forget"（协调者专用）：默认软删（archived，可审计可恢复），hard:true + confirm:true 才物理删；子会话调用一律拒绝。', objectSchema({
      action: { type: 'string', enum: ['remember', 'forget'], description: '默认 remember；forget 需要 id，协调者专用' },
      text: str('要记住的内容，一两句话'),
      project: str('可选：项目绝对路径或工作区名；不传记为全局'),
      kind: { type: 'string', enum: ['note', 'decision', 'preference', 'lesson'], description: '类型，默认 note' },
      id: str('forget：记忆 id（形如 m-xxxxxxxx；在 context({ mode: "history" }) 的每行开头）'
        + '或偏好 id（p-xxxxxxxx / 出厂种子 id）；偏好是软停用、可恢复，重写同一句即恢复注入'),
      reason: str('forget：可选，遗忘原因（简短，写进审计日志）'),
      hard: { type: 'boolean', description: 'forget：硬删除（物理删除行）；默认 false = 软删，必须同时给 confirm:true' },
      confirm: { type: 'boolean', description: 'forget：硬删除的二次确认' },
    }), async (args, exec) => {
      if (args.action === 'forget') return forgetMemoryAction(args, exec)
      const stateTtlDays = config?.memoryStateTtlDays ?? DEFAULT_STATE_TTL_DAYS
      // 取代回执：只在真的取代了旧条时追加一句，不改变既有「已记住／这条已经记过」文案。
      const supersededNote = (saved: MemoryWriteResult): string => {
        const superseded = match(saved)
          .with({ outcome: 'written' }, { outcome: 'revived' }, { outcome: 'renewed' }, row => row.superseded)
          .with({ outcome: 'duplicate' }, { outcome: 'superseded' }, { outcome: 'empty' }, { outcome: 'unknown' }, () => [])
          .exhaustive()
        return superseded.length > 0
          ? `（同时取代 ${superseded.length} 条旧说法：${superseded.join('、')}；可在 context 审计视图查看）`
          : ''
      }
      const callerId = exec?.agent?.id
      const ids = coordinatorIds()
      if (ids.length === 0) return UNBOUND_HINT
      const kindText = typeof args.kind === 'string' ? args.kind : ''
      // 协调者名单成员：原行为不变（全局偏好走 settings、任意项目走 memories）。0.36.0 起副协调者同样算。
      if (typeof callerId === 'string' && ids.includes(callerId)) {
        // 写入即蒸馏：去代码块/命令日志并按事实层上限截断，避免长日志混进 brief。
        const text = distillText(args.text, MAX_FACT_CHARS)
        if (text === '') return '要记的内容不能为空。'
        const hint = resolveProjectHint(args.project)
        const kind = ['note', 'decision', 'preference', LESSON_KIND].includes(kindText) ? kindText : 'note'
        // 全局偏好走 settings（协调者取向），不进 memories；项目偏好仍是项目约定，走 memories。
        if (kind === 'preference' && hint.key === GLOBAL_PROJECT) {
          // ② 写入查重 + ④ 冲突回执（B 方案，评估 §四）：判重范围是 loadPreferences 全量（含种子与停用条）。
          // 只拦写入、不碰读路径——存量重复不会在读侧静默消失。
          const current = loadPreferences(db)
          const similar = findSimilarPreference(current, text)
          if (similar.level === 'near') {
            const candidate = preferenceOf(similar.match)
            if (candidate !== undefined) {
              log('memory.note', {
                agentId: exec?.agent?.id,
                detail: {
                  projectKey: hint.key, kind, route: 'preferences', outcome: 'duplicate-candidate',
                  matched: candidate.id, callId: exec?.callId,
                },
              })
              return `未写入（近重复）：已存在 ${candidate.id}「${short(candidate.rule, 30)}」，与这条几乎相同`
                + '（主题词重合 ≥90% 且数字一致）。'
                + `要覆盖它请先 memory_note({ action: 'forget', id: '${candidate.id}' }) 停用旧条，再写新条。`
            }
          }
          // L0 命中时保留原条的 id/category/priority/source，只更新规则字面与时间；L1 未命中才新建。
          const exactMatch = similar.level === 'exact' ? preferenceOf(similar.match) : undefined
          const base: Record<string, unknown> = exactMatch === undefined
            ? { category: 'general', priority: 50, source: 'user' }
            : { ...exactMatch }
          const saved = upsertPreference(db, {
            ...base,
            id: exactMatch === undefined ? `p-${createHash('sha256').update(text).digest('hex').slice(0, 8)}` : exactMatch.id,
            rule: text,
            scope: 'global',
            appliesTo: 'coordinator',
            // 重写已有条目 = 重新确认：停用过的条目因此恢复注入（与「重写同一句即恢复」同一口径）。
            enabled: true,
            disabledAt: null,
            addedAt: Date.now(),
          })
          log('memory.note', {
            agentId: exec?.agent?.id,
            detail: {
              projectKey: hint.key, kind, route: 'preferences', count: saved.length,
              outcome: exactMatch === undefined ? 'written' : 'updated', callId: exec?.callId,
            },
          })
          // ④ 只提示不阻断：带更正词、且与另一条既有偏好共享主题词 ≥3。
          const correction = preferenceOf(findCorrectionTarget(current.filter(entry => entry.id !== exactMatch?.id), text))
          const correctionNote = correction === undefined ? ''
            : `另：这条带更正词且与 ${correction.id}「${short(correction.rule, 30)}」主题重合，疑似改写/推翻它`
              + `——确认后可 memory_note({ action: 'forget', id: '${correction.id}' }) 停用旧条（本条已写入，不自动取代）。`
          if (exactMatch !== undefined) {
            return `已更新同义条目 ${exactMatch.id}（归一化后与原条相同，不新增条目）：每回合注入协调者提示词，改完下一回合生效。`
              + (correctionNote === '' ? '' : `\n${correctionNote}`)
          }
          if (correctionNote !== '') return `${preferenceSavedHint(hint.title)}\n${correctionNote}`
          return preferenceSavedHint(hint.title)
        }
        const saved = remember(db, {
          text,
          projectKey: hint.key,
          kind,
          sourceSessionId: exec?.agent?.id,
          stateTtlDays,
        } as RememberInput)
        if (saved === undefined) return '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。'
        const note = supersededNote(saved)
        const writeDetail = match(saved)
          .with({ outcome: 'written' }, { outcome: 'revived' }, row => ({
            state: row.state, superseded: row.superseded.length, renewed: false,
          }))
          .with({ outcome: 'renewed' }, row => ({
            state: row.state, superseded: row.superseded.length, renewed: true,
          }))
          .with(
            { outcome: 'empty' }, { outcome: 'duplicate' }, { outcome: 'superseded' }, { outcome: 'unknown' },
            () => null,
          )
          .exhaustive()
        if (writeDetail !== null) {
          log('memory.note', {
            agentId: exec?.agent?.id,
            detail: {
              projectKey: hint.key, kind, route: 'memories', callId: exec?.callId,
              outcome: saved.outcome, ...writeDetail,
            },
          })
        }
        return match(saved)
          .with({ outcome: 'empty' }, () => '未写入：内容为空，或全是日志/代码/路径，已在蒸馏阶段被丢弃。')
          .with({ outcome: 'duplicate' }, () => '这条已经记过（active），未重复写入。')
          .with({ outcome: 'superseded' }, ({ supersededBy }) =>
            `未写入：这条旧说法已被 ${supersededBy ?? '更新的结论'} 取代，保持失效；`
            + '如需重新确认，请写一条新的现状/更正事实。')
          .with({ outcome: 'unknown' }, () => '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。')
          .with({ outcome: 'revived' }, () => `已恢复（${hint.title ?? '全局'}）：原条已重新生效。${note}`)
          .with({ outcome: 'renewed' }, () => `已续期（${hint.title ?? '全局'}）：原条已过期，按当前 TTL 重新生效。${note}`)
          .with({ outcome: 'written' }, () => kind === 'preference'
            ? `${projectPreferenceSavedHint(hint.title)}${note}`
            : `已记住（${hint.title ?? '全局'}）。${note}`)
          .exhaustive()
      }

      // 子会话：归属 → 项目 → kind → 去重/上限，全部是硬护栏（拒绝时不写库）。
      const workerTask = taskOfWorker(callerId)
      if (workerTask === undefined) {
        return rejectWorkerMemory(exec, 'worker-no-task',
          `拒绝：找不到你的任务归属（会话 ${callerId ?? '未知'} 不在台账里），写不了项目记忆——项目键必须来自任务的 target_dir。${WORKER_MEMORY_FALLBACK}`)
      }
      const taskProjectKey = typeof workerTask.target_dir === 'string' && workerTask.target_dir.trim() !== ''
        ? projectKeyOf(workerTask.target_dir)
        : undefined
      if (taskProjectKey === undefined) {
        return rejectWorkerMemory(exec, 'worker-no-target',
          `拒绝：任务「${taskLabelWithRef(workerTask)}」没有 target 目录，写不了项目记忆（项目键必须来自任务的 target_dir）。${WORKER_MEMORY_FALLBACK}`)
      }
      if (args.kind === 'preference') {
        return rejectWorkerMemory(exec, 'worker-preference-denied',
          '拒绝：子会话不能写全局偏好（kind:"preference"）——偏好会每回合注入协调者 policy，只由协调者维护。'
          + `要沉淀的项目约定请用 kind:"note" / "lesson" / "decision"；${WORKER_MEMORY_FALLBACK}`)
      }
      const text = distillText(args.text, MAX_FACT_CHARS)
      if (text === '') return '要记的内容不能为空。'
      const kind = ['note', 'decision', LESSON_KIND].includes(kindText) ? kindText : 'note'
      // project 只认本任务 target_dir：不传就强制落本项目；传了别的项目（含 global）直接拒绝，不静默串项目。
      if (typeof args.project === 'string' && args.project.trim() !== '') {
        const asked = resolveProjectHint(args.project)
        if (asked.key !== taskProjectKey) {
          return rejectWorkerMemory(exec, 'worker-project-mismatch',
            `拒绝：子会话只能写自己任务的项目记忆——本任务的项目是 ${taskProjectKey}（task_detail 的「工作目录」），收到的是 ${asked.key}。`
            + '不传 project 即写到本项目；要写别的项目/全局请让协调者 memory_note。')
        }
      }
      const used = countWorkerMemories(db, workerTask.id)
      if (used >= MAX_WORKER_MEMORIES_PER_TASK) {
        return rejectWorkerMemory(exec, 'worker-quota-denied',
          `拒绝：本任务已经写过 ${used} 条项目记忆（单任务上限 ${MAX_WORKER_MEMORIES_PER_TASK} 条）。${WORKER_MEMORY_FALLBACK}`)
      }
      const saved = remember(db, {
        text,
        projectKey: taskProjectKey,
        kind,
        source: MEMORY_SOURCE_WORKER,
        sourceTaskId: workerTask.id,
        sourceSessionId: callerId,
        stateTtlDays,
      } as RememberInput)
      if (saved === undefined) return '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。'
      const note = supersededNote(saved)
      const writeDetail = match(saved)
        .with({ outcome: 'written' }, { outcome: 'revived' }, row => ({
          state: row.state, superseded: row.superseded.length, renewed: false,
        }))
        .with({ outcome: 'renewed' }, row => ({
          state: row.state, superseded: row.superseded.length, renewed: true,
        }))
        .with(
          { outcome: 'empty' }, { outcome: 'duplicate' }, { outcome: 'superseded' }, { outcome: 'unknown' },
          () => null,
        )
        .exhaustive()
      if (writeDetail !== null) {
        log('memory.note', {
          agentId: callerId,
          detail: {
            projectKey: taskProjectKey, kind, route: 'memories', source: MEMORY_SOURCE_WORKER,
            taskId: workerTask.id, written: used + 1, cap: MAX_WORKER_MEMORIES_PER_TASK, callId: exec?.callId,
            outcome: saved.outcome, ...writeDetail,
          },
        })
      }
      return match(saved)
        .with({ outcome: 'empty' }, () => '未写入：内容为空，或全是日志/代码/路径，已在蒸馏阶段被丢弃。')
        .with({ outcome: 'duplicate' }, () => '已存在（already）：这条项目记忆已经记过（active），未重复写入。')
        .with({ outcome: 'superseded' }, ({ supersededBy }) =>
          `未写入：这条项目记忆已被 ${supersededBy ?? '更新的结论'} 取代，保持失效；`
          + '如需重新确认，请在 task_report 的 summary 里说明，由协调者处理。')
        .with({ outcome: 'unknown' }, () => '未写入：本轮没能判断是否已存在（台账暂时不可用），请稍后重试。')
        .with({ outcome: 'revived' }, () =>
          `已恢复（项目：${taskProjectKey}｜本任务 ${used + 1}/${MAX_WORKER_MEMORIES_PER_TASK} 条）。${note}`)
        .with({ outcome: 'renewed' }, () => `已续期（项目：${taskProjectKey}）：原条已过期，按当前 TTL 重新生效。${note}`)
        .with({ outcome: 'written' }, () =>
          `已记住（项目：${taskProjectKey}｜本任务 ${used + 1}/${MAX_WORKER_MEMORIES_PER_TASK} 条）。`)
        .exhaustive()
    })
  )
}

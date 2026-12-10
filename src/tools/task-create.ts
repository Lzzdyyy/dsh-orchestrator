// `task_create`：创建子任务（参数面真源在 src/task/create-args.ts，回执装配在 src/task/create-receipt.ts）。
//
// 本文件只留「创建编排 + 写域/检出/队列/并发槽位判定 + 回执拼装」；参数归一与 brief/receipt 文案都不在这里。

import { toolFailure } from '../action-errors.ts'
import { renderBriefForTask } from '../brief.ts'
import { dependencyState, validateDepends } from '../deps.ts'
import { addMessage, createTask, getTask, listTasks, setTaskWorktree, transition } from '../ledger.ts'
import { buildLessonBlock, projectKeyOf } from '../memory.ts'
import { compactMessage } from '../message-body.ts'
import { resolveRoleWorker, routeProblemOf } from '../role-service.ts'
import { normalizeTaskCreate, TASK_CREATE_SCHEMA } from '../task/create-args.ts'
import { briefOf, receiptOf } from '../task/create-receipt.ts'
import { taskLabelWithRef } from '../task/label.ts'
import { TEAM_BOARD_UNAVAILABLE } from '../team-board.ts'
import { wrap, TaskCreatePermissionConflict } from '../tool-kit.ts'
import type { ToolDefinition } from '../tool-kit.ts'
import type { Task, WorktreeSnapshot } from '../ledger.ts'
import { INDEX_TITLE, registeredWorkspaces } from '../workspace/scan.ts'
import { inferWorkspaceTarget } from '../workspace-match.ts'
import { branchChoiceText, decideWorktreeFacts, decideWorktreeIntent, reusableCheckoutCandidates, parseWorktreeRequest, worktreeNoteLines } from '../worktree/request.ts'
import { checkoutPathFor } from '../worktree.ts'
import { decideCreate } from '../write/gate.ts'
import { ISOLATED_WORKTREE_STATES, checkoutRejection, occupiesCheckout, serializedIdsOf } from '../write/guard.ts'
import type { ToolDeps } from './deps.ts'
import type { LinkTeamTaskResult } from '../task/create-args.ts'
import { labelOf } from './shared.ts'

/** `parseWorktreeRequest` 的结果（参数面在 JS 模块，这里只声明工具侧读到的形状）。 */
type ParsedWorktree =
  | { ok: false; error: string }
  | { ok: true; request: { worktree?: boolean; worktreeBase?: string; worktreeBranch?: string; mode: string; cleanup: string; implicit: boolean } }

/** `decideWorktreeIntent` 的结果（四种 action 各带自己的字段）。 */
interface WorktreeIntent {
  action: 'none' | 'reuse' | 'reject' | 'resolve'
  source: string
  hint?: string
  code?: string
  error?: string
  path?: string
  branch?: string
  repoRoot?: string | null
  base?: string
  mode?: string
  reuseTaskId?: string | null
}

/** `decideWorktreeFacts` 的结果（degrade / ask / reject / create）。 */
interface WorktreeDecision {
  action: 'degrade' | 'ask' | 'reject' | 'create'
  source: string
  code?: string
  hint?: string
  error?: string
  n?: number
  candidates?: string[]
  defaultBranch?: string
  base?: string
  branch?: string
}

/** 可复用的已有检出快照。 */
interface ExistingCheckout {
  taskId: string
  path?: string | null
  branch: string
  repoRoot: string | null
}

/** JS 模块（worktree/request）的入参：这些键没有默认值，推断类型会漏掉，工具侧显式声明。 */
interface WorktreeCandidateQuery {
  tasks: Task[]
  groupId: string | null
  dependsOn: string[]
}

interface WorktreeIntentInput {
  request: ParsedWorktree extends { ok: true; request: infer R } ? R : never
  policy: string
  readOnly: boolean
  planFirst: boolean
  existingCheckout?: ExistingCheckout
}

interface WorktreeFactsInput {
  intent: WorktreeIntent
  facts: { isRepo?: boolean; repoRoot?: string }
  baseExists?: boolean
  recentDays: number
}

/** `buildLessonBlock` 的入参（JS 模块同样的键缺失问题）。 */
interface LessonBlockInput {
  stateDir?: string
  projectKey: string
  query: string
  limit: number
}

/** 创建期检索到的记忆（指针或内联块）。 */
interface ExperienceSnapshot {
  path?: string
  inline?: string
  count: number
}

/** 写域重叠（advisory 口径）。 */
interface ScopeConflict {
  task: Task
  scope: string
}

export function createTaskCreateTool(deps: ToolDeps): ToolDefinition {
  const {
    db, config, log, sanitizeFacing, defaultDir, roles, queue, status, coordinatorSession, worktreeService,
    stateDir, workspaces, lessonStateDir, workspaceList, workspaceRoot, requireMain, invalidHint, teamBoard, llm,
  } = deps

  const sameScope = (left: string, right: string): boolean => left === right
    || left.startsWith(`${right}/`)
    || right.startsWith(`${left}/`)
  // 旧的 advisory 口径（sameDirGuard=off 时保持原样）：只报写域重叠，不拦。
  const writeScopeConflicts = (scopes: string[], excludeId?: string): ScopeConflict[] => {
    if (scopes.length === 0) return []
    const conflicts: ScopeConflict[] = []
    for (const task of listTasks(db, { active: true })) {
      if (task.id === excludeId) continue
      const other = Array.isArray(task.write_scopes) ? task.write_scopes : []
      const overlap = scopes.find(scope => other.some(candidate => sameScope(scope, candidate)))
      if (overlap !== undefined) conflicts.push({ task, scope: overlap })
      if (conflicts.length >= 5) break
    }
    return conflicts
  }
  const conflictsText = (conflicts: ScopeConflict[]): string => conflicts.length === 0 ? ''
    : `写域与活跃任务冲突：${conflicts.map(({ task, scope }) => `${taskLabelWithRef(task)}（${scope}）`).join('、')}；建议拆分或串行。`
  // 队列是派发必经之路：装配缺失时与原实现一样直接失败（这里只把类型收窄成必填）。
  const enqueueOrThrow = (taskId: string) => {
    if (queue === undefined) throw new TypeError('queue 不可用')
    return queue.enqueueAndPump(taskId)
  }

  return (
    wrap('task_create', '创建子任务：目标与验收必填；group 也必填（单条任务同样按需求语义命名，不可省略、不会自动生成）；其余执行参数按需。'
      + '\n多任务派发：同一需求拆成多条就 group 归组、writeScopes 标写域；B 的输入是 A 的产物就 dependsOn 建链；'
      + '互不依赖、不复用同一子会话上下文、同写域会撞车就 worktree:true 隔离并行。'
      + '只有需要沿用同一个子会话上下文时才串行（task_message 追问原会话）。', TASK_CREATE_SCHEMA, async (args, exec) => {
      const denied = requireMain(exec)
      if (denied !== undefined) return denied
      const callId = exec?.callId
      const agentId = exec?.agent?.id
      // 入参面（schema + 互斥/枚举/范围/校验/角色/Team 板/目录/依赖 归一）全在 src/task/create-args.ts：
      // 新增一个只做校验的参数只改那里一处，拒绝的审计日志统一在这里写一次。
      const normalized = normalizeTaskCreate(args, {
        // 角色表传运行时视图（index 注入的 volatile 读取器）：保存后无需重启即能查到新角色。
        config: typeof roles === 'function' ? { ...config, roles: roles() } : (config ?? {}),
        log, agentId, callId, sanitizeFacing, defaultDir,
        validateDepends: (values: unknown) => validateDepends(db, values),
        inferTarget: (input: { title: unknown, goal: unknown }) => inferWorkspaceTarget({
          title: typeof input.title === 'string' ? input.title : '',
          goal: typeof input.goal === 'string' ? input.goal : '',
        }, workspaceList()),
        linkTeamTask: teamTaskId => (typeof teamBoard?.link === 'function'
          ? teamBoard.link(exec?.agent, teamTaskId) as LinkTeamTaskResult
          : { ok: false, code: TEAM_BOARD_UNAVAILABLE, reason: '插件没有装配官方 Team 板读取（宿主缺 agentTeams 服务）' }),
      })
      if (normalized.ok !== true) {
        log('task.create.rejected', { agentId, detail: { ...normalized.detail, callId } })
        if (normalized.conflict === true) throw new TaskCreatePermissionConflict(normalized.text)
        return normalized.text
      }
      // 角色默认路由在**创建期**解析并快照（配置后来改不影响存量任务）：
      // 内置角色没钉路由 → 动态继承协调者当前 provider/model（+ 偏好 effort 档位）；
      // 显式传了 task_create.worker 时不解析——brief.worker 在派发期永远优先。
      // 解析出的路由本会话不可派就**早拒**（不建一条注定 failed 的任务）；派发期仍是硬闸门。
      if (normalized.draft.roleEntry !== undefined && args.worker === undefined) {
        const roleWorker = await resolveRoleWorker({
          role: normalized.draft.roleEntry,
          agent: exec?.agent,
          llm: llm?.(),
          signal: exec?.signal,
        })
        if (roleWorker !== undefined) {
          const problem = routeProblemOf(exec?.agent, roleWorker)
          if (problem !== undefined) {
            log('task.create.rejected', {
              agentId,
              detail: { reason: 'role-route', role: normalized.draft.roleEntry.id, code: problem.code, callId },
            })
            return `角色「${normalized.draft.roleEntry.id}」的默认路由本会话不可派：${problem.message}。`
              + '改用本会话可派路由（model_routes），或显式传 task_create.worker。'
          }
          normalized.draft.roleEntry = { ...normalized.draft.roleEntry, worker: roleWorker }
        }
      }
      const {
        readOnly, planFirst, fullAccess, goalRounds, checks,
        teamTask, effectiveTarget, guardTarget,
        title, goal, depends, groupId, writeScopes, priority,
      } = normalized.draft
      const draft = normalized.draft
      const current = status()
      const depState = dependencyState(db, { depends_on: depends.ids })
      const initialStatus = depState.ready ? 'pending' : 'waiting_dep'
      const duplicate = listTasks(db, { active: true })
        .find(task => task.title.trim() === title && task.goal.trim() === goal)
      if (duplicate !== undefined) {
        log('task.create.rejected', {
          agentId,
          detail: { reason: 'duplicate', existingTaskId: duplicate.id, existingStatus: duplicate.status, callId },
        })
        return `已存在任务「${taskLabelWithRef(duplicate)}」（${labelOf(duplicate.status)}），未重复创建。`
      }
      const maxQueue = config?.maxQueue ?? 50
      const queuedCount = queue?.pendingCount?.() ?? 0
      if (queuedCount >= maxQueue) {
        log('task.create.rejected', {
          agentId,
          detail: { reason: 'queue-full', maxQueue, pending: queuedCount, callId },
        })
        return `待派发队列已满（${maxQueue} 个），先 task_message({ action: 'stop' }) 或等队列消化后再派。`
      }
      // P9：worktree 结构化请求（零自然语言解析）。步骤里只碰结构化字段 + 插件给的仓库事实：
      // 「要不要建」由协调者已经判断过；这里只做互斥校验、复用查找、降级、多分支询问与落库。
      const parsedWorktree = parseWorktreeRequest(args) as ParsedWorktree
      if (parsedWorktree.ok === false) {
        log('task.create.rejected', { agentId, detail: { reason: 'worktree-args', message: parsedWorktree.error, callId } })
        return `${parsedWorktree.error}。`
      }
      const wtRequest = parsedWorktree.request
      // P0-2：continue 复用同一份检出也会并发写（git 索引互相踩）。复用前按 worktree_path 判活跃占用：
      // 被活跃任务占着的候选剔掉（dependsOn 祖先不算——新任务会等它们 done 才派发）；
      // 候选全被占着就拒绝并给「dependsOn 串行 / worktreeMode:'new' 新建」两条路。
      // 只读 / 计划阶段与 worktree 互斥（错误优先级由 decideWorktreeIntent 给），先跳过占用预判。
      let existingCheckout: ExistingCheckout | undefined
      if (wtRequest.mode === 'continue' && readOnly !== true && planFirst !== true) {
        const ledgerTasks = listTasks(db)
        const serialized = serializedIdsOf(ledgerTasks, depends.ids)
        const candidates = (reusableCheckoutCandidates as (input: WorktreeCandidateQuery) => Task[])({ tasks: ledgerTasks, groupId, dependsOn: depends.ids })
        const blocked = candidates.filter(task => occupiesCheckout(task) && !serialized.has(task.id))
        const free = candidates.filter(task => !blocked.includes(task))
        if (free.length === 0 && blocked.length > 0) {
          // 上一条分支已保证 blocked 非空。
          const firstBlocked = blocked[0]!
          log('task.create.rejected', {
            agentId,
            detail: {
              reason: 'checkout-busy',
              path: firstBlocked.worktree_path ?? null,
              conflicts: blocked.map(task => task.id),
              callId,
            },
          })
          return checkoutRejection({
            path: firstBlocked.worktree_path,
            conflicts: blocked.map(task => ({ task, path: task.worktree_path })),
          })
        }
        if (free.length > 0) {
          // 上一条分支已保证 free 非空。
          const firstFree = free[0]!
          existingCheckout = {
            taskId: firstFree.id,
            path: firstFree.worktree_path,
            branch: firstFree.worktree_branch ?? '',
            // 源仓库根：复用任务的 target 偏移要靠它换算（检出目录里同一个子目录）。
            repoRoot: firstFree.repo_root ?? null,
          }
        }
      }
      const wtIntent = decideWorktreeIntent({
        request: wtRequest,
        policy: config?.worktreePolicy ?? 'auto',
        readOnly,
        planFirst,
        existingCheckout,
      } as WorktreeIntentInput) as WorktreeIntent
      if (wtIntent.action === 'reject') {
        log('task.create.rejected', { agentId, detail: { reason: wtIntent.code, message: wtIntent.error, callId } })
        return `${wtIntent.error}`
      }
      let worktreeRecord: WorktreeSnapshot | undefined
      let worktreeHint = wtIntent.hint ?? ''
      if (wtIntent.action === 'none') {
        worktreeRecord = { state: 'none', source: wtIntent.source }
      } else if (wtIntent.action === 'reuse') {
        worktreeRecord = {
          path: wtIntent.path,
          branch: wtIntent.branch,
          repoRoot: wtIntent.repoRoot ?? null,
          mode: 'continue',
          source: wtIntent.source,
          state: 'reused',
        }
      } else {
        // resolve：只有「可能真的建树」时才探测 git（普通任务一次 git 都不调）。
        // 没传 target 时探测协调者默认目录（通常是它自己的工作区：是仓库就真的建检出，不是就降级）。
        const probeDir = effectiveTarget ?? defaultDir() ?? stateDir
        const facts = await worktreeService.probeRepo(probeDir)
        let baseExists
        if (facts.isRepo === true && typeof wtIntent.base === 'string' && wtIntent.base.trim() !== '') {
          baseExists = await worktreeService.refExists(facts.repoRoot, wtIntent.base)
        }
        // 协调者传了分支名时提前校验重名（名字必填、由模型按 <type>/<slug> 取；派发时由 git 再兜一次）。
        if (facts.isRepo === true && typeof wtIntent.branch === 'string' && wtIntent.branch.trim() !== '') {
          if (await worktreeService.branchExists(facts.repoRoot, wtIntent.branch)) {
            log('task.create.rejected', { agentId, detail: { reason: 'BRANCH_EXISTS', branch: wtIntent.branch, callId } })
            return `worktreeBranch 已存在：${wtIntent.branch}（插件不自动改名：换名或改用 worktreeMode:"continue" 复用）。`
          }
        }
        const decision = decideWorktreeFacts({
          intent: wtIntent,
          facts,
          baseExists,
          recentDays: config?.worktreeRecentDays ?? 7,
        } as WorktreeFactsInput) as WorktreeDecision
        // #10 多分支：**不落库**、不占并发位，把候选交回协调者去 ask_user_question。
        if (decision.action === 'ask') {
          log('task.create.worktree.needs-branch', {
            agentId,
            detail: { candidates: decision.candidates?.length ?? 0, n: decision.n, callId },
          })
          return branchChoiceText({ decision, title, days: config?.worktreeRecentDays ?? 7 })
        }
        if (decision.action === 'reject') {
          log('task.create.rejected', { agentId, detail: { reason: decision.code, message: decision.error, callId } })
          return `${decision.error}。`
        }
        worktreeHint = decision.hint ?? worktreeHint
        worktreeRecord = decision.action === 'degrade'
          ? { state: 'degraded', source: decision.source }
          : { state: 'requested', source: decision.source, repoRoot: facts.repoRoot, base: decision.base, mode: 'new' }
      }
      // 只读索引任务由模型经正常 task_create 创建；名单来自注册服务，worker 不增加服务权限。
      let workspaceIndexEntries: unknown
      if (title === INDEX_TITLE) {
        if (!readOnly || planFirst || fullAccess) return '工作区与仓库索引必须是普通只读任务，不使用 full 或计划模式。'
        try {
          workspaceIndexEntries = registeredWorkspaces(typeof workspaces === 'function' ? workspaces() : workspaces)
        } catch { return '工作区名单不可用：没有创建扫描任务，请稍后明确重试。' }
      }
      // T1：创建详情是台账里的快照，brief 只负责把子会话引到 task_detail。
      // 经验在创建前算好：完整内容写记忆文件（指针进 brief.experience），写不了文件时存内联块；
      // 两种形态都只进 task_detail，不进 brief 提示词，提示词长度因此与经验条数无关。
      let experience: ExperienceSnapshot | undefined
      if (config?.memoryInject !== false) {
        try {
          const built = buildLessonBlock(db, {
            stateDir: lessonStateDir,
            projectKey: projectKeyOf(effectiveTarget),
            query: `${title} ${goal}`,
            limit: config?.memoryLimit ?? 3,
          } as LessonBlockInput)
          if (built.count > 0) {
            experience = built.mode === 'pointer' && typeof built.path === 'string'
              ? { path: built.path, count: built.count }
              : (built.block === '' ? undefined : { inline: built.block, count: built.count })
          }
        } catch { /* 记忆检索失败不能阻止派任务 */ }
      }
      // brief 快照在 src/task/create-receipt.ts（briefOf）：子会话只能读到它，不能改它。
      const brief = briefOf({ args, draft, experience, workspaceIndexEntries })
      // 同写域并发防护：与活跃未隔离任务的 target 相同/互相包含，或写域重叠 → 按 config.sameDirGuard 处理。
      // 与去重/容量同理，「判定 + createTask」必须是同一个同步段（中间没有 await）：并发调用不会一起通过。
      // 新任务自己要被隔离或只读时不判：前者在独立检出里跑，后者不写文件。
      // 隔离状态列表与 write/guard 共用 ISOLATED_WORKTREE_STATES，不在这里另写一份。
      // 计划任务照常判：计划阶段虽然只读，但批准后会转可写，放过去等于把冲突推迟到批准那一刻。
      // allowConcurrent:true 是唯一的显式放行开关。
      const newTaskIsolated = ISOLATED_WORKTREE_STATES.includes(worktreeRecord?.state ?? '')
      const guard = decideCreate({
        db,
        target: guardTarget,
        scopes: writeScopes,
        dependsOn: depends.ids,
        mode: config?.sameDirGuard,
        allowConcurrent: args.allowConcurrent === true,
        skipChecks: newTaskIsolated || readOnly,
      })
      if (guard.action === 'reject') {
        log('task.create.rejected', {
          agentId,
          detail: {
            reason: guard.targetConflicts.length > 0 ? 'same-dir' : 'write-scope',
            mode: guard.mode,
            targetDir: guardTarget ?? null,
            conflicts: [...guard.targetConflicts, ...guard.scopeConflicts].map(({ task }) => task.id),
            callId,
          },
        })
        return guard.text
      }
      if (guard.note !== '') {
        log('task.create.concurrent-write', {
          agentId,
          detail: {
            mode: guard.mode,
            allowed: args.allowConcurrent === true,
            targetDir: guardTarget ?? null,
            conflicts: [...guard.targetConflicts, ...guard.scopeConflicts].map(({ task }) => task.id),
            callId,
          },
        })
      }
      const task = createTask(db, {
        artifactRoot: workspaceRoot(),
        brief,
        coordinatorSession: agentId ?? coordinatorSession,
        targetDir: effectiveTarget,
        readOnly,
        planFirst,
        goalRounds,
        access: fullAccess ? 'full' : null,
        worktree: worktreeRecord,
        // P2-4（D6）：官方 Team 板关联（可选）；没传就是 null，行为与之前完全一致。
        teamTask,
        dependsOn: depends.ids,
        groupId,
        writeScopes,
        priority,
        status: initialStatus,
      })
      if (task === undefined) throw new Error('任务创建失败：台账未返回任务行')
      // 分支名由协调者传入（`<type>/<slug>`，创建期已校验非空），检出路径仍只按 taskId 派生。
      if (worktreeRecord?.state === 'requested') {
        const branch = wtRequest.worktreeBranch
        const checkout = checkoutPathFor(worktreeRecord.repoRoot, task.id)
        setTaskWorktree(db, task.id, { branch, path: checkout })
        worktreeRecord = { ...worktreeRecord, branch, path: checkout }
      }
      // 阶段 2：原子字段与两个推导事实的插件日志（机器判据读这条，不读子会话自述）。
      log('task.create.mode', {
        taskId: task.id,
        agentId,
        detail: {
          sandbox: draft.sandbox,
          gate: draft.gate,
          writableRoot: draft.writableRoot,
          artifactDir: draft.artifactDir,
          modeSource: draft.modeSource,
          callId,
        },
      })
      log('task.create.created', {
        taskId: task.id,
        agentId,
        sessionId: current.id,
        detail: {
          title,
          callId,
          targetDir: guardTarget ?? null,
          readOnly,
          planFirst,
          access: fullAccess ? 'full' : null,
          dependsOn: depends.ids,
          group: groupId,
          writeScopes,
          priority,
          status: initialStatus,
          worktree: worktreeRecord?.state ?? 'none',
          worktreeSource: worktreeRecord?.source ?? null,
          checks: checks.length,
          goalRounds,
          // P2-4：关联了官方板任务才多这个字段（没关联与旧日志逐字一致）。
          ...(teamTask === null ? {} : { teamTaskId: teamTask.id, teamTaskRevision: teamTask.revision }),
        },
      })
      // P1：简报正文不再进台账（真源 = 子会话第一条 user/message，且可由 renderBriefForTask 确定性重渲染）。
      const briefBody = compactMessage('brief', renderBriefForTask(task))
      addMessage(db, task.id, { kind: 'brief', rendered: briefBody.rendered, meta: briefBody.meta })
      // 并发风险提示：require 档被 allowConcurrent 放行、warn 档照常创建时由 guard 给；
      // off 档退回旧的 advisory 一行（保持历史行为，不静默消失）。
      const conflictNote = guard.note !== ''
        ? guard.note
        : (guard.mode === 'off' ? conflictsText(writeScopeConflicts(writeScopes)) : '')
      const depNames = depends.ids.map(id => {
        const dep = getTask(db, id)
        // 用户面零裸编号：找不到的前置不写 id（写「已不存在」），找到的写名称 + 引用。
        return dep === undefined ? '已不存在的任务' : `「${taskLabelWithRef(dep)}」（${labelOf(dep.status)}）`
      }).join('、')
      const dependencyNote = depends.ids.length === 0 ? '' : `前置任务：${depNames}`
      // 所有协调者都不在线时直接失败：挂进队列只会永远派不出去（副协调者在线时照常可派）。
      if ((current.anyLive ?? current.live) === false) {
        const message = invalidHint() === '' ? '协调者会话已失效' : invalidHint()
        log('task.spawn.failed', { taskId: task.id, agentId, detail: { error: message, callId } })
        transition(db, task.id, 'failed', { error: message })
        throw new Error(message)
      }
      if (initialStatus === 'waiting_dep') {
        const pendingWorktree = worktreeNoteLines({
          state: worktreeRecord?.state ?? 'none',
          branch: worktreeRecord?.branch,
          path: worktreeRecord?.path,
          base: worktreeRecord?.base,
          hint: worktreeHint,
        })
        // 回执补一句「自动晋升、不占回合」：否则协调者看到「等待前置」就会自己盯着等，机制白搭。
        const notes = receiptOf({
          stage: 'waiting',
          draft,
          notes: { dependency: dependencyNote, conflict: conflictNote, worktree: pendingWorktree },
        })
        log('task.dep.waiting', { taskId: task.id, detail: { dependsOn: depends.ids, callId } })
        return `任务「${taskLabelWithRef(task)}」已创建，等待前置任务完成。${notes === '' ? '' : `\n${notes}`}`
      }
      const outcome = await enqueueOrThrow(task.id)
      const resultTask = outcome.task
      // 派发后以台账实际状态为准（created / reused / degraded / failed），不要凭创建期的计划糊弄用户。
      const worktreeLines = worktreeNoteLines({
        state: resultTask?.worktree_state ?? worktreeRecord?.state ?? 'none',
        branch: resultTask?.worktree_branch ?? worktreeRecord?.branch,
        path: resultTask?.worktree_path ?? worktreeRecord?.path,
        base: resultTask?.worktree_base ?? worktreeRecord?.base,
        error: resultTask?.status === 'failed' ? resultTask.error : undefined,
        hint: worktreeHint,
      })
      const notes = receiptOf({
        stage: 'dispatched',
        draft,
        notes: { invalidHint: invalidHint(), conflict: conflictNote, dependency: dependencyNote, worktree: worktreeLines },
      })
      if (resultTask?.status === 'failed') throw new Error(resultTask.error ?? toolFailure('RETRY_FAILED', {}))
      if (resultTask?.status === 'running') {
        return `任务「${taskLabelWithRef(task)}」已派发，子会话 ${resultTask.target}。${notes === '' ? '' : `\n${notes}`}`
      }
      const ahead = Math.max(outcome.position - 1, 0)
      return `任务「${taskLabelWithRef(task)}」已创建，前面还有 ${ahead} 个任务在排队，轮到时自动派发。${notes === '' ? '' : `\n${notes}`}`
    })
  )
}

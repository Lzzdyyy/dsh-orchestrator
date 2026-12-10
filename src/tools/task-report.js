// `task_report`：子任务回报（progress / done / blocked / needs_auth；done 先跑验收再落交付请求）。
//
// 产物归一、阶段收集与交付请求归档在本文件；台账/通知/验收的判定实现分别在 ledger / notify / acceptance。

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { acceptanceFailureText, acceptancePassText, executionDirOf, normalizeChecks, specOf } from '../acceptance.js'
import { collectArtifactStage } from '../artifact/stage.js'
import { ensureArtifactDirectory } from '../artifact/store.js'
import { normalizeFailureRecord } from '../failure-record.js'
import { addMessage, addNotification, setTaskAcceptance, setTaskArtifacts, setTaskLastFailure, touchTask, transition, setTaskQuestion, clearTaskQuestion, recordProgress, clearReportExpected, setPlanState, setTaskDeliveryPending } from '../ledger.js'
import { compactMessage } from '../message-body.js'
import { noticeIdentity } from '../notify.js'
import { isPlanTask, planStateOf } from '../plan-mode.js'
import { renderReportText } from '../session-body.js'
import { decisionOf } from '../task/decisions.js'
import { objectSchema, str, strList, wrap } from '../tool-kit.js'
import { saveWorkspaceIndex } from '../workspace/scan.js'
import { notifyWorktreeOf } from '../worktree/request.js'
import { WAITING_STATUS, labelOf } from './shared.js'

const REPORT_STATUS = ['progress', 'done', 'blocked', 'needs_auth']
const MAX_ARTIFACTS = 20
const MAX_ARTIFACT_LABEL = 160

export function createTaskReportTool(deps) {
  const {
    db, dispatcher, queue, notifier, config, log, findTaskInput, labelFor, sanitizeFacing, workspaceRoot,
    workspaceChanges, sessions, runAcceptance, invalidHint, defaultCwd,
  } = deps

  const baseDirOf = task => {
    if (typeof task?.target_dir === 'string' && task.target_dir !== '') return task.target_dir
    let fallback
    try {
      fallback = typeof defaultCwd === 'function' ? defaultCwd(task) : defaultCwd
    } catch { fallback = undefined }
    return typeof fallback === 'string' && fallback !== '' ? fallback : process.cwd()
  }

  // 产物路径：相对路径按任务目录解析；非法条目静默丢弃；只 stat 存在性，不读文件、不让 report 失败。
  const normalizeArtifacts = (task, input, limit = MAX_ARTIFACTS) => {
    if (!Array.isArray(input)) return { artifacts: [], omitted: 0 }
    const max = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : MAX_ARTIFACTS))
    // 入口先截断，避免为几百条无关键做 resolve/stat。
    const entries = input.slice(0, max)
    const omitted = input.length - entries.length
    const base = baseDirOf(task)
    const out = []
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const raw = typeof entry.path === 'string' ? entry.path.trim() : ''
      if (raw === '') continue
      let absolute
      try {
        absolute = isAbsolute(raw) ? resolve(raw) : (base === undefined ? resolve(raw) : resolve(base, raw))
      } catch {
        continue
      }
      let exists = false
      try {
        const stats = statSync(absolute)
        exists = stats.isFile() || stats.isDirectory()
      } catch { exists = false }
      const label = typeof entry.label === 'string' ? entry.label.trim() : ''
      out.push({ path: absolute, label: label.length > MAX_ARTIFACT_LABEL ? `${label.slice(0, MAX_ARTIFACT_LABEL)}…` : label, exists })
    }
    return { artifacts: out, omitted }
  }

  // done 自动收集：优先用回报方自己的 Session（事件最全）；测试/惰性场景再按 task.session_id 查 sessions 服务。
  const reportSession = (task, exec) => {
    const direct = exec?.agent?.session
    if (direct !== undefined && direct !== null) return direct
    try {
      const service = typeof sessions === 'function' ? sessions() : sessions
      return service?.get?.(task.session_id ?? '')
    } catch {
      return undefined
    }
  }

  return (
    wrap('task_report', '子任务每轮结束必须调用：progress（有进展未完成）、done（完成；配置了 checks 的任务会先在任务目录自动执行验收，未通过则拒绝交付、任务保持进行中）、blocked（卡住等人决定）、needs_auth（需要授权）。协调者据此决定是否打扰用户。', objectSchema({
      task_id: str('任务编号，创建时给过'),
      status: { type: 'string', enum: REPORT_STATUS, description: 'progress / done / blocked / needs_auth' },
      summary: str('一句话说明这轮做了什么；仅需协调者协助执行时，用 blocked + summary，不填 question/options'),
      workspace_index: str('只读工作区与仓库索引任务专用：完整扫描JSON，entries含id/path/status/sampledAt和repoRoot/branch/head/origin/commonDir；仅done且本人可持久化'),
      checkpoint: { type: 'boolean', description: '请求保存一次阶段快照（done 自动保存最终阶段）' },
      changedFiles: strList('补充改动文件清单，相对任务工作目录；非 Git 保存副本，Git 只记引用'),
      question: str('blocked：真正要用户做的决定；普通问题与失败审计分两次回报。多题用「待拍板：」起头，逐行以「- 」加原问句。needs_auth：需正式授权的事项'),
      options: strList('blocked / needs_auth 时可选：给用户的选项，如 ["方案A", "方案B"]'),
      releaseRequest: { type: 'string', enum: ['continue_readonly'], description: 'blocked 时可请求按原只读权限继续；不接受指令，不代授权。' },
      artifacts: {
        type: 'array',
        description: '可选：交付产物列表；path 可相对（按任务目录解析），label 是一句说明',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            // 不能写 required: true：DSH 作者态 schema 会原样进模型 JSON Schema，
            // provider 要求 required 是数组，布尔值直接 400（真机 rc.3 上每个子会话首回合都炸）。
            // path 的必填由 normalizeArtifacts 运行时校验（空 path 丢弃）。
            path: { type: 'string', description: '文件路径，可相对任务目录' },
            label: { type: 'string', description: '一句说明，可空' },
          },
        },
      },
      failure: {
        type: 'object',
        description: '可选：遇到权限/沙箱/锁/环境失败时填写；至少给 tool/code/category/message/exit_code 之一，'
          + '不要放 token、密钥或整段日志。若同轮还要问普通问题，先只传 task_id、status:progress、failure 记审计，再同轮用 blocked + question/options 正式回报。',
        additionalProperties: false,
        properties: {
          tool: { type: 'string', description: '失败的宿主工具名，如 pwsh / write / grep' },
          code: { type: 'string', description: '宿主错误码或命令失败标识，如 COMMAND_PERMISSION_DENIED' },
          category: { type: 'string', description: '分类：git_index_locked（File exists/共享冲突）｜git_index_write_denied（Permission denied/ACL）｜environment' },
          message: { type: 'string', description: '证据首行（会脱敏家目录、截 240 字）' },
          exit_code: { type: 'number', description: '命令退出码；退出码 0 也可能是权限失败' },
          retryable: { type: 'boolean', description: '是否可重试（并发锁 true；ACL/权限拒绝 false）' },
          action: { type: 'string', description: '建议动作：escalate_sandbox / request_approval / inspect_acl_or_sandbox / wait_for_git_writer / fix_environment / report_only' },
        },
      },
    }), async (args, exec) => {
      const found = findTaskInput(args.task_id)
      if (found.ok !== true) return found.message
      const task = found.task
      if (!REPORT_STATUS.includes(args.status)) return `status 只能是 ${REPORT_STATUS.join(' / ')}。`
      if (task.delivery_pending) return '交付请求已记录，回合结束后完成收集；请勿继续修改工作文件。'
      const reporter = exec?.agent
      const reporterId = reporter?.id ?? reporter?.session?.id
      if (reporter !== undefined && task.session_id !== null && task.session_id !== undefined
        && String(reporterId) !== String(task.session_id)) {
        return `回报被拒绝：任务「${labelFor(task)}」属于子会话 ${task.target ?? task.session_id}，当前回报方不是它。`
      }
      const hasFailure = args.failure !== undefined && args.failure !== null
      const settled = task.status === 'delivered' || task.status === 'done'
      const ordinaryBlocked = args.status === 'blocked' && args.releaseRequest === undefined && !isPlanTask(task)
      const hasQuestion = typeof args.question === 'string' && args.question.trim() !== ''
      const hasOptions = Array.isArray(args.options) && args.options.some(item => typeof item === 'string' && item.trim() !== '')
      if (ordinaryBlocked && task.status === 'waiting_user' && task.question_kind === 'question') {
        return '本次回报未记录：已有待回答的普通问题，原题和选项已保留。请等协调者处理后再回报。'
      }
      if (!settled && ordinaryBlocked && hasFailure && (hasQuestion || hasOptions)) {
        return '本次回报未记录，任务状态未变。若确实需要用户决定，请在本轮先只传 task_id、status:"progress"、原 failure 记录失败，'
          + '再传 status:"blocked"、summary 和原 question/options（不带 failure）。若只需协调者协助执行，请重报 blocked + summary + failure，不填 question/options。'
      }
      if (!settled && ordinaryBlocked && hasOptions && !hasQuestion) {
        return '本次回报未记录：给出 options 时请同时填写真正要用户决定的 question。'
      }
      if (hasFailure) {
        const record = normalizeFailureRecord(args.failure)
        if (record === null) {
          return 'failure 结构不可用：至少提供 tool / code / category / message / exit_code 之一'
            + '（不要放整段日志或凭据）；本次回报未记录，任务状态未变。'
        }
        // 只记失败快照，不算本轮回报，不消费待回报标记或触发通知。
        const auditOnly = args.status === 'progress' && args.summary === undefined
        if (auditOnly && Object.keys(args).some(key => !['task_id', 'status', 'failure'].includes(key))) {
          return '本次回报未记录：单独记录失败时只传 task_id、status:"progress"、failure；请保留其他字段用于本轮正式回报。'
        }
        if (auditOnly && task.status !== 'running') return '本次回报未记录：仅进行中的任务可单独记录失败，原议题和审计未变。'
        if (!auditOnly && args.status === 'progress' && decisionOf(task)?.kind === 'question') {
          return '本次回报未记录：已有待回答的普通问题，原题、选项和失败审计已保留。请等协调者处理后再回报。'
        }
        setTaskLastFailure(db, task.id, record)
        if (auditOnly) return '仅记录了失败审计；尚未提交本轮回报。请在本轮继续用 blocked + question/options 提交真正的用户问题（不带 failure）。'
      }
      if (args.workspace_index !== undefined) {
        if (args.status !== 'done' || String(reporterId) !== String(task.session_id) || !reporterId) return '索引回报被拒：仅任务自己的子会话 done 可持久化。'
        try { saveWorkspaceIndex(db, task, args.workspace_index) } catch {
          return '索引未保存、任务未交付：格式或名单不合法；修正后重新回报。'
        }
      }
      if (args.status === 'done' && Array.isArray(task.brief?.workspaceIndexEntries) && args.workspace_index === undefined) {
        return '索引任务必须用 workspace_index 回报完整JSON；尚未交付，请补充回报。'
      }
      // 两段式终态：重复 done 不重跑验收、不重复迁移（保持既有幂等）。
      if (args.status === 'done' && !settled && task.status !== 'running' && !WAITING_STATUS.has(task.status)) return '当前任务不能提交交付请求。'
      const deliveredNow = args.status === 'done' && !settled
      // P2-1 A1：交付前机器验收。命令只来自 brief 快照（协调者写入 task_create），
      // task_report 没有任何命令参数——子会话无法注入/覆盖要跑的东西。
      // 失败 = 拒绝交付：不迁移状态、不登记产物、不发交付通知；只落验收证据 + kind:'acceptance' 消息。
      let acceptanceNotice = ''
      // 校验失败 = 配置坏了：拒绝交付（fail-closed），不静默当成「没配检查」。
      const normalizedChecks = normalizeChecks(task?.brief?.checks ?? task?.acceptance?.spec)
      if (deliveredNow && normalizedChecks.ok !== true) {
        const failure = `验收配置不可解析：${normalizedChecks.error}。未执行检查，拒绝交付（状态不变）；请协调者修正 checks 后重派。`
        addMessage(db, task.id, { kind: 'acceptance', rendered: failure })
        log('task.acceptance.invalid', {
          taskId: task.id,
          detail: { message: normalizedChecks.error, callId: exec?.callId },
        })
        return failure
      }
      const checks = normalizedChecks.ok === true ? normalizedChecks.checks : []
      if (deliveredNow && checks.length > 0) {
        const result = await runAcceptance({ checks, cwd: executionDirOf(task) })
        setTaskAcceptance(db, task.id, {
          spec: specOf(checks),
          ranAt: result.ranAt,
          cwd: result.cwd,
          ok: result.ok,
          total: result.total,
          passed: result.passed,
          skipped: result.skipped,
          failed: result.failed,
          // P0-1：本轮轮次标记。结算侧据此判断证据是否属于本轮（追问/续跑会让 attempts +1，
          // 上一轮通过的记录因此自动失效，自然结束不被上一轮证据洗成交付）。
          attempts: Number.isFinite(task.attempts) ? task.attempts : 0,
          results: result.results,
        })
        log('task.acceptance', {
          taskId: task.id,
          agentId: exec?.agent?.id,
          detail: {
            ok: result.ok,
            total: result.total,
            passed: result.passed,
            skipped: result.skipped,
            failed: result.failed,
            checks: checks.map(item => item.name),
            cwd: result.cwd,
            callId: exec?.callId,
          },
        })
        if (result.ok !== true) {
          const failureText = acceptanceFailureText(result)
          const reportBody = compactMessage('report', renderReportText('done', args.summary ?? ''))
          addMessage(db, task.id, { kind: 'report', rendered: reportBody.rendered, meta: reportBody.meta })
          addMessage(db, task.id, { kind: 'acceptance', rendered: failureText })
          log('task.acceptance.rejected', {
            taskId: task.id,
            detail: {
              failed: result.results.filter(item => item.ok !== true && item.skipped !== true).map(item => item.name),
              callId: exec?.callId,
            },
          })
          return failureText
        }
        acceptanceNotice = acceptancePassText(result)
      }
      // done 先持久记录请求，最终阶段由回合结束统一收集，避免下一任务覆盖源文件。
      if (deliveredNow) {
        ensureArtifactDirectory(db, task, workspaceRoot())
        if (WAITING_STATUS.has(task.status)) transition(db, task.id, 'running', { error: null })
        const normalized = normalizeArtifacts(task, args.artifacts)
        const request = {
          attempt: task.attempts ?? 0, requestedAt: Date.now(), summary: sanitizeFacing(String(args.summary ?? '')),
          artifacts: normalized.artifacts, artifactsOmitted: normalized.omitted,
          changedFiles: Array.isArray(args.changedFiles) ? args.changedFiles : [],
          eventSeq: Math.max(0, ...(reportSession(task, exec)?.events ?? []).map(e => Number.isFinite(e.seq) ? e.seq : 0)),
        }
        setTaskDeliveryPending(db, task.id, request, { reread: false })
        const frozen = dispatcher.freezeWork?.(task.session_id ?? task.target)
        setTaskDeliveryPending(db, task.id, { ...request, frozen: frozen?.ok === true }, { reread: false })
        if (frozen?.ok === false) log('task.delivery.freeze-failed', { taskId: task.id })
        const reportBody = compactMessage('report', renderReportText('done', request.summary))
        addMessage(db, task.id, { kind: 'report', rendered: reportBody.rendered, meta: reportBody.meta })
        if (acceptanceNotice) addMessage(db, task.id, { kind: 'acceptance', rendered: acceptanceNotice })
        clearTaskQuestion(db, task.id, { reread: false })
        clearReportExpected(db, task.id, { reread: false })
        return `交付请求已记录，回合结束后完成收集；请勿继续修改工作文件。${acceptanceNotice ? `\n${acceptanceNotice}` : ''}`
      }
      let stage
      if (args.checkpoint === true || (Array.isArray(args.artifacts) && args.artifacts.length > 0)) {
        const service = typeof workspaceChanges === 'function' ? workspaceChanges() : workspaceChanges
        const normalized = normalizeArtifacts(task, args.artifacts)
        stage = await collectArtifactStage({
          db, task, cwd: baseDirOf(task), mainDir: workspaceRoot(), session: reportSession(task, exec),
          workspaceChanges: service, changedFiles: args.changedFiles ?? [], artifacts: normalized.artifacts, artifactsOmitted: normalized.omitted,
          key: `checkpoint:${task.attempts ?? 0}:${exec?.callId ?? randomUUID()}`,
        })
      }
      // 非交付回报保留显式登记契约；自动工作文件由统一阶段收集入口处理。
      const normalized = normalizeArtifacts(task, args.artifacts)
      let artifacts = stage?.artifacts ?? normalized.artifacts
      let artifactsOmitted = normalized.omitted
      // 版本 B 出口清洗（第 ② 层）：summary / question / options / 产物 label 是**用户会读到的文本**
      // （通知正文、blocked 的 question、抽屉里的产物清单），写入前把台账已知编号换成 tk-。
      // 产物 **path 不清洗**：那是真实文件路径（历史计划文件本来就叫 t-xxxx.md），改了就读不到。
      artifacts = artifacts.map(item => (typeof item?.label === 'string' && item.label !== ''
        ? { ...item, label: sanitizeFacing(item.label) }
        : item))
      const summaryFacing = sanitizeFacing(String(args.summary ?? ''))
      const question = typeof args.question === 'string' ? sanitizeFacing(args.question.trim()).slice(0, 500) : ''
      const options = Array.isArray(args.options)
        ? args.options.filter(item => typeof item === 'string' && item.trim() !== '')
          .map(item => sanitizeFacing(item.trim()).slice(0, 120)).slice(0, 10)
        : []
      if (artifacts.length > 0) {
        setTaskArtifacts(db, task.id, artifacts)
        log('task.report.artifacts', {
          taskId: task.id,
          detail: {
            count: artifacts.length,
            omitted: artifactsOmitted,
            missing: artifacts.filter(item => item.exists === false).length,
            stage: stage?.path ?? null,
          },
        })
      }
      const reportRow = compactMessage('report', renderReportText(args.status, summaryFacing))
      addMessage(db, task.id, { kind: 'report', rendered: reportRow.rendered, meta: reportRow.meta })
      if (acceptanceNotice !== '') addMessage(db, task.id, { kind: 'acceptance', rendered: acceptanceNotice })
      // 追问必达（t-99d4a98c）：台账里「在等回报」的标记 = 这份回报就是协调者追问/续跑后等的答案。
      // 读迁移前的行（迁移不碰这一列），读完立刻清标记：必达只对追问后的**第一条**回报生效，
      // 之后同任务再报 progress 回到正常水位节奏（否则一次追问会让整段长任务都变成即时唤醒）。
      const answeredFollowup = task.report_expected_at !== null && task.report_expected_at !== undefined
      if (answeredFollowup) clearReportExpected(db, task.id)
      let next = task
      // 两段式终态：子会话报 done 先落 delivered（已交付待确认），协调者 task_close / 超时才收成 done。
      // 已经在 delivered/done 上的回报是重复/迟到事件：只记消息，不迁移、不重复通知。
      if (args.status === 'done') {
        next = touchTask(db, task.id)
      } else if (settled) {
        // 已交付/已完成上的迟到 blocked/progress：不改状态，只留痕（重复回报不该把任务拉回等待态）。
        next = touchTask(db, task.id)
        if (args.status === 'blocked' || args.status === 'needs_auth') {
          log('task.report.inconsistent', {
            taskId: task.id,
            detail: { reported: args.status, status: task.status, callId: exec?.callId },
          })
        }
      } else if (args.status === 'blocked') next = transition(db, task.id, 'waiting_user')
      else if (args.status === 'needs_auth') next = transition(db, task.id, 'waiting_auth')
      else if (WAITING_STATUS.has(task.status)) next = transition(db, task.id, 'running', { error: null })
      else next = touchTask(db, task.id)
      if (args.status === 'blocked' || args.status === 'needs_auth') {
        if (!settled) {
          const releaseRequested = args.status === 'blocked' && args.releaseRequest !== undefined
          const canContinue = releaseRequested && args.releaseRequest === 'continue_readonly' && reporterId === task.session_id
            && task.read_only && !isPlanTask(task) && task.access !== 'full' && dispatcher?.isReadOnly?.(task.target) === true
          const kind = canContinue ? 'continue_readonly' : releaseRequested ? 'manual'
            : ordinaryBlocked && question ? 'question' : null
          next = setTaskQuestion(db, task.id, { question, options, kind })
        }
      } else if (args.status === 'progress' || args.status === 'done') {
        next = clearTaskQuestion(db, task.id)
      }
      // P0-4 计划四态：计划任务交回计划（blocked）= 从 planning/revising 进 waiting_user。
      // `plan_blocked_at` 不另开列——`plan_state='waiting_user'` 本身就是「有 blocked 报告」的持久证据，
      // approve 的前置直接读它。迟到 report（任务已 delivered/done）不做这次迁移。
      if (args.status === 'blocked' && !settled && isPlanTask(next) && planStateOf(next) !== 'approved') {
        next = setPlanState(db, task.id, 'waiting_user')
        log('task.plan.reported', {
          taskId: next.id,
          sessionId: next.session_id,
          detail: { planPath: next.plan_path ?? null, callId: exec?.callId },
        })
      }
      let progressInfo
      if (args.status === 'progress') {
        progressInfo = recordProgress(db, next.id, {
          // P2-2：stall 口径固定 3 次（配置键 stallRounds 已删），这里只传 stale 窗口。
          staleMinutes: config?.staleMinutes ?? 30,
        })
        if (progressInfo !== undefined) next = progressInfo.task
      }
      const displayName = labelFor(next)
      const ordinaryQuestion = args.status === 'blocked' && ['question', 'continue_readonly'].includes(next.question_kind)
      if (ordinaryQuestion) {
        addNotification(db, { taskId: next.id, level: 'interrupt', status: 'skipped', deliveredAt: null, reason: '普通问题留在「待回答」' })
      } else if (args.status !== 'done') {
        notifier.push({
          ...noticeIdentity(next, displayName),
          // 交付通知的 `task_message({action:'close', task_id: …})` 要填引用（不填裸编号）。
          ref: next.ref,
          status: args.status,
          summary: summaryFacing,
          question: args.status === 'blocked' || args.status === 'needs_auth' ? question : null,
          options: args.status === 'blocked' || args.status === 'needs_auth' ? options : [],
          artifacts,
          artifactsTruncated: artifactsOmitted,
          worktree: notifyWorktreeOf(next),
          sender: exec?.agent,
          signal: exec?.signal,
          // 追问后必达：notify 对 progress 用它跳过水位与合并窗口（其余状态照旧走原分级）。
          answeredFollowup,
        })
      }
      if (progressInfo?.shouldNotify === true) {
        notifier.push({
          ...noticeIdentity(next, displayName),
          status: 'stalled',
          summary: `连续 ${progressInfo.count} 次 progress 无状态变化，可能卡住；用 task_status 查看`,
          system: true,
        })
        log('task.stalled', { taskId: next.id, detail: { count: progressInfo.count } })
      }
      log('task.report', {
        taskId: next.id,
        sessionId: task.session_id,
        agentId: exec?.agent?.id,
        // 台账/日志保留原始摘要（审计真源）；用户面用 summaryFacing（已清洗引用）。
        detail: { status: args.status, summary: args.summary ?? '', access: next.access ?? null, answeredFollowup, callId: exec?.callId },
      })
      // 交付/终态都让出一个并发位，唤醒队列补位。可写根在交付那一刻就释放（同目录可新派），
      // goal 仍留到 done（确认/超时）再收口；追问投递成功时由 dispatch.send 幂等重建写根。
      if (next.status === 'failed' || next.status === 'cancelled') queue.pump()
      const hint = invalidHint()
      if (args.status === 'done' && !deliveredNow) {
        return `已记录任务「${labelFor(next)}」的重复 done 回报（当前${labelOf(next.status)}，未重复迁移）。${hint === '' ? '' : `\n${hint}`}`
      }
      return `已记录任务「${labelFor(next)}」的 ${args.status} 回报。${hint === '' ? '' : `\n${hint}`}`
    })
  )
}

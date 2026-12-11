// `task_status`：单任务详情与最近消息（含 include:"full" 的正文冷读与降级说明）。

import { acceptanceStatusLines, checksOf } from '../../../runtime/src/acceptance.ts'
import { ACCESS_FULL, DELIVERY_LINES } from '../../../kernel/src/copy.ts'
import { DELIVERED_TIMEOUT_MINUTES, closeReasonLabel } from '../../../runtime/src/delivered.ts'
import { failureRecordLines } from '../../../runtime/src/failure-record.ts'
import { handoffOfTask, handoffStatusLines } from '../../../runtime/src/handoff.ts'
import { formatBytes, PREVIEW_CHARS, readLastMessage, resolveLastMessage } from '../../../runtime/src/last-message.ts'
import { getTask, recentMessages } from '../../../runtime/src/ledger.ts'
import type { LastMessage } from '../../../runtime/src/ledger.ts'
import { artifactLines } from '../../../runtime/src/notify.ts'
import { planStatusLine } from '../../../runtime/src/plan-mode.ts'
import { HOST_LOG_MISSING } from '../../../runtime/src/session-body.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { teamLinkStatusLine } from '../../../kernel/src/team-board.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import { worktreeStatusLine } from '../../../runtime/src/worktree/request.ts'
import type { ToolDeps } from './deps.ts'
import { labelOf, short } from './shared.ts'

/** 平台 goal 相位 → 中文（未知相位原样显示）。 */
const GOAL_PHASE_LABEL: Record<string, string> = {
  active: '进行中', paused: '已暂停', blocked: '受阻', complete: '已完成', cleared: '已清除',
}

/** 宿主日志正文解析结果（`resolveLastMessage` 的产物形状）。 */
interface ResolvedLastMessage {
  text: string
  source?: string
  unavailable?: string
}

function lastMessageLines(
  record: LastMessage,
  { full = false, resolved = null }: { full?: boolean, resolved?: ResolvedLastMessage | null } = {},
): string[] {
  const where = record.stored === 'file'
    ? '全文存 reports 文件'
    : (record.stored === 'host' ? '正文在子会话（宿主会话日志）' : '内联存台账')
  const head = `最近返回（结算 ${record.stopReason ?? '未知'}｜${record.chars ?? '?'} 字｜${formatBytes(record.bytes)}｜${where}）：`
  const textOf = (): string => (resolved === null ? readLastMessage(record) : resolved.text)
  const degraded = resolved !== null && resolved.source === 'summary'
    ? `（正文不可读：${resolved.unavailable ?? HOST_LOG_MISSING}；以下只是摘要）`
    : ''
  if (full === true) {
    const text = textOf()
    return [head, ...(degraded === '' ? [] : [degraded]), text === '' ? '- 空' : text]
  }
  if (record.stored === 'file' && resolved === null) {
    return [head, `全文：${record.path ?? '(路径缺失)'}`, `摘要：${record.summary || '-'}`, '看全文：task_status 带 include=full']
  }
  const text = textOf()
  if (text.length <= PREVIEW_CHARS) return [head, ...(degraded === '' ? [] : [degraded]), text]
  return [
    head,
    ...(degraded === '' ? [] : [degraded]),
    `${text.slice(0, PREVIEW_CHARS)}…`,
    `（已截断，共 ${record.chars ?? text.length} 字；全文用 include=full）`,
  ]
}

/** 有限数值收窄（宿主台账/镜像里的值可能是任意 JSON）。 */
const finiteOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

export function createTaskStatusTool(deps: ToolDeps): ToolDefinition {
  const { db, config, findTaskInput, requireMain, bodySource } = deps

  // 前置任务列表：写「名称 + 引用」，找不到的写「已不存在」（两处出口共用同一口径）。
  const depLabel = (id: string): string => {
    const dep = getTask(db, id)
    return dep === undefined ? '已不存在的任务' : taskLabelWithRef(dep)
  }

  return (
    wrap('task_status', '查看一个任务的详情与最近消息。', objectSchema({
      task_id: str('任务编号，如 t-1a2b3c4d'),
      include: str('可选：填 full 时返回子会话最新返回消息的全文（正文从宿主会话日志冷读；读不到降级为摘要）'),
    }), async (args, exec) => {
      const denied = requireMain(exec)
      if (denied !== undefined) return denied
      const found = findTaskInput(args.task_id)
      if (found.ok !== true) return found.message
      const task = found.task
      const messages = recentMessages(db, task.id, 3)
      const recent = messages.map(row => `- [${row.kind}] ${short(row.rendered, 80)}`).join('\n')
      const planLine = planStatusLine(task)
      const worktreeLine = worktreeStatusLine(task)
      const lines = [
        `任务「${taskLabelWithRef(task)}」`,
        `状态：${labelOf(task.status)}`,
        ...(task.read_only ? ['权限：只读（读正常，写文件/写 shell 被拒绝）'] : []),
        ...(task.access === 'full' ? [`访问级别：${ACCESS_FULL.label}`] : []),
        ...(planLine === undefined ? [] : [planLine]),
        ...(worktreeLine === undefined ? [] : [worktreeLine]),
        ...(task.group_id ? [`分组：${task.group_id}`] : []),
        ...(task.priority !== 0 ? [`优先级：${task.priority}`] : []),
        // 用户拍板（2026-11-22）：这一行**保留会话标识**（原计划 §12 讨论过改成「面板可打开」，
        // 用户选择保留 id——排障时要从回执直接拿到会话）。行结构属输出契约，不要擅自换值形态。
        `子会话：${task.target ?? '-'}`,
        ...(task.status === 'waiting_dep'
          ? [`等待前置：${task.depends_on.map(depLabel).join('、')}`]
          : []),
        ...(task.status === 'pending'
          ? [`排队：${task.queued_at === null || task.queued_at === undefined ? '待派发（刚创建）' : '排队中（等待并发槽位）'}`]
          : []),
        `目标：${task.goal}`,
      ]
      // 两段式终态：交付时间 + 确认动作 + 超时阈值；关闭原因是审计信息（协调者确认 / 超时）。
      if (task.status === 'delivered') {
        const configured = config?.deliveredTimeoutMinutes
        const timeout = typeof configured === 'number' && Number.isFinite(configured)
          ? Math.max(1, Math.min(1440, Math.floor(configured)))
          : DELIVERED_TIMEOUT_MINUTES
        lines.push(`交付：${DELIVERY_LINES.state}（默认等你或用户确认：要改 ${DELIVERY_LINES.followupRule}；`
          + `确认完成才 ${DELIVERY_LINES.closeCall}；超过 ${timeout} 分钟自动完成）`)
      }
      if (task.close_reason !== null && task.close_reason !== undefined) {
        lines.push(`关闭：${closeReasonLabel(task.close_reason)}`)
      }
      // P2-3 交接契约 v1：谁确认/何时确认/几轮——没交付过的任务没有交接段（返回空数组）。
      lines.push(...handoffStatusLines(handoffOfTask(db, task)))
      // P2-4（D6）：关联了官方 Team 板任务才多这一行（没关联与旧输出逐字一致）。
      const teamLine = teamLinkStatusLine(task)
      if (teamLine !== '') lines.push(teamLine)
      // P2-1 A1：交付前机器验收——有结果就逐条列（退出码/耗时/截断），没跑过但配了检查也要说清。
      if (task.acceptance !== null) {
        lines.push(...acceptanceStatusLines(task.acceptance))
      } else if ((checksOf(task) ?? []).length > 0) {
        lines.push(`验收：已配置 ${(checksOf(task) ?? []).length} 条可执行检查（交付前自动执行，未通过拒绝交付）`)
      }
      // 平台 goal 只读状态（G1 / P2-2）：让协调者不用打开面板也能确认目标生命周期与续跑进度。
      if (task.goal_state !== null && task.goal_state !== undefined) {
        const phaseText = task.goal_state.phase
        const phase = (phaseText === undefined ? undefined : GOAL_PHASE_LABEL[phaseText]) ?? phaseText ?? '未知'
        // armed 在 P2-2 后是「显式要续跑」的正常状态（goalRounds>0），不再是异常。
        const activation = task.goal_state.activation === 'armed'
          ? '自动续轮（宿主 goal 轮次驱动）'
          : '不自动续轮'
        lines.push(`目标状态：${phase}｜${activation}${task.goal_state.revision === undefined ? '' : `｜修订 ${task.goal_state.revision}`}`)
        // 轮次真源是平台 goal（插件不持有预算）：有进度就报 x/y，方便判断「续跑到底跑没跑」。
        const roundsStarted = finiteOr(task.goal_state.roundsStarted, 0)
        const maxRounds = typeof task.goal_state.maxGoalRounds === 'number' && Number.isFinite(task.goal_state.maxGoalRounds)
          ? task.goal_state.maxGoalRounds
          : null
        if (roundsStarted > 0 || (task.goal_state.activation === 'armed' && maxRounds !== null)) {
          lines.push(`目标轮次：${roundsStarted}/${maxRounds ?? '?'}${task.goal_state.activation === 'armed' ? '（续跑中）' : ''}`)
        }
      } else if ((task.goal_rounds ?? 0) > 0) {
        // 配了续跑但平台还没有 goal（能力缺失/子会话未起）：如实说清「现在没在续」，不假装。
        lines.push(`续跑：已配置 goalRounds=${task.goal_rounds}，但平台 goal 尚未建立（当前不会自动续轮）`)
      }
      if (task.depends_on.length > 0 && task.status !== 'waiting_dep') {
        lines.push(`前置任务：${task.depends_on.map(depLabel).join('、')}`)
      }
      if (task.write_scopes.length > 0) lines.push(`写域：${task.write_scopes.join('、')}`)
      if (task.artifact_dir) lines.push(`产物目录：${task.artifact_dir}`)
      if (task.artifact_store_dir) lines.push(`产物真源：${task.artifact_store_dir}`)
      if (task.delivery_pending) lines.push('交付：等待回合结束后保存快照')
      if (task.artifact_stage) lines.push(`产物收集：${task.artifact_stage.mode}｜${task.artifact_stage.complete ? '已保存捕获范围' : '不完整'}${task.artifact_stage.git?.unarchived ? '｜Git 未归档' : ''}`)
      if (task.question) {
        lines.push(`问题：${task.question}`)
        if (task.options.length > 0) lines.push(`选项：${task.options.join(' / ')}`)
      }
      // 版本 B：重派来源写**被重派那条任务的引用**（行结构不变，只换值形态）。
      if (task.retry_of) {
        const source = getTask(db, task.retry_of)
        lines.push(`重派自：${source === undefined ? '已不存在的任务' : taskLabelWithRef(source)}`)
      }
      if (task.error !== null && task.error !== undefined) lines.push(`原因：${task.error}`)
      // 结构化失败：watcher 判定或子会话 task_report.failure 自报；只读展示，不改状态。
      if (task.last_failure !== null && task.last_failure !== undefined) {
        lines.push(...failureRecordLines(task.last_failure))
      }
      // P6/T6.2：产物区块（错过通知时的兜底回流路径）。与通知同一口径（artifactLines 共用）：
      // 只列 present 能接住的普通文件，目录 / 符号链接 / 已不存在只计数不进清单；带交付指令。
      lines.push(...artifactLines({ artifacts: task.artifacts }, { counts: true }))
      // B1（P1）：结算时落的最完整返回消息 → 主会话不必打开子会话就能读到它最后说了什么。
      // 台账里只有借条；`include=full` 时按需从宿主会话日志冷读正文，读不到显式降级为摘要。
      if (task.last_message !== null && task.last_message !== undefined) {
        const resolved: ResolvedLastMessage | null = args.include === 'full'
          ? await resolveLastMessage(task.last_message, { body: bodySource, sessionId: task.session_id ?? undefined })
          : null
        lines.push(...lastMessageLines(task.last_message, { full: args.include === 'full', resolved }))
      }
      if (task.session_id !== null && task.session_id !== undefined) {
        lines.push('打开方式：协调者会话的子代理目录（subagent catalog），按上面的子会话 id 打开；它不在普通会话列表里。')
      }
      lines.push(`最近消息：\n${recent || '- 无'}`)
      return lines.join('\n')
    })
  )
}

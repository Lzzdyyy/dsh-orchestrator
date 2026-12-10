/**
 * 右侧详情抽屉（按视图拆出）：加载态 / 错误态 / 十一个区块 / 底部动作条。
 *
 * 抽屉的数据与错误态（detail / detailError）都在 store，加载态由 `detailLoadingOf` 从
 * detail + detailError + detailTaskId 派生；「关抽屉 / 重新加载 / 复制路径 / 右侧栏预览 / 面板动作 /
 * 打开会话」由根组件按组件嵌套传进来。
 */
import {
  DELIVERY_LABEL, DELIVERY_TONE, GOAL_ACTIVATION_LABEL, GOAL_PHASE_LABEL, MESSAGE_KIND_LABEL,
  PLAN_STATE_LABEL, STATUS_LABEL, STATUS_TONE, WORKTREE_SOURCE_LABEL, WORKTREE_STATE_LABEL,
} from '../../constants.ts'
import { listOf, textOf, timeLabel } from '../../logic.ts'
import { Badge, Banner, Chip, Icon, SkeletonList } from '../../ui.tsx'
import { ACCEPTED_BY_LABEL, labelOf, toneOf } from '../labels.ts'
import { DotRow, KvRows, RefText, statusBadge } from '../primitives.tsx'
import { act, closeControl, deleteControl, openControl, retryControl, stopControl } from './controls.tsx'
import { detailSection } from './sections.tsx'
import { detailTaskOf, drawerTitleOf, tasksOf } from './selectors.ts'
import { detailLoadingOf, usePanel } from './store.ts'
import type { PanelActions } from './actions.ts'
import type { DepRow, TaskBrief } from '../../api.ts'
import type { ReactNode } from 'react'

  // ---- 第三段：右侧抽屉详情 ----
export function Drawer({ actions }: { actions: PanelActions }) {
  const panel = usePanel()
  const {
    snapshot, detail, detailError, detailTaskId, focusNotice,
  } = panel
  const detailLoading = detailLoadingOf(panel)
  const { runPanel, open, openDetail, closeDetail, copyPath, previewInSidebar } = actions
  const tasks = tasksOf(snapshot)
  const detailTask = detailTaskOf(detail)
  const drawerTitle = drawerTitleOf(detailTask, detailTaskId, tasks)

  const drawerLoading = () => (
    <div className="orch-drawer-sections">
      <div className="orch-skeleton-card">
        <div className="orch-skeleton-row">
          <div className="orch-skeleton" style={{ width: '40%' }} />
          <div className="orch-skeleton" style={{ width: 60, marginLeft: 'auto' }} />
        </div>
        <div className="orch-skeleton" style={{ width: '86%' }} />
        <div className="orch-skeleton" style={{ width: '72%' }} />
      </div>
      <SkeletonList rows={2} />
    </div>
  )

  const drawerError = () => (
    <div className="orch-stack orch-stack--sm">
      <Banner tone="error" icon="alert">{detailError}</Banner>
      <div className="orch-card-actions">
        <button
          type="button" className="orch-btn orch-btn--ghost"
          onClick={() => { if (detailTaskId !== null) void openDetail(detailTaskId) }}
        >{'重新加载'}</button>
        <button type="button" className="orch-btn" onClick={closeDetail}>{'关闭'}</button>
      </div>
    </div>
  )

  const detailBody = () => {
    if (detail === null || detail.task === null || detail.task === undefined) return null
    const task = detail.task
    // R3：详情下发的「消息里提到的引用 → 台账现名/墓碑状态」索引（老服务端没有这个字段时按空表）。
    const detailRefs = Array.isArray(detail.refs) ? detail.refs : []
    // 1) 概览：引用/状态/目录/分组/优先级/写域/时间。
    const overviewBody = (
      <div className="orch-kv">
        <KvRows rows={[
          // 版本 B：抽屉概览显示**任务引用**（tk-xxxxxx），不显示台账内部编号。
          ['引用', task.ref || '（未生成）'],
          ['状态', labelOf(STATUS_LABEL, task.status)],
          // delivered 两段式：交付时间与关闭原因（协调者确认 / 超时自动完成）。
          ...(task.deliveredAt ? [['交付', `${timeLabel(task.deliveredAt)}（待确认：确认交付收成已完成；追问由协调者 task_message 续派原会话）`] as [string, string]] : []),
          ...(task.closeReason ? [['关闭', task.closeReasonLabel || task.closeReason] as [string, string]] : []),
          ['目标目录', task.targetDir || '（未设置）'],
          ['分组', task.group || '（未分组）'],
          ['优先级', `P${task.priority ?? 0}`],
          ['计划', task.planFirst === true ? labelOf(PLAN_STATE_LABEL, task.planState, '无计划状态') : '（不是计划任务）'],
          ['隔离', task.worktreeState && task.worktreeState !== 'none'
            ? `${labelOf(WORKTREE_STATE_LABEL, task.worktreeState)}｜分支 ${task.worktreeBranch || '-'}｜检出 ${task.worktreePath || '-'}｜决定 ${labelOf(WORKTREE_SOURCE_LABEL, task.worktreeSource)}`
            : '（未隔离）'],
          ['写域', Array.isArray(task.writeScopes) && task.writeScopes.length > 0 ? task.writeScopes.join('、') : '（未声明）'],
          ['创建', timeLabel(task.createdAt)],
          ['更新', timeLabel(task.updatedAt)],
        ]} />
      </div>
    )

    // 2) B1 最新回复：台账只存借条（P1 正文去重），正文由服务端 `detail.body` 说明来源：
    //    host = 刚从宿主会话日志冷读；inline/file = 旧行自带正文；summary = 读不到（只剩摘要）。
    const bodyInfo = detail !== null && typeof detail.body === 'object' && detail.body !== null ? detail.body : null
    const bodyMissing = bodyInfo !== null && bodyInfo.source === 'summary'
    const lastMessage = task.lastMessage !== null && typeof task.lastMessage === 'object' ? task.lastMessage : null
    const lastMessageBadge = lastMessage === null
      ? ''
      : lastMessage.stored === 'host'
        ? (bodyMissing ? '正文不可读（摘要）' : '正文来自子会话')
        : (lastMessage.stored === 'file' ? '全文在报告文件' : '内联正文')
    const lastMessageBody = lastMessage === null
      ? <div className="orch-muted">{'还没有返回消息（子会话结算后自动记录最后一条回复）。'}</div>
      : (
        <div className="orch-stack">
          <div className="orch-card-meta">
            <Badge tone={bodyMissing ? 'warn' : 'info'}>{lastMessageBadge}</Badge>
            {lastMessage.stopReason ? <Chip title="结束原因">{lastMessage.stopReason}</Chip> : null}
            <span className="orch-msg-at">{timeLabel(lastMessage.at)}</span>
            {typeof lastMessage.chars === 'number' ? <span className="orch-msg-at">{`${lastMessage.chars} 字`}</span> : null}
          </div>
          {bodyMissing
            ? (
              <div className="orch-muted">
                {`正文不可读：${bodyInfo.unavailable || 'host-log-missing'}；以下只是台账里的摘要。`}
              </div>
            )
            : null}
          <pre className="orch-pre">{lastMessage.stored === 'file'
            ? `${lastMessage.summary || ''}\n\n全文：${lastMessage.path || '（路径缺失）'}`
            : <RefText text={String(lastMessage.text || lastMessage.summary || '（空）')} tasks={tasks} refs={detailRefs} />}</pre>
        </div>
      )

    // 3) brief：结构化 brief 原样渲染（目标 / 验收 / 约束 / 背景 / 原话）。
    const brief: TaskBrief = task.brief !== null && task.brief !== undefined && typeof task.brief === 'object' && !Array.isArray(task.brief) ? task.brief : {}
    const briefGoal = textOf(brief.goal) || textOf(task.goal)
    const acceptance = listOf(brief.acceptance)
    const constraints = listOf(brief.constraints)
    const refs = listOf(brief.refs)
    const verbatim = textOf(brief.user_verbatim)
    const briefEmpty = briefGoal === '' && acceptance.length === 0 && constraints.length === 0
      && refs.length === 0 && verbatim === ''
    const briefLists = (label: ReactNode, items: string[]) => (
      <div>
        <div className="orch-kv-key">{label}</div>
        <ul className="orch-ul">{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
      </div>
    )
    const briefBody = briefEmpty
      ? <div className="orch-muted">{'这条任务没有 brief 信息。'}</div>
      : (
        <div className="orch-stack orch-stack--sm">
          {briefGoal !== '' ? <div className="orch-text">{briefGoal}</div> : null}
          {acceptance.length > 0 ? briefLists('验收标准：', acceptance) : null}
          {constraints.length > 0 ? briefLists('约束：', constraints) : null}
          {refs.length > 0 ? briefLists('背景资料：', refs) : null}
          {verbatim !== '' ? (
            <div>
              <div className="orch-kv-key">{'用户原话：'}</div>
              <blockquote className="orch-quote">{verbatim}</blockquote>
            </div>
          ) : null}
        </div>
      )

    // 3.5) P2-1 A1：交付前机器验收（task_create.checks）。记录由插件在 task_report done 前写入；
    // 没配检查的任务显示空态，配了但没交付过的任务显示「待执行」清单。
    const acceptanceRecord = task.acceptance !== null && typeof task.acceptance === 'object' && !Array.isArray(task.acceptance)
      ? task.acceptance
      : null
    const checkSpec = Array.isArray(acceptanceRecord?.spec) && acceptanceRecord.spec.length > 0
      ? acceptanceRecord.spec
      : (Array.isArray(brief.checks) ? brief.checks : [])
    const checkResults = Array.isArray(acceptanceRecord?.results) ? acceptanceRecord.results : []
    const commandOf = (argv: unknown) => (Array.isArray(argv) ? argv : [])
      .map((arg: unknown) => /\s/.test(String(arg)) ? `"${arg}"` : String(arg))
      .join(' ')
    const acceptanceHint = acceptanceRecord === null
      ? (checkSpec.length > 0 ? `${checkSpec.length} 条待执行` : '')
      : `${acceptanceRecord.passed || 0}/${acceptanceRecord.total || 0} 通过`
    const acceptanceBody = checkSpec.length === 0 && acceptanceRecord === null
      ? <div className="orch-muted">{'这条任务没有配置可执行检查（task_create.checks）：交付只凭子会话自述。'}</div>
      : (
        <div className="orch-stack">
          <div className="orch-card-meta">
            {acceptanceRecord === null
              ? <Badge tone="muted">{'未执行（交付前自动跑）'}</Badge>
              : <Badge tone={acceptanceRecord.ok === true ? 'good' : 'bad'}>{acceptanceRecord.ok === true ? '验收通过' : '验收未通过'}</Badge>}
            {acceptanceRecord?.ranAt ? <span className="orch-msg-at">{timeLabel(acceptanceRecord.ranAt)}</span> : null}
            {typeof acceptanceRecord?.cwd === 'string' && acceptanceRecord.cwd !== ''
              ? <span className="orch-msg-at">{`目录 ${acceptanceRecord.cwd}`}</span>
              : null}
          </div>
          {checkSpec.length === 0 ? null : (
            <div className="orch-stack orch-stack--xs">
              {checkSpec.map((check, index) => {
                const result = checkResults.find(item => item && item.name === check.name) ?? checkResults[index] ?? null
                const tone = result === null
                  ? 'muted'
                  : (result.ok === true ? 'good' : (result.skipped === true ? 'muted' : 'bad'))
                const state = result === null
                  ? '未执行'
                  : (result.ok === true
                    ? '通过'
                    : (result.skipped === true
                      ? '已跳过'
                      : (result.timedOut === true
                        ? '超时'
                        : `失败（退出码 ${result.exitCode === null || result.exitCode === undefined ? '?' : result.exitCode}）`)))
                const details = result === null ? [] : [`${result.durationMs}ms`]
                if (result?.error === 'ENOENT') details.push('命令不存在')
                if (result?.truncated === true) details.push('输出已截断')
                return (
                  <DotRow key={`${check.name}:${index}`} tone={tone}>
                    <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }} title={commandOf(check.command)}>
                      {`${check.name}：${commandOf(check.command)}`}
                    </span>
                    {details.length > 0 ? <span className="orch-muted">{details.join('｜')}</span> : null}
                    <Badge tone={tone}>{state}</Badge>
                  </DotRow>
                )
              })}
            </div>
          )}
          {checkResults.filter(item => item?.outputTail && (item.ok !== true || item.truncated === true)).map(item => (
            <div key={`output:${item.name}`}>
              <div className="orch-kv-key">{`${item.name} 输出尾部：`}</div>
              <pre className="orch-pre">{String(item.outputTail)}</pre>
            </div>
          ))}
          <div className="orch-muted">
            {'未通过时任务不会交付（状态不变），修复后重报 done；需要拍板就报 blocked。检查在插件宿主进程里执行（不是子会话沙箱），cwd 固定为任务目录。'}
          </div>
        </div>
      )

    // 4) 平台 goal（只读）：phase/activation/轮次，插件自动维护；面板没有改目标的按钮。
    const goalState = task.goalState !== null && typeof task.goalState === 'object' ? task.goalState : null
    const goalBody = goalState === null
      ? <div className="orch-muted">{'没有平台目标状态（goal 服务不可用，或任务尚未派发/已收口）。'}</div>
      : (
        <div className="orch-kv">
          <KvRows rows={[
            ['目标', textOf(goalState.objective) || '（未记录）'],
            ['阶段', labelOf(GOAL_PHASE_LABEL, goalState.phase)],
            ['续轮', `${labelOf(GOAL_ACTIVATION_LABEL, goalState.activation)}（默认不续轮；续轮由宿主 goal 轮次驱动，面板不改）`],
            ['轮次', goalState.roundsStarted === null || goalState.roundsStarted === undefined
              ? '-'
              : `${goalState.roundsStarted}/${goalState.maxGoalRounds ?? '?'}`],
            ['修订', goalState.revision ?? '-'],
          ]} />
        </div>
      )
    const goalNote = (
      <div className="orch-muted">
        {'只读展示：由插件在派发、续派与终态时自动维护；面板不提供暂停/恢复/清除操作。'}
      </div>
    )

    // 5) 消息：最近 20 条；followup 带投递状态（待发/已投递/投递失败）。
    const messages = Array.isArray(detail.messages) ? detail.messages : []
    const shownMessages = messages.slice(-20)
    const messageBody = messages.length === 0
      ? <div className="orch-muted">{'还没有消息。'}</div>
      : (
        <div className="orch-stack orch-stack--xs">
          {shownMessages.map((row, index) => (
            <div key={row.seq === undefined ? index : row.seq} className="orch-msg" data-kind={row.kind}>
              <div className="orch-msg-head">
                <Badge tone="muted">{labelOf(MESSAGE_KIND_LABEL, row.kind)}</Badge>
                {row.delivery
                  ? (
                    <Badge
                      tone={toneOf(DELIVERY_TONE, row.delivery)}
                      title={`投递状态：${labelOf(DELIVERY_LABEL, row.delivery)}`}
                    >{labelOf(DELIVERY_LABEL, row.delivery)}</Badge>
                  )
                  : null}
                <span className="orch-msg-at">{timeLabel(row.at)}</span>
              </div>
              {/* R3：消息正文里的 tk- 引用显示成任务名（查不到就原样显示）。 */}
              <div className="orch-msg-text"><RefText text={row.text} tasks={tasks} refs={detailRefs} /></div>
            </div>
          ))}
          {messages.length > shownMessages.length
            ? <div className="orch-muted">{`仅显示最近 ${shownMessages.length} 条（共 ${messages.length} 条）。`}</div>
            : null}
        </div>
      )

    // 6) 依赖：上游前置 + 下游依赖本任务，各自带状态和错误提示。
    const dependencies = Array.isArray(detail.dependencies) ? detail.dependencies : []
    const dependents = Array.isArray(detail.dependents) ? detail.dependents : []
    // R1：前置/下游行只显示「名称 + 引用」；已删除的前置不回落内部编号（显示占位 + 墓碑引用）。
    const depRow = (row: DepRow) => (
      <DotRow key={`${row.status}:${row.id}`} tone={toneOf(STATUS_TONE, row.status)}>
        <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }} title={row.error || row.ref || row.title}>
          {(row.title === '' || row.title === undefined || row.title === null) ? '（任务已删除）' : row.title}
        </span>
        {row.ref ? <Chip tone="muted" title={`引用 ${row.ref}`}>{row.ref}</Chip> : null}
        {statusBadge(row.status)}
        {row.error ? <Chip tone="bad" title={row.error}>{'有错误'}</Chip> : null}
      </DotRow>
    )
    const depBody = (
      <div className="orch-stack orch-stack--xs">
        <div className="orch-kv-key">{'上游（前置任务）'}</div>
        {dependencies.length === 0
          ? <div className="orch-muted">{'没有前置任务。'}</div>
          : <div className="orch-stack orch-stack--xs">{dependencies.map(depRow)}</div>}
        <div className="orch-kv-key">{'下游（依赖本任务）'}</div>
        {dependents.length === 0
          ? <div className="orch-muted">{'没有下游任务。'}</div>
          : <div className="orch-stack orch-stack--xs">{dependents.map(depRow)}</div>}
      </div>
    )

    // 7) 产物：路径/标签/存在性；路径可点开（会话右侧栏预览）也可一键复制。
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : []
    const artifactBody = (
        <div className="orch-stack orch-stack--xs">
          <div>{task.artifactStoreDir}</div>
          {task.artifactStage ? <div>{`${task.artifactStage.mode} · ${task.artifactStage.complete ? '已保存' : '不完整'}${task.artifactStage.git?.unarchived ? ' · 未归档' : ''}`}</div> : null}
          {artifacts.length === 0 ? <div className="orch-muted">{'还没有产物。'}</div> : null}
          {artifacts.map((item, index) => (
            <DotRow key={`${item.path}:${index}`} tone={item.exists === false ? 'bad' : 'good'}>
              <button
                type="button"
                className="orch-btn orch-btn--quiet orch-artifact-path orch-artifact-open"
                title={item.exists === false ? `${item.path}（未找到）` : `在右侧栏预览 ${item.path}`}
                disabled={item.exists === false}
                onClick={act(() => void previewInSidebar(task.id, item.path))}
              >{item.path}</button>
              {item.label ? <span className="orch-muted">{item.label}</span> : null}
              {item.exists === false ? <Chip tone="bad">{'（未找到）'}</Chip> : null}
              <button type="button" className="orch-btn orch-btn--sm" onClick={() => void copyPath(item.path)}>{'复制路径'}</button>
            </DotRow>
          ))}
        </div>
      )

    // 8) P2-3 交接契约：谁/何时确认 + 轮次 + 验收证据 + 官方板关联（P2-4）。
    // 没交付过就没有交接（服务端返回 null），这里显示空态而不是编一个空壳。
    const handoff = task.handoff !== null && typeof task.handoff === 'object' ? task.handoff : null
    const teamTask = task.teamTask !== null && typeof task.teamTask === 'object' ? task.teamTask : null
    const acceptedLabel = handoff === null ? null : labelOf(ACCEPTED_BY_LABEL, handoff.acceptedBy, '未知方式')
    const handoffHint = handoff === null
      ? ''
      : (handoff.acceptedAt === null || handoff.acceptedAt === undefined ? '待确认' : acceptedLabel)
    const handoffBody = handoff === null
      ? <div className="orch-muted">{'这条任务还没交付，没有交接记录；交付后这里显示「谁、何时、怎么确认」。'}</div>
      : (
        <div className="orch-kv">
          <KvRows rows={[
            ['契约', `v${handoff.contract ?? '?'}`],
            ['交付', timeLabel(handoff.deliveredAt)],
            ['确认', handoff.acceptedAt === null || handoff.acceptedAt === undefined
              ? '未确认（等你或协调者确认，或超时自动完成）'
              : `${acceptedLabel}（${timeLabel(handoff.acceptedAt)}）`],
            ['轮次', `派发 ${handoff.rounds?.turns ?? 0} 次｜追问 ${handoff.rounds?.followups ?? 0} 次`],
            ['验收', handoff.evidence?.acceptance
              ? `${handoff.evidence.acceptance.passed ?? 0}/${handoff.evidence.acceptance.total ?? 0} 通过`
              : '未执行'],
            ['官方板', teamTask === null
              ? '未关联'
              : `${teamTask.id}（revision ${teamTask.revision ?? '未知'}｜${teamTask.row?.statusLabel || '读不到当前状态'}）`],
            ['证据', `${Array.isArray(handoff.evidence?.artifacts) ? handoff.evidence.artifacts.length : 0} 个产物`],
          ]} />
        </div>
      )
    // 官方板读不到时把原因写清楚（只读，不影响本地交付结论）。
    const teamNote = teamTask !== null && teamTask.degraded
      ? <div className="orch-muted">{`官方 Team 板读取降级：${teamTask.degraded.message || teamTask.degraded.code}`}</div>
      : null

    return (
      <div className="orch-drawer-sections">
        {task.question
          ? (
            <Banner
              tone="notice" icon="alert"
            >{`需要你：${task.question}${Array.isArray(task.options) && task.options.length > 0 ? `（${task.options.join(' / ')}）` : ''}`}</Banner>
          )
          : null}
        {task.error ? <Banner tone="error" icon="alert">{`错误：${task.error}`}</Banner> : null}
        {detailSection('概览', '概览', '', overviewBody)}
        {detailSection('最新回复', '最新回复', lastMessage === null ? '' : timeLabel(lastMessage.at), lastMessageBody)}
        {detailSection('Brief', 'Brief', acceptance.length > 0 ? `验收 ${acceptance.length} 条` : '', briefBody)}
        {detailSection('验收', '验收', acceptanceHint, acceptanceBody)}
        {detailSection('交接', '交接', handoffHint, handoffBody)}
        {detailSection('目标状态', '目标状态', goalState === null ? '' : labelOf(GOAL_PHASE_LABEL, goalState.phase, ''), goalBody)}
        {detailSection('消息', '消息', messages.length > 0 ? `${messages.length} 条` : '', messageBody)}
        {detailSection('依赖', '依赖', `上游 ${dependencies.length} · 下游 ${dependents.length}`, depBody)}
        {detailSection('产物', '产物', artifacts.length > 0 ? `${artifacts.length} 个` : '', artifactBody)}
        {teamNote}
        {goalNote}
      </div>
    )
  }

  const drawerFoot = () => {
    if (detailTask === null) return null
    const buttons = [
      stopControl(detailTask),
      closeControl(detailTask),
      retryControl(detailTask, runPanel),
      detailTask.target ? openControl(detailTask.target, '打开子会话', open) : null,
      deleteControl(detailTask),
      // 不能删就说清原因：活跃任务先「停止」；终态但还有活跃下游先处理下游。
      detailTask.canDelete !== true
        ? <span key="delete-hint" className="orch-muted">{'当前不能删除：活跃任务先「停止」；有活跃下游依赖则先处理下游。'}</span>
        : null,
    ].filter(Boolean)
    return buttons.length === 0 ? null : <footer className="orch-drawer-foot">{buttons}</footer>
  }

  return (
    <div className="orch-drawer-content">
      <header className="orch-drawer-head">
        <div className="orch-drawer-title-row">
          <span className="orch-drawer-title" title={drawerTitle}>{drawerTitle}</span>
          {detailTask === null ? null : statusBadge(detailTask.status)}
          <button
            type="button" className="orch-icon-btn" title="关闭（Esc）" aria-label="关闭" onClick={closeDetail}
          ><Icon name="close" /></button>
        </div>
        <div className="orch-drawer-sub">
          {/* 版本 B：抽屉副标题显示任务引用（tk-），不显示台账内部编号。 */}
          {detailTask === null ? null : <span>{`引用 ${detailTask.ref || '—'}`}</span>}
          {detailTask === null ? null : <span>{`更新 ${timeLabel(detailTask.updatedAt)}`}</span>}
          {detailTask !== null && detailTask.readOnly === true ? <span>{'只读任务'}</span> : null}
          {detailTask !== null && detailTask.planFirst === true
            ? <span>{`计划：${labelOf(PLAN_STATE_LABEL, detailTask.planState, '无计划状态')}`}</span>
            : null}
        </div>
      </header>
      <div className="orch-drawer-body">
        {/* chip 点击降级提示（子会话打不开）：只在这一次抽屉里显示，见 focusNotice。 */}
        {focusNotice === null ? null : <Banner tone="notice" icon="alert">{focusNotice}</Banner>}
        {detailLoading ? drawerLoading() : null}
        {detailError !== null ? drawerError() : null}
        {detailTask === null ? null : detailBody()}
      </div>
      {detailTask === null ? null : drawerFoot()}
    </div>
  )
}

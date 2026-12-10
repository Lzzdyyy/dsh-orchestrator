/**
 * 任务列表区（按视图拆出）：任务卡 + 官方 Team（只读）分区 + 列表三态（骨架 / 空态 / 卡片）。
 *
 * 状态读自面板 store；「开详情 / 右侧栏预览 / 面板动作 / 打开会话」由根组件按组件嵌套传进来。
 */
import { newRequestId } from '../../api.js'
import { GOAL_PHASE_LABEL, PLAN_STATE_LABEL, TONE_COLOR, WORKTREE_STATE_LABEL } from '../../constants.js'
import { composerDecisions, displayNameOf, shortPath, timeLabel } from '../../logic.js'
import { Badge, Banner, Chip, EmptyState, Icon, SkeletonList } from '../../ui.js'
import { BOARD_SECTION, BOARD_TONE, labelOf, toneOf } from '../labels.js'
import { DotRow, PLAN_OPEN_BADGE, planOpen, statusBadge } from '../primitives.js'
import {
act, closeControl, deleteControl, openControl, retryControl, stopControl, toggleArtifacts,
} from './controls.js'
import { detailSection } from './sections.js'
import { tasksOf, visibleTasksOf } from './selectors.js'
import { setFilter, setQuery, usePanel } from './store.js'

// 卡片小标：一个清单（顺序/文案与迁移前一致），数组化后比原来的十来个三元嵌套好读。
// 数据全部来自快照下发的只读字段；P2-1 验收小标与 P2-3 交接徽标按字段出现，没有就整块不渲染。
const metaChips = (task, artifactCount, isExpanded) => [
  task.targetDir !== null && task.targetDir !== undefined
    ? <Chip title={task.targetDir}><Icon name="folder" size={11} />{shortPath(task.targetDir)}</Chip>
    : null,
  task.groupId ? <Chip title="分组">{`组 ${task.groupId}`}</Chip> : null,
  task.priority ? <Chip title="优先级">{`P${task.priority}`}</Chip> : null,
  task.dependsOn && task.dependsOn.length > 0 ? <Chip title={task.dependsOn.join('、')}>{`依赖 ${task.dependsOn.length}`}</Chip> : null,
  task.queued ? <Chip>{'排队中'}</Chip> : null,
  task.stale ? <Chip tone="warn" title="超过 30 分钟没有新事件">{'⚠ 可能卡住'}</Chip> : null,
  task.goalState
    ? <Chip title="平台目标状态（只读）"><Icon name="goal" size={11} />{`目标·${labelOf(GOAL_PHASE_LABEL, task.goalState.phase)}`}</Chip>
    : null,
  task.readOnly === true ? <Chip tone="warn" title="只读任务：写文件/写 shell 会被沙箱拒绝">{'只读'}</Chip> : null,
  task.planFirst === true
    ? <Chip tone={planOpen(task) ? 'info' : 'muted'} title="计划模式：plan_state 由台账下发（只读展示）；批准只用协调者 task_message({action:'approve'})">{`计划·${labelOf(PLAN_STATE_LABEL, task.planState, '无计划状态')}`}</Chip>
    : null,
  task.worktreeState && task.worktreeState !== 'none'
    ? (
        <Chip
          tone={task.worktreeState === 'failed' ? 'bad' : (['created', 'reused'].includes(task.worktreeState) ? 'info' : 'muted')}
          title={task.worktreePath ? `检出 ${task.worktreePath}` : '未建检出'}
        >{`隔离·${labelOf(WORKTREE_STATE_LABEL, task.worktreeState)}`}</Chip>
      )
    : null,
  // P2-1 A1：交付前机器验收的结论（通过/总数）；没配检查、还没交付就没有这个字段。
  task.acceptance
    ? (
        <Chip
          tone={task.acceptance.ok === true ? 'good' : 'bad'}
          title={`交付前机器验收：${task.acceptance.passed ?? 0}/${task.acceptance.total ?? 0} 通过${task.acceptance.ok === true ? '' : '（不通过不交付）'}`}
        >{`验收 ${task.acceptance.passed ?? 0}/${task.acceptance.total ?? 0}`}</Chip>
      )
    : null,
  // P2-3 交接：已确认的写清「谁确认」；待确认靠状态徽标「待确认」，这里不重复。
  task.handoff && task.handoff.acceptedByLabel
    ? (
        <Chip title={`交接已确认：${task.handoff.acceptedByLabel}（${timeLabel(task.handoff.acceptedAt)}）`}>
          <Icon name="check" size={11} />
          {task.handoff.acceptedByLabel}
        </Chip>
      )
    : null,
  artifactCount > 0
    ? (
        <button
          type="button" className="orch-btn orch-btn--sm"
          aria-expanded={isExpanded}
          onClick={act(() => toggleArtifacts(task.id))}
        >
          <Icon name="chevron" className="orch-chevron" data-open={isExpanded ? 'true' : 'false'} />
          {`产物 ${artifactCount}`}
        </button>
      )
    : null,
].filter(node => node !== null && node !== undefined)

const decisionControls = (task, runPanel) => {
  const decision = task.decision
  if (!decision) return null
  const run = (action, text) => runPanel(`question-${action}`, task.id,
    { questionVersion: decision.version, clientRequestId: newRequestId(), text })
  const buttonClass = 'orch-btn orch-btn--sm'
  return <>
    {decision.ownerSessionId && <small className="orch-muted">所属协调者：{decision.ownerSessionId}</small>}
    {(decision.phase === 'sending' || decision.phase === 'unknown') && <p>答复入箱结果尚未确认</p>}
    {decision.manualReason && <p>{decision.manualReason}</p>}
    {decision.capabilities?.includes('release') && (decision.kind !== 'delivery' || !task.canClose) && (
      <button type="button" className={buttonClass} onClick={act(() => void runPanel('decision-release', task.id,
        { decisionVersion: decision.version, clientRequestId: newRequestId() }))}>
        {decision.kind === 'delivery' ? '确认交付' : '按原只读权限继续'}
      </button>
    )}
    {decision.capabilities?.includes('answer') && <form onClick={act(() => {})} onSubmit={event => {
      event.preventDefault()
      void run('answer', new FormData(event.currentTarget).get('answer'))
    }}>
      <input name="answer" required aria-label="你的答复" />
      <button type="submit" className={buttonClass}>自答</button>
      <button type="button" className={buttonClass} onClick={() => void run('forward')}>转问</button>
      <button type="button" className={buttonClass} onClick={() => void run('delegate')}>请协调者代答</button>
    </form>}
  </>
}

// view = 渲染这一张卡要用的状态与动作（ListView 现算现传，卡片自己不订阅 store）。
const renderTask = (task, all, view) => {
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : []
  const isExpanded = view.expanded.includes(task.id)
  const displayName = displayNameOf(task, all)
  const tone = TONE_COLOR[task.tone] || TONE_COLOR.muted
  return (
    <article
      key={task.id}
      className="orch-card"
      data-open={view.detailTaskId === task.id ? 'true' : 'false'}
      data-status={task.status}
      onClick={event => {
        // 卡片整体可点开详情；卡内按钮用 act() 先止住冒泡。
        if (event !== null && typeof event === 'object') void view.openDetail(task.id)
      }}
    >
      <div className="orch-card-top">
        <span className="orch-dot" style={{ background: tone, color: tone }} />
        {/* 标题就是可聚焦的打开入口（原生 button 自带 Enter/Space + :focus-visible），
            所以原来那个重复的「详情」按钮删掉了——顺序不能颠倒，否则键盘用户没有入口。 */}
        <button
          type="button"
          className="orch-card-title orch-card-open"
          title={displayName}
          onClick={act(() => void view.openDetail(task.id))}
        >{displayName}</button>
        {statusBadge(task.status)}
        {/* P8/P0-4：计划阶段小标（只在批准前的三态出现；批准后正常执行、不占视觉）。 */}
        {planOpen(task)
          ? (
              <Badge tone="info" title="计划模式：仓库只读探索/改计划（可写 $TMPDIR 临时文件），用 task_report blocked 上报计划；批准只在协调者侧 task_message({action:'approve'})（面板不代批）">
                {PLAN_OPEN_BADGE[task.planState] ?? '计划中'}
              </Badge>
            )
          : null}
        {/* P9：真的隔离了才给小标（产物在检出目录里，合并由用户决定）。 */}
        {['created', 'reused'].includes(task.worktreeState)
          ? (
              <Badge tone="info" title={`worktree 隔离：产物在分支 ${task.worktreeBranch || '(未知)'} 的检出目录 ${task.worktreePath || '(未知)'}，合并由你决定`}>
                {'隔离'}
              </Badge>
            )
          : null}
        <span className="orch-card-time" title="最近事件">{timeLabel(task.lastEventAt)}</span>
      </div>
      <div className="orch-card-meta">
        {metaChips(task, artifacts.length, isExpanded)}
        <div className="orch-card-actions">
          {stopControl(task)}
          {closeControl(task)}
          {retryControl(task, view.runPanel)}
          {openControl(task.childSessionId, null, view.open)}
          {deleteControl(task)}
        </div>
      </div>
      {artifacts.length > 0
        ? (
            <div className="orch-expand" data-open={isExpanded ? 'true' : 'false'}>
              <div>
                <div className="orch-artifact-list">
                  {artifacts.map((item, index) => {
                    const itemTone = item.exists === false ? 'bad' : 'good'
                    return (
                      <DotRow key={`${item.path}:${index}`} tone={itemTone}>
                        {/* 点路径 = 在会话右侧栏打开预览（与产物库同一个入口）；缺失的文件不给点。 */}
                        <button
                          type="button"
                          className="orch-btn orch-btn--quiet orch-artifact-path orch-artifact-open"
                          title={item.exists === false ? `${item.path}（未找到）` : `在右侧栏预览 ${item.path}`}
                          disabled={item.exists === false}
                          onClick={act(() => void view.previewInSidebar(task.id, item.path))}
                        >{`${item.path}${item.exists === false ? '（未找到）' : ''}`}</button>
                        {item.label ? <span className="orch-muted">{item.label}</span> : null}
                      </DotRow>
                    )
                  })}
                </div>
              </div>
            </div>
          )
        : null}
      {task.question?.trim()
        ? (
            <div className="orch-question">
              <Icon name="alert" size={13} />
              <span>{`需要你：${task.question}${Array.isArray(task.options) && task.options.length > 0 ? `（${task.options.join(' / ')}）` : ''}`}</span>
            </div>
          )
          : null}
      {decisionControls(task, view.runPanel)}
    </article>
  )
}

// ---- P2-5（S9′）：官方 Team（只读）分区 ----
// 数据来自 snapshot.teamBoard（P2-4 的只读投影）：`enabled !== true` 时**整区不渲染**——
// 服务缺失/形状变了/Team 未开启都不该在面板上刷存在感（与 docs/compat.md「面板隐藏该分区」同口径）。
// 只有 `enabled === true`（Team 真的开着）但 `degraded` 有值（这次 listTasks 没读成）才给一条只读提示，
// 不假装没有。行内**没有任何按钮**：认领/完成只能在官方 Team 里做，插件绝不越权。
// 折叠壳复用抽屉的 detailSection（同一份 collapsedSections 状态），不另写一套可折叠 DOM。
export function BoardView() {
  const { snapshot } = usePanel()
  const board = snapshot === null ? null : snapshot.teamBoard
  if (board === null || board === undefined) return null
  if (board.enabled !== true) return null
  const degraded = board.degraded ?? null
  if (degraded !== null) {
    return <Banner tone="notice" icon="alert">{`官方 Team 板暂时读不到：${degraded.message || degraded.code}`}</Banner>
  }
  const rows = Array.isArray(board.rows) ? board.rows : []
  const body = rows.length === 0
    ? <div className="orch-muted">{'官方板上还没有任务。'}</div>
    : [
        ...rows.map(row => (
          <DotRow key={`board:${row.id}`} tone={toneOf(BOARD_TONE, row.status)}>
            <span className="orch-board-subject" title={row.subject || row.id}>{row.subject || row.id}</span>
            <Badge tone={toneOf(BOARD_TONE, row.status)}>{row.statusLabel || row.status || '未知'}</Badge>
            {row.owner ? <Chip title="官方板负责人">{`负责人 ${row.owner}`}</Chip> : null}
            {Array.isArray(row.blockedBy) && row.blockedBy.length > 0
              ? <Chip tone="warn" title={`被 ${row.blockedBy.join('、')} 挡住`}>{`等 ${row.blockedBy.length}`}</Chip>
              : null}
            <span className="orch-msg-at">{`rev ${row.revision ?? '-'}`}</span>
          </DotRow>
        )),
        <div key="board-note" className="orch-muted">{'官方板只读：任务由官方 Team 的成员认领与完成，插件不改官方状态。'}</div>,
      ]
  return detailSection(BOARD_SECTION, '官方 Team（只读）', `${rows.length} 条 · 只读`, body, { 'data-orch-board': 'true' })
}

// 列表区：骨架（首帧）→ 空态 → 任务卡。
export function ListView({ actions }) {
  const { snapshot, snapshotError, filter, query, expanded, detailTaskId, decisionScope } = usePanel()
  const { runPanel, open, openDetail, previewInSidebar } = actions
  const tasks = tasksOf(snapshot)
  const scoped = decisionScope ? composerDecisions(snapshot, decisionScope.sessionId).filter(row =>
    row.decision.kind === decisionScope.kind && (!decisionScope.taskId || row.id === decisionScope.taskId)) : tasks
  const visible = visibleTasksOf(scoped, filter, query)
  const view = { expanded, detailTaskId, runPanel, open, openDetail, previewInSidebar }
  if (snapshot === null) {
    if (snapshotError === null) return <SkeletonList rows={5} />
    return (
      <EmptyState
        icon="alert"
        title="任务数据还没就绪"
        hint="快照请求失败，点上面的「重试」重新拉取；也可以直接「打开主会话」进去看看。"
      />
    )
  }
  if (visible.length === 0) {
    return tasks.length === 0
      ? (
          <EmptyState
            icon="inbox"
            title="还没有任务"
            hint="在主会话里用 task_create 建第一个任务；面板会实时同步状态、依赖和产物。"
          />
        )
      : (
          <EmptyState
            icon="search"
            title="没有匹配的任务"
            hint="换个筛选项，或清空搜索框再试。"
            action={
              <button
                type="button" className="orch-btn orch-btn--ghost orch-btn--sm"
                onClick={() => { setFilter('all'); setQuery('') }}
              >{'清空筛选'}</button>
            }
          />
        )
  }
  return <div className="orch-list">{visible.map(task => renderTask(task, tasks, view))}</div>
}

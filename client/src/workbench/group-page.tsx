/**
 * 组工作台页（从 client/src/workbench.js 拆出）：看板 / 产物 / 关系图三个只读 tab + 组头动作 + dock。
 */
import { useState } from 'react'
import { BOARD_COLUMNS } from '../constants.ts'
import { groupBoard } from '../logic.ts'
import { Banner, Chip, EmptyState, Icon, SkeletonList } from '../ui.tsx'
import { ConfirmDialog } from '../views/confirm-dialog.tsx'
import { CONFIRM_COPY } from '../views/confirm-copy.ts'
import { GraphView } from './graph.tsx'
import { BOARD_EMPTY } from './shared.tsx'
import { TaskCard } from './task-card.tsx'
import type { ReactNode } from 'react'
import type { ResourceState } from '../views/tasks-panel/store.ts'
import type { GroupDetail } from '../types.ts'

export function GroupPage({ state, onBack, onReload, onOpenDetail, onPlan, onPreview, onCopy, dock, onOpenMain, onRename, onArchive }: {
  state: ResourceState<GroupDetail>
  onBack: () => unknown
  onReload: () => unknown
  onOpenDetail: (taskId: string) => unknown
  onPlan: (taskId: string, plannedAt: number | null) => unknown
  onPreview: (taskId: string, path: string) => unknown
  onCopy: (path: string) => unknown
  dock: ReactNode
  onOpenMain: () => unknown
  onRename: (groupId: string, name: string) => unknown
  onArchive: (groupId: string, archived: boolean) => unknown
}) {
  const [tab, setTab] = useState('board')
  const [renaming, setRenaming] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [archiveStep, setArchiveStep] = useState(0)
  if (state.data === null) {
    return (
      <div className="orch-wb-page">
        <button type="button" className="orch-btn orch-btn--ghost orch-wb-back" onClick={onBack}>
          <Icon name="chevron" size={14} />
          <span>{'返回任务组'}</span>
        </button>
        {state.error !== null
          ? <Banner tone="error" icon="alert" action={<button type="button" className="orch-btn orch-btn--sm" onClick={onReload}>{'重试'}</button>}>{`组读取失败：${state.error}`}</Banner>
          : <SkeletonList rows={4} />}
      </div>
    )
  }
  const group = state.data.group
  const tasks = state.data.tasks || []
  const columns = groupBoard(tasks, BOARD_COLUMNS)
  const artifacts = state.data.artifacts || []
  // 关系图节点 = 本组任务（补组名）+ 服务端解析的一层组外前置（虚线幽灵节点）。
  const graphNodes = tab !== 'graph' ? [] : [
    ...tasks.map(task => ({ ...task, groupName: group.name })),
    ...(Array.isArray(state.data.graph?.external) ? state.data.graph.external : [])
      .filter(row => !tasks.some(task => task.id === row.id))
      .map(row => ({ ...row, external: true, groupName: row.groupName || row.groupId || '未分组' })),
  ]
  return (
    <div className="orch-wb-page orch-wb-grouppage">
      <header className="orch-wb-grouphead">
        <div className="orch-wb-grouphead-main">
          <button type="button" className="orch-btn orch-btn--ghost orch-wb-back" onClick={onBack}>
            <Icon name="chevron" size={14} />
            <span>{'返回任务组'}</span>
          </button>
          <span className="orch-wb-gname orch-wb-gname--big">{group.name}</span>
          {group.archived ? <Chip>{'已归档'}</Chip> : null}
          <span className="orch-wb-grow" />
          <button type="button" className="orch-btn orch-btn--primary" onClick={onOpenMain}>{'打开主会话'}</button>
        </div>
        <div className="orch-wb-grouphead-sub">
          <span className="orch-muted">{group.goal || `组键 ${group.id}`}</span>
          <span className="orch-muted">{`${tasks.length} 个任务 · ${artifacts.length} 个产物`}</span>
          <span className="orch-wb-grow" />
          {group.canRename
            ? (renaming
                ? (
                    <span className="orch-wb-inline">
                      <input
                        className="orch-input" value={draftName} maxLength={40} aria-label="组名"
                        onChange={event => setDraftName(event.target.value)}
                        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); onRename(group.id, draftName); setRenaming(false) } }}
                      />
                      <button type="button" className="orch-btn orch-btn--primary" onClick={() => { onRename(group.id, draftName); setRenaming(false) }}>{'保存'}</button>
                      <button type="button" className="orch-btn orch-btn--ghost" onClick={() => setRenaming(false)}>{'取消'}</button>
                    </span>
                  )
                : (
                    <button type="button" className="orch-btn orch-btn--ghost" onClick={() => { setDraftName(group.name); setRenaming(true) }}>{'重命名'}</button>
                  ))
            : null}
          {group.canArchive
            ? <button type="button" className="orch-btn orch-btn--ghost" onClick={() => setArchiveStep(1)}>{group.archived ? '取消归档' : '归档'}</button>
            : null}
        </div>
        {group.canArchive && archiveStep === 1
          ? (
              <ConfirmDialog
                title={group.archived ? '取消归档这个组？' : CONFIRM_COPY.archive[0]}
                note={CONFIRM_COPY.archive[1]}
                confirmLabel={group.archived ? '确认取消归档' : '确认归档'}
                onConfirm={() => { setArchiveStep(0); onArchive(group.id, !group.archived) }}
                onCancel={() => setArchiveStep(0)}
              />
            )
          : null}
      </header>
      <div className="orch-wb-split">
        <div className="orch-wb-main">
          <div className="orch-wb-tabs" role="tablist" aria-label="组视图">
            <button type="button" role="tab" aria-selected={tab === 'board'} className={tab === 'board' ? 'orch-wb-tab is-on' : 'orch-wb-tab'} onClick={() => setTab('board')}>{'看板'}</button>
            <button type="button" role="tab" aria-selected={tab === 'artifacts'} className={tab === 'artifacts' ? 'orch-wb-tab is-on' : 'orch-wb-tab'} onClick={() => setTab('artifacts')}>{`产物 ${artifacts.length}`}</button>
            <button type="button" role="tab" aria-selected={tab === 'graph'} className={tab === 'graph' ? 'orch-wb-tab is-on' : 'orch-wb-tab'} onClick={() => setTab('graph')}>{'关系图'}</button>
          </div>
          {tasks.length === 0
            ? <EmptyState icon="inbox" title="这个组还没有任务" hint="让协调者按这个组派单：task_create({ group: '…' })。" />
            : null}
          {tab === 'board' && tasks.length > 0
            ? (
                <div className="orch-wb-board">
                  {columns.map(column => (
                    <section key={column.key} className="orch-wb-column" data-tone={column.tone} aria-label={column.label}>
                      <header className="orch-wb-colidx">
                        <span>{column.label}</span>
                        <span className="orch-wb-navcount">{String(column.count)}</span>
                      </header>
                      <div className="orch-wb-colbody">
                        {column.count === 0 ? <div className="orch-muted orch-wb-colempty">{BOARD_EMPTY[column.key] || '这一列是空的'}</div> : null}
                        {column.tasks.map(task => (
                          <TaskCard key={task.id} task={task} tasks={tasks} onOpenDetail={onOpenDetail} onPlan={onPlan} />
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )
            : null}
          {tab === 'artifacts'
            ? (artifacts.length === 0
                ? <EmptyState icon="folder" title="这个组还没有产物" hint="子会话回报时带的产物会出现在这里。" />
                : (
                    <div className="orch-wb-main">
                      {artifacts.map(artifact => (
                        <div key={`${artifact.taskId}:${artifact.path}`} className="orch-wb-arow">
                          <Icon name="folder" size={14} />
                          <span className="orch-wb-aname" title={artifact.path}>{artifact.path.split(/[\\/]/).pop()}</span>
                          <span className="orch-wb-ameta" title={artifact.path}>{artifact.taskTitle}</span>
                          <span className="orch-wb-aactions">
                            {/* 合并入口：「预览」在会话右侧栏打开（与「右侧栏」同能力，取 inline=false 那一路：
                                组页没有行内预览落点，不能假装打开成功）。 */}
                            <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" title="在会话右侧栏打开（离开当前页；返回面板回到看板）" onClick={() => onPreview(artifact.taskId, artifact.path)}>{'预览'}</button>
                            <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={() => onCopy(artifact.path)}>{'复制路径'}</button>
                          </span>
                        </div>
                      ))}
                    </div>
                  ))
            : null}
          {tab === 'graph' && graphNodes.length > 0
            ? <GraphView tasks={graphNodes} truncated={state.data.graph?.truncated === true} onOpenDetail={onOpenDetail} />
            : null}
        </div>
        {dock}
      </div>
    </div>
  )
}

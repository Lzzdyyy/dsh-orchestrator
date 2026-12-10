/**
 * 任务组页：组卡网格 + 未分组虚拟卡 + 页面层的归档确认弹层。
 */
import { useState } from 'react'
import { TONE_COLOR } from '../constants.ts'
import { planWhenLabel } from '../logic.ts'
import { Badge, Banner, Chip, EmptyState, Icon, SkeletonList } from '../ui.tsx'
import { ConfirmDialog } from '../views/confirm-dialog.tsx'
import { CONFIRM_COPY } from '../views/confirm-copy.ts'
import { percent } from './shared.tsx'
import type { ResourceState } from '../views/tasks-panel/store.ts'
import type { GroupsBody } from '../api.ts'
import type { GroupSummary } from '../types.ts'

// ---- 任务组（组卡网格）----
// 组卡只留「头部 / 目标 / 进度 / 统计 / 下次排期」五行；重命名与归档收进卡底操作条
// （展开时卡高 +32），不再把表单塞进卡片中间。归档要二次确认（唯一实现 ConfirmDialog）。
// 0.37.1：确认弹层挂在**页面层**（GroupsPage），不再挂在卡里——卡是 role=button 且已归档卡带
// opacity 0.6，弹层挂在卡里会被整块调暗、且点弹窗正文会冒泡成「打开这个组」（层级与交互双错）。
export function GroupCard({ group, onOpen, onRename, onAskArchive }: {
  group: GroupSummary
  onOpen: (groupId: string) => unknown
  onRename: (groupId: string, name: string) => unknown
  onAskArchive: (group: GroupSummary) => unknown
}) {
  const [menu, setMenu] = useState(false)
  const [draft, setDraft] = useState(group.name)
  const counts = group.counts || {}
  const donePercent = percent(counts.done || 0, counts.total || 0)
  return (
    <div
      className="orch-wb-gcard"
      data-archived={group.archived ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      onClick={() => onOpen(group.id)}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(group.id) } }}
    >
      <div className="orch-wb-ghead">
        <span className="orch-wb-gdot" style={{ background: group.color ? `var(--dsw-alias-state-business-primary, #4d6bfe)` : TONE_COLOR.info }} />
        <span className="orch-wb-gname" title={group.name}>{group.name}</span>
        {group.archived ? <Chip>{'已归档'}</Chip> : null}
        {(group.automationCount ?? 0) > 0
          ? <Chip title="这个组挂了几条自动化"><Icon name="bolt" size={10} />{`${group.automationActiveCount}/${group.automationCount}`}</Chip>
          : null}
        <span className="orch-wb-grow" />
        <button
          type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
          title="重命名 / 归档" aria-label="重命名或归档这个组" aria-expanded={menu}
          onClick={event => { event.stopPropagation(); setMenu(!menu) }}
        ><Icon name="menu" size={14} /></button>
      </div>
      <div className="orch-wb-gmeta">{group.goal || `组键 ${group.id}`}</div>
      <div className="orch-wb-gbar" aria-hidden="true"><span style={{ width: `${donePercent}%` }} /></div>
      <div className="orch-wb-gstats">
        <span>{`${counts.done || 0}/${counts.total || 0} 完成`}</span>
        {(counts.delivered ?? 0) > 0 ? <Badge tone="warn">{`待确认 ${counts.delivered}`}</Badge> : null}
        {(counts.active ?? 0) > 0 ? <Badge tone="info">{`在跑 ${counts.active}`}</Badge> : null}
        {(counts.failed ?? 0) > 0 ? <Badge tone="bad">{`失败 ${counts.failed}`}</Badge> : null}
      </div>
      <div className="orch-wb-gfoot">
        <span>{group.nextPlannedAt ? `下次排期 ${planWhenLabel(group.nextPlannedAt)}` : '未排期'}</span>
        <span>{`产物 ${group.artifactCount || 0}`}</span>
        {group.virtual ? <span className="orch-muted">{'未命名'}</span> : null}
      </div>
      {menu
        ? (
            <form
              className="orch-wb-gactbar"
              onClick={event => event.stopPropagation()}
              onSubmit={event => { event.preventDefault(); onRename(group.id, draft); setMenu(false) }}
            >
              <input
                className="orch-input" value={draft} maxLength={40} aria-label="组名"
                onChange={event => setDraft(event.target.value)}
              />
              <button type="submit" className="orch-btn orch-btn--primary orch-btn--sm">{'保存'}</button>
              <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={() => { setDraft(group.name); setMenu(false) }}>{'取消'}</button>
              <span className="orch-wb-grow" />
              <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={() => { setMenu(false); onAskArchive(group) }}>
                {group.archived ? '取消归档…' : '归档…'}
              </button>
            </form>
          )
        : null}
    </div>
  )
}

export function GroupsPage({ state, onReload, onOpen, onRename, onArchive, ungrouped }: {
  state: ResourceState<GroupsBody>
  onReload: () => unknown
  onOpen: (groupId: string) => unknown
  onRename: (groupId: string, name: string) => unknown
  onArchive: (groupId: string, archived: boolean) => unknown
  ungrouped: GroupsBody['ungrouped'] | undefined
}) {
  // 归档确认的待办组（null = 没有弹层）。状态挂在页面层，弹层才能渲染在页面根上（不进卡、不吃卡的 opacity）。
  const [pendingArchive, setPendingArchive] = useState<GroupSummary | null>(null)
  if (state.data === null) {
    return state.error !== null
      ? <Banner tone="error" icon="alert" action={<button type="button" className="orch-btn orch-btn--sm" onClick={onReload}>{'重试'}</button>}>{`组读取失败：${state.error}`}</Banner>
      : <SkeletonList rows={4} />
  }
  if (state.error !== null) {
    return <Banner tone="error" icon="alert" action={<button type="button" className="orch-btn orch-btn--sm" onClick={onReload}>{'重试'}</button>}>{`组读取失败（显示上一次结果）：${state.error}`}</Banner>
  }
  const groups = state.data.groups || []
  if (groups.length === 0) {
    return (
      <EmptyState
        icon="folder"
        title="还没有任务组"
        hint="组来自 task_create({ group })，让协调者按组派单。"
        action={<button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={onReload}>{'刷新'}</button>}
      />
    )
  }
  return (
    <>
      <div className="orch-wb-groups">
        {groups.map(group => (
          <GroupCard key={group.id} group={group} onOpen={onOpen} onRename={onRename} onAskArchive={setPendingArchive} />
        ))}
        {ungrouped !== null && ungrouped !== undefined && ungrouped.total > 0
          ? (
              // 虚拟卡只报数：不是真实组，点进去也没有可打开的空 id（旧行为是停在骨架屏）。
              <div className="orch-wb-gcard" data-virtual="true">
                <div className="orch-wb-ghead">
                  <span className="orch-wb-gdot" style={{ background: TONE_COLOR.muted }} />
                  <span className="orch-wb-gname">{'未分组'}</span>
                  <span className="orch-wb-grow" />
                </div>
                <div className="orch-wb-gmeta">{'没有 group 的任务（不落库、不可改名）'}</div>
                <div className="orch-wb-gstats">
                  <span>{`共 ${ungrouped.total}`}</span>
                  {ungrouped.delivered > 0 ? <Badge tone="warn">{`待确认 ${ungrouped.delivered}`}</Badge> : null}
                  {ungrouped.active > 0 ? <Badge tone="info">{`在跑 ${ungrouped.active}`}</Badge> : null}
                  {ungrouped.failed > 0 ? <Badge tone="bad">{`失败 ${ungrouped.failed}`}</Badge> : null}
                </div>
              </div>
            )
          : null}
      </div>
      {pendingArchive === null
        ? null
        : (
            <ConfirmDialog
              title={pendingArchive.archived ? '取消归档这个组？' : CONFIRM_COPY.archive[0]}
              note={CONFIRM_COPY.archive[1]}
              confirmLabel={pendingArchive.archived ? '确认取消归档' : '确认归档'}
              onConfirm={() => { const target = pendingArchive; setPendingArchive(null); onArchive(target.id, !target.archived) }}
              onCancel={() => setPendingArchive(null)}
            />
          )}
    </>
  )
}

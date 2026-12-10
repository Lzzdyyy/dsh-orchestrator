/**
 * 工作台 v1（P11，按视图拆出）：五页渲染 + 顶部页签。
 *
 * 五份数据源与页码都在 store（由 use-workbench-data.js 写入）；写动作与 loader 由根组件按组件
 * 嵌套传进来。总览页把「指标卡 + 筛选轨 + 官方板 + 列表/产物库」收进一页，行为与改版前一致。
 */
import { dateKeyOf, plannedOnDay } from '../../logic.ts'
import {
  AutomationsPage, Dock, GroupPage, GroupsPage, OverviewPage, PageNav, ReviewPage, SchedulePage,
} from '../../workbench.ts'
import { ArtifactView } from './artifacts.tsx'
import { Metrics, Rail } from './chrome.tsx'
import { inboxCountOf, tasksOf } from './selectors.ts'
import { setGroupId, setMonthAnchor, setPage, setResource, setReviewDays, usePanel } from './store.ts'
import { BoardView, ListView } from './task-list.tsx'
import type { PanelActions } from './actions.ts'

  // ---- 工作台 v1（P11）：五页渲染 ----
  // 总览沿用旧的「指标卡 + 筛选轨 + 列表 / 产物库」，把它们收进一页，行为与改版前一致。
export function WorkbenchPage({ actions }: { actions: PanelActions }) {
  const {
    snapshot, page, filter, groupId, detail, resources, reviewDays, monthAnchor, wbBusy,
  } = usePanel()
  const {
    groups: groupsState, group: groupState, calendar: calendarState,
    automation: automationState, review: reviewState,
  } = resources
  const {
    open, openDetail, handleOpenMain, openGroup, renameGroup, setGroupArchived, planTask,
    previewInSidebar, copyPath, openSchedules, createAutomationEntry, switchAutomation, removeAutomation,
    loadGroups, loadGroup, loadCalendar, loadAutomations, loadReview,
  } = actions
  const tasks = tasksOf(snapshot)

  const overviewPage = () => {
    const todayPlanned = plannedOnDay(tasks, dateKeyOf(Date.now()))
    const rows = automationState.data?.rows ?? []
    const nextAutomation = rows.find(row => row.active === true && Number.isFinite(row.nextFireAt)) ?? rows[0] ?? null
    return (
      <div className="orch-wb" data-page="overview">
        <Metrics />
        <OverviewPage
          tasks={tasks}
          planned={todayPlanned}
          nextAutomation={nextAutomation}
          onOpenDetail={openDetail}
          onPage={setPage}
          list={(
            <div className="orch-wb-overviewlist">
              <div className="orch-wb-filters"><Rail /></div>
              <BoardView />
              {filter === 'artifacts' ? <ArtifactView actions={actions} /> : <ListView actions={actions} />}
            </div>
          )}
        />
      </div>
    )
  }

  const groupsPage = () => (
    <div className="orch-wb" data-page="groups">
      <GroupsPage
        state={groupsState}
        onReload={() => { void loadGroups() }}
        onOpen={openGroup}
        onRename={renameGroup}
        onArchive={setGroupArchived}
        ungrouped={groupsState.data?.ungrouped ?? null}
      />
    </div>
  )

  // dock 是只读镜像（没有输入框/发送按钮/批准入口）；notices 那条永远为空的死分支已删。
  const dock = () => (
    <Dock
      detail={detail}
      group={groupState.data?.group ?? null}
      onOpenSession={open}
      onJumpMain={handleOpenMain}
    />
  )

  const groupPageView = () => (
    <div className="orch-wb" data-page="group">
      <GroupPage
        state={groupState}
        onBack={() => setPage('groups')}
        onReload={() => { void loadGroup(groupId) }}
        onOpenDetail={openDetail}
        onPlan={planTask}
        onPreview={(taskId, path) => { void previewInSidebar(taskId, path, false) }}
        onCopy={path => { void copyPath(path) }}
        dock={dock()}
        onOpenMain={handleOpenMain}
        onRename={renameGroup}
        onArchive={setGroupArchived}
      />
    </div>
  )

  const schedulePage = () => (
    <div className="orch-wb" data-page="schedule">
      <SchedulePage
        state={calendarState}
        tasks={tasks}
        anchor={monthAnchor}
        onAnchor={setMonthAnchor}
        onPlan={planTask}
        onClearPlan={taskId => planTask(taskId, null)}
        onOpenDetail={openDetail}
        onReload={() => { void loadCalendar(monthAnchor) }}
      />
    </div>
  )

  const automationsPage = () => (
    <div className="orch-wb" data-page="automations">
      <AutomationsPage
        state={automationState}
        busy={wbBusy}
        onReload={() => { void loadAutomations() }}
        onCreate={createAutomationEntry}
        onOpenSchedules={openSchedules}
        onOpenSession={open}
        onToggle={switchAutomation}
        onDelete={removeAutomation}
      />
    </div>
  )

  const reviewPage = () => (
    <div className="orch-wb" data-page="review">
      <ReviewPage
        state={reviewState}
        days={reviewDays}
        onDays={setReviewDays}
        onReload={() => { void loadReview(reviewDays) }}
      />
    </div>
  )

  return page === 'overview' ? overviewPage()
    : page === 'groups' ? groupsPage()
      : page === 'group' ? groupPageView()
        : page === 'schedule' ? schedulePage()
          : page === 'automations' ? automationsPage()
            : reviewPage()
}

/** 顶部页签：当前页 + 三个计数（收件箱 / 组 / 自动化）。 */
export function WorkbenchNav() {
  const { snapshot, page, resources } = usePanel()
  const { groups: groupsState, automation: automationState } = resources
  const workbenchGroups = groupsState.data?.groups ?? []
  const inboxCount = inboxCountOf(snapshot)
  return (
    <PageNav
      page={page === 'group' ? 'groups' : page}
      onPage={next => {
        if (next === 'groups') {
          setGroupId(null)
          setResource('group', { data: null, error: null })
        }
        setPage(next)
      }}
      inboxCount={inboxCount}
      groupCount={workbenchGroups.length}
      automationCount={automationState.data?.rows?.length ?? 0}
    />
  )
}

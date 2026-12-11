/**
 * 排期页（从 client/src/workbench.js 拆出）：月历拖拽排期 + 右栏派生分组（下一条 / 待排期 / 进行中 / 待确认）。
 */
import { useState } from 'react'
import { pad } from '../../../packages/kernel/src/util.ts'
import { DEFAULT_PLAN_HOUR, WEEKDAY_LABELS } from '../constants.ts'
import {
  clockOf, monthGrid, nextPlannedTask, planStampOnDay, planWhenLabel, scheduleGroups, startOfMonth,
} from '../logic.ts'
import { Banner, Chip, Icon, SkeletonList } from '../ui.tsx'
import { DND_TYPE, statusBadge } from './shared.tsx'
import type { ResourceState } from '../views/tasks-panel/store.ts'
import type { CalendarBody } from '../api.ts'
import type { PanelTask } from '../types.ts'

// 排期页右栏是**派生分组**（待排期 / 进行中 / 待确认），不属于状态机：「待排期」只吃
// waiting_dep/pending 且没有计划日的任务；有计划日的只在月历与「下一条」出现。
// 拖拽语义不变：任一组的卡片都能拖到日历某天排期，拖回「待排期」或点「清除」取消（落点不按状态过滤）。
export function SchedulePage({ state, tasks, anchor, onAnchor, onPlan, onClearPlan, onOpenDetail, onReload }: {
  state: ResourceState<CalendarBody>
  tasks: PanelTask[]
  anchor: number
  onAnchor: (anchor: number) => unknown
  onPlan: (taskId: string, plannedAt: number) => unknown
  onClearPlan: (taskId: string) => unknown
  onOpenDetail: (taskId: string) => unknown
  onReload: () => unknown
}) {
  const [dragOver, setDragOver] = useState<string | null>(null)
  const grid = monthGrid(anchor, Date.now())
  const taskById = new Map(tasks.map(task => [task.id, task]))
  const byDay = new Map<string, NonNullable<CalendarBody['days']>[number]>()
  for (const day of (state.data?.days ?? [])) byDay.set(day.date, day)
  const groups = scheduleGroups(tasks)
  const next = nextPlannedTask(tasks, Date.now())
  const monthDays = [...byDay.keys()].filter(key => key.startsWith(`${grid.year}-${pad(grid.month + 1)}`))
  const monthTaskCount = monthDays.reduce((sum, key) => sum + (byDay.get(key)?.tasks.length ?? 0), 0)
  const monthAutomationCount = monthDays.reduce((sum, key) => sum + (byDay.get(key)?.automations.length ?? 0), 0)
  const dropOn = (key: string, event: { preventDefault: () => void; dataTransfer: { getData: (type: string) => string } }) => {
    event.preventDefault()
    setDragOver(null)
    const id = event.dataTransfer.getData(DND_TYPE)
    if (id === '') return
    const task = taskById.get(id)
    const stamp = planStampOnDay(key, task?.plannedAt, DEFAULT_PLAN_HOUR)
    if (stamp !== null && task !== undefined && task.canPlan !== false) onPlan(id, stamp)
  }
  return (
    <div className="orch-wb-page orch-wb-schedule">
      <header className="orch-wb-calhead">
        <button
          type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
          onClick={() => onAnchor(startOfMonth(new Date(grid.year, grid.month - 1, 1).getTime()))}
          aria-label="上个月" title="上个月"
        ><Icon name="chevronLeft" size={14} /></button>
        <span className="orch-wb-calmonth">{grid.label}</span>
        <button
          type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
          onClick={() => onAnchor(startOfMonth(new Date(grid.year, grid.month + 1, 1).getTime()))}
          aria-label="下个月" title="下个月"
        ><Icon name="chevronRight" size={14} /></button>
        <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={() => onAnchor(startOfMonth(Date.now()))}>{'今天'}</button>
        <span className="orch-wb-grow" />
        <span className="orch-muted">{`本月排期 ${monthTaskCount} 条 · 自动化触发 ${monthAutomationCount} 次`}</span>
        <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={onReload}>{'刷新'}</button>
      </header>
      {state.error !== null
        ? <Banner tone="error" icon="alert" action={<button type="button" className="orch-btn orch-btn--sm" onClick={onReload}>{'重试'}</button>}>{`排期读取失败：${state.error}`}</Banner>
        : null}
      <div className="orch-wb-split">
        <div className="orch-wb-main">
          <div className="orch-wb-weekhead" aria-hidden="true">
            {WEEKDAY_LABELS.map(label => <span key={label}>{`周${label}`}</span>)}
          </div>
          {state.data === null
            ? <SkeletonList rows={4} />
            : (
                <div className="orch-wb-grid" role="grid" aria-label="排期月历">
                  {grid.cells.map(cell => {
                    const day = byDay.get(cell.key)
                    const items = day?.tasks ?? []
                    const automations = day?.automations ?? []
                    return (
                      <div
                        key={cell.key}
                        role="gridcell"
                        aria-label={`${cell.key}${items.length > 0 ? `，${items.length} 条排期` : '，没有排期'}`}
                        className="orch-wb-day"
                        data-outside={cell.inMonth ? 'false' : 'true'}
                        data-today={cell.isToday ? 'true' : 'false'}
                        data-over={dragOver === cell.key ? 'true' : 'false'}
                        onDragOver={event => { event.preventDefault(); setDragOver(cell.key) }}
                        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(current => (current === cell.key ? null : current)) }}
                        onDrop={event => dropOn(cell.key, event)}
                      >
                        <div className="orch-wb-dayhead">
                          <span className="orch-wb-daynum">{cell.day}</span>
                          <span className="orch-wb-grow" />
                          {automations.length > 0
                            ? <span className="orch-wb-dayauto" title={automations.map(row => `${row.title}（${row.timingText}）`).join('\n')}><Icon name="bolt" size={10} />{String(automations.length)}</span>
                            : null}
                        </div>
                        <div className="orch-wb-dayitems">
                          {items.slice(0, 2).map(item => (
                            <button
                              key={item.id} type="button" className="orch-wb-chip"
                              onClick={() => onOpenDetail(item.id)}
                              title={item.title}
                              aria-label={`${clockOf(item.plannedAt)}，打开任务 ${item.title}`}
                            >
                              <span className="orch-wb-chiptime">{clockOf(item.plannedAt)}</span>
                              <span className="orch-wb-chiptitle">{item.title}</span>
                            </button>
                          ))}
                          {items.length > 2 ? <span className="orch-muted orch-wb-more">{`还有 ${items.length - 2} 条`}</span> : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
        </div>
        <aside className="orch-wb-rail">
          {/* 右栏合成一张卡：下一条 + 三个派生分组，段间 1px 分隔（原来四张同权重卡各带卡头）。 */}
          <section className="orch-wb-card">
            <header className="orch-wb-cardhead"><span className="orch-wb-cardtitle">{'下一条'}</span></header>
            {next === null
              ? <div className="orch-muted">{'没有未来排期'}</div>
              : (
                  <button type="button" className="orch-wb-next" onClick={() => onOpenDetail(next.id)}>
                    <span className="orch-wb-nexttime">{planWhenLabel(next.plannedAt)}</span>
                    <span className="orch-wb-nexttitle">{next.title}</span>
                    {statusBadge(next.status)}
                  </button>
                )}
            {groups.map(group => (
              <div
                key={group.key}
                className={group.key === 'tray' ? 'orch-wb-trayseg orch-wb-tray' : 'orch-wb-trayseg'}
                aria-label={group.label}
                {...(group.key === 'tray'
                  ? {
                      onDragOver: event => event.preventDefault(),
                      onDrop: event => {
                        event.preventDefault()
                        const id = event.dataTransfer.getData(DND_TYPE)
                        if (id !== '') onClearPlan(id)
                      },
                    }
                  : {})}
              >
                <header className="orch-wb-cardhead">
                  <span className="orch-wb-cardtitle">{group.label}</span>
                  <span className="orch-muted">{group.count > group.tasks.length ? `${group.tasks.length} / ${group.count} 条` : `${group.count} 条`}</span>
                </header>
                {group.tasks.length === 0
                  ? <div className="orch-muted">{group.empty}</div>
                  : (
                      <div className="orch-wb-traylist">
                        {group.tasks.map(task => (
                          <div
                            key={task.id}
                            className="orch-wb-traycard"
                            draggable
                            onDragStart={event => { event.dataTransfer.setData(DND_TYPE, task.id); event.dataTransfer.effectAllowed = 'move' }}
                          >
                            <button type="button" className="orch-wb-ttitle" onClick={() => onOpenDetail(task.id)}>{task.title}</button>
                            <div className="orch-wb-tmeta">{statusBadge(task.status)}{task.groupId ? <Chip>{task.groupId}</Chip> : <Chip tone="muted">{'未分组'}</Chip>}</div>
                          </div>
                        ))}
                      </div>
                    )}
                {group.hint === null ? null : <div className="orch-muted">{group.hint}</div>}
              </div>
            ))}
          </section>
        </aside>
      </div>
    </div>
  )
}

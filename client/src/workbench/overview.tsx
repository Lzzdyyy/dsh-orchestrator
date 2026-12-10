/**
 * 工作台总览页：今日排期 + 下一条自动化 + 全量列表。
 */
import { clockOf, displayNameOf, planWhenLabel } from '../logic.ts'
import { Badge, EmptyState, Icon } from '../ui.tsx'
import { statusBadge } from './shared.tsx'
import type { AutomationRow, PanelTask } from '../types.ts'
import type { ReactNode } from 'react'

// ---- 总览：今天要做什么 → 下一条自动化 → 全量列表（列表由 views.js 传入） ----
// 信息优先级：等你决定（状态条）→ 今日排期 → 在跑 → 全量。空态只留一句人话 + 一个动作，
// 原来的整句说明书进 title（第一眼不读说明书）。
export function OverviewPage({ tasks, planned, nextAutomation, onOpenDetail, onPage, list }: {
  tasks: PanelTask[]
  planned: PanelTask[]
  nextAutomation: AutomationRow | null
  onOpenDetail: (taskId: string) => unknown
  onPage: (page: string) => unknown
  list: ReactNode
}) {
  return (
    <div className="orch-wb-page orch-wb-overview">
      <div className="orch-wb-cols">
        <section className="orch-wb-card">
          <header className="orch-wb-cardhead">
            <span className="orch-wb-cardtitle"><Icon name="calendar" size={14} />{'今日排期'}</span>
            <span className="orch-wb-grow" />
            <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => onPage('schedule')}>{'打开排期'}</button>
          </header>
          {planned.length === 0
            ? (
                <EmptyState
                  icon="calendar"
                  title="今天没有排期"
                  hint="到「排期」把任务拖到日历上，或点任务卡的「排期」。"
                  action={<button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => onPage('schedule')}>{'去排期'}</button>}
                />
              )
            : (
                <ul className="orch-wb-today">
                  {planned.map(task => (
                    <li key={task.id}>
                      <button type="button" className="orch-wb-todayrow" onClick={() => onOpenDetail(task.id)} title={displayNameOf(task, tasks)}>
                        <span className="orch-wb-todaytime">{clockOf(task.plannedAt)}</span>
                        <span className="orch-wb-todaytitle">{displayNameOf(task, tasks)}</span>
                        {statusBadge(task.status)}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
        </section>
        <section className="orch-wb-card">
          <header className="orch-wb-cardhead">
            <span className="orch-wb-cardtitle"><Icon name="bolt" size={14} />{'自动化'}</span>
            <span className="orch-wb-grow" />
            <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => onPage('automations')}>{'打开'}</button>
          </header>
          {nextAutomation === null
            ? (
                <EmptyState
                  icon="bolt"
                  title="没有到点的自动化"
                  hint="到「自动化」建一条：到点由协调者核对后派单。"
                  action={<button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => onPage('automations')}>{'去建一条'}</button>}
                />
              )
            : (
                <div className="orch-wb-nextauto">
                  <div className="orch-wb-nextauto-top">
                    <span>{nextAutomation.title}</span>
                    <Badge tone={nextAutomation.active ? 'info' : 'muted'}>{nextAutomation.active ? '启用' : '已暂停'}</Badge>
                  </div>
                  <div className="orch-wb-nextauto-meta">{nextAutomation.timingText}{nextAutomation.nextFireAt ? ` · 下次 ${planWhenLabel(nextAutomation.nextFireAt)}` : ' · 下次触发未知'}</div>
                </div>
              )}
        </section>
      </div>
      {list}
    </div>
  )
}

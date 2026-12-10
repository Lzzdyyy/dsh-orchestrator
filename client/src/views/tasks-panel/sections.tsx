/**
 * 可折叠区块壳：抽屉的十个区块与主区「官方 Team（只读）」分区共用同一份 collapsedSections。
 */
import type { ReactNode } from 'react'
import { Icon } from '../../ui.tsx'
import { toggleSection } from './controls.tsx'
import { panelStore } from './store.ts'

// 抽屉里的可折叠区块：标题是 button，带 aria-expanded；0fr↔1fr 过渡。
// 官方板只读分区也用这个壳（多传 attrs 挂 data-orch-board），折叠状态同源。
export const detailSection = (
  key: string,
  title: ReactNode,
  hint: ReactNode,
  body: ReactNode,
  attrs: Record<string, string> = {},
) => {
  const isCollapsed = panelStore.getState().collapsedSections.includes(key)
  return (
    <section key={key} {...attrs} className="orch-section" data-collapsed={isCollapsed ? 'true' : 'false'}>
      <button
        type="button" className="orch-section-head"
        aria-expanded={!isCollapsed}
        onClick={() => toggleSection(key)}
      >
        <Icon name="chevron" className="orch-chevron" />
        <span className="orch-section-title">{title}</span>
        {hint ? <span className="orch-section-hint">{hint}</span> : null}
      </button>
      <div className="orch-section-body-wrap">
        <div className="orch-section-body">
          <div className="orch-section-inner">{body}</div>
        </div>
      </div>
    </section>
  )
}

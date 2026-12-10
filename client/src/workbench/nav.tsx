/**
 * 工作台一级导航：六个页签 + 收件箱 / 组 / 自动化计数。
 */
import { Icon } from '../ui.tsx'

// ---- 一级导航（工作台内部六页；不新开 main 面板）----
export function PageNav({ page, onPage, inboxCount, groupCount, automationCount }: {
  page: string
  onPage: (key: string) => unknown
  inboxCount: number
  groupCount: number
  automationCount: number
}) {
  return (
    <nav className="orch-wb-nav" aria-label="工作台页面">
      {([['overview', '总览', null], ['groups', '任务组', groupCount], ['schedule', '排期', null], ['automations', '自动化', automationCount], ['review', '复盘', null]] as [string, string, number | null][]).map(([key, label, count]) => (
        <button
          key={key}
          type="button"
          className="orch-wb-navitem"
          data-active={page === key ? 'true' : 'false'}
          aria-pressed={page === key}
          onClick={() => onPage(key)}
        >
          <Icon name={key === 'overview' ? 'inbox' : key === 'groups' ? 'folder' : key === 'schedule' ? 'calendar' : key === 'review' ? 'check' : 'bolt'} size={13} />
          <span>{label}</span>
          {key === 'overview' && inboxCount > 0 ? <span className="orch-wb-navcount" data-tone="warn">{String(inboxCount)}</span> : null}
          {key !== 'overview' && typeof count === 'number' && Number.isFinite(count) && count > 0 ? <span className="orch-wb-navcount">{String(count)}</span> : null}
        </button>
      ))}
    </nav>
  )
}

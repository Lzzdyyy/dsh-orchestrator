/**
 * 工作台一级导航（从 client/src/workbench.js 拆出）：六个页签 + 收件箱 / 组 / 自动化计数。
 */
export function createNav({ h, Icon }) {
  // ---- 一级导航（工作台内部六页；不新开 main 面板）----
  const PageNav = ({ page, onPage, inboxCount, groupCount, automationCount }) => (
    <nav className="orch-wb-nav" aria-label="工作台页面">
      {[['overview', '总览', null], ['groups', '任务组', groupCount], ['schedule', '排期', null], ['automations', '自动化', automationCount], ['review', '复盘', null]].map(([key, label, count]) => (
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
          {key !== 'overview' && Number.isFinite(count) && count > 0 ? <span className="orch-wb-navcount">{String(count)}</span> : null}
        </button>
      ))}
    </nav>
  )
  return PageNav
}

/**
 * 面板外壳的四个片段（按视图拆出）：顶部命令栏 / 指标卡 / 筛选轨 / 提示条。
 *
 * 状态读自面板 store，派生值走 selectors；只有「刷新 / 打开主会话」这类要打请求的动作由根组件
 * 按组件嵌套传进来。
 */
import { FILTERS, METRICS } from '../../constants.js'
import { Banner, Icon } from '../../ui.js'
import { act } from './controls.js'
import { coordinatorsOf, countsOf, inboxCountOf, mainSessionOf, mainStateOf, tasksOf } from './selectors.js'
import { setActionNotice, setConfirm, setCopyNotice, setFilter, setPage, setQuery, usePanel } from './store.js'

// ---- 第一段：顶部命令栏 + 概览卡 ----
export function Topbar({ actions }) {
  const { snapshot, query, refreshing, openingMain } = usePanel()
  const { refresh, handleOpenMain, sessionIdNow, dropCoordinator } = actions
  const mainSession = mainSessionOf(snapshot)
  const coordinators = coordinatorsOf(snapshot, sessionIdNow())
  const mainState = mainStateOf(mainSession, coordinators)
  const inboxCount = inboxCountOf(snapshot)
  return (
  <header className="orch-topbar">
    <div className="orch-brand">
      <span className="orch-brand-mark"><Icon name="sparkle" size={14} /></span>
      <span className="orch-title">{inboxCount > 0 ? `任务 · 待处理 ${inboxCount}` : '任务'}</span>
      <span
        className="orch-status"
        data-live={mainSession.live === true ? 'true' : 'false'}
        title={mainSession.id === null ? '还没有主会话' : `主会话编号 ${mainSession.id}`}
      ><span className="orch-status-dot" />{mainState}</span>
    </div>
    <div className="orch-topbar-actions">
      {/* 0.36.0：本会话在协调者名单里、且名单 > 1 时给「退出协调者」（二次确认走统一弹层）；
          只剩一个成员时不给——一键把名单清空只会让用户找不到协调者。 */}
      {coordinators.canLeave && typeof dropCoordinator === 'function'
        ? (
          <button
            type="button"
            className="orch-btn orch-btn--ghost orch-btn--sm"
            title="从协调者名单移除本会话（不影响任务记录；删首位则下一位升主）"
            onClick={act(() => setConfirm({ kind: 'leave' }))}
          >{'退出协调者'}</button>
        )
        : null}
      <label className="orch-search" title="按标题 / 引用 / 目录搜索">
        <Icon name="search" size={13} />
        <input
          type="search"
          value={query}
          placeholder="搜索任务"
          aria-label="搜索任务"
          onChange={event => setQuery(event.target.value)}
        />
      </label>
      <button
        type="button"
        className="orch-btn orch-btn--ghost"
        title="重新拉取台账快照"
        onClick={refresh}
        disabled={refreshing}
      >
        <Icon name="refresh" className={refreshing ? 'orch-spin' : undefined} />
        {refreshing ? '刷新中…' : '刷新'}
      </button>
      <button
        type="button"
        className="orch-btn orch-btn--primary"
        onClick={handleOpenMain}
        disabled={openingMain}
      >
        <Icon name="plus" />
        {openingMain ? '打开中…' : '打开主会话'}
      </button>
    </div>
  </header>
  )
}

export function Metrics() {
  const { snapshot, filter } = usePanel()
  const counts = countsOf(tasksOf(snapshot))
  return (
  <div className="orch-metrics">
    {METRICS.map(([value, label]) => (
      <button
        key={value}
        type="button"
        className="orch-metric"
        data-active={filter === value ? 'true' : 'false'}
        data-tone={value === 'failed' ? 'bad' : value === 'done' ? 'good' : value === 'waiting' || value === 'questions' ? 'warn' : 'info'}
        onClick={() => setFilter(value)}
      >
        <span className="orch-metric-value">{String(counts[value] || 0)}</span>
        <span className="orch-metric-label">{label}</span>
      </button>
    ))}
  </div>
  )
}

// ---- 第二段：筛选轨 + 列表 ----
export function Rail() {
  const { snapshot, filter } = usePanel()
  const counts = countsOf(tasksOf(snapshot))
  return (
  <nav className="orch-rail" aria-label="任务筛选">
    {FILTERS.map(([value, label]) => (
      <button
        key={value}
        type="button"
        className="orch-rail-item"
        data-active={filter === value ? 'true' : 'false'}
        aria-pressed={filter === value}
        onClick={() => setFilter(value)}
      >
        <Icon
          name={value === 'artifacts' ? 'folder'
            : value === 'waiting' || value === 'questions' ? 'inbox'
              : value === 'failed' ? 'alert'
                : value === 'done' ? 'check' : 'clock'}
          size={13}
        />
        <span className="orch-rail-label">{label}</span>
        <span className="orch-rail-count">{String(value === 'all' ? counts.all : counts[value] || 0)}</span>
      </button>
    ))}
  </nav>
  )
}

// 提示条（0.37.0 收敛）：同类合并、一页最多 3 条（错误 1 / 通知 1 / 信息 1）。
// 多条同义提示并成语义并集（用「；」连接），动作留在各自那一档的第一个可做动作上。
// 快照错误与动作错误分开记（动作失败不能被写成「任务数据暂不可用」——旧的「台账暂不可用：${snapshotError}」口径不变，只把词换成人话）。
export function Alerts({ actions }) {
  const { snapshot, snapshotError, actionError, actionNotice, copyNotice, openedMain } = usePanel()
  const { refresh } = actions
  const mainSession = mainSessionOf(snapshot)
  const { questions, waiting } = countsOf(tasksOf(snapshot))
  const inboxFilter = questions > 0 ? 'questions' : 'waiting'
  const errors = [
    snapshotError === null ? null : `任务数据暂不可用：${snapshotError}`,
    actionError,
  ].filter(item => item !== null && item !== undefined)
  const notices = [
    actionNotice,
    questions > 0 ? `有 ${questions} 个待回答任务` : null,
    waiting > 0 ? `有 ${waiting} 个待你决定的任务` : null,
    snapshot !== null && mainSession.id === null ? '还没有主会话：点右上角「打开主会话」。' : null,
  ].filter(item => item !== null && item !== undefined)
  const infos = [
    copyNotice,
    openedMain ? '主会话已就绪；若仍停在 Bot 会话里，请从左侧会话列表打开「主会话」。' : null,
  ].filter(item => item !== null && item !== undefined)
  const rows = []
  if (errors.length > 0) {
    rows.push(<Banner key="error" tone="error" icon="alert" action={<button type="button" className="orch-btn orch-btn--sm" onClick={refresh}>{'重试'}</button>}>{errors.join('；')}</Banner>)
  }
  if (notices.length > 0) {
    rows.push(
      <Banner
        key="notice" tone="notice" icon="inbox"
         action={questions + waiting > 0
           ? <button type="button" className="orch-btn orch-btn--sm" onClick={() => { setPage('overview'); setFilter(inboxFilter) }}>{'查看'}</button>
          : <button type="button" className="orch-btn orch-btn--sm" onClick={() => setActionNotice(null)}>{'知道了'}</button>}
      >{notices.join('；')}</Banner>,
    )
  }
  if (infos.length > 0) {
    rows.push(<Banner key="info" tone="info" icon="copy" action={<button type="button" className="orch-btn orch-btn--sm" onClick={() => setCopyNotice(null)}>{'知道了'}</button>}>{infos.join('；')}</Banner>)
  }
  return rows.length === 0 ? null : <div className="orch-stack orch-stack--sm">{rows}</div>
}

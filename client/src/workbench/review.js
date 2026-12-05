/**
 * 复盘页（从 client/src/workbench.js 拆出，P11 阶段 3）：只用既有时间戳 + 产物路径 + messages 条数，
 * 不新增埋点、不读产物内容。
 */
import { REVIEW_DAYS } from '../constants.js'
import { durationLabel } from './shared.js'

export function createReviewPage({ h, Icon, Chip, EmptyState, Banner, SkeletonList }) {
  // ---- 复盘（P11 阶段 3）：只用既有时间戳 + 产物路径 + messages 条数，不新增埋点、不读产物内容 ----
  // 0.37.0：同一个数字只印一遍（原「窗口 7 天：交付 0 · 确认 0 · 失败 0 · 消息 0 条」与下面三个数字卡重复）；
  // 数字排不套卡（去掉卡里套卡），空窗口只给一张卡 + 一个空态。
  const ReviewPage = ({ state, days, onDays, onReload }) => {
    const data = state.data
    const retry = <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={onReload}>{'重试'}</button>
    const head = (
      <header className="orch-wb-cardhead">
        <span className="orch-wb-cardtitle"><Icon name="check" size={14} />{'复盘'}</span>
        <span className="orch-wb-grow" />
        {REVIEW_DAYS.map(value => (
          <button
            key={value} type="button"
            className={days === value ? 'orch-btn orch-btn--primary orch-btn--sm' : 'orch-btn orch-btn--ghost orch-btn--sm'}
            aria-pressed={days === value} onClick={() => onDays(value)}
          >{`最近 ${value} 天`}</button>
        ))}
        <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={onReload}>{'刷新'}</button>
      </header>
    )
    if (data === null) {
      return (
        <div className="orch-wb-page" data-page="review">
          <section className="orch-wb-card">
            {head}
            {state.error !== null
              ? <Banner tone="error" icon="alert" action={retry}>{`复盘读取失败：${state.error}`}</Banner>
              : <SkeletonList rows={2} />}
          </section>
        </div>
      )
    }
    const empty = data.delivered === 0 && data.failed === 0 && data.groups.length === 0
    const top = data.failures.length === 0 ? 1 : data.failures[0].count
    return (
      <div className="orch-wb-page" data-page="review">
        <section className="orch-wb-card">
          {head}
          {state.error !== null
            ? <Banner tone="error" icon="alert" action={retry}>{`复盘读取失败（显示上一次结果）：${state.error}`}</Banner>
            : null}
          {empty
            ? (
                <EmptyState
                  icon="check"
                  title="这段时间没有交付或失败"
                  hint="窗口内创建或交付的任务才会进入复盘。"
                  action={retry}
                />
              )
            : (
                <div className="orch-wb-rstats">
                  <div className="orch-wb-rstat"><b>{String(data.delivered)}</b><span>{'交付'}</span></div>
                  <div className="orch-wb-rstat"><b>{String(data.accepted)}</b><span>{'确认'}</span></div>
                  <div className="orch-wb-rstat"><b>{durationLabel(data.avgDeliverMs)}</b><span>{'平均创建 → 交付'}</span></div>
                </div>
              )}
          <div className="orch-wb-details">{`最近 ${data.days} 天 · 按创建与交付时间统计`}</div>
        </section>
        <section className="orch-wb-card">
          <header className="orch-wb-cardhead">
            <span className="orch-wb-cardtitle">{`失败归因 · ${data.failed} 条`}</span>
            <span className="orch-wb-grow" />
            <span className="orch-wb-details">{'按错误首行归类'}</span>
          </header>
          {data.failures.length === 0
            ? <div className="orch-muted">{'这段时间没有失败任务'}</div>
            : data.failures.map(row => (
                <div key={row.reason} className="orch-wb-bar">
                  <span className="orch-wb-barlabel" title={row.reason}>{row.reason}</span>
                  <span className="orch-wb-barline">
                    <span className="orch-wb-bartrack">
                      <span style={{ width: `${Math.max(4, Math.round((row.count / top) * 100))}%` }} />
                    </span>
                    <span className="orch-wb-details">{String(row.count)}</span>
                  </span>
                </div>
              ))}
        </section>
        <section className="orch-wb-card">
          <header className="orch-wb-cardhead">
            <span className="orch-wb-cardtitle">{`产物类型 · ${data.artifacts.length} 类`}</span>
            <span className="orch-wb-grow" />
            <span className="orch-wb-details">{'按扩展名，不读文件内容'}</span>
          </header>
          {data.artifacts.length === 0
            ? <div className="orch-muted">{'这段时间没有登记产物'}</div>
            : (
                <div className="orch-wb-chips">
                  {data.artifacts.map(row => <Chip key={row.ext}>{`${row.ext} ×${row.count}`}</Chip>)}
                </div>
              )}
        </section>
        <section className="orch-wb-card">
          <header className="orch-wb-cardhead">
            <span className="orch-wb-cardtitle">{'组维度排行'}</span>
            <span className="orch-wb-grow" />
            <span className="orch-wb-details">{'这段时间有活动的组'}</span>
          </header>
          {data.groups.length === 0
            ? <div className="orch-muted">{'这段时间没有组活动'}</div>
            : data.groups.map((row, index) => (
                <div key={row.id || 'ungrouped'} className="orch-wb-autorow orch-wb-rankrow">
                  <span className="orch-wb-details">{String(index + 1)}</span>
                  <span className="orch-wb-automain">{row.name}</span>
                  <span className="orch-wb-gstats">{`交付 ${row.delivered} · 失败 ${row.failed} · 共 ${row.total}`}</span>
                </div>
              ))}
        </section>
      </div>
    )
  }
  return ReviewPage
}

/**
 * 工作台右侧只读 dock：任务 / 组上下文，没有输入框、没有发送按钮。
 */
import { planWhenLabel } from '../logic.ts'
import { Badge } from '../ui.tsx'
import { statusBadge } from './shared.tsx'
import type { DetailBody } from '../api.ts'
import type { GroupSummary } from '../types.ts'

// 只读 dock：没有输入框、没有发送按钮、也没有「批准计划」入口——派单与追问问协调者。
// 正文固定顺序：身份 → 状态 → 问题 → 最近 3 条；页脚压成一行（「只读」两字保留）。
export function Dock({ detail, group, onOpenSession, onJumpMain }: {
  detail?: DetailBody | null
  group?: GroupSummary | null
  onOpenSession: (sessionId: string) => unknown
  onJumpMain: () => unknown
}) {
  const task = detail?.task ?? null
  const messages = Array.isArray(detail?.messages) ? detail.messages.slice(-3) : []
  return (
    <aside className="orch-wb-dock" aria-label="任务上下文（只读）">
      <header className="orch-wb-dockhead">
        <span className="orch-wb-cardtitle">{'上下文'}</span>
        <span className="orch-muted">{'只读'}</span>
      </header>
      <div className="orch-wb-dockbody">
        {task === null && (group === null || group === undefined) ? <div className="orch-muted">{'点任务卡或组卡看这里的上下文。'}</div> : null}
        {task !== null
          ? (
              <div className="orch-stack orch-stack--sm">
                <div className="orch-wb-docktitle">{task.title}</div>
                <div className="orch-card-meta">
                  {statusBadge(task.status)}
                  <span className="orch-msg-at">{`引用 ${task.ref || '—'}`}</span>
                </div>
                {task.question
                  ? (
                      <div className="orch-wb-question">
                        <div className="orch-kv-key">{'它在等你决定'}</div>
                        <div className="orch-text">{task.question}</div>
                        {Array.isArray(task.options) && task.options.length > 0
                          ? <ul className="orch-ul">{task.options.map((option, index) => <li key={index}>{option}</li>)}</ul>
                          : null}
                        <div className="orch-muted">{'回答走协调者的提问卡，这里不能代答。'}</div>
                      </div>
                    )
                  : null}
                {messages.length === 0
                  ? <div className="orch-muted">{'还没有消息记录。'}</div>
                  : (
                      <ul className="orch-wb-msgs">
                        {messages.map(message => (
                          <li key={message.seq} className="orch-msg">
                            <div className="orch-card-meta">
                              <span className="orch-msg-at">{planWhenLabel(message.at)}</span>
                              <span>{message.kind}</span>
                            </div>
                            <div className="orch-msg-text">{message.text}</div>
                          </li>
                        ))}
                      </ul>
                    )}
                {task.target ? <button type="button" className="orch-btn orch-btn--sm" onClick={() => onOpenSession(task.target ?? '')}>{'打开子会话'}</button> : null}
              </div>
            )
          : null}
        {task === null && group !== null && group !== undefined
          ? (
              <div className="orch-stack orch-stack--sm">
                <div className="orch-wb-docktitle">{group.name}</div>
                <div className="orch-muted">{group.goal || `组键 ${group.id}`}</div>
                <div className="orch-card-meta">
                  <Badge tone="good">{`完成 ${group.counts?.done}`}</Badge>
                  <Badge tone="info">{`在跑 ${group.counts?.active}`}</Badge>
                  <Badge tone="warn">{`待确认 ${group.counts?.delivered}`}</Badge>
                </div>
              </div>
            )
          : null}
      </div>
      <footer className="orch-wb-dockfoot">
        <div className="orch-muted">{'只读 · 派单与追问问协调者。'}</div>
        <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={onJumpMain}>{'到主会话说'}</button>
      </footer>
    </aside>
  )
}

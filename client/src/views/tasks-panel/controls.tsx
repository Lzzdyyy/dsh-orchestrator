/**
 * 任务动作按钮（按视图拆出）：停止 / 重派 / 确认交付 / 删除 / 打开子会话。
 *
 * 状态（busy 与四类确认态）读自面板 store；真正发请求的动作（runPanel / open）由调用方按组件
 * 嵌套传进来——按钮自己不再闭包宿主 props，拆成视图后谁渲染谁传。
 */
import type { ReactNode } from 'react'
import { Icon } from '../../ui.tsx'
import type { PanelTask } from '../../types.ts'
import type { PanelActions } from './actions.ts'
import { panelStore, setCollapsedSections, setConfirm, setExpanded } from './store.ts'

/** 在途动作键（形如 `stop:tk-1`）；按钮渲染时现读，不进闭包。 */
const busyOf = () => panelStore.getState().busy

// 事件处理器：卡内按钮先 stopPropagation，避免点按钮又触发卡片「打开详情」。
/** 卡内按钮的事件：只要求 stopPropagation（React 的 MouseEvent 结构上满足）。 */
export type ClickEvent = { stopPropagation?: () => void } | null

export const act = (handler: (event: ClickEvent) => unknown) => (event: ClickEvent): void => {
  if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation()
  handler(event)
}

// 折叠区开关：键出现在 collapsedSections 里就是收起。抽屉区块与官方板分区共用一份状态。
export const toggleSection = (key: string) => setCollapsedSections(current => (
  current.includes(key) ? current.filter(item => item !== key) : [...current, key]
))

// 卡片上「产物 N」的展开开关：展开的任务 id 记在 store 的 expanded 里（跨视图共用）。
export const toggleArtifacts = (id: string) => setExpanded(current => (
  current.includes(id) ? current.filter(item => item !== id) : [...current, id]
))

// props 键序/键名与迁移前一致（快照按 props 序列化顺序比对）。
// 停止：按钮只负责「打开确认弹层」，真正发请求在弹层的确认回调里（唯一实现见 ConfirmDialog）。
export const stopControl = (task: PanelTask): ReactNode => {
  const busy = busyOf()
  if (task.status === 'done' || task.status === 'cancelled' || task.status === 'orphaned') return null
  return (
    <button
      key="stop" type="button" className="orch-btn orch-btn--sm orch-btn--danger"
      title="停止子会话（需要二次确认）"
      disabled={busy === `stop:${task.id}`}
      onClick={act(() => setConfirm({ kind: 'stop', taskId: task.id }))}
    >
      <Icon name="stop" />
      {busy === `stop:${task.id}` ? '停止中…' : '停止'}
    </button>
  )
}

// 重派：能力表里 retryable 的状态（failed / orphaned / waiting_user）都给按钮——
// waiting_user 的落点选项里写着「retry 重派新任务」，按钮必须真能点。
export const retryControl = (task: PanelTask, runPanel: PanelActions['runPanel']): ReactNode => {
  const busy = busyOf()
  return (task.status === 'failed' || task.status === 'orphaned' || task.status === 'waiting_user')
  ? (
    <button
      key="retry" type="button" className="orch-btn orch-btn--sm"
      title="用同一份 brief 重派"
      disabled={busy === `retry:${task.id}`}
      onClick={act(() => void runPanel('retry', task.id))}
    >
      <Icon name="retry" className={busy === `retry:${task.id}` ? 'orch-spin' : undefined} />
      {busy === `retry:${task.id}` ? '重派中…' : '重派'}
    </button>
  )
  : null
}

// 确认交付（delivered → done）：与工具 task_message action:close 同源，服务端 closeGate 下发 canClose。
// done 不可逆，所以与停止/删除同一套确认弹层。
export const closeControl = (task: PanelTask | null | undefined): ReactNode => {
  const busy = busyOf()
  if (task === null || task === undefined || task.canClose !== true) return null
  if (task.status === 'done') return null
  return (
    <button
      key="close" type="button" className="orch-btn orch-btn--sm"
      title="确认这条已交付任务完成（done，不可逆）"
      disabled={busy === `close:${task.id}`}
      onClick={act(() => setConfirm({ kind: 'close', taskId: task.id }))}
    >
      <Icon name="check" />
      {'确认交付'}
    </button>
  )
}

// 删除任务（连同 messages/notifications 级联清理）：只有终态任务显示（canDelete 由服务端判定）。
// 删除不可恢复，二次确认走同一个弹层。
export const deleteControl = (task: PanelTask | null | undefined): ReactNode => {
  const busy = busyOf()
  const deletable = task !== null && task !== undefined && task.canDelete === true
  if (!deletable) return null
  return (
    <button
      key="delete" type="button" className="orch-btn orch-btn--sm orch-btn--danger"
      title="从任务记录里删除这条任务与它的消息/通知（需要二次确认）"
      disabled={busy === `delete:${task.id}`}
      onClick={act(() => setConfirm({ kind: 'delete', taskId: task.id }))}
    >
      <Icon name="trash" />
      {'删除'}
    </button>
  )
}

export const openControl = (sessionId: string | null, label: string | null | undefined, open: (id: string | null) => unknown): ReactNode => (
  <button
    key={`open:${label || 'child'}`} type="button" className="orch-btn orch-btn--sm"
    disabled={sessionId === null || sessionId === undefined}
    onClick={act(() => open(sessionId))}
  >
    <Icon name="external" />
    {label || '打开子会话'}
  </button>
)

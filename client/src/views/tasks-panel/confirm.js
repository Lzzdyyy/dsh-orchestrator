/**
 * 统一确认弹层：四类任务动作 + 退出协调者的二次确认（状态在 store，渲染挂在面板 shell 根上）。
 */
import { CONFIRM_COPY } from '../confirm-copy.js'
import { ConfirmDialog } from '../confirm-dialog.js'
import { setConfirmClose, setConfirmDelete, setConfirmLeave, setConfirmStop, usePanel } from './store.js'

// 统一确认弹层：状态在面板这一层（四类任务动作），渲染在 shell 根上（居中、盖住抽屉与列表）。
export function PanelConfirm({ actions }) {
  const { busy, confirmStop, confirmClose, confirmDelete, confirmLeave } = usePanel()
  const { runPanel, leaveCoordinator } = actions
  const pick = (open, kind, label, actionId, done) => {
    if (open === null || open === false) return null
    const [title, note] = CONFIRM_COPY[kind]
    const id = typeof open === 'string' ? open : null
    const busyNow = id !== null && busy === `${actionId}:${id}`
    return (
      <ConfirmDialog
        title={title}
        note={note}
        confirmLabel={busyNow ? '处理中…' : label}
        danger={kind !== 'leave' && kind !== 'close'}
        busy={busyNow}
        onConfirm={() => { if (done !== undefined) done() }}
        onCancel={() => { if (kind === 'leave') setConfirmLeave(false); else if (kind === 'stop') setConfirmStop(null); else if (kind === 'close') setConfirmClose(null); else setConfirmDelete(null) }}
      />
    )
  }
  return pick(confirmStop, 'stop', '确认停止', 'stop', () => void runPanel('stop', confirmStop))
    ?? pick(confirmClose, 'close', '确认交付', 'close', () => void runPanel('close', confirmClose))
    ?? pick(confirmDelete, 'delete', '确认删除', 'delete', () => void runPanel('delete', confirmDelete))
    ?? pick(confirmLeave, 'leave', '确认退出', 'leave', () => void leaveCoordinator())
}

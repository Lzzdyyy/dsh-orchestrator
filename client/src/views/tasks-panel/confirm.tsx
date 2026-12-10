/**
 * 统一确认弹层：四类任务动作 + 退出协调者的二次确认（状态在 store，渲染挂在面板 shell 根上）。
 */
import { CONFIRM_COPY } from '../confirm-copy.ts'
import type { PanelActions } from './actions.ts'
import { ConfirmDialog } from '../confirm-dialog.tsx'
import { setConfirm, usePanel } from './store.ts'

/** 弹层主按钮文案（kind → 按钮字样）。 */
const CONFIRM_LABEL: Readonly<Record<string, string>> = Object.freeze({
  stop: '确认停止',
  close: '确认交付',
  delete: '确认删除',
  leave: '确认退出',
})

// 统一确认弹层：状态在面板这一层（四类任务动作），渲染在 shell 根上（居中、盖住抽屉与列表）。
export function PanelConfirm({ actions }: { actions: PanelActions }) {
  const { busy, confirm } = usePanel()
  const { runPanel, leaveCoordinator } = actions
  if (confirm === null) return null
  const { kind, taskId = null } = confirm
  const [title, note] = CONFIRM_COPY[kind] ?? CONFIRM_COPY.stop
  // 三类任务动作的 actionId 就是 kind（`busy` 形如 `stop:tk-1`）；退出协调者没有在途动作。
  const busyNow = taskId !== null && busy === `${kind}:${taskId}`
  return (
    <ConfirmDialog
      title={title}
      note={note}
      confirmLabel={busyNow ? '处理中…' : (CONFIRM_LABEL[kind] ?? '')}
      danger={kind !== 'leave' && kind !== 'close'}
      busy={busyNow}
      onConfirm={() => {
        if (kind === 'leave') void leaveCoordinator()
        else void runPanel(kind, taskId)
      }}
      onCancel={() => setConfirm(null)}
    />
  )
}

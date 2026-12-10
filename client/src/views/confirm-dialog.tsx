/**
 * 唯一确认弹层（0.37.0 收敛）：照宿主弹层形态——card-fill + 圆角 12 + elevation-prominent，
 * 标题 13/600 一行、说明 13/400 label-secondary 一行、按钮右对齐（次 ghost 左、主 primary 30 高）。
 * 键盘：打开后焦点落「取消」；Tab / Shift+Tab 在两个按钮间循环；Esc = 取消；关闭后焦点归还触发按钮。
 */
import { useEffect, useRef } from 'react'
import type { KeyboardEvent } from 'react'

export interface ConfirmDialogProps {
  title: string
  note: string
  confirmLabel: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => unknown
  onCancel: () => unknown
}

export function ConfirmDialog({ title, note, confirmLabel, danger, busy, onConfirm, onCancel }: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const confirmRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const previous = typeof document === 'undefined' ? null : document.activeElement
    const node = cancelRef.current
    if (node !== null && typeof node.focus === 'function') node.focus()
    return () => { if (previous instanceof HTMLElement && typeof previous.focus === 'function') previous.focus() }
  }, [])
  // Tab / Shift+Tab 在两个按钮之间循环（只有两个按钮，用 ref 就够，不必扫 DOM）。
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); return }
    if (event.key !== 'Tab') return
    const first = cancelRef.current
    const last = confirmRef.current
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (event.shiftKey === true && active === first) { event.preventDefault(); last?.focus() }
    else if (event.shiftKey !== true && active === last) { event.preventDefault(); first?.focus() }
  }
  return (
    <div className="orch-dialog-layer">
      <div className="orch-scrim" data-open="true" aria-hidden="true" onClick={onCancel} />
      <section className="orch-dialog" role="alertdialog" aria-modal="true" aria-label={title} onKeyDown={onKeyDown}>
        <h2 className="orch-dialog-title">{title}</h2>
        <p className="orch-dialog-note">{note}</p>
        <div className="orch-dialog-actions">
          <button ref={cancelRef} type="button" className="orch-btn orch-btn--ghost orch-btn--lg" onClick={onCancel} disabled={busy}>{'取消'}</button>
          <button
            type="button"
            ref={confirmRef}
            className={danger === true ? 'orch-btn orch-btn--lg orch-btn--danger-solid' : 'orch-btn orch-btn--lg orch-btn--primary'}
            onClick={onConfirm}
            disabled={busy}
          >{confirmLabel}</button>
        </div>
      </section>
    </div>
  )
}


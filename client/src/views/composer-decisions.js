import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { readSnapshot } from '../api.js'
import { composerDecisions } from '../logic.js'
import { useSnapshotPoll } from './tasks-panel/use-snapshot-poll.js'

export function ComposerDecisions({ sessionId, readSessionId, subscribeSession, mainView, open }) {
  const current = useSyncExternalStore(subscribeSession, readSessionId)
  const role = useSyncExternalStore(mainView.subscribe, mainView.getSnapshot)
  const active = Boolean(sessionId && current === sessionId && role === 'main')
  const [snapshot, setSnapshot] = useState(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef(null)
  const load = useCallback(async signal => {
    try {
      const next = await readSnapshot(signal)
      if (!signal.aborted) setSnapshot(next)
      return true
    } catch {
      if (!signal.aborted) setSnapshot(null)
      return false
    }
  }, [sessionId])
  useSnapshotPoll(load, active)
  useEffect(() => {
    setSnapshot(null)
    setBusy(false)
    return () => pending.current?.abort()
  }, [active, sessionId])

  const rows = active ? composerDecisions(snapshot, sessionId) : []
  if (rows.length === 0) return null
  const choose = async (kind, task) => {
    if (pending.current || readSessionId() !== sessionId) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    try {
      const next = await readSnapshot(controller.signal)
      if (controller.signal.aborted || readSessionId() !== sessionId) return
      setSnapshot(next)
      const matching = composerDecisions(next, sessionId).filter(row => row.decision.kind === kind)
      if (task ? matching.some(row => row.id === task.id && row.decision.version === task.decision.version) : matching.length > 0) {
        open(next, { sessionId, kind, taskId: task?.id }, task?.decision.version)
      }
    } catch {
      if (!controller.signal.aborted) setSnapshot(null)
    } finally {
      pending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const single = rows.length === 1 ? rows[0] : null
  return <div className="orch-composer-decisions" role="group" aria-label="任务待办">
    {single && <span className="orch-composer-task" title={single.title}>{single.title}</span>}
    {['delivery', 'continue_readonly'].map(kind => {
      const count = rows.filter(row => row.decision.kind === kind).length
      return count > 0 && <button key={kind} type="button" className="orch-btn orch-btn--sm" disabled={busy}
        onClick={() => choose(kind, single)}>
        {single ? (kind === 'delivery' ? '确认交付' : '查看放行请求') : `${kind === 'delivery' ? '待确认交付' : '待放行'} ${count}`}
      </button>
    })}
  </div>
}

import { createHash } from 'node:crypto'
import { panelFailure } from '../action-errors.js'
import { addMessage, clearTaskQuestion, getTask, incrementAttempts, markReportExpected, transition } from '../ledger.js'

export function decisionOf(task, db) {
  let kind
  if (task.status === 'delivered') kind = 'delivery'
  else if (task.status === 'waiting_auth') kind = 'authorization'
  else if (task.status === 'waiting_user') {
    if (task.plan_first) kind = 'plan'
    else if (task.question_kind) kind = task.question_kind
    else kind = task.question ? 'question' : 'manual'
  } else return null
  const request = ['question', 'continue_readonly'].includes(kind) && db
    ? db.prepare("SELECT phase, actor, message_id FROM decision_requests WHERE task_id = ? AND version = ? AND action = 'answer' AND phase != 'failed'").get(task.id, task.question_version)
    : undefined
  const acceptedOnly = request?.phase === 'received' && request.actor === 'host_ui:user' && request.message_id === null
  const phase = acceptedOnly ? 'accepted' : request?.phase
  return {
    kind,
    version: task.question_version,
    phase: phase ?? 'pending',
    ownerSessionId: task.coordinator_session ?? null,
    capabilities: phase === undefined ? kind === 'question' ? ['answer', 'forward', 'delegate']
      : ['delivery', 'continue_readonly'].includes(kind) ? ['release'] : [] : [],
    ...(kind === 'plan' ? { manualReason: '当前宿主不开放计划自动批准或受保护续派。' } : {}),
    ...(acceptedOnly ? { manualReason: '人类答复已接纳，但没有入箱回执，可在任务详情查看。' } : {}),
  }
}

export function sameDecisionGeneration(current, previous) {
  return Boolean(current) && current.status === previous.status && current.target === previous.target
    && current.question_version === previous.question_version && current.coordinator_session === previous.coordinator_session
}

export function requiresDecisionAction(task) {
  const kind = decisionOf(task)?.kind
  return kind === 'question' || kind === 'continue_readonly'
}

export function createDecisionRunner({ db, sendAnswer, ownerAgent, askOwner, delegateOwner, policy, canContinue, releaseDelivery, autoPermit }) {
  const findAnswer = keys => db.prepare(`SELECT actor, digest, phase, message_id FROM decision_requests
    WHERE task_id = ? AND version = ? AND action = 'answer' AND request_id = ?`).get(...keys)
  const answerResult = (taskId, row) => ({ ok: true, taskId, state: row?.actor === 'host_ui:user' && !row.message_id ? 'accepted' : 'received' })
  const currentQuestion = (current, task) => sameDecisionGeneration(current, task)
    && !current.delivery_pending && decisionOf(current)?.kind === 'question'

  const handoff = async ({ taskId, version, requestId, action, actor, signal }) => {
    const task = getTask(db, String(taskId ?? ''))
    if (!task) return panelFailure('TASK_NOT_FOUND', { taskId })
    if (actor.kind === 'owner' && (action !== 'forward' || actor.sessionId !== task.coordinator_session || policy() === 'take_over')) return panelFailure('DECISION_ACTOR_DENIED')
    const decision = decisionOf(task, db)
    const keys = [task.id, version, action, requestId.trim()]
    const actorKey = actor.kind === 'owner' ? `owner:${actor.sessionId}` : actor.kind
    const answerKey = action === 'forward' ? `forward:${createHash('sha256').update(keys[3]).digest('hex')}` : undefined
    const state = db.prepare('SELECT actor, phase FROM decision_requests WHERE task_id = ? AND version = ? AND action = ? AND request_id = ?').get(...keys)
    if (state?.actor && state.actor !== actorKey) return panelFailure('REQUEST_CONFLICT')
    if (action === 'forward' && state?.phase === 'received') {
      const answer = findAnswer([task.id, version, answerKey])
      if (answer?.phase === 'received' && answer.actor === 'host_ui:user') return { ...answerResult(task.id, answer), already: true }
      if (decision?.version !== version || decision.kind !== 'question' || !answer) return panelFailure('QUESTION_STALE')
      return panelFailure(answer.phase === 'failed' ? 'DELIVERY_FAILED' : 'DELIVERY_UNCONFIRMED')
    }
    if (decision?.version !== version) return panelFailure('QUESTION_STALE')
    if (decision.kind !== 'question' || decision.phase !== 'pending' || task.delivery_pending) return panelFailure('DECISION_MANUAL_ONLY')
    const owner = ownerAgent?.(task.coordinator_session)
    if (!owner) return panelFailure('OWNER_OFFLINE')
    const run = action === 'forward' ? askOwner : delegateOwner
    if (typeof run !== 'function') return panelFailure('DELIVERY_FAILED')
    if (state?.phase === 'received') return { ok: true, taskId: task.id, state: 'submitted', already: true }
    if (state?.phase === 'skipped') return { ok: true, taskId: task.id, state: 'skipped', already: true }
    if (state?.phase === 'failed') return panelFailure('DELIVERY_FAILED')
    const reserved = db.prepare(`INSERT OR IGNORE INTO decision_requests
      (task_id, version, action, request_id, actor, digest, phase) SELECT ?, ?, ?, ?, ?, '', 'sending'
      WHERE NOT EXISTS (SELECT 1 FROM decision_requests WHERE task_id = ? AND version = ? AND action IN (?, 'forward') AND phase IN ('sending','unknown'))`)
      .run(...keys, actorKey, ...keys.slice(0, 3))
    if (!reserved.changes) return panelFailure('DELIVERY_UNCONFIRMED')
    const record = phase => db.prepare('UPDATE decision_requests SET phase = ? WHERE task_id = ? AND version = ? AND action = ? AND request_id = ?').run(phase, ...keys)
    let reply
    try {
      if (!sameDecisionGeneration(getTask(db, task.id), task) || ownerAgent(task.coordinator_session) !== owner
        || (actor.kind === 'policy' && policy() !== actor.policy)) {
        record('failed')
        return panelFailure('QUESTION_STALE')
      }
      reply = await run(task, owner, signal, { canForward: policy() !== 'take_over' })
    } catch (error) {
      const refused = error?.code === 'NO_PROVIDER'
      record(refused ? 'failed' : 'unknown')
      return panelFailure(refused ? 'DELIVERY_FAILED' : 'DELIVERY_UNCONFIRMED')
    }
    if (action === 'forward' && (typeof reply !== 'string' || !reply.trim())) {
      record('skipped')
      return { ok: true, taskId: task.id, state: 'skipped' }
    }
    record('received')
    if (action === 'delegate') return { ok: true, taskId: task.id, state: 'submitted' }
    if (!currentQuestion(getTask(db, task.id), task)) return panelFailure('QUESTION_STALE')
    return runDecision({ taskId, version, actor: { kind: 'user' }, signal, text: reply, requestId: answerKey }, true)
  }

  const update = (keys, phase, messageId = null) => db.prepare(`UPDATE decision_requests
    SET phase = ?, message_id = ? WHERE task_id = ? AND version = ? AND action = 'answer' AND request_id = ?`)
    .run(phase, messageId, ...keys)

  async function runDecision({ taskId, version, requestId, action = 'answer', actor, text, signal }, fromHostUI = false) {
    const release = action === 'release'
    const answer = release ? '请在原只读权限下继续任务。不要修改文件、授权或执行待确认操作。' : typeof text === 'string' ? text.trim() : ''
    if (!Number.isSafeInteger(version) || version < 0 || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128 || (action === 'answer' && !answer)) {
      return panelFailure('INVALID_DECISION')
    }
    if (action === 'forward' || action === 'delegate') return handoff({ taskId, version, requestId, action, actor, signal })
    if (!release && action !== 'answer') return panelFailure('DECISION_MANUAL_ONLY')
    const task = getTask(db, String(taskId ?? ''))
    if (!task) return panelFailure('TASK_NOT_FOUND', { taskId })
    if (release && actor.kind !== 'user' && actor.kind !== 'auto') return panelFailure('DECISION_ACTOR_DENIED')
    if (!release && actor.kind !== 'user' && (actor.sessionId !== task.coordinator_session || policy() === 'forward_all')) return panelFailure('DECISION_ACTOR_DENIED')
    if (!release && actor.kind !== 'user' && !ownerAgent?.(actor.sessionId)) return panelFailure('OWNER_OFFLINE')
    const keys = [task.id, version, requestId.trim()]
    const actorKey = fromHostUI ? 'host_ui:user' : actor.kind === 'owner' ? `owner:${actor.sessionId}` : actor.kind
    if (release && (task.status === 'delivered' || task.status === 'done')) return releaseDelivery(task, version, keys[2], actorKey,
      () => actor.kind === 'user' || autoPermit(actor.revision))
    const digest = createHash('sha256').update(answer).digest('hex')
    const previous = findAnswer(keys)
    if (previous) {
      if (previous.actor !== actorKey || previous.digest !== digest) return panelFailure('REQUEST_CONFLICT')
      if (previous.phase === 'received') return { ...answerResult(task.id, previous), already: true }
      return panelFailure(previous.phase === 'failed' ? 'DELIVERY_FAILED' : 'DELIVERY_UNCONFIRMED')
    }
    const decision = decisionOf(task)
    if (decision?.version !== version) return panelFailure('QUESTION_STALE')
    const kind = release ? 'continue_readonly' : 'question'
    if (decision.kind !== kind || task.delivery_pending || (release && !canContinue(task))) return panelFailure('DECISION_MANUAL_ONLY')
    const canSend = task.target && typeof sendAnswer === 'function'
    if (!fromHostUI && !canSend) return panelFailure('DELIVERY_FAILED')
    const reserved = db.prepare(`INSERT OR IGNORE INTO decision_requests
      (task_id, version, action, request_id, actor, digest, phase) VALUES (?, ?, 'answer', ?, ?, ?, 'sending')`)
      .run(...keys, actorKey, digest)
    if (!reserved.changes) return panelFailure('DELIVERY_UNCONFIRMED')

    let messageId
    let deliveryCode = canSend ? 'DELIVERY_UNCONFIRMED' : 'DELIVERY_FAILED'
    try {
      if (canSend) messageId = await sendAnswer(task, answer, signal, () => {
        const current = getTask(db, task.id)
        return sameDecisionGeneration(current, task) && !current.delivery_pending && decisionOf(current)?.kind === kind
          && (release ? canContinue(current) && (actor.kind === 'user' || autoPermit(actor.revision))
            : actor.kind === 'user' || (policy() !== 'forward_all' && Boolean(ownerAgent?.(actor.sessionId))))
      })
    } catch (error) {
      const code = error?.code
      const known = ['WRITE_DOMAIN_DENIED', 'COORDINATOR_OFFLINE', 'QUESTION_STALE', 'PLAN_PROTECTION_UNAVAILABLE'].includes(code)
      if (!fromHostUI || code === 'QUESTION_STALE') {
        update(keys, known ? 'failed' : 'unknown')
        return panelFailure(code === 'COORDINATOR_OFFLINE' ? 'OWNER_OFFLINE'
          : code === 'QUESTION_STALE' || code === 'PLAN_PROTECTION_UNAVAILABLE' ? code : known ? 'DELIVERY_FAILED' : 'DELIVERY_UNCONFIRMED')
      }
      if (known) deliveryCode = code
    }
    const acceptedOnly = typeof messageId !== 'string' || !messageId
    if (acceptedOnly) {
      if (!fromHostUI) {
        update(keys, 'unknown')
        return panelFailure('DELIVERY_UNCONFIRMED')
      }
      if (!currentQuestion(getTask(db, task.id), task)) {
        update(keys, 'failed')
        return panelFailure('QUESTION_STALE')
      }
      messageId = null
    }
    db.exec('SAVEPOINT decision_answer')
    try {
      update(keys, 'received', messageId)
      const rendered = acceptedOnly ? `宿主问答已接纳（无入箱回执）：${answer}` : release ? '只读继续已入箱' : '普通问题答复已入箱'
      const source = fromHostUI ? 'host_ui' : actor.kind === 'user' ? 'panel' : actor.kind
      addMessage(db, task.id, { kind: 'decision', rendered, meta: { version, actor: fromHostUI ? 'user' : actorKey, source, messageId,
        ...(acceptedOnly ? { deliveryCode } : {}) } })
      const current = getTask(db, task.id)
      if (!acceptedOnly && sameDecisionGeneration(current, task) && decisionOf(current)?.kind === kind) {
        clearTaskQuestion(db, task.id)
        transition(db, task.id, 'running', { error: null })
        incrementAttempts(db, task.id)
        markReportExpected(db, task.id)
      }
      db.exec('RELEASE decision_answer')
    } catch {
      db.exec('ROLLBACK TO decision_answer; RELEASE decision_answer')
      return panelFailure('DELIVERY_UNCONFIRMED')
    }
    return answerResult(task.id, { actor: actorKey, message_id: messageId })
  }
  return input => runDecision(input)
}

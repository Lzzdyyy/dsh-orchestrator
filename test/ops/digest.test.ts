import test from 'node:test'
import assert from 'node:assert/strict'
import { openLedger, getSetting, setSetting } from '../../src/ledger.ts'
import { ensureDigest, DIGEST_SCHEDULE_KEY, DIGEST_SPEC_KEY } from '../../src/digest.ts'
import { tempDir } from '../helpers.ts'

/** 一次 create 的入参（schedule 服务按契约收宽，这里按用到的字段显式收窄便于断言）。 */
interface ScheduleRequest {
  title?: string
  target?: { kind?: string; sessionId?: string }
  timing?: { kind?: string; daily?: { time?: string; time_zone?: string } }
}

interface ScheduleEntry {
  id: string
  status: string
  target?: ScheduleRequest['target']
  timing?: ScheduleRequest['timing']
  title?: string
}

function fakeSchedule() {
  const entries = new Map<string, ScheduleEntry>()
  const createCalls: Array<{ request: ScheduleRequest; actor: string | undefined }> = []
  const editCalls: Array<{ id: string; action: string }> = []
  let next = 0
  return {
    entries,
    createCalls,
    editCalls,
    async create(request: Record<string, unknown>, actorSessionId?: string) {
      next += 1
      const id = `sch-${next}`
      const req = request as ScheduleRequest
      const entry: ScheduleEntry = { id, status: 'active', target: req.target, timing: req.timing, title: req.title }
      entries.set(id, entry)
      createCalls.push({ request: req, actor: actorSessionId })
      return entry
    },
    async view({ id }: { id: string }) {
      return entries.get(id) ?? { id, code: 'schedule_not_found' }
    },
    async edit({ id, action }: { id: string; action: string }) {
      editCalls.push({ id, action })
      entries.delete(id)
      return { id, deleted: true }
    },
  }
}

test('digestAt 未配置：不创建，且清掉已有 schedule', async () => {
  const db = await openLedger(tempDir())
  const schedule = fakeSchedule()
  schedule.entries.set('old', { id: 'old', status: 'active', target: { kind: 'session', sessionId: 's-1' } })
  setSetting(db, DIGEST_SCHEDULE_KEY, 'old')
  setSetting(db, DIGEST_SPEC_KEY, 'old-spec')
  const first = await ensureDigest({ schedule, db, mainSessionId: 's-1', config: { digestAt: '' } })
  assert.equal(first.ok, false)
  assert.equal(first.reason, 'disabled')
  assert.equal(schedule.createCalls.length, 0)
  assert.equal(getSetting(db, DIGEST_SCHEDULE_KEY), '')
  db.close()
})

test('配置 digestAt：创建一条 daily schedule，重复调用复用', async () => {
  const db = await openLedger(tempDir())
  const schedule = fakeSchedule()
  const config = { digestAt: '09:00', digestTimeZone: 'Asia/Shanghai' }
  const first = await ensureDigest({ schedule, db, mainSessionId: 's-1', config })
  assert.equal(first.ok, true)
  assert.equal(first.created, true)
  assert.equal(first.id, 'sch-1')
  const create = schedule.createCalls[0]
  assert.equal(create.request.timing?.kind, 'daily')
  assert.equal(create.request.timing?.daily?.time, '09:00')
  assert.equal(create.request.timing?.daily?.time_zone, 'Asia/Shanghai')
  assert.deepEqual(create.request.target, { kind: 'session', sessionId: 's-1' })
  assert.equal(create.actor, 's-1')
  assert.equal(getSetting(db, DIGEST_SCHEDULE_KEY), 'sch-1')
  assert.match(getSetting(db, DIGEST_SPEC_KEY) ?? '', /s-1\|09:00\|Asia\/Shanghai/)

  const second = await ensureDigest({ schedule, db, mainSessionId: 's-1', config })
  assert.equal(second.ok, true)
  assert.equal(second.created, false)
  assert.equal(second.id, 'sch-1')
  assert.equal(schedule.createCalls.length, 1)
  db.close()
})

test('主会话变化：删除旧 schedule，为目标重建', async () => {
  const db = await openLedger(tempDir())
  const schedule = fakeSchedule()
  const config = { digestAt: '09:00', digestTimeZone: 'Asia/Shanghai' }
  await ensureDigest({ schedule, db, mainSessionId: 's-1', config })
  const next = await ensureDigest({ schedule, db, mainSessionId: 's-2', config })
  assert.equal(next.ok, true)
  assert.equal(next.created, true)
  assert.equal(next.id, 'sch-2')
  assert.equal(schedule.editCalls.some(call => call.action === 'delete'), true)
  assert.equal(getSetting(db, DIGEST_SPEC_KEY)?.startsWith('s-2|'), true)
  db.close()
})

test('缺 schedule 服务时返回 no-schedule-service，不写 settings', async () => {
  const db = await openLedger(tempDir())
  const result = await ensureDigest({ schedule: undefined, db, mainSessionId: 's-1', config: { digestAt: '09:00' } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-schedule-service')
  assert.equal(getSetting(db, DIGEST_SCHEDULE_KEY), undefined)
  db.close()
})

import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { basename, join } from 'node:path'
import { tempDir } from '../helpers.ts'
import { openLedger, createTask, getSetting, getMainSessionId, setMainSessionId, getMainSessionPreset, setMainSessionPreset, setSetting, getCoordinatorIds, setCoordinatorIds } from '../../src/ledger.ts'
import { createMainSession, PRESET_ID } from '../../src/main-session.ts'
import type {
  MainSession, MainSessionAgent, MainSessionCoordinatorResult, MainSessionCreated, MainSessionDeps, MainSessionOpenResult,
  MainSessionPermissionPresetsService, MainSessionSession, MainSessionWorkspacesService,
} from '../../src/main-session.ts'
import { panelFailure } from '../../src/action-errors.ts'
import { onboardingKey } from '../../src/onboarding.ts'

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

const errorOf = (result: MainSessionOpenResult): string => (result.ok === false ? result.error : '')

type LogEntry = [string, Record<string, unknown> | undefined]
const detailOf = (entry: LogEntry | undefined): Record<string, unknown> => recordOf(foundOf(entry)[1])

/**
 * 收窄帮手（U11）：先断言成员，再返回收窄后的回执；调用方随后仍断言 `change` 等字段，
 * 避免帮手本身变成实现锁定。
 */
const unchangedOf = (result: MainSessionCoordinatorResult): Extract<MainSessionCoordinatorResult, { change: 'unchanged' }> => {
  assert.ok(result.ok === true && result.change === 'unchanged', '期望 unchanged 成功回执')
  if (result.ok !== true || result.change !== 'unchanged') throw new Error('期望 unchanged 成功回执')
  return result
}
const addedOf = (result: MainSessionCoordinatorResult): Extract<MainSessionCoordinatorResult, { change: 'added' }> => {
  assert.ok(result.ok === true && result.change === 'added', '期望 added 成功回执')
  if (result.ok !== true || result.change !== 'added') throw new Error('期望 added 成功回执')
  return result
}
const createdOf = (result: MainSessionCoordinatorResult): Extract<MainSessionCoordinatorResult, { change: 'created' }> => {
  assert.ok(result.ok === true && result.change === 'created', '期望 created 成功回执')
  if (result.ok !== true || result.change !== 'created') throw new Error('期望 created 成功回执')
  return result
}
const droppedOf = (result: MainSessionCoordinatorResult): Extract<MainSessionCoordinatorResult, { change: 'dropped' }> => {
  assert.ok(result.ok === true && result.change === 'dropped', '期望 dropped 成功回执')
  if (result.ok !== true || result.change !== 'dropped') throw new Error('期望 dropped 成功回执')
  return result
}
const failedCoordinatorOf = (result: MainSessionCoordinatorResult): Extract<MainSessionCoordinatorResult, { ok: false }> => {
  assert.equal(result.ok, false, '期望失败回执')
  if (result.ok !== false) throw new Error('期望失败回执')
  return result
}

/** open 回执收窄（U14）：成功成员共享 sessionId/created/agentPreset/onboardingError。 */
const openSuccessOf = (result: MainSessionOpenResult): Extract<MainSessionOpenResult, { ok: true }> => {
  assert.equal(result.ok, true, '期望打开成功')
  if (result.ok !== true) throw new Error('期望打开成功')
  return result
}
const reusedOpenOf = (result: MainSessionOpenResult): Extract<MainSessionOpenResult, { phase: 'reused' }> => {
  assert.ok(result.ok === true && result.phase === 'reused', '期望 reused 回执')
  if (result.ok !== true || result.phase !== 'reused') throw new Error('期望 reused 回执')
  return result
}
const reopenedOpenOf = (result: MainSessionOpenResult): Extract<MainSessionOpenResult, { phase: 'reopened' }> => {
  assert.ok(result.ok === true && result.phase === 'reopened', '期望 reopened 回执')
  if (result.ok !== true || result.phase !== 'reopened') throw new Error('期望 reopened 回执')
  return result
}
const failedOpenOf = (result: MainSessionOpenResult): Extract<MainSessionOpenResult, { ok: false }> => {
  assert.equal(result.ok, false, '期望打开失败')
  if (result.ok !== false) throw new Error('期望打开失败')
  return result
}

interface CreateRequest {
  workspaceId?: string
  agentPreset?: string
}

interface RenameRequest {
  sessionId: string
  title: string
}

interface SessionRecord {
  id: string
  header?: { id?: string, cwd?: unknown, agentPreset?: unknown }
}

/** 造 live agent（session 用已声明的变量，避开新鲜对象的多余字段检查）。 */
const agentOf = (id: string, session: SessionRecord = { id }): MainSessionAgent => ({ id, session })

interface AgentsFake {
  get: (id: unknown) => MainSessionAgent | undefined
}

interface ControllerFake {
  create: (options: CreateRequest) => Promise<MainSessionCreated>
  rename: (input: RenameRequest) => Promise<unknown>
}

interface Fake {
  created: CreateRequest[]
  renamed: RenameRequest[]
  workspacesCreated: Array<[string, string | undefined]>
  live: Set<string>
  agents: AgentsFake
  presetFor: (agent?: MainSessionAgent) => unknown
  sessionController: ControllerFake
  workspaces: MainSessionWorkspacesService
}

const fake = ({ live = new Set<string>() }: { live?: Iterable<string> } = {}): Fake => {
  const created: CreateRequest[] = []
  const renamed: RenameRequest[] = []
  const workspacesCreated: Array<[string, string | undefined]> = []
  const set = new Set<string>(live)
  return {
    created,
    renamed,
    workspacesCreated,
    live: set,
    agents: { get: id => set.has(String(id)) ? agentOf(String(id), { id: String(id) }) : undefined },
    presetFor: () => PRESET_ID,
    sessionController: {
      create: async request => { created.push(request); return { sessionId: 'session-main-new' } },
      rename: async request => { renamed.push(request) },
    },
    // 工作区 API 是位置参数：resolveByPath(path) 查、create(path, title?) 建。
    workspaces: {
      resolveByPath: async () => undefined,
      create: async (path, title) => { workspacesCreated.push([path, title]); return { id: 'ws-new' } },
    },
  }
}

/** 台账写失败（disk full）的假库：只回答 settings 的两条 SQL（仅桩 prepare，故单点扩宽为 DatabaseSync）。 */
const failingLedger = (): DatabaseSync => ({
  exec: (): void => {},
  prepare: (sql: string) => {
    if (sql.includes('SELECT value FROM settings')) return { get: (): undefined => undefined }
    if (sql.includes('INSERT INTO settings')) return { run: (): never => { throw new Error('disk full') } }
    throw new Error('unexpected SQL: ' + sql)
  },
} as unknown as DatabaseSync)

const ledger = (): Promise<DatabaseSync> => openLedger(tempDir('orch-main-'))

test('无主会话时创建（工作区 + 预设）并写台账', async () => {
  const db = await ledger()
  const f = fake()
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController,
    workspaces: f.workspaces, workspacePath: 'C:/ws', workspaceName: '指挥舱',
  })
  const result = await main.open()
  assert.deepEqual(result, {
    ok: true, phase: 'created', sessionId: 'session-main-new', created: true, agentPreset: undefined,
    onboardingError: null,
  })
  assert.equal(getMainSessionId(db), 'session-main-new')
  assert.equal(f.created[0].agentPreset, PRESET_ID)
  assert.equal('title' in f.created[0], false)
  assert.deepEqual(f.workspacesCreated, [['C:/ws', '指挥舱']])
  assert.deepEqual(f.renamed, [{ sessionId: 'session-main-new', title: '主会话' }])
  db.close()
})

test('已有指挥舱工作区时复用，不重复建', async () => {
  const db = await ledger()
  const f = fake()
  f.workspaces.resolveByPath = async path => (path === 'C:/ws' ? { id: 'ws-1' } : undefined)
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(openSuccessOf(result).created, true)
  assert.equal(f.created[0].workspaceId, 'ws-1')
  assert.deepEqual(f.workspacesCreated, [])
  db.close()
})

test('spawnProvider 不是 spawn 时拒绝创建并给可读原因', async () => {
  const db = await ledger()
  const f = fake()
  const main = createMainSession({ db, config: { spawnProvider: 'fork' }, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, false)
  assert.match(errorOf(result), /spawn/)
  assert.equal(f.created.length, 0)
  assert.equal(getMainSessionId(db), undefined)
  db.close()
})

test('主会话 live 时直接返回，不重复创建', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-main-old'] })
  f.agents.get = id => (id === 'session-main-old' ? agentOf('session-main-old') : undefined)
  setMainSessionId(db, 'session-main-old')
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, presetFor: f.presetFor, workspacePath: 'C:/ws' })
  const result = await main.open()
  const opened = openSuccessOf(result)
  assert.equal(opened.created, false)
  assert.equal(opened.sessionId, 'session-main-old')
  assert.equal(f.created.length, 0)
  db.close()
})

test('重启后（agent 没加载）点「打开主会话」：会话还在存储里就复用同一 id，不新建', async () => {
  const db = await ledger()
  const f = fake()
  const asked: string[] = []
  setCoordinatorIds(db, ['session-main-old', 'session-b'])
  setMainSessionPreset(db, PRESET_ID)
  const logs: LogEntry[] = []
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    persistence: { stat: async id => { asked.push(id); return { header: { id } } } },
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  const opened = openSuccessOf(result)
  assert.equal(opened.created, false, '不能让一次重启把主协调者换成新建的空会话')
  assert.equal(opened.sessionId, 'session-main-old')
  assert.equal(reusedOpenOf(result).cold, true)
  assert.equal(f.created.length, 0, '一个会话都不能建')
  assert.deepEqual(asked, ['session-main-old'], '只问台账首位那一条')
  assert.deepEqual(getCoordinatorIds(db), ['session-main-old', 'session-b'], '名单原样不动')
  // 改类型前的基线：reuse-cold 审计 detail 只带 sessionId/stored。
  assert.deepEqual(detailOf(logs.find(([event]) => event === 'main.session.reuse-cold')),
    { sessionId: 'session-main-old', stored: 'existing' })
  db.close()
})

test('台账首位的会话在存储里真的没了：原位重建（不把死 id 交给客户端）', async () => {
  const db = await ledger()
  const f = fake()
  setCoordinatorIds(db, ['session-gone', 'session-b'])
  setMainSessionPreset(db, PRESET_ID)
  const logs: LogEntry[] = []
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    persistence: { stat: async () => undefined },
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, true)
  assert.equal(result.sessionId, 'session-main-new')
  assert.deepEqual(getCoordinatorIds(db), ['session-main-new', 'session-b'], '原位替换首位，名单不增长')
  assert.ok(logs.some(([event, detail]) => event === 'main.session.recreate' && detail?.reason === 'session-missing'))
  db.close()
})

test('宿主没有 sessionPersistence（老宿主）：拿不准就复用台账 id，绝不新建第二个协调者', async () => {
  const db = await ledger()
  const f = fake()
  setCoordinatorIds(db, ['session-main-old'])
  setMainSessionPreset(db, PRESET_ID)
  const logs: LogEntry[] = []
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, false)
  assert.equal(result.sessionId, 'session-main-old')
  assert.equal(f.created.length, 0)
  assert.ok(logs.some(([event, detail]) => event === 'main.session.reuse-cold' && detail?.stored === 'unknown'))
  assert.deepEqual(detailOf(logs.find(([event]) => event === 'main.session.reuse-cold')),
    { sessionId: 'session-main-old', stored: 'unknown' })
  db.close()
})

test('主会话失效时重建；创建失败不写台账', async () => {
  const db = await ledger()
  const f = fake()
  f.sessionController.create = async () => { throw new Error('boom') }
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, false)
  assert.match(errorOf(result), /boom/)
  assert.equal(getMainSessionId(db), undefined)
  db.close()
})

test('创建成功但平台没回 sessionId：失败回执带 create-failed，不写台账', async () => {
  const db = await ledger()
  const f = fake()
  // 宿主没按契约回 sessionId（类型层已要求必填，这里模拟运行时越界回执）。
  f.sessionController.create = async request => { f.created.push(request); return {} as unknown as MainSessionCreated }
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspacePath: 'C:/ws' })
  const result = await main.open()
  const failed = failedOpenOf(result)
  assert.equal(failed.code, 'create-failed')
  assert.match(failed.error, /没有返回 sessionId/)
  assert.equal(getMainSessionId(db), undefined)
  assert.equal(f.created.length, 1)
  db.close()
})

test('0.36.0：首位（主协调者）失效时原位替换，其余名单成员原样保留、名单长度不变', async () => {
  const db = await ledger()
  setCoordinatorIds(db, ['session-dead', 'session-b', 'session-c'])
  const f = fake({ live: ['session-b'] })
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'session-main-new')
  assert.deepEqual(getCoordinatorIds(db), ['session-main-new', 'session-b', 'session-c'], '原位替换首位，不增长名单')
  assert.equal(getMainSessionId(db), 'session-main-new')
  assert.equal(f.created.length, 1)
  db.close()
})

test('配置覆盖优先，失效时返回错误不创建', async () => {
  const db = await ledger()
  const f = fake()
  const main = createMainSession({ db, config: { coordinatorSession: 'session-override' }, agents: f.agents, sessionController: f.sessionController, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, false)
  assert.match(errorOf(result), /session-override/)
  assert.equal(f.created.length, 0)
  db.close()
})

test('rename 失败不影响主会话创建（只记日志）', async () => {
  const db = await ledger()
  const f = fake()
  const logs: LogEntry[] = []
  f.sessionController.rename = async () => { throw new Error('no session-title service') }
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws', log: (event, detail) => logs.push([event, detail]) })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(getMainSessionId(db), 'session-main-new')
  assert.deepEqual(logs.map(item => item[0]), ['main.session.rename.failed', 'main.session.created'])
  // 改类型前的基线：created 审计 detail 的字段集（U14 改 open 回执时不得增删）。
  assert.deepEqual(detailOf(logs[1]), {
    sessionId: 'session-main-new',
    agentPreset: null,
    permission: 'unavailable',
    replaced: null,
    ids: ['session-main-new'],
  })
  db.close()
})

test('没有 workspaceRegistry（undefined）时也能创建主会话', async () => {
  const db = await ledger()
  const f = fake()
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal('workspaceId' in f.created[0], true)
  assert.equal(f.created[0].workspaceId, undefined)
  db.close()
})

// onOpened 的契约是 0.25.0 真机验证里踩到的坑：消费方（index 的压力观测）只认 `result.ok === true`，
// 而调用点回传的是轻量描述（没有 ok），于是「打开主会话 → 观测 → 压力提醒」整条链在真机上从不触发。
// 这里把契约钉死：新建与复用两条路都必须给 onOpened 一个与 open() 同形的 result（ok:true + sessionId）。
test('onOpened 契约：新建/复用都给 ok:true + sessionId（压力观测依赖它）', async () => {
  const created = await ledger()
  const f = fake()
  const onCreated: Array<{ result: Record<string, unknown>, agent: MainSessionAgent | undefined }> = []
  const mainCreated = createMainSession({
    db: created, config: {}, agents: f.agents, sessionController: f.sessionController,
    workspaces: f.workspaces, workspacePath: 'C:/ws',
    onOpened: args => { onCreated.push(args) },
  })
  await mainCreated.open()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(onCreated.length, 1)
  assert.deepEqual(
    { ok: onCreated[0].result.ok, sessionId: onCreated[0].result.sessionId, created: onCreated[0].result.created, agent: onCreated[0].agent },
    { ok: true, sessionId: 'session-main-new', created: true, agent: undefined },
  )
  created.close()

  const reused = await ledger()
  const g = fake({ live: ['session-main-old'] })
  g.presetFor = () => PRESET_ID
  setMainSessionId(reused, 'session-main-old')
  setMainSessionPreset(reused, PRESET_ID)
  const onReused: Array<{ result: Record<string, unknown>, agent: MainSessionAgent | undefined }> = []
  const mainReused = createMainSession({
    db: reused, config: {}, agents: g.agents, sessionController: g.sessionController,
    presetFor: g.presetFor, workspacePath: 'C:/ws',
    onOpened: args => { onReused.push(args) },
  })
  await mainReused.open()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(onReused.length, 1)
  assert.equal(onReused[0].result.ok, true)
  assert.equal(onReused[0].result.sessionId, 'session-main-old')
  assert.equal(onReused[0].agent?.id, 'session-main-old')
  reused.close()
})

test('并发 open 只创建一次主会话，两个调用拿到同一个结果', async () => {
  const db = await ledger()
  const f = fake()
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  f.sessionController.create = async request => {
    f.created.push(request)
    await gate
    return { sessionId: 'session-main-new' }
  }
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
  const first = main.open()
  const second = main.open()
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(f.created.length, 1)
  assert.deepEqual(a, b)
  assert.equal(getMainSessionId(db), 'session-main-new')
  db.close()
})

test('创建失败后 in-flight 清掉，可以再点一次成功', async () => {
  const db = await ledger()
  const f = fake()
  let attempts = 0
  f.sessionController.create = async () => {
    attempts += 1
    if (attempts === 1) throw new Error('boom')
    return { sessionId: 'session-main-new' }
  }
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
  const failed = await main.open()
  assert.equal(failed.ok, false)
  const retried = await main.open()
  assert.equal(retried.ok, true)
  assert.equal(retried.sessionId, 'session-main-new')
  assert.equal(attempts, 2)
  db.close()
})


test('resolveByPath 异步 reject（指挥舱目录还不存在）时先 mkdir 再创建，不产生未处理拒绝', async () => {
  const db = await ledger()
  const f = fake()
  let unhandled = 0
  const onUnhandled = (): void => { unhandled += 1 }
  process.on('unhandledRejection', onUnhandled)
  try {
    // 平台 resolveByPath 是 async，目录不存在时 realpath reject ENOENT；同步 try/catch 接不住。
    f.workspaces.resolveByPath = () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const workspacePath = join(tempDir('orch-ws-'), 'workspace')
    const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath, workspaceName: '指挥舱' })
    const result = await main.open()
    assert.equal(result.ok, true)
    assert.deepEqual(f.workspacesCreated, [[workspacePath, '指挥舱']])
    assert.equal(f.created[0].workspaceId, 'ws-new')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(unhandled, 0, '不应产生 unhandledRejection（会打挂宿主）')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    db.close()
  }
})

test('resolveByPath 返回 Promise 但目录已存在时直接复用工作区', async () => {
  const db = await ledger()
  const f = fake()
  f.workspaces.resolveByPath = async () => ({ id: 'ws-1' })
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(f.created[0].workspaceId, 'ws-1')
  assert.deepEqual(f.workspacesCreated, [])
  db.close()
})


test('open() 对调用方永不 reject：台账写主会话失败时返回可读错误，且无 unhandledRejection', async () => {
  const f = fake()
  const db = failingLedger()
  let unhandled = 0
  const onUnhandled = (): void => { unhandled += 1 }
  process.on('unhandledRejection', onUnhandled)
  try {
    const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
    const result = await main.open()
    assert.equal(result.ok, false)
    assert.match(errorOf(result), /disk full/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(unhandled, 0)
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})


test('live 主会话预设不是协调者时重建一次，不迁移旧会话', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-old'] })
  f.presetFor = () => 'standard'
  setMainSessionId(db, 'session-old')
  const logs: LogEntry[] = []
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, presetFor: f.presetFor, workspacePath: 'C:/ws', log: (event, detail) => logs.push([event, detail]) })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, true)
  assert.equal(result.sessionId, 'session-main-new')
  assert.equal(getMainSessionId(db), 'session-main-new')
  assert.ok(logs.some(([event, detail]) => event === 'main.session.recreate' && detail?.reason === 'preset-mismatch' && detail?.preset === 'standard'))
  db.close()
})

test('live 主会话没有记录预设时也重建', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-old'] })
  f.presetFor = () => undefined
  setMainSessionId(db, 'session-old')
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, presetFor: f.presetFor, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(openSuccessOf(result).created, true)
  db.close()
})

test('live 主会话预设就是协调者时复用，不重建，并记台账标记', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-old'] })
  setMainSessionId(db, 'session-old')
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, presetFor: f.presetFor, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, false)
  assert.equal(result.sessionId, 'session-old')
  assert.equal(result.agentPreset, PRESET_ID)
  assert.equal(getMainSessionPreset(db), PRESET_ID)
  assert.equal(f.created.length, 0)
  db.close()
})

test('台账标记是协调者时：读回 standard 也不重建，并 select 拉回预设', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-old'] })
  f.presetFor = () => 'standard'
  const selected: Array<[string | undefined, string]> = []
  f.agents.get = id => (id === 'session-old' ? agentOf('session-old') : undefined)
  setMainSessionId(db, 'session-old')
  setMainSessionPreset(db, PRESET_ID)
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    presetFor: f.presetFor,
    selectPreset: (agent, presetId) => { selected.push([agent.id, presetId]); return Promise.resolve(presetId) },
    workspacePath: 'C:/ws',
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, false)
  assert.equal(result.sessionId, 'session-old')
  assert.equal(reopenedOpenOf(result).presetMismatch, true)
  assert.deepEqual(selected, [['session-old', PRESET_ID]])
  assert.equal(f.created.length, 0)
  db.close()
})

test('非空白会话 select 抛 locked：吞掉并复用，不重建', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-old'] })
  f.presetFor = () => 'standard'
  const logs: LogEntry[] = []
  setMainSessionId(db, 'session-old')
  setMainSessionPreset(db, PRESET_ID)
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    presetFor: f.presetFor,
    selectPreset: () => Promise.reject(new Error('agent-preset/locked: this session has already started')),
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, false)
  assert.equal(result.sessionId, 'session-old')
  assert.ok(logs.some(([event]) => event === 'main.session.preset-locked'))
  db.close()
})

test('连续两次 open：第二次复用同一 id，不再 create', async () => {
  const db = await ledger()
  const f = fake()
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, presetFor: f.presetFor, workspacePath: 'C:/ws' })
  const first = await main.open()
  assert.equal(openSuccessOf(first).created, true)
  const newId = foundOf(openSuccessOf(first).sessionId)
  f.live.add(newId)
  const second = await main.open()
  assert.equal(second.ok, true)
  assert.equal(second.created, false)
  assert.equal(second.sessionId, newId)
  assert.equal(f.created.length, 1)
  assert.equal(getMainSessionPreset(db), PRESET_ID)
  db.close()
})

test('open() 回传平台返回的 agentPreset 并写进创建日志', async () => {
  const db = await ledger()
  const f = fake()
  const logs: LogEntry[] = []
  f.sessionController.create = async request => { f.created.push(request); return { sessionId: 'session-main-new', agentPreset: PRESET_ID } }
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, presetFor: f.presetFor, workspacePath: 'C:/ws', log: (event, detail) => logs.push([event, detail]) })
  const result = await main.open()
  assert.equal(openSuccessOf(result).agentPreset, PRESET_ID)
  assert.ok(logs.some(([event, detail]) => event === 'main.session.created' && detail?.agentPreset === PRESET_ID))
  db.close()
})

test('presetFor 用 session.header.agentPreset 兜底', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-old'] })
  f.agents.get = id => (id === 'session-old' ? agentOf('session-old', { id: 'session-old', header: { agentPreset: PRESET_ID } }) : undefined)
  setMainSessionId(db, 'session-old')
  const main = createMainSession({ db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces, workspacePath: 'C:/ws' })
  const result = await main.open()
  assert.equal(openSuccessOf(result).created, false)
  db.close()
})

// ---------------------------------------------------------------------------
// 0.25.0：adopt（把已有会话设为协调者）/ 代建（压力提醒里的「新建协调者会话」）
//
// 语义：只切指针。旧会话不改名、不归档、不退役（用户随时能回去看）。
// ---------------------------------------------------------------------------
const COCKPIT = 'C:/orch/workspace'
// 跨工作区用例里的「用户仓库」：宿主已登记的工作区（不是指挥舱）。
const REPO = 'C:/Users/72489/WebstormProjects/gomoku-ai'

interface AdoptFake {
  created: CreateRequest[]
  renamed: RenameRequest[]
  selected: Array<[string | undefined, string]>
  workspacesCreated: Array<[string, string | undefined]>
  sessions: Map<string, SessionRecord>
  agents: AgentsFake
  presetFor: (agent?: MainSessionAgent) => unknown
  sessionController: ControllerFake
  workspaces: MainSessionWorkspacesService
  sessionsService: { get: (id: unknown) => MainSessionSession | undefined }
  selectPreset: (agent: MainSessionAgent, preset: string) => unknown
}

/** adopt 用的替身：sessions 里带 header（cwd + agentPreset），agents 只对 live 集合可见。 */
const adoptFake = ({
  live = [], cwd = COCKPIT, preset = PRESET_ID, select, workspaces,
}: {
  live?: string[]
  cwd?: string
  preset?: string
  select?: (agent: MainSessionAgent, preset: string) => unknown
  workspaces?: MainSessionWorkspacesService
} = {}): AdoptFake => {
  const created: CreateRequest[] = []
  const renamed: RenameRequest[] = []
  const selected: Array<[string | undefined, string]> = []
  const workspacesCreated: Array<[string, string | undefined]> = []
  const set = new Set<string>(live)
  const sessions = new Map<string, SessionRecord>(
    [...set].map(id => [id, { id, header: { id, cwd, agentPreset: preset } }]),
  )
  return {
    created,
    renamed,
    selected,
    workspacesCreated,
    sessions,
    agents: {
      get: id => {
        const key = String(id)
        const session = sessions.get(key)
        return set.has(key) && session !== undefined ? agentOf(key, session) : undefined
      },
    },
    presetFor: () => preset,
    sessionController: {
      create: async request => { created.push(request); return { sessionId: 'session-new' } },
      rename: async request => { renamed.push(request) },
    },
    // 默认登记表只有指挥舱；跨工作区用例用 `workspaces` 显式注入自己的登记表。
    workspaces: workspaces ?? {
      resolveByPath: async path => (path === COCKPIT ? { id: 'ws-1' } : undefined),
      list: () => [{ id: 'ws-1', title: '指挥舱', path: COCKPIT }],
      create: async (path, title) => { workspacesCreated.push([path, title]); return { id: 'ws-new' } },
    },
    sessionsService: { get: id => sessions.get(String(id)) },
    selectPreset: select ?? (async (agent, id) => { selected.push([agent.id, id]); return id }),
  }
}

/** 指挥舱 + 用户仓库都在宿主登记表里（跨工作区的「正常」形态）。 */
const repoWorkspaces = (): MainSessionWorkspacesService => ({
  resolveByPath: async path => (path === COCKPIT
    ? { id: 'ws-1' }
    : (path === REPO ? { id: 'ws-repo' } : undefined)),
  list: () => [{ id: 'ws-1', title: '指挥舱', path: COCKPIT }, { id: 'ws-repo', title: 'gomoku-ai', path: REPO }],
  create: async () => ({ id: 'ws-new' }),
})

const adoptMain = (db: DatabaseSync, f: AdoptFake, extras: Partial<MainSessionDeps> = {}): MainSession => createMainSession({
  db,
  config: {},
  agents: f.agents,
  sessionController: f.sessionController,
  workspaces: f.workspaces,
  sessions: f.sessionsService,
  presetFor: f.presetFor,
  selectPreset: f.selectPreset,
  workspacePath: COCKPIT,
  ...extras,
})

test('adopt：加入名单但**不提升为主**（主协调者不动）+ 记审计 + 不碰台账 preset 标记', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old', 'session-new-target'] })
  setMainSessionId(db, 'session-old')
  setMainSessionPreset(db, 'stale-marker')
  const logs: LogEntry[] = []
  const main = adoptMain(db, f, { log: (event, detail) => logs.push([event, detail]) })
  const result = await main.adoptSession({ sessionId: 'session-new-target' })
  assert.deepEqual(result, {
    ok: true,
    change: 'added',
    sessionId: 'session-new-target',
    previous: 'session-old',
    ids: ['session-old', 'session-new-target'],
    primary: 'session-old',
    added: true,
    promoted: false,
    evicted: null,
  })
  assert.equal(getMainSessionId(db), 'session-old', '主协调者不换')
  assert.deepEqual(getCoordinatorIds(db), ['session-old', 'session-new-target'], '新会话追加到末位')
  assert.equal(getMainSessionPreset(db), 'stale-marker', '首位没变 → 不重写 preset 标记')
  assert.deepEqual(f.renamed, [], '旧会话不改名')
  assert.deepEqual(f.created, [], 'adopt 不建会话')
  const adopted = logs.find(([event]) => event === 'main.session.adopted')
  assert.ok(adopted, '要写 main.session.adopted 审计')
  assert.equal(detailOf(adopted).previous, 'session-old')
  assert.equal(detailOf(adopted).sessionId, 'session-new-target')
  // 改类型前的基线：adopted 审计 detail 的字段集（U11 改回执后逐字不变）。
  assert.deepEqual(detailOf(adopted), {
    previous: 'session-old',
    sessionId: 'session-new-target',
    source: 'panel',
    preset: PRESET_ID,
    permission: 'unavailable',
    ids: ['session-old', 'session-new-target'],
    added: true,
    promoted: false,
    evicted: null,
  })
  db.close()
})

test('adopt：已在名单里的会话再设一次什么都不改（不重排、不重复占名额）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['s-a', 's-b', 's-c', 's-d'] })
  setCoordinatorIds(db, ['s-a', 's-b', 's-c', 's-d'])
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 's-b' })
  const unchanged = unchangedOf(result)
  assert.equal(unchanged.change, 'unchanged')
  assert.deepEqual(unchanged.ids, ['s-a', 's-b', 's-c', 's-d'])
  assert.equal(getMainSessionId(db), 's-a', '主协调者不换')
  assert.deepEqual(getCoordinatorIds(db), ['s-a', 's-b', 's-c', 's-d'])
  db.close()
})

test('adopt：名单已满 4 个 → 淘汰最早成员腾位，新会话排末位，主协调者不动', async () => {
  const db = await ledger()
  setCoordinatorIds(db, ['s-1', 's-2', 's-3', 's-4'])
  const f = adoptFake({ live: ['s-1', 's-9'] })
  const logs: LogEntry[] = []
  const main = adoptMain(db, f, { log: (event, detail) => logs.push([event, detail]) })
  const result = await main.adoptSession({ sessionId: 's-9' })
  const added = addedOf(result)
  assert.equal(added.change, 'added', '满员不能再要求用户先手动退出')
  assert.equal(added.evicted, 's-4')
  assert.deepEqual(getCoordinatorIds(db), ['s-1', 's-2', 's-3', 's-9'])
  assert.equal(getMainSessionId(db), 's-1', '主协调者不换')
  const adopted = logs.find(([event]) => event === 'main.session.adopted')
  assert.equal(detailOf(adopted).evicted, 's-4', '审计要写明腾位淘汰了谁')
  db.close()
})

test('dropSession：删次位不动主；删首位下一位升主；删不存在给 DROP_NOT_FOUND；删光清两个键', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['s-a', 's-b'] })
  const logs: LogEntry[] = []
  const main = adoptMain(db, f, { log: (event, detail) => logs.push([event, detail]) })

  setCoordinatorIds(db, ['s-a', 's-b'])
  const secondary = droppedOf(await main.dropSession({ sessionId: 's-b' }))
  assert.equal(secondary.change, 'dropped')
  assert.deepEqual(secondary.ids, ['s-a'])
  assert.equal(secondary.primaryChanged, false)
  assert.equal(getMainSessionId(db), 's-a')

  setCoordinatorIds(db, ['s-a', 's-b'])
  const primary = droppedOf(await main.dropSession({ sessionId: 's-a' }))
  assert.equal(primary.change, 'dropped')
  assert.deepEqual(primary.ids, ['s-b'])
  assert.equal(primary.primary, 's-b')
  assert.equal(primary.primaryChanged, true)
  assert.equal(getMainSessionId(db), 's-b', '下一位升主（main_session_id 同步）')

  const missing = failedCoordinatorOf(await main.dropSession({ sessionId: 's-zz' }))
  assert.deepEqual([missing.ok, missing.code], [false, 'DROP_NOT_FOUND'])

  const empty = droppedOf(await main.dropSession({ sessionId: 's-b' }))
  assert.deepEqual(empty.ids, [])
  assert.equal(empty.primary, null)
  assert.equal(getMainSessionId(db), undefined, '删光等价「尚未打开主会话」')
  const droppedLogs = logs.filter(([event]) => event === 'main.session.dropped')
  assert.equal(droppedLogs.length, 3)
  // 改类型前的基线：dropped 审计 detail 的字段集（第一条 = 删次位）。
  assert.deepEqual(detailOf(droppedLogs[0]), {
    sessionId: 's-b',
    source: 'panel',
    ids: ['s-a'],
    primaryChanged: false,
  })
  db.close()
})

test('adopt：同一会话幂等（unchanged，不重写台账）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old'] })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-old' })
  const unchanged = unchangedOf(result)
  assert.equal(unchanged.change, 'unchanged')
  db.close()
})

test('adopt：未登记工作区的会话拒绝（ADOPT_NOT_COCKPIT，文案不再只说指挥舱）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-other'], cwd: 'C:/somewhere/else' })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-other' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ADOPT_NOT_COCKPIT')
  assert.equal(recordOf(result.params).cwd, 'C:/somewhere/else')
  assert.equal(getMainSessionId(db), 'session-old', '失败不改指针')
  // 文案口径：任意已登记工作区都行，不再把「指挥舱」说成唯一合法工作区。
  const text = panelFailure('ADOPT_NOT_COCKPIT', recordOf(result.params)).error
  assert.match(text, /已登记工作区/)
  assert.doesNotMatch(text, /指挥舱/)
  db.close()
})

test('adopt：POSIX 上大小写不同的目录不是同一个目录（不能把别的目录里的会话当指挥舱收进来）', async t => {
  if (process.platform === 'win32') {
    t.skip('Windows 路径大小写不敏感：大小写不同仍是同一目录')
    return
  }
  const db = await ledger()
  const cockpit = '/tmp/orch-case-check/Cockpit'
  const other = '/tmp/orch-case-check/cockpit'
  const sessionOf = (id: string): SessionRecord => ({ id, header: { id, cwd: id === 'session-posix' ? other : cockpit, agentPreset: PRESET_ID } })
  const main = createMainSession({
    db,
    config: {},
    agents: { get: id => agentOf(String(id), sessionOf(String(id))) },
    sessionController: { create: async () => ({ sessionId: 'session-new' }), rename: async () => {} },
    // 登记表既不精确命中也不包含命中：这条只考「与指挥舱是不是同一目录」。
    workspaces: { resolveByPath: async () => undefined, list: () => [] },
    sessions: { get: id => sessionOf(String(id)) },
    presetFor: () => PRESET_ID,
    selectPreset: async () => PRESET_ID,
    workspacePath: cockpit,
  })
  const rejected = await main.adoptSession({ sessionId: 'session-posix' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'ADOPT_NOT_COCKPIT')
  assert.equal(recordOf(rejected.params).cwd, other)
  assert.deepEqual(getCoordinatorIds(db), [], '大小写不同的 POSIX 目录不算指挥舱，不能进名单')
  // 对照：完全相同的目录照常接受（证明上面的拒绝只来自大小写差异）。
  const accepted = await main.adoptSession({ sessionId: 'session-same' })
  assert.equal(accepted.ok, true)
  assert.deepEqual(getCoordinatorIds(db), ['session-same'])
  db.close()
})

test('adopt：其他已登记工作区（用户仓库）里的会话接受：追加名单 + 钉只读 + 主协调者不动', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old', 'session-repo'], cwd: REPO, workspaces: repoWorkspaces() })
  const pinned: Array<[unknown, string]> = []
  const permissions: MainSessionPermissionPresetsService = { current: () => 'workspace-write', set: (session, name) => { pinned.push([recordOf(session).id, name]) } }
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f, { permissionPresets: () => permissions })
  const result = await main.adoptSession({ sessionId: 'session-repo' })
  const added = addedOf(result)
  assert.equal(added.change, 'added')
  assert.deepEqual(added.ids, ['session-old', 'session-repo'])
  assert.equal(added.primary, 'session-old')
  assert.equal(getMainSessionId(db), 'session-old', 'main_session_id 仍是首位')
  assert.equal(getMainSessionPreset(db), undefined, '首位没变 → 不写 preset 标记')
  assert.deepEqual(pinned, [['session-repo', 'read-only']], '跨工作区照样钉只读')
  db.close()
})

test('adopt：已登记工作区的子目录会话也接受（resolveByPath 只认精确路径，靠 list 包含性）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old', 'session-sub'], cwd: join(REPO, 'packages', 'web'), workspaces: repoWorkspaces() })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-sub' })
  const added = addedOf(result)
  assert.equal(added.change, 'added')
  assert.equal(added.primary, 'session-old')
  db.close()
})

test('adopt：agent 还没加载拒绝（ADOPT_NOT_LIVE）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: [] })
  // 会话记录在 sessions 里（cwd 合法），但 agents.get 拿不到 → not live。
  f.sessions.set('session-cold', { id: 'session-cold', header: { id: 'session-cold', cwd: COCKPIT, agentPreset: PRESET_ID } })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-cold' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ADOPT_NOT_LIVE')
  db.close()
})

test('adopt：会话不存在拒绝（ADOPT_NO_SESSION）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: [] })
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-missing' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ADOPT_NO_SESSION')
  db.close()
})

test('adopt：已用其他预设开始（select 抛 locked）拒绝（ADOPT_PRESET_LOCKED）', async () => {
  const db = await ledger()
  const f = adoptFake({
    live: ['session-started'],
    preset: 'standard',
    select: async () => { throw new Error('agent-preset/locked: this session has already started') },
  })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-started' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ADOPT_PRESET_LOCKED')
  assert.equal(recordOf(result.params).preset, 'standard')
  assert.equal(getMainSessionId(db), 'session-old')
  db.close()
})

test('adopt：空白会话被拉回协调者预设后才接受', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-blank'], preset: 'standard' })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.adoptSession({ sessionId: 'session-blank' })
  assert.equal(result.ok, true)
  assert.deepEqual(f.selected, [['session-blank', PRESET_ID]])
  assert.deepEqual(getCoordinatorIds(db), ['session-old', 'session-blank'], '拉回预设后追加进名单')
  assert.equal(getMainSessionId(db), 'session-old', '主协调者不换')
  db.close()
})

test('adopt：已有切换在进行时返回 ADOPT_BUSY（同一时刻只允许一次）', async () => {
  const db = await ledger()
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = adoptFake({
    live: ['session-a', 'session-b'],
    preset: 'standard',
    select: async () => { await gate; return PRESET_ID },
  })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const first = main.adoptSession({ sessionId: 'session-a' })
  const second = await main.adoptSession({ sessionId: 'session-b' })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'ADOPT_BUSY')
  release()
  assert.equal((await first).ok, true)
  db.close()
})

test('代建：create → 切指针 → onboarding=sent → 改名 → 审计，旧会话零处置', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old'] })
  setMainSessionId(db, 'session-old')
  const logs: LogEntry[] = []
  const main = adoptMain(db, f, { log: (event, detail) => logs.push([event, detail]) })
  const result = createdOf(await main.createCoordinatorSession({ source: 'pressure-reminder' }))
  assert.equal(result.change, 'created')
  assert.equal(result.sessionId, 'session-new')
  assert.equal(result.previous, 'session-old')
  assert.equal(result.created, true)
  assert.equal(f.created.length, 1)
  assert.equal(f.created[0].agentPreset, PRESET_ID)
  assert.equal(f.created[0].workspaceId, 'ws-1', '取不到 cwd 时回落指挥舱工作区')
  assert.equal(getMainSessionId(db), 'session-new')
  assert.equal(getMainSessionPreset(db), PRESET_ID)
  assert.equal(getSetting(db, onboardingKey('session-new')), 'sent', '跳过首次介绍/索引任务')
  assert.deepEqual(f.renamed, [{ sessionId: 'session-new', title: '主会话' }], '只改新会话标题')
  assert.ok(logs.some(([event]) => event === 'main.adopt.created'))
  db.close()
})

test('代建：跟随当前主协调者 cwd 新建（不把人从用户仓库弹回指挥舱）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old'], cwd: REPO, workspaces: repoWorkspaces() })
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.createCoordinatorSession()
  assert.equal(result.ok, true)
  assert.equal(f.created[0].workspaceId, 'ws-repo')
  assert.equal(f.created[0].agentPreset, PRESET_ID)
  assert.deepEqual(f.workspacesCreated, [], '已登记工作区直接复用，不重复建')
  db.close()
})

test('open：主协调者失效后重建落在原主协调者 header.cwd 对应的工作区', async () => {
  const db = await ledger()
  const f = adoptFake({ live: [], workspaces: repoWorkspaces() })
  // agent 已失效，只剩会话记录（header.cwd 才拿得到旧主协调者目录）。
  f.sessions.set('session-gone', { id: 'session-gone', header: { id: 'session-gone', cwd: REPO } })
  setCoordinatorIds(db, ['session-gone', 'session-b'])
  const main = adoptMain(db, f)
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(f.created[0].workspaceId, 'ws-repo')
  assert.deepEqual(f.workspacesCreated, [], '已登记工作区直接复用')
  assert.deepEqual(getCoordinatorIds(db), ['session-new', 'session-b'], '首位原位替换，名单不增长')
  db.close()
})

test('open：取不到旧主协调者 cwd 时回落指挥舱工作区', async () => {
  const db = await ledger()
  const f = adoptFake({ live: [] })
  setCoordinatorIds(db, ['session-dead'])
  const main = adoptMain(db, f)
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(f.created[0].workspaceId, 'ws-1')
  db.close()
})

test('open：原 cwd 还不是宿主工作区时先建目录、用目录名登记（不硬写「指挥舱」）', async () => {
  const db = await ledger()
  const repo = tempDir('orch-repo-')
  const f = adoptFake({ live: [] })
  f.sessions.set('session-gone', { id: 'session-gone', header: { id: 'session-gone', cwd: repo } })
  setCoordinatorIds(db, ['session-gone'])
  const main = adoptMain(db, f)
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.deepEqual(f.workspacesCreated, [[repo, basename(repo)]])
  assert.equal(f.created[0].workspaceId, 'ws-new')
  db.close()
})

test('代建：名单已满 4 个 → 淘汰最早成员腾位，新会话仍成为主协调者', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['s-1'] })
  setCoordinatorIds(db, ['s-1', 's-2', 's-3', 's-4'])
  const logs: LogEntry[] = []
  const main = adoptMain(db, f, { log: (event, detail) => logs.push([event, detail]) })
  const result = createdOf(await main.createCoordinatorSession({ source: 'pressure-reminder' }))
  assert.equal(result.change, 'created', '压力换新不能被满员错误卡住')
  assert.equal(result.sessionId, 'session-new')
  assert.equal(result.evicted, 's-4')
  assert.deepEqual(getCoordinatorIds(db), ['session-new', 's-1', 's-2', 's-3'],
    '新会话前插，最早的成员退出名单，其余成员保留')
  assert.equal(getMainSessionId(db), 'session-new')
  assert.equal(f.created.length, 1)
  assert.deepEqual(f.renamed, [{ sessionId: 'session-new', title: '主会话' }])
  const created = logs.find(([event]) => event === 'main.adopt.created')
  assert.equal(detailOf(created).evicted, 's-4', '审计要写明腾位淘汰了谁')
  // 改类型前的基线：代建审计 detail 的字段集（U11 改回执后逐字不变）。
  assert.deepEqual(detailOf(created), {
    previous: 's-1',
    newId: 'session-new',
    source: 'pressure-reminder',
    permission: 'unavailable',
    ids: ['session-new', 's-1', 's-2', 's-3'],
    evicted: 's-4',
  })
  db.close()
})

test('代建：create 失败 → 零处置（不写指针、不建第二个）', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old'] })
  f.sessionController.create = async () => { throw new Error('boom') }
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f)
  const result = await main.createCoordinatorSession()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ADOPT_CREATE_FAILED')
  assert.equal(getMainSessionId(db), 'session-old')
  db.close()
})

test('代建：切指针失败 → ADOPT_FAILED，新会话留着待重用（不归档），旧协调者不变', async () => {
  const f = adoptFake({ live: ['session-old'] })
  const db = failingLedger()
  const logs: LogEntry[] = []
  const main = adoptMain(db, f, { log: (event, detail) => logs.push([event, detail]) })
  const result = await main.createCoordinatorSession()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ADOPT_FAILED')
  assert.equal(recordOf(result.params).sessionId, 'session-new', '把新建的会话 id 交回，提示用户可以直接用它')
  assert.equal(f.created.length, 1, '只建一个')
  assert.deepEqual(f.renamed, [], '指针没切成功就不改名')
  assert.ok(logs.some(([event]) => event === 'main.adopt.pointer-failed'))
})

test('打开主会话成功后触发 onOpened 旁路（观测/提醒），且不影响返回结果', async () => {
  const db = await ledger()
  const f = fake()
  const opened: Array<{ result: Record<string, unknown>, agent: MainSessionAgent | undefined }> = []
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    workspacePath: 'C:/ws',
    onOpened: async payload => { opened.push(payload) },
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(opened.length, 1)
  assert.equal(opened[0].result.sessionId, 'session-main-new')
  db.close()
})

// ---------------------------------------------------------------------------
// C：主会话权限徽标一致性 —— 协调者会话的 permission preset 钉成 read-only。
//
// 协调者预设没有 read/write/bash，宿主默认给新会话 pin 的却是 workspace-write → 徽标说能写、
// 实际写不了。这里钉住宿主公开写路径 `permissionPresets.set(session,'read-only')`：
// 新建（open / 代建）、adopt、复用已有主会话时把漂移拉回。子会话不受影响（dispatch 钉 workspace-write）。
// ---------------------------------------------------------------------------

/** permissionPresets 替身：记 current/set 调用，assume 初始 workspace-write（宿主默认）。 */
const permissionFake = ({ initial = 'workspace-write' }: { initial?: string } = {}): {
  calls: Array<[unknown, string]>
  current: (session: MainSessionSession) => unknown
  set: (session: MainSessionSession, preset: string) => void
} => {
  const calls: Array<[unknown, string]> = []
  const state = new Map<string, string>()
  const keyOf = (session: MainSessionSession): string => String(recordOf(session).id)
  return {
    calls,
    current: session => state.get(keyOf(session)) ?? initial,
    set: (session, name) => {
      calls.push([keyOf(session), name])
      state.set(keyOf(session), name)
    },
  }
}

test('C：新建主会话时把 permission preset 钉成 read-only，并记审计', async () => {
  const db = await ledger()
  const f = fake()
  const permissions = permissionFake()
  const logs: LogEntry[] = []
  const session: SessionRecord = { id: 'session-main-new', header: { id: 'session-main-new', cwd: 'C:/ws' } }
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    sessions: () => ({ get: id => (id === session.id ? session : undefined) }),
    permissionPresets: () => permissions,
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.deepEqual(permissions.calls, [['session-main-new', 'read-only']])
  const pinned = logs.find(([event]) => event === 'main.session.permission-pinned')
  assert.ok(pinned, '钉成功要留审计')
  assert.equal(detailOf(pinned).from, 'workspace-write')
  assert.equal(detailOf(logs.find(([event]) => event === 'main.session.created')).permission, 'pinned')
  db.close()
})

test('C：已经是 read-only 时不重复 set（幂等，不留审计噪音）', async () => {
  const db = await ledger()
  const f = fake()
  const permissions = permissionFake({ initial: 'read-only' })
  const logs: LogEntry[] = []
  const session: SessionRecord = { id: 'session-main-new', header: { id: 'session-main-new', cwd: 'C:/ws' } }
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    sessions: () => ({ get: () => session }),
    permissionPresets: () => permissions,
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  await main.open()
  assert.deepEqual(permissions.calls, [])
  assert.equal(logs.some(([event]) => event === 'main.session.permission-pinned'), false)
  db.close()
})

test('C：权限钉不住（宿主预设表没有 read-only / set 抛错）不影响打开主会话', async () => {
  const db = await ledger()
  const f = fake()
  const logs: LogEntry[] = []
  const session: SessionRecord = { id: 'session-main-new', header: { id: 'session-main-new', cwd: 'C:/ws' } }
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    sessions: () => ({ get: () => session }),
    permissionPresets: () => ({ current: () => 'workspace-write', set: () => { throw new Error('permission: unknown preset "read-only"') } }),
    workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true, '权限是旁路，不能挡打开')
  assert.equal(getMainSessionId(db), 'session-main-new')
  const failed = logs.find(([event]) => event === 'main.session.permission-pin-failed')
  assert.ok(failed, '失败要如实记日志')
  assert.match(String(detailOf(failed).error), /unknown preset/)
  db.close()
})

test('C：复用已有主会话时把用户切走的权限拉回 read-only（返回 permissionRestored）', async () => {
  const db = await ledger()
  const f = fake({ live: ['session-main-old'] })
  const permissions = permissionFake({ initial: 'danger-full-access' })
  const logs: LogEntry[] = []
  setMainSessionId(db, 'session-main-old')
  setMainSessionPreset(db, PRESET_ID)
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    presetFor: f.presetFor, permissionPresets: () => permissions, workspacePath: 'C:/ws',
    log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(result.created, false)
  assert.equal(reopenedOpenOf(result).permissionRestored, true)
  assert.deepEqual(permissions.calls, [['session-main-old', 'read-only']])
  assert.ok(logs.some(([event]) => event === 'main.session.permission-pinned'))
  db.close()
})

test('C：adopt 进来的会话同样钉 read-only，审计里带 permission', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old', 'session-target'] })
  const permissions = permissionFake()
  const logs: LogEntry[] = []
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f, { permissionPresets: () => permissions, log: (event, detail) => logs.push([event, detail]) })
  const result = await main.adoptSession({ sessionId: 'session-target' })
  assert.equal(result.ok, true)
  assert.deepEqual(permissions.calls, [['session-target', 'read-only']])
  assert.equal(detailOf(logs.find(([event]) => event === 'main.session.adopted')).permission, 'pinned')
  db.close()
})

test('C：代建（createCoordinatorSession）的新会话也钉 read-only', async () => {
  const db = await ledger()
  const f = adoptFake({ live: ['session-old'] })
  const permissions = permissionFake()
  const created: SessionRecord = { id: 'session-new', header: { id: 'session-new', cwd: 'C:/ws' } }
  f.sessionsService.get = id => (id === created.id ? created : f.sessions.get(String(id)))
  const logs: LogEntry[] = []
  setMainSessionId(db, 'session-old')
  const main = adoptMain(db, f, { permissionPresets: () => permissions, log: (event, detail) => logs.push([event, detail]) })
  const result = await main.createCoordinatorSession()
  assert.equal(result.ok, true)
  assert.deepEqual(permissions.calls, [['session-new', 'read-only']])
  assert.equal(detailOf(logs.find(([event]) => event === 'main.adopt.created')).permission, 'pinned')
  db.close()
})

test('C：宿主没有 permissionPresets 服务时整段降级（不抛、不写权限、打开照旧成功）', async () => {
  const db = await ledger()
  const f = fake()
  const logs: LogEntry[] = []
  const main = createMainSession({
    db, config: {}, agents: f.agents, sessionController: f.sessionController, workspaces: f.workspaces,
    workspacePath: 'C:/ws', log: (event, detail) => logs.push([event, detail]),
  })
  const result = await main.open()
  assert.equal(result.ok, true)
  assert.equal(logs.some(([event]) => event.startsWith('main.session.permission-')), false, '缺服务不是错误，不刷日志')
  db.close()
})

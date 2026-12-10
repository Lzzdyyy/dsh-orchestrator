// 协调者工具 `role_manage`（list / save / delete）：只锁关键字段，不做全文 snapshot。
//
// 写入用注入的假 persistRoles 记录「算好的整张表」：真实写入口是 src/roles.js#saveRoles
// → 宿主 configEditor.edit（工具层不许有第二条写路径）。
//
// 2026-12-05 起：角色表 = 内置六角色 + 自定义角色；保存按**宿主模型目录**校验（与本会话白名单解耦），
// save/delete 必须带 list 下发的 revision；reload-required 之后写闸门挡住后续写入。
import test from 'node:test'
import assert from 'node:assert/strict'
import { completeRoleTable } from '../../src/builtin-roles.ts'
import type { RoleRow } from '../../src/builtin-roles.ts'
import { createRoleWriteGuard } from '../../src/role-service.ts'
import type { RoleWriteGuard } from '../../src/role-service.ts'
import { createTools } from '../../src/tools.ts'
import type { LlmRegistryLike, RoleSource } from '../../src/tools/deps.ts'
import type { ToolAgent, ToolDefinition } from '../../src/tool-kit.ts'
import { asConfig } from '../helpers.ts'

const POLICY_EVENT = 'subagent/model-selection-policy'

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** `role_manage` 的 JSON 回执（只声明用例读到的字段）。 */
interface RoleToolRow {
  id: string
  builtin?: boolean
  overridden?: boolean
  dispatchable?: boolean
  worker: { provider?: string, model?: string } | null
  responsibility?: string
  reason?: string
  sandbox?: string
  gate?: string
}

interface RoleToolResult {
  ok: boolean
  action?: string
  outcome?: string
  applied?: string
  reloadRequired?: boolean
  note?: string
  code?: string
  count: number
  revision: string
  deleted?: string
  available?: string[]
  roles: RoleToolRow[]
  problems: Array<{ field?: string, code?: string, efforts?: string[] }>
  policy: { kind?: string }
}

/** 协调者 agent：带冻结策略事件 + 父路由 header（与 worker-authorizer / model_routes 同形）。 */
const coordinator = ({
  routes = [['deepseek-account', 'deepseek-v4-pro']],
  parent = ['deepseek-account', 'deepseek-v4-pro'],
}: { routes?: string[][], parent?: string[] } = {}) => ({
  id: 's-main',
  session: {
    id: 's-main',
    ownEvents: () => (routes.length === 0 ? [] : [{
      type: POLICY_EVENT,
      data: { allowedModels: routes.map(([provider, model]) => ({ provider, model })) },
    }]),
    requestHeader: () => ({ config: { provider: parent[0], model: parent[1] } }),
  },
})

interface LlmCatalog {
  providers?: string[]
  models?: Record<string, string[]>
  efforts?: Record<string, string[]>
}

/** 宿主 llm 目录假对象：listProviders / listModels / resolveModelInfo（与宿主 llm 服务同形）。 */
const llmOf = ({
  providers = ['deepseek-account'],
  models = { 'deepseek-account': ['deepseek-v4-pro'] },
  efforts = {},
}: LlmCatalog = {}) => ({
  async listProviders() { return providers.map(id => ({ id, name: id })) },
  async listModels(provider: string) {
    if (models[provider] === undefined) throw new Error(`unknown provider ${provider}`)
    return models[provider].map(id => ({ id, name: id }))
  },
  async resolveModelInfo(provider: string, model: string) {
    const key = `${provider}/${model}`
    if (efforts[key] === undefined) throw new Error(`unknown model ${key}`)
    return { provider, id: model, reasoning: { efforts: efforts[key].map(id => ({ id })) } }
  },
})

const CATALOG = { efforts: { 'deepseek-account/deepseek-v4-pro': ['low', 'high'] } }
const BUILTIN_IDS = ['plan', 'research', 'implement', 'fix', 'refactor', 'review']

interface HarnessState {
  roles: RoleRow[]
  saves: string[][]
}

interface Harness {
  state: HarnessState
  roleGuard: RoleWriteGuard
  tool: ToolDefinition
  agent: ReturnType<typeof coordinator>
}

function harness({ roles = [], llm = llmOf(CATALOG), applySave = true }: { roles?: RoleRow[], llm?: LlmRegistryLike, applySave?: boolean } = {}): Harness {
  const state: HarnessState = { roles: roles.map(role => ({ ...role })), saves: [] }
  const roleGuard = createRoleWriteGuard()
  const source: RoleSource = () => completeRoleTable(state.roles)
  const tools = createTools({
    config: asConfig({}),
    coordinatorStatus: () => ({ id: 's-main', live: true }),
    llm: () => llm,
    // 与 index.js 同口径：运行时视图 = 生效表（内置 + 配置）；落盘只存自定义与改动过的内置覆盖。
    roles: source,
    persistRoles: async next => {
      state.saves.push(next.map(role => role.id))
      if (applySave) state.roles = next.map(role => ({ ...role }))
      return { ok: true }
    },
    roleGuard,
  })
  return { state, roleGuard, tool: foundOf(tools.find(item => item.name === 'role_manage')), agent: coordinator() }
}

const run = async (harness: Harness, args: Record<string, unknown>, agent: ToolAgent = harness.agent): Promise<RoleToolResult> =>
  JSON.parse(String(await harness.tool.execute(args, { agent }))) as RoleToolResult

/** save/delete 必带 revision：先 list 拿当前版本，再带上去（与协调者的真实调用顺序一致）。 */
const save = async (harness: Harness, args: Record<string, unknown>): Promise<RoleToolResult> => {
  const listed = await run(harness, { action: 'list' })
  return run(harness, { action: 'save', revision: listed.revision, ...args })
}
const remove = async (harness: Harness, id: string): Promise<RoleToolResult> => {
  const listed = await run(harness, { action: 'list' })
  return run(harness, { action: 'delete', id, revision: listed.revision })
}

test('list：没配任何角色时也返回内置六角色（按固定顺序）', async () => {
  const h = harness()
  const result = await run(h, { action: 'list' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 6)
  assert.deepEqual(result.roles.map(role => role.id), BUILTIN_IDS)
  assert.ok(result.roles.every(role => role.builtin === true && role.overridden === false))
  assert.ok(result.roles.every(role => role.worker === null && role.dispatchable === true))
  assert.equal(typeof result.revision, 'string')
})

test('list：自定义角色与内置覆盖都在；按本会话白名单标 dispatchable', async () => {
  const h = harness({
    roles: [
      { id: 'review', name: '审查', responsibility: '审查代码', worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
      { id: 'rogue', name: 'rogue', responsibility: '用白名单外的模型', worker: { provider: 'other', model: 'x-1' } },
      { id: 'no-model', name: 'no-model', responsibility: '不钉路由' },
    ],
  })
  const result = await run(h, { action: 'list' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 8)
  assert.equal(result.policy.kind, 'present')
  const byId: Record<string, RoleToolRow> = Object.fromEntries(result.roles.map(role => [role.id, role]))
  assert.equal(byId.review.builtin, true, 'review 是内置角色的覆盖')
  assert.equal(byId.review.overridden, true)
  assert.equal(byId.plan.overridden, false, '没覆盖过的内置角色保持默认')
  assert.equal(byId.review.responsibility, '审查代码')
  assert.deepEqual(byId.review.worker, { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
  assert.equal(byId.review.dispatchable, true)
  assert.equal(byId.rogue.dispatchable, false)
  assert.match(String(byId.rogue.reason), /白名单/)
  assert.equal(byId.rogue.builtin, false)
  assert.equal(byId['no-model'].worker, null)
  assert.equal(byId['no-model'].dispatchable, true)
})

test('save：新增自定义角色只落盘这一行（未改动的内置不占配置），applied=immediate', async () => {
  const h = harness()
  const result = await save(h, { id: 'ops', responsibility: ' 排查告警 ' })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'save')
  assert.equal(result.outcome, 'created')
  assert.equal(result.applied, 'immediate')
  assert.deepEqual(h.state.saves, [['ops']], '落盘表只含自定义角色')
  assert.equal(h.state.roles[0].name, 'ops', 'name 缺省 = id')
  assert.equal(h.state.roles[0].responsibility, '排查告警', '职责去首尾空白')
  const listed = await run(h, { action: 'list' })
  assert.deepEqual(listed.roles.map(role => role.id), [...BUILTIN_IDS, 'ops'])
})

test('save：按 id 更新（未给的字段沿用原值），不新增条目', async () => {
  const h = harness({
    roles: [{ id: 'ops', name: '运维', responsibility: '旧职责', worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } }],
  })
  const result = await save(h, { id: 'ops', responsibility: '新职责' })
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'updated')
  assert.equal(result.count, 7)
  assert.equal(h.state.roles[0].responsibility, '新职责')
  assert.equal(h.state.roles[0].name, '运维', '未传 name 时保留原值')
  assert.deepEqual(h.state.roles[0].worker, { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
})

test('save：覆盖内置角色只落盘覆盖行，list 标 overridden', async () => {
  const h = harness()
  const result = await save(h, { id: 'review', responsibility: '只审安全' })
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'updated', '内置角色已存在 → 覆盖而不是新增')
  assert.deepEqual(h.state.saves, [['review']])
  const listed = await run(h, { action: 'list' })
  const review = foundOf(listed.roles.find(role => role.id === 'review'))
  assert.equal(review.overridden, true)
  assert.equal(review.responsibility, '只审安全')
})

test('save：非法 id 拒绝（不写配置）并给字段级问题', async () => {
  const h = harness()
  const result = await save(h, { id: 'Bad_ID', responsibility: 'x' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLES_INVALID')
  assert.equal(result.problems[0].field, 'id')
  assert.deepEqual(h.state.saves, [])
})

test('save：sandbox / gate 两键落盘并被 list 读回；非法枚举拒绝；更新时未给则保留原值', async () => {
  const h = harness()
  const ok = await save(h, { id: 'ops', responsibility: 'x', sandbox: 'readonly', gate: 'none' })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(h.state.roles[0].sandbox, 'readonly')
  assert.equal(h.state.roles[0].gate, 'none')
  const listed = await run(h, { action: 'list' })
  const row = foundOf(listed.roles.find(role => role.id === 'ops'))
  assert.equal(row.sandbox, 'readonly')
  assert.equal(row.gate, 'none')

  const kept = await save(h, { id: 'ops', responsibility: 'y' })
  assert.equal(kept.ok, true, JSON.stringify(kept))
  assert.equal(h.state.roles[0].sandbox, 'readonly', '更新时未给两键则保留原值')
  assert.equal(h.state.roles[0].gate, 'none')

  const bad = await save(h, { id: 'ops2', responsibility: 'x', sandbox: 'workspace-write' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'ROLES_INVALID')
  assert.equal(bad.problems[0].code, 'ROLE_MODE_INVALID')
  assert.equal(bad.problems[0].field, 'sandbox')
})

test('save：responsibility 为空拒绝', async () => {
  const h = harness()
  const result = await save(h, { id: 'ops' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLES_INVALID')
  assert.equal(result.problems[0].field, 'responsibility')
})

test('save：路由在宿主目录里但不在本会话白名单 → 照常保存（角色库跨会话），list 标不可派', async () => {
  const h = harness({
    llm: llmOf({
      ...CATALOG,
      providers: ['deepseek-account', 'other'],
      models: { 'deepseek-account': ['deepseek-v4-pro'], other: ['x-1'] },
    }),
  })
  const result = await save(h, {
    id: 'ops',
    responsibility: 'x',
    worker: { provider: 'other-account', model: 'x-1' },
  })
  assert.equal(result.ok, false, 'other-account 不在宿主目录里 → 仍然拒')
  assert.equal(result.code, 'ROLE_PROVIDER_NOT_FOUND')

  const ok = await save(h, { id: 'ops', responsibility: 'x', worker: { provider: 'other', model: 'x-1' } })
  assert.equal(ok.ok, true, '目录里有、只是本会话不可派 → 允许保存')
  const listed = await run(h, { action: 'list' })
  assert.equal(foundOf(listed.roles.find(role => role.id === 'ops')).dispatchable, false)
})

test('save：目录里没有该模型 / 模型不支持 effort → 拒绝并给原因', async () => {
  const h = harness()
  const missing = await save(h, {
    id: 'ops',
    responsibility: 'x',
    worker: { provider: 'deepseek-account', model: 'not-in-catalog' },
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'ROLE_MODEL_NOT_FOUND')

  const rejected = await save(h, {
    id: 'ops',
    responsibility: 'x',
    worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'ROLE_EFFORT_UNSUPPORTED')
  assert.deepEqual(rejected.problems[0].efforts, ['low', 'high'])
  assert.deepEqual(h.state.saves, [])
})

test('save：读不到宿主目录 → ROLES_CATALOG_UNAVAILABLE（不静默放行一条跑不起来的路由）', async () => {
  const h = harness({ llm: { async resolveModelInfo() { return {} } } })
  const result = await save(h, {
    id: 'ops',
    responsibility: 'x',
    worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLES_CATALOG_UNAVAILABLE')
  assert.deepEqual(h.state.saves, [])
})

test('save：缺 revision → 拒绝；revision 过期 → ROLES_CONFLICT（不静默覆盖）', async () => {
  const h = harness()
  const missing = await run(h, { action: 'save', id: 'ops', responsibility: 'x' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'ROLES_REVISION_REQUIRED')

  const listed = await run(h, { action: 'list' })
  const first = await run(h, { action: 'save', id: 'ops', responsibility: 'x', revision: listed.revision })
  assert.equal(first.ok, true)
  const second = await run(h, { action: 'save', id: 'ops2', responsibility: 'y', revision: listed.revision })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'ROLES_CONFLICT')
  assert.deepEqual(h.state.saves, [['ops']])
})

test('delete：不存在 id → ROLE_NOT_FOUND + 可用 id 清单', async () => {
  const h = harness({ roles: [{ id: 'ops', name: 'ops', responsibility: 'x' }] })
  const result = await remove(h, 'nope')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLE_NOT_FOUND')
  assert.deepEqual(result.available, [...BUILTIN_IDS, 'ops'])
  assert.deepEqual(h.state.saves, [])
})

test('delete：自定义角色真删；内置角色删 = 恢复默认（未改动的内置不写配置）', async () => {
  const h = harness({
    roles: [
      { id: 'ops', name: 'ops', responsibility: 'x' },
      { id: 'review', name: '审', responsibility: 'y' },
    ],
  })
  const reset = await remove(h, 'review')
  assert.equal(reset.ok, true)
  assert.equal(reset.deleted, 'review')
  assert.deepEqual(h.state.saves, [['ops']], '恢复默认 = 只把覆盖行拿掉')
  const listed = await run(h, { action: 'list' })
  assert.equal(foundOf(listed.roles.find(role => role.id === 'review')).overridden, false)

  const untouched = await remove(h, 'plan')
  assert.equal(untouched.ok, true)
  assert.deepEqual(h.state.saves, [['ops']], '未改动过的内置角色删了不写配置')

  const dropped = await remove(h, 'ops')
  assert.equal(dropped.ok, true)
  assert.deepEqual(h.state.saves, [['ops'], []], '自定义角色真删（落盘表变空）')
})

test('保存后回读仍是旧值 → applied=reload-required，且写闸门挡住后续写入、list 回待生效表', async () => {
  const h = harness({ applySave: false })
  const result = await save(h, { id: 'ops', responsibility: 'x' })
  assert.equal(result.ok, true)
  assert.equal(result.applied, 'reload-required')
  assert.equal(result.reloadRequired, true)
  assert.match(String(result.note), /需重载插件/)

  const listed = await run(h, { action: 'list' })
  assert.equal(listed.reloadRequired, true)
  assert.equal(listed.roles.some(role => role.id === 'ops'), true, '重载前读到的是刚保存的那份表')

  const blocked = await save(h, { id: 'ops2', responsibility: 'y' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'ROLES_RELOAD_REQUIRED')
  assert.deepEqual(h.state.saves, [['ops']])
})

test('子会话调用被拒（角色库是协调者授权面）', async () => {
  const h = harness()
  const result = await h.tool.execute({ action: 'list' }, { agent: { id: 'worker-1', session: { id: 'worker-1' } } })
  assert.match(String(result), /协调者会话/)
})

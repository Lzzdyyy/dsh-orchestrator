// 协调者工具 `role_manage`（list / save / delete）：只锁关键字段，不做全文 snapshot。
//
// 写入用注入的假 persistRoles 记录「算好的整张表」：真实写入口是 src/roles.js#saveRoles
// → 宿主 configEditor.edit（工具层不许有第二条写路径）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTools } from '../src/tools.js'

const POLICY_EVENT = 'subagent/model-selection-policy'

/** 协调者 agent：带冻结策略事件 + 父路由 header（与 worker-authorizer / model_routes 同形）。 */
const coordinator = ({ routes = [['deepseek-account', 'deepseek-v4-pro']], parent = ['deepseek-account', 'deepseek-v4-pro'] } = {}) => ({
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

/** 宿主 llm 注册表假对象：表外模型抛错（模拟「模型不在目录」）。 */
const llmOf = table => ({
  async resolveModelInfo(provider, model) {
    const key = `${provider}/${model}`
    if (table[key] === undefined) throw new Error(`unknown model ${key}`)
    return { provider, id: model, reasoning: table[key] }
  },
})

const EFFORTS = {
  'deepseek-account/deepseek-v4-pro': { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
}

function harness({ roles = [], llm = llmOf(EFFORTS), applySave = true } = {}) {
  const state = { roles: roles.map(role => ({ ...role })), saves: [] }
  const tools = createTools({
    config: {},
    coordinatorStatus: () => ({ id: 's-main', live: true }),
    llm: () => llm,
    roles: () => state.roles,
    persistRoles: async next => {
      state.saves.push(next.map(role => role.id))
      if (applySave) state.roles = next.map(role => ({ ...role }))
      return { ok: true }
    },
  })
  return { state, tool: tools.find(item => item.name === 'role_manage'), agent: coordinator() }
}

const run = async (harness, args, agent = harness.agent) => JSON.parse(await harness.tool.execute(args, { agent }))

const save = (harness, args) => run(harness, { action: 'save', ...args })

test('list：空库返回空数组与计数 0（不报错）', async () => {
  const h = harness()
  const result = await run(h, { action: 'list' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 0)
  assert.deepEqual(result.roles, [])
})

test('list：返回 id/name/responsibility/worker，并按本会话白名单标 dispatchable', async () => {
  const h = harness({
    roles: [
      { id: 'review', name: '审查', responsibility: '审查代码', worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
      { id: 'rogue', name: 'rogue', responsibility: '用白名单外的模型', worker: { provider: 'other', model: 'x-1' } },
      { id: 'no-model', name: 'no-model', responsibility: '不钉路由' },
    ],
  })
  const result = await run(h, { action: 'list' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 3)
  assert.equal(result.policy.kind, 'present')
  const byId = Object.fromEntries(result.roles.map(role => [role.id, role]))
  assert.equal(byId.review.responsibility, '审查代码')
  assert.deepEqual(byId.review.worker, { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
  assert.equal(byId.review.dispatchable, true)
  assert.equal(byId.rogue.dispatchable, false)
  assert.match(byId.rogue.reason, /白名单/)
  assert.equal(byId['no-model'].worker, null)
  assert.equal(byId['no-model'].dispatchable, true)
})

test('save：新增角色写入整张表，回读一致时 applied=immediate 且 list 立刻可见', async () => {
  const h = harness()
  const result = await save(h, { id: 'review', responsibility: ' 审查代码 ' })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'save')
  assert.equal(result.outcome, 'created')
  assert.equal(result.applied, 'immediate')
  assert.deepEqual(result.ids, ['review'])
  assert.deepEqual(h.state.saves, [['review']])
  assert.equal(h.state.roles[0].name, 'review', 'name 缺省 = id')
  assert.equal(h.state.roles[0].responsibility, '审查代码', '职责去首尾空白')
  const listed = await run(h, { action: 'list' })
  assert.deepEqual(listed.roles.map(role => role.id), ['review'])
})

test('save：按 id 更新（未给的字段沿用原值），不新增条目', async () => {
  const h = harness({
    roles: [{ id: 'review', name: '审查', responsibility: '旧职责', worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } }],
  })
  const result = await save(h, { id: 'review', responsibility: '新职责' })
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'updated')
  assert.equal(result.count, 1)
  assert.equal(h.state.roles[0].responsibility, '新职责')
  assert.equal(h.state.roles[0].name, '审查', '未传 name 时保留原值')
  assert.deepEqual(h.state.roles[0].worker, { provider: 'deepseek-account', model: 'deepseek-v4-pro' })
})

test('save：非法 id 拒绝（不写配置）并给字段级问题', async () => {
  const h = harness()
  const result = await save(h, { id: 'Bad_ID', responsibility: 'x' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLES_INVALID')
  assert.equal(result.problems[0].field, 'id')
  assert.deepEqual(h.state.saves, [])
})

test('save：responsibility 为空拒绝', async () => {
  const h = harness()
  const result = await save(h, { id: 'review' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLES_INVALID')
  assert.equal(result.problems[0].field, 'responsibility')
})

test('save：worker 不在本会话白名单 → 拒绝并给可派路由（复用冻结策略）', async () => {
  const h = harness()
  const result = await save(h, {
    id: 'review',
    responsibility: 'x',
    worker: { provider: 'other-account', model: 'x-1' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLE_ROUTE_NOT_AUTHORIZED')
  assert.deepEqual(result.allowedRoutes, [{ provider: 'deepseek-account', model: 'deepseek-v4-pro' }])
  assert.deepEqual(h.state.saves, [])
})

test('save：模型明确不支持 reasoningEffort → 拒绝并给档位；目录没列该模型 → 警告但放行', async () => {
  const h = harness()
  const rejected = await save(h, {
    id: 'review',
    responsibility: 'x',
    worker: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'ROLE_EFFORT_UNSUPPORTED')
  assert.deepEqual(rejected.efforts, ['low', 'high'])

  // 目录里没有的模型（成员资格是建议性信息）：只在带了 effort 且查不到档位时警告并放行。
  const h2 = harness({ llm: llmOf({}) })
  const warned = await run(h2, {
    action: 'save',
    id: 'unlisted',
    responsibility: 'y',
    worker: { provider: 'deepseek-account', model: 'not-in-catalog', reasoningEffort: 'high' },
  }, coordinator({ routes: [['deepseek-account', 'not-in-catalog']] }))
  assert.equal(warned.ok, true)
  assert.match(warned.warnings[0], /MODEL_CATALOG_UNVERIFIED/)
  assert.deepEqual(h2.state.saves, [['unlisted']], '未列出 effort 的模型只警告、仍保存')
  void h
})

test('delete：不存在 id → ROLE_NOT_FOUND + 可用 id 清单', async () => {
  const h = harness({ roles: [{ id: 'review', name: 'review', responsibility: 'x' }] })
  const result = await run(h, { action: 'delete', id: 'nope' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ROLE_NOT_FOUND')
  assert.deepEqual(result.available, ['review'])
  assert.deepEqual(h.state.saves, [])
})

test('delete：按 id 删除并整表回写', async () => {
  const h = harness({
    roles: [
      { id: 'review', name: 'review', responsibility: 'x' },
      { id: 'arch', name: 'arch', responsibility: 'y' },
    ],
  })
  const result = await run(h, { action: 'delete', id: 'review' })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'delete')
  assert.equal(result.deleted, 'review')
  assert.deepEqual(h.state.saves, [['arch']])
})

test('保存后回读仍是旧值 → applied=reload-required（不静默假装成功）', async () => {
  const h = harness({ applySave: false })
  const result = await save(h, { id: 'review', responsibility: 'x' })
  assert.equal(result.ok, true)
  assert.equal(result.applied, 'reload-required')
  assert.match(result.note, /需重载插件/)
})

test('子会话调用被拒（角色库是协调者授权面）', async () => {
  const h = harness()
  const result = await h.tool.execute({ action: 'list' }, { agent: { id: 'worker-1', session: { id: 'worker-1' } } })
  assert.match(result, /协调者会话/)
})

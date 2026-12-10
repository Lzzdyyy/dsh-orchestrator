// 只读工具 `model_routes`（tk-zfnh6u）：数据源 = 会话冻结策略 + 宿主 llm 注册表。
//
// 五条覆盖：有策略 / 无策略 / 注册表不可用 / 策略损坏 / provider 过滤；
// 每条只锁返回结构的关键字段（不锁全文，避免文案微调就红）。
// 最后一条是工具护栏：工具数 14 且与 docs/TOOLS.md 工具表逐项一致（不许删断言绕过）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTools } from '../../src/tools.ts'
import type { ToolDefinition } from '../../src/tool-kit.ts'
import type { AgentLike } from '../../src/dispatch/parent.ts'
import type { ToolAgent } from '../../src/tool-kit.ts'
import { asConfig } from '../helpers.ts'
import { toolNamesOf } from '../../scripts/check-docs.ts'

const POLICY_EVENT = 'subagent/model-selection-policy'

type RoutePair = [string, string]
type ModelTable = Record<string, { efforts: Array<{ id: string }>, defaultEffort: string }>

/** model_routes 返回结构（测试只读这些字段）。 */
interface RouteEntry {
  provider: string
  model: string
  inPolicy: boolean
  efforts: string[]
  defaultEffort?: string
  effortReason?: string
}
interface RoutesResult {
  ok: boolean
  code?: string
  message?: string
  registry: { available: boolean, reason?: string }
  policy: { kind: string, note?: string }
  count: number
  routes: RouteEntry[]
  providerFilter?: string
  note?: string
}

const policyEventOf = (routes: RoutePair[]) => ({
  type: POLICY_EVENT,
  data: { allowedModels: routes.map(([provider, model]) => ({ provider, model })) },
})

/** 协调者 agent 的假对象：策略事件 + 父路由 header（与 worker-authorizer 的两种读法同形）。 */
const agentOf = ({ routes, parent = ['deepseek-account', 'deepseek-v4-pro'] }: { routes: RoutePair[], parent?: RoutePair }): AgentLike => ({
  id: 's-main',
  session: {
    id: 's-main',
    ownEvents: () => (routes.length === 0 ? [] : [policyEventOf(routes)]),
    requestHeader: () => ({ config: { provider: parent[0], model: parent[1] } }),
  },
})

/** 宿主 llm 注册表假对象：`table` 是 `provider/model → { efforts, defaultEffort }`；表外模型抛错。 */
const llmOf = (table: ModelTable) => {
  const calls: string[] = []
  return {
    calls,
    async resolveModelInfo(provider: string, model: string) {
      const key = `${provider}/${model}`
      calls.push(key)
      const reasoning = table[key]
      if (reasoning === undefined) throw new Error(`unknown model ${key}`)
      return { provider, id: model, name: model, reasoning }
    },
  }
}

type LlmFake = ReturnType<typeof llmOf>

// 协调者名单里有一个在线会话：`model_routes` 是协调者专属（执行层 requireMain），没有它一律被拒。
const coordinatorStatus = () => ({ id: 's-main', live: true })
const toolOf = (llm: LlmFake | undefined): ToolDefinition => {
  const found = createTools({ config: asConfig({}), llm: () => llm, coordinatorStatus }).find(tool => tool.name === 'model_routes')
  assert.ok(found, 'model_routes 工具应注册')
  return found
}
const run = async (llm: LlmFake | undefined, agent: AgentLike, args: Record<string, unknown> = {}): Promise<RoutesResult> =>
  JSON.parse(String(await toolOf(llm).execute(args, { agent: agent as ToolAgent }))) as RoutesResult

/** 两个模型的档位：flash 只有 low/high，pro 是宿主 DeepSeek adapter 的全档位。 */
const EFFORTS: ModelTable = {
  'deepseek-account/deepseek-flash': { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
  'deepseek-account/deepseek-v4-pro': {
    efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high',
  },
}

test('有冻结策略：列出全部路由 + 每条 effort 档位 + 默认档标记 + 在策略内', async () => {
  const llm = llmOf(EFFORTS)
  const result = await run(llm, agentOf({
    routes: [['deepseek-account', 'deepseek-flash'], ['deepseek-account', 'deepseek-v4-pro']],
  }))
  assert.equal(result.ok, true)
  assert.equal(result.policy.kind, 'present')
  assert.equal(result.registry.available, true)
  assert.equal(result.count, 2)
  assert.deepEqual(result.routes.map(route => `${route.provider}/${route.model}`),
    ['deepseek-account/deepseek-flash', 'deepseek-account/deepseek-v4-pro'])
  for (const route of result.routes) {
    assert.equal(route.inPolicy, true, '冻结策略里的路由必须标 inPolicy:true')
    assert.ok(Array.isArray(route.efforts) && route.efforts.length > 0, '每条路由都要带 effort 档位')
  }
  // 默认档标记：defaultEffort 就地给字段，档位列表保持宿主顺序。
  assert.deepEqual(result.routes[1].efforts, ['off', 'low', 'high', 'max'])
  assert.equal(result.routes[1].defaultEffort, 'high')
  assert.equal(result.routes[0].defaultEffort, 'high')
  // 每条路由只解析一次（工具是「按需查」，不是每回合预热）。
  assert.deepEqual(llm.calls, ['deepseek-account/deepseek-flash', 'deepseek-account/deepseek-v4-pro'])
})

test('无冻结策略（老会话）：只返回父路由 + 说明未授权其它模型', async () => {
  const result = await run(llmOf(EFFORTS), agentOf({ routes: [] }))
  assert.equal(result.ok, true)
  assert.equal(result.policy.kind, 'none')
  assert.match(String(result.policy.note), /未授权其它模型/)
  assert.equal(result.count, 1)
  assert.equal(result.routes[0].provider, 'deepseek-account')
  assert.equal(result.routes[0].model, 'deepseek-v4-pro')
  assert.equal(result.routes[0].inPolicy, false)
  // 父路由的 effort 照常解析（能派就别少给档位）。
  assert.equal(result.routes[0].defaultEffort, 'high')
})

test('注册表不可用 / 单条解析失败：路由照列，effort 未知但给原因', async () => {
  // ① 服务缺失：ctx.get('llm') 拿不到 resolveModelInfo。
  const missing = await run(undefined, agentOf({
    routes: [['deepseek-account', 'deepseek-flash']],
  }))
  assert.equal(missing.registry.available, false)
  assert.match(String(missing.registry.reason), /llm 服务不可用/)
  assert.equal(missing.count, 1, '注册表不可用也该返回路由，不能空列表')
  assert.deepEqual(missing.routes[0].efforts, [], '不许编造 effort 档位')
  assert.match(String(missing.routes[0].effortReason), /llm 服务不可用/)

  // ② 注册表在、但某个模型解析失败：只丢这一条的档位。
  const partial = await run(llmOf({ 'deepseek-account/deepseek-flash': EFFORTS['deepseek-account/deepseek-flash'] }), agentOf({
    routes: [['deepseek-account', 'deepseek-flash'], ['deepseek-account', 'deepseek-v4-pro']],
  }))
  assert.equal(partial.registry.available, true)
  assert.equal(partial.count, 2)
  assert.equal(partial.routes[0].defaultEffort, 'high')
  assert.match(String(partial.routes[1].effortReason), /resolveModelInfo 失败/)
  assert.deepEqual(partial.routes[1].efforts, [])
})

test('策略事件损坏：给明确错误码 + 派发期后果，仍返回父路由（不返回空列表）', async () => {
  // ① payload 坏：allowedModels 空数组。
  const broken = {
    id: 's-main',
    session: {
      id: 's-main',
      ownEvents: () => [{ type: POLICY_EVENT, data: { allowedModels: [] } }],
      requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } }),
    },
  }
  const invalid = await run(llmOf(EFFORTS), broken)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'MODEL_SELECTION_POLICY_INVALID')
  assert.match(String(invalid.message), /WORKER_NOT_AUTHORIZED/)
  assert.equal(invalid.policy.kind, 'invalid')
  assert.deepEqual(invalid.routes.map(route => `${route.provider}/${route.model}`), ['deepseek-account/deepseek-v4-pro'])
  assert.equal(invalid.routes[0].inPolicy, false)

  // ② 事件通道读不到：三种事件形状都没有（父路由 header 仍在，所以清单不该空）。
  const unreadable = await run(llmOf(EFFORTS), {
    id: 's-main',
    session: {
      id: 's-main',
      requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } }),
    },
  })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.code, 'MODEL_SELECTION_POLICY_UNREADABLE')
  assert.match(String(unreadable.message), /WORKER_UNSUPPORTED/)
  assert.equal(unreadable.count, 1)
  assert.match(unreadable.policy.kind, /unreadable/)
})

test('provider 过滤：只列该 provider 的路由；无命中给计数说明', async () => {
  const agent = agentOf({
    routes: [['deepseek-account', 'deepseek-flash'], ['other-account', 'x-1']],
    parent: ['deepseek-account', 'deepseek-v4-pro'],
  })
  const onlyOther = await run(llmOf({ 'other-account/x-1': { efforts: [{ id: 'high' }], defaultEffort: 'high' } }), agent, { provider: 'other-account' })
  assert.equal(onlyOther.providerFilter, 'other-account')
  assert.equal(onlyOther.count, 1)
  assert.equal(onlyOther.routes[0].provider, 'other-account')
  assert.equal(onlyOther.policy.kind, 'present', '过滤不改策略读数')

  const none = await run(llmOf(EFFORTS), agent, { provider: 'nope' })
  assert.equal(none.count, 0)
  assert.match(String(none.note), /provider=nope 下没有可派发路由（本会话共 2 条）/)
})

test('12 条路由：全量返回（不截断），每条都带 inPolicy 与档位', async () => {
  const models = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12']
  const table = Object.fromEntries(models.map(model => [
    `deepseek-account/${model}`, { efforts: [{ id: 'off' }, { id: 'high' }], defaultEffort: 'high' },
  ]))
  const result = await run(llmOf(table), agentOf({ routes: models.map(model => ['deepseek-account', model]) }))
  assert.equal(result.count, 12)
  assert.equal(result.policy.kind, 'present')
  for (const route of result.routes) {
    assert.equal(route.inPolicy, true)
    assert.deepEqual(route.efforts, ['off', 'high'])
    assert.equal(route.defaultEffort, 'high')
  }
})

test('护栏：工具数 14，且 docs/TOOLS.md 工具表与 createTools 逐项一致', () => {
  const names = createTools({}).map(tool => tool.name)
  assert.equal(names.length, 14, 'createTools 必须返回 14 个工具（新增 model_routes / role_manage）')
  assert.ok(names.includes('model_routes'))
  const documented = toolNamesOf(readFileSync(new URL('../../docs/TOOLS.md', import.meta.url), 'utf8'))
  assert.equal(documented.length, names.length,
    `docs/TOOLS.md 工具表列了 ${documented.length} 个，createTools 是 ${names.length} 个`)
  assert.deepEqual([...documented].sort(), [...names].sort(), 'docs/TOOLS.md 工具表与代码工具名必须一致')
})

test('只对协调者开放：子会话 / 无主会话时拒绝（与 role_manage 同一道执行层闸门）', async () => {
  const tool = toolOf(llmOf(EFFORTS))
  // 子会话（不在协调者名单内）：拿到的是「请从协调者会话操作」而不是路由清单。
  const denied = String(await tool.execute({}, { agent: { id: 'child-1' } }))
  assert.match(denied, /请从协调者会话操作任务/)
  assert.equal(denied.includes('deepseek-account'), false, '被拒时不许泄露可派路由')
  // 没有主会话：提示先打开主会话，也不返回清单。
  const unbound = createTools({ config: asConfig({}), llm: () => llmOf(EFFORTS), coordinatorStatus: () => ({ live: false, ids: [] }) })
    .find(item => item.name === 'model_routes')
  assert.ok(unbound, 'model_routes 工具应注册')
  assert.match(String(await unbound.execute({}, { agent: { id: 's-main' } })), /尚未打开主会话/)
})

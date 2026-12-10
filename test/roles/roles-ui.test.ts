// 侧栏「专家角色」面板的两条护栏（B1 / B2）：
//   1. UI 保存载荷只许四键（快照行带着 dispatchable / note / reason / worker:null 的只读投影）；
//   2. 端点端到端：snapshot → 改 → save → 再 snapshot 可见，且整表 revision 不一致回 409。
// 载荷一律由 client/src/role-payload.ts（编辑器真正用的构建函数）算出，所以 B1 回归时这里会红。
import test from 'node:test'
import assert from 'node:assert/strict'
import { openLedger } from '../../src/ledger.ts'
import { completeRoleTable } from '../../src/builtin-roles.ts'
import type { RoleRow } from '../../src/builtin-roles.ts'
import { createHostRoute } from '../../src/host-route.ts'
import { createRoleWriteGuard, listRoles, roleCatalog, saveRoleTable } from '../../src/role-service.ts'
import type { RoleViewRole } from '../../src/role-service.ts'
import { editableRoleOf, tableWithRole, tableWithoutRole } from '../../client/src/role-payload.ts'
import type { EditableRoleRow } from '../../client/src/role-payload.ts'
import { clientModuleSource, clientStyles, pluginSource, tempDir } from '../helpers.ts'

const POLICY_EVENT = 'subagent/model-selection-policy'
const ROUTE = ['deepseek-account', 'deepseek-v4-pro'] as const
const BUILTIN_IDS = ['plan', 'research', 'implement', 'fix', 'refactor', 'review']

const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

/** 快照里的一行：可编辑六键 + 只读投影（带索引签名，可直接进编辑器的载荷构建）。 */
interface SnapshotRow extends RoleViewRole {
  [key: string]: unknown
}

interface CatalogGroupView {
  id: string
  name?: string
  models: Array<{ id: string, name?: string, reasoning: { efforts: Array<{ id: string, name?: string }> } }>
}

interface RouteBody {
  ok?: boolean
  count?: number
  revision?: string
  code?: string
  error?: string
  roles?: SnapshotRow[]
  groups?: CatalogGroupView[]
}

interface PostResult {
  status: number
  body: RouteBody
}

type Post = (body: Record<string, unknown>) => Promise<PostResult>

/** 宿主 llm 目录假对象（与宿主 llm 服务同形）：目录里只有 deepseek-account/deepseek-v4-pro。 */
const llmOf = () => ({
  async listProviders() { return [{ id: ROUTE[0], name: ROUTE[0] }] },
  async listModels(provider: string) {
    if (provider !== ROUTE[0]) throw new Error(`unknown provider ${provider}`)
    return [{ id: ROUTE[1], name: ROUTE[1] }]
  },
  async resolveModelInfo(provider: string, model: string) {
    if (provider !== ROUTE[0] || model !== ROUTE[1]) throw new Error(`unknown model ${provider}/${model}`)
    return { provider, id: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
  },
})

/** 协调者 agent：带冻结策略事件 + 父路由 header（与 role-tool.test.ts 同形）。 */
const coordinator = () => ({
  id: 's-main',
  session: {
    id: 's-main',
    ownEvents: () => [{ type: POLICY_EVENT, data: { allowedModels: [{ provider: ROUTE[0], model: ROUTE[1] }] } }],
    requestHeader: () => ({ config: { provider: ROUTE[0], model: ROUTE[1] } }),
  },
})

interface SetupState {
  roles: RoleRow[]
  saves: string[][]
}

interface Setup {
  state: SetupState
  post: Post
}

/** 与 index.js 同款接线：rolesRead = 读投影，rolesSave = 校验 + 唯一写入口（这里换成内存表）。 */
const setup = async (seed: readonly RoleRow[] = []): Promise<Setup> => {
  const db = await openLedger(tempDir())
  const agent = coordinator()
  const guard = createRoleWriteGuard()
  const state: SetupState = { roles: seed.map(role => ({ ...role })), saves: [] }
  const current = (): readonly RoleRow[] => completeRoleTable(state.roles)
  const route = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', live: true }),
    rolesRead: () => listRoles(current, agent, { guard }),
    rolesSave: ({ roles, revision }) => saveRoleTable({
      roles: current,
      nextRoles: roles,
      revision,
      persistRoles: async next => {
        state.saves.push(next.map(role => role.id))
        state.roles = next.map(role => ({ ...role }))
        return { ok: true }
      },
      llm: llmOf(),
      agent,
      guard,
    }),
    rolesCatalog: () => roleCatalog(llmOf()),
  })
  const post = async (body: Record<string, unknown>): Promise<PostResult> => {
    const response = await route(new Request('http://localhost/api/orchestrator', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    return { status: response.status, body: await response.json() as RouteBody }
  }
  return { state, post }
}

const snapshot = async (post: Post): Promise<{ revision: string, roles: SnapshotRow[] }> => {
  const result = await post({ endpoint: 'roles-snapshot' })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  // 改类型前的基线：roles-snapshot 成功 body 的 key 集合（U13 收窄后逐字不变）。
  assert.deepEqual(Object.keys(result.body).sort(),
    ['allowedRoutes', 'count', 'ok', 'policy', 'reloadRequired', 'revision', 'roles', 'writable'])
  return { revision: foundOf(result.body.revision), roles: foundOf(result.body.roles) }
}

const saveRoles = (
  post: Post,
  roles: readonly (RoleRow | EditableRoleRow)[],
  revision: string | undefined,
  clientRequestId: string,
): Promise<PostResult> => post({
  endpoint: 'roles-save', roles, revision, clientRequestId,
})

/** 两个自定义角色的起点（一个钉路由、一个不钉）：B1 的复现前提是「已有 ≥2 个角色」。 */
const SEED: RoleRow[] = [
  { id: 'arch', name: '架构', responsibility: '定方案' },
  { id: 'ops', name: '运维', responsibility: '排查告警', worker: { provider: ROUTE[0], model: ROUTE[1] } },
]

test('UI 载荷：只保留 id/name/responsibility/worker/sandbox/gate 六键，视图投影字段不回传（B1 护栏）', () => {
  const unpinned: EditableRoleRow = { id: 'arch', name: '架构', responsibility: '定方案', worker: null, dispatchable: true, note: '没钉路由' }
  assert.deepEqual(editableRoleOf(unpinned), { id: 'arch', name: '架构', responsibility: '定方案' },
    'worker:null 与 dispatchable/note 都不该进载荷')
  const pinned: EditableRoleRow = {
    id: 'review', name: '评审', responsibility: '复核', worker: { provider: ROUTE[0], model: ROUTE[1] },
    sandbox: 'readonly', gate: 'none',
    dispatchable: false, reason: '不在本会话白名单',
  }
  assert.deepEqual(Object.keys(editableRoleOf(pinned)).sort(), ['gate', 'id', 'name', 'responsibility', 'sandbox', 'worker'])
  // 编辑只改名字时，原行的 sandbox / gate 不能被表单（还没有这两个下拉）静默丢掉。
  assert.deepEqual(tableWithRole([pinned], 0, { id: 'review', name: '评审2', responsibility: '复核' })[0],
    { id: 'review', name: '评审2', responsibility: '复核', sandbox: 'readonly', gate: 'none' })
  // 整表两条路径（新增/编辑、删除）同样只输出六键。
  for (const rows of [
    tableWithRole([unpinned], -1, { id: 'ops', name: '运维', responsibility: '排查' }),
    tableWithRole([pinned, unpinned], 0, { id: 'review', name: '评审', responsibility: '复核', sandbox: 'write', gate: 'none' }),
    tableWithoutRole([pinned, unpinned], 'arch'),
  ]) {
    for (const row of rows) {
      const keys = Object.keys(row).sort()
      assert.ok(keys.every(key => ['id', 'name', 'responsibility', 'worker', 'sandbox', 'gate'].includes(key)),
        `载荷出现六键之外的字段：${keys.join(',')}`)
    }
  }
})

test('端点端到端：已有 2 个角色时新增第二个 → 200，再 snapshot 可见', async () => {
  const { post } = await setup(SEED)
  const before = await snapshot(post)
  assert.equal(before.roles.length, 8, '起点 = 内置六角色 + 两个自定义角色')
  assert.deepEqual(before.roles.map(role => role.id), [...BUILTIN_IDS, 'arch', 'ops'])
  assert.equal(typeof before.revision, 'string')
  // UI 真实路径：快照行原样进 rows，保存前过编辑器自己的载荷构建。
  const next = tableWithRole(before.roles, -1, { id: 'audit', name: '审计', responsibility: '查日志' })
  const saved = await saveRoles(post, next, before.revision, 'add-3')
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  // 改类型前的基线：roles-save 成功 body 的 key 集合（U13 收窄后逐字不变）。
  assert.deepEqual(Object.keys(saved.body).sort(),
    ['allowedRoutes', 'applied', 'count', 'note', 'ok', 'policy', 'reloadRequired', 'revision', 'roles'])
  assert.equal(saved.body.count, 9)
  const after = await snapshot(post)
  assert.deepEqual(after.roles.map(role => role.id), [...BUILTIN_IDS, 'arch', 'ops', 'audit'])
})

test('端点端到端：编辑其中一个角色 → 200，其余行不受影响', async () => {
  const { post } = await setup(SEED)
  const before = await snapshot(post)
  const index = before.roles.findIndex(role => role.id === 'arch')
  const next = tableWithRole(before.roles, index, { id: 'arch', name: '架构', responsibility: '定方案并评审' })
  const saved = await saveRoles(post, next, before.revision, 'edit-arch')
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const after = await snapshot(post)
  assert.equal(after.roles.length, 8)
  assert.equal(foundOf(after.roles.find(role => role.id === 'arch')).responsibility, '定方案并评审')
  assert.equal(foundOf(foundOf(after.roles.find(role => role.id === 'ops')).worker).model, ROUTE[1])
})

test('端点端到端：删除自定义角色 → 200，剩下一行仍在；删除内置角色 = 恢复默认', async () => {
  const { post } = await setup(SEED)
  const before = await snapshot(post)
  const saved = await saveRoles(post, tableWithoutRole(before.roles, 'ops'), before.revision, 'del-ops')
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const after = await snapshot(post)
  assert.deepEqual(after.roles.map(role => role.id), [...BUILTIN_IDS, 'arch'])

  // 内置角色删不掉：删掉覆盖行后服务端把默认行补回来（未改动过的内置删了不写配置）。
  const reset = await saveRoles(post, tableWithoutRole(after.roles, 'review'), after.revision, 'reset-review')
  assert.equal(reset.status, 200, JSON.stringify(reset.body))
  const afterReset = await snapshot(post)
  assert.equal(foundOf(afterReset.roles.find(role => role.id === 'review')).overridden, false)
})

test('端点：非协调者会话 → 403 ROLES_MAIN_ONLY（角色库只对协调者开放）', async () => {
  const db = await openLedger(tempDir())
  const route = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', live: true }),
    rolesRead: () => ({ ok: false, code: 'ROLES_MAIN_ONLY', error: '只对协调者开放' }),
    rolesSave: () => ({ ok: false, code: 'ROLES_MAIN_ONLY', error: '只对协调者开放' }),
  })
  const response = await route(new Request('http://localhost/api/orchestrator', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'roles-snapshot', sessionId: 's-other' }),
  }))
  assert.equal(response.status, 403)
  // 改类型前的基线：roles 失败 body 的 key 集合。
  const body = await response.json() as RouteBody
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'ok'])
  assert.equal(body.code, 'ROLES_MAIN_ONLY')
})

test('目录端点：roles-catalog 给出 provider → model → reasoning 档位（表单下拉的数据源）', async () => {
  const { post } = await setup(SEED)
  const result = await post({ endpoint: 'roles-catalog' })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  // 改类型前的基线：roles-catalog 成功 body 只两键。
  assert.deepEqual(Object.keys(result.body).sort(), ['groups', 'ok'])
  const groups = foundOf(result.body.groups)
  assert.deepEqual(groups.map(group => group.id), [ROUTE[0]])
  const [group] = groups
  assert.deepEqual(group.models.map(model => model.id), [ROUTE[1]])
  assert.deepEqual(group.models[0].reasoning.efforts.map(effort => effort.id), ['low', 'high'])
})

test('目录端点：llm 服务缺 listProviders → 503 ROLES_CATALOG_UNAVAILABLE（页面降级手填）', async () => {
  const db = await openLedger(tempDir())
  const route = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', live: true }),
    rolesCatalog: () => roleCatalog({}),
  })
  const response = await route(new Request('http://localhost/api/orchestrator', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'roles-catalog' }),
  }))
  assert.equal(response.status, 503)
  assert.equal((await response.json() as RouteBody).code, 'ROLES_CATALOG_UNAVAILABLE')
})

test('乐观并发：两个客户端各读同一份表并发保存，第二个 409 且不覆盖第一个（B2）', async () => {
  const { state, post } = await setup(SEED)
  const clientA = await snapshot(post)
  const clientB = await snapshot(post)
  assert.equal(clientA.revision, clientB.revision, '两个页面读到同一版本')
  const first = await saveRoles(post, tableWithRole(clientA.roles, -1,
    { id: 'a-role', name: 'A', responsibility: 'A 的职责' }), clientA.revision, 'a-1')
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.notEqual(first.body.revision, clientA.revision, '保存后整表版本必须变化')
  const second = await saveRoles(post, tableWithRole(clientB.roles, -1,
    { id: 'b-role', name: 'B', responsibility: 'B 的职责' }), clientB.revision, 'b-1')
  assert.equal(second.status, 409, JSON.stringify(second.body))
  assert.equal(second.body.code, 'ROLES_CONFLICT')
  assert.match(String(second.body.error), /revision/)
  assert.deepEqual(state.roles.map(role => role.id), ['arch', 'ops', 'a-role'], 'B 的整表覆盖必须被拒')
  assert.deepEqual((await snapshot(post)).roles.map(role => role.id), [...BUILTIN_IDS, 'arch', 'ops', 'a-role'])
})

test('乐观并发：保存不带 revision → 400 ROLES_REVISION_REQUIRED，不写入', async () => {
  const { state, post } = await setup(SEED)
  const result = await saveRoles(post, SEED, undefined, 'no-revision')
  assert.equal(result.status, 400, JSON.stringify(result.body))
  assert.equal(result.body.code, 'ROLES_REVISION_REQUIRED')
  assert.deepEqual(state.roles.map(role => role.id), ['arch', 'ops'])
})

test('B2 闭环：保存响应回 revision，同一页面用响应里的版本立刻再存 → 200', async () => {
  const { state, post } = await setup(SEED)
  const before = await snapshot(post)
  const first = await saveRoles(post, tableWithRole(before.roles, -1,
    { id: 'audit', name: '审计', responsibility: '查日志' }), before.revision, 'b2-first')
  assert.equal(first.status, 200, JSON.stringify(first.body))
  // 响应必须带新的整表版本：UI 保存成功后拿它更新本地状态（缺了就是空串，第二次保存必 400）。
  assert.match(String(first.body.revision), /^[0-9a-f]{16}$/, '保存响应必须回新的 revision')
  assert.notEqual(first.body.revision, before.revision, '写入后版本必须变化')
  // 同一页面：直接用响应里的 rows + revision 继续保存，不重读快照（这就是 B2 的回归路径）。
  const second = await saveRoles(post, tableWithRole(foundOf(first.body.roles), -1,
    { id: 'sec', name: '安全', responsibility: '查权限' }), foundOf(first.body.revision), 'b2-second')
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.deepEqual(state.roles.map(role => role.id), ['arch', 'ops', 'audit', 'sec'])
})

// 下面两条读源码（.tsx 里的 JSX 只有 vite 能编译，node --test 不能 import）：守的是「UI 侧契约」。
// 断言按**模块**取源码（角色编辑器模块 = `roles-editor.tsx` + `roles-editor/**`，不钉具体文件）：
// 别的模块（配置卡等）各自增减 role="alert" 不会误伤这条「角色页只留一个告警播报面」的契约。
const editorSource = clientModuleSource('roles-editor')
const stylesSource = clientStyles()
const indexSource = pluginSource()

test('reload-required：UI 不重读快照（服务端已留住待生效表），并把控件禁用', () => {
  assert.doesNotMatch(editorSource, /applied === 'reload-required'[\s\S]{0,60}read\(\)/,
    'applied=reload-required 时不能重读：本进程读回的是旧表，重读会把刚保存的结果显示回旧值')
  assert.match(editorSource, /const editable = writable && !reloadRequired/,
    '待重载时控件必须禁用（服务端写闸门已挡住后续写入）')
  assert.match(editorSource, /ROLES_RELOAD_REQUIRED/,
    '服务端挡写入的错误码要在页面上落到禁用态，而不是只弹一句错')
})

test('内置角色：列表标 builtin / overridden，删除按钮对内置是「恢复默认」', () => {
  assert.match(editorSource, /role\.builtin === true \? '恢复默认' : '删除'/, '内置角色的删除动作是恢复默认')
  assert.match(editorSource, /内置 · 已覆盖/, '覆盖过的内置角色要看得出来')
})

test('可访问性与警示色：内联错误不抢 banner 的告警区；角色表单 hint 不吞 warn 警示色', () => {
  // 一次失败只留一个 role=alert 播报面（顶部 formError / 读失败两条 banner），内联错误靠 aria-describedby。
  assert.equal((editorSource.match(/role="alert"/g) ?? []).length, 2, '内联错误不该再挂 role=alert（会与 banner 重复播报）')
  assert.match(editorSource, /aria-describedby/, '内联错误仍要通过 aria-describedby 关联到控件')
  // `.orch-role-form .orch-cfg-hint` 曾以更高优先级覆盖 `.orch-cfg-hint--warn`，让警告与普通说明同色。
  assert.match(stylesSource, /\.orch-role-form \.orch-cfg-hint:not\(\.orch-cfg-hint--warn\)/,
    '角色区 hint 必须把 warn 变体排除在外，否则「读不到模型目录」的警示色被 muted 覆盖')
})

test('面板外壳：与能力包同一套滚动容器与卡片（不可滚动回归护栏）', () => {
  // 回归：曾经套了 `.orch-pack-panel` / `.orch-packs`（前者是卡内子面板样式、后者不存在），页面没有滚动容器。
  assert.match(editorSource, /orch-body orch-body--packs[\s\S]{0,80}orch-main orch-packs-shell/,
    '必须用能力包的滚动外壳（.orch-packs-shell 才有 overflow-y:auto 与阅读宽度）')
  assert.match(editorSource, /className="orch-card orch-pack"/, '角色卡必须走能力包卡片系统')
  assert.doesNotMatch(editorSource, /className="orch-packs"/, '不存在的 class 不该再出现')
})

test('派发读口：task_create / L1 读生效表（reload-required 之后不拿旧表派活）', () => {
  // 回归：工具面原来直接读运行时配置，于是「面板已显示新角色、派活仍用旧路由」。
  assert.match(indexSource, /const effectiveRoles = \(\)(?::[^=]+)?=> roleGuard\.rolesOf\(currentRoles\)/,
    '生效表必须过写闸门（待重载时 = 已写入配置的新表）')
  assert.match(indexSource, /roles: effectiveRoles,/, 'task_create 查表 / role_manage 读生效表')
  assert.match(indexSource, /roles: effectiveRoles\(\) \}\), preferences/, 'L1 角色目录读生效表')
})

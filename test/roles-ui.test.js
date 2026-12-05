// 插件页角色编辑器的两条护栏（B1 / B2）：
//   1. UI 保存载荷只许四键（快照行带着 dispatchable / note / reason / worker:null 的只读投影）；
//   2. 端点端到端：snapshot → 改 → save → 再 snapshot 可见，且整表 revision 不一致回 409。
// 载荷一律由 client/src/role-payload.js（编辑器真正用的构建函数）算出，所以 B1 回归时这里会红。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openLedger } from '../src/ledger.js'
import { createHostRoute } from '../src/host-route.js'
import { listRoles, saveRoleTable } from '../src/role-service.js'
import { editableRoleOf, tableWithRole, tableWithoutRole } from '../client/src/role-payload.js'
import { tempDir } from './helpers.js'

const POLICY_EVENT = 'subagent/model-selection-policy'
const ROUTE = ['deepseek-account', 'deepseek-v4-pro']

/** 协调者 agent：带冻结策略事件 + 父路由 header（与 role-tool.test.js 同形）。 */
const coordinator = () => ({
  id: 's-main',
  session: {
    id: 's-main',
    ownEvents: () => [{ type: POLICY_EVENT, data: { allowedModels: [{ provider: ROUTE[0], model: ROUTE[1] }] } }],
    requestHeader: () => ({ config: { provider: ROUTE[0], model: ROUTE[1] } }),
  },
})

/** 与 index.js 同款接线：rolesRead = 读投影，rolesSave = 校验 + 唯一写入口（这里换成内存表）。 */
const setup = async (seed = []) => {
  const db = await openLedger(tempDir())
  const agent = coordinator()
  const state = { roles: seed.map(role => ({ ...role })), saves: [] }
  const route = createHostRoute({
    db,
    coordinatorStatus: () => ({ id: 's-main', live: true }),
    rolesRead: ({ sessionId }) => listRoles(() => state.roles, agent),
    rolesSave: ({ sessionId, roles, revision }) => saveRoleTable({
      roles: () => state.roles,
      nextRoles: roles,
      revision,
      persistRoles: async next => {
        state.saves.push(next.map(role => role.id))
        state.roles = next.map(role => ({ ...role }))
        return { ok: true }
      },
      agent,
    }),
  })
  const post = async body => {
    const response = await route(new Request('http://localhost/api/orchestrator', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { state, post }
}

const snapshot = async post => {
  const result = await post({ endpoint: 'roles-snapshot' })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  return result.body
}

const saveRoles = (post, roles, revision, clientRequestId) => post({
  endpoint: 'roles-save', roles, revision, clientRequestId,
})

/** 两个角色的起点（一个钉路由、一个不钉）：B1 的复现前提是「已有 ≥2 个角色」。 */
const SEED = [
  { id: 'review', name: '评审', responsibility: '复核代码', worker: { provider: ROUTE[0], model: ROUTE[1] } },
  { id: 'arch', name: '架构', responsibility: '定方案' },
]

test('UI 载荷：只保留 id/name/responsibility/worker 四键，视图投影字段不回传（B1 护栏）', () => {
  const unpinned = { id: 'arch', name: '架构', responsibility: '定方案', worker: null, dispatchable: true, note: '没钉路由' }
  assert.deepEqual(editableRoleOf(unpinned), { id: 'arch', name: '架构', responsibility: '定方案' },
    'worker:null 与 dispatchable/note 都不该进载荷')
  const pinned = {
    id: 'review', name: '评审', responsibility: '复核', worker: { provider: ROUTE[0], model: ROUTE[1] },
    dispatchable: false, reason: '不在本会话白名单',
  }
  assert.deepEqual(Object.keys(editableRoleOf(pinned)).sort(), ['id', 'name', 'responsibility', 'worker'])
  // 整表两条路径（新增/编辑、删除）同样只输出四键。
  for (const rows of [
    tableWithRole([unpinned], -1, { id: 'ops', name: '运维', responsibility: '排查' }),
    tableWithRole([pinned, unpinned], 0, { id: 'review', name: '评审', responsibility: '复核' }),
    tableWithoutRole([pinned, unpinned], 'arch'),
  ]) {
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), row.worker === undefined
        ? ['id', 'name', 'responsibility']
        : ['id', 'name', 'responsibility', 'worker'])
    }
  }
})

test('端点端到端：已有 2 个角色时新增第二个 → 200，再 snapshot 可见', async () => {
  const { post } = await setup(SEED)
  const before = await snapshot(post)
  assert.equal(before.roles.length, 2, '起点必须是两个角色（只有一个角色时 B1 不会暴露）')
  assert.equal(typeof before.revision, 'string')
  // UI 真实路径：快照行原样进 rows，保存前过编辑器自己的载荷构建。
  const next = tableWithRole(before.roles, -1, { id: 'ops', name: '运维', responsibility: '排查告警' })
  const saved = await saveRoles(post, next, before.revision, 'add-3')
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  assert.equal(saved.body.count, 3)
  const after = await snapshot(post)
  assert.deepEqual(after.roles.map(role => role.id), ['review', 'arch', 'ops'])
})

test('端点端到端：编辑其中一个角色 → 200，其余行不受影响', async () => {
  const { post } = await setup(SEED)
  const before = await snapshot(post)
  const index = before.roles.findIndex(role => role.id === 'arch')
  const next = tableWithRole(before.roles, index, { id: 'arch', name: '架构', responsibility: '定方案并评审' })
  const saved = await saveRoles(post, next, before.revision, 'edit-arch')
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const after = await snapshot(post)
  assert.equal(after.roles.length, 2)
  assert.equal(after.roles.find(role => role.id === 'arch').responsibility, '定方案并评审')
  assert.equal(after.roles.find(role => role.id === 'review').worker.model, ROUTE[1])
})

test('端点端到端：删除其中一个角色 → 200，剩下一行仍在', async () => {
  const { post } = await setup(SEED)
  const before = await snapshot(post)
  const next = tableWithoutRole(before.roles, 'review')
  const saved = await saveRoles(post, next, before.revision, 'del-review')
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const after = await snapshot(post)
  assert.deepEqual(after.roles.map(role => role.id), ['arch'])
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
  assert.match(second.body.error, /revision/)
  assert.deepEqual(state.roles.map(role => role.id), ['review', 'arch', 'a-role'], 'B 的整表覆盖必须被拒')
  assert.deepEqual((await snapshot(post)).roles.map(role => role.id), ['review', 'arch', 'a-role'])
})

test('乐观并发：保存不带 revision → 400 ROLES_REVISION_REQUIRED，不写入', async () => {
  const { state, post } = await setup(SEED)
  const result = await saveRoles(post, SEED, undefined, 'no-revision')
  assert.equal(result.status, 400, JSON.stringify(result.body))
  assert.equal(result.body.code, 'ROLES_REVISION_REQUIRED')
  assert.deepEqual(state.roles.map(role => role.id), ['review', 'arch'])
})

test('B2 闭环：保存响应回 revision，同一页面用响应里的版本立刻再存 → 200', async () => {
  const { state, post } = await setup(SEED)
  const before = await snapshot(post)
  const first = await saveRoles(post, tableWithRole(before.roles, -1,
    { id: 'ops', name: '运维', responsibility: '排查告警' }), before.revision, 'b2-first')
  assert.equal(first.status, 200, JSON.stringify(first.body))
  // 响应必须带新的整表版本：UI 保存成功后拿它更新本地状态（缺了就是空串，第二次保存必 400）。
  assert.match(String(first.body.revision), /^[0-9a-f]{16}$/, '保存响应必须回新的 revision')
  assert.notEqual(first.body.revision, before.revision, '写入后版本必须变化')
  // 同一页面：直接用响应里的 rows + revision 继续保存，不重读快照（这就是 B2 的回归路径）。
  const second = await saveRoles(post, tableWithRole(first.body.roles, -1,
    { id: 'audit', name: '审计', responsibility: '查日志' }), first.body.revision, 'b2-second')
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.deepEqual(state.roles.map(role => role.id), ['review', 'arch', 'ops', 'audit'])
})

// 下面两条读源码（.js 里的 JSX 只有 vite 能编译，node --test 不能 import）：守的是「UI 侧契约」。
const editorSource = readFileSync(new URL('../client/src/roles-editor.js', import.meta.url), 'utf8')
const stylesSource = readFileSync(new URL('../client/src/styles.css', import.meta.url), 'utf8')

test('reload-required：保存回执的列表与服务端不一致时，UI 主动重读一次快照对齐', () => {
  assert.match(editorSource, /applied === 'reload-required'[\s\S]{0,60}read\(\)/,
    'applied=reload-required 时必须 read() 一次：否则页面显示新表、进程仍是旧表，刷新会“变回旧表”')
})

test('可访问性与警示色：内联错误不抢 banner 的告警区；角色区 hint 不吞 warn 警示色', () => {
  // 一次失败只留一个 role=alert 播报面（顶部 formError / 读失败两条 banner），内联错误靠 aria-describedby。
  assert.equal((editorSource.match(/role="alert"/g) ?? []).length, 2, '内联错误不该再挂 role=alert（会与 banner 重复播报）')
  assert.match(editorSource, /aria-describedby/, '内联错误仍要通过 aria-describedby 关联到控件')
  // `.orch-roles .orch-cfg-hint` 曾以更高优先级覆盖 `.orch-cfg-hint--warn`，让警告与普通说明同色。
  assert.match(stylesSource, /\.orch-roles \.orch-cfg-hint:not\(\.orch-cfg-hint--warn\)/,
    '角色区 hint 必须把 warn 变体排除在外，否则「读不到模型目录」的警示色被 muted 覆盖')
})

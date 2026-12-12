import test from 'node:test'
import assert from 'node:assert/strict'
import { ROLE_PRESET_ORDER, buildRolePresetDefinition, createRolePresetRegistry, rolePresetId } from '../../packages/runtime-agents/src/role-preset.ts'
import type { PresetPlugin, RolePresetDefinition, RolePresetHost, RolePresetRegistry } from '../../packages/runtime-agents/src/role-preset.ts'
const role = {
  id: 'e2e-temp',
  name: 'E2E 临时角色',
  responsibility: '只做一件事：验证角色预设的三条通道。标记句 ROLE-PRESET-MARKER-7F3A。',
  worker: { provider: 'magpie', model: 'minimax-cn/MiniMax-M4' },
}
const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : []
const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}
const configOf = (row: PresetPlugin): Record<string, unknown> => recordOf(row.config)
const rowOf = (definition: RolePresetDefinition, id: string): PresetPlugin =>
  foundOf(definition.plugins.find(row => row.id === id), `找不到插件行 ${id}`)

test('角色预设定义：id 带前缀、name 是角色名、description 是职责、order 固定 82', () => {
  const definition = buildRolePresetDefinition(role)
  assert.equal(definition.id, 'dsh-orchestrator-role-e2e-temp'); assert.equal(definition.id, rolePresetId(role.id))
  assert.equal(definition.name, role.name); assert.equal(definition.description, role.responsibility)
  assert.equal(definition.order, ROLE_PRESET_ORDER); assert.equal(ROLE_PRESET_ORDER, 82)
})

test('职责写进 persona prefix（worker 身份句 + 角色段），不写 suffix', () => {
  const persona = rowOf(buildRolePresetDefinition(role), 'persona')
  const config = configOf(persona)
  assert.equal(persona.name, '@deepseek-ai/dsh-persona'); assert.match(String(config.prefix), /你是 dsh-orchestrator 的任务执行者/)
  assert.ok(String(config.prefix).includes(`## 专家角色：${role.name}`)); assert.ok(String(config.prefix).includes(role.responsibility))
  // suffix 缺省会 shadow 掉部署 suffix：与 worker 预设一致，不写。
  assert.equal('suffix' in config, false)
})

test('模板带 planning 组：cordis:group + isolate.planMode + plan-mode 行 + 本插件自己的中文 policy 文本', () => {
  const planning = rowOf(buildRolePresetDefinition(role), 'planning')
  assert.equal(planning.name, 'cordis:group'); assert.equal(planning.group, true); assert.equal(planning.isolate?.planMode, true)
  const planMode = foundOf(rowsOf<PresetPlugin>(planning.config).find(row => row.id === 'plan-mode'))
  assert.equal(planMode.name, '@deepseek-ai/dsh-plan-mode')
  const section = configOf(planMode).section
  assert.equal(typeof section, 'string'); assert.ok(String(section).length > 0)
  // 本插件自己的口径：计划唯一写入口 plan_save、出口是 task_report blocked、exit_plan_mode 不可用。
  assert.match(String(section), /plan_save/); assert.match(String(section), /task_report/); assert.match(String(section), /exit_plan_mode/)
  // 计划正文写法必须在计划模式的系统提示里，不能只放在需要主动调用的 task_detail。
  assert.match(String(section), /计划正文写法/); assert.match(String(section), /决策完备、形式紧凑/)
  assert.match(String(section), /3–5 个短小节/); assert.match(String(section), /假设与默认值/)
})

test('工具面与技能子集按 worker 预设：preset-tools 遮挡式 deny/keep、skill-bundled 三个技能', () => {
  const definition = buildRolePresetDefinition(role)
  const presetTools = rowOf(definition, 'preset-tools')
  assert.equal(presetTools.name, '@wjj865-code/dsh-orchestrator/preset-tools')
  assert.deepEqual(configOf(presetTools).deny, ['capability_pack', 'model_routes', 'role_manage'])
  assert.deepEqual(configOf(presetTools).keep, ['context', 'task_query', 'task_report', 'memory_note'])
  assert.deepEqual(configOf(rowOf(definition, 'skill-bundled')).skills, ['karpathy-guidelines', 'plan-protocol', 'refactor'])
})

test('平台条件行用 process.platform 算出的布尔（不用 JsExpr）', () => {
  const windows = buildRolePresetDefinition(role, { platform: 'win32' })
  assert.equal(rowOf(windows, 'tool-bash').disabled, true); assert.equal(rowOf(windows, 'tool-pwsh').disabled, false)
  const linux = buildRolePresetDefinition(role, { platform: 'linux' })
  assert.equal(rowOf(linux, 'tool-bash').disabled, false); assert.equal(rowOf(linux, 'tool-pwsh').disabled, true)
  for (const row of windows.plugins) {
    if ('disabled' in row) assert.equal(typeof row.disabled, 'boolean')
  }
})

test('职责含 {{ 或 }} 直接拒（persona prefix 是严格插值模板）', () => {
  for (const responsibility of ['含 {{model}} 插值', '含 }} 半个花括号']) {
    assert.throws(
      () => buildRolePresetDefinition({ ...role, responsibility }),
      (error: unknown) => recordOf(error).code === 'ROLE_RESPONSIBILITY_TEMPLATE',
    )
  }
})

// ── 窄注册封装 ────────────────────────────────────────────────────────────────
/** 测试用的宿主 agentPresets 面：register 之外还带「注册期绝不能调」的两个方法（用于证明没被调用）。 */
interface FakePresetService extends RolePresetHost {
  list: () => Promise<never>
  resolve: () => Promise<never>
}
interface FakeHost {
  calls: RolePresetDefinition[]
  disposals: string[]
  service: FakePresetService
}
function fakeHost({ register }: { register?: (definition: RolePresetDefinition) => (() => void) | Promise<() => void> } = {}): FakeHost {
  const calls: RolePresetDefinition[] = []
  const disposals: string[] = []
  return {
    calls,
    disposals,
    service: {
      async register(definition: RolePresetDefinition) {
        calls.push(definition)
        if (register !== undefined) return register(definition)
        return () => { disposals.push(definition.id) }
      },
      // apply 期绝不能调这两个（宿主 diagnostic 会 await owner.loader.await()）。
      async list() { throw new Error('不许在注册期调 list()') },
      async resolve() { throw new Error('不许在注册期调 resolve()') },
    },
  }
}
const registryOf = (host: FakeHost, onWarn?: (message: string) => void): RolePresetRegistry =>
  createRolePresetRegistry({ agentPresets: () => host.service, onWarn, log: () => {} })

test('注册后 presetIdOf 才给 id；unregister 用自己的 disposer 撤回并幂等', async () => {
  const host = fakeHost()
  const registry = registryOf(host)
  assert.equal(registry.presetIdOf(role.id), undefined, '没注册过不给 id（不静默指向不存在的预设）')
  const registered = await registry.register(role)
  assert.equal(registered.ok, true); assert.equal(registered.id, 'dsh-orchestrator-role-e2e-temp')
  assert.equal(host.calls.length, 1); assert.equal(registry.presetIdOf(role.id), 'dsh-orchestrator-role-e2e-temp')
  assert.equal(registry.presetIdOf('别的角色'), undefined)
  assert.equal(await registry.unregister('dsh-orchestrator-role-e2e-temp'), true)
  assert.deepEqual(host.disposals, ['dsh-orchestrator-role-e2e-temp']); assert.equal(registry.presetIdOf(role.id), undefined)
  assert.equal(await registry.unregister('dsh-orchestrator-role-e2e-temp'), false, '幂等')
  // 不是本进程注册的 id：不调宿主（宿主没有 unregister 方法）。
  assert.equal(await registry.unregister('dsh-orchestrator-role-别人'), false)
})

test('同一角色重复注册 = 替换（先撤旧行再注册，不留幽灵条目）', async () => {
  const host = fakeHost()
  const registry = registryOf(host)
  await registry.register(role)
  await registry.register({ ...role, responsibility: '改过的职责' })
  assert.deepEqual(host.disposals, ['dsh-orchestrator-role-e2e-temp']); assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].description, '改过的职责'); assert.equal(registry.presetIdOf(role.id), 'dsh-orchestrator-role-e2e-temp')
})

test('宿主 register 抛错（如 Duplicate）→ 不算注册成功、不记进已注册表', async () => {
  const host = fakeHost({ register: () => { throw new Error('Duplicate agent preset: x') } })
  const warned: string[] = []
  const registry = registryOf(host, message => warned.push(message))
  const registered = await registry.register(role)
  assert.equal(registered.ok, false); assert.match(String(registered.error), /Duplicate agent preset/)
  assert.equal(registry.presetIdOf(role.id), undefined); assert.equal(warned.length, 1)
})

test('宿主没有 agentPresets 服务 → 注册失败但插件照常（不抛）', async () => {
  const registry = createRolePresetRegistry({ agentPresets: () => undefined, log: () => {} })
  const registered = await registry.register(role)
  assert.equal(registered.ok, false); assert.equal(registry.presetIdOf(role.id), undefined)
})

test('整表对齐：新增即注册、消失即撤回、职责改了重注册；坏行只 warn 不连坐', async () => {
  const host = fakeHost()
  const warned: string[] = []
  const registry = registryOf(host, message => warned.push(message))
  const smoke = { id: 'smoke', name: '冒烟', responsibility: '按指令做最小验证。' }
  const probe = { id: 'probe', name: '探针', responsibility: '只读核对现状。' }
  await registry.sync([smoke, probe])
  assert.deepEqual(host.calls.map(item => item.id), ['dsh-orchestrator-role-smoke', 'dsh-orchestrator-role-probe'])
  assert.equal(registry.presetIdOf('smoke'), 'dsh-orchestrator-role-smoke')
  await registry.sync([smoke, probe])
  assert.equal(host.calls.length, 2, '内容没变不重复注册'); assert.deepEqual(host.disposals, [])
  const renamed = { ...smoke, responsibility: '按指令做最小验证，并如实回报。' }
  await registry.sync([renamed, probe])
  assert.deepEqual(host.disposals, ['dsh-orchestrator-role-smoke'], '职责改了先撤旧行'); assert.equal(host.calls.length, 3)
  assert.equal(host.calls[2].description, '按指令做最小验证，并如实回报。')
  await registry.sync([{ ...probe, responsibility: '含 {{model}} 插值' }, renamed])
  assert.equal(warned.length, 1, '坏行只 warn'); assert.equal(registry.presetIdOf('probe'), 'dsh-orchestrator-role-probe', '坏行保留上一版已注册预设')
  assert.equal(registry.presetIdOf('smoke'), 'dsh-orchestrator-role-smoke')
  await registry.sync([renamed])
  assert.deepEqual(host.disposals, ['dsh-orchestrator-role-smoke', 'dsh-orchestrator-role-probe'])
  assert.equal(registry.presetIdOf('probe'), undefined, '角色被删就撤回，派发期回落 worker 预设')
})

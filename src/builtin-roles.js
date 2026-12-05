// **内置专家角色**（模板 + 可覆盖）：六个角色永远存在，配置里同 id 的一行只是「覆盖」。
//
// 三条口径（用户 2026-12-05 拍板）：
//   1. 内置角色不能删：删除 = 恢复默认（把覆盖行拿掉），未改动过的内置角色删了也不写配置；
//   2. 没钉路由的内置角色**动态继承协调者当前 provider/model**（不是启动时冻结的默认值）；
//   3. effort 用「偏好序列」按模型实际支持的档位取第一个命中，一个都不支持就不传 effort（不编造）。
//
// 这个模块是纯函数：不知道配置在哪、不写盘、不发请求。落盘口径（只存自定义角色 + 改动过的内置覆盖）
// 在 `storedRolesOf`，生效口径（补齐内置）在 `completeRoleTable`。

/** 内置角色的固定顺序（UI 列表 / L1 目录 / task_create 可用清单都按这个顺序）。 */
export const BUILTIN_ROLE_IDS = Object.freeze(['plan', 'research', 'implement', 'fix', 'refactor', 'review'])

/** 偏重推理的档位序列：计划/调研/修复/复核要先想清楚。 */
const EFFORT_DELIBERATE = Object.freeze(['high', 'max', 'medium', 'low'])
/** 偏重执行的档位序列：实现/重构以中等强度为主。 */
const EFFORT_EXECUTE = Object.freeze(['medium', 'high', 'low', 'max'])

export const BUILTIN_ROLES = Object.freeze([
  Object.freeze({
    id: 'plan',
    name: '计划',
    responsibility: '只读探索后交一份可执行计划：现状、步骤、风险、验收标准、待拍板项；'
      + '用 plan_save 落计划，遇到堵塞项如实报 blocked。不实现、不自批。',
    effortPreference: EFFORT_DELIBERATE,
    taskMode: Object.freeze({ readOnly: true, planFirst: true }),
  }),
  Object.freeze({
    id: 'research',
    name: '调研',
    responsibility: '只读取证：把事实、推断、未知分开写清，给出候选方案与各自的代价/风险和一条建议；'
      + '不改文件、不实现。',
    effortPreference: EFFORT_DELIBERATE,
    taskMode: Object.freeze({ readOnly: true, planFirst: false }),
  }),
  Object.freeze({
    id: 'implement',
    name: '实现',
    responsibility: '按已批准的计划做最小必要改动：不扩大范围、不顺手重构无关代码；'
      + '改完自验（能跑检查就跑）并如实回报做了什么、没做什么。',
    effortPreference: EFFORT_EXECUTE,
    taskMode: Object.freeze({ readOnly: false, planFirst: false }),
  }),
  Object.freeze({
    id: 'fix',
    name: '修复',
    responsibility: '先复现再定位根因，只做最小修复并验证；复现不了或没修好要如实说，不给猜出来的结论。',
    effortPreference: EFFORT_DELIBERATE,
    taskMode: Object.freeze({ readOnly: false, planFirst: false }),
  }),
  Object.freeze({
    id: 'refactor',
    name: '重构',
    responsibility: '只改结构不改行为：先记基线（测试/可观察行为），小步推进、每步可回滚；'
      + '不顺手加功能、不改公开契约。',
    effortPreference: EFFORT_EXECUTE,
    taskMode: Object.freeze({ readOnly: false, planFirst: false }),
  }),
  Object.freeze({
    id: 'review',
    name: '复核',
    responsibility: '独立只读复核：不改代码、不给自己签发通过；逐条区分阻断项、建议项与误报，并给出依据。',
    effortPreference: EFFORT_DELIBERATE,
    taskMode: Object.freeze({ readOnly: true, planFirst: false }),
  }),
])

/** 按 id 取内置角色定义；不是内置 id 返回 undefined。 */
export const builtinRoleOf = id => (typeof id === 'string' ? BUILTIN_ROLES.find(role => role.id === id) : undefined)

/** 只留落盘/快照共用的四个键（投影元数据一律不进）。 */
export const roleFieldsOf = role => ({
  id: role.id,
  name: role.name,
  responsibility: role.responsibility,
  ...(role.worker === undefined || role.worker === null ? {} : { worker: role.worker }),
})

/** 两个角色是否等价（只比四键；worker 逐字段比）。 */
export function sameRole(left, right) {
  if (left === undefined || right === undefined) return left === right
  const a = roleFieldsOf(left)
  const b = roleFieldsOf(right)
  if (a.id !== b.id || a.name !== b.name || a.responsibility !== b.responsibility) return false
  if (a.worker === undefined || b.worker === undefined) return a.worker === undefined && b.worker === undefined
  return a.worker.provider === b.worker.provider
    && a.worker.model === b.worker.model
    && (a.worker.reasoningEffort ?? undefined) === (b.worker.reasoningEffort ?? undefined)
}

/**
 * **生效表**：内置角色（按固定顺序，配置里同 id 的行覆盖默认）+ 自定义角色（保持配置顺序）。
 * @param {object[]} [rows] 配置解析出的角色表（`parseRoles` 的结果）
 */
export function completeRoleTable(rows) {
  const list = Array.isArray(rows) ? rows : []
  const overrides = new Map()
  const custom = []
  for (const row of list) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
    if (builtinRoleOf(row.id) !== undefined) {
      if (!overrides.has(row.id)) overrides.set(row.id, roleFieldsOf(row))
      continue
    }
    if (custom.some(item => item.id === row.id)) continue
    custom.push(roleFieldsOf(row))
  }
  const builtins = BUILTIN_ROLES.map(role => overrides.get(role.id) ?? roleFieldsOf(role))
  return [...builtins, ...custom]
}

/**
 * **落盘表**：自定义角色 + 与默认不同的内置覆盖（未改动的内置角色不写配置）。
 * @param {object[]} rows 生效表（`completeRoleTable` 的结果）
 */
export function storedRolesOf(rows) {
  const list = Array.isArray(rows) ? rows : []
  const out = []
  for (const row of list) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
    const builtin = builtinRoleOf(row.id)
    if (builtin !== undefined && sameRole(row, builtin)) continue
    out.push(roleFieldsOf(row))
  }
  return out
}

/**
 * **投影表**：生效表 + 只读元数据（`builtin` / `overridden` / `effortPreference` / `taskMode`）。
 * 这些字段只给 UI 与内置默认路由解析用，回传保存前必须由 `client/src/role-payload.js` 剥掉。
 */
export function decorateRoles(rows) {
  const list = Array.isArray(rows) ? rows : []
  return list.map(row => {
    const builtin = builtinRoleOf(row.id)
    return {
      ...roleFieldsOf(row),
      builtin: builtin !== undefined,
      overridden: builtin !== undefined && !sameRole(row, builtin),
      effortPreference: builtin === undefined ? [] : [...builtin.effortPreference],
      taskMode: builtin === undefined ? { readOnly: false, planFirst: false } : { ...builtin.taskMode },
    }
  })
}

// 角色库的**唯一读入口**：配置串只在这里解析，其余地方（提示词 L1 目录、task_create 查表、
// 派发期默认路由、W1 职责段）都从这里取——以后 `role_manage`（写侧）与角色 UI 只对接这一个模块。
//
// 为什么不把 `parseRoles` 搬过来：它是 `config.js` 的对外出口（`test/config.test.js` 直接 import），
// 搬动位置属于改公共接口，不是重构。这里只是「按配置串缓存解析结果」的读侧包装：
// 同一次 `task_create`（以及同一回合的提示词渲染）不会重复 JSON.parse 同一串。
//
// 纪律：所有语义逐字保持——尤其是 `resolveWorkerOf` 的 `!== undefined` 判定（显式 `worker:null` 是
// 「给了但形状不对」，要交给派发期报 INVALID_WORKER，不能当成「没传」静默回落到角色默认路由）。
import { parseRoles } from './config.js'

// 只缓存最近一次配置串：config.roles 变了（字符串不同）就重新解析。
let cachedText
let cachedRoles = []

/** 当前生效的角色表（`config.roles` 的解析结果）。没配 = 空数组。 */
export function rolesOf(config) {
  const text = config?.roles
  if (text === cachedText) return cachedRoles
  cachedRoles = parseRoles(text)
  cachedText = text
  return cachedRoles
}

/** 按 id 查角色；没有这个角色（或没配角色）返回 undefined。 */
export function findRole(config, id) {
  const wanted = typeof id === 'string' ? id.trim() : ''
  if (wanted === '') return undefined
  return rolesOf(config).find(role => role.id === wanted)
}

/** 任务 brief 里的角色快照（W1 职责段用）：配置后来改删不影响存量任务。 */
export function roleOfTask(task) {
  return task?.brief?.role
}

/** 派发期的默认路由：显式 worker 永远优先，没给（undefined）才用角色的默认路由。 */
export function resolveWorkerOf(task) {
  const brief = task?.brief
  // 用 !== undefined 而不是 ??：显式 null 是「给了但形状不对」，要交给派发期报 INVALID_WORKER，
  // 不能当成「没传」静默回落到角色默认路由（那会让写错配置的人以为 pin 生效了）。
  return brief?.worker !== undefined ? brief.worker : brief?.role?.worker
}

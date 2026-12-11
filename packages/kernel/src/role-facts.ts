// 角色库的**形状真源**：六键角色行、两档默认枚举、id 规则与 `parseRoles`。
//
// 放 kernel 的原因：`roles.ts`（runtime）解析配置串、`role-service.ts`（surfaces）做保存校验、
// `builtin-roles.ts`（surfaces）投影内置角色——三处都依赖同一份形状，不能让 runtime 反向 import
// surfaces 的 `config.ts`。`ConfigShape` 仍留在 `config.ts`：它含宿主配置面，不是内核事实。
import { pickWorkerPin, workerPinProblem } from './worker-authorizer.ts'
import type { WorkerPin } from './worker-authorizer.ts'

/** 预设 id / 角色 id 共用的规则（小写字母/数字/连字符，不能以连字符开头）。 */
export const PRESET_ID = /^[a-z0-9][a-z0-9-]*$/

/** 角色 id 规则（与 `parseRoles` 的读入口径一致）。 */
export const ROLE_ID_PATTERN = PRESET_ID

/** 角色默认的两键取值（与 `task_create` 的 sandbox / gate 同一份枚举）。 */
export const ROLE_SANDBOX_VALUES = Object.freeze(['write', 'readonly', 'full'] as const)
export const ROLE_GATE_VALUES = Object.freeze(['none', 'plan'] as const)

/** 沙箱档位联合类型（枚举即真源）。 */
export type RoleSandbox = (typeof ROLE_SANDBOX_VALUES)[number]
/** 执行闸门联合类型（枚举即真源）。 */
export type RoleGate = (typeof ROLE_GATE_VALUES)[number]

/** 沙箱档位形状守卫：非字符串 / 不在枚举内一律 false。 */
export const isRoleSandbox = (value: unknown): value is RoleSandbox =>
  typeof value === 'string' && ROLE_SANDBOX_VALUES.some(item => item === value)

/** 执行闸门形状守卫：非字符串 / 不在枚举内一律 false。 */
export const isRoleGate = (value: unknown): value is RoleGate =>
  typeof value === 'string' && ROLE_GATE_VALUES.some(item => item === value)

/** 角色行（内置/自定义/覆盖共用六键：id/name/responsibility/worker/sandbox/gate）。 */
export interface RoleRow {
  id: string
  name: string
  responsibility: string
  worker?: WorkerPin
  sandbox?: RoleSandbox
  gate?: RoleGate
}

/** 非空字符串归一：去首尾空白后为空则回落 fallback。 */
export const nonEmpty = <F extends string | undefined>(value: unknown, fallback: F): string | F =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback

/** `parseRoles` 的可注入依赖。 */
export interface ParseRolesOptions {
  onWarn?: (message: string) => void
}

/**
 * 解析「专家角色库」（配置键 `roles`，JSON 字符串）。不抛错；只有拿到 `onWarn` 时才写日志（load 期）。
 *
 * 形状：`[{ id, name?, responsibility, worker? }]`
 *   - `id`：预设 id 规则（小写字母/数字/连字符，复用 PRESET_ID），重复 id 只留首个；
 *   - `name`：可缺省，缺省 = id；
 *   - `responsibility`：必填非空字符串（去首尾空白后）；
 *   - `worker`：可选，只认 provider/model/reasoningEffort 三键、值必须非空且无首尾空白
 *     （判据与派发期形状校验同源，见 worker-authorizer 的 workerPinProblem）；形状非法时**保留职责、
 *     只丢默认路由**（等价于「没配 worker」），并按下述口径 warn，不静默。
 *   - `sandbox` / `gate`：可选的角色默认（枚举与 `task_create` 同源）；取值非法时**保留角色、
 *     只丢这一键**（等价于「不提供默认」）并 warn，不静默。
 * 非法项（非对象 / id 不合法 / 职责为空 / 重复 id）一律丢弃；整串解析不出角色时返回 `[]`。
 * @param text 配置里的 JSON 字符串。
 * @param options 告警出口（load 期传 loadConfig 的 onWarn）
 */
export function parseRoles(text: unknown, { onWarn }: ParseRolesOptions = {}): RoleRow[] {
  if (typeof text !== 'string' || text.trim() === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const roles: RoleRow[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (!PRESET_ID.test(id) || seen.has(id)) continue
    const responsibility = typeof record.responsibility === 'string' ? record.responsibility.trim() : ''
    if (responsibility === '') continue
    seen.add(id)
    const name = nonEmpty(record.name, id)
    // worker 缺省 = 没钉路由（合法）；配了但形状非法 = 逐个 warn（带角色名 + 原因）后丢路由、保留职责。
    const problem = record.worker === undefined ? undefined : workerPinProblem(record.worker)
    if (problem !== undefined && typeof onWarn === 'function') {
      onWarn(`dsh-orchestrator: 专家角色「${name}」的 worker 形状非法（${problem}）；已保留职责、忽略默认路由`)
    }
    const worker: WorkerPin | undefined = problem === undefined && record.worker !== undefined ? pickWorkerPin(record.worker) : undefined
    // 角色默认两键（阶段 2）：只做枚举形状校验；非法值丢键 + warn，角色本身保留。
    const mode: { sandbox?: RoleSandbox, gate?: RoleGate } = {}
    for (const [key, values] of [
      ['sandbox', ROLE_SANDBOX_VALUES],
      ['gate', ROLE_GATE_VALUES],
    ] as const) {
      const value = record[key]
      if (value === undefined) continue
      if (key === 'sandbox') {
        if (isRoleSandbox(value)) { mode.sandbox = value; continue }
      } else if (isRoleGate(value)) { mode.gate = value; continue }
      if (typeof onWarn === 'function') {
        onWarn(`dsh-orchestrator: 专家角色「${name}」的 ${key} 取值非法（只接受 ${values.join(' / ')}）；已忽略该键`)
      }
    }
    roles.push({
      id,
      name,
      responsibility,
      ...(worker === undefined ? {} : { worker }),
      ...mode,
    })
  }
  return roles
}

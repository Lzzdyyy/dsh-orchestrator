// 协调者专用工具 `role_manage`（list / save / delete）：编辑并持久化配置键 `roles`。
//
// 写入只有一条通道：校验完整角色表 → 注入的 `persistRoles` → `src/roles.js#saveRoles`
// → 宿主 `configEditor.edit`（与侧栏「专家角色」面板同一入口）。工具不另写文件/配置。
//
// 三个动作都归约成「算好整张生效表 → 一次写」：save / delete 走 `saveRoleTable`（与面板同一份校验、
// 同一份乐观并发 revision、同一份落盘口径），工具里不再有第二套校验。
//
// 角色表 = **内置六角色（plan/research/implement/fix/refactor/review）+ 自定义角色**：
//   - 内置角色永远存在，同 id 的 save 是「覆盖」，delete 是「恢复默认」（未改动过的内置角色删了不写配置）；
//   - 落盘只存自定义角色与改动过的内置覆盖。
//
// 保存时校验：
//   - `id` 匹配 `^[a-z0-9][a-z0-9-]*$`、`responsibility` 非空；
//   - `worker` 形状（`workerPinProblem` / `pickWorkerPin`：与派发期形状校验同一实现）；
//   - `worker.provider/model/reasoningEffort` 必须在**宿主模型目录**里存在（跨会话资产，不看本会话白名单）；
//     本会话能不能派由 list 的 `dispatchable` 如实标出。
//
// 角色库是授权面（worker 决定以后任务用哪个模型、responsibility 进别人的提示词），
// 所以执行层 `requireMain` 只放行协调者名单成员；预设层再 deny 一次（纵深防御）。
import { pickWorkerPin, workerPinProblem } from '../../../kernel/src/worker-authorizer.ts'
import {
  ROLE_GATE_VALUES, ROLE_ID_PATTERN, ROLE_SANDBOX_VALUES, isRoleGate, isRoleSandbox,
} from '../../../kernel/src/role-facts.ts'
import { invalid, listRoles, saveRoleTable } from '../../../runtime/src/role-service.ts'
import type { LlmCatalogLike, RoleProblem, RolePersistOutcome, RoleWriteGuard, SaveRoleTableSuccess } from '../../../runtime/src/role-service.ts'
import type { CoordinatorAgentLike } from '../../../kernel/src/worker-authorizer.ts'
import type { RoleRow } from '../../../runtime/src/builtin-roles.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolArgs, ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'

/** 工具名（preset-tools 的 worker/能力包预设按这个名字遮挡）。 */
const ROLE_MANAGE_TOOL = 'role_manage'

const ROLE_ACTIONS = ['list', 'save', 'delete']

/** `mergeRole` 的结果：要么是完整角色，要么是可读问题列表。 */
interface MergeRoleResult {
  role?: RoleRow
  problems?: RoleProblem[]
}

/**
 * 把一次 save 入参归一成完整角色（更新时未给的字段沿用原值）。
 */
function mergeRole(args: ToolArgs, base: RoleRow | undefined): MergeRoleResult {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!ROLE_ID_PATTERN.test(id)) {
    return {
      problems: [{
        field: 'id',
        code: 'ROLE_ID_INVALID',
        message: 'id 必须匹配 ^[a-z0-9][a-z0-9-]*$（小写字母/数字/连字符，不能以连字符开头）',
      }],
    }
  }
  const responsibility = typeof args.responsibility === 'string' && args.responsibility.trim() !== ''
    ? args.responsibility.trim()
    : (base?.responsibility ?? '')
  if (responsibility === '') {
    return { problems: [{ field: 'responsibility', code: 'ROLE_RESPONSIBILITY_REQUIRED', message: 'responsibility 不能为空' }] }
  }
  const name = typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : (base?.name ?? id)
  // 两键可选：更新时未给则沿用原值（内置角色的默认也在这里保住），给了就必须是枚举值。
  const mode: { sandbox?: RoleRow['sandbox'], gate?: RoleRow['gate'] } = {}
  const sandboxValue = args.sandbox === undefined ? base?.sandbox : args.sandbox
  if (sandboxValue !== undefined) {
    if (!isRoleSandbox(sandboxValue)) {
      return { problems: [{ field: 'sandbox', code: 'ROLE_MODE_INVALID', message: `sandbox 只接受 ${ROLE_SANDBOX_VALUES.join(' / ')}` }] }
    }
    mode.sandbox = sandboxValue
  }
  const gateValue = args.gate === undefined ? base?.gate : args.gate
  if (gateValue !== undefined) {
    if (!isRoleGate(gateValue)) {
      return { problems: [{ field: 'gate', code: 'ROLE_MODE_INVALID', message: `gate 只接受 ${ROLE_GATE_VALUES.join(' / ')}` }] }
    }
    mode.gate = gateValue
  }
  const worker = args.worker === undefined ? base?.worker : args.worker
  if (worker !== undefined) {
    const problem = workerPinProblem(worker)
    if (problem !== undefined) {
      return { problems: [{ field: 'worker', code: 'ROLE_WORKER_SHAPE', message: `worker 形状非法：${problem}` }] }
    }
  }
  return {
    role: {
      id,
      name,
      responsibility,
      // 形状已由 workerPinProblem 判过：用 pickWorkerPin 取同一份三键 pin（不另写一遍取值）。
      ...(worker === undefined ? {} : { worker: pickWorkerPin(worker) }),
      ...mode,
    },
  }
}

/** `saveRoleTable` 的失败形状（`{ok:false, code, error, problems}`）转成工具侧的 `{ok:false, code, message, problems}`。 */
const failureOf = (result: { code?: string, error?: string, problems?: RoleProblem[] }) => invalid(result.code ?? 'ROLES_SAVE_FAILED', result.error ?? '保存失败', {
  ...(result.problems === undefined ? {} : { problems: result.problems }),
})

/** 整表写成功的公共回执字段（save / delete 共用的形状）。 */
const appliedOf = (result: SaveRoleTableSuccess) => ({
  applied: result.applied,
  reloadRequired: result.reloadRequired,
  note: result.note,
  revision: result.revision,
  count: result.count,
  ids: result.roles.map(item => item.id),
})

/** save/delete 共用的执行依赖。 */
interface RoleWriteContext {
  roles: () => readonly RoleRow[]
  persistRoles: (nextRoles: RoleRow[]) => Promise<RolePersistOutcome | undefined>
  llm?: LlmCatalogLike
  agent?: CoordinatorAgentLike
  signal?: AbortSignal
  guard?: RoleWriteGuard
}

/** save/delete 共用：按同一份闸门与写入口提交整张表。 */
const writeTable = (ctx: RoleWriteContext, nextRoles: unknown, revision: unknown) =>
  saveRoleTable({ ...ctx, nextRoles, revision })

async function executeSave(args: ToolArgs, ctx: RoleWriteContext): Promise<unknown> {
  const existing = ctx.roles()
  const index = existing.findIndex(role => role.id === (typeof args.id === 'string' ? args.id.trim() : ''))
  const merged = mergeRole(args, index === -1 ? undefined : existing[index])
  if (merged.role === undefined) {
    return invalid('ROLES_INVALID', '角色参数不合法，未保存', { problems: merged.problems })
  }
  const nextRoles = index === -1 ? [...existing, merged.role] : existing.map((item, at) => at === index ? merged.role : item)
  const result = await writeTable(ctx, nextRoles, args.revision)
  if (result.ok !== true) return failureOf(result)
  return {
    ok: true,
    action: 'save',
    outcome: index === -1 ? 'created' : 'updated',
    ...appliedOf(result),
    role: merged.role,
  }
}

async function executeDelete(args: ToolArgs, ctx: RoleWriteContext): Promise<unknown> {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (id === '') return invalid('ROLES_INVALID', 'delete 需要 id', { problems: [{ field: 'id', code: 'ROLE_ID_REQUIRED', message: 'delete 需要 id' }] })
  const existing = ctx.roles()
  if (!existing.some(role => role.id === id)) {
    return invalid('ROLE_NOT_FOUND', `没有 id 为 "${id}" 的角色`, { available: existing.map(role => role.id) })
  }
  // 内置角色删不掉：`completeRoleTable` 会把默认行补回来（= 恢复默认）；自定义角色才是真删。
  const nextRoles = existing.filter(role => role.id !== id)
  const result = await writeTable(ctx, nextRoles, args.revision)
  if (result.ok !== true) return failureOf(result)
  return {
    ok: true,
    action: 'delete',
    ...appliedOf(result),
    deleted: id,
  }
}

/** 首句说清「做什么 + 写哪」；三个 action 都归约到「算好整张表 → 一次写」。 */
const ROLE_MANAGE_TOOL_DESC = '管理专家角色库（配置键 roles；协调者专用）：单工具三动作 list / save / delete，'
  + '写入统一走 plugins 配置编辑（不写第二份存储、不碰 profile YAML）。'
  + '角色表 = 六个内置角色（plan/research/implement/fix/refactor/review）+ 自定义角色：内置永远存在，'
  + '同 id 的 save 是覆盖、delete 是恢复默认（内置删不掉）。'
  + 'list 返回全部角色（id/name/responsibility/worker/sandbox/gate + 是否本会话可派发 dispatchable + 是否内置/已覆盖）；'
  + 'save 按 id 新增或更新（更新时未给的字段沿用原值）：id 必须匹配 ^[a-z0-9][a-z0-9-]*$、responsibility 必填，'
  + 'sandbox（write/readonly/full）与 gate（none/plan）是角色默认，task_create 显式传参可覆盖；'
  + 'worker.provider/model/reasoningEffort 必须在宿主模型目录里存在（跨会话资产，不看本会话白名单）；'
  + 'delete 按 id 删除（内置 = 恢复默认），不存在时回可用 id。'
  + 'save/delete 必须带 list 下发的 revision（整表乐观并发，不一致就拒绝、不静默覆盖别的页面）。'
  + '保存后回读当前配置：新值读得回来是 applied:"immediate"（不重启即生效），读回来仍是旧值则是 "reload-required"'
  + '（需重载插件，且重载前不再接受新的写入）。'

export function createRoleManageTool(deps: ToolDeps): ToolDefinition {
  const { roles, persistRoles, llm, requireMain, roleGuard } = deps
  return wrap(ROLE_MANAGE_TOOL, ROLE_MANAGE_TOOL_DESC, objectSchema({
    action: {
      type: 'string',
      enum: ROLE_ACTIONS,
      description: 'list=列全部角色；save=按 id 新增或更新；delete=按 id 删除',
    },
    id: str('角色 id（save/delete 必填）：小写字母/数字/连字符，^[a-z0-9][a-z0-9-]*$'),
    name: str('角色显示名（save 可选；缺省 = id；更新时不传则保留原值）'),
    responsibility: str('职责原文（save 新增必填；更新时不传则保留原值）'),
    worker: {
      type: 'object',
      properties: {
        provider: str('provider（必填）'),
        model: str('model（必填）'),
        reasoningEffort: str('可选：reasoning effort 档位'),
      },
      additionalProperties: false,
      description: '可选：角色默认路由。不传 = 默认继承 worker（内置角色动态跟随协调者当前 provider/model）；更新时不传则保留原值',
    },
    sandbox: {
      type: 'string',
      enum: [...ROLE_SANDBOX_VALUES],
      description: '可选：角色默认沙箱档位（task_create 不传 sandbox 时采用；显式传参可覆盖）；更新时不传则保留原值',
    },
    gate: {
      type: 'string',
      enum: [...ROLE_GATE_VALUES],
      description: '可选：角色默认执行闸门（task_create 不传 gate 时采用；显式传参可覆盖）；更新时不传则保留原值',
    },
    revision: str('list 下发的整表版本（save/delete 必填）：与当前表不一致就拒绝，不静默覆盖'),
  }), async (args, exec) => {
    const denied = typeof requireMain === 'function' ? requireMain(exec) : undefined
    if (denied !== undefined) return denied
    const action = typeof args.action === 'string' ? args.action : ''
    if (!ROLE_ACTIONS.includes(action)) {
      return JSON.stringify(invalid('ROLES_INVALID', `action 只接受 ${ROLE_ACTIONS.join(' / ')}（收到 ${JSON.stringify(args.action)}）`), null, 2)
    }
    const current: () => readonly RoleRow[] = typeof roles === 'function' ? roles : () => []
    const persist = typeof persistRoles === 'function'
      ? persistRoles
      : async () => ({ ok: false, code: 'CONFIG_EDITOR_UNAVAILABLE', message: '插件没有装配角色写入口（configEditor 不可用）' })
    const result = action === 'list'
      ? listRoles(current, exec?.agent, { guard: roleGuard })
      : action === 'save'
        ? await executeSave(args, { roles: current, persistRoles: persist, llm: llm?.(), agent: exec?.agent, signal: exec?.signal, guard: roleGuard })
        : await executeDelete(args, { roles: current, persistRoles: persist, llm: llm?.(), agent: exec?.agent, signal: exec?.signal, guard: roleGuard })
    return JSON.stringify(result, null, 2)
  })
}

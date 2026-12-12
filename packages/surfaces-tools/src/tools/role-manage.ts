// 协调者专用工具 `role_manage`（list / save / delete）：编辑并持久化配置键 `roles`。
//
// 写入只有一条通道：注入的 `persistRoles` → runtime-agents/role-service 的 `saveRoleTable`
// → 宿主 `configEditor.edit`（与侧栏「专家角色」面板同一入口）。工具不另写文件/配置，
// 三个动作都归约成「算好整张生效表 → 一次写」，整表校验也只有 `saveRoleTable` 那一份。
//
// 角色表 = **内置六角色（plan/research/implement/fix/refactor/review）+ 自定义角色**：
// 内置角色永远存在，同 id 的 save 是「覆盖」，delete 是「恢复默认」（未改动过的内置角色删了不写配置）；
// 落盘只存自定义角色与改动过的内置覆盖。
//
// 角色库是授权面（worker 决定以后任务用哪个模型、responsibility 进别人的提示词），
// 所以执行层 `requireMain` 只放行协调者名单成员；预设层再 deny 一次（纵深防御）。
import { z } from 'zod'
import { ROLE_GATE_VALUES, ROLE_SANDBOX_VALUES } from '../../../kernel/src/role-facts.ts'
import { listRoles, roleProblem, saveRoleTable } from '../../../runtime-agents/src/role-service.ts'
import type { LlmCatalogLike, RoleProblem, RolePersistOutcome, RoleWriteGuard } from '../../../runtime-agents/src/role-service.ts'
import { StrictRoleRowSchema } from '../../../runtime-agents/src/builtin-roles.ts'
import type { RoleRow } from '../../../runtime-agents/src/builtin-roles.ts'
import type { CoordinatorAgentLike } from '../../../kernel/src/worker-authorizer.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolArgs, ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'

/** 工具名（preset-tools 的 worker/能力包预设按这个名字遮挡）。 */
const ROLE_MANAGE_TOOL = 'role_manage'

const RoleActionSchema = z.enum(['list', 'save', 'delete'], {
  error: issue => `action 只接受 list / save / delete（收到 ${JSON.stringify(issue.input)}）`,
})
type RoleAction = z.infer<typeof RoleActionSchema>

/** save/delete 入参（zod 真源）：文本去首尾空白、空文本视同没给；枚举/worker 由角色行 schema 判（报错内联到字段）。 */
const WriteArgsSchema = z.object({
  id: z.string().trim().min(1).optional().catch(undefined),
  name: z.string().trim().min(1).optional().catch(undefined),
  responsibility: z.string().trim().min(1).optional().catch(undefined),
  sandbox: z.unknown().optional(),
  gate: z.unknown().optional(),
  worker: z.unknown().optional(),
})
type WriteArgs = z.infer<typeof WriteArgsSchema>

const DeleteArgsSchema = z.object({ id: z.string({ error: 'delete 需要 id' }).trim().min(1, { error: 'delete 需要 id' }) })

/** zod issue 的字段 → 回执错误码；文案直接取 schema 的 message，工具里不再手写第二份。 */
const ROLE_PROBLEM_CODES: Readonly<Record<string, string>> = Object.freeze({
  id: 'ROLE_ID_INVALID', responsibility: 'ROLE_RESPONSIBILITY_REQUIRED',
  sandbox: 'ROLE_MODE_INVALID', gate: 'ROLE_MODE_INVALID', worker: 'ROLE_WORKER_SHAPE',
})

const problemOf = (issue: z.core.$ZodIssue): RoleProblem => {
  const field = String(issue.path[0] ?? 'role')
  return {
    field,
    code: ROLE_PROBLEM_CODES[field] ?? 'ROLES_INVALID',
    message: field === 'worker' ? `worker 形状非法：${issue.message}` : issue.message,
  }
}

type MergeResult = { kind: 'ok'; role: RoleRow } | { kind: 'invalid'; problems: RoleProblem[] }

/** 更新语义：显式给值优先，未给沿用 base（base 缺省时保持缺省）。 */
const inherit = <T>(given: T | undefined, base: T | undefined): T | undefined => (given === undefined ? base : given)

/** 把一次 save 入参归一成完整角色（未给的字段沿用原值），形状/文案全由 `StrictRoleRowSchema` 判。 */
function mergeRole(args: WriteArgs, base: RoleRow | undefined): MergeResult {
  const parsed = StrictRoleRowSchema.safeParse({
    id: inherit(args.id, base?.id) ?? '',
    name: inherit(args.name, base?.name),
    responsibility: inherit(args.responsibility, base?.responsibility) ?? '',
    sandbox: inherit(args.sandbox, base?.sandbox),
    gate: inherit(args.gate, base?.gate),
    worker: inherit(args.worker, base?.worker),
  })
  return parsed.success
    ? { kind: 'ok', role: parsed.data }
    : { kind: 'invalid', problems: parsed.error.issues.map(problemOf) }
}

/** save/delete 共用的执行依赖。 */
interface RoleWriteContext {
  roles: () => readonly RoleRow[]
  persistRoles: (nextRoles: RoleRow[]) => Promise<RolePersistOutcome | undefined>
  llm?: LlmCatalogLike
  agent?: CoordinatorAgentLike
  signal?: AbortSignal
  guard?: RoleWriteGuard
}

/** 唯一写入口：按同一份闸门提交整张表；失败统一转问题回执，成功带公共字段 + 动作专属字段。 */
async function commitTable(
  ctx: RoleWriteContext, action: RoleAction, nextRoles: RoleRow[], revision: unknown, extra: Record<string, unknown>,
): Promise<unknown> {
  const result = await saveRoleTable({ ...ctx, nextRoles, revision })
  if (result.ok !== true) {
    return roleProblem(result.code, result.error, result.problems === undefined ? {} : { problems: result.problems })
  }
  return {
    ok: true,
    action,
    applied: result.applied,
    reloadRequired: result.reloadRequired,
    note: result.note,
    revision: result.revision,
    count: result.count,
    ids: result.roles.map(item => item.id),
    ...extra,
  }
}

async function executeSave(args: ToolArgs, ctx: RoleWriteContext): Promise<unknown> {
  const input = WriteArgsSchema.parse(args)
  const existing = ctx.roles()
  const index = existing.findIndex(role => role.id === (input.id ?? ''))
  const merged = mergeRole(input, index === -1 ? undefined : existing[index])
  if (merged.kind === 'invalid') return roleProblem('ROLES_INVALID', '角色参数不合法，未保存', { problems: merged.problems })
  const nextRoles = index === -1 ? [...existing, merged.role] : existing.map((item, at) => (at === index ? merged.role : item))
  return commitTable(ctx, 'save', nextRoles, args.revision, { outcome: index === -1 ? 'created' : 'updated', role: merged.role })
}

async function executeDelete(args: ToolArgs, ctx: RoleWriteContext): Promise<unknown> {
  const parsed = DeleteArgsSchema.safeParse(args)
  if (!parsed.success) {
    return roleProblem('ROLES_INVALID', 'delete 需要 id', {
      problems: parsed.error.issues.map(issue => ({ field: 'id', code: 'ROLE_ID_REQUIRED', message: issue.message })),
    })
  }
  const id = parsed.data.id
  const existing = ctx.roles()
  if (!existing.some(role => role.id === id)) {
    return roleProblem('ROLE_NOT_FOUND', `没有 id 为 "${id}" 的角色`, { available: existing.map(role => role.id) })
  }
  // 内置角色删不掉：`completeRoleTable` 会把默认行补回来（= 恢复默认）；自定义角色才是真删。
  return commitTable(ctx, 'delete', existing.filter(role => role.id !== id), args.revision, { deleted: id })
}

/** 写动作的穷尽分派（list 只读，不构造写上下文）。 */
async function runWrite(action: Exclude<RoleAction, 'list'>, args: ToolArgs, ctx: RoleWriteContext): Promise<unknown> {
  switch (action) {
    case 'save': return executeSave(args, ctx)
    case 'delete': return executeDelete(args, ctx)
    default: return assertNever(action)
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
      enum: RoleActionSchema.options,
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
    const action = RoleActionSchema.safeParse(args.action)
    if (!action.success) {
      return JSON.stringify(roleProblem('ROLES_INVALID', action.error.issues.map(issue => issue.message).join('；')), null, 2)
    }
    const current: () => readonly RoleRow[] = typeof roles === 'function' ? roles : () => []
    const persist = typeof persistRoles === 'function'
      ? persistRoles
      : async () => ({ ok: false, code: 'CONFIG_EDITOR_UNAVAILABLE', message: '插件没有装配角色写入口（configEditor 不可用）' })
    const writeContext = (): RoleWriteContext => ({
      roles: current, persistRoles: persist, llm: llm?.(), agent: exec.agent, signal: exec.signal, guard: roleGuard,
    })
    const result = action.data === 'list'
      ? listRoles(current, exec.agent, { guard: roleGuard })
      : await runWrite(action.data, args, writeContext())
    return JSON.stringify(result, null, 2)
  })
}

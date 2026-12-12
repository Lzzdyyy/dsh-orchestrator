// **内置专家角色**（模板 + 可覆盖）：六个角色永远存在，配置里同 id 的一行只是「覆盖」。
//
// 三条口径（用户 2026-12-05 拍板）：
//   1. 内置角色不能删：删除 = 恢复默认（把覆盖行拿掉），未改动过的内置角色删了也不写配置；
//   2. 没钉路由的内置角色**动态继承协调者当前 provider/model**（不是启动时冻结的默认值）；
//   3. effort 用「偏好序列」按模型实际支持的档位取第一个命中，一个都不支持就不传 effort（不编造）。
//
// 这个模块是纯函数：不知道配置在哪、不写盘、不发请求。角色行的形状是**一份 zod schema**
// （`RoleRowSchema`：六键投影；`StrictRoleRowSchema`：整表保存的边界校验），内置六角色是唯一的数据源；
// 落盘口径（只存自定义角色 + 改动过的内置覆盖）在 `storedRolesOf`，生效口径（补齐内置）在
// `completeRoleTable`，UI 投影口径（builtin / overridden / effortPreference）在 `decorateRoles`。
import { z } from 'zod'
import { ROLE_GATE_VALUES, ROLE_ID_PATTERN, ROLE_SANDBOX_VALUES } from '../../kernel/src/role-facts.ts'
import { recordOf } from '../../kernel/src/util.ts'

const WORKER_VALUE_ERROR = '必须是非空且无首尾空白的字符串'
const ID_ERROR = 'id 必须匹配 ^[a-z0-9][a-z0-9-]*$（小写字母/数字/连字符，不能以连字符开头）'

/** worker pin（zod 真源）：三键，值必须非空且无首尾空白（判据与 kernel `workerPinProblem` 同）。 */
export const WorkerPinSchema = z.strictObject({
  provider: z.string({ error: WORKER_VALUE_ERROR }).min(1, { error: WORKER_VALUE_ERROR })
    .refine(value => value === value.trim(), { error: WORKER_VALUE_ERROR }),
  model: z.string({ error: WORKER_VALUE_ERROR }).min(1, { error: WORKER_VALUE_ERROR })
    .refine(value => value === value.trim(), { error: WORKER_VALUE_ERROR }),
  reasoningEffort: z.string({ error: WORKER_VALUE_ERROR }).min(1, { error: WORKER_VALUE_ERROR })
    .refine(value => value === value.trim(), { error: WORKER_VALUE_ERROR }).optional(),
})
export type WorkerPin = z.infer<typeof WorkerPinSchema>

/** `name` 缺省/空白时回落 `id`（与 `parseRoles` 的读入口径一致）：在 schema 之前补齐，输出键序恒为六键顺序。 */
const fillName = (value: unknown): unknown => {
  const record = recordOf(value)
  if (record === undefined) return value
  return { ...record, name: typeof record.name === 'string' && record.name.trim() !== '' ? record.name : record.id }
}

/** 角色行的六个键（落盘 / 快照 / revision / 保存校验共用这一份字段定义）。 */
export const ROLE_ROW_FIELDS = {
  id: z.string({ error: ID_ERROR }).trim().regex(ROLE_ID_PATTERN, { error: ID_ERROR }),
  name: z.string().trim().min(1).catch(''),
  responsibility: z.string({ error: '职责不能为空' }).trim().min(1, { error: '职责不能为空' }),
  worker: WorkerPinSchema.optional(),
  sandbox: z.enum(ROLE_SANDBOX_VALUES, { error: `sandbox 只接受 ${ROLE_SANDBOX_VALUES.join(' / ')}` }).optional(),
  gate: z.enum(ROLE_GATE_VALUES, { error: `gate 只接受 ${ROLE_GATE_VALUES.join(' / ')}` }).optional(),
}

/** 角色行（zod 真源）：只留六键、键序固定；`worker` 缺省 = 没钉路由。 */
export const RoleRowSchema = z.preprocess(fillName, z.object(ROLE_ROW_FIELDS))
/** 整表保存的边界校验：六键之外一律拒（`role-service` 的 `validateRoleTable` 用）。 */
export const StrictRoleRowSchema = z.preprocess(fillName, z.strictObject(ROLE_ROW_FIELDS))
export type RoleRow = z.infer<typeof RoleRowSchema>

/** 只留落盘/快照共用的六个键（投影元数据一律不进）：解析后的行键序恒为六键顺序。 */
export const roleFieldsOf = (role: RoleRow): RoleRow => RoleRowSchema.parse(role)

/** 解析一张角色表：坏行直接丢（schema 判定），不炸整体。 */
export const parseRows = (rows: unknown): RoleRow[] => z.array(z.unknown()).catch([]).parse(rows).flatMap(row => {
  const parsed = RoleRowSchema.safeParse(row)
  return parsed.success ? [parsed.data] : []
})

/** 偏重推理的档位序列：计划/调研/修复/复核要先想清楚。 */
const EFFORT_DELIBERATE: readonly string[] = Object.freeze(['high', 'max', 'medium', 'low'])
/** 偏重执行的档位序列：实现/重构以中等强度为主。 */
const EFFORT_EXECUTE: readonly string[] = Object.freeze(['medium', 'high', 'low', 'max'])

/** 内置角色：角色行 + effort 偏好序列（偏元数据，不进落盘/快照）。 */
export type BuiltinRole = RoleRow & { effortPreference: readonly string[] }

/** 内置六角色（单源数据，顺序即生效表顺序）：id / 名称 / 职责 / effort 偏好 / 默认两键。 */
const BUILTIN_ROLES: readonly BuiltinRole[] = Object.freeze(([
  { id: 'plan', name: '计划', effortPreference: EFFORT_DELIBERATE, sandbox: 'write', gate: 'plan',
    responsibility: '只读探索后交一份可执行计划：先做不变量/入口/接缝分析与证据分级，再按计划模式提示的正文口径写计划；用 plan_save 落计划，遇到堵塞项如实报 blocked。不实现、不自批。' },
  { id: 'research', name: '调研', effortPreference: EFFORT_DELIBERATE, sandbox: 'readonly', gate: 'none',
    responsibility: '只读取证：把事实、推断、未知分开写清，给出候选方案与各自的代价/风险和一条建议；不改文件、不实现。' },
  { id: 'implement', name: '实现', effortPreference: EFFORT_EXECUTE, sandbox: 'write', gate: 'none',
    responsibility: '按已批准的计划做最小必要改动：不扩大范围、不顺手重构无关代码；改完自验（能跑检查就跑）并如实回报做了什么、没做什么。' },
  { id: 'fix', name: '修复', effortPreference: EFFORT_DELIBERATE, sandbox: 'write', gate: 'none',
    responsibility: '先复现再定位根因，只做最小修复并验证；复现不了或没修好要如实说，不给猜出来的结论。' },
  { id: 'refactor', name: '重构', effortPreference: EFFORT_EXECUTE, sandbox: 'write', gate: 'none',
    responsibility: '只改结构不改行为：先证明结构问题（同一判据有几份来源/写者）、记基线（测试/可观察行为），再按机制统一、小步推进、每步可回滚；不顺手加功能、不改公开契约。' },
  { id: 'review', name: '复核', effortPreference: EFFORT_DELIBERATE, sandbox: 'readonly', gate: 'none',
    responsibility: '独立只读复核：按计划与实测/实现对照，不改代码、不给自己签发通过；逐条区分阻断项、建议项与误报，并给出依据。' },
] satisfies BuiltinRole[]).map(role => Object.freeze(role)))

export type BuiltinRoleId = (typeof BUILTIN_ROLES)[number]['id']

/** 按 id 取内置角色定义；不是内置 id 返回 undefined。 */
export const builtinRoleOf = (id: unknown): BuiltinRole | undefined => (
  typeof id === 'string' ? BUILTIN_ROLES.find(role => role.id === id) : undefined
)

/** 六键的规范化比较键（worker 逐字段比，不看键序；缺省键归一成 null）。 */
const keyOf = (role: RoleRow): string => JSON.stringify([role.id, role.name, role.responsibility, role.sandbox, role.gate,
  role.worker == null ? null : [role.worker.provider, role.worker.model, role.worker.reasoningEffort ?? null]])

/** 两个角色是否等价；任意一边不存在时退化成同一性比较。 */
function sameRole(left: RoleRow | undefined, right: RoleRow | undefined): boolean {
  return left === undefined || right === undefined ? left === right : keyOf(left) === keyOf(right)
}

/** 按 id 去重（先到先得），保持配置顺序。 */
const firstById = (rows: readonly RoleRow[]): Map<string, RoleRow> => {
  const out = new Map<string, RoleRow>()
  for (const row of rows) if (!out.has(row.id)) out.set(row.id, row)
  return out
}

/**
 * **生效表**：内置角色（按固定顺序，配置里同 id 的行覆盖默认）+ 自定义角色（保持配置顺序）。
 * @param rows 配置解析出的角色表（`parseRoles` 的结果）
 */
export function completeRoleTable(rows: unknown): RoleRow[] {
  const byId = firstById(parseRows(rows))
  return [
    ...BUILTIN_ROLES.map(role => byId.get(role.id) ?? RoleRowSchema.parse(role)),
    ...[...byId.values()].filter(row => builtinRoleOf(row.id) === undefined),
  ]
}

/**
 * **落盘表**：自定义角色 + 与默认不同的内置覆盖（未改动的内置角色不写配置）。
 * @param rows 生效表（`completeRoleTable` 的结果）
 */
export function storedRolesOf(rows: unknown): RoleRow[] {
  return parseRows(rows).filter(row => !sameRole(row, builtinRoleOf(row.id)))
}

/** 投影行：生效表 + 只读元数据（`builtin` / `overridden` / `effortPreference`）。 */
export type DecoratedRole = RoleRow & {
  builtin: boolean
  overridden: boolean
  effortPreference: string[]
}

/**
 * **投影表**：生效表 + 只读元数据（`builtin` / `overridden` / `effortPreference`）。
 * 这些字段只给 UI 与内置默认路由解析用，回传保存前必须由 `client/src/role-payload.js` 剥掉。
 */
export function decorateRoles(rows: readonly RoleRow[]): DecoratedRole[] {
  return rows.map(row => {
    const builtin = builtinRoleOf(row.id)
    const role = RoleRowSchema.parse(row)
    return {
      ...role,
      builtin: builtin !== undefined,
      overridden: builtin !== undefined && !sameRole(role, builtin),
      effortPreference: builtin === undefined ? [] : [...builtin.effortPreference],
    }
  })
}

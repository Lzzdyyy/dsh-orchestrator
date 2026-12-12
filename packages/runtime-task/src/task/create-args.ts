// `task_create` 的**入参面**：zod schema 真源 + 纯归一（互斥/枚举/范围/校验/角色查表/目录/依赖）。
//
// 为什么要单列：这条流水线原先串在 `createTools` 里一个 497 行的 handler 中，新增一个参数要在
// 相距 300+ 行的 5 个位置各写一次（schema / 归一拒绝 / brief 快照 / created 日志 / 回执 note）。
// 现在「只校验」的新参数只需要在本文件加一条 schema + 一条归一，拒绝的审计日志由 handler 统一写。
//
// 纪律（重构，行为保持）：
//   - 工具入参的原子形状、类型与校验全部由 `TASK_CREATE_ATOMS` 的 zod schema 承担（`z.infer` 派生类型），
//     不再写逐字段的手写判定；拒绝文案与错误码不变，每个字段仍在原来的短路位置单独 safeParse。
//   - 拒绝的**短路顺序**与重构前逐条一致（旧字段 → sandbox/gate → role → 互斥 → goalRounds → validateBrief →
//     group → checks → checks/只读 → 角色 → Team 板 → target → 目录推断 → checks 需 target → depends）；
//     顺序一变，用户看到的第一条错误就变了，而契约测试抓不到。
//   - 只读、只记日志：不写台账、不 await（目录推断/依赖校验/Team 板只读校验由调用方注入）。
//   - `chain:'auto'` 历史兼容开关：2026-12-05 起不改变行为；形状非法值仍在原位置明确拒绝，合法值不进 brief/日志/回执。
import { z } from 'zod'
import { normalizeChecks, type Check } from '../../../runtime-core/src/acceptance.ts'
import { validateBrief, validateTargetDir } from '../../../runtime-core/src/brief.ts'
import { CHAIN_AUTO, CHAIN_AUTO_TOOL_DESC, TASK_CHAIN_TOOL_DESC } from '../../../kernel/src/copy.ts'
import type { RoleRow } from '../../../runtime-agents/src/builtin-roles.ts'
import { findRole, rolesOf } from '../../../runtime-agents/src/roles.ts'
import { ROLE_GATE_VALUES, ROLE_SANDBOX_VALUES } from '../../../kernel/src/role-facts.ts'
import { INDEX_TITLE } from '../workspace/scan.ts'
import { objectSchema, str, strList } from '../../../kernel/src/tool-kit.ts'
import type { ObjectSchema } from '../../../kernel/src/tool-kit.ts'
import { assertNever } from '../../../kernel/src/result.ts'

/**
 * `task_create.role` 的保留值：显式表示「继承协调者当前 worker / 预设」，不是角色 id。
 * schema 只校验非空字符串，「角色表不能占用该 id」仍由 findRole 的未知角色分支承担（inherit 不查表）。
 */
const ROLE_INHERIT = 'inherit'
const GOAL_ROUNDS_MAX = 50
const GOAL_ROUNDS_ERROR = 'goalRounds 只接受 0–50 的整数（0 = 不续跑，也是默认值）'

/** 「没给」的口径与旧 readEnum 逐字一致：undefined/null、以及 String(value).trim() 为空都算没给。 */
const blankToAbsent = (value: unknown): unknown =>
  value === undefined || value === null || String(value).trim() === '' ? undefined : value
const trimText = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value)
const trimOrEmpty = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : '')
const cleanScope = (value: string): string => value.trim().replace(/\\/g, '/').replace(/\/+$/, '').slice(0, 200)

/** 写域清单：先截断再去重（截断后相等的两条是同一个字符串，台账 write_scopes 不能留两条），最多 20 条。 */
const normalizeScopes = (items: readonly string[]): string[] => {
  const out: string[] = []
  for (const item of items) {
    const clean = cleanScope(item)
    if (clean === '' || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= 20) break
  }
  return out
}

/**
 * `task_create` 的**原子参数**形状（zod 真源）。
 *
 * 宿主机不保证按工具 schema 校验，这里是入参进入归一前的运行时边界。每个字段仍在原来的短路位置
 * 单独 safeParse（而不是整包一次拒绝），所以「先报哪个错」与全部拒绝文案都逐字不变；
 * 合法值的归一结果与原实现完全一致（空串/空白按没给，非法值忽略）。
 */
const TASK_CREATE_ATOMS = z.object({
  sandbox: z.preprocess(blankToAbsent, z.enum(ROLE_SANDBOX_VALUES).optional()),
  gate: z.preprocess(blankToAbsent, z.enum(ROLE_GATE_VALUES).optional()),
  role: z.preprocess(trimText, z.string().min(1, { error: 'role 不能为空' })),
  // 0–50 整数，缺省 0；其余值明确拒绝（不静默降级成 0）。
  goalRounds: z
    .number({ error: GOAL_ROUNDS_ERROR })
    .refine(value => Number.isInteger(value) && value >= 0 && value <= GOAL_ROUNDS_MAX, { error: GOAL_ROUNDS_ERROR })
    .nullish()
    .transform(value => value ?? 0),
  // 兼容参数：合法值（'' / 'auto'）不进 draft/brief/日志/回执，非法值在原位置明确拒绝。
  chain: z.preprocess(
    (value: unknown) => (typeof value === 'string' ? value.trim() : String(value ?? '').trim()),
    z.enum(['', CHAIN_AUTO]),
  ),
  group: z.preprocess(trimOrEmpty, z.string().min(1, { error: 'group 不能为空' })),
  teamTaskId: z.preprocess(trimOrEmpty, z.string()),
  target: z.preprocess(trimOrEmpty, z.string()),
  priority: z.number().catch(0).transform(value => Math.max(-10, Math.min(10, Math.trunc(value)))),
  writeScopes: z
    .array(z.unknown())
    .catch([])
    .transform(items => normalizeScopes(items.filter((item): item is string => typeof item === 'string'))),
})

/** zod 收窄后的 `task_create` 原子参数类型（工具入参边界的创建参数面）。 */
export type TaskCreateAtoms = z.infer<typeof TASK_CREATE_ATOMS>

/** `task_create` 的 schema 真源（工具描述在 tools.js，因为那不是「参数面」）。 */
export const TASK_CREATE_SCHEMA: ObjectSchema = objectSchema({
  title: str('一句话任务名'),
  goal: str('要达成的目标'),
  worker: {
    ...objectSchema({ provider: str('原生模型供应商 ID'), model: str('原生模型 ID'), reasoningEffort: str('可选：推理强度 ID') }),
    required: ['provider', 'model'],
  },
  role: str(`必填：专家角色 id（配置键 roles 定义）；沿用协调者时显式传 "${ROLE_INHERIT}"`),
  constraints: strList('约束，可空'),
  acceptance: strList('验收标准，至少一条'),
  checks: {
    type: 'array',
    description: '可选：机器可判定验收，交付前按 argv 执行；失败即拒绝交付。1–5 条。',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: str('检查名（缺省 check-1..check-5；同一任务内唯一）'),
        command: { type: 'array', items: { type: 'string' }, description: 'argv 数组（每项 ≤2000 字符，最多 16 项）' },
        timeoutMs: { type: 'number', description: '超时毫秒（1000–600000，默认 120000）' },
        skipIfMissing: { type: 'boolean', description: '命令不存在时跳过而不是判失败' },
      },
    },
  },
  refs: strList('背景资料，如文件路径，可空'),
  user_verbatim: str('用户原话，可空'),
  teamTaskId: str('可选：关联官方 Team 板任务 id；只读校验并记下 revision'),
  target: str('目标目录：可空；给了必须是已存在的绝对路径'),
  sandbox: { type: 'string', enum: [...ROLE_SANDBOX_VALUES], description: 'write（默认）｜readonly｜full（danger-full-access：只改沙箱、不增加工具、不绕审批）；与 gate:"plan" 互斥' },
  gate: { type: 'string', enum: [...ROLE_GATE_VALUES], description: 'none（默认）｜plan（先探索交回计划，批准后执行）；与 sandbox:"readonly" / "full" 互斥' },
  dependsOn: strList(TASK_CHAIN_TOOL_DESC),
  chain: { type: 'string', enum: ['auto'], description: CHAIN_AUTO_TOOL_DESC },
  group: str('必填的分组名（1–80 字）：同一需求拆成多条或彼此有 dependsOn 链的放同一组，跨需求分开'),
  goalRounds: { type: 'number', description: '续跑轮次预算 0–50（默认 0 = 不续跑）；与 gate:"plan" 互斥' },
  writeScopes: strList('可选写域（目录/文件路径）；与活跃未隔离任务重叠时按 sameDirGuard 拒绝或警告'),
  priority: { type: 'number', description: '优先级，-10..10，默认 0；高的先派发' },
  allowConcurrent: { type: 'boolean', description: '显式放行同写域并发；放行后返回会标注风险' },
  worktree: { type: 'boolean', description: '新建 git worktree 隔离执行；与 sandbox:"readonly" / gate:"plan" 互斥' },
  worktreeBase: str('隔离基线：分支名或 commit-ish（缺省 "default"=默认分支）'),
  worktreeBranch: str('新建检出的分支名：`<type>/<slug>`（type 取 feat/fix/docs/refactor/chore/test/perf/build/ci/style/revert）'),
  worktreeMode: str('"new"（默认，新建检出）或 "continue"（复用已有检出）'),
  worktreeCleanup: str('终态后清理："off"（默认）｜"checkout-only"（只删检出）｜"full"（连分支一起删）'),
})
// 顶层必填：group 与 role（模型侧契约；宿主机不保证按 required 校验，唯一硬闸是 normalizeTaskCreate 的检查）。
TASK_CREATE_SCHEMA.required = ['group', 'role']

/** 专家角色（配置 `roles` 解析后的运行时视图）。 */
export type RoleEntry = RoleRow

/** 规范化后的验收检查（acceptance 的 schema 产物）。 */
export type TaskCheck = Check

/** 依赖校验的成功形态（deps.validateDepends）。 */
export interface ValidatedDepends {
  ok: true
  ids: string[]
}

const WorkspaceSchema = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  path: z.string().optional(),
})

/** 目录推断的返回（调用方注入的只读判定）。 */
const InferTargetSchema = z.union([
  z.object({ ok: z.literal(true), workspace: WorkspaceSchema.optional() }),
  z.object({ ok: z.literal(false), candidates: z.array(WorkspaceSchema) }),
])

/** 官方 Team 板关联的返回（调用方注入的只读校验）。 */
const LinkTeamTaskSchema = z.union([
  z.object({ ok: z.literal(true), task: z.object({ id: z.string(), revision: z.number().nullish() }), note: z.string().optional() }),
  z.object({ ok: z.literal(false), code: z.string().optional(), reason: z.string().optional() }),
])

/** 目录推断命中的工作区。 */
export type InferredWorkspace = z.infer<typeof WorkspaceSchema>
export type InferTargetResult = z.infer<typeof InferTargetSchema>
export type LinkTeamTaskResult = z.infer<typeof LinkTeamTaskSchema>

/** 调用方（tools/task-create.ts）注入的只读能力。 */
export interface TaskCreateContext {
  config: object
  log: (event: string, fields?: Record<string, unknown>) => void
  agentId?: string
  callId?: string
  sanitizeFacing: (text: string) => string
  validateDepends: (values: unknown) => { ok: true; ids: string[] } | { ok: false; error: string }
  inferTarget: (input: { title: unknown; goal: unknown }) => InferTargetResult
  defaultDir: () => string | undefined
  linkTeamTask: (teamTaskId: string) => LinkTeamTaskResult
}

/** 归一后的创建草稿（brief/receipt 与 handler 的唯一输入）。 */
const DraftSchema = z.object({
  sandbox: z.string(),
  gate: z.string(),
  modeSource: z.string(),
  writableRoot: z.string(),
  artifactDir: z.string(),
  readOnly: z.boolean(),
  planFirst: z.boolean(),
  fullAccess: z.boolean(),
  goalRounds: z.number(),
  checks: z.array(z.object({ name: z.string(), argv: z.array(z.string()), timeoutMs: z.number(), skipIfMissing: z.boolean() })),
  roleEntry: z.custom<RoleEntry>().optional(),
  teamTask: z.object({ id: z.string(), revision: z.number().nullish() }).nullable(),
  teamTaskNote: z.string(),
  effectiveTarget: z.string().optional(),
  guardTarget: z.string().optional(),
  inferred: WorkspaceSchema.optional(),
  title: z.string(),
  goal: z.string(),
  depends: z.object({ ok: z.literal(true), ids: z.array(z.string()) }),
  groupId: z.string().nullable(),
  writeScopes: z.array(z.string()),
  priority: z.number(),
})

export type TaskCreateDraft = z.infer<typeof DraftSchema>

/** 可读拒绝：`detail` 里的键名与重构前的审计日志逐字一致（handler 只补 callId）。 */
const RejectSchema = z.object({
  ok: z.literal(false),
  conflict: z.boolean().optional(),
  reason: z.string(),
  text: z.string(),
  detail: z.record(z.string(), z.unknown()),
})

export type RejectResult = z.infer<typeof RejectSchema>
export type TaskCreateResult = { ok: true; draft: TaskCreateDraft } | RejectResult

const reject = (reason: string, text: string, extra: Record<string, unknown> = {}): RejectResult =>
  ({ ok: false, reason, text, detail: { reason, ...extra } })

/** 互斥类拒绝：handler 要把它抛成工具错误（`TaskCreatePermissionConflict`），不是成功文本。 */
const conflict = (reason: string, text: string, extra: Record<string, unknown> = {}): RejectResult =>
  ({ ok: false, conflict: true, reason, text, detail: { reason, ...extra } })

/**
 * 入参被拒的判别联合：每个变体自带精确载荷，文案与错误码由 `renderIssue` 穷尽匹配产生。
 * 原子字段（sandbox/gate/role/goalRounds/chain/group）的拒绝来自同一个 zod parse 的 issue；
 * 其余变体来自需要查台账/注入能力的判定（角色表、Team 板、目录推断、依赖）。
 */
type TaskCreateIssue =
  | { kind: 'sandbox-invalid'; value: unknown }
  | { kind: 'gate-invalid'; value: unknown }
  | { kind: 'role-required'; value: unknown }
  | { kind: 'goal-rounds'; value: unknown }
  | { kind: 'chain-invalid'; value: unknown }
  | { kind: 'group-required'; value: unknown }
  | { kind: 'validation'; errors: readonly string[] }
  | { kind: 'checks'; message: string }
  | { kind: 'checks-readonly-conflict' }
  | { kind: 'role-unknown'; roleId: string; roles: readonly string[] }
  | { kind: 'team-task'; reason: string; code?: string }
  | { kind: 'target'; message: string }
  | { kind: 'target-ambiguous'; candidates: readonly InferredWorkspace[] }
  | { kind: 'checks-without-target' }
  | { kind: 'depends'; message: string }

/** 原子字段的拒绝优先级（与重构前的逐字段短路顺序一致）。 */
const ATOM_FIELDS = ['sandbox', 'gate', 'role', 'goalRounds', 'chain', 'group'] as const
type AtomField = (typeof ATOM_FIELDS)[number]

/** zod issue → 域 ADT：原子字段与变体一一对应，穷尽匹配。 */
function issueOf(field: AtomField, value: unknown): TaskCreateIssue {
  switch (field) {
    case 'sandbox': return { kind: 'sandbox-invalid', value }
    case 'gate': return { kind: 'gate-invalid', value }
    case 'role': return { kind: 'role-required', value }
    case 'goalRounds': return { kind: 'goal-rounds', value }
    case 'chain': return { kind: 'chain-invalid', value }
    case 'group': return { kind: 'group-required', value }
    default: return assertNever(field)
  }
}

/** 一次 parse 的 issues 按字段优先级收口成第一个 ADT；原子字段之外没有 issue（其余字段都有 catch/default）。 */
const atomIssueOf = (issues: readonly { path: PropertyKey[] }[], args: Record<string, unknown>): TaskCreateIssue | undefined => {
  for (const field of ATOM_FIELDS) {
    if (issues.some(issue => issue.path[0] === field)) return issueOf(field, args[field] ?? null)
  }
  return undefined
}

/** ADT → 可读拒绝（错误码与既有集合一致，文案由变体载荷拼出）。 */
function renderIssue(issue: TaskCreateIssue): RejectResult {
  switch (issue.kind) {
    case 'sandbox-invalid':
      return reject('sandbox-invalid', `sandbox 只接受 ${enumText(ROLE_SANDBOX_VALUES)}（write=默认、readonly=只读、full=完整访问）；收到的是 ${JSON.stringify(issue.value)}。`, { value: String(issue.value).trim() })
    case 'gate-invalid':
      return reject('gate-invalid', `gate 只接受 ${enumText(ROLE_GATE_VALUES)}（none=默认、plan=计划模式）；收到的是 ${JSON.stringify(issue.value)}。`, { value: String(issue.value).trim() })
    case 'role-required':
      return reject('role-required', `缺少 role：必须显式传专家角色 id（配置 roles 定义；内置角色可用）。沿用协调者请传 role:"${ROLE_INHERIT}"。收到的是 ${JSON.stringify(issue.value)}。`, { value: issue.value })
    case 'goal-rounds':
      return reject('goal-rounds', `${GOAL_ROUNDS_ERROR}：收到的是 ${JSON.stringify(issue.value)}。`, { value: issue.value })
    case 'chain-invalid':
      return reject('chain-invalid', `chain 只接受 "${CHAIN_AUTO}"（兼容保留，传与不传行为一样）；收到的是 ${JSON.stringify(issue.value)}。`, { value: issue.value })
    case 'group-required':
      return reject('group-required', `缺少 group：必须传非空分组名（1–80 字），同一需求拆成的多条子任务放同一组；收到的是 ${JSON.stringify(issue.value)}。`, { value: issue.value })
    case 'validation':
      return reject('validation', `任务描述不完整：${issue.errors.join('；')}。补齐后再派。`, { message: issue.errors.join('；') })
    case 'checks':
      return reject('checks', `checks 不合法：${issue.message}。`, { message: issue.message })
    case 'checks-readonly-conflict':
      return reject('checks-readonly-conflict', '只读任务不接受 checks：验收命令在插件宿主进程里执行，无法保证「只读」；要跑测试/构建就别传 sandbox:"readonly"。')
    case 'role-unknown':
      return reject('role-unknown', issue.roles.length === 0
        ? `未知专家角色 "${issue.roleId}"：当前配置「roles」里还没有配置任何角色。`
        : `未知专家角色 "${issue.roleId}"：当前配置「roles」里没有它；可用：${issue.roles.join('、')}。`, { role: issue.roleId })
    case 'team-task':
      return reject('team-task', `官方 Team 任务关联失败：${issue.reason}。`, { code: issue.code })
    case 'target':
      return reject('target', `${issue.message}。`, { message: issue.message })
    case 'target-ambiguous':
      return reject('target-ambiguous', `匹配到多个工作区，未创建任务。请让用户确认目标目录，再用 target 指定绝对路径：\n${issue.candidates.map(item => `- ${item.title ?? item.path} → ${item.path}`).join('\n')}`, { candidates: issue.candidates.length })
    case 'checks-without-target':
      return reject('checks-without-target', 'checks 需要 target 目录：验收命令只在任务目标目录（或 worktree 检出）里执行；请给 target 绝对路径后再派。')
    case 'depends':
      return reject('depends', `依赖不合法：${issue.message}。`, { message: issue.message })
    default: return assertNever(issue)
  }
}

/** 一次性切换：旧三字段出现即显式拒（宿主机不保证按 schema 校验，静默忽略 = 用户以为只读其实可写）。 */
const LEGACY_MODE_FIELDS = Object.freeze(['readOnly', 'planFirst', 'access'] as const)
const LEGACY_MODE_FIELDS_TEXT = 'task_create 的权限参数已改成两个原子字段 sandbox / gate，旧字段 readOnly / planFirst / access 全部停用：'
  + "\n- readOnly: true → sandbox: 'readonly'"
  + "\n- access: 'full' → sandbox: 'full'"
  + "\n- planFirst: true → sandbox: 'write', gate: 'plan'"
  + '\n去掉旧字段、按上面的映射改写后重试（都不传 = write + none）。'

/** 枚举入参的文案（拒绝时逐字复用，参数名与取值都来自同一处）。 */
const enumText = (values: readonly string[]): string => values.map(value => `"${value}"`).join(' / ')

/**
 * 归一 `task_create` 入参。
 *
 * @param args 模型给的原始入参
 * @param ctx 调用方（tools.js）注入的只读能力
 */
export function normalizeTaskCreate(args: Record<string, unknown>, ctx: TaskCreateContext): TaskCreateResult {
  const { config, log, agentId, callId, sanitizeFacing, validateDepends, inferTarget, defaultDir, linkTeamTask } = ctx
  // ① 旧三字段显式拒（新旧同传也是这个码：旧字段不合法，不能因为新字段合法就放行）。
  const legacyFields = LEGACY_MODE_FIELDS.filter(key => args[key] !== undefined)
  if (legacyFields.length > 0) return conflict('LEGACY_MODE_FIELDS', LEGACY_MODE_FIELDS_TEXT, { fields: legacyFields })
  // ② 原子参数一次 parse：给了就必须命中，不静默降级成默认；issue 按字段优先级映射成 ADT。
  const atomsParsed = TASK_CREATE_ATOMS.safeParse(args)
  if (!atomsParsed.success) {
    const issue = atomIssueOf(atomsParsed.error.issues, args)
    return issue === undefined ? reject('validation', 'task_create 入参不合法', {}) : renderIssue(issue)
  }
  const atoms = atomsParsed.data
  // 角色先查表拿两键默认（未知角色仍在原位置拒）；继承哨兵不查表。
  const inheritRole = atoms.role === ROLE_INHERIT
  const roleId = inheritRole ? '' : atoms.role
  const roleEntry: RoleEntry | undefined = inheritRole ? undefined : findRole(config, roleId)
  const sandbox = atoms.sandbox ?? (roleEntry?.sandbox ?? 'write')
  const gate = atoms.gate ?? (roleEntry?.gate ?? 'none')
  const modeSource = atoms.sandbox !== undefined || atoms.gate !== undefined
    ? 'task'
    : (roleEntry?.sandbox !== undefined || roleEntry?.gate !== undefined ? 'role' : 'default')
  // 派生事实（不是入参）：只读 / 计划未批准都不注册 target 可写根、不授予产物目录。
  const grantsRoots = sandbox !== 'readonly' && gate !== 'plan'
  const readOnly = sandbox === 'readonly', planFirst = gate === 'plan', fullAccess = sandbox === 'full'
  // ③ 互斥：计划闸门只接受 sandbox:"write"（只读永远不切回可写；完整访问与计划阶段兜底相悖）。
  if (planFirst && readOnly) {
    return conflict('SANDBOX_GATE_CONFLICT', '计划闸门（gate:"plan"）与只读沙箱（sandbox:"readonly"）互斥：'
      + '只读任务永远不切回可写，计划任务批准后要执行。请按用户授权二选一，省略另一个字段。')
  }
  if (planFirst && fullAccess) {
    return conflict('SANDBOX_GATE_CONFLICT', '计划闸门（gate:"plan"）与完整访问（sandbox:"full"）互斥：'
      + '计划阶段靠「不注册可写根」兜底，不可能同时要完整访问。计划任务须保留 gate:"plan"，省略 sandbox。')
  }
  // 计划模式 + 自动续跑互斥：计划任务每轮都要停下来等批准，续轮会绕过「批准」这道闸门。
  if (atoms.goalRounds > 0 && planFirst) {
    return reject('goal-rounds-plan-conflict', '计划闸门（gate:"plan"）不接受 goalRounds：计划任务每轮结束都要停下来等批准，自动续轮会绕过批准闸门。'
      + '先用 gate:"plan" 探索、批准后用 task_message 续派；或直接派执行任务并配 goalRounds。')
  }
  log('task.create.requested', { agentId, detail: { title: args.title, goal: args.goal, readOnly, planFirst, access: fullAccess ? 'full' : null, goalRounds: atoms.goalRounds, callId } })
  const errors = validateBrief(args)
  if (errors.length > 0) return renderIssue({ kind: 'validation', errors })
  // P2-1 A1：机器可判定验收。校验在派发前做完（避免建了任务才发现命令写错）。
  const normalizedChecks = normalizeChecks(args.checks)
  if (normalizedChecks.ok !== true) return renderIssue({ kind: 'checks', message: normalizedChecks.error })
  const checks: TaskCheck[] = normalizedChecks.checks
  // 只读任务语义是「这个子会话不写」，而检查是**宿主进程**执行，两者放一起等于给只读任务开写后门。
  if (readOnly && checks.length > 0) return renderIssue({ kind: 'checks-readonly-conflict' })
  // 专家角色（R6）：只查表 + 快照；角色拼错（或被删）在创建期就拒建。
  if (roleId !== '' && roleEntry === undefined) {
    return renderIssue({ kind: 'role-unknown', roleId, roles: rolesOf(config).map((entry: { id: string }) => entry.id) })
  }
  // P2-4（D6）：可选关联官方 Team 板任务。只读校验，不 claim、不改官方任务。
  let teamTask: TaskCreateDraft['teamTask'] = null
  let teamTaskNote = ''
  if (atoms.teamTaskId !== '') {
    const linked = linkTeamTask(atoms.teamTaskId)
    if (linked.ok !== true) return renderIssue({ kind: 'team-task', reason: linked.reason ?? '未知原因', code: linked.code })
    teamTask = { id: linked.task.id, revision: linked.task.revision }
    teamTaskNote = `官方板：已关联「${teamTask.id}」（创建时 revision ${teamTask.revision ?? '未知'}）；确认交付时按 CAS 反写完成，冲突只提示、不阻塞本地交付。${linked.note === '' ? '' : `\n${linked.note}`}`
  }
  // 显式 target 先归一：空串/全空白等价于没传（模型常用 "" 表示没有）。
  const targetError = validateTargetDir(atoms.target)
  if (targetError !== undefined) return renderIssue({ kind: 'target', message: targetError })
  // 没传 target 时才推断：唯一命中用它的 path 并落 target_dir；多命中列候选、不建任务。
  let effectiveTarget: string | undefined = atoms.target === '' ? (args.title === INDEX_TITLE ? defaultDir() : undefined) : atoms.target
  let inferred: InferredWorkspace | undefined
  if (effectiveTarget === undefined) {
    const match = inferTarget({ title: args.title, goal: args.goal })
    if (match.ok === false) return renderIssue({ kind: 'target-ambiguous', candidates: match.candidates })
    if (match.workspace !== undefined) {
      effectiveTarget = match.workspace.path
      inferred = match.workspace
      log('task.create.target-inferred', { agentId, detail: { workspaceId: match.workspace.id, path: match.workspace.path, callId } })
    }
  }
  // 验收命令只在任务自己的目录里跑（安全边界）：没有 target 就没有执行目录，不建任务。
  if (checks.length > 0 && effectiveTarget === undefined) return renderIssue({ kind: 'checks-without-target' })
  // P0-2/F：无 target 的任务按**派发时的父 cwd**归一，并把归一结果写进 brief.inheritedTarget。
  const guardTarget = effectiveTarget ?? defaultDir()
  // 版本 B：标题是回执/面板/计划文件名/通知的公共出口——写入前把台账已知编号换成 tk-。
  const title = sanitizeFacing(String(args.title).trim())
  const goal = String(args.goal).trim()
  const depends = validateDepends(args.dependsOn)
  if (depends.ok === false) return renderIssue({ kind: 'depends', message: depends.error })
  return {
    ok: true,
    draft: {
      sandbox, gate, modeSource, writableRoot: grantsRoots ? 'target' : 'none', artifactDir: grantsRoots ? 'staging' : 'none',
      readOnly, planFirst, fullAccess, goalRounds: atoms.goalRounds, checks, roleEntry,
      teamTask, teamTaskNote, effectiveTarget, guardTarget, inferred,
      title, goal, depends, groupId: atoms.group.slice(0, 80), writeScopes: atoms.writeScopes, priority: atoms.priority,
    },
  }
}

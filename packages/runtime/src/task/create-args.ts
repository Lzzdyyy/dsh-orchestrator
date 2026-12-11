// `task_create` 的**入参面**：schema 真源 + 纯归一（互斥/枚举/范围/校验/角色查表/目录/依赖）。
//
// 为什么要单列：这条流水线原先串在 `createTools` 里一个 497 行的 handler 中，新增一个参数要在
// 相距 300+ 行的 5 个位置各写一次（schema / 归一拒绝 / brief 快照 / created 日志 / 回执 note）。
// 现在「只校验」的新参数只需要在本文件加一条 schema + 一条归一，拒绝的审计日志由 handler 统一写。
//
// 纪律（重构，行为保持）：
//   - schema 与全部拒绝文案**逐字**搬自重构前的 tools.js，一个字都没改；
//   - 拒绝的**短路顺序**与重构前逐条一致（plan/readOnly → access → goalRounds → chain → validateBrief →
//     group → checks → checks/只读 → 角色 → Team 板 → target → 目录推断 → checks 需 target → depends）；
//     阶段 2 起前三步换成「旧字段拒 → 枚举校验 → sandbox/gate 互斥」，其余位置一字不动：
//     顺序一变，用户看到的第一条错误就变了，而契约测试抓不到；
//   - 只读、只记日志：不写台账、不 await（目录推断/依赖校验/Team 板只读校验由调用方注入）。
//   - 运行时边界：宿主传入的 unknown 原子参数在这里用 zod 逐字段收窄（见 TASK_CREATE_ATOMS），
//     校验失败仍走下面既有的拒绝文案与短路顺序（zod 只做形状判定，不产生新文案）。
import { z } from 'zod'
import { normalizeChecks } from '../acceptance.ts'
import { validateBrief, validateTargetDir } from '../brief.ts'
import { CHAIN_AUTO_TOOL_DESC, TASK_CHAIN_TOOL_DESC } from '../../../kernel/src/copy.ts'
import { CHAIN_AUTO } from '../delivered.ts'
import { normalizeGoalRounds } from '../goal.ts'
import type { RoleRow } from '../builtin-roles.ts'
import { findRole, rolesOf } from '../roles.ts'
import { ROLE_GATE_VALUES, ROLE_SANDBOX_VALUES } from '../../../kernel/src/role-facts.ts'
import { INDEX_TITLE } from '../workspace/scan.ts'
import { objectSchema, str, strList } from '../../../kernel/src/tool-kit.ts'
import type { ObjectSchema } from '../../../kernel/src/tool-kit.ts'

/**
 * `task_create.role` 的保留值：显式表示「继承协调者当前 worker / 预设」，不是角色 id。
 * 现在只有这一处定义（参数面）；zod 边界（TASK_CREATE_ATOMS）只校验非空字符串，
 * 「角色表不能占用该 id」仍由 findRole 的未知角色分支承担（inherit 不查表）。
 */
const ROLE_INHERIT = 'inherit'

/** 「没给」的口径与旧 readEnum 逐字一致：undefined/null、以及 String(value).trim() 为空都算没给。 */
const blankToAbsent = (value: unknown): unknown =>
  value === undefined || value === null || String(value).trim() === '' ? undefined : value

/**
 * `task_create` 的**原子参数**形状（zod 真源）：sandbox / gate / role / goalRounds / chain / group。
 *
 * 宿主不保证按 schema 校验，这里是入参进入归一前的运行时边界。每个字段仍在原来的短路位置
 * 单独 safeParse（而不是整包一次拒绝），所以「先报哪个错」与全部拒绝文案都逐字不变；
 * 合法值的归一结果与原实现完全一致（空串/空白按没给）。
 */
const TASK_CREATE_ATOMS = z.object({
  sandbox: z.preprocess(blankToAbsent, z.enum(ROLE_SANDBOX_VALUES).optional()),
  gate: z.preprocess(blankToAbsent, z.enum(ROLE_GATE_VALUES).optional()),
  role: z.preprocess(
    (value: unknown) => (typeof value === 'string' ? value.trim() : value),
    z.string().min(1, { error: 'role 不能为空' }),
  ),
  // 取值口径只有 normalizeGoalRounds 一份（0–50 整数，缺省 0）；这里只把失败变成 zod issue。
  goalRounds: z.unknown().transform((value, ctx) => {
    const rounds = normalizeGoalRounds(value)
    if (rounds === undefined) {
      ctx.addIssue({ code: 'custom', message: 'goalRounds 只接受 0–50 的整数' })
      return z.NEVER
    }
    return rounds
  }),
  chain: z.preprocess(
    (value: unknown) => (typeof value === 'string' ? value.trim() : String(value ?? '').trim()),
    z.enum(['', CHAIN_AUTO]),
  ),
  group: z.preprocess(
    (value: unknown) => (typeof value === 'string' ? value.trim() : ''),
    z.string().min(1, { error: 'group 不能为空' }),
  ),
})

/** zod 收窄后的 `task_create` 原子参数类型（工具入参边界的创建参数面）。 */
export type TaskCreateAtoms = z.infer<typeof TASK_CREATE_ATOMS>

/** `task_create` 的 schema 真源（工具描述在 tools.js，因为那不是「参数面」）。 */
export const TASK_CREATE_SCHEMA: ObjectSchema = objectSchema({
  title: str('一句话任务名，卡片上显示'),
  goal: str('要达成的目标，一两句话'),
  worker: {
    ...objectSchema({
      provider: str('原生模型供应商 ID'),
      model: str('原生模型 ID'),
      reasoningEffort: str('可选：该模型支持的推理强度 ID'),
    }),
    required: ['provider', 'model'],
  },
  role: str('必填：专家角色 id（配置键 roles 定义；只给职责与默认路由，不是会话角色）。'
    + `要沿用协调者当前 worker / 预设时显式传 "${ROLE_INHERIT}"——省略或空串一律拒绝`),
  constraints: strList('约束，可空'),
  acceptance: strList('验收标准，至少一条'),
  checks: {
    type: 'array',
    description: '可选：机器可判定验收，交付前在任务 target / worktree 目录按 argv 执行；失败即拒绝交付、任务保持进行中。'
      + '1–5 条；task_report 不能覆盖。',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: str('检查名（缺省 check-1..check-5；同一任务内必须唯一）'),
        command: {
          type: 'array',
          items: { type: 'string' },
          description: 'argv 数组：第 1 项是命令、其余是参数（每项 ≤2000 字符，最多 16 项）',
        },
        timeoutMs: { type: 'number', description: '超时毫秒（1000–600000，默认 120000）' },
        skipIfMissing: { type: 'boolean', description: '命令不存在（ENOENT）时跳过而不是判失败' },
      },
    },
  },
  refs: strList('背景资料，如文件路径，可空'),
  user_verbatim: str('用户原话，可空'),
  teamTaskId: str('可选：关联官方 Team 板任务 id（仅团队开启时）。只读校验并记下 revision；'
    + '确认交付时按 CAS 标 complete，冲突只提示'),
  target: str('目标目录：可空；给了必须是已存在的绝对路径，子会话在该目录运行'),
  sandbox: {
    type: 'string',
    enum: [...ROLE_SANDBOX_VALUES],
    description: '沙箱档位：write（默认）｜readonly（只读：读正常，写文件/写 shell 被拒）｜'
      + 'full（danger-full-access：只改沙箱，不增加工具、不绕审批）。与 gate:"plan" 互斥',
  },
  gate: {
    type: 'string',
    enum: [...ROLE_GATE_VALUES],
    description: '执行闸门：none（默认）｜plan（计划模式：先探索并交回计划，用户批准后才执行；'
      + '探索期沙箱 workspace-write、仓库不可写；只接受 sandbox:"write"）',
  },
  dependsOn: strList(TASK_CHAIN_TOOL_DESC),
  chain: {
    type: 'string',
    enum: [CHAIN_AUTO],
    description: CHAIN_AUTO_TOOL_DESC,
  },
  group: str('必填的分组名（1–80 字，如“登录改造”）：同一需求拆成多条、或彼此有 dependsOn 链的放同一组；'
    + '跨需求分开，组名取需求语义；面板按组汇总、task_list({ group }) 可过滤。'),
  goalRounds: {
    type: 'number',
    description: '续跑轮次预算 0–50（默认 0 = 不续跑）。>0 时平台 goal 以 maxGoalRounds=N 保持 armed，由宿主轮次驱动；'
      + '与 gate:"plan" 互斥。进度看 task_status 的「目标轮次」',
  },
  writeScopes: strList('可选写域（目录/文件路径）；与活跃未隔离任务重叠时按配置 sameDirGuard 拒绝或警告（不是文件锁）'),
  priority: { type: 'number', description: '优先级，-10..10，默认 0；高的先派发' },
  allowConcurrent: { type: 'boolean', description: '显式放行同写域并发；放行后返回会标注风险' },
  worktree: { type: 'boolean', description: '在目标仓库新建 git worktree 隔离执行；不传按 worktreePolicy 兜底（required 自动建）；与 sandbox:"readonly" / gate:"plan" 互斥' },
  worktreeBase: str('隔离基线：分支名或 commit-ish（缺省 "default"=默认分支）；近 N 天有 ≥2 个活跃分支时返回 needsBranchChoice，先问用户'),
  worktreeBranch: str('新建检出的分支名（必填）：`<type>/<slug>`，type 取 feat|fix|docs|refactor|chore|test|perf|build|ci|style|revert，'
    + 'slug 为小写 ASCII kebab（1–40 字符）。缺省/不规范/已存在都直接报错；`worktreeMode:"continue"` 复用不需要'),
  worktreeMode: str('"new"（默认，新建检出）或 "continue"（复用同 group/dependsOn 的已有检出）'),
  worktreeCleanup: str('终态后清理："off"（默认，检出+分支都保留）｜"checkout-only"（只删检出）｜"full"（连分支一起删）'),
})
// 顶层必填：group 与 role（模型侧契约；宿主不保证按 required 校验，唯一硬闸是 normalizeTaskCreate 的检查）。
TASK_CREATE_SCHEMA.required = ['group', 'role']

/** 专家角色（配置 `roles` 解析后的运行时视图）。 */
export type RoleEntry = RoleRow

/** 规范化后的验收检查（acceptance.normalizeChecks 的产物）。 */
export interface TaskCheck {
  name: string
  argv: string[]
  timeoutMs: number
  skipIfMissing: boolean
}

/** 依赖校验的成功形态（deps.validateDepends）。 */
export interface ValidatedDepends {
  ok: true
  ids: string[]
}

/** 目录推断命中的工作区。 */
export interface InferredWorkspace {
  id?: string
  title?: string
  path?: string
}

export type InferTargetResult =
  | { ok: true; workspace?: InferredWorkspace }
  | { ok: false; candidates: InferredWorkspace[] }

export type LinkTeamTaskResult =
  | { ok: true; task: { id: string; revision?: number | null }; note?: string }
  | { ok: false; code?: string; reason?: string }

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
export interface TaskCreateDraft {
  sandbox: string
  gate: string
  modeSource: string
  writableRoot: string
  artifactDir: string
  readOnly: boolean
  planFirst: boolean
  fullAccess: boolean
  goalRounds: number
  checks: TaskCheck[]
  roleEntry: RoleEntry | undefined
  teamTask: { id: string; revision?: number | null } | null
  teamTaskNote: string
  effectiveTarget: string | undefined
  guardTarget: string | undefined
  inferred: InferredWorkspace | undefined
  title: string
  goal: string
  depends: ValidatedDepends
  groupId: string | null
  writeScopes: string[]
  priority: number
}

/** 可读拒绝：`detail` 里的键名与重构前的审计日志逐字一致（handler 只补 callId）。 */
export interface RejectResult {
  ok: false
  conflict?: boolean
  reason: string
  text: string
  detail: Record<string, unknown>
}

export type TaskCreateResult = { ok: true; draft: TaskCreateDraft } | RejectResult

// 分组 / 写域 / 优先级：都只做轻量归一，非法值忽略（逐字搬自 tools.js）。
const normalizeGroup = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text.slice(0, 80)
}
const normalizeScopes = (value: unknown): string[] => {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    // 先截断再去重：截断后相等的两条写域是同一个字符串，台账 write_scopes 不能留两条。
    const text = item.trim().replace(/\\/g, '/').replace(/\/+$/, '').slice(0, 200)
    if (text === '' || out.includes(text)) continue
    out.push(text)
    if (out.length >= 20) break
  }
  return out
}
const normalizePriority = (value: unknown): number => {
  if (!Number.isFinite(value)) return 0
  return Math.max(-10, Math.min(10, Math.trunc(value as number)))
}

const reject = (reason: string, text: string, extra: Record<string, unknown> = {}): RejectResult =>
  ({ ok: false, reason, text, detail: { reason, ...extra } })

/** 互斥类拒绝：handler 要把它抛成工具错误（`TaskCreatePermissionConflict`），不是成功文本。 */
const conflict = (reason: string, text: string, extra: Record<string, unknown> = {}): RejectResult =>
  ({ ok: false, conflict: true, reason, text, detail: { reason, ...extra } })

/** 一次性切换：旧三字段出现即显式拒（宿主不保证按 schema 校验，静默忽略 = 用户以为只读其实可写）。 */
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
  if (legacyFields.length > 0) {
    return conflict('LEGACY_MODE_FIELDS', LEGACY_MODE_FIELDS_TEXT, { fields: legacyFields })
  }
  // ② 枚举校验：给了就必须命中，不静默降级成默认（用户以为只读/放开、实际不是，比报错危险）。
  const sandboxParsed = TASK_CREATE_ATOMS.shape.sandbox.safeParse(args.sandbox)
  if (!sandboxParsed.success) {
    return reject('sandbox-invalid', `sandbox 只接受 ${enumText(ROLE_SANDBOX_VALUES)}（write=默认可写、readonly=只读、full=完整访问）；`
      + `收到的是 ${JSON.stringify(args.sandbox)}。`, { value: String(args.sandbox).trim() })
  }
  const gateParsed = TASK_CREATE_ATOMS.shape.gate.safeParse(args.gate)
  if (!gateParsed.success) {
    return reject('gate-invalid', `gate 只接受 ${enumText(ROLE_GATE_VALUES)}（none=默认、plan=计划模式）；`
      + `收到的是 ${JSON.stringify(args.gate)}。`, { value: String(args.gate).trim() })
  }
  // ③ 角色必填：省略 / 空串直接拒——继承协调者也要显式写 "inherit"，不再有隐式默认。
  const roleParsed = TASK_CREATE_ATOMS.shape.role.safeParse(args.role)
  if (!roleParsed.success) {
    return reject('role-required', '缺少 role：task_create 必须显式传专家角色 id（配置 roles 定义的专家角色；内置角色同样可用）。'
      + '要沿用协调者当前的 worker / 预设，'
      + `请显式传 role:"${ROLE_INHERIT}"。这个参数不可省略、没有默认值。收到的是 ${JSON.stringify(args.role ?? null)}。`,
      { value: args.role ?? null })
  }
  const roleText = roleParsed.data
  // 先查表拿两键默认（未知角色仍在原位置拒，短路顺序不变）；继承哨兵不查表。
  const inheritRole = roleText === ROLE_INHERIT
  const roleId = inheritRole ? '' : roleText
  const roleEntry: RoleEntry | undefined = inheritRole ? undefined : findRole(config, roleId)
  const sandbox = sandboxParsed.data ?? (roleEntry?.sandbox ?? 'write')
  const gate = gateParsed.data ?? (roleEntry?.gate ?? 'none')
  const modeSource = sandboxParsed.data !== undefined || gateParsed.data !== undefined
    ? 'task'
    : (roleEntry?.sandbox !== undefined || roleEntry?.gate !== undefined ? 'role' : 'default')
  // 派生事实（不是入参）：只读 / 计划未批准都不注册 target 可写根、不授予产物目录。
  const grantsRoots = sandbox !== 'readonly' && gate !== 'plan'
  const writableRoot = grantsRoots ? 'target' : 'none'
  const artifactDir = grantsRoots ? 'staging' : 'none'
  // 台账三列与派发层参数仍按旧口径派生（执行层一字不改）。
  const readOnly = sandbox === 'readonly'
  const planFirst = gate === 'plan'
  const fullAccess = sandbox === 'full'
  // ④ 互斥：计划闸门只接受 sandbox:"write"（只读永远不切回可写；完整访问与计划阶段兜底相悖）。
  if (planFirst && readOnly) {
    return conflict('SANDBOX_GATE_CONFLICT', '计划闸门（gate:"plan"）与只读沙箱（sandbox:"readonly"）互斥：'
      + '只读任务永远不切回可写，计划任务批准后要执行。请按用户授权二选一，省略另一个字段。')
  }
  if (planFirst && fullAccess) {
    return conflict('SANDBOX_GATE_CONFLICT', '计划闸门（gate:"plan"）与完整访问（sandbox:"full"）互斥：'
      + '计划阶段靠「不注册可写根」兜底，不可能同时要完整访问。计划任务须保留 gate:"plan"，省略 sandbox。')
  }
  // P2-2：续跑轮次预算。只认 0–50 的整数；非法值明确拒绝，不静默降级成 0
  // （「我配了续跑但它没跑」是最难排的一类问题）。
  const goalRoundsParsed = TASK_CREATE_ATOMS.shape.goalRounds.safeParse(args.goalRounds)
  if (!goalRoundsParsed.success) {
    return reject('goal-rounds', `goalRounds 只接受 0–50 的整数（0 = 不续跑，也是默认值）：收到的是 ${JSON.stringify(args.goalRounds)}。`,
      { value: args.goalRounds ?? null })
  }
  const goalRounds = goalRoundsParsed.data
  // 计划模式 + 自动续跑互斥：计划任务每轮都要停下来等批准，续轮会绕过「批准」这道闸门。
  if (goalRounds > 0 && planFirst) {
    return reject('goal-rounds-plan-conflict', '计划闸门（gate:"plan"）不接受 goalRounds：计划任务每轮结束都要停下来等批准，自动续轮会绕过批准闸门。'
      + '先用 gate:"plan" 探索、批准后用 task_message 续派；或直接派执行任务并配 goalRounds。')
  }
  // 链式自动放行（用户 2026-11-23 拍板的名字 chain:'auto'）：2026-12-05 起是**默认行为**，
  // 参数只作兼容保留——传不传行为完全一样，所以只做形状校验（其余值明确拒绝），不进 draft/brief/日志/回执。
  const chainParsed = TASK_CREATE_ATOMS.shape.chain.safeParse(args.chain)
  if (!chainParsed.success) {
    return reject('chain-invalid', `chain 只接受 "${CHAIN_AUTO}"（兼容保留：传与不传行为完全一样——交付时若仍有下游在等就自动确认完成）；`
      + `收到的是 ${JSON.stringify(args.chain)}。`, { value: args.chain ?? null })
  }
  log('task.create.requested', { agentId, detail: { title: args.title, goal: args.goal, readOnly, planFirst, access: fullAccess ? 'full' : null, goalRounds, callId } })
  const errors = validateBrief(args)
  if (errors.length > 0) {
    return reject('validation', `任务描述不完整：${errors.join('；')}。补齐后再派。`, { message: errors.join('；') })
  }
  // group 必填，且**不兜底**：历史任务可以没有组（展示兼容），新任务必须明确归组——自动编一个
  // 「未命名组」等于替协调者判断需求边界，比报错更糟。拒绝是回执文本（不是异常），可当回合补参重试。
  const groupParsed = TASK_CREATE_ATOMS.shape.group.safeParse(args.group)
  if (!groupParsed.success) {
    return reject('group-required', '缺少 group：task_create 必须传非空分组名（1–80 字，如“登录改造”）——这个参数不可省略、不会自动生成。'
      + '同一需求拆成的多条子任务放同一个 group；单条任务按需求语义命名。'
      + `收到的是 ${JSON.stringify(args.group ?? null)}。`, { value: args.group ?? null })
  }
  // P2-1 A1：机器可判定验收。校验在派发前做完（避免建了任务才发现命令写错），
  // 规范化后的 spec 写进 brief 快照——子会话只能读到它，不能改它。
  const normalizedChecks = normalizeChecks(args.checks)
  if (normalizedChecks.ok !== true) {
    return reject('checks', `checks 不合法：${normalizedChecks.error}。`, { message: normalizedChecks.error })
  }
  const checks: TaskCheck[] = normalizedChecks.checks ?? []
  // 只读任务语义是「这个子会话不写」，而检查是**宿主进程**执行（不是子会话沙箱），
  // 没法保证命令只读——两者放在一起等于给只读任务开一条写后门。要么别只读，要么别配检查。
  if (readOnly && checks.length > 0) {
    return reject('checks-readonly-conflict', '只读任务不接受 checks：验收命令在插件宿主进程里执行（不是子会话沙箱），无法保证「只读」。'
      + '要跑测试/构建就别传 sandbox:"readonly"；真要只读核对，把结论写进 acceptance 由人看。')
  }
  // 专家角色（R6）：只查表 + 快照，不做路由/授权校验——唯一校验点仍是派发期 dispatch.validateWorker。
  // 角色拼错（或被删）在创建期就拒建：建一条注定 failed 的任务只是把错误推给子会话。
  if (roleId !== '' && roleEntry === undefined) {
    const roles = rolesOf(config)
    return reject('role-unknown', roles.length === 0
      ? `未知专家角色 "${roleId}"：当前配置「roles」里还没有配置任何角色。`
      : `未知专家角色 "${roleId}"：当前配置「roles」里没有它；可用：${roles.map((entry: { id: string }) => entry.id).join('、')}。`, { role: roleId })
  }
  // P2-4（D6）：可选关联官方 Team 板任务。**只读**校验（任务存在 + 当前 revision），不 claim、不改官方任务；
  // 关联只写进我们自己的台账（team_task_id / team_task_revision），确认交付时才按 CAS 反写 complete。
  // 官方不可用/未开启时明确拒绝，不静默忽略参数（用户以为关联上了、结果什么都没发生最糟）。
  const teamTaskIdText = typeof args.teamTaskId === 'string' ? args.teamTaskId.trim() : ''
  let teamTask: TaskCreateDraft['teamTask'] = null
  let teamTaskNote = ''
  if (teamTaskIdText !== '') {
    const linked = linkTeamTask(teamTaskIdText)
    if (linked.ok !== true) {
      return reject('team-task', `官方 Team 任务关联失败：${linked.reason}。`, { code: linked.code })
    }
    teamTask = { id: linked.task.id, revision: linked.task.revision }
    teamTaskNote = `官方板：已关联「${teamTask.id}」（创建时 revision ${teamTask.revision ?? '未知'}）；`
      + `确认交付时按 CAS 反写完成，冲突只提示、不阻塞本地交付。${linked.note === '' ? '' : `\n${linked.note}`}`
  }
  // 显式 target 先归一：空串/全空白等价于没传（模型常用 "" 表示没有），不能把空串当目录写库。
  const targetText = typeof args.target === 'string' ? args.target.trim() : ''
  const targetError = validateTargetDir(targetText)
  if (targetError !== undefined) {
    return reject('target', `${targetError}。`, { message: targetError })
  }
  // 没传 target 时才推断：唯一命中用它的 path 并落 target_dir；多命中列候选、不建任务；无命中仍回主协调者工作区。
  let effectiveTarget: string | undefined = targetText === '' ? (args.title === INDEX_TITLE ? defaultDir() : undefined) : targetText
  let inferred: InferredWorkspace | undefined
  if (effectiveTarget === undefined) {
    const match = inferTarget({ title: args.title, goal: args.goal })
    if (match.ok === false) {
      const lines = match.candidates.map(item => `- ${item.title ?? item.path} → ${item.path}`).join('\n')
      return reject('target-ambiguous', `匹配到多个工作区，未创建任务。请让用户确认目标目录，再用 target 指定绝对路径：\n${lines}`,
        { candidates: match.candidates.length })
    }
    if (match.workspace !== undefined) {
      effectiveTarget = match.workspace.path
      inferred = match.workspace
      log('task.create.target-inferred', {
        agentId,
        detail: { workspaceId: match.workspace.id, path: match.workspace.path, callId },
      })
    }
  }
  // 验收命令只在任务自己的目录里跑（安全边界）：没有 target 就没有执行目录，不建任务。
  if (checks.length > 0 && effectiveTarget === undefined) {
    return reject('checks-without-target', 'checks 需要 target 目录：验收命令只在任务目标目录（或 worktree 检出）里执行，不继承主会话目录。'
      + '请给 target 绝对路径后再派；没有目标目录就不传 checks。')
  }
  // P0-2/F：无 target 的任务按**派发时的父 cwd**归一（判定口径），并把归一结果写进 brief.inheritedTarget——
  // 否则两条无 target 的任务都判「无冲突」，实际却在同一个父 cwd 里写（派发用父会话 cwd 当子会话 cwd）。
  // 只写 brief 快照（不加 DB 列）：台账 target_dir 仍保持 null（回执/视图不假装有目标目录）。
  const guardTarget = effectiveTarget ?? defaultDir()
  // 版本 B：标题是回执/面板/计划文件名/通知的公共出口——写入前把台账已知编号换成 tk-（硬清洗）。
  const title = sanitizeFacing(String(args.title).trim())
  const goal = String(args.goal).trim()
  const depends = validateDepends(args.dependsOn)
  if (depends.ok === false) {
    return reject('depends', `依赖不合法：${depends.error}。`, { message: depends.error })
  }
  const groupId = normalizeGroup(args.group)
  const writeScopes = normalizeScopes(args.writeScopes)
  const priority = normalizePriority(args.priority)
  return {
    ok: true,
    draft: {
      sandbox, gate, modeSource, writableRoot, artifactDir,
      readOnly, planFirst, fullAccess, goalRounds, checks, roleEntry,
      teamTask, teamTaskNote, effectiveTarget, guardTarget, inferred,
      title, goal, depends, groupId, writeScopes, priority,
    },
  }
}

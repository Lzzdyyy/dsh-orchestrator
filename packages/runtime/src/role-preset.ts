// 角色预设（阶段 1 最小切片）：把「角色」变成一条宿主 agent 预设。
//
// 宿主预设只有 `{id, name?, description?, order?, plugins[]}`，**没有** model / policy / 权限 / persona / tools
// 一级字段，也**没有继承原语** —— 所以「继承 worker 预设」由这里的一份 worker `plugins` 模板 + 角色差异
// （persona prefix 写职责）组合出来。模板行与 `cordis.patch.yml` 的 worker 预设逐行同源，只多一个 `planning` 组：
// worker 预设没有 `plan-mode` 行，今天连显式 `planFirst:true` 的任务也拿不到 `plan:policy`（service-missing 降级）。
//
// 三条硬约束（宿主 `dsh-agent-preset-registry`）：
//   1. `register()` **不抛**：预设挂载失败只在宿主侧标 broken + warn，所以这里的 `ok:true` **不代表预设可用**；
//      坏预设在派发期 `mount` 抛 `agent-preset/invalid`（天然 fail-loud，不静默回落 worker 预设）。
//   2. **不得在注册期调 `agentPresets.list()` / `resolve()`**：宿主 diagnostic 会 `await owner.loader.await()`，
//      明写「调用方不得在 Host row 自己的激活里跑」。
//   3. 撤回只能用 `register()` 返回的 disposer：宿主没有 `unregister(id)` 方法（`src/pack/preset-registry.js`
//      的 `hostIds()` / `unregister(id)` 因此不能复用，这里是新的窄封装）。
//
// 形状真源：宿主预设定义 / 插件行 / 注册回执都是 zod schema；角色行与宿主服务的边界由 schema 收窄，
// 错误码只在薄映射里给出（`ROLE_PRESET_INCOMPLETE` / `ROLE_RESPONSIBILITY_TEMPLATE`，与旧口径一致）。
import { z } from 'zod'
import { EXIT_PLAN_MODE_DENIAL, PLAN_PHASE_LINES } from '../../kernel/src/copy.ts'
import { messageOf, recordOf } from '../../kernel/src/util.ts'

/** 角色预设的排序：worker 81 之后、能力包 200 之前。 */
export const ROLE_PRESET_ORDER = 82

/** 角色预设 id = 固定前缀 + 角色 id（前缀避让静态预设与能力包预设，撞名会被宿主判 Duplicate）。 */
export const rolePresetId = (roleId: string): string => `dsh-orchestrator-role-${roleId}`

/** 预设里的一行插件（zod 真源：本模块写出过的字段）。 */
const PresetPluginSchema = z.object({
  id: z.string(),
  name: z.string(),
  config: z.unknown().optional(),
  group: z.boolean().optional(),
  isolate: z.object({
    planMode: z.boolean().optional(),
    compaction: z.boolean().optional(),
    toolResultPruner: z.boolean().optional(),
  }).optional(),
  disabled: z.boolean().optional(),
})
export type PresetPlugin = z.infer<typeof PresetPluginSchema>

/** 角色预设定义（zod 真源：`agentPresets.register()` 入参里本模块用到的字段）。 */
const RolePresetDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  order: z.number(),
  plugins: z.array(PresetPluginSchema),
})
export type RolePresetDefinition = z.infer<typeof RolePresetDefinitionSchema>

/** worker 预设的 persona 身份句（`cordis.patch.yml` worker 预设逐字）。 */
const WORKER_IDENTITY = '你是 dsh-orchestrator 的任务执行者，在目标目录里按目标与验收完成最小必要的改动，并用 task_report 回报。'

/**
 * 本插件自己的 `plan:policy` 文本（不复刻宿主英文段）：与 `src/dispatch/plan-mode.ts` 的 exit_plan_mode guard、
 * `src/tools/plan-save.ts` 的唯一写入口、显式批准口径同源（原子句全部来自 `src/copy.ts`，不另写一份）。
 *
 * 计划正文写法只放在这里：本段是计划模式激活时的系统提示，计划角色一定看得到，
 * 不依赖它主动调用 task_detail。
 */
const PLAN_POLICY_SECTION = [
  '你现在处于计划模式：只做探索与计划，不执行实现。',
  PLAN_PHASE_LINES.explore,
  `- ${PLAN_PHASE_LINES.sandbox}`,
  '',
  '## 计划正文写法（Codex 计划模式）',
  PLAN_PHASE_LINES.concise,
  '',
  '## 计划前的机制分析',
  PLAN_PHASE_LINES.evidence,
  '',
  `- 计划用 ${PLAN_PHASE_LINES.saveCall} 落盘（${PLAN_PHASE_LINES.saveEntry}），再用 ${PLAN_PHASE_LINES.reportCall} 交回：${PLAN_PHASE_LINES.reportRule}`,
  `- ${EXIT_PLAN_MODE_DENIAL}`,
  `- ${PLAN_PHASE_LINES.resume}`,
].join('\n')

/** worker 预设的工具面（遮挡式）：与 `cordis.patch.yml` 的 worker 预设逐字。 */
const WORKER_DENY_TOOLS: readonly string[] = Object.freeze(['capability_pack', 'model_routes', 'role_manage'])
const WORKER_KEEP_TOOLS: readonly string[] = Object.freeze(['context', 'task_detail', 'task_report', 'memory_note'])
/** worker 预设只挂「通用编码行为」这一组随包技能（编排指引是协调者专属）。 */
const WORKER_SKILLS: readonly string[] = Object.freeze(['karpathy-guidelines', 'plan-protocol', 'refactor'])

/** 角色行里预设需要的三列（zod 真源；非字符串与首尾空白由 schema 收窄）。 */
const RolePresetSourceSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  responsibility: z.string().trim().min(1),
})

/** 职责禁插值花括号：persona prefix 是严格插值模板，`{{…}}` 会让渲染失败，保存/注册前就拒。 */
const BraceFreeSchema = z.string().refine(value => !value.includes('{{') && !value.includes('}}'), {
  error: '职责含 {{ 或 }}：persona prefix 是严格插值模板，请去掉花括号',
})

const presetError = (message: string, code: string): Error => Object.assign(new Error(message), { code })

/**
 * 生成角色预设定义（`agentPresets.register()` 的入参形状）。
 *
 * @param role 角色表里的一行（`worker` 不进预设：预设无 model 字段）
 * @param options `platform` = `process.platform`（测试注入）
 * @throws 职责含 `{{` / `}}` 时抛 `ROLE_RESPONSIBILITY_TEMPLATE`（persona prefix 是严格插值模板）
 */
export function buildRolePresetDefinition(
  role: unknown,
  { platform = process.platform }: { platform?: string } = {},
): RolePresetDefinition {
  const parsed = RolePresetSourceSchema.safeParse(role)
  if (!parsed.success) throw presetError('角色预设需要非空的 id / name / responsibility', 'ROLE_PRESET_INCOMPLETE')
  const { id, name, responsibility } = parsed.data
  const braces = BraceFreeSchema.safeParse(responsibility)
  if (!braces.success) throw presetError(`角色「${id}」的${String(braces.error.issues[0]?.message ?? '职责非法')}`, 'ROLE_RESPONSIBILITY_TEMPLATE')
  const windows = platform === 'win32'
  return RolePresetDefinitionSchema.parse({
    id: rolePresetId(id),
    name,
    description: responsibility,
    order: ROLE_PRESET_ORDER,
    plugins: [
      // 职责写 persona（persona 唯一；不写 suffix —— 缺省会 shadow 掉部署 suffix，与 worker 预设一致）。
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: `${WORKER_IDENTITY}\n\n## 专家角色：${name}\n${responsibility}` } },
      { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      // 平台条件行：运行时注册对 JsExpr 的求值未验证，直接用算出的布尔（与能力包预设模板同口径）。
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: windows },
      { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: !windows },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: true } },
      { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
      { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
      // 计划闸门的载体：`plan-mode` 必须落在 `isolate: { planMode: true }` 的组里，插件才读得到
      // （`agentPresets.serviceFor(agent, 'planMode')`）。所有角色预设都挂：`gate` 是任务级参数。
      {
        id: 'planning',
        name: 'cordis:group',
        group: true,
        isolate: { planMode: true },
        config: [
          { id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', config: { section: PLAN_POLICY_SECTION } },
        ],
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          {
            id: 'tool-result-pruner',
            name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
        ],
      },
      {
        id: 'preset-tools',
        name: '@wjj865-code/dsh-orchestrator/preset-tools',
        config: { deny: [...WORKER_DENY_TOOLS], keep: [...WORKER_KEEP_TOOLS] },
      },
      { id: 'skill-bundled', name: '@wjj865-code/dsh-orchestrator/skill-bundled', config: { skills: [...WORKER_SKILLS] } },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
      { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    ],
  })
}

/** 宿主 agentPresets 服务（函数端口，本模块只用到 `register()`）。 */
export interface RolePresetHost {
  register(definition: RolePresetDefinition): Promise<unknown> | unknown
}

const RolePresetHostSchema = z.custom<RolePresetHost>(value => typeof recordOf(value)?.register === 'function')

/** 注册结果（zod 真源；`ok:true` 只代表宿主接收了注册请求，不代表预设挂载成功）。 */
const PresetRegisterOutcomeSchema = z.object({
  ok: z.boolean(),
  id: z.string(),
  error: z.string().optional(),
})
export type PresetRegisterOutcome = z.infer<typeof PresetRegisterOutcomeSchema>
const outcomeOf = (value: unknown): PresetRegisterOutcome => PresetRegisterOutcomeSchema.parse(value)

/** 角色预设注册器（函数端口）。 */
export interface RolePresetRegistry {
  register(role: unknown): Promise<PresetRegisterOutcome>
  unregister(id: string): Promise<boolean>
  sync(roles: unknown): Promise<void>
  unregisterAll(): Promise<void>
  presetIdOf(roleId: unknown): string | undefined
  isRegistered(id: string): boolean
}

/** `createRolePresetRegistry` 的可注入依赖。 */
export interface RolePresetRegistryOptions {
  /** 惰性取宿主服务（`ctx.get('agentPresets')` 口径） */
  agentPresets?: () => RolePresetHost | undefined | null
  onWarn?: (message: string) => void
  log?: (event: string, fields?: { detail?: Record<string, unknown> }) => void
}

/** 角色 id 归一：sync 允许首尾空白（trim 后为空视为无 id）。 */
const roleIdField = z.string().trim().catch('')

/**
 * 角色预设的窄注册封装：注册（替换语义）/ 撤回（本进程自己的 disposer）/ 按角色 id 取预设 id。
 *
 * `presetIdOf` 只对**本进程已注册**的角色给 id：没注册就返回 undefined，派发期照旧用 worker 预设
 * （绝不指向一个宿主不存在的预设）。
 */
export function createRolePresetRegistry({
  agentPresets = () => undefined,
  onWarn = () => {},
  log = () => {},
}: RolePresetRegistryOptions = {}): RolePresetRegistry {
  const disposers = new Map<string, () => unknown>()
  const signatures = new Map<string, string>()

  const service = (): RolePresetHost | undefined => {
    try {
      const parsed = RolePresetHostSchema.safeParse(agentPresets())
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

  /** 撤回（幂等）：只撤本进程注册的行；不是本进程注册的 id 一律不碰（宿主没有 unregister 方法）。 */
  const unregister = async (id: string): Promise<boolean> => {
    const dispose = disposers.get(id)
    if (dispose === undefined) return false
    disposers.delete(id)
    signatures.delete(id)
    try {
      await dispose()
      log('role.preset.unregister', { detail: { id } })
      return true
    } catch (error) {
      log('role.preset.unregister-failed', { detail: { id, error: messageOf(error) } })
      return false
    }
  }

  /**
   * 注册一个角色预设（同一 id 再注册 = 替换）。
   * 职责含 `{{` / `}}` 时 `buildRolePresetDefinition` 直接抛（配置错误，交给调用方）。
   * 宿主 `register()` 抛错（如 Duplicate）→ `{ok:false}` + warn；挂载失败（broken）宿主**不抛**，
   * 只能等派发期 `mount` 抛 `agent-preset/invalid` —— 这里不调 `list()`/`resolve()` 去判（见文件头第 2 条）。
   */
  const register = async (role: unknown): Promise<PresetRegisterOutcome> => {
    const definition = buildRolePresetDefinition(role)
    const id = definition.id
    const host = service()
    if (host === undefined) {
      log('role.preset.unavailable', { detail: { id } })
      return outcomeOf({ ok: false, id, error: '宿主未提供 agentPresets 服务（运行时预设不可用）' })
    }
    if (disposers.has(id)) await unregister(id)
    try {
      const dispose = await host.register(definition)
      if (typeof dispose !== 'function') throw new Error('agentPresets.register() 未返回 unregister 函数')
      disposers.set(id, () => dispose())
      log('role.preset.register', { detail: { id } })
      return outcomeOf({ ok: true, id })
    } catch (error) {
      const reason = messageOf(error)
      log('role.preset.register-failed', { detail: { id, error: reason } })
      onWarn(`dsh-orchestrator: 角色预设「${id}」注册失败：${String(reason)}`)
      return outcomeOf({ ok: false, id, error: String(reason) })
    }
  }

  const signatureOf = (role: unknown): string => {
    const record = recordOf(role)
    return `${String(record?.name ?? '')}\u0000${String(record?.responsibility ?? '')}`
  }

  /**
   * 整表对齐：角色表变成 `roles` 后的目标态 —— 新增的注册、消失的撤回、名字/职责改过的重注册，
   * 内容没变的行不动（不重复注册，避免派发期撞上撤回窗口）。
   * 坏行（职责含 `{{` / `}}` 等）只 warn：其余角色照常对齐，已注册的那一行保留上一版。
   */
  const sync = async (roles: unknown): Promise<void> => {
    const wanted = new Map<string, unknown>()
    for (const role of z.array(z.unknown()).catch([]).parse(roles)) {
      const id = roleIdField.parse(recordOf(role)?.id)
      if (id !== '') wanted.set(rolePresetId(id), role)
    }
    for (const id of [...disposers.keys()]) {
      if (!wanted.has(id)) await unregister(id)
    }
    for (const [id, role] of wanted) {
      const signature = signatureOf(role)
      if (disposers.has(id) && signatures.get(id) === signature) continue
      let outcome: PresetRegisterOutcome | undefined
      try {
        outcome = await register(role)
      } catch (error) {
        const reason = messageOf(error)
        log('role.preset.sync-failed', { detail: { id, error: reason } })
        onWarn(`dsh-orchestrator: 角色预设「${id}」注册失败：${String(reason)}`)
        continue
      }
      if (outcome?.ok === true) signatures.set(id, signature)
    }
  }

  return {
    register,
    unregister,
    sync,
    /** 卸载期把本进程注册的行全部撤回。 */
    unregisterAll: async () => {
      for (const id of [...disposers.keys()]) await unregister(id)
    },
    /** 本进程已注册的角色 → 预设 id；没注册返回 undefined（派发期回落 worker 预设）。 */
    presetIdOf: (roleId: unknown) => {
      const id = z.string().min(1).catch('').parse(roleId)
      if (id === '') return undefined
      const presetId = rolePresetId(id)
      return disposers.has(presetId) ? presetId : undefined
    },
    isRegistered: id => disposers.has(id),
  }
}

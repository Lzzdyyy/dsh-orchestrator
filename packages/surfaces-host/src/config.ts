// 配置归一化：非法值一律回落默认，不让坏配置把插件带崩。
import { DEFAULT_WATCHDOG_IDLE_MINUTES, DEFAULT_WATCHDOG_INTERVAL_MINUTES } from '../../runtime-agents/src/watchdog.ts'
import { guardModeOf } from '../../runtime-task/src/write/guard.ts'
import { DELIVERED_TIMEOUT_MINUTES } from '../../runtime-flow/src/delivered.ts'
import {
  CONTEXT_PRESSURE_THRESHOLD_DEFAULT, CONTEXT_PRESSURE_THRESHOLD_MAX, CONTEXT_PRESSURE_THRESHOLD_MIN,
} from '../../surfaces-domain/src/main-context.ts'
import { DEFAULT_MAX_CHARS as DEFAULT_PREFERENCE_MAX_CHARS } from '../../runtime-agents/src/preferences.ts'
import { DEFAULT_STATE_TTL_DAYS, MAX_STATE_TTL_DAYS } from '../../runtime-core/src/memory.ts'
import {
  POLICY_MAX_CHARS_DEFAULT, POLICY_MAX_CHARS_MAX, POLICY_MAX_CHARS_MIN,
} from '../../surfaces-core/src/prompt-layers.ts'
import { nonEmpty, parseRoles, PRESET_ID } from '../../kernel/src/role-facts.ts'
export { parseRoles, type ParseRolesOptions } from '../../kernel/src/role-facts.ts'

/** `sameDirGuard` 的三档（与 src/write/guard.ts 的 SAME_DIR_GUARD_MODES 同源）。 */
export type SameDirGuardMode = 'require' | 'warn' | 'off'

/** `worktreePolicy` 的三档（与 src/worktree/request.js 的 WORKTREE_POLICIES 同源）。 */
export type WorktreePolicy = 'required' | 'auto' | 'off'

/** 协调者 policy 的两个档位（与 src/prompt-layers.ts 的 POLICY_PROFILES 同源）。 */
export type PromptProfile = 'full' | 'minimal'

/**
 * `loadConfig()` 的稳定返回形状：精确键、真实类型，**不用 index signature**。
 *
 * 字段集合 = `src/config-fields.ts` 的字段表（单测双向比对）；每个键的类型来自该字段的
 * 「合法值域」（布尔/数字/字面量联合）。`coordinatorSession` 是唯一可以是 `undefined` 的键：
 * 运维覆盖通道未配置时它就是 undefined（字段表用 '' 展示）。
 */
export interface ConfigShape {
  staleMinutes: number
  memoryLimit: number
  snapshotRetentionDays: number
  watchdogIntervalMinutes: number
  watchdogIdleMinutes: number
  spawnProvider: string
  workerPreset: string
  roles: string
  maxQueue: number
  autoResumeQueue: boolean
  coordinatorSession: string | undefined
  memoryInject: boolean
  memoryStateTtlDays: number
  digestAt: string
  digestTimeZone: string
  idleWatchdog: boolean
  deliveredTimeoutMinutes: number
  sameDirGuard: SameDirGuardMode
  worktreePolicy: WorktreePolicy
  worktreeRecentDays: number
  preferencesInject: boolean
  preferencesMaxChars: number
  policyMaxChars: number
  promptProfile: PromptProfile
  contextPressureThreshold: number
  capabilityPacks: boolean
  capabilityPacksPanel: boolean
  capabilityPacksAllowOnWeb: boolean
}

/** `loadConfig()` 的可注入依赖：告警出口。 */
export interface LoadConfigOptions {
  onWarn?: (message: string) => void
}

/** 读配置时的记录视图（外部输入先按对象收窄，再逐键取值）。 */
type RawConfig = Record<string, unknown> | undefined

/** 数值字段的归一规则（同构元数据：每项只有区间与回落值）。 */
interface NumberRule {
  min: number
  max: number
  fallback: number
  floor?: boolean
  positive?: boolean
}

/** 数值字段的归一规则表。 */
const NUMBER_RULES = {
  staleMinutes: { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: 30, positive: true },
  memoryLimit: { min: 1, max: 10, fallback: 3 },
  snapshotRetentionDays: { min: 1, max: 30, fallback: 7 },
  watchdogIntervalMinutes: { min: 1, max: 1440, fallback: DEFAULT_WATCHDOG_INTERVAL_MINUTES, positive: true },
  watchdogIdleMinutes: { min: 1, max: 1440, fallback: DEFAULT_WATCHDOG_IDLE_MINUTES, positive: true },
  maxQueue: { min: 1, max: 10_000, fallback: 50 },
  memoryStateTtlDays: { min: 0, max: MAX_STATE_TTL_DAYS, fallback: DEFAULT_STATE_TTL_DAYS },
  deliveredTimeoutMinutes: { min: 1, max: 1440, fallback: DELIVERED_TIMEOUT_MINUTES, positive: true },
  worktreeRecentDays: { min: 1, max: 90, fallback: 7 },
  preferencesMaxChars: { min: 200, max: 4000, fallback: DEFAULT_PREFERENCE_MAX_CHARS },
  policyMaxChars: { min: POLICY_MAX_CHARS_MIN, max: POLICY_MAX_CHARS_MAX, fallback: POLICY_MAX_CHARS_DEFAULT },
  contextPressureThreshold: {
    min: CONTEXT_PRESSURE_THRESHOLD_MIN, max: CONTEXT_PRESSURE_THRESHOLD_MAX,
    fallback: CONTEXT_PRESSURE_THRESHOLD_DEFAULT, floor: false, positive: true,
  },
} satisfies Record<string, NumberRule>

/** 数值字段归一：有限数夹到区间（默认取整），非法值回落默认。 */
const numberField = (source: RawConfig, key: keyof typeof NUMBER_RULES): number => {
  const rule: NumberRule = NUMBER_RULES[key]
  const value = source?.[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return rule.fallback
  if (rule.positive === true && value <= 0) return rule.fallback
  return Math.min(rule.max, Math.max(rule.min, rule.floor === false ? value : Math.floor(value)))
}

// 子会话默认用插件自带的 worker 预设；调试时可换成副本（如 orch-debug）。
// 平台对 preset id 的要求是小写字母/数字/连字符，非法值一律回落默认，避免派发时才报组合失败。
export const DEFAULT_WORKER_PRESET = 'dsh-orchestrator-worker'

/** 外部输入收窄成记录视图（原始值里的可读键）。 */
const rawRecordOf = (raw: unknown): RawConfig => (
  raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : undefined
)

export function loadConfig(raw: unknown = {}, { onWarn }: LoadConfigOptions = {}): ConfigShape {
  const source = rawRecordOf(raw)
  const config: ConfigShape = {
    staleMinutes: numberField(source, 'staleMinutes'),
    // 记忆/快照条数：1–10 / 1–30 天，越界夹到边界，其余回落默认（覆盖上面的「正数」口径）。
    memoryLimit: numberField(source, 'memoryLimit'),
    snapshotRetentionDays: numberField(source, 'snapshotRetentionDays'),
    // 看门狗两个分钟数：只认正整数，1–1440，超界夹到边界（与下面的 minutes 同口径）。
    watchdogIntervalMinutes: numberField(source, 'watchdogIntervalMinutes'),
    watchdogIdleMinutes: numberField(source, 'watchdogIdleMinutes'),
    spawnProvider: nonEmpty(source?.spawnProvider, 'spawn'),
    // workerPreset 透传给子会话启动（dispatch 的 agentPreset 通道）；只认合法 preset id。
    workerPreset: '',
    // 专家角色库（R6）：存 JSON 字符串（不做列表 UI），解析归 parseRoles；坏配置不阻载——按「没有角色」运行。
    roles: typeof source?.roles === 'string' ? source.roles.trim() : '',
    // 队列安全阀：1–10000，越界夹到边界，其余回落默认 50（与其余数值键同一口径）。
    maxQueue: numberField(source, 'maxQueue'),
    autoResumeQueue: source?.autoResumeQueue !== false,
    coordinatorSession: nonEmpty(source?.coordinatorSession, undefined),
    // 记忆注入默认开，只有显式 false 才关；条数 1-10、快照保留 1-30 天（越界夹到边界，其余回落默认）。
    memoryInject: source?.memoryInject !== false,
    // 记忆生命周期（2026-11-29）：状态/快照类事实的过期天数（0 = 关闭，不写 expires_at）。
    // 启动时按当前值重算已有状态事实（不只影响新写入）；只碰 memories 事实层，不碰偏好单一事实源。
    memoryStateTtlDays: numberField(source, 'memoryStateTtlDays'),
    // 每日日报默认关闭；配置 HH:MM 才启用（例如 "09:00"）。
    digestAt: typeof source?.digestAt === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(source.digestAt.trim())
      ? source.digestAt.trim()
      : '',
    digestTimeZone: nonEmpty(source?.digestTimeZone, ''),
    // 空闲看门狗（W1）：默认开；巡检默认 5 分钟、running 空闲超过 15 分钟告警一次，两个值都按分钟配。
    idleWatchdog: source?.idleWatchdog !== false,
    // 两段式终态（D1）：交付后等确认的超时（分钟，1–1440）；超时自动收成 done。
    // 设成 1 分钟约等于退回「交付即完成」的旧行为，作为现场降级旋钮。
    deliveredTimeoutMinutes: numberField(source, 'deliveredTimeoutMinutes'),
    // 回合间续跑（P2-2）：不再有 keepAlive* 配置——续跑交给宿主 goal 轮次驱动，
    // 按任务用 task_create({ goalRounds }) 声明（默认 0 = 不续跑，与旧默认完全一致）。
    // 同写域并发防护：同一 target 目录 / 同一写域上再派一个**未隔离**的可写任务时怎么处理。
    // require（默认）= 拒绝并给可操作错误（四条出路（含 dependsOn 串行）：task_message({action:'close'}) / dependsOn / worktree:true / allowConcurrent:true）；
    // warn = 只给强警告照常创建；off = 关闭（writeScopes 退回旧的 advisory 提示）。
    // 非法值（含拼错）一律回落 require —— 默认必须安全，不能因为配置写错就放开。
    sameDirGuard: guardModeOf(source?.sameDirGuard),
    // P9 worktree 隔离：用户级**结构化**默认（渲染进协调者 policy，并在 task_create 没传 worktree 时兜底）。
    // required = 每个需求都隔离；auto = 默认不隔离、满足三条件才建议；off = 一律不隔离。
    worktreePolicy: worktreePolicyOf(source?.worktreePolicy),
    // 分支前缀（worktreeBranchPrefix）0.35.0 起删除：名字归协调者（task_create.worktreeBranch）。
    // 「近期活跃分支」窗口（天）：1–90，越界夹到边界，非法回落 7。
    worktreeRecentDays: numberField(source, 'worktreeRecentDays'),
    // 偏好（审计 §5.3 待定项 3）：**字数为主约束、条数为安全阀**。
    // 纯条数防不住「一条 2000 字」，纯字数防不住「100 条各 10 字」的碎片化。
    // 条数上限 P2-2 起固定为 preferences.ts 的 DEFAULT_MAX_ITEMS（12），只留字数可配。
    // preferencesInject:false 让整段消失（默认开：出厂种子就是给协调者用的）。
    preferencesInject: source?.preferencesInject !== false,
    preferencesMaxChars: numberField(source, 'preferencesMaxChars'),
    // 协调者 policy 渲染（C3）：两个键都只影响提示词渲染，不改变执行层行为。
    // 预算口径 2000–20000：低于 2000 连「硬规则 + 拍板流程」都放不下（这两段永不降级），
    // 高于 20000 没有实际意义（八段全量约 7.6k）。非法值回落默认，不让坏配置把 policy 渲染成空。
    policyMaxChars: numberField(source, 'policyMaxChars'),
    // 档位只有两档：full（八段全渲染）/ minimal（只留硬规则 + 拍板流程）；拼错一律回落 full
    // （宁可多渲染，也不要因为一个拼写错误让协调者丢掉判断口径）。
    promptProfile: promptProfileOf(source?.promptProfile),
    // 主会话上下文压力提醒（0.25.0）：**插件自己的提醒阈值**，与宿主 compaction-basic 的
    // thresholdRatio（默认 0.8）无关——改这里不会改变宿主压缩行为，只决定什么时候弹问题卡。
    // 口径：0.1–0.95，越界夹到边界，非法值（非数字/非正数）回落默认 0.4。
    // 它是**比例**，不向下取整（NUMBER_RULES.floor=false）。
    // 注意它**不是**判定「要不要压缩」的阈值（插件不压缩），只是提醒用户的触发点。
    contextPressureThreshold: numberField(source, 'contextPressureThreshold'),
    // 能力包（0.32.0）：三个布尔开关。默认「启用 + 面板可见 + Desktop-only」；
    // 只有显式 false / true 才改（与 autoResumeQueue 同口径，非法值与不传等价）。
    capabilityPacks: source?.capabilityPacks !== false,
    capabilityPacksPanel: source?.capabilityPacksPanel !== false,
    capabilityPacksAllowOnWeb: source?.capabilityPacksAllowOnWeb === true,
  }
  // workerPreset 只认合法 preset id（非法/空回落默认）。
  const workerPreset = nonEmpty(source?.workerPreset, DEFAULT_WORKER_PRESET)
  config.workerPreset = PRESET_ID.test(workerPreset) ? workerPreset : DEFAULT_WORKER_PRESET
  // 非字符串（YAML 列表 / 数字 / 对象）不是可解析的表示：明确 warn 一次，不静默归空。
  if (source?.roles !== undefined && source?.roles !== null && typeof source.roles !== 'string' && typeof onWarn === 'function') {
    onWarn(`dsh-orchestrator: 配置键 roles 期望是 JSON 字符串（如 '[{"id":"review","responsibility":"…"}]'），`
      + `收到的是 ${Array.isArray(source.roles) ? 'array' : typeof source.roles}；已按「没有角色」运行`)
  }
  // 角色的 worker 形状非法时逐个 warn（带角色名与原因），整串解析不出任何角色时再 warn 一次。
  const roles = parseRoles(config.roles, { onWarn })
  if (config.roles !== '' && roles.length === 0 && typeof onWarn === 'function') {
    onWarn('dsh-orchestrator: 配置键 roles 没有解析出任何专家角色（应为 JSON 数组，每项含 id 与 responsibility）；本次按「没有角色」运行')
  }
  return config
}

/** `worktreePolicy` 归一：只认三档，其余回落 `auto`。 */
function worktreePolicyOf(value: unknown): WorktreePolicy {
  return value === 'required' || value === 'auto' || value === 'off' ? value : 'auto'
}

/** `promptProfile` 归一：只认两档，其余回落默认（full）。 */
function promptProfileOf(value: unknown): PromptProfile {
  return value === 'full' || value === 'minimal' ? value : 'full'
}


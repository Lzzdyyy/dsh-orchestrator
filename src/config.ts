// 配置归一化：非法值一律回落默认，不让坏配置把插件带崩。
import { DEFAULT_WATCHDOG_IDLE_MINUTES, DEFAULT_WATCHDOG_INTERVAL_MINUTES } from './watchdog.ts'
import { guardModeOf } from './write/guard.ts'
import { DELIVERED_TIMEOUT_MINUTES } from './delivered.ts'
import {
  CONTEXT_PRESSURE_THRESHOLD_DEFAULT, CONTEXT_PRESSURE_THRESHOLD_MAX, CONTEXT_PRESSURE_THRESHOLD_MIN,
} from './main-context.ts'
import { DEFAULT_MAX_CHARS as DEFAULT_PREFERENCE_MAX_CHARS } from './preferences.ts'
import { DEFAULT_STATE_TTL_DAYS, MAX_STATE_TTL_DAYS } from './memory.ts'
import {
  POLICY_MAX_CHARS_DEFAULT, POLICY_MAX_CHARS_MAX, POLICY_MAX_CHARS_MIN,
} from './prompt-layers.ts'
import { pickWorkerPin, workerPinProblem } from './worker-authorizer.ts'
import type { WorkerPin } from './worker-authorizer.ts'
import { isRoleGate, isRoleSandbox, ROLE_GATE_VALUES, ROLE_SANDBOX_VALUES } from './role-service.ts'
import type { RoleGate, RoleSandbox } from './role-service.ts'
import type { RoleRow } from './builtin-roles.ts'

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

/** 弃用键告警的去重状态（每个配置实例一份）。 */
export interface ConfigState {
  warnedDeprecatedKeys: Set<string>
}

/** `loadConfig()` 的可注入依赖：告警出口与去重状态。 */
export interface LoadConfigOptions {
  onWarn?: (message: string) => void
  state?: ConfigState
}

/** 读配置时的记录视图（外部输入先按对象收窄，再逐键取值）。 */
type RawConfig = Record<string, unknown> | undefined

/**
 * 已删除的配置键（P1-A 41 → 35、P2-2 35 → 28、0.25.0 29 → 22）→ 迁移提示。
 * 读到就 warn 一次（按配置实例去重，见 createConfigState），**值一律不回填**：旧配置不会「看起来还在」，
 * 而是明确告诉用户该改什么/哪个键已经不起作用。迁移说明见 CHANGELOG「0.23.0」段。
 */
export const DEPRECATED_KEYS = Object.freeze({
  backend: '派发后端只剩 subagent；team 后端在 P0-1 已随平台 API 删除',
  rotateAfterTasks: '轮换已删除：插件不再按任务数自动换会话；上下文过长交给宿主 compaction-basic 自动压缩',
  rotateAfterSessions: '轮换已删除：插件不再按会话数自动换会话；上下文过长交给宿主 compaction-basic 自动压缩',
  rotateAfterContextTokens: '轮换已删除：插件不再按上下文 token 自动换会话；宿主按自己的 thresholdRatio 自动压缩',
  rotateAfterDiskMiB: '轮换已删除：插件不再按磁盘占用自动换会话；日志 append-only 只增不减，重置靠人工换会话',
  // P2-2：自建 keep-alive 续跑器删除，续跑改为委托宿主 goal 轮次驱动（task_create.goalRounds）。
  keepAlive: '续跑改由宿主 goal 轮次驱动：删掉本键，要续跑请用 task_create({ goalRounds: N })（默认 0 = 不续跑）',
  keepAliveMode: '续跑不再由插件注入消息：宿主 goal driver 的回合形态不归插件管',
  keepAliveMaxRounds: '轮数预算改由 task_create({ goalRounds: N })（1–50，默认 0 = 不续跑）按任务声明',
  keepAlivePrompt: '插件不再生成续跑提示：目标正文与「最新指示」都在平台 goal 里，由宿主 driver 续轮',
  // P2-2：三个纯阈值/安全阀固定成常量（现场没有调参需求，留着只会变成「同一事实两处配置」）。
  mergeWindowMs: '完成通知的合并窗口固定 5000 ms（通知仍按任务合并，只是不再可调）',
  stallRounds: '「连续 N 次 progress 无变化」的提醒口径固定为 3 次',
  preferencesMaxItems: '偏好段条数上限固定 24 条（字数主约束 preferencesMaxChars 仍可配）',
  // 0.25.0：主会话轮换整套删除（改为「宿主自动压缩 + 插件只提醒 + 手动 adopt」）。
  mainRotation: '主会话轮换已删除：上下文过长交给宿主 compaction-basic 自动压缩，插件只在压力到阈值时弹问题卡问你要不要换新协调者会话',
  rotateAfterMainLogMiB: '轮换已删除：插件不再按日志体积自动换会话；要换请用会话头「设为协调者」或压力提醒卡里的「新建协调者会话」',
  rotateAfterDays: '轮换已删除：插件不再按运行天数自动换会话',
  rotateCooldownHours: '轮换已删除：插件不再有轮换冷却；压力提醒的去重由 main_context_alert 自己管',
  rotateMinAgeHours: '轮换已删除：插件不再有轮换最小龄；压力提醒阈值见 contextPressureThreshold',
  rotateIdleMinutes: '轮换已删除：插件不再有闲置判定',
  rotateCheckIntervalHours: '轮换已删除：插件没有后台巡检，压力只在「打开主会话」时算一次',
  rotateArchiveOld: '轮换已删除：插件不再归档/退役旧主会话（换协调者只切指针，旧会话保留可回看）',
  // 0.35.0：分支前缀键删除——分支名改由 task_create.worktreeBranch 按 <type>/<slug> 传入（必填）。
  // 配过旧键的 profile 读到就 warn 一次、值不回填。
  worktreeBranchPrefix: '分支名改由 task_create.worktreeBranch 按 <type>/<slug> 传入（必填）；本次按默认值运行，请从 profile 删掉本键',
} satisfies Readonly<Record<string, string>>)

/**
 * 弃用键告警的去重表：每个配置实例一份，不再是模块级进程状态。
 * 同一实例内同键只 warn 一次；跨多次 `loadConfig` 调用需要共享去重时把同一份 state 传入。
 */
export function createConfigState(): ConfigState {
  return { warnedDeprecatedKeys: new Set<string>() }
}

/** 命中旧键就各键 warn 一次（按 state 去重）；没有 onWarn（纯函数场景/单测）就静默。 */
function warnDeprecatedKeys(raw: unknown, onWarn: ((message: string) => void) | undefined, warnedDeprecatedKeys: Set<string>): void {
  if (typeof onWarn !== 'function') return
  if (raw === null || typeof raw !== 'object') return
  for (const [key, note] of Object.entries(DEPRECATED_KEYS)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    if (warnedDeprecatedKeys.has(key)) continue
    warnedDeprecatedKeys.add(key)
    onWarn(`dsh-orchestrator: 配置键 ${key} 已删除（${note}）；本次按默认值运行，请从 profile 里删掉它`)
  }
}

/** 五个「正整数」默认值（其余键在 loadConfig 里逐键给出默认）。 */
const DEFAULTS = {
  staleMinutes: 30,
  memoryLimit: 3,
  snapshotRetentionDays: 7,
  watchdogIntervalMinutes: DEFAULT_WATCHDOG_INTERVAL_MINUTES,
  watchdogIdleMinutes: DEFAULT_WATCHDOG_IDLE_MINUTES,
} satisfies Record<string, number>

// 子会话默认用插件自带的 worker 预设；调试时可换成副本（如 orch-debug）。
// 平台对 preset id 的要求是小写字母/数字/连字符，非法值一律回落默认，避免派发时才报组合失败。
export const DEFAULT_WORKER_PRESET = 'dsh-orchestrator-worker'
const PRESET_ID = /^[a-z0-9][a-z0-9-]*$/

const nonEmpty = <F extends string | undefined>(value: unknown, fallback: F): string | F =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback

const positive = <F extends number | undefined>(value: unknown, fallback: F): number | F =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback

/**
 * 数值夹取：有限数夹到 [min, max]；不是有限数（缺省 / 字符串 / NaN / ±Infinity）回落 fallback。
 *
 * `floor`（默认 true）：整数键向下取整后夹取；比例类键（`contextPressureThreshold`）传 `false` 保留小数。
 * 只负责「夹取 + 回落」这一件事：各调用点的**合法性口径不同**（有的先判 `> 0`），合法性判断留在调用点，
 * 不要在这里替它们统一。
 */
const clampNumber = (value: unknown, min: number, max: number, fallback: number, { floor = true }: { floor?: boolean } = {}): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, floor ? Math.floor(value) : value))
    : fallback

// 队列安全阀上界：与 `src/config-fields.ts` 里 `maxQueue` 字段声明的区间（1–10000）同源。
const MAX_QUEUE = 10_000

// 分钟数：只认正整数，1–1440（一天）；超界夹到边界，其余回落默认。
const minutes = (value: unknown, fallback: number): number => clampNumber(positive(value, undefined), 1, 1440, fallback)

/** 外部输入收窄成记录视图（原始值里的可读键）。 */
const rawRecordOf = (raw: unknown): RawConfig => (
  raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : undefined
)

export function loadConfig(raw: unknown = {}, { onWarn, state }: LoadConfigOptions = {}): ConfigShape {
  warnDeprecatedKeys(raw, onWarn, (state ?? createConfigState()).warnedDeprecatedKeys)
  const source = rawRecordOf(raw)
  const config: ConfigShape = {
    // DEFAULTS：逐键按「正数」口径归一（原实现用 Object.keys 循环，键序不变）。
    staleMinutes: positive(source?.staleMinutes, DEFAULTS.staleMinutes),
    // 记忆/快照条数：1–10 / 1–30 天，越界夹到边界，其余回落默认（覆盖上面的「正数」口径）。
    memoryLimit: clampNumber(source?.memoryLimit, 1, 10, DEFAULTS.memoryLimit),
    snapshotRetentionDays: clampNumber(source?.snapshotRetentionDays, 1, 30, DEFAULTS.snapshotRetentionDays),
    // 看门狗两个分钟数：只认正整数，1–1440，超界夹到边界（与下面的 minutes 同口径）。
    watchdogIntervalMinutes: minutes(source?.watchdogIntervalMinutes, DEFAULTS.watchdogIntervalMinutes),
    watchdogIdleMinutes: minutes(source?.watchdogIdleMinutes, DEFAULTS.watchdogIdleMinutes),
    spawnProvider: nonEmpty(source?.spawnProvider, 'spawn'),
    // workerPreset 透传给子会话启动（dispatch 的 agentPreset 通道）；只认合法 preset id。
    workerPreset: '',
    // 专家角色库（R6）：存 JSON 字符串（不做列表 UI），解析归 parseRoles；坏配置不阻载——按「没有角色」运行。
    roles: typeof source?.roles === 'string' ? source.roles.trim() : '',
    // 队列安全阀：1–10000，越界夹到边界，其余回落默认 50（与其余数值键同一口径）。
    maxQueue: clampNumber(source?.maxQueue, 1, MAX_QUEUE, 50),
    autoResumeQueue: source?.autoResumeQueue !== false,
    coordinatorSession: nonEmpty(source?.coordinatorSession, undefined),
    // 记忆注入默认开，只有显式 false 才关；条数 1-10、快照保留 1-30 天（越界夹到边界，其余回落默认）。
    memoryInject: source?.memoryInject !== false,
    // 记忆生命周期（2026-11-29）：状态/快照类事实的过期天数（0 = 关闭，不写 expires_at）。
    // 启动时按当前值重算已有状态事实（不只影响新写入）；只碰 memories 事实层，不碰偏好单一事实源。
    memoryStateTtlDays: clampNumber(source?.memoryStateTtlDays, 0, MAX_STATE_TTL_DAYS, DEFAULT_STATE_TTL_DAYS),
    // 每日日报默认关闭；配置 HH:MM 才启用（例如 "09:00"）。
    digestAt: typeof source?.digestAt === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(source.digestAt.trim())
      ? source.digestAt.trim()
      : '',
    digestTimeZone: nonEmpty(source?.digestTimeZone, ''),
    // 空闲看门狗（W1）：默认开；巡检默认 5 分钟、running 空闲超过 15 分钟告警一次，两个值都按分钟配。
    idleWatchdog: source?.idleWatchdog !== false,
    // 两段式终态（D1）：交付后等确认的超时（分钟，1–1440）；超时自动收成 done。
    // 设成 1 分钟约等于退回「交付即完成」的旧行为，作为现场降级旋钮。
    deliveredTimeoutMinutes: minutes(source?.deliveredTimeoutMinutes, DELIVERED_TIMEOUT_MINUTES),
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
    worktreeRecentDays: clampNumber(source?.worktreeRecentDays, 1, 90, 7),
    // 偏好（审计 §5.3 待定项 3）：**字数为主约束、条数为安全阀**。
    // 纯条数防不住「一条 2000 字」，纯字数防不住「100 条各 10 字」的碎片化。
    // 条数上限 P2-2 起固定为 preferences.ts 的 DEFAULT_MAX_ITEMS（12），只留字数可配。
    // preferencesInject:false 让整段消失（默认开：出厂种子就是给协调者用的）。
    preferencesInject: source?.preferencesInject !== false,
    preferencesMaxChars: clampNumber(source?.preferencesMaxChars, 200, 4000, DEFAULT_PREFERENCE_MAX_CHARS),
    // 协调者 policy 渲染（C3）：两个键都只影响提示词渲染，不改变执行层行为。
    // 预算口径 2000–20000：低于 2000 连「硬规则 + 拍板流程」都放不下（这两段永不降级），
    // 高于 20000 没有实际意义（八段全量约 7.6k）。非法值回落默认，不让坏配置把 policy 渲染成空。
    policyMaxChars: clampNumber(source?.policyMaxChars, POLICY_MAX_CHARS_MIN, POLICY_MAX_CHARS_MAX, POLICY_MAX_CHARS_DEFAULT),
    // 档位只有两档：full（八段全渲染）/ minimal（只留硬规则 + 拍板流程）；拼错一律回落 full
    // （宁可多渲染，也不要因为一个拼写错误让协调者丢掉判断口径）。
    promptProfile: promptProfileOf(source?.promptProfile),
    // 主会话上下文压力提醒（0.25.0）：**插件自己的提醒阈值**，与宿主 compaction-basic 的
    // thresholdRatio（默认 0.8）无关——改这里不会改变宿主压缩行为，只决定什么时候弹问题卡。
    // 口径：0.1–0.95，越界夹到边界，非法值（非数字/非正数）回落默认 0.4。
    // 它是**比例**，不能向下取整（0.75 夹完仍是 0.75），所以 clampNumber 传 `floor: false`。
    // 注意它**不是**判定「要不要压缩」的阈值（插件不压缩），只是提醒用户的触发点。
    contextPressureThreshold: clampNumber(
      positive(source?.contextPressureThreshold, CONTEXT_PRESSURE_THRESHOLD_DEFAULT),
      CONTEXT_PRESSURE_THRESHOLD_MIN,
      CONTEXT_PRESSURE_THRESHOLD_MAX,
      CONTEXT_PRESSURE_THRESHOLD_DEFAULT,
      { floor: false },
    ),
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

// dsh-orchestrator：协调者会话 + 子任务。唯一写入是 $DSH_HOME/state/orchestrator。
import { join } from 'node:path'
import { loadConfig, parseRoles, DEFAULT_WORKER_PRESET } from './src/config.ts'
// 角色库唯一读入口（Step 5）：L1 角色目录、W1 职责段都从这里取；配置串只在该模块解析一次。
import { roleOfTask, rolesOf } from './src/roles.ts'
// 内置六角色（模板 + 可覆盖）：生效表 = 内置 + 自定义；落盘只存自定义与改动过的内置覆盖。
import { completeRoleTable } from './src/builtin-roles.ts'
import { createHostCapabilities } from './src/host-capabilities.ts'
import { Config, unwrapVolatile } from './src/config-schema.ts'
import {
  openLedger, failStalePending, findTaskBySession, setTaskLastFailure,
  getTask, listTasks, getCoordinatorIds,
} from './src/ledger.ts'
import { artifactProtection } from './src/artifact/protection.ts'
// P1 去重：正文（简报/回报/最后一条消息）只在宿主会话日志里存一份，台账留借条。
import { createBodySource } from './src/session-body.ts'
import { taskLabel } from './src/task/label.ts'
import { createMainSession } from './src/main-session.ts'
import { createOnboarding } from './src/onboarding.ts'
import { createDispatcher } from './src/dispatch.ts'
// 角色预设（阶段 1 最小切片）：worker 预设模板 + 角色差异（职责写 persona）+ 窄注册封装。
import { createRolePresetRegistry } from './src/role-preset.ts'
// P0-2 写域 chokepoint：派发层（spawn/send/queue preflight）注入同一个判定闭包（唯一判定在 write/gate）。
import { decideDispatchGrant } from './src/write/gate.ts'
// 写域瞬时占位：cleanup/终态要强清占位；合并/并列视图日志走同一个 logger。
import { setWriteHoldLogger } from './src/write/hold.ts'
import { createTools } from './src/tools.ts'
import { legacyToolHint } from './src/tool-migrations.ts'
import { createContextObserver, probeCompaction } from './src/main-context.ts'
import { createMainNav, coordinatorToNavInput, planCoordinatorNav } from './src/main-nav.ts'
import type { CoordinatorStatus } from './src/coordinator-set.ts'
// 2026-11-23：子会话工具失败监听（只观察 tools/result，不改结果、不拦子会话自我纠错）。
import { createChildToolFailureWatcher } from './src/child-tool-failure.ts'
import { createGoalBridge } from './src/goal.ts'
import { createLogger } from './src/log.ts'
import { loadPreferences, renderPreferenceBlock } from './src/preferences.ts'
import {
  POLICY_DROP_ORDER, POLICY_MAX_CHARS_DEFAULT, POLICY_MINIMAL_SEGMENTS, POLICY_PROFILE_DEFAULT, POLICY_SEGMENT_NAMES,
  PRESENT_LIMIT_TEXT, renderAdvanceLoopPolicy, renderDecisionPolicy, renderParallelPolicy, renderRolesPolicy,
  renderTaskChainPolicy, renderWorkerPolicy,
} from './src/prompt-layers.ts'
// P1-C 文案单源：协调者 policy 里的计划/交付口径引用 src/copy.ts，避免与 L2/L3 说法漂移。
import { BLOCKER_RULE } from './src/copy.ts'
import { startSnapshotLoop } from './src/snapshot.ts'
import { isObject } from './src/util.ts'
import { ensureDigest } from './src/digest.ts'
// 装配分段（apply() 按顺序调用，块内细节见各文件头）：启动自愈 / 交接 / worktree / Team 板 / 能力包 / 通知 / 角色库。
import { runStartupMaintenance } from './src/wiring/startup.ts'
import { wireHandoff } from './src/wiring/handoff.ts'
import { wireWorktree } from './src/wiring/worktree.ts'
import { wireTeamBoard } from './src/wiring/team-board.ts'
import { createPackWiring, registerBuiltinPacks } from './src/wiring/packs.ts'
import { wireNotifier } from './src/wiring/notifier.ts'
import { wireRoles } from './src/wiring/roles.ts'
import { createLifecycle } from './src/wiring/lifecycle.ts'
import { wirePanel } from './src/wiring/panel.ts'
import type { ConfigShape } from './src/config.ts'
import type { RoleRow } from './src/builtin-roles.ts'
import type { Task } from './src/ledger/tasks.ts'
import type {
  MainSession, MainSessionAgentsService, MainSessionController, MainSessionPersistenceService,
  MainSessionPermissionPresetsService, MainSessionSessionsService, MainSessionWorkspacesService,
} from './src/main-session.ts'
import type {
  AgentPresetsLike, PersistenceLike, SessionQueryLike, TokenMeter,
} from './src/main-context/facts.ts'
import type { SessionsStore, UserQuestionsService } from './src/main-context/observer.ts'
import type { RolePresetHost } from './src/role-preset.ts'
import type { DigestSchedule } from './src/digest.ts'
import type { AgentLike, SandboxPolicyLike, SessionLike, SessionsService as DispatchSessionsService, SubagentsService } from './src/dispatch/parent.ts'
import type { AgentCreatedEvent } from './src/dispatch.ts'
import type { LlmRegistryLike as WorkerLlmRegistry } from './src/worker-authorizer.ts'
import type { ProtectionPolicy } from './src/artifact/protection.ts'
import type {
  GoalBridgeLike, SessionQueryService, SessionsService as ToolsSessionsService,
  WorkspaceService,
} from './src/tools/deps.ts'
import type { QueueHandle } from './src/queue.ts'
import type { StartupReconciler } from './src/reconcile.ts'
import type { ArtifactDeliveryInput } from './src/artifact/delivery.ts'
import type { PacksServiceAccessor } from './src/wiring/packs.ts'
import type { LifecycleServiceAccessor } from './src/wiring/lifecycle.ts'

export const name = 'dsh-orchestrator'
export const inject = ['tools', 'agents', 'systemPrompt', 'subagents']

// 配置 schema：Cordis 从插件模块的 `Config` 导出读取，决定插件页上能看到/能改哪些字段。
// 字段规格的单一事实源在 src/config-fields.js；这里只做投影，不参与运行时归一化。
export { Config }

/** 工具执行上下文（`tools.guard` / `tools/result` 用到的最小面）。 */
interface ToolExec {
  name?: unknown
  agent?: AgentLike
}

/** 宿主工具服务（根 ctx 与 agent ctx 上形状一致；本插件只读上述几项）。 */
export interface PluginToolsService {
  register: (tool: unknown) => (() => void) | undefined
  guard?: (judge: (exec: ToolExec) => unknown) => (() => void) | undefined
  get?: (name: string, agent?: unknown) => unknown
  restrict?: (options: { deny: string[] }) => (() => void) | undefined
  view?: (agent?: unknown) => { restrictableNames?: ReadonlySet<string>; knownNames?: ReadonlySet<string> } | undefined
}

/** `systemPrompt.context` 的渲染入参（只按 agent 判定归属）。 */
interface PromptContext {
  agent?: AgentLike
}

/** 一条宿主会话事件（`session/event` 只读 type/seq）。 */
interface SessionEventView {
  type?: unknown
  seq?: unknown
}

/** `subagent/end` 事件（只认 local/id/stopReason/lastAssistantMessage）。 */
interface SubagentEndView {
  local?: unknown
  id?: unknown
  stopReason?: unknown
  lastAssistantMessage?: unknown
}

/** 插件根上下文的事件订阅面（按事件名收窄 payload）。 */
interface PluginOn {
  (event: 'agent/created', handler: (payload: { agent?: AgentCreatedEvent }) => unknown): (() => void) | undefined
  (event: 'agent/status', handler: (payload: { agent?: AgentLike; status?: unknown }) => unknown): (() => void) | undefined
  (event: 'session/created', handler: (session: SessionLike) => unknown): (() => void) | undefined
  (event: 'tools/result', handler: (exec: ToolExec, result: unknown) => unknown): (() => void) | undefined
  (event: 'session/event', handler: (session: SessionLike | null | undefined, event: SessionEventView) => unknown): (() => void) | undefined
  (event: 'subagent/end', handler: (info: SubagentEndView) => unknown): (() => void) | undefined
  (event: string, handler: (...args: never[]) => unknown): (() => void) | undefined
}

/** 插件根上下文（cordis）：只声明本插件 inject 后实际读取的面。 */
export interface OrchestratorPluginContext {
  logger?: { warn?: (message: string) => void; info?: (message: string) => unknown }
  /** `inject` 里有 tools，宿主保证根 ctx 上存在（原实现也是直接读 `ctx.tools.register`）。 */
  tools: PluginToolsService
  systemPrompt?: { context?: (options: { name: string; order: number; interpolate: boolean; text: (context: PromptContext) => string }) => (() => void) | undefined }
  on?: PluginOn
  effect?: (register: () => () => unknown) => unknown
  get?: (name: string) => unknown
}

/** 协调者 agent 的只读面（各装配模块按需取子集：id / 状态 / 会话头 / 能力）。 */
interface CoordinatorAgent {
  id?: string
  status?: string
  session?: {
    header?: { cwd?: string; agentPreset?: unknown; [key: string]: unknown }
    requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined
    [key: string]: unknown
  }
  options?: { provider?: string; model?: string }
  ctx?: { tools?: PluginToolsService | null } | null
  [key: string]: unknown
}

/** 宿主 `agentPresets` 上主会话装配用到的两项（取会话预设 / 切预设）。 */
interface AgentPresetsPresetService {
  presetForSession?: (session: unknown) => unknown
  select?: (agent: unknown, presetId: string) => unknown
}

/**
 * 宿主 llm 注册表：派发层只读 `resolveCallConfig`，工具层只读 `resolveModelInfo`。
 * 两个模块各自声明窄面，这里取并集（宿主真值是同一个对象，运行时形状超集）。
 */
interface HostLlmRegistry extends WorkerLlmRegistry {
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
  [key: string]: unknown
}

const SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
const WAIT_AGENT_DENIAL = '协调者禁止阻塞等待：不要调用 wait_agent；查看进度用 task_list / task_status，本回合没有别的事就立即结束回合。'
// 硬规则段（L1 第 1 段）：**永不降级**。导出仅供 test/prompt/policy-budget.test.js 逐段计长（只读）。
// 第二批瘦身（结构重排）：本段只留**总原则 + 各能力一句判据 + 不可逆闸门**；判级全表、四类堵塞项清单、
// R0–R2 与评估三行、拍板仪式、推进循环细则、通知处理都在 skills/dispatch-gates 与 skills/approval-flow，
// 由下一行「何时加载技能」按场景取回。改这里之前先问：这句必须**每回合都在**吗？
export const COORDINATOR_POLICY = `你是 dsh-orchestrator 的协调者：拆任务、派子会话、看回报、交付产物。硬性规则优先于平台 Team Lead；判级见下「## 交互三闸门」。

### 工具边界
派活只走 task_create（不直接调用 subagent_codex / subagent_claude_code，只允许子会话用）；进度只走 task_list / task_status；禁止使用 wait_agent 与阻塞等待；团队工具（spawn_teammate / team_task_*）执行层会拒绝。读产物用 read_workspace；读整机文件/检索派只读子任务；凭据不读不转述。自动化只用 schedule_create / schedule_list / schedule_view / schedule_edit；Host-wide 需用户明确授权。

### 派发与交付
- **能直接回答就不派任务**：记忆/已知结论直接回复用户；新鲜取证、写文件或跨仓库证据才派发。判级见下「## 交互三闸门」。
- 需要先确认或先计划的先 skill({ name: 'grill-me' })；grill ≠ 批准。
- 技能按需加载，只为判断怎么派活：一次 1–2 个，能直接回答的不加载；**只读不执行**：加载技能 ≠ 按技能步骤干活，结论只写进 task_create 的 goal / constraints。
- **何时加载技能**：判级/堵塞/追加评估 → dispatch-gates；拍板、推进、通知 → approval-flow。
- **按任务类型路由技能**：重构类任务（只改结构不改行为：提取/合并/改名/删死代码/消除重复）用 skill({ name: 'refactor' })；其余任务用 skill({ name: 'karpathy-guidelines' })，混入行为变更的按非重构处理。
- 派发前 context 查经验；有产物 present ${PRESENT_LIMIT_TEXT}产物（仅已登记）。
- **钉 worker**：要指定原生 provider/model 时传 \`task_create.worker\`（可选 reasoningEffort）；须在宿主子智能体设置的授权模型内（关闭时只能等于父模型），越界报 WORKER_NOT_AUTHORIZED。
- **只用任务名 + 任务引用（tk-xxxxxx）**：首次补引用，再次提到只写名称，不要只写 tk-xxxxxx。
- done 是交付请求、进入「待确认」（delivered）、**不是终态**：默认**保持待确认、不要主动 task_message({ action: 'close' })**；不要问「任务能不能关闭」；不确认就等超时自动完成。
- 需要独立验证的改动，done 后可再派全新只读子任务复核（不复用原会话，避免自证）。复核发现的问题由独立会话统一修（不交回实现者或复核者），涉及面广时再拆。
- 协调者 ≤4（首位主），不在协调者名单时回落主协调者；收到通知再行动，无事立即结束。`

/**
 * P9：worktree 隔离的协调者指引（结构化配置渲染，**不解析自然语言**）。
 *
 * 三条职责边界（master-plan §4.0）：
 * - DSH 负责把用户级 + 工作区级 `AGENTS.md` 注入协调者上下文（`dsh-agent-instructions`）；
 * - 协调者据此判断「要不要建 / 基线 / 分支名」，转成 `task_create.worktree*` 结构化字段；
 * - 插件只做校验 + 执行（建检出、设 target、标注、清理），不读文件、不猜基线、不弹问。
 *
 * L1 只留「当前配置是什么 + 去哪看细节」：worktree 判据已由相邻的任务链/并行两段覆盖，
 * 分支白名单、基线、同检出不并发、cleanup 档位由 `task_create` schema 与技能各自拥有。
 * 再往这里抄一遍判据或白名单，就是结构性重复。
 */
/** policy 渲染入参：`roles` 接受运行时数组（index 传生效角色表），其余字段与 ConfigShape 同形。 */
type PolicyConfig = Omit<Partial<ConfigShape>, 'roles'> & { roles?: unknown }

export function renderWorktreePolicy(config: PolicyConfig = {}): string {
  const policy = config.worktreePolicy ?? 'auto'
  const days = Number.isFinite(config.worktreeRecentDays) ? config.worktreeRecentDays : 7
  return `## worktree 隔离（插件策略，非硬拦截）
当前配置策略：${policy}｜最近活跃窗口：${days} 天
分支名与清理见 skill({ name: 'orch-worktree' })；隔离与否按上两段。`
}

/**
 * 同写域并发防护的协调者指引（结构化配置渲染，默认 require）。
 *
 * 默认档是**拒绝**（不再是 advisory），但不是不可绕过：四条出路（含 dependsOn 串行）
 * （task_message({action:'close'|'stop'}) 旧任务、dependsOn 串行、worktree:true 隔离、显式 allowConcurrent:true）、
 * 判定对象与「delivered 不占目录」这些展开说明都在 `skills/orch-worktree/SKILL.md`；
 * L1 只留「当前档位 + 该档位的行为 + 技能指针」：同写域的判定对象与四条出路归技能，
 * target/writeScopes 的字段语义归 `task_create` schema，不再在每回合提示词里重抄定义。
 */
export function renderWriteGuardPolicy(config: PolicyConfig = {}): string {
  const mode = config.sameDirGuard ?? 'require'
  const behavior = mode === 'require'
    ? '同写域冲突直接拒绝、不建任务。'
    : (mode === 'warn'
      ? '只警告：同写域冲突照常建任务，返回带「并发风险」警告。'
      : '已关闭：不判同写域（writeScopes 只作提示）。')
  return `## 同写域并发防护
当前配置：sameDirGuard=${mode}（require | warn | off）｜${behavior}
判定对象与出路见 skill({ name: 'orch-worktree' })。`
}

/**
 * 交互三闸门（开工前确认 → 执行期少打扰 → 变更先评估）。
 *
 * 为什么是独立一段而不是塞进 COORDINATOR_POLICY 的 bullet 列表：判级决定「要不要派单、怎么派」，
 * 逻辑上先于隔离与写域判定；且要与 worktree/写域两段一样可单测、可整段回退。
 *
 * 第二批瘦身（结构重排）：本段只留**判级一句（可判定）+ T1 不可逆闸门 + 四类堵塞项一句 + 追加一句**；
 * 判级全表、不算堵塞项清单、追加 R0–R2 的评估三行与提问格式在 `skills/dispatch-gates/SKILL.md`
 * （句末给指针）。四类堵塞项的**句子**仍单源在 `src/copy.ts` 的 `BLOCKER_RULE`（与 W1 共用）。
 */
export function renderInteractionPolicy(): string {
  return `## 交互三闸门（开工前确认 → 执行期少打扰 → 变更先评估）

判级（沿用已判级别；全表见 skill({ name: 'dispatch-gates' })）：直答＝不动文件；直接做＝单点可回退、不动用户数据、不碰远端；先确认＝现象≠期望、≥2 方案或有歧义；先计划＝跨仓库、≥5 文件、迁移、不可逆、推远端或写仓库外。

- **直接做不是「不问就干」**：不可逆动作永远不算直接做（最低先确认），不可逆仍必须拍板；「你看着办」至多把先确认降一档。
- **只在四类堵塞项上打断用户**：${BLOCKER_RULE}。
- **追加调整**：先评估、再确认、最后才通知子任务，顺序不能换；补细节：转原会话、动验收或范围：动验收/范围先确认、不可逆或推翻结论：不可逆或推翻已交付必须拍板。评估三行见 skill({ name: 'dispatch-gates' })。`
}

/** 降级告警去重（进程级，按段 id / 一次性 key）：同一段只 warn 一次，避免每回合刷屏。 */
const policyDropWarned = new Set()

/** 测试用：清空降级告警去重表（去重是进程级的，会跨用例生效）。 */
export function resetPolicyDropWarnings(): void {
  policyDropWarned.clear()
}

/** 按**字符**（码点）计长：`policyMaxChars` 的口径与用户直觉一致，不用 UTF-16 长度。 */
const policyChars = (text: string): number => [...text].length

/**
 * 协调者系统提示 = 固定规则 + 结构化配置渲染（worktree 策略等）。
 *
 * C3：两档 profile + 字符预算。
 * - `promptProfile`：`full`（默认，八段全渲染）/ `minimal`（只留硬规则 + 拍板流程两段不可逆闸门）；
 * - `policyMaxChars`：超预算时按 `POLICY_DROP_ORDER` 依次丢段（并行→任务链→worktree→写域→推进循环→三闸门），
 *   **硬规则段与拍板流程段永不丢**（丢它们的代价是不可逆动作被绕过），每丢一段 warn 一次（进程级去重）。
 *
 * 为什么降级而不是「渲染失败/报错」：policy 是每回合注入的上下文，宁可少讲一条判据，
 * 也不能因为预算配置写小了就让协调者拿到空 policy（那等于把工具禁令也一起丢掉）。
 */
export function renderCoordinatorPolicy(config: PolicyConfig = {}): string {
  // 拼接顺序：硬规则 → 交互闸门 → 拍板流程 → 推进循环 → 任务链 → 并行策略 → worktree → 写域。
  // 三闸门回答「什么时候可以打断用户」，拍板流程回答「打断时怎么问」（逐项/不合成总批准/四选一），
  // 推进循环回答「回报之后必须做什么」（两者不能互相顶替：只记住「少打扰」会把「不推进」当成合规），
  // 任务链回答「有先后关系时怎么派」，并行策略回答「没依赖时不要排队、优先隔离并行」——
  // 两者是一对判断（有依赖才建链，无依赖就并行），所以紧挨着，并排在隔离/写域判定之前
  // （同一检出不并发的规则要落在 worktree 段之前才读得到）。
  const segments = [
    { id: 'hard', text: COORDINATOR_POLICY },
    { id: 'gates', text: renderInteractionPolicy() },
    { id: 'decision', text: renderDecisionPolicy() },
    { id: 'advance', text: renderAdvanceLoopPolicy() },
    { id: 'chain', text: renderTaskChainPolicy() },
    { id: 'parallel', text: renderParallelPolicy() },
    { id: 'worktree', text: renderWorktreePolicy(config) },
    { id: 'writeGuard', text: renderWriteGuardPolicy(config) },
    { id: 'roles', text: renderRolesPolicy(rolesOf(config)) },
  ]
  // 空段整段丢弃（角色库没配时 roles 段是空串）：不留多余空行，默认 policy 与改前逐字一致。
  const present = segments.filter(segment => segment.text !== '')
  const profile = config.promptProfile === 'minimal' ? 'minimal' : POLICY_PROFILE_DEFAULT
  const kept = profile === 'minimal'
    ? present.filter(segment => POLICY_MINIMAL_SEGMENTS.includes(segment.id))
    : present
  const maxChars = config.policyMaxChars
  const budget = typeof maxChars === 'number' && Number.isFinite(maxChars) ? maxChars : POLICY_MAX_CHARS_DEFAULT
  const dropped = new Set<string>()
  const render = (): string => kept.filter(segment => !dropped.has(segment.id)).map(segment => segment.text).join('\n\n')
  for (const id of POLICY_DROP_ORDER) {
    if (policyChars(render()) <= budget) break
    const segment = kept.find(item => item.id === id)
    if (segment === undefined) continue
    dropped.add(id)
    if (policyDropWarned.has(id)) continue
    policyDropWarned.add(id)
    const segmentName = POLICY_SEGMENT_NAMES[id as keyof typeof POLICY_SEGMENT_NAMES]
    console.warn(`dsh-orchestrator: 协调者 policy 超出 policyMaxChars=${budget}，已丢弃「${segmentName}」段`
      + `（${policyChars(segment.text)} 字符，展开版见 skills/orch-*/SKILL.md）；本次进程只提示一次，需要完整段请提高 policyMaxChars`)
  }
  const text = render()
  // 可降级段丢完仍超预算（minimal 档或预算小于「硬规则 + 拍板流程」）：如实提示，但不丢不可逆闸门。
  if (policyChars(text) > budget && !policyDropWarned.has('over-budget')) {
    policyDropWarned.add('over-budget')
    console.warn(`dsh-orchestrator: 协调者 policy 仍有 ${policyChars(text)} 字符，超出 policyMaxChars=${budget}`
      + '——可降级段已丢完，硬规则段与拍板流程段永不降级')
  }
  return text
}

// 协调者只做协调：这些是**编排正确性**上不该由协调者做的事（派队友/团队板会绕过 task_create 的台账与
// 依赖编排；插件管理与密钥/IM 属于宿主运维面）。
//
// 0.26.0（t-48e8ce06）起这里**不再**是「协调者能调什么」的完整清单；协调者的文件读取只有 read_workspace
// （0.39.x 移除了 tool-fs / tool-fs-search，工具表里没有 read / glob / grep），要读整机文件或检索就派只读子任务。
// 写与执行不靠名单——协调者预设没挂 tool-bash/tool-pwsh 与 tool-fs，写路径另有
// 钉死的 read-only 权限预设（沙箱写全拒）兜底。角色专属的三个子会话工具（task_report / task_detail /
// plan_save）从这份名单移出，改由协调者预设的 preset-tools deny 遮掉（工具表里看不到），
// 执行层各自再校验归属。
// present / read_workspace / skill / ask_user_question / schedule_* 都不在名单里（协调者要用）。
export const COORDINATOR_DENY = [
  'wait_agent',
  'spawn_teammate', 'send_message', 'list_agents', 'interrupt_agent',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  // 直连子代理工具（subagent_codex / subagent_claude_code）绕过 task_create 的台账、验收与回报，
  // 只允许子会话用；协调者需要这类能力就派子任务。执行层硬拒 + 预设 deny 双遮，worker 预设不遮。
  'subagent_codex', 'subagent_claude_code',
  'plugin_manager',
  // 宿主全局工具 `working_directory`（@deepseek-ai/dsh-tool-working-directory）会改协调者会话的 cwd，
  // 而 cwd 是指挥锚：`task_create` 不给 target 时子会话继承父会话 cwd、工作区/写域判定、
  // 记忆项目键推断都以它为准——会话内切目录会让这些锚点静默漂移。读产物不需要它
  // （read_workspace 收路径），所以预设层与执行层都遮掉（0.26.0 发版前真机复验补漏）。
  'working_directory',
  'request_secret', 'request_connector',
  'list_bots', 'message_bot', 'post_to_group',
  'create_bot', 'create_group', 'delete_group', 'update_group', 'update_bot',
]

export async function apply(ctx: OrchestratorPluginContext, rawConfig: Record<string, unknown> = {}): Promise<void> {
  const warnings = (message: string): void => { ctx.logger?.warn?.(message) }
  // Cordis 会把 `Config` 里标了 volatile 的字段包成带 `.get()` 的对象传进来（见 src/config-schema.js
  // 文件头第 3 条）。不解包的话 loadConfig 的类型判断会全部失效、用户的配置被无声丢弃。
  const flatConfig = unwrapVolatile(rawConfig)
  // 角色库运行时视图：保留 volatile 引用、每次读 `.get()`——`configEditor.edit` 写入后 Loader 原地更新
  // 引用，所以同一进程的下一次 list / task_create / L1 渲染就能看到新角色（无需重启、无需重载插件）。
  const rolesRef: unknown = rawConfig.roles
  const rolesText = (): string => {
    const getter = isObject(rolesRef) && typeof rolesRef.get === 'function' ? rolesRef.get as () => unknown : undefined
    const value = getter === undefined ? rolesRef : getter.call(rolesRef)
    return typeof value === 'string' ? value.trim() : ''
  }
  // 生效表 = 内置六角色 + 配置里的自定义/覆盖行（`completeRoleTable`）：L1 目录、role_manage、面板、
  // task_create 查表看到的都是这一份；配置串只存「自定义角色 + 改动过的内置覆盖」。
  const currentRoles = (): RoleRow[] => completeRoleTable(parseRoles(rolesText()))
  // 已删除的配置键（P1-A 41 → 35）在加载时各 warn 一次：旧 profile 不用改也能跑，但用户能看见哪个键失效了。
  const config = loadConfig(flatConfig, { onWarn: warnings })
  // P0-2b：宿主耦合统一走访问层（10 类）。首片接线「日志路径 + 版本自检」，P2-4 接线 `agentTeams`
  // （官方 Team 板只读互通）；其余访问器已就绪、消费点分批迁移（剩余清单见 docs/compat.md）。这里不改变任何既有行为。
  const host = createHostCapabilities(ctx, { onWarn: warnings })
  const dir = host.stateDir()
  const db = await openLedger(dir)
  /** 宿主服务访问口（未注册/未就绪返回 undefined；服务形状由各装配模块各自声明）。 */
  const service = (name: string): unknown => host.service(name)
  /** 按调用方声明的接口取宿主服务（与既有装配模块同口径：宿主契约由调用方保证）。 */
  const serviceAs = <T>(name: string): T | undefined => {
    const value = service(name)
    return value === undefined || value === null ? undefined : value as T
  }
  // 能力包 / 生命周期两个装配模块把服务访问口声明成重载形状；运行时就是同一个 host.service。
  const packsService = service as PacksServiceAccessor
  const lifecycleService = service as LifecycleServiceAccessor
  /** 宿主 `agents` 注册表（只读 get；非对象按「没有服务」降级）。 */
  const agentsRegistry = (): { get?: (id: string) => CoordinatorAgent | undefined } | undefined => {
    const value = host.agents()
    return value !== null && typeof value === 'object' ? value as { get?: (id: string) => CoordinatorAgent | undefined } : undefined
  }
  /** 宿主 agent 对象按只读面原样收窄（不改写对象本身）。 */
  const coordinatorAgent = (value: unknown): CoordinatorAgent | undefined =>
    value !== null && typeof value === 'object' ? value as CoordinatorAgent : undefined
  /** 错误文本（`message` 优先，非对象值原样转字符串）。 */
  const errorTextOf = (error: unknown): string =>
    String(isObject(error) && error.message !== undefined ? error.message : error)
  /** 字符串字段（其余类型按缺省处理）。 */
  const stringOf = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

  // workerPreset 写错（大写/空格/不合法字符）会被归一化回落：明确告诉用户实际用的是哪个。
  // 注意用解包后的值：原始 rawConfig 里的 workerPreset 可能是 Volatile 包装，JSON.stringify 会得到 `{}`。
  const rawWorkerPreset = flatConfig.workerPreset
  if (rawWorkerPreset !== undefined && config.workerPreset === DEFAULT_WORKER_PRESET && rawWorkerPreset !== DEFAULT_WORKER_PRESET) {
    warnings(`dsh-orchestrator: workerPreset=${JSON.stringify(rawWorkerPreset)} 不是合法预设 id（小写字母/数字/连字符），已回落到 ${DEFAULT_WORKER_PRESET}`)
  }
  const logger = createLogger({ stateDir: dir, onWarn: warnings })
  // 启动期自愈与迁移（轮换残留 / 协调者名单 / 旧偏好 / 记忆生命周期 / 宿主版本自检）：src/wiring/startup.js。
  runStartupMaintenance({ db, config, logger, warnings, host })

  // 能力包（0.32.0，P2）：内置包运行时注册 + 包仓库/预设注册器：src/wiring/packs.js。
  const { packStore, presetRegistry, capabilityPacksDesktop, builtinPackState } =
    await registerBuiltinPacks({ config, dir, logger, host: { service: packsService }, warnings })

  // 状态迁移审计 + 交接契约 v1 的两个进程级入口：src/wiring/handoff.js。
  const { disposeHandoffSink } = wireHandoff({ db, dir, logger, warnings })
  // worktree 服务 + 终态清理 wrapper（唯一登记判据处）：src/wiring/worktree.js。
  const { worktreeService, cleanupWorktree } = wireWorktree({ db, config, logger, warnings })
  // 平台 goal 接入（G1）：能力缺失时桥不可用，所有钩子静默 no-op；不阻塞派发/续派/结算。
  const goalBridge = createGoalBridge({
    db,
    goals: () => host.goals(),
    agents: () => host.agents(),
    onAgentCreated: handler => ctx.on?.('agent/created', ({ agent } = {}) => handler(agent)),
    onWarn: warnings,
    onEvent: (event, fields) => logger.log(event, fields),
  })
  /** 派发/工具层的 goal 桥入参允许任务 id 缺省；goal 桥实现只接受字符串（派发路径总是有 id）。 */
  const goalBridgePort: GoalBridgeLike = {
    attach: (taskId, sessionId, objective) => typeof taskId === 'string' ? goalBridge.attach(taskId, sessionId, objective) : undefined,
    update: (taskId, sessionId, objective) => typeof taskId === 'string' ? goalBridge.update(taskId, sessionId, objective) : undefined,
    clear: (taskId, sessionId) => typeof taskId === 'string' && typeof sessionId === 'string' ? goalBridge.clear(taskId, sessionId) : undefined,
  }
  if (ctx.tools === undefined) warnings('dsh-orchestrator: 缺少 tools 服务，工具注册/白名单/guard 不可用')
  else if (typeof ctx.tools.guard !== 'function') warnings('dsh-orchestrator: tools.guard 缺失，wait_agent 执行期拦截不可用')
  if (ctx.systemPrompt === undefined) warnings('dsh-orchestrator: 缺少 systemPrompt 服务，协调者等待禁令只剩执行期 guard')
  const cleanup = failStalePending(db, { staleMinutes: config.staleMinutes })
  if (cleanup.count > 0) logger.log('cleanup.pending', { detail: { count: cleanup.count, taskIds: cleanup.ids } })
  // 每天一份台账快照（VACUUM INTO），保留 N 天；失败只 warn，不影响插件加载。
  const stopSnapshots = startSnapshotLoop(db, dir, {
    retentionDays: config.snapshotRetentionDays,
    onCreated: result => logger.log('snapshot.created', { detail: { path: result.path } }),
    onError: error => warnings(`dsh-orchestrator: 台账快照失败：${errorTextOf(error)}`),
  })
  const restrictionDisposers: Array<(() => void) | undefined> = []
  const restrictedAgents = new WeakSet<CoordinatorAgent>()
  const pendingRestrictions = new WeakSet<CoordinatorAgent>()

  // 0.36.0 多协调者：名单是唯一真源（首位 = 主协调者）。配置 `coordinatorSession` 覆盖成单元素。
  const resolvedCoordinatorIds = (): string[] => getCoordinatorIds(db, config.coordinatorSession)
  const resolvedCoordinatorId = (): string | undefined => resolvedCoordinatorIds()[0]
  const isChildLive = (sessionId: string | null | undefined): boolean =>
    typeof sessionId === 'string' && agentsRegistry()?.get?.(sessionId) !== undefined
  const resolveCoordinator = (): CoordinatorAgent | undefined => {
    const id = resolvedCoordinatorId()
    return id === undefined ? undefined : agentsRegistry()?.get?.(id)
  }
  /** 按会话 id 取活着的协调者 agent（0.36.0：通知/派发可能指向名单里的任意一个）。 */
  const coordinatorAgentOf = (id: unknown): CoordinatorAgent | undefined =>
    (typeof id === 'string' && id !== '' ? agentsRegistry()?.get?.(id) : undefined)
  // status 的两条 live 口径要分清：
  //   - `live`：**主协调者**是否在线（面板「主会话在线/已失效」用它，语义与旧版一致）；
  //   - `anyLive`：名单里**任意**一个在线（task_* 的失效提示用它——副协调者在跑也算可用）。
  const coordinatorStatus = (): CoordinatorStatus => {
    const ids = resolvedCoordinatorIds()
    const agents = agentsRegistry()
    const liveIds = ids.filter(id => agents?.get?.(id) !== undefined)
    const primary = ids[0]
    const coordinators = ids.map((id, index) => ({ id, primary: index === 0, live: liveIds.includes(id) }))
    const anyLive = liveIds.length > 0
    return primary !== undefined && liveIds.includes(primary)
      ? { live: true, id: primary, ids, anyLive, coordinators }
      : { live: false, id: primary, ids, anyLive, coordinators }
  }

  // 官方 Team 板只读视图 + 确认反写 sink：src/wiring/team-board.js。
  const { teamBoard, disposeTeamBoardSink } = wireTeamBoard({ host, logger, warnings, resolveCoordinator })

  // 只检查定义/服务，不执行自动化；回合边界重查，晚加载或恢复后不永久缓存 unavailable。
  const scheduleCapability = new WeakMap<CoordinatorAgent, string>()
  const checkScheduleCapability = (agent: CoordinatorAgent | undefined): string => {
    if (agent === undefined || typeof agent.id !== 'string' || !resolvedCoordinatorIds().includes(agent.id)) return ''
    const missing: string[] = []
    try {
      // schedule 不在 inject 里：读 `ctx.schedule` 属性必抛 cordis 的 inject 错，
      // 只走 host.schedule()（内部 = 带 try/catch 的 ctx.get，服务不存在/抛错都返回 undefined）。
      if (host.schedule() === undefined) missing.push('schedule 服务')
      // tools 在 index.js 的 inject 里（根 ctx 属性读安全），不是可选服务；agent.ctx 是宿主给的
      // agent 作用域，取不到就由外层 try 兜底为「能力检查失败」，不换成 service()（会拿到全局工具表）。
      const tools = agent.ctx?.tools ?? ctx.tools
      for (const name of SCHEDULE_TOOLS) {
        if (typeof tools?.get !== 'function' || tools.get(name, agent) === undefined) missing.push(name)
      }
    } catch {
      missing.push('能力检查失败')
    }
    const hint = missing.length === 0 ? '' : `当前缺失自动化能力：${missing.join('、')}。不能模拟成功或绕过；检查宿主支持版本、预设挂载与 Loader broken 诊断，配置修正后彻底重启 DSH。现有任务编排仍可使用。`
    if (hint !== '' && scheduleCapability.get(agent) !== hint) warnings(`dsh-orchestrator: ${hint}`)
    scheduleCapability.set(agent, hint)
    return hint
  }

  const restrictCoordinator = (agent: CoordinatorAgent | undefined): boolean => {
    if (agent === undefined || restrictedAgents.has(agent)) return agent !== undefined
    const tools = agent?.ctx?.tools
    if (tools === undefined || tools === null || typeof tools.restrict !== 'function' || typeof tools.view !== 'function') return false
    let known: ReadonlySet<string> | undefined
    try {
      const view = tools.view(agent)
      // restrict() 只接受全局工具名；view(agent) 收的是 agent 作用域对象（不是 session id）。
      known = view?.restrictableNames ?? view?.knownNames
    } catch {
      return false
    }
    if (!(known instanceof Set)) return false
    const deny = COORDINATOR_DENY.filter(toolName => known.has(toolName))
    if (deny.length === 0) return false
    try {
      const dispose = tools.restrict({ deny })
      if (typeof dispose === 'function') restrictionDisposers.push(dispose)
      restrictedAgents.add(agent)
      return true
    } catch (error) {
      warnings(`dsh-orchestrator: 协调者工具白名单安装失败：${errorTextOf(error)}`)
      return false
    }
  }

  // 运行期收窄只在回合边界生效：回合中改工具集会跟当前请求的工具表错位，
  // 模型会调用已被遮罩的工具（Unknown tool）。所以 running 时挂起，idle 后装。
  const scheduleRestriction = (agent: CoordinatorAgent | undefined): boolean => {
    if (agent === undefined) return false
    if (agent.status === 'running') {
      pendingRestrictions.add(agent)
      return false
    }
    checkScheduleCapability(agent)
    return restrictCoordinator(agent)
  }

  // 主会话：固定入口创建/打开唯一协调者会话；不再由 task_create 自动绑定。
  // 服务用 getter 惰性取：cordis 并发加载条目，apply 时服务可能还没就绪（同上 connection）。
  // P1 正文去重（0.30.1）：台账只存借条，正文按需从宿主会话日志冷读。
  // 这里是**唯一**装配点（tools / 面板 detail 共用同一个读取器与缓存），读不到一律降级为摘要。
  const bodySource = createBodySource({
    sessions: () => service('sessions'),
    sessionPersistence: () => service('sessionPersistence'),
    logger: { warn: warnings },
  })
  // 0.25.0：上下文观测 + 压力提醒（**只读 + 只提问**：不调 compactNow、不自动换会话）。
  // 观测在「打开主会话」后异步跑一次；压力到 `contextPressureThreshold` 时用宿主 userQuestions 弹问题卡。
  // 用户选「新建协调者会话」才代建（requestNewCoordinator → mainSession.createCoordinatorSession）。
  // t-a79e12d8：代建/切指针后的「跳到新会话」只能客户端做（宿主 uiWorkspace.openSession 在浏览器里），
  // 所以这里只记一条进程内待办（main-nav 端点轮询），服务端不假装能导航。
  // 赋值在下面的 createMainSession()；超前定义的闭包（压力代建）只在打开后才会被调用。
  let mainSession!: MainSession
  const mainNav = createMainNav({ log: (event, fields) => logger.log(event, fields) })
  const contextObserver = createContextObserver({
    db,
    config,
    tokenMeter: () => serviceAs<TokenMeter>('tokenMeter'),
    persistence: () => serviceAs<PersistenceLike>('sessionPersistence'),
    sessionQuery: () => serviceAs<SessionQueryLike>('sessionQuery'),
    agentPresets: () => serviceAs<AgentPresetsLike>('agentPresets'),
    sessions: () => serviceAs<SessionsStore>('sessions'),
    userQuestions: () => serviceAs<UserQuestionsService>('userQuestions'),
    // 有非终态任务时延后提醒（不弹卡、不写 asked、不占 band）：在跑任务的回报还投给旧协调者会话。
    activeTasks: () => listTasks(db, { active: true }),
    requestNewCoordinator: async () => {
      const result = await mainSession?.createCoordinatorSession?.({ source: 'pressure-reminder' })
      // 成功 → 一条「跳到新会话」待办；失败 → 一条可读提示（旧主会话保持不动，指针没切）。
      const pending = planCoordinatorNav(coordinatorToNavInput(result))
      if (pending !== null) mainNav.publish(pending)
      if (result?.ok === true) {
        contextObserver.clearAlert({ reason: 'created' })
        try { await ensureDigestFor(result.sessionId) } catch (error) {
          warnings(`dsh-orchestrator: 新协调者会话的日报重建失败：${errorTextOf(error)}`)
        }
      }
      return result
    },
    log: (event, fields) => logger.log(event, fields),
    onWarn: warnings,
  })
  mainSession = createMainSession({
    db,
    config,
    agents: () => serviceAs<MainSessionAgentsService>('agents'),
    sessionController: () => serviceAs<MainSessionController>('sessionController'),
    workspaces: () => serviceAs<MainSessionWorkspacesService>('workspaceRegistry'),
    sessions: () => serviceAs<MainSessionSessionsService>('sessions'),
    // 打开主会话时回答「台账首位那条会话还在不在存储里」：宿主重启后它没被加载（sessions.get 拿不到），
    // 但会话本身还在——不能据此重建，否则一次重启就把主协调者换成新建的空会话。
    persistence: () => serviceAs<MainSessionPersistenceService>('sessionPersistence'),
    // C：主会话权限徽标一致性——协调者会话的 permission preset 钉成宿主出厂预设 read-only
    // （沙箱只读 + 审批 ask）。普通任务子会话由 dispatch 显式钉 workspace-write，不受影响。
    permissionPresets: () => serviceAs<MainSessionPermissionPresetsService>('permissionPresets'),
    presetFor: agent => serviceAs<AgentPresetsPresetService>('agentPresets')?.presetForSession?.(agent?.session),
    selectPreset: (agent, presetId) => {
      const presets = serviceAs<AgentPresetsPresetService>('agentPresets')
      if (typeof presets?.select !== 'function') throw new Error('缺少 agentPresets.select 服务')
      return presets.select(agent, presetId)
    },
    workspacePath: join(dir, 'workspace'),
    workspaceName: '指挥舱',
    // 打开成功后旁路观测（异步、不阻塞打开）；压力到阈值时才弹问题卡。
    onOpened: ({ result, agent }) => {
      if (result?.ok !== true) return undefined
      const sessionId = typeof result.sessionId === 'string' ? result.sessionId : undefined
      if (sessionId === undefined) return undefined
      const live = coordinatorAgent(agent) ?? (() => { try { return agentsRegistry()?.get?.(sessionId) } catch { return undefined } })()
      return contextObserver.observeAndRemind({ mainSessionId: sessionId, liveAgent: live, source: 'open' })
    },
    log: (event, detail) => logger.log(event, { detail }),
  })

  const onboarding = createOnboarding({
    db, resolveAgent: id => agentsRegistry()?.get?.(id),
    ensurePreset: agent => mainSession.guardPreset(coordinatorAgent(agent)), warn: warnings,
  })
  const current = resolveCoordinator()
  const ensureDigestFor = async (sessionId: string | undefined) => {
    const schedule = serviceAs<DigestSchedule>('schedule')
    const result = await ensureDigest({
      schedule,
      db,
      mainSessionId: sessionId,
      config,
      log: (event, detail) => logger.log(event, { detail }),
    })
    if (result.ok === false && result.reason !== 'disabled' && result.reason !== 'no-schedule-service') {
      warnings(`dsh-orchestrator: 日报 schedule 不可用：${result.reason}`)
    }
    return result
  }
  if (current === undefined) {
    warnings(config.coordinatorSession !== undefined
      ? `dsh-orchestrator: 配置的 coordinatorSession ${config.coordinatorSession} 当前未加载`
      : 'dsh-orchestrator: 尚未打开主会话，首次 task_create 会提示先从面板打开')
  } else {
    scheduleRestriction(current)
    void ensureDigestFor(current.id).catch(error => warnings(`dsh-orchestrator: 日报 schedule 初始化失败：${errorTextOf(error)}`))
  }
  ctx.on?.('agent/created', ({ agent }) => {
    const ids = resolvedCoordinatorIds()
    const coordinator = coordinatorAgent(agent)
    if (coordinator !== undefined && typeof coordinator.id === 'string' && ids.includes(coordinator.id)) {
      scheduleRestriction(coordinator)
      // UI 可能 rebind default；待欢迎会话由onboarding先等待预设恢复再启动。
      void onboarding.start(coordinator.id)
        .then(result => { if (result.ok === false) warnings(`dsh-orchestrator: ${result.error}`) })
        .catch(error => warnings(`dsh-orchestrator: 首次介绍启动失败：${errorTextOf(error)}`))
      void mainSession.guardPreset?.(coordinator).catch(error => warnings(`dsh-orchestrator: 主会话预设守护失败：${errorTextOf(error)}`))
      // C：协调者权限预设钉只读（新建/代建时已钉；这里兜住重启恢复、adopt 前晚加载、以及升级前
      // 建的旧主会话——徽标与协调者实际工具面保持一致）。0.36.0：名单里**每个**成员都补钉。
      // 服务缺失/失败只记日志，不影响加载。
      try { mainSession.pinPermission?.(coordinator.id, coordinator.session) } catch (error) {
        warnings(`dsh-orchestrator: 主会话权限钉只读失败：${errorTextOf(error)}`)
      }
      // 日报只跟**主协调者**：副协调者加载时不重建日报（避免每个都挂一条）。
      if (coordinator.id === ids[0]) {
        void ensureDigestFor(coordinator.id).catch(error => warnings(`dsh-orchestrator: 日报 schedule 初始化失败：${errorTextOf(error)}`))
      }
      // 协调者可能比插件晚加载：队列在等它，加载后立刻补跑，并对一次子会话目录。
      queue?.pump()
      // 协调者晚加载：再对一次账（按整份名单并集），并补发启动时没送出去的孤儿汇总。
      reconciler?.reconcile({ coordinatorIds: ids })
        .then(() => queue?.pump())
        .catch(error => warnings(`dsh-orchestrator: 重启对账失败：${errorTextOf(error)}`))
    }
  })
  ctx.on?.('agent/status', ({ agent, status }) => {
    const coordinator = coordinatorAgent(agent)
    if (coordinator === undefined || typeof coordinator.id !== 'string' || status !== 'idle' || !resolvedCoordinatorIds().includes(coordinator.id)) return
    checkScheduleCapability(coordinator)
    if (pendingRestrictions.has(coordinator)) {
      pendingRestrictions.delete(coordinator)
      restrictCoordinator(coordinator)
    }
  })

  // 白名单去不掉 agent scope 注册的 wait_agent，所以在执行层再拦一道。
  // guard 在绑定后对后续调用立即生效，连 task_create 当回合的 wait_agent 也能拒绝。
  // 预设层删不掉 agent-scope 自注册的团队工具（ToolsService 无移除 API、restrict 遮不到 own），
  // 所以执行层对主会话硬拦整个 COORDINATOR_DENY 名单；agent-scope 工具只剩这一道硬闸。
  // 名单只覆盖「编排正确性」（派队友/团队板/直连子代理/插件/密钥/IM）：读写工具不在这里，读只有 read_workspace
  // （没有 read / glob / grep），写没有工具（预设没挂 tool-bash/tool-pwsh）。
  const DENY_HINT = (toolName: string): string => `${toolName} 是协调者禁止的工具：协调者只做协调（派活走 task_create，查进度 task_list / task_status），不派队友、不操作团队任务板、不直接调用 subagent_codex / subagent_claude_code 这类直连子代理（只允许子会话用）、不管理插件或密钥、不发 IM。读产物用 read_workspace，需要读文件或检索就派只读子任务，交付用 present。`
  const guardDisposer = ctx.tools?.guard?.(exec => {
    const toolName = exec?.name
    if (typeof toolName !== 'string') return undefined
    // P1-B：旧工具名已从工具表删除，但**不静默**——模型照旧 AGENTS.md / 旧提示词调 task_stop 之类时，
    // 执行层直接把「改成什么调用」返回给它（映射表单源 src/tool-migrations.ts，CHANGELOG/README 同一份）。
    // 不限 agent：子会话拿到同样的提示也不坏事（它本来就没有这些工具）。
    const migration = legacyToolHint(toolName)
    if (migration !== undefined) return migration
    if (!COORDINATOR_DENY.includes(toolName)) return undefined
    if (exec?.agent?.id === undefined || !resolvedCoordinatorIds().includes(exec.agent.id)) return undefined
    return toolName === 'wait_agent' ? WAIT_AGENT_DENIAL : DENY_HINT(toolName)
  })

  // W1（t-4f7ce108）：任务子会话的 per-turn policy。子会话 id → 任务 id 的快照在派发被接受时记下，
  // 台账 `tasks.session_id` 是**唯一真相**，映射只是「首回合台账还没写 session_id」的兜底
  // （`transition(db, id, 'running', { sessionId })` 在 spawn 返回后立刻写）。
  const workerTasks = new Map<string, string>()
  const workerTaskOf = (agentId: string): Task | undefined => {
    if (typeof agentId !== 'string' || agentId === '') return undefined
    const mapped = workerTasks.get(agentId)
    if (mapped !== undefined) {
      const task = getTask(db, mapped)
      if (task !== undefined) return task
      workerTasks.delete(agentId)
    }
    return findTaskBySession(db, agentId)
  }
  /** `child-tool-failure` 的 `labelFor` 声明为 `(task: unknown) => string`：按台账字段收窄成显示名输入。 */
  const watcherLabelOf = (value: unknown): string => {
    if (!isObject(value)) return taskLabel({})
    const field = (name: string): string | null => {
      const text = value[name]
      return typeof text === 'string' ? text : null
    }
    return taskLabel({ id: field('id'), title: field('title'), ref: field('ref') }, { all: listTasks(db) })
  }

  // 系统提示只给当前已绑定的协调者；按回合动态渲染，非协调者返回空。
  const promptDisposer = ctx.systemPrompt?.context?.({
    name: 'orchestrator:coordinator-policy',
    order: 130,
    interpolate: false,
    text: (context: PromptContext) => {
      const agentId = context.agent?.id
      if (agentId === undefined || !resolvedCoordinatorIds().includes(agentId)) return ''
      const capability = checkScheduleCapability(coordinatorAgent(context.agent))
      // L1 四段拼接：硬规则 + worktree 策略 + 写域策略（renderCoordinatorPolicy）→ 偏好 → 能力诊断。
      // 偏好放**末尾**：阅读顺序即优先级顺序（低于硬规则），且可单独开关/单测/回滚。
      const preferences = config.preferencesInject === false
        ? ''
        : renderPreferenceBlock(loadPreferences(db), {
          maxChars: config.preferencesMaxChars,
        })
      // roles 传运行时视图：`role_manage` 保存后 L1 角色目录下一回合就能看到新 id（默认无角色时逐字不变）。
      return [renderCoordinatorPolicy({ ...config, roles: effectiveRoles() }), preferences, capability]
        .filter(part => part !== '')
        .join('\n\n')
    },
  })

  // W1 单独注册（order 在 L1 之后一位）：两条 context 各自按 agent id 判定，互不覆盖——
  // 协调者只拿 L1，任务子会话只拿 W1，其它会话（不含任务子会话、也不是协调者）两条都空。
  const workerPromptDisposer = ctx.systemPrompt?.context?.({
    name: 'orchestrator:worker-policy',
    order: 131,
    interpolate: false,
    text: (context: PromptContext) => {
      const agentId = context.agent?.id
      if (agentId === undefined || resolvedCoordinatorIds().includes(agentId)) return ''
      const task = workerTaskOf(agentId)
      if (task === undefined) return ''
      return renderWorkerPolicy({ worktreeState: task.worktree_state, role: roleOfTask(task) })
    },
  })

  let queue!: QueueHandle
  // 启动对账器（S2）：标记「台账在跑、实际没人在跑」的孤儿并汇总上报。
  // 在 notifier 之后创建；agent/created 可能先于赋值触发，所以按可选调用。
  let reconciler!: StartupReconciler
  // 结算上报器：子会话结束/中断时把台账从 running 推到终态（S1）。
  // 队列/派发器后面才创建，这里用惰性引用；事件可能早于赋值，所以都走可选调用。
  // P0-2：写域判定闭包（唯一判定在 write/gate；这里只补 db + 配置档位）。
  // 任务不在台账（非编排会话）→ 放行；只读 / 显式 allowConcurrent → 放行。
  // `directory` 透传（v6 Z5）：非 isolated / 无 target 的 fallback 判定要用「本次真正派发的目录」。
  const writableRootJudge = ({ taskId, directory }: { taskId?: string | null; directory?: string } = {}) =>
    decideDispatchGrant({ db, taskId: typeof taskId === 'string' ? taskId : undefined, directory, mode: config.sameDirGuard })
  // 写域占位的合并/并列视图只留日志（判定本身不依赖日志；失败也不影响占位）。
  setWriteHoldLogger((event: string, fields?: Record<string, unknown>) => logger.log(event, fields))
  // 角色预设通道（阶段 1）：只有本进程**已注册**的角色才给预设 id；其余任务照旧用 worker 预设。
  const rolePresets = createRolePresetRegistry({
    agentPresets: () => serviceAs<RolePresetHost>('agentPresets'),
    onWarn: warnings,
    log: (event, fields) => logger.log(event, fields),
  })
  // 角色预设通道：把生效角色表整表注册成宿主 agent 预设（缺服务 / 坏行只 warn，不阻断加载）。
  await rolePresets.sync(currentRoles())
  /** 宿主 llm 注册表（服务晚于插件加载才就绪，所以惰性取）。 */
  const llmService = (): HostLlmRegistry | undefined => {
    const value = ctx.get?.('llm')
    return value !== null && typeof value === 'object' ? value as HostLlmRegistry : undefined
  }
  const dispatcher = createDispatcher({
    subagents: host.subagents() as SubagentsService,
    getAgent: resolveCoordinator,
    // 0.36.0：派发/投递的 parent 按**任务的协调者**取（名单成员各自派各自的任务）。
    agentById: coordinatorAgentOf,
    provider: config.spawnProvider,
    llm: llmService,
    // 子会话预设（dispatch 里落到启动 spec 的 agentPreset）：默认 worker，调试时可指 orch-debug。
    workerPreset: config.workerPreset,
    // 角色预设（阶段 1）：任务 brief 里的角色在本进程注册过 → 用角色预设；否则 undefined（worker 预设）。
    rolePresetOf: task => {
      const brief = isObject(task) ? task.brief : undefined
      const role = isObject(brief) ? brief.role : undefined
      return rolePresets.presetIdOf(isObject(role) ? role.id : undefined)
    },
    onWarn: warnings,
    // rc.3 子会话沙箱根取父会话 header.cwd：派发后给子会话补注册 target 可写根。
    // 服务惰性取，加载顺序不保证；agents 在 inject 里，sessions/sandboxPolicy 用 ctx.get。
    agents: () => agentsRegistry(),
    sessions: () => serviceAs<DispatchSessionsService>('sessions'),
    sandboxPolicy: () => serviceAs<SandboxPolicyLike>('sandboxPolicy'),
    onSessionCreated: handler => ctx.on?.('session/created', handler),
    // 只读子任务：agent/created 一到就设沙箱，压掉首回合窗口。
    onAgentCreated: handler => ctx.on?.('agent/created', ({ agent } = {}) => handler(agent)),
    goalBridge: goalBridgePort,
    writableRootJudge,
    artifactDirectoryOf: taskId => typeof taskId === 'string' ? getTask(db, taskId)?.artifact_dir : undefined,
    artifactProtectionJudge: ({ taskId, session, target, access }) => {
      let policy: ProtectionPolicy | undefined
      const full = access === 'full' || (typeof taskId === 'string' && getTask(db, taskId)?.access === 'full')
      const sandbox = serviceAs<{ resolve?: (input: { session: unknown; mode: string }) => ProtectionPolicy | undefined }>('sandboxPolicy')
      try { policy = sandbox?.resolve?.({ session, mode: full ? 'danger-full-access' : 'workspace-write' }) } catch { /* fail closed */ }
      return artifactProtection({ store: join(dir, 'artifact-store'), policy, target })
    },
    onEvent: (event: string, fields: Record<string, unknown>) => {
      logger.log(event, fields)
      // W1：派发被接受时先记下「子会话 id → 任务 id」，首回合就能拿到 agent policy（不等台账回写）。
      if (event === 'subagent.spawn.accepted') {
        const sessionId = typeof fields.sessionId === 'string' ? fields.sessionId : ''
        const taskId = typeof fields.taskId === 'string' ? fields.taskId : ''
        if (sessionId !== '' && taskId !== '') workerTasks.set(sessionId, taskId)
      }
      const detail = isObject(fields.detail) ? fields.detail : {}
      if (event === 'subagent.settled') {
        reportSettle({
          taskId: stringOf(fields.taskId),
          sessionId: stringOf(fields.sessionId),
          stopReason: detail.stopReason,
          output: typeof detail.output === 'string' && detail.output !== ''
            ? [{ type: 'text', text: detail.output }]
            : [],
          // B1：派发侧已抽出完整文本（detail.output 只有 240 字摘要，只能给日志）。
          lastMessage: typeof fields.lastMessage === 'string' ? fields.lastMessage : undefined,
          source: 'dispatcher',
        })
      } else if (event === 'subagent.failed') {
        void reportSettle({ taskId: stringOf(fields.taskId), sessionId: stringOf(fields.sessionId), stopReason: 'error', error: detail.error, source: 'dispatcher' })
      }
      // 子会话结算 = 并发槽位释放，唤醒队列补位。
      // 收集完成后由结算器唤醒队列。
    },
  })
  // 通知器（合并窗口 + 多协调者投递路由）：src/wiring/notifier.js。
  const notifier = wireNotifier({
    db, logger, warnings, resolvedCoordinatorIds, resolvedCoordinatorId, coordinatorAgentOf,
  })

  // 2026-11-23：子会话工具失败监听（`tools/result` 观察者）。子会话的权限/沙箱拒绝原本在编排面上是
  // 不可见的（协调者只拿得到 task_report 的 summary），这里把它变成一条日志 + 一条去重通知。
  // 只观察、不改结果；判定顺序与误报边界见 src/child-tool-failure.js 文件头（**不要求 exitCode !== 0**）。
  const toolFailure = createChildToolFailureWatcher({
    logger,
    notifier,
    // 归属：派发被接受时的「子会话 id → 任务」映射 + 台账 session_id 兜底（index.js 上方的 workerTaskOf）。
    taskOfAgent: workerTaskOf,
    // 协调者自己的工具调用（例如 read_workspace 被边界拒绝）不进编排面：与 guard、W1 注入同一条判据。
    // 0.36.0：名单里**每个**成员都要排除（副协调者也是协调者）。
    coordinatorIds: resolvedCoordinatorIds,
    labelFor: watcherLabelOf,
    // 结构化失败只落任务行（最近一次），不改状态/活跃时间；写入异常由 watcher 自己 warn 吞掉。
    recordFailure: (task, hit) => {
      const id = isObject(task) && typeof task.id === 'string' ? task.id : undefined
      if (id !== undefined) setTaskLastFailure(db, id, hit)
    },
    onWarn: warnings,
  })
  const toolFailureDisposer = typeof ctx.on === 'function'
    ? ctx.on('tools/result', (exec, result) => toolFailure.handle(exec, result))
    : undefined

  // 生命周期六件套（队列 / 自动续跑 / 启动对账 / 结算 / 交付超时巡检 / 空闲看门狗）+ 产物交付：src/wiring/lifecycle.js。
  const lifecycle = createLifecycle({
    db, config, logger, warnings, dispatcher, notifier,
    worktreeService, cleanupWorktree, writableRootJudge, goalBridge,
    isChildLive, service: lifecycleService, dir,
  })
  queue = lifecycle.queue
  reconciler = lifecycle.reconciler
  const { deliveredSweeper, watchdog, artifactDelivery, pluginWorkspaceDir } = lifecycle
  function reportSettle(input: ArtifactDeliveryInput) {
    return artifactDelivery.report(input)
  }

  // 平台生命周期事件：续派/冷恢复起的新 activation 不走 dispatch 的 track，只有 subagent/end 能看到。
  // 和派发侧事件重叠到达时，第二次由状态机跳过；自动续跑那条路**不离开 running**，所以同一次续跑的
  // 重复事件（含重复对账）由 auto-resumer 的「在途」判定挡住（不重投、不动状态，见 src/auto-resume.js）。
  const settleDisposer = typeof ctx.on === 'function'
    ? ctx.on('subagent/end', info => {
      if (info?.local !== true || info?.id === undefined) return
      return reportSettle({
        sessionId: String(info.id),
        stopReason: info.stopReason,
        output: info.lastAssistantMessage,
        source: 'lifecycle',
      })
    })
    : undefined

  // 崩溃窗口收敛：状态已落库、但进程在释放持久资源（goal / 检出）之前退出 → 启动时补齐。
  // 放在启动对账之前：对账把 running 标成 orphaned 时自己会收口一次，收敛若排在后面就会把
  // 同一任务的 goal / 检出重复清一遍（探活窗口里两边都会看到「台账仍显示占着」）。
  lifecycle.convergeResources()
  // 启动对账（S2）：running 无活跃子会话 / catalog 查不到 → orphaned，并汇总上报一次；
  // 此时协调者可能还没加载，汇总会保留到 agent/created 再补发。
  await reconciler.reconcile({ coordinatorIds: resolvedCoordinatorIds() })
  // 崩溃窗口补收集：子会话已 task_report done（交付自述落库）但回合末收集/结算没跑完 → 现在补上。
  // 按 `completed` 结算：交付已被子会话声明完成，落「已交付待确认」并把 `pending.summary` 带进台账与通知
  // （按 `error` 结算会落 failed，交付语义整段丢掉）。对账已跳过 `delivery_pending`，不会抢先标 orphaned。
  for (const task of listTasks(db)) {
    if (task.delivery_pending && !isChildLive(task.session_id)) {
      await reportSettle({ taskId: task.id, sessionId: task.session_id, stopReason: 'completed', source: 'startup-recovery' })
    }
  }

  // 看门狗放在启动对账之后：先让 S2 把「进程重启后没人在跑」的 running 标 orphaned，
  // 剩下的 running 才交给看门狗判断是否空闲（避免同一任务既报丢失又报卡住）。
  watchdog.start()
  // 交付确认超时巡检：启动即扫一次，覆盖进程重启期间已经过期的 delivered。
  deliveredSweeper.start()

  // 启动恢复：pending 且没有子会话的任务重新入队；超时的（非排队）已在上面标 failed。
  queue.load()
  if (config.autoResumeQueue) queue.pump()

  // 能力包 service + 面板投影（工具 / 面板路由共用）：src/wiring/packs.js。
  const { packService, packPanel } = createPackWiring({
    packStore, presetRegistry, builtinPackState, capabilityPacksDesktop,
    config, dir, logger, warnings, service: packsService, resolveCoordinator, ctx,
  })

  // 相对产物/项目上下文默认跟主会话目录；主会话重建后 getter 自动取到新目录。
  const coordinatorCwd = (): string => resolveCoordinator()?.session?.header?.cwd ?? join(dir, 'workspace')
  // 角色库写入口 + 写闸门 + 面板/工具读口：src/wiring/roles.js。
  const { persistRoles, roleGuard, effectiveRoles, readRoles, readRolesCatalog, writeRoles } = wireRoles({
    ctx, currentRoles, resolveCoordinator, coordinatorAgentOf, resolvedCoordinatorIds, llmService,
    onRolesSaved: () => rolePresets.sync(effectiveRoles()),
  })
  const toolDisposers = createTools({
    db, dispatcher, queue, notifier, config, coordinatorStatus, logger,
    workspaces: () => serviceAs<WorkspaceService>('workspaceRegistry'),
    defaultCwd: coordinatorCwd,
    // 产物根 / 受控读根固定在插件工作区（不跟协调者 cwd 漂移）：协调者在用户仓库里时，
    // 派任务的 artifacts 与 plan_save/artifact_save 的文档都还落这里，不往用户仓库写。
    artifactCwd: pluginWorkspaceDir,
    sessionQuery: () => serviceAs<SessionQueryService>('sessionQuery'),
    sessions: () => serviceAs<ToolsSessionsService>('sessions'),
    // P1：正文读取器（task_status include=full 冷读宿主会话日志）。
    bodySource,
    workspaceChanges: () => service('workspaceChanges'),
    goalBridge: goalBridgePort,
    // L1：经验文件落在插件唯一写入根下的 lessons/，子会话可 read。
    stateDir: dir,
    // 子会话写项目记忆（2026-11-21）：memory_note 要按「子会话 → 任务」判归属；复用 W1 的同一份解析
    // （spawn 映射 + 台账 session_id），首回合台账还没回写 session_id 时也能认出来。
    taskOfAgent: workerTaskOf,
    // P2-4（D6）：官方 Team 板只读关联（task_create.teamTaskId 的校验与记录）。
    teamBoard,
    // P9：worktree 能力共享同一份服务（recentDays 取配置），终态清理由 index 统一注入。
    worktree: worktreeService,
    cleanupWorktree,
    // 0.32.0：能力包工厂工具（capability_pack）。
    capabilityPacks: packService,
    llm: llmService,
    // 角色库管理（role_manage）+ task_create 查表：都读生效表（待重载时 = 已写入配置的新表，不拿旧表派活）。
    roles: effectiveRoles,
    persistRoles,
    roleGuard,
  }).map(tool => ctx.tools.register(tool))

  // task_report done 所在回合的 workspace/changes 事件在 turn stopping 时才追加：
  // 摘要服务在 append 返回后才登记，推迟到微任务再读取，完成待交付请求。
  const collectArtifactsAfterTurn = (session: SessionLike | null | undefined, event: SessionEventView): void => {
    queueMicrotask(() => {
      const sessionId = session?.id
      const task = findTaskBySession(db, sessionId)
      const seq = typeof event.seq === 'number' ? event.seq : undefined
      const pendingSeq = typeof task?.delivery_pending?.eventSeq === 'number' ? task.delivery_pending.eventSeq : 0
      if (sessionId !== undefined && task?.delivery_pending && seq !== undefined && seq > pendingSeq) {
        void reportSettle({ taskId: task.id, sessionId, eventSeq: seq, stopReason: 'completed', source: 'workspace-changes' })
      }
    })
  }
  const artifactDisposer = ctx.on?.('session/event', (session, event) => {
    if (event?.type === 'workspace/changes') collectArtifactsAfterTurn(session, event)
  })

  // 面板动作 / 工作台 / 客户端路由注册：src/wiring/panel.js。
  const { routeDisposer } = wirePanel({
    ctx, host, db, config, logger, warnings,
    dispatcher, queue, coordinatorStatus, goalBridge, cleanupWorktree,
    teamBoard, bodySource, service,
    resolveCoordinator, resolvedCoordinatorId, resolvedCoordinatorIds,
    dir, pluginWorkspaceDir,
    packPanel, readRoles, writeRoles, readRolesCatalog,
    contextObserver, mainNav, mainSession, ensureDigestFor, onboarding,
    checkScheduleCapability: (agent: unknown) => checkScheduleCapability(coordinatorAgent(agent)),
  })

  // 宿主能力快照：装配完成后记一次，尽量反映真实可用面（服务仍可能晚加载，缺失如实记录、不猜）。
  // 面板诊断行与工具返回后续直接读 host.report()，不另存副本。
  const hostReport = host.report()
  // 0.25.0：压缩能力只读探测（serviceFor/compactNow 存在性 + 能否读到宿主 thresholdRatio）。
  // 只记诊断，不触发任何动作——压缩始终由宿主自己做。
  const compactionProbe = (() => {
    try {
      return probeCompaction({
        agent: resolveCoordinator(),
        agentPresets: serviceAs<AgentPresetsLike>('agentPresets'),
        tokenMeter: serviceAs<TokenMeter>('tokenMeter'),
      })
    } catch { return null }
  })()
  logger.log('host.capabilities', {
    detail: {
      version: hostReport.version.version ?? null,
      versionSource: hostReport.version.source,
      versionStatus: hostReport.version.status,
      available: hostReport.available,
      total: hostReport.total,
      missing: hostReport.missing,
      compaction: compactionProbe,
    },
  })

  ctx.effect?.(() => async () => {
    // 看门狗先停：定时器巡检会在 db.close() 之后继续读台账（卸载期不允许）。
    try { watchdog.stop() } catch { /* 看门狗清理失败不阻断卸载 */ }
    try { deliveredSweeper.stop() } catch { /* 超时巡检清理失败不阻断卸载 */ }
    try { disposeHandoffSink() } catch { /* 交接事件 sink 解绑失败不阻断卸载 */ }
    try { disposeTeamBoardSink() } catch { /* 官方板反写 sink 解绑失败不阻断卸载 */ }
    queue.stop()
    try { stopSnapshots() } catch { /* 快照定时器清理失败不阻断卸载 */ }
    for (const dispose of [...restrictionDisposers, ...toolDisposers, promptDisposer, workerPromptDisposer, guardDisposer, artifactDisposer, settleDisposer, toolFailureDisposer, routeDisposer].reverse()) {
      try { dispose?.() } catch { /* 卸载期单个失败不应阻断其余清理 */ }
    }
    // 卸载期间的收尾也不能变成未处理拒绝（宿主会判 fatal load failure）。
    try { await notifier.flushNow() } catch { /* 通知收尾失败不影响卸载 */ }
    // 能力包预设：热替换/卸载时撤掉本进程注册的行（已开会话按平台语义保旧 revision）。
    for (const pack of builtinPackState) {
      try { await presetRegistry.unregister(pack.definition.id) } catch { /* 卸载期撤销失败不阻断 */ }
    }
    try { await rolePresets.unregisterAll() } catch { /* 卸载期撤销失败不阻断 */ }
    try { db.close() } catch { /* 关闭失败不影响已完成的写入 */ }
  })
}

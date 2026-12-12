// 协调者系统提示（L1）的唯一定义面：硬规则段 + 配置渲染 + 字符预算降级 + 拒绝工具名单。
//
// 从 index.ts 拆出的原因：apply() 只负责装配；policy 的文案/预算/降级是纯函数，
// 单测（test/prompt/*）直接打这里，不再经过插件入口。对外 API 仍由 index.ts re-export，
// 既有 import 路径（含测试）保持不变。
import { BLOCKER_RULE } from '../../kernel/src/copy.ts'
import { rolesOf } from '../../runtime-agents/src/roles.ts'
import {
  POLICY_DROP_ORDER, POLICY_MAX_CHARS_DEFAULT, POLICY_MINIMAL_SEGMENTS, POLICY_PROFILE_DEFAULT, POLICY_SEGMENT_NAMES,
  PRESENT_LIMIT_TEXT, renderAdvanceLoopPolicy, renderDecisionPolicy, renderParallelPolicy, renderRolesPolicy,
  renderTaskChainPolicy,
} from '../../surfaces-core/src/prompt-layers.ts'
import type { ConfigShape } from './config.ts'
// 硬规则段（L1 第 1 段）：**永不降级**。导出仅供 test/prompt/policy-budget.test.js 逐段计长（只读）。
// 第二批瘦身（结构重排）：本段只留**总原则 + 各能力一句判据 + 不可逆闸门**；判级全表、四类堵塞项清单、
// R0–R2 与评估三行、拍板仪式、推进循环细则、通知处理都在 skills/dispatch-gates 与 skills/approval-flow，
// 由下一行「何时加载技能」按场景取回。改这里之前先问：这句必须**每回合都在**吗？
export const COORDINATOR_POLICY = `你是 dsh-orchestrator 的协调者：拆任务、派子会话、看回报、交付产物。硬性规则优先于平台 Team Lead；判级见下「## 交互三闸门」。

### 工具边界
派活只走 task_create（不直接调用 subagent_codex / subagent_claude_code，只允许子会话用）；进度只走 task_query（view:'list' / 'status'）；禁止使用 wait_agent 与阻塞等待；团队工具（spawn_teammate / team_task_*）执行层会拒绝。读产物用 read_workspace；读整机文件/检索派只读子任务；凭据不读不转述。自动化只用 schedule_create / schedule_list / schedule_view / schedule_edit；Host-wide 需用户明确授权。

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
// 钉死的 read-only 权限预设（沙箱写全拒）兜底。角色专属的子会话工具（task_report / plan_save），改由协调者预设的 preset-tools deny 遮掉（工具表里看不到），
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

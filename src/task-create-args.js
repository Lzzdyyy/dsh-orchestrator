// `task_create` 的**入参面**：schema 真源 + 纯归一（互斥/枚举/范围/校验/角色查表/目录/依赖）。
//
// 为什么要单列：这条流水线原先串在 `createTools` 里一个 497 行的 handler 中，新增一个参数要在
// 相距 300+ 行的 5 个位置各写一次（schema / 归一拒绝 / brief 快照 / created 日志 / 回执 note）。
// 现在「只校验」的新参数只需要在本文件加一条 schema + 一条归一，拒绝的审计日志由 handler 统一写。
//
// 纪律（重构，行为保持）：
//   - schema 与全部拒绝文案**逐字**搬自重构前的 tools.js，一个字都没改；
//   - 拒绝的**短路顺序**与重构前逐条一致（plan/readOnly → access → goalRounds → chain → validateBrief →
//     group → checks → checks/只读 → 角色 → Team 板 → target → 目录推断 → checks 需 target → depends）：
//     顺序一变，用户看到的第一条错误就变了，而契约测试抓不到；
//   - 只读、只记日志：不写台账、不 await（目录推断/依赖校验/Team 板只读校验由调用方注入）。
import { normalizeChecks } from './acceptance.js'
import { validateBrief, validateTargetDir } from './brief.js'
import { CHAIN_AUTO_TOOL_DESC, TASK_CHAIN_TOOL_DESC } from './copy.js'
import { CHAIN_AUTO } from './delivered.js'
import { normalizeGoalRounds } from './goal.js'
import { findRole, rolesOf } from './roles.js'
import { INDEX_TITLE } from './workspace-index.js'
import { objectSchema, str, strList } from './tool-kit.js'

/** `task_create` 的 schema 真源（工具描述在 tools.js，因为那不是「参数面」）。 */
export const TASK_CREATE_SCHEMA = objectSchema({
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
  role: str('可选：专家角色 id（配置键 roles 定义；只给职责与默认路由，不是会话角色）'),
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
  readOnly: { type: 'boolean', description: '只读任务：子会话沙箱 read-only（读正常，写文件/写 shell 被拒）；默认 false，只在明确需要时传 true' },
  planFirst: { type: 'boolean', description: '计划模式：先只读探索并交回计划，用户批准后才执行；与 readOnly 互斥；默认 false' },
  access: {
    type: 'string',
    enum: ['full'],
    description: '只接受 "full"（danger-full-access）；只改沙箱，不增加工具、不绕审批；'
      + '不传沿用会话策略；与 readOnly/planFirst 互斥',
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
      + '与 planFirst 互斥。进度看 task_status 的「目标轮次」',
  },
  writeScopes: strList('可选写域（目录/文件路径）；与活跃未隔离任务重叠时按配置 sameDirGuard 拒绝或警告（不是文件锁）'),
  priority: { type: 'number', description: '优先级，-10..10，默认 0；高的先派发' },
  allowConcurrent: { type: 'boolean', description: '显式放行同写域并发；放行后返回会标注风险' },
  worktree: { type: 'boolean', description: '在目标仓库新建 git worktree 隔离执行；不传按 worktreePolicy 兜底（required 自动建）；与 readOnly/planFirst 互斥' },
  worktreeBase: str('隔离基线：分支名或 commit-ish（缺省 "default"=默认分支）；近 N 天有 ≥2 个活跃分支时返回 needsBranchChoice，先问用户'),
  worktreeBranch: str('新建检出的分支名（必填）：`<type>/<slug>`，type 取 feat|fix|docs|refactor|chore|test|perf|build|ci|style|revert，'
    + 'slug 为小写 ASCII kebab（1–40 字符）。缺省/不规范/已存在都直接报错；`worktreeMode:"continue"` 复用不需要'),
  worktreeMode: str('"new"（默认，新建检出）或 "continue"（复用同 group/dependsOn 的已有检出）'),
  worktreeCleanup: str('终态后清理："off"（默认，检出+分支都保留）｜"checkout-only"（只删检出）｜"full"（连分支一起删）'),
})
// 顶层唯一必填：group（模型侧契约；宿主不保证按 required 校验，唯一硬闸是 normalizeTaskCreate 的检查）。
TASK_CREATE_SCHEMA.required = ['group']

// 分组 / 写域 / 优先级：都只做轻量归一，非法值忽略（逐字搬自 tools.js）。
const normalizeGroup = value => {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text.slice(0, 80)
}
const normalizeScopes = value => {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    if (text === '' || out.includes(text)) continue
    out.push(text.slice(0, 200))
    if (out.length >= 20) break
  }
  return out
}
const normalizePriority = value => {
  if (!Number.isFinite(value)) return 0
  return Math.max(-10, Math.min(10, Math.trunc(value)))
}

/** 可读拒绝：`detail` 里的键名与重构前的审计日志逐字一致（handler 只补 callId）。 */
const reject = (reason, text, extra = {}) => ({ ok: false, reason, text, detail: { reason, ...extra } })

/** 互斥类拒绝：handler 要把它抛成工具错误（`TaskCreatePermissionConflict`），不是成功文本。 */
const conflict = (reason, text) => ({ ok: false, conflict: true, reason, text, detail: { reason } })

/**
 * 归一 `task_create` 入参。
 *
 * @param {object} args 模型给的原始入参
 * @param {object} ctx 调用方（tools.js）注入的只读能力
 * @param {object} ctx.config 插件配置（只读 `roles`）
 * @param {(event: string, fields: object) => void} ctx.log 事件日志
 * @param {string|undefined} ctx.agentId 调用方会话 id（进日志）
 * @param {string|undefined} ctx.callId 调用 id（进日志）
 * @param {(text: string) => string} ctx.sanitizeFacing 标题出口清洗（写入前把裸编号换成 tk-）
 * @param {(values: unknown) => {ok: boolean, ids?: string[], error?: string}} ctx.validateDepends db 绑定的依赖校验
 * @param {(input: {title: unknown, goal: unknown}) => {ok: boolean, workspace?: object, candidates?: object[]}} ctx.inferTarget 目录推断
 * @param {() => string|undefined} ctx.defaultDir 主会话默认目录
 * @param {(teamTaskId: string) => {ok: boolean, task?: object, code?: string, reason?: string, note?: string}} ctx.linkTeamTask 官方 Team 板只读校验
 * @returns {{ok: true, draft: object}|{ok: false, conflict?: boolean, reason: string, text: string, detail: object}}
 */
export function normalizeTaskCreate(args, ctx) {
  const { config, log, agentId, callId, sanitizeFacing, validateDepends, inferTarget, defaultDir, linkTeamTask } = ctx
  // 只认显式 true：字符串/偏真值都不算，避免模型顺手传 'true' 把普通任务变只读。
  const readOnly = args.readOnly === true
  // P8：计划模式同样是显式 true；与只读互斥（只读任务永远不切回可写，计划批准后要执行）。
  const planFirst = args.planFirst === true
  if (planFirst && readOnly) {
    return conflict('plan-readonly-conflict', '计划模式（planFirst）与只读（readOnly）互斥。请按用户授权二选一，省略另一个字段。')
  }
  // per-task 访问级别：只接受显式 'full'，空值等价于没传（沿用会话策略）。
  // 其余值（'workspace-write' / 'read-only' / 'true' / 数字…）一律拒绝，不静默降级成默认——
  // 用户以为放开了写权限、实际没放开，比报错危险得多。
  const rawAccess = args.access
  const accessText = typeof rawAccess === 'string' ? rawAccess.trim() : String(rawAccess ?? '').trim()
  const accessProvided = rawAccess !== undefined && rawAccess !== null && accessText !== ''
  if (accessProvided && accessText !== 'full') {
    return reject('access-invalid', `access 只接受 "full"（完整访问：该子会话沙箱 danger-full-access，构建/发版类任务用）；`
      + `不传就沿用当前会话策略、不动沙箱。收到的是 ${JSON.stringify(rawAccess)}。`, { access: accessText })
  }
  const fullAccess = accessText === 'full'
  // 互斥：只读是硬拦写、计划阶段靠只读沙箱兜底，都不可能同时要完整访问。
  if (fullAccess && readOnly) {
    return conflict('access-readonly-conflict', '完整访问（access:"full"）与只读（readOnly）互斥。只读任务须保留 readOnly:true，省略 access。')
  }
  if (fullAccess && planFirst) {
    return conflict('access-plan-conflict', '完整访问（access:"full"）与计划模式（planFirst）互斥。计划任务须保留 planFirst:true，省略 access。')
  }
  // P2-2：续跑轮次预算。只认 0–50 的整数；非法值明确拒绝，不静默降级成 0
  // （「我配了续跑但它没跑」是最难排的一类问题）。
  const goalRounds = normalizeGoalRounds(args.goalRounds)
  if (goalRounds === undefined) {
    return reject('goal-rounds', `goalRounds 只接受 0–50 的整数（0 = 不续跑，也是默认值）：收到的是 ${JSON.stringify(args.goalRounds)}。`,
      { value: args.goalRounds ?? null })
  }
  // 计划模式 + 自动续跑互斥：计划任务每轮都要停下来等批准，续轮会绕过「批准」这道闸门。
  if (goalRounds > 0 && planFirst) {
    return reject('goal-rounds-plan-conflict', '计划模式（planFirst）不接受 goalRounds：计划任务每轮结束都要停下来等批准，自动续轮会绕过批准闸门。'
      + '先 planFirst 探索、批准后用 task_message 续派；或直接派执行任务并配 goalRounds。')
  }
  // 链式自动放行（用户 2026-11-23 拍板的名字 chain:'auto'）：只认显式 'auto'，
  // 其余值明确拒绝、不静默降级成「不自动放行」（用户以为放开了、实际还卡在确认，最难排）。
  const rawChain = args.chain
  const chainText = typeof rawChain === 'string' ? rawChain.trim() : String(rawChain ?? '').trim()
  const chainAuto = chainText === CHAIN_AUTO
  if (chainText !== '' && !chainAuto) {
    return reject('chain-invalid', `chain 只接受 "${CHAIN_AUTO}"（链式自动放行：交付时若仍有下游在等就自动确认完成）；`
      + `不传就完全不自动放行。收到的是 ${JSON.stringify(rawChain)}。`, { value: rawChain ?? null })
  }
  log('task.create.requested', { agentId, detail: { title: args.title, goal: args.goal, readOnly, planFirst, access: fullAccess ? 'full' : null, goalRounds, chain: chainAuto ? CHAIN_AUTO : null, callId } })
  const errors = validateBrief(args)
  if (errors.length > 0) {
    return reject('validation', `任务描述不完整：${errors.join('；')}。补齐后再派。`, { message: errors.join('；') })
  }
  // group 必填，且**不兜底**：历史任务可以没有组（展示兼容），新任务必须明确归组——自动编一个
  // 「未命名组」等于替协调者判断需求边界，比报错更糟。拒绝是回执文本（不是异常），可当回合补参重试。
  const groupText = typeof args.group === 'string' ? args.group.trim() : ''
  if (groupText === '') {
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
  const checks = normalizedChecks.checks
  // 只读任务语义是「这个子会话不写」，而检查是**宿主进程**执行（不是子会话沙箱），
  // 没法保证命令只读——两者放在一起等于给只读任务开一条写后门。要么别只读，要么别配检查。
  if (readOnly && checks.length > 0) {
    return reject('checks-readonly-conflict', '只读任务不接受 checks：验收命令在插件宿主进程里执行（不是子会话沙箱），无法保证「只读」。'
      + '要跑测试/构建就别传 readOnly:true；真要只读核对，把结论写进 acceptance 由人看。')
  }
  // 专家角色（R6）：只查表 + 快照，不做路由/授权校验——唯一校验点仍是派发期 dispatch.validateWorker。
  // 角色拼错（或被删）在创建期就拒建：建一条注定 failed 的任务只是把错误推给子会话。
  const roleId = typeof args.role === 'string' ? args.role.trim() : ''
  let roleEntry
  if (roleId !== '') {
    roleEntry = findRole(config, roleId)
    if (roleEntry === undefined) {
      const roles = rolesOf(config)
      return reject('role-unknown', roles.length === 0
        ? `未知专家角色 "${roleId}"：当前配置「roles」里还没有配置任何角色。`
        : `未知专家角色 "${roleId}"：当前配置「roles」里没有它；可用：${roles.map(entry => entry.id).join('、')}。`, { role: roleId })
    }
  }
  // P2-4（D6）：可选关联官方 Team 板任务。**只读**校验（任务存在 + 当前 revision），不 claim、不改官方任务；
  // 关联只写进我们自己的台账（team_task_id / team_task_revision），确认交付时才按 CAS 反写 complete。
  // 官方不可用/未开启时明确拒绝，不静默忽略参数（用户以为关联上了、结果什么都没发生最糟）。
  const teamTaskIdText = typeof args.teamTaskId === 'string' ? args.teamTaskId.trim() : ''
  let teamTask = null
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
  let effectiveTarget = targetText === '' ? (args.title === INDEX_TITLE ? defaultDir() : undefined) : targetText
  let inferred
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
      readOnly, planFirst, fullAccess, goalRounds, chainAuto, checks, roleEntry,
      teamTask, teamTaskNote, effectiveTarget, guardTarget, inferred,
      title, goal, depends, groupId, writeScopes, priority,
    },
  }
}

// task_detail（T1）：子会话读任务创建详情。
//
// 只读：字段全部来自台账任务行（brief JSON 是创建时快照 + 台账列），这里不写库、不改消息、
// 不碰任务状态；经验文件只 stat 存在性，不读正文（子会话自己有 read 工具，读全文由它决定）。
import { statSync } from 'node:fs'
import { statusLabel } from '../state.ts'
import { PLAN_FIRST_DETAIL, UNAPPROVED_PLAN_STATES, isPlanTask, planStateOf, PLAN_STATE_LABEL } from '../plan-mode.ts'
import { ACCESS_FULL, PLAN_PHASE_HINT } from '../copy.ts'
import { acceptanceDetailBlock, checksOf } from '../acceptance.ts'
import { worktreeDetailLines, worktreeHasCap } from '../worktree/request.ts'
import { text } from '../util.ts'
import { failureRecordLines } from '../failure-record.ts'
import type { ArtifactStage, BriefSnapshot } from '../ledger/tasks.ts'

/** 详情渲染只需要任务行的这些字段（测试夹具可以只给一部分）。 */
export interface TaskDetailInput {
  id?: string | null
  title?: string | null
  goal?: string | null
  status: string
  ref?: string | null
  brief?: BriefSnapshot | null
  read_only?: boolean | null
  plan_first?: boolean | null
  plan_state?: string | null
  access?: string | null
  target_dir?: string | null
  worktree_state?: string | null
  team_task_id?: string | null
  group_id?: string | null
  priority?: number | null
  write_scopes?: unknown
  artifacts?: unknown
  depends_on?: unknown
  last_failure?: unknown
  artifact_dir?: string | null
  artifact_store_dir?: string | null
  delivery_pending?: unknown
  artifact_stage?: ArtifactStage | null
}

/** 创建期检索到的记忆（指针或内联块）。 */
export interface DetailExperience {
  path?: unknown
  count?: unknown
  inline?: unknown
}

/** 产物条目（只消费 path/label，存在性现算）。 */
export interface DetailArtifact {
  path?: unknown
  label?: unknown
}

export interface TaskDetailOptions {
  dependencies?: string
  experience?: DetailExperience | null
  artifacts?: readonly DetailArtifact[]
  preferences?: string
}

const single = (value: unknown): string => text(value).replace(/[\r\n]+/g, ' ')
const list = (value: unknown): string[] => Array.isArray(value) ? value.map(text).filter(Boolean) : []

const WRITE_HINT = '所有产出只写到该目录内，不要写到父会话目录或其他绝对路径；完成后汇报时把文件路径落到该目录下。'
const READ_ONLY_HINT = '只读任务：读与回报正常，但不要写文件、不要执行写操作的 shell；产物把路径写进回报正文（或给绝对路径），不要尝试创建文件。'
// 完整访问（access:'full'）：沙箱不再限制写入，但任务边界还在——风险文案必须写清楚，别让它以为「哪都能改」。
// 文案本身在 src/copy.ts（brief / 工具回执 / 状态行同一句），这里只引用。
const FULL_ACCESS_HINT = ACCESS_FULL.workerHint
// 完成动作 / 交付口径**不在这里**（t-4f7ce108）：它们迁到 W1 任务执行者 policy（每回合注入一次），
// 本层只给任务自己的东西（目标/验收/约束/目录与权限/隔离说明），同一句不在两层各写一份。

const fileExists = (value: unknown): boolean => {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    return statSync(value).isFile()
  } catch {
    return false
  }
}

// 产物可以是目录（产物收集允许目录条目），存在性判定与台账 normalizeArtifacts 同口径。
const artifactExists = (value: unknown): boolean => {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    const stats = statSync(value)
    return stats.isFile() || stats.isDirectory()
  } catch {
    return false
  }
}

const artifactLine = (item: DetailArtifact): string => {
  const path = text(item?.path)
  if (path === '') return ''
  const label = text(item?.label)
  return `- ${path}${label === '' ? '' : `（${label}）`}${artifactExists(path) ? '' : '（已缺失）'}`
}

const experienceText = (experience: DetailExperience | null | undefined): string => {
  if (experience === null || experience === undefined || typeof experience !== 'object') return ''
  const path = text(experience.path)
  if (path !== '') {
    const count = Number.isFinite(experience.count) ? `（${experience.count} 条）` : ''
    // 指针模式：完整经验在记忆文件里，子会话按需 read；文件被清理时明确说出来，别让它以为没经验。
    // 末句是「主动读」的出口（子会话的 context 只读可用，引导主句在 worker 预设 persona）：
    // 指针只给这一次任务命中的经验，想再多查历史/项目背景得自己调 context。
    return `【经验文件】${path}${count}｜${fileExists(path) ? '可 read 全文' : '文件已丢失'}；更多历史与项目背景用 context({ mode: 'history' | 'project' })`
  }
  // 降级模式：记忆文件写不出来时 brief 里存的是内联块，这里原样给出（不丢经验，也不进提示词）。
  const inline = text(experience.inline)
  return inline
}

/**
 * 渲染 task_detail 的只读文本。
 *
 * dependencies 直接传 `deps.upstreamBrief` 的渲染结果：前置状态/摘要按**当前**台账现读，
 * 而不是创建时快照（依赖可能在创建后才完成）。经验/产物用创建时台账里的快照。
 * preferences 传 `preferences.renderTaskPreferenceBlock(loadTaskPreferences(...))` 的整段：
 * 无偏好时是空串——本层不拼标题，也不留空行（段的存在与否由上层决定）。
 */
export function renderTaskDetail(
  task: TaskDetailInput = {} as TaskDetailInput,
  { dependencies = '', experience, artifacts = [], preferences = '' }: TaskDetailOptions = {},
): string {
  const brief: BriefSnapshot = task.brief ?? {}
  // P9：隔离任务的「工作目录」是检出目录（派发时 target_dir 已换算成「检出 + 原 target 偏移」），
  // brief.target 仍是用户原始目录，所以这里优先用 target_dir，否则子会话会去写用户工作树。
  // 「工作目录用检出目录」的状态只有检出真的还在的两个（`liveCheckout` 能力）。
  const checkoutTarget = worktreeHasCap(task.worktree_state, 'liveCheckout')
    ? text(task.target_dir)
    : ''
  // F：没有显式 target 的任务按「继承协调者 cwd」归一（`brief.inheritedTarget`，task_create 写入）——
  // 详情要如实说清工作目录从哪来，否则子会话会以为「没指定 = 随便写」。
  const inheritedTarget = text(brief.inheritedTarget)
  const explicitTarget = text(brief.target ?? task.target_dir)
  const target = checkoutTarget !== '' ? checkoutTarget : (explicitTarget !== '' ? explicitTarget : inheritedTarget)
  const targetInherited = checkoutTarget === '' && explicitTarget === '' && inheritedTarget !== ''
  const readOnly = brief.readOnly === true || task.read_only === true
  const planTask = isPlanTask(task)
  const planState: keyof typeof PLAN_STATE_LABEL = planStateOf(task)
  // 计划阶段（批准前的三态：planning / waiting_user / revising）运行期是「仓库只读 + 临时目录可写」
  // （沙箱 workspace-write，但 target 可写根不注册）。权限文案必须如实，否则子会话会以为自己能写仓库；
  // 只有显式 approve 之后才可写。`read_only` 任务是另一档（连临时文件都写不了），两档不能合并。
  const planning = planTask && UNAPPROVED_PLAN_STATES.includes(planState)
  const planPhase = planning && !readOnly
  // per-task 完整访问：只读/计划阶段永远压过它（运行期事实优先），台账与 brief 任一处标了 full 都算。
  const fullAccess = !readOnly && !planPhase && (brief.access === 'full' || task.access === 'full')
  // 版本 B《ID 出口网关》+ R1（人类友好展示）：首行是**任务名 + 引用**合一行——
  // `任务：名称（tk-xxxxxx）`。子会话第一次就同时拿到「怎么称呼它」与「怎么调工具」，
  // 给用户的回复里自然会用名称；台账内部编号（t-xxxx）仍然一个字都不出现。
  const title = single(brief.title ?? task.title)
  const ref = text(task.ref)
  // 阶段 2：原子字段 + 两个推导事实的投影。存量任务（brief 无新键）按台账三列与计划状态现算，口径与创建期一致。
  const sandbox = text(brief.sandbox) !== '' ? text(brief.sandbox) : (readOnly ? 'readonly' : (brief.access === 'full' || task.access === 'full' ? 'full' : 'write'))
  const gate = text(brief.gate) !== '' ? text(brief.gate) : (planTask ? 'plan' : 'none')
  const rootsGranted = sandbox !== 'readonly' && !(gate === 'plan' && planning)
  const writableRoot = rootsGranted ? 'target' : 'none'
  const artifactDir = rootsGranted ? 'staging' : 'none'
  const modeSource = text(brief.modeSource)
  const lines = [
    `任务：${title === '' ? '（未命名）' : title}（${ref === '' ? '引用未生成' : ref}）`,
    `状态：${statusLabel(task.status)}${readOnly ? '｜只读' : (fullAccess ? '｜完整访问' : '')}`,
    `目标：${text(brief.goal ?? task.goal)}`,
    `执行模式：sandbox=${sandbox}｜gate=${gate}｜可写根=${writableRoot}｜产物目录=${artifactDir}${modeSource === '' ? '' : `｜来源=${modeSource}`}`,
  ]
  // 子会话自己的上次工具失败：只读快照，避免它把同一条被拒命令再试一遍。
  if (task.last_failure !== null && task.last_failure !== undefined) {
    lines.push(...failureRecordLines(task.last_failure))
  }
  if (task.artifact_dir) lines.push(`产物目录：${task.artifact_dir}（不是工作目录；阶段文档用 artifact_save，计划用 plan_save）`)
  if (task.artifact_store_dir) lines.push(`产物真源：${task.artifact_store_dir}（宿主私有存储；主会话目录仅暂存与引用）`)
  if (task.delivery_pending) lines.push('交付：等待回合结束后的产物收集，不能继续修改')
  if (task.artifact_stage) lines.push(`产物收集：${task.artifact_stage.mode}｜${task.artifact_stage.complete ? '已保存捕获范围' : '不完整'}${task.artifact_stage.git?.unarchived ? '｜Git 有未归档内容' : ''}`)
  // 工作目录最多出现一个：就是 target_dir；写提示紧跟其后（与旧 brief 同口径）。
  if (target !== '') {
    lines.push(`工作目录：${target}${targetInherited ? '（继承协调者 cwd：任务没有显式 target）' : ''}`)
    lines.push(`权限：${readOnly ? '只读' : (planPhase ? '仓库只读（临时目录可写）' : '可写')}`)
    if (fullAccess) lines.push(`访问级别：${ACCESS_FULL.label}`)
    lines.push(readOnly ? READ_ONLY_HINT : (planPhase ? PLAN_PHASE_HINT : (fullAccess ? FULL_ACCESS_HINT : WRITE_HINT)))
  } else if (readOnly) {
    lines.push('权限：只读')
    lines.push(READ_ONLY_HINT)
  } else if (planPhase) {
    lines.push('权限：仓库只读（临时目录可写）')
    lines.push(PLAN_PHASE_HINT)
  } else if (fullAccess) {
    lines.push(`访问级别：${ACCESS_FULL.label}`)
    lines.push(FULL_ACCESS_HINT)
  }
  // P8：计划任务在详情里说明「只读是预期、出口是 task_report blocked」，并给出当前编排视图。
  if (planTask) {
    lines.push(`计划状态：${PLAN_STATE_LABEL[planState] ?? planState}`)
    lines.push(PLAN_FIRST_DETAIL)
  }
  // P9：隔离任务说明「在哪个检出/分支、产物不在用户工作树、合并由用户决定」。
  const worktreeLines = worktreeDetailLines(task)
  if (worktreeLines.length > 0) lines.push(...worktreeLines)
  // P2-4（D6）：关联了官方 Team 板任务时如实告诉子会话「它只是只读关联」——
  // 子会话不该去 claim/complete 官方任务（确认反写是协调者的动作，走 CAS）。
  if (typeof task.team_task_id === 'string' && task.team_task_id !== '') {
    lines.push(`官方 Team 任务：${task.team_task_id}（只读关联；不要操作官方任务板，确认交付时由协调者按 CAS 反写）`)
  }
  if (Array.isArray(brief.workspaceIndexEntries)) {
    lines.push(`【工作区名单】仅扫描这些DSH已登记目录，不全盘递归搜git：\n${JSON.stringify(brief.workspaceIndexEntries)}`)
    lines.push(`【只读索引脚本】${brief.workspaceIndexScript}\n用 node 脚本路径 + 上述名单JSON作为一个参数执行（正确引用，勿拼shell）；stdout即完整JSON。只读，不fetch/pull、不写文件，单项失败继续，remote去凭证。用 task_report({status:'done',workspace_index:完整JSON字符串,summary:'索引已扫描'}) 回报；宿主验证名单并存settings快照。采样非实时、歧义列候选。`)
  }
  const acceptance = list(brief.acceptance)
  if (acceptance.length > 0) lines.push(`【验收标准】\n${acceptance.map(item => `- ${single(item)}`).join('\n')}`)
  // P2-1 A1：机器可判定验收——子会话一开始就知道「交付前会被跑什么」，不必等被拒一次才补。
  const checksBlock = acceptanceDetailBlock(checksOf(task))
  if (checksBlock !== '') lines.push(checksBlock)
  const constraints = list(brief.constraints)
  if (constraints.length > 0) lines.push(`【约束】${constraints.map(item => `- ${single(item)}`).join('；')}`)
  // 偏好（派发时快照，决策与预算在 src/preferences.js）：与约束同处一段，都是「怎么干」的行为口径。
  const preferencesBlock = text(preferences)
  if (preferencesBlock !== '') lines.push(preferencesBlock)
  const refs = list(brief.refs)
  if (refs.length > 0) lines.push(`【背景资料】${refs.map(item => `- ${single(item)}`).join('；')}`)
  const verbatim = text(brief.user_verbatim)
  if (verbatim !== '') lines.push(`【用户原话】\n${verbatim.split(/\r?\n/).map(line => `> ${line.trim()}`).join('\n')}`)
  // 编排字段只在非默认时出现，避免每份详情都是噪音。
  const placement = [
    task.group_id ? `分组 ${task.group_id}` : '',
    Number.isFinite(task.priority) && task.priority !== 0 ? `优先级 ${task.priority}` : '',
    Array.isArray(task.write_scopes) && task.write_scopes.length > 0 ? `写域 ${task.write_scopes.join('、')}` : '',
  ].filter(Boolean)
  if (placement.length > 0) lines.push(`编排：${placement.join('｜')}`)
  if (text(dependencies) !== '') lines.push(dependencies)
  const experienceBlock = experienceText(experience)
  if (experienceBlock !== '') lines.push(experienceBlock)
  const artifactLines = (Array.isArray(artifacts) ? artifacts : []).map(artifactLine).filter(Boolean)
  if (artifactLines.length > 0) lines.push(`【已有产物】\n${artifactLines.join('\n')}`)
  return lines.join('\n')
}

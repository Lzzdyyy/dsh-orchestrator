// `task_create` 的对外文本：brief 快照（子会话读的）与回执（协调者/用户读的）。
//
// 为什么要单列：回执由**两份顺序不同**的 note 列表拼出来（`waiting_dep` 一份、已派发一份），
// 新增一条提示要改两处、漏一处就是两种回执不一致。这里收成一张带 stage 的有序表：
//   - `NOTE_TEXT` 是「每条提示怎么算」（大部分从 draft 就能算出来）；
//   - `NOTE_ORDER` 是两种阶段各自的**逐位顺序**（两份顺序确实不同：`dependency` 在等待回执里排第一、
//     在已派发回执里排最后；`conflict` 在等待回执里在 worktree 之前、在已派发回执里在之后）。
// 新增一条**能从 draft 算出来**的提示 = 在 `NOTE_TEXT` 加一行 + 在需要的阶段顺序里加一处；
// 需要台账/判定结果的（dependency / conflict / worktree / invalidHint）由调用方算好放 `notes`。
//
// 纪律：所有句子逐字搬自重构前的 tools.js 与 copy.ts（文案是契约，schema/回执快照测试会拦任何一字之差）。
import { fileURLToPath } from 'node:url'
import { specOf } from '../../../runtime-core/src/acceptance.ts'
import { packageRootUrl } from '../../../kernel/src/package-root.ts'
import { ACCESS_FULL, TASK_CHAIN_WAITING_NOTE, planCreateReceipt } from '../../../kernel/src/copy.ts'
import { assertNever } from '../../../kernel/src/result.ts'
import type { BriefSnapshot } from '../../../runtime-core/src/ledger/tasks.ts'
import type { TaskCreateDraft } from './create-args.ts'

export interface BriefOfInput {
  /** 模型给的原始入参（未命中 schema 的键也原样进快照）。 */
  args: Record<string, unknown>
  /** `normalizeTaskCreate` 的 draft。 */
  draft: TaskCreateDraft
  /** 创建期检索到的记忆（指针或内联块）。 */
  experience?: unknown
  /** 只读索引任务的工作区名单。 */
  workspaceIndexEntries?: unknown
}
/**
 * 任务 brief 快照（台账 `brief_json` 的原文来源；子会话只能读到它，不能改它）。
 */
export function briefOf({ args, draft, experience, workspaceIndexEntries }: BriefOfInput): BriefSnapshot {
  // JSON.stringify 会丢掉 undefined，无 target 时 brief 与旧版一致；执行模式五项恒有值，经验/验收才写入标记。
  return {
    // worker 原样进快照：形状/授权/路由的唯一校验点是派发期（dispatch.validateWorker），
    // 创建期不再预校验一遍（同一份数据验两次只换来一个更早的错误提示）。
    ...args,
    // 专家角色快照（R6）：配置后来改删不影响存量任务；显式 worker 永远覆盖角色的默认路由。
    role: draft.roleEntry,
    // 清洗后的标题：brief_json 是 task_detail 的原文来源，不能让裸编号从这里回流出用户面。
    title: draft.title,
    // 存规范化后的 spec（command 仍是 argv 数组 + 毫秒超时），不存原始入参：快照要稳定可重放。
    checks: draft.checks.length > 0 ? specOf(draft.checks) : undefined,
    // dependsOn 归一成台账 id（入参可以是 tk- 引用；brief 里存的是可执行的 id 口径）。
    ...(draft.depends.ids.length === 0 ? {} : { dependsOn: draft.depends.ids }),
    target: draft.effectiveTarget,
    // F：无 target 的任务在 brief 快照里记「继承协调者 cwd」——写域判定与 task_detail 都按它归一。
    ...(draft.effectiveTarget === undefined && typeof draft.guardTarget === 'string' && draft.guardTarget.trim() !== ''
      ? { inheritedTarget: draft.guardTarget }
      : {}),
    // 阶段 2：权限参数面换成两个原子字段 + 两个推导事实 + 来源（子会话与判据都读这份快照）。
    sandbox: draft.sandbox,
    gate: draft.gate,
    writableRoot: draft.writableRoot,
    artifactDir: draft.artifactDir,
    modeSource: draft.modeSource,
    ...(experience === undefined ? {} : { experience }),
    workspaceIndexEntries,
    // 安装态执行的是编译后的入口：npm 包位于 node_modules 下，Node 不允许对 node_modules 里的 .ts 做类型擦除。
    // 源码树/link 安装仍保留 `scripts/workspace-index.ts`（旧 brief 的绝对路径）一个发布周期。
    workspaceIndexScript: workspaceIndexEntries === undefined ? undefined : fileURLToPath(new URL('lib/scripts/workspace-index.js', packageRootUrl())),
  }
}

/** 调用方算好的四条 note（依赖/冲突/检出/失效提示）。 */
export interface ReceiptNotes {
  dependency?: string | readonly string[]; conflict?: string | readonly string[]; worktree?: readonly string[]; invalidHint?: string | readonly string[]
}

interface NoteInput { draft: TaskCreateDraft; notes: ReceiptNotes }

/**
 * 回执的一条 note（判别联合）：载荷各异，渲染由 `renderNote` 穷尽匹配。
 * `lines` 承载调用方算好的整段（依赖/冲突/检出，三者的载荷形状相同，只是出现位置不同）。
 */
type ReceiptNote =
  | { kind: 'lines'; lines: readonly string[] }
  | { kind: 'waitingHint' }
  | { kind: 'checks'; count: number }
  | { kind: 'goalRounds'; rounds: number }
  | { kind: 'teamTask'; text: string }
  | { kind: 'access' }
  | { kind: 'inferred'; path: string }
  | { kind: 'plan'; title: string }

/** 调用方算好的整段：字符串或行数组都给，空串/空数组即不出现（与原口径「空 = 不留尾巴」一致）。 */
const linesNote = (value: string | readonly string[] | undefined): ReceiptNote | null => {
  if (value === undefined) return null
  if (typeof value === 'string') return value === '' ? null : { kind: 'lines', lines: [value] }
  return value.length === 0 ? null : { kind: 'lines', lines: value }
}

/** 两个阶段各自的 note 序列（**逐位保真**：成员相同、顺序不同——`dependency` 在等待回执里排第一、
 * 在已派发回执里排最后；`conflict` 在等待回执里在 worktree 之前、在已派发回执里在之后）。
 */
const notesOf = (stage: 'waiting' | 'dispatched', { draft, notes }: NoteInput): ReceiptNote[] => {
  const checks: ReceiptNote | null = draft.checks.length === 0 ? null : { kind: 'checks', count: draft.checks.length }
  const rounds: ReceiptNote | null = draft.goalRounds > 0 ? { kind: 'goalRounds', rounds: draft.goalRounds } : null
  const team: ReceiptNote | null = draft.teamTaskNote === '' ? null : { kind: 'teamTask', text: draft.teamTaskNote }
  const access: ReceiptNote | null = draft.fullAccess ? { kind: 'access' } : null
  const ordered: Array<ReceiptNote | null> = stage === 'waiting'
    ? [linesNote(notes.dependency), { kind: 'waitingHint' }, checks, rounds, team, access, linesNote(notes.conflict), linesNote(notes.worktree)]
    : [linesNote(notes.invalidHint), draft.inferred === undefined ? null : { kind: 'inferred', path: draft.inferred.path ?? '' },
      draft.planFirst ? { kind: 'plan', title: draft.title } : null, checks, rounds, team, access,
      linesNote(notes.worktree), linesNote(notes.conflict), linesNote(notes.dependency)]
  return ordered.filter((note): note is ReceiptNote => note !== null)
}

/** 一条 note 的文本（空数组表示不出现）。 */
function renderNote(note: ReceiptNote): readonly string[] {
  switch (note.kind) {
    case 'lines': return note.lines
    case 'waitingHint': return [TASK_CHAIN_WAITING_NOTE]
    case 'checks': return [`验收：已配置 ${note.count} 条可执行检查（交付前在任务目录自动执行；未通过则拒绝交付、任务保持进行中）。`]
    // P2-2：续跑是显式开的——回执写清楚「轮次由宿主 driver 驱动」，别让人以为插件在自己续。
    case 'goalRounds': return [`续跑：goalRounds=${note.rounds}（平台 goal 保持 armed，由宿主 goal 轮次驱动；进度看 task_status 的「目标轮次」）。`]
    case 'teamTask': return [note.text]
    // 完整访问在返回里明说：用户/协调者要能一眼看出这次子会话不在沙箱里跑。
    case 'access': return [ACCESS_FULL.createNote]
    case 'inferred': return [`（目标目录按工作区推断：${note.path}）`]
    case 'plan': return [planCreateReceipt(note.title)]
    default: return assertNever(note)
  }
}

export interface ReceiptOfInput {
  stage: 'waiting' | 'dispatched'
  draft: TaskCreateDraft
  notes?: ReceiptNotes
}

/**
 * 回执的 note 段（不含首句；空串表示没有任何 note，调用方据此不留尾巴）。
 */
export function receiptOf({ stage, draft, notes = {} }: ReceiptOfInput): string {
  return notesOf(stage, { draft, notes }).flatMap(renderNote).join('\n')
}

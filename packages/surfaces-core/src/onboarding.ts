// 仅新建主会话启动一次；老会话没有 pending 标记，不因升级补欢迎。
//
// L4 职责边界（审计 §2.7 / §5.4 的 S4 瘦身）：**只做开场**——说明这是初始化请求、一句自我介绍、
// 派一次「工作区与仓库索引」只读任务。能力边界（只协调不写文件 / 原生 read 的用法 /
// read_workspace 边界 / 默认 worker 无自动化 / full 只改单任务沙箱）**一条都不在这里重复**：
//   - 那些规则在 L1 协调者 policy 里，**每回合重渲染**；
//   - onboarding 是一次性 user message，会被 compaction 压缩掉，轮换时还会被 main-session 直接标 sent 跳过；
//   - 两处都写 → 每次改 policy 都要同步改这里（已经漂移过：1dc6bd4 同时改了这两处 + README + LIMITATIONS 共 4 处）。
// 归层判据见 `src/prompt-layers.ts` 的 PROMPT_LAYERS 表（L4 的 `forbids` 就是本节删掉的那 6 条）。
import type { DatabaseSync } from 'node:sqlite'
import { getSetting, setSetting, rebindSetting } from '../../runtime-core/src/ledger.ts'
import { injectNotification } from '../../kernel/src/inject.ts'

/** 首次介绍的 CAS 标记键。 */
export const onboardingKey = (id: string): string => `main_onboarding:${id}`

export const ONBOARDING_PROMPT = `这是新主会话首次打开的初始化请求，不是用户手写项目指令。
先向用户简短介绍你的角色（一句话即可：拆任务、派子会话、看回报、交付与追问；具体规则见你的系统提示词，不用复述）。
介绍后立即调用 task_create({title:'工作区与仓库索引',goal:'只读扫描DSH已登记的全部工作区，持久化标题→路径→git仓库映射供后续需求定位',group:'工作区索引',role:'research',sandbox:'readonly',worktree:false,acceptance:['逐项回报title/path、git与否、repoRoot、branch、origin、HEAD和worktree commonDir；含采样时间，非实时状态','非仓库/不存在/无权限单项记录，不中断；remote脱敏，不fetch/pull，不写文件','用task_report.workspace_index回报完整JSON，持久化后可由context({mode:'project'})查询']})。
插件会在task_query({view:'detail'})附创建时workspaceRegistry名单及只读扫描脚本，不需你直接扫描，也不要给full。任务失败可见：报告原因后停止盲重试，用户要重试用task_message({action:'retry'})；后续映射有歧义列候选，不猜路径。`

/** 开场结果：`skipped` = 已发过或 CAS 未抢到；失败给可读 `error`。 */
export type OnboardingStartResult =
  | { ok: true; phase: 'sent' }
  | { ok: true; phase: 'skipped' }
  | { ok: false; error: string }

/** 装配依赖（会话解析 / 预设恢复由 index 注入）。 */
export interface OnboardingDeps {
  db: DatabaseSync
  resolveAgent: (id: string) => unknown
  ensurePreset: (agent: unknown) => unknown
  warn?: (message: string) => void
}

export function createOnboarding({ db, resolveAgent, ensurePreset, warn = () => {} }: OnboardingDeps): {
  start: (id: string) => Promise<OnboardingStartResult>
} {
  const start = async (id: string): Promise<OnboardingStartResult> => {
    const key = onboardingKey(id)
    if (getSetting(db, key) !== 'pending') return { ok: true, phase: 'skipped' }
    const agent = resolveAgent(id)
    if (agent === undefined) return { ok: false, error: '首次介绍待启动：主会话尚未加载，重新打开后重试' }
    try {
      if (await ensurePreset(agent) !== true) {
        return { ok: false, error: '首次介绍待启动：协调者预设恢复未成功，修正后重新打开重试' }
      }
    } catch {
      return { ok: false, error: '首次介绍待启动：协调者预设恢复失败，修正后重新打开重试' }
    }
    // await 后重新CAS，重复入口只投递一次；失败保留pending，不以默认预设开启首轮。
    if (!rebindSetting(db, key, 'pending', 'sending')) return { ok: true, phase: 'skipped' }
    try {
      injectNotification(agent, { text: ONBOARDING_PROMPT })
      setSetting(db, key, 'sent')
      return { ok: true, phase: 'sent' }
    } catch {
      setSetting(db, key, 'pending')
      const error = '首次介绍投递失败：重新打开主会话可重试；没有派发扫描任务'
      warn(error)
      return { ok: false, error }
    }
  }
  return { start }
}

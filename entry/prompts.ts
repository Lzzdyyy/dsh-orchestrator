// 系统提示装配：协调者拿 L1（硬规则 + worktree/写域策略 + 偏好 + 能力诊断），任务子会话拿 W1。
// 两条 context 各自按 agent id 判定归属，互不覆盖；其它会话两条都空。
import type { DatabaseSync } from 'node:sqlite'
import { loadPreferences, renderPreferenceBlock } from '../packages/runtime-agents/src/preferences.ts'
import { roleOfTask } from '../packages/runtime-agents/src/roles.ts'
import { renderCoordinatorPolicy } from '../packages/surfaces-host/src/coordinator-policy.ts'
import { renderWorkerPolicy } from '../packages/surfaces-core/src/prompt-layers.ts'
import type { RoleRow } from '../packages/runtime-agents/src/builtin-roles.ts'
import type { Task } from '../packages/runtime-core/src/ledger/tasks.ts'
import type { ConfigShape } from '../packages/surfaces-host/src/config.ts'
import type { CoordinatorAgent, OrchestratorPluginContext, PromptContext } from './context.ts'

export interface PromptWiringInput {
  systemPrompt: OrchestratorPluginContext['systemPrompt']
  db: DatabaseSync
  config: ConfigShape
  coordinatorIds: () => string[]
  agentOf: (value: unknown) => CoordinatorAgent | undefined
  checkCapability: (agent: CoordinatorAgent | undefined) => string
  roles: () => readonly RoleRow[]
  taskOf: (agentId: string) => Task | undefined
}

export function wirePrompts({
  systemPrompt, db, config, coordinatorIds, agentOf, checkCapability, roles: effectiveRoles, taskOf,
}: PromptWiringInput): { promptDisposer?: () => void; workerPromptDisposer?: () => void } {
  // 系统提示只给当前已绑定的协调者；按回合动态渲染，非协调者返回空。
  const promptDisposer = systemPrompt?.context?.({
    name: 'orchestrator:coordinator-policy',
    order: 130,
    interpolate: false,
    text: (context: PromptContext) => {
      const agentId = context.agent?.id
      if (agentId === undefined || !coordinatorIds().includes(agentId)) return ''
      const capability = checkCapability(agentOf(context.agent))
      // L1 四段拼接：硬规则 + worktree 策略 + 写域策略（renderCoordinatorPolicy）→ 偏好 → 能力诊断。
      // 偏好放**末尾**：阅读顺序即优先级顺序（低于硬规则），且可单独开关/单测/回滚。
      const preferences = config.preferencesInject === false
        ? ''
        : renderPreferenceBlock(loadPreferences(db), {
          maxChars: config.preferencesMaxChars,
        })
      // roles 传运行时视图：面板保存角色后 L1 角色目录下一回合就能看到新 id（默认无角色时逐字不变）。
      return [renderCoordinatorPolicy({ ...config, roles: effectiveRoles() }), preferences, capability]
        .filter(part => part !== '')
        .join('\n\n')
    },
  })

  // W1 单独注册（order 在 L1 之后一位）：协调者只拿 L1，任务子会话只拿 W1。
  const workerPromptDisposer = systemPrompt?.context?.({
    name: 'orchestrator:worker-policy',
    order: 131,
    interpolate: false,
    text: (context: PromptContext) => {
      const agentId = context.agent?.id
      if (agentId === undefined || coordinatorIds().includes(agentId)) return ''
      const task = taskOf(agentId)
      if (task === undefined) return ''
      return renderWorkerPolicy({ worktreeState: task.worktree_state, role: roleOfTask(task) })
    },
  })

  return { promptDisposer, workerPromptDisposer }
}

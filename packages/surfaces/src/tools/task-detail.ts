// `task_detail`：子会话读自己的任务创建详情（只读 + owner-only；渲染在 src/task/detail.ts）。

import { upstreamBrief } from '../../../runtime/src/deps.ts'
import { loadTaskPreferences, renderTaskPreferenceBlock } from '../../../runtime/src/preferences.ts'
import { renderTaskDetail } from '../../../runtime/src/task/detail.ts'
import type { DetailExperience } from '../../../runtime/src/task/detail.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'

export function createTaskDetailTool(deps: ToolDeps) {
  const { db, findTaskInput, log } = deps

  return (
    // T1：brief 纯指引化后，创建详情由子会话自己读。只读 + owner-only：
    // 台账里 brief 是创建时快照，前置任务/产物按当前台账现读；不写库、不改状态。
    wrap('task_detail', '子会话读任务创建详情（只读）：目标全文、验收标准、约束、项目偏好（派发时快照）、背景资料、用户原话、工作目录与权限、前置任务、经验文件、已有产物。只对该任务自己的子会话开放，越权调用会被拒绝。', objectSchema({
      task_id: str('任务编号（brief 的【任务编号】里给过，如 t-1a2b3c4d）'),
    }), async (args, exec) => {
      const found = findTaskInput(args.task_id)
      if (found.ok !== true) return found.message
      const task = found.task
      const agent = exec?.agent
      const caller = agent?.id ?? agent?.session?.id
      const callerId = caller === null || caller === undefined ? undefined : String(caller)
      const ownerId = task.session_id === null || task.session_id === undefined ? undefined : String(task.session_id)
      // 越权拒绝：主会话要详情用 task_status；别的子会话读不到不是自己的任务。
      if (ownerId === undefined || callerId === undefined || callerId !== ownerId) {
        log('task.detail.rejected', { taskId: task.id, agentId: agent?.id, detail: { caller: callerId ?? null, owner: ownerId ?? null } })
        return `读取被拒绝：task_detail 只对任务自己的子会话开放（任务「${taskLabelWithRef(task)}」属于子会话 ${task.target ?? ownerId ?? '（尚未派发）'}，当前调用方 ${callerId ?? '（未知）'}）。主会话查任务用 task_status。`
      }
      return renderTaskDetail(task, {
        // 前置任务/摘要按当前台账现读：依赖可能在创建之后才完成。
        dependencies: upstreamBrief(db, task.depends_on),
        experience: task.brief?.experience as DetailExperience | undefined,
        artifacts: task.artifacts,
        // 偏好（派发时快照）：只注入项目偏好，按 target 目录现读；没命中时整段不出现（全局偏好只进 L1）。
        preferences: renderTaskPreferenceBlock(loadTaskPreferences(db, [task.target_dir, task.brief?.target])),
      })
    })
  )
}

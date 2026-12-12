// `artifact_save`：保存自己的阶段 Markdown 文档到任务产物目录（版本化，不开放工作区写权限）。
import { saveArtifactDocument } from '../../../runtime-core/src/artifact/store.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'
import { WAITING_STATUS } from '../../../surfaces-core/src/shared.ts'

export function createArtifactSaveTool(deps: ToolDeps) {
  const { db, workspaceRoot, findTaskInput } = deps
  return wrap('artifact_save', '保存自己的阶段 Markdown 文档到任务产物目录（版本化，不开放工作区写权限）。', objectSchema({
    task_id: str('自己的任务引用'), name: str('文档名称，不含路径'), content: str('Markdown 正文'),
  }), async (args, exec) => {
    const found = findTaskInput(args.task_id)
    if (!found.ok) return found.message
    const task = found.task
    const caller = exec?.agent?.id ?? exec?.agent?.session?.id
    if (!caller || !task.session_id || String(caller) !== String(task.session_id)) return '文档保存被拒绝：仅任务自己的执行者可保存。'
    if (task.delivery_pending || (task.status !== 'running' && !WAITING_STATUS.has(task.status))) return '当前任务不接受新文档。'
    const saved = saveArtifactDocument({ db, task, mainDir: workspaceRoot(), name: args.name, content: args.content, callId: exec?.callId })
    return `文档已保存并登记：${saved.path}`
  })
}

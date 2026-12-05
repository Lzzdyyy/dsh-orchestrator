// `artifact_save`：保存自己的阶段 Markdown 文档到任务产物目录（版本化，不开放工作区写权限）。
import { saveArtifactDocument } from '../artifact-store.js'
import { statusesWith } from '../status-facts.js'
import { objectSchema, str, wrap } from '../tool-kit.js'

const WAITING_STATUS = new Set(statusesWith('waiting'))

/**
 * @param {object} deps 统一工具上下文（见 src/tools/deps.js）
 * @param {object} deps.db 台账
 * @param {() => string|undefined} deps.workspaceRoot 主会话工作区（产物根）
 * @param {(raw: string) => {ok: boolean, task?: object, message?: string}} deps.findTaskInput t-xxxx / tk- 统一解析
 */
export function createArtifactSaveTool(deps) {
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

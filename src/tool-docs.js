// 产物文档族（`plan_save` / `artifact_save`）的工具工厂：只依赖注入的 ctx，不碰 `tools.js` 的其余部分。
//
// Step 2 的示范：这两个工具原本内联在 `createTools` 的 2600 行函数体里，搬出来以后
// 「新增一个工具」的源码足迹 = 本模块 1 个 + `tools.js` 数组里 1 行（与 `src/pack/tool.js` 同一协议）。
// 工具体与 schema 文案**逐字未改**（schema 指纹测试会拦任何一字之差）。
import { listTasks, setTaskArtifacts, setTaskPlanPath } from './ledger.js'
import { saveArtifactDocument } from './artifact-store.js'
import { MAX_PLAN_CHARS, planSavedNote } from './plan-doc.js'
import { PLAN_SAVE_TOOL_DESC } from './copy.js'
import { isPlanTask } from './plan-mode.js'
import { statusesWith } from './status-facts.js'
import { taskLabel } from './task-label.js'
import { objectSchema, str, wrap } from './tool-kit.js'

const WAITING_STATUS = new Set(statusesWith('waiting'))

/**
 * @param {object} ctx
 * @param {object} ctx.db 台账
 * @param {(event: string, fields: object) => void} ctx.log 事件日志（失败不打断主流程，由调用方兜）
 * @param {() => string|undefined} ctx.workspaceRoot 主会话工作区（产物根）
 * @param {(raw: string) => {ok: boolean, task?: object, message?: string}} ctx.findTaskInput t-xxxx / tk- 统一解析
 * @param {(text: string) => string} ctx.sanitizeFacing 出口清洗（写入前把裸编号换成 tk-）
 */
export function createPlanSaveTool({ db, log, workspaceRoot, findTaskInput, sanitizeFacing }) {
  const labelFor = task => taskLabel(task, { all: listTasks(db) })
  return wrap('plan_save', PLAN_SAVE_TOOL_DESC, objectSchema({
    task_id: str('任务编号，创建时给过'),
    content: str('计划正文（Markdown）：目标、步骤、要改的文件、验证方式、风险与待拍板问题'),
  }), async (args, exec) => {
    // 版本 B：与其余 task_* 同一个解析入口（t-xxxx 或 tk-），路径不再由入参拼（防逃逸也从根上去掉了）。
    const found = findTaskInput(args.task_id)
    if (found.ok !== true) return `计划未落盘：${found.message}`
    const task = found.task
    if (!isPlanTask(task)) {
      return `计划未落盘：只有计划模式（planFirst）的任务需要落盘计划；任务「${labelFor(task)}」是普通任务，直接写到自己的工作目录即可。`
    }
    if (task.delivery_pending) return '交付收集中，暂不能保存新计划。'
    // 越权：只有任务自己的子会话能落盘（与 task_report 同口径）。
    const reporter = exec?.agent
    const reporterId = reporter?.id ?? reporter?.session?.id
    if (reporter !== undefined && task.session_id !== null && task.session_id !== undefined
      && String(reporterId) !== String(task.session_id)) {
      return `计划被拒绝：任务「${labelFor(task)}」属于子会话 ${task.target ?? task.session_id}，当前调用方不是它。`
    }
    const raw = typeof args.content === 'string' ? args.content.trim() : ''
    if (raw === '') return '计划正文不能为空：把目标、步骤、要改的文件、验证方式写进 content。'
    // 出口清洗：正文会原样进 reports/plans/ 下的文档（用户直接打开的文件），写入前把台账已知编号换成 tk-。
    const content = sanitizeFacing(raw)
    if (content.length > MAX_PLAN_CHARS) {
      return `计划正文太长（${content.length} 字，上限 ${MAX_PLAN_CHARS} 字）：请精简（步骤级即可）或拆成更小的计划。`
    }
    const mainDir = workspaceRoot()
    if (mainDir === undefined) return '计划未落盘：找不到主会话工作区（主会话尚未打开），请让协调者先从面板「打开主会话」。'
    const written = saveArtifactDocument({ db, mainDir, task, name: task.title.replace(/[\\/]/g, '-'), content, callId: exec?.callId })
    // 登记产物：通知、task_status、面板抽屉都从台账产物里读，不需要另开一套视图。
    setTaskArtifacts(db, task.id, [{ path: written.path, label: `计划文档（${written.chars} 字）`, exists: true }])
    // 批准始终引用最新版本；旧文档不覆盖。
    setTaskPlanPath(db, task.id, written.path)
    log('task.plan.saved', {
      taskId: task.id,
      sessionId: task.session_id,
      agentId: reporterId,
      detail: { path: written.path, chars: written.chars, bytes: written.bytes, callId: exec?.callId },
    })
    return planSavedNote(written)
  })
}

/**
 * @param {object} ctx
 * @param {object} ctx.db 台账
 * @param {() => string|undefined} ctx.workspaceRoot 主会话工作区（产物根）
 * @param {(raw: string) => {ok: boolean, task?: object, message?: string}} ctx.findTaskInput t-xxxx / tk- 统一解析
 */
export function createArtifactSaveTool({ db, workspaceRoot, findTaskInput }) {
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

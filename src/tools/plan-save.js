// `plan_save`：计划落盘（P8 计划交付）。计划阶段是只读沙箱，本工具是子会话**唯一**被允许的写入口；
// 路径不开放参数（文件名=任务名，目录固定「主会话工作区/reports/plans/」，安全化见 src/plan-doc.js）。
import { setTaskPlanPath, titleCountsOf } from '../ledger.js'
import { saveArtifactDocument } from '../artifact/store.js'
import { MAX_PLAN_CHARS, planSavedNote } from '../plan-doc.js'
import { PLAN_SAVE_TOOL_DESC, planEvidenceRejection, planStructureRejection } from '../copy.js'
import { planEvidenceOf, planNeedsEvidence, planStructureOf, requiresPlanStructure } from '../plan-format.js'
import { isPlanTask } from '../plan-mode.js'
import { taskLabel } from '../task/label.js'
import { objectSchema, str, wrap } from '../tool-kit.js'

/**
 * @param {object} deps 统一工具上下文（见 src/tools/deps.js）
 * @param {object} deps.db 台账
 * @param {(event: string, fields: object) => void} deps.log 事件日志（失败不打断主流程，由调用方兜）
 * @param {() => string|undefined} deps.workspaceRoot 主会话工作区（产物根）
 * @param {(raw: string) => {ok: boolean, task?: object, message?: string}} deps.findTaskInput t-xxxx / tk- 统一解析
 * @param {(text: string) => string} deps.sanitizeFacing 出口清洗（写入前把裸编号换成 tk-）
 */
export function createPlanSaveTool(deps) {
  const { db, log, workspaceRoot, findTaskInput, sanitizeFacing } = deps
  const labelFor = task => taskLabel(task, { counts: titleCountsOf(db) })
  return wrap('plan_save', PLAN_SAVE_TOOL_DESC, objectSchema({
    task_id: str('任务编号，创建时给过'),
    content: str('计划正文（Markdown）；正文口径见计划模式提示（计划角色任务会校验必需小节）'),
  }), async (args, exec) => {
    // 版本 B：与其余 task_* 同一个解析入口（t-xxxx 或 tk-），路径不再由入参拼（防逃逸也从根上去掉了）。
    const found = findTaskInput(args.task_id)
    if (found.ok !== true) return `计划未落盘：${found.message}`
    const task = found.task
    if (!isPlanTask(task)) {
      return `计划未落盘：只有计划闸门（gate:"plan"）的任务需要落盘计划；任务「${labelFor(task)}」是普通任务，直接写到自己的工作目录即可。`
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
    if (raw === '') return '计划正文不能为空：按任务详情里计划阶段说明的口径写。'
    // 出口清洗：正文会原样进 reports/plans/ 下的文档（用户直接打开的文件），写入前把台账已知编号换成 tk-。
    const content = sanitizeFacing(raw)
    if (content.length > MAX_PLAN_CHARS) {
      return `计划正文太长（${content.length} 字，上限 ${MAX_PLAN_CHARS} 字）：请精简（步骤级即可）或拆成更小的计划。`
    }
    // 结构门禁（阶段 1）：只对计划角色任务生效，其他调用方保持自由正文。
    if (requiresPlanStructure(task)) {
      const structure = planStructureOf(content)
      if (structure.ok !== true) return planStructureRejection(structure.missing)
      // 证据门禁（阶段 2）：计划含 [verified] 时必须先有可用的 plan-evidence 产物。
      if (planNeedsEvidence(content) && planEvidenceOf(task) === undefined) return planEvidenceRejection
    }
    const mainDir = workspaceRoot()
    if (mainDir === undefined) return '计划未落盘：找不到主会话工作区（主会话尚未打开），请让协调者先从面板「打开主会话」。'
    // 登记产物一次写完：通知、task_status、面板抽屉都从台账产物里读，不需要另开一套视图。
    const written = saveArtifactDocument({
      db, mainDir, task, name: task.title.replace(/[\\/]/g, '-'), content, callId: exec?.callId,
      label: `计划文档（${content.length} 字）`,
    })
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

// `context`：读上下文（history / project / workspaces 三种 mode，只读、协调者与子会话同一条实现）。
//
// 原 history_search + project_context 合并成的入口；三种 mode 的实现、检索范围口径与项目背景预算都在本文件。

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { validateTargetDir } from '../../../runtime/src/brief.ts'
import { listTasks, recentMessages } from '../../../runtime/src/ledger.ts'
import { GLOBAL_PROJECT, MEMORY_FACT_KINDS, TASK_LOG_KIND, buildMemoryBlock, memoryAgeLabel, memoryHiddenCounts, memoryInvalidLabel, memoryLineLabel, memoryRowState, memoryTokens, projectKeyOf, searchMemories } from '../../../runtime/src/memory.ts'
import type { MemoryEntry } from '../../../runtime/src/memory.ts'
import { taskLabelWithRef } from '../../../kernel/src/task/label.ts'
import { objectSchema, str, strList, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolArgs, ToolExecContext, ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps, WorkspaceInfo } from './deps.ts'
import { loadWorkspaceIndex, workspaceIndexText } from '../../../runtime/src/workspace/scan.ts'
import { inferWorkspaceTarget } from '../../../kernel/src/workspace-match.ts'
import { labelOf, short } from './shared.ts'

const CONTEXT_MODES = ['history', 'project', 'workspaces']

/** package.json 的技术栈字段：只读 name / dependencies / scripts（坏 JSON 由调用方错误边界处理）。 */
const parsePackageJson = (text: string): { name?: unknown; dependencies?: unknown; scripts?: unknown } =>
  JSON.parse(text) as { name?: unknown; dependencies?: unknown; scripts?: unknown }

/** `project` 参数归一后的检索范围：keys=null 表示 'all'（不按项目过滤）。 */
interface HistoryScope {
  keys: string[] | null
  label: string
  warnings: string[]
}

/** `searchMemories` 的工具侧入参（JS 模块的推断类型漏掉无默认值键，这里显式声明）。 */
interface MemorySearchOptions {
  projectKeys?: string[] | string | null
  query?: string
  limit?: number
  kinds?: readonly string[]
  includeInvalid?: boolean
  invalidOnly?: boolean
}

interface MemoryHiddenOptions {
  projectKeys?: string[] | string | null
  now?: number
}

export function createContextTool(deps: ToolDeps): ToolDefinition {
  const { db, defaultDir, workspaceList, workspaceForPath, resolveProjectHint, sessionQuery } = deps

  const readProjectText = (path: string, max = 2000): string => {
    try {
      const stats = statSync(path)
      if (!stats.isFile()) return ''
      return readFileSync(path, 'utf8').slice(0, max)
    } catch {
      return ''
    }
  }
  // 项目背景输出预算（P0 记忆优化）：总长受控；架构段默认只给开头，显式 include 才给前 4000 字。
  const MAX_PROJECT_CONTEXT_CHARS = 8000
  const PROJECT_DOC_DEFAULT_CHARS = 1200
  const PROJECT_DOC_INCLUDE_CHARS = 4000
  // project 白名单文档（含显式 include 的别名）——只有这些能被 include「加长」，其它路径一律不读。
  const PROJECT_INCLUDE_DOCS = Object.freeze({
    'docs/architecture.md': 'docs/ARCHITECTURE.md',
    architecture: 'docs/ARCHITECTURE.md',
    arch: 'docs/ARCHITECTURE.md',
  })
  /** include 归一：识别出的白名单文档集合 + 未识别的项（给一行提示，不静默）。 */
  const normalizeInclude = (value: unknown): { docs: Set<string>, unknown: string[] } => {
    const raw = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
    const docs = new Set<string>()
    const unknown: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string' || item.trim() === '') continue
      const key = item.trim().toLowerCase().replace(/^\.?\//, '')
      const doc = PROJECT_INCLUDE_DOCS[key as keyof typeof PROJECT_INCLUDE_DOCS]
      if (doc === undefined) unknown.push(item.trim())
      else docs.add(doc)
    }
    return { docs, unknown }
  }
  const projectContextFor = (dir: string, query = '', { include }: { include?: unknown } = {}): string => {
    const projectKey = projectKeyOf(dir)
    const title = workspaceForPath(dir)?.title ?? basename(dir)
    const { docs: includeDocs, unknown: unknownIncludes } = normalizeInclude(include)
    const lines = [`【项目】${title}`, `【路径】${dir}`]
    const index = workspaceIndexText(loadWorkspaceIndex(db), dir)
    if (index !== '') lines.push(index)
    try {
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.name !== 'node_modules' && entry.name !== '.git' && !/^\.env/.test(entry.name))
        .slice(0, 30)
        .map(entry => entry.isDirectory() ? `${entry.name}/` : entry.name)
      if (entries.length > 0) lines.push(`【顶层】${entries.join('  ')}`)
    } catch { /* 目录读不到就只给路径 */ }

    const pkg = readProjectText(join(dir, 'package.json'), 20_000)
    if (pkg !== '') {
      try {
        const parsed = parsePackageJson(pkg)
        const deps = Object.keys(parsed?.dependencies ?? {}).slice(0, 15)
        const scripts = Object.keys(parsed?.scripts ?? {}).slice(0, 10)
        lines.push(`【技术栈】Node${parsed?.name === undefined ? '' : ` · ${parsed.name}`}${deps.length > 0 ? `；依赖：${deps.join(', ')}` : ''}`)
        if (scripts.length > 0) lines.push(`【脚本】${scripts.join(', ')}`)
      } catch { /* package.json 不合法就不当技术栈 */ }
    }
    for (const file of ['pyproject.toml', 'go.mod', 'Cargo.toml']) {
      const body = readProjectText(join(dir, file), 600)
      if (body !== '') {
        lines.push(`【${file}】\n${body.trim()}`)
        break
      }
    }
    const readme = readProjectText(join(dir, 'README.md'), 1800)
      || readProjectText(join(dir, 'README.zh-CN.md'), 1800)
    if (readme !== '') lines.push(`【README】\n${readme.trim()}`)
    const agents = readProjectText(join(dir, 'AGENTS.md'), 1800)
    if (agents !== '') lines.push(`【AGENTS】\n${agents.trim()}`)
    // 架构正本（审计 §5.1）：以前不在白名单里，70 KB 的决策文档永远不会被读到。
    // 默认只给开头 1200 字（不把 6000 字预算全吃掉）；显式 include 才给前 4000 字。
    const architectureFull = includeDocs.has('docs/ARCHITECTURE.md')
    const architectureChars = architectureFull ? PROJECT_DOC_INCLUDE_CHARS : PROJECT_DOC_DEFAULT_CHARS
    const architecture = readProjectText(join(dir, 'docs', 'ARCHITECTURE.md'), architectureChars)
    if (architecture !== '') {
      lines.push(`【架构】docs/ARCHITECTURE.md（前 ${architectureChars} 字${architectureFull ? '，include 显式包含' : '，要更多传 include: ["docs/ARCHITECTURE.md"]'}）\n${architecture.trim()}`)
    }

    const recent = listTasks(db, { active: false })
      .filter(task => projectKeyOf(task.target_dir) === projectKey)
      .slice(0, 5)
    if (recent.length > 0) {
      lines.push(`【最近任务】\n${recent.map(task => `- ${taskLabelWithRef(task)}｜${labelOf(task.status)}｜${short(task.goal, 60)}`).join('\n')}`)
    }
    const memoryBlock = buildMemoryBlock(db, { projectKey, query, limit: 3 })
    if (memoryBlock !== '') lines.push(memoryBlock)
    if (unknownIncludes.length > 0) {
      lines.push(`【提示】include 只支持 docs/ARCHITECTURE.md（收到：${unknownIncludes.join('、')}），其它文件不在白名单。`)
    }
    let text = lines.join('\n')
    if (text.length > MAX_PROJECT_CONTEXT_CHARS) text = `${text.slice(0, MAX_PROJECT_CONTEXT_CHARS - 1)}…`
    return text
  }

  // 历史检索（原 history_search 的实现）。
  //
  // 只读、**子会话也可用**（协调者与子会话走同一条实现，同参数输出逐字一致）：
  // 「需要历史经验/项目背景时主动查」是子会话的行为期望（worker 预设 persona），这里不按角色拦。
  // 可用性声明在预设层（worker 预设 preset-tools 的 `keep`），本层只保证「只读 + 无副作用」。
  //
  // P0-a/P0-b（记忆优化，2026-11-21）：
  // - 首行打印【检索范围】：不传 project 时只查 global（跨项目），必须让人看见「没含项目记忆」——
  //   以前静默回落 global，254 条项目记忆一条都查不到，调用方还以为是「没有历史」；
  // - project 支持 绝对路径 / 工作区名 / 数组（合并 ≤2 个项目键，统一按分数截 limit）/ 'all'（全部项目）；
  // - 未知名项目给一行【警告】，不再静默回落；
  // - task-log 单独成块、最多 2 条、排在事实层之后（把检索槽位还给事实层）。
  const MAX_HISTORY_PROJECT_KEYS = 2
  const MAX_HISTORY_LOG_ROWS = 2
  // 审计视图的失效块：独立窗口（不占 active 的 limit），最多 5 条（F1 的教训）。
  const MAX_HISTORY_INVALID_ROWS = 5
  const LOG_LAYER_KINDS = Object.freeze([TASK_LOG_KIND, 'task-done'])
  /** project 参数 → { keys: string[]|null, label, warnings }；keys=null 表示 'all'（不按项目过滤）。 */
  const resolveHistoryScope = (value: unknown): HistoryScope => {
    const warnings: string[] = []
    const raw = (Array.isArray(value) ? value : [value])
      .filter(item => typeof item === 'string')
      .map(item => item.trim())
      .filter(item => item !== '')
    if (raw.length === 0) {
      return { keys: [GLOBAL_PROJECT], label: 'global（未含项目记忆）', warnings }
    }
    if (raw.some(item => item.toLowerCase() === 'all')) {
      return { keys: null, label: 'all（全部项目记忆）', warnings }
    }
    const keys: string[] = []
    for (const item of raw) {
      const hint = resolveProjectHint(item)
      if (hint.known !== true) {
        warnings.push(hint.ambiguous !== undefined && hint.ambiguous.length > 0
          ? `项目名「${item}」匹配多个工作区，这一项按 global 检索；请改传绝对目录：${hint.ambiguous.join('；')}`
          : `未找到项目「${item}」：这一项按 global 检索。要查项目记忆请传绝对目录或已登记工作区名（见 context({ mode: 'workspaces' })）`)
        continue
      }
      if (!keys.includes(hint.key)) keys.push(hint.key)
      if (keys.length >= MAX_HISTORY_PROJECT_KEYS) break
    }
    if (keys.length === 0) return { keys: [GLOBAL_PROJECT], label: 'global（未含项目记忆）', warnings }
    if (!keys.includes(GLOBAL_PROJECT)) keys.push(GLOBAL_PROJECT)
    return {
      keys,
      label: `project: ${keys.filter(key => key !== GLOBAL_PROJECT).join(' + ')}｜+ global（跨项目记忆）`,
      warnings,
    }
  }
  const historyView = async (args: ToolArgs, _exec: ToolExecContext): Promise<string> => {
    const query = String(args.query ?? '').trim()
    if (query === '') return '给一个关键词再查历史（任务名、目标、决策或文件名）。'
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.min(10, Math.max(1, Math.floor(args.limit)))
      : 5
    const scope = resolveHistoryScope(args.project)
    const tokens = memoryTokens(query)
    // 记忆生命周期：默认只查 active/未过期；includeInvalid 是**审计视图**，回答「被隐藏的旧说法写了什么」。
    // 失效块用**独立查询 + 独立窗口**（≤5），不与 active 共用 limit——否则 limit=5 时 active 满额就把
    // 失效行挤出窗口，审计视图反而看不到它们（F1）。
    const includeInvalid = args.includeInvalid === true
    const now = Date.now()
    const memoryScope = scope.keys === null ? 'all' : scope.keys
    // 事实层与日志层分开查：日志层单独成块、最多 2 条，不占事实层的 limit 槽位。
    const facts = searchMemories(db, { projectKeys: memoryScope, query, limit, kinds: MEMORY_FACT_KINDS } as MemorySearchOptions)
    const logs = searchMemories(db, { projectKeys: memoryScope, query, limit: MAX_HISTORY_LOG_ROWS, kinds: LOG_LAYER_KINDS } as MemorySearchOptions)
    const invalidRows = includeInvalid
      ? searchMemories(db, {
        projectKeys: memoryScope, query, limit: MAX_HISTORY_INVALID_ROWS, includeInvalid: true, invalidOnly: true,
      } as MemorySearchOptions)
      : []
    const hidden = memoryHiddenCounts(db, { projectKeys: memoryScope } as MemoryHiddenOptions)
    const memoryLine = (row: MemoryEntry): string => {
      const state = memoryRowState(row, now)
      const age = memoryAgeLabel(row.createdAt, now)
      const agePart = age === '' ? '' : `（${age}）`
      const truncated = row.truncated ? '（写入时截断）' : ''
      if (state === 'active') return `- ${row.id} [${memoryLineLabel(row)}]${agePart} ${row.text}${truncated}`
      const reason = state === 'expired' ? '已过期' : memoryInvalidLabel(row.invalidReason)
      const target = row.supersededBy === null || row.supersededBy === undefined ? '' : `→${row.supersededBy}`
      return `- ${row.id} [${reason}${target}]${agePart} ${row.text}${truncated}`
    }
    const tasks = listTasks(db, { active: false })
      .map(task => {
        const latest = recentMessages(db, task.id, 1)[0]?.rendered ?? ''
        const haystack = `${task.title} ${task.goal} ${latest}`.toLowerCase()
        const score = tokens.reduce((sum, token) => sum + haystack.split(token).length - 1, 0)
        return { task, score }
      })
      .filter(item => item.score > 0)
      .sort((left, right) => right.score - left.score || right.task.updated_at - left.task.updated_at)
      .slice(0, limit)
    const sessions: Array<{ id: string, snippet: string }> = []
    const service = typeof sessionQuery === 'function' ? sessionQuery() : sessionQuery
    if (service?.searchSessions !== undefined) {
      try {
        const page = await service.searchSessions({ query, limit: 5 })
        for (const hit of Array.isArray(page?.items) ? page.items : []) {
          const id = hit?.header?.id ?? hit?.sessionId
          if (typeof id !== 'string' || id === '') continue
          const cwd = hit?.header?.cwd
          if (scope.keys !== null && typeof cwd === 'string' && !scope.keys.includes(projectKeyOf(cwd))) continue
          sessions.push({ id, snippet: short(hit?.bestMatch?.snippet ?? hit?.snippet ?? '', 160) })
          if (sessions.length >= 3) break
        }
      } catch { /* sessionQuery 不可用就只查插件自己的数据 */ }
    }
    // 首行必须是【检索范围】——调用方据此判断「要不要显式传 project 再查一次」。
    const blocks = [`【检索范围】${scope.label}`]
    for (const warning of scope.warnings) blocks.push(`【警告】${warning}`)
    const activeFacts = facts.filter(row => memoryRowState(row, now) === 'active')
    if (activeFacts.length > 0) {
      // 标出层：lesson/decision/preference/note 是事实层（可注入 brief）。
      blocks.push(`【记忆】\n${activeFacts.map(memoryLine).join('\n')}`)
    }
    if (logs.length > 0) {
      // 日志层单独一块、最多 2 条：task-log 只归档、不注入 brief，别挤掉事实层的槽位。
      blocks.push(`【任务日志】最多 ${MAX_HISTORY_LOG_ROWS} 条（日志层，只归档）\n${logs.map(memoryLine).join('\n')}`)
    }
    if (!includeInvalid && hidden.total > 0) {
      // 隐藏计数：让人看见「这里少了几条」，并给出唯一的审计入口。
      const parts = [
        hidden.superseded > 0 ? `${hidden.superseded} 条已被取代` : '',
        hidden.expired > 0 ? `${hidden.expired} 条已过期` : '',
        hidden.archived > 0 ? `${hidden.archived} 条已归档/遗忘` : '',
      ].filter(Boolean).join('、')
      blocks.push(`【隐藏】另有 ${hidden.total} 条失效/过期记忆未显示（${parts}）`
        + '：context({ mode: "history", query: "…", includeInvalid: true }) 可查看')
    }
    if (invalidRows.length > 0) {
      blocks.push(`【已失效/过期记忆】最多 ${MAX_HISTORY_INVALID_ROWS} 条（审计视图，独立于上面 active 结果的 limit）`
        + `\n${invalidRows.map(memoryLine).join('\n')}`)
    }
    if (includeInvalid && hidden.total > invalidRows.length) {
      // 审计视图里明确说「这里只显示这么多」，避免把「没列出的」当成「不存在」。
      blocks.push(`【审计提示】范围内共有 ${hidden.total} 条失效/过期记忆，本次显示 ${invalidRows.length} 条`
        + '（其余用更精确的 query 或 limit 再查）')
    }
    if (tasks.length > 0) {
      blocks.push(`【历史任务】\n${tasks.map(({ task }) => `- ${taskLabelWithRef(task)}｜${labelOf(task.status)}｜${short(task.goal, 80)}${task.artifacts?.length > 0 ? `｜产物 ${task.artifacts.length}` : ''}`).join('\n')}`)
    }
    if (sessions.length > 0) {
      blocks.push(`【历史会话】\n${sessions.map(item => `- ${item.id}${item.snippet === '' ? '' : `：${item.snippet}`}`).join('\n')}`)
    }
    return blocks.length > 1 ? blocks.join('\n') : `${blocks[0]}\n没有找到相关历史。`
  }

  // 已登记工作区 + 仓库采样索引（原 project_context({workspaces:true}) 的实现，输出逐字不变）。
  const workspacesView = async (_args: ToolArgs, _exec: ToolExecContext): Promise<string> => {
    return `【已登记工作区】\n${workspaceList().map((item: WorkspaceInfo) => JSON.stringify({ id: item.id, title: item.title, path: item.path })).join('\n')}\n${workspaceIndexText(loadWorkspaceIndex(db)) || '尚无仓库索引，派只读工作区与仓库索引任务。'}`
  }

  // 项目背景（原 project_context 的实现；P0：架构正本进白名单，include 可显式加长）。
  const projectView = async (args: ToolArgs, exec: ToolExecContext): Promise<string> => {
    if (args.workspaces === true) return workspacesView(args, exec)
    const query = typeof args.query === 'string' ? args.query : ''
    if (query !== '' && !args.target) {
      const match = inferWorkspaceTarget({ title: query, goal: query }, workspaceList())
      if (match.ok === false) return `匹配多个工作区，请确认 target：\n${match.candidates.map(item => `${item.title} → ${item.path}`).join('\n')}`
    }
    let dir
    if (typeof args.target === 'string' && args.target.trim() !== '') {
      const error = validateTargetDir(args.target)
      if (error !== undefined) return `${error}。`
      dir = resolve(args.target.trim())
    } else {
      const hint = resolveProjectHint(args.query)
      dir = hint.path ?? defaultDir()
    }
    if (dir === undefined) return '没有可用项目目录：请给 target 绝对路径，或先打开主会话。'
    let isDir = false
    try { isDir = statSync(dir).isDirectory() } catch { isDir = false }
    if (!isDir) return `项目目录不存在或不是目录：${dir}`
    return projectContextFor(dir, String(args.query ?? ''), { include: args.include })
  }

  return (
    // P1-B：history_search + project_context 合并成 context（mode 区分）。
    // P0（0.26.0 记忆优化）：history 首行打印【检索范围】、project 支持多键/'all'、日志层单独成块、
    // project 白名单加 docs/ARCHITECTURE.md。行为变更见 CHANGELOG。
    // 「读」对协调者与子会话都开放（同一条实现、同参数逐字同输出）；「写」只在 memory_note：
    // 协调者写任意项目与全局偏好，子会话只写自己任务目录的项目记忆（见下面的护栏）。
    wrap('context', '读上下文（只读，不开放任意文件读取；协调者与子会话都可用）：按 mode 取历史、项目背景或工作区索引。', objectSchema({
      mode: { type: 'string', enum: CONTEXT_MODES, description: '读哪一类：history（默认，历史检索，吸收原 history_search）｜project（项目背景，吸收原 project_context）｜workspaces（已登记工作区 + 仓库索引）' },
      query: str('history：检索关键词（任务名/目标/决策/文件名）；project：用于推断项目与匹配记忆的关键词'),
      project: str('history：项目绝对路径、工作区名，或字符串数组（合并 ≤2 个项目键）/ "all"（全部项目）；不传只查 global（跨项目记忆），要查本项目必须显式传 target_dir 或工作区名'),
      target: str('project：项目绝对目录；不传则按 query 推断或使用主会话目录'),
      include: strList('project：可选，显式包含的白名单文档（目前支持 docs/ARCHITECTURE.md；默认给前 1200 字，显式 include 给前 4000 字）'),
      limit: { type: 'number', description: 'history：事实层最多几条，默认 5，最大 10（日志层 task-log 另给 ≤2 条、排在事实层之后）' },
      includeInvalid: { type: 'boolean', description: 'history：审计视图——同时返回已失效/已过期/已遗忘的记忆（默认 false，只给 active 且未过期的；默认输出会有一行「隐藏了几条」计数）' },
      workspaces: { type: 'boolean', description: '兼容旧调用 project_context({ workspaces: true })：等价 mode:"workspaces"（新调用请直接用 mode）' },
    }), async (args, exec) => {
      const mode = typeof args.mode === 'string' ? args.mode.trim() : ''
      // 旧入参形状继续可用（不静默）：workspaces:true 等价 mode:'workspaces'，只有 target 等价 mode:'project'。
      if (mode === 'workspaces' || (mode === '' && args.workspaces === true)) return workspacesView(args, exec)
      if (mode === 'project' || (mode === '' && typeof args.target === 'string' && args.target.trim() !== '')) return projectView(args, exec)
      if (mode === '' || mode === 'history') return historyView(args, exec)
      return `mode 只能是 ${CONTEXT_MODES.join(' / ')}（默认 history）：收到的是 ${JSON.stringify(args.mode)}。`
        + '旧的 history_search → context({ mode: "history", query })；旧的 project_context → context({ mode: "project", target }) 或 context({ mode: "workspaces" })（映射见 CHANGELOG）。'
    })
  )
}

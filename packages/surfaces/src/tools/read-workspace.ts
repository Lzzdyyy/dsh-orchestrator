// `read_workspace`：受控读（工作区包含性 OR 已登记产物；越界/穿越/符号链接逃逸一律拒绝）。
//
// 读根固定插件工作区（`<state>/workspace`，不跟协调者 cwd 漂移）；纯路径逻辑与行窗口在 src/read-workspace.ts。

import { registeredArtifacts } from '../../../runtime/src/artifact/location.ts'
import { listTasks } from '../../../runtime/src/ledger.ts'
import { DEFAULT_LINES, MAX_LINES, readWorkspaceFile, renderWorkspaceRead } from '../read-workspace.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'

export function createReadWorkspaceTool(deps: ToolDeps) {
  const { db, log, workspaceRoot, requireMain } = deps

  return (
    // 受控读（协调者读产物）：平台的文件工具没有读路径白名单（沙箱只管写、cwd 不是边界、
    // 检索直接 ripgrep 全树枚举），而协调者预设不挂 tool-fs / tool-fs-search，所以这是唯一的文件读取入口，
    // 边界由插件算。
    // 边界 = **插件工作区（`<state>/workspace`）包含性 OR 已登记产物**（审计 §2.1 方案 C）：子会话按契约
    // 把产物写在 target 目录内，而 target 通常不在工作区里；把台账 artifacts 当第二判据，读取面仍然只有
    // 「工作区 + 已登记集合」，不必为看一眼产物新派任务，也不把整个 target 仓库暴露出来。
    // 读根固定插件工作区、**不跟协调者 cwd 漂移**：协调者可以在任一工作区，读面不因此放大到用户仓库。
    wrap('read_workspace', '读产物正文：主会话工作区内的文件/目录，或任务回报过 artifacts 的已登记产物（子会话产物通常写在 target 目录内，不在工作区里）。越界、未登记、符号链接逃逸、路径穿越一律拒绝；大文件按行窗口截断并给续读 offset。', objectSchema({
      path: str('主会话工作区内的相对路径（如 reports/plans/计划.md、diag/）、工作区内的绝对路径，或已登记产物的绝对路径'),
      offset: { type: 'number', description: '起始行号（1 起），默认 1' },
      limit: { type: 'number', description: `最多返回多少行，默认 ${DEFAULT_LINES}，上限 ${MAX_LINES}` },
    }), async (args, exec) => {
      const denied = requireMain(exec)
      if (denied !== undefined) return denied
      // 受控读根固定插件工作区（不跟协调者 cwd 漂移，见上面 workspaceRoot 的注释）。
      const root = workspaceRoot()
      if (root === undefined) return '读取失败：没有主会话工作区可用（主会话尚未打开），请先从面板「打开主会话」。'
      // 已登记产物是第二个判据（与 present 同源）。惰性求值：工作区内命中的读根本用不到它
      // （审计实测 48%），没必要先付一次全表建表；`readWorkspaceFile` 单次调用里只求值一次，
      // 也不做跨调用缓存（避免登记后读不到）。
      const registered = () => registeredArtifacts(listTasks(db, { active: false }))
      const result = readWorkspaceFile({
        root,
        path: typeof args.path === 'string' ? args.path : undefined,
        offset: typeof args.offset === 'number' ? args.offset : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        registered,
      })
      if (result.ok !== true) {
        // 越界/穿越/符号链接逃逸都要留痕：这是安全边界上的拒绝，出问题要能查。
        log('workspace.read.rejected', {
          agentId: exec?.agent?.id,
          detail: { path: typeof args.path === 'string' ? args.path.slice(0, 400) : null, error: result.error, callId: exec?.callId },
        })
        return `读取失败：${result.error}`
      }
      log('workspace.read', {
        agentId: exec?.agent?.id,
        detail: {
          path: result.path,
          kind: result.kind,
          bytes: result.kind === 'directory' ? null : result.size,
          // 凭什么可读：workspace（工作区包含性）/ registered（已登记产物）。排障时不用猜。
          via: result.via ?? 'workspace',
          artifactTaskId: result.artifact?.taskId ?? null,
          callId: exec?.callId,
        },
      })
      return renderWorkspaceRead(result)
    })
  )
}

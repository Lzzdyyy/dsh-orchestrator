#!/usr/bin/env node
// 名单来自 task_detail：只读扫描已登记目录，stdout JSON 用 task_report.workspace_index 回报。
// 随包的 src/ 也在 files 白名单里（check-docs 等校验脚本同样读 `../src/*.ts`），Node 22.18+ 原生跑 .ts。
import { scanWorkspaces } from '../packages/runtime-task/src/workspace/scan.ts'

/** task_detail 给出的工作区名单条目（运行时逐条校验，不信任外部 JSON）。 */
interface WorkspaceIndexEntry {
  id: string
  path: string
  [key: string]: unknown
}

const entries: unknown = JSON.parse(process.argv[2] ?? '[]')
if (
  !Array.isArray(entries)
  || entries.some((entry: unknown) => {
    const record = entry !== null && typeof entry === 'object' ? entry as Record<string, unknown> : undefined
    return typeof record?.id !== 'string' || typeof record?.path !== 'string'
  })
) {
  throw new Error('参数必须是 task_detail 给出的工作区名单 JSON')
}
process.stdout.write(JSON.stringify(await scanWorkspaces(entries as WorkspaceIndexEntry[])))

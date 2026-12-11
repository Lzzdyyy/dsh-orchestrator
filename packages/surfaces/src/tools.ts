// 工具注册表与装配：只做「建 deps + 按顺序列出 14 个工具」，每个工具的实现都在 src/tools/<name>.ts。
//
// 约定（新增/修改一个工具时照这个来）：
//   - 统一工厂签名：`createXxxTool(deps)` —— deps 是 src/tools/deps.ts 造出来的唯一上下文，
//     工具在工厂首行解构自己用到的键；纯常量/纯小工具从 src/tools/shared.ts 取。
//   - 改一个工具 = 只碰它自己的文件（src/tools/<name>.ts）；新增一个工具 = 新文件 + 下面数组 1 行。
//   - 行为契约（schema 指纹、名册顺序、参数、文案、错误码）由 test/tools/tool-schema-fingerprint.test.js 等锁住，搬家不改一字。
//   - deps 键清单与每个工具用到的子集见 src/tools/deps.ts 顶部注释。
import { createToolDeps } from './tools/deps.ts'
import type { ToolDepsInput } from './tools/deps.ts'
import { createTaskCreateTool } from './tools/task-create.ts'
import { createTaskListTool } from './tools/task-list.ts'
import { createTaskStatusTool } from './tools/task-status.ts'
import { createTaskDetailTool } from './tools/task-detail.ts'
import { createTaskMessageTool } from './tools/task-message.ts'
import { createReadWorkspaceTool } from './tools/read-workspace.ts'
import { createContextTool } from './tools/context.ts'
import { createMemoryNoteTool } from './tools/memory-note.ts'
import { createTaskReportTool } from './tools/task-report.ts'
import { createPlanSaveTool } from './tools/plan-save.ts'
import { createArtifactSaveTool } from './tools/artifact-save.ts'
import { createCapabilityPackTool } from './tools/capability-pack.ts'
import { createModelRoutesTool } from './tools/model-routes.ts'
import { createRoleManageTool } from './tools/role-manage.ts'
import type { ToolDefinition } from '../../kernel/src/tool-kit.ts'

/** 工具名册：顺序即注册顺序（schema 指纹测试锁住这份名单）。 */
export function createTools(root: ToolDepsInput): ToolDefinition[] {
  const deps = createToolDeps(root)
  return [
    createTaskCreateTool(deps),
    createTaskListTool(deps),
    createTaskStatusTool(deps),
    createTaskDetailTool(deps),
    createTaskMessageTool(deps),
    createReadWorkspaceTool(deps),
    createContextTool(deps),
    createMemoryNoteTool(deps),
    createTaskReportTool(deps),
    createPlanSaveTool(deps),
    createArtifactSaveTool(deps),
    createCapabilityPackTool(deps),
    createModelRoutesTool(deps),
    createRoleManageTool(deps),
  ]
}

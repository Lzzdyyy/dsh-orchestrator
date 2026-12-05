// 工具注册表与装配：只做「建 deps + 按顺序列出 14 个工具」，每个工具的实现都在 src/tools/<name>.js。
//
// 约定（新增/修改一个工具时照这个来）：
//   - 统一工厂签名：`createXxxTool(deps)` —— deps 是 src/tools/deps.js 造出来的唯一上下文，
//     工具在工厂首行解构自己用到的键；纯常量/纯小工具从 src/tools/shared.js 取。
//   - 改一个工具 = 只碰它自己的文件（src/tools/<name>.js）；新增一个工具 = 新文件 + 下面数组 1 行。
//   - 行为契约（schema 指纹、名册顺序、参数、文案、错误码）由 test/tools/tool-schema-fingerprint.test.js 等锁住，搬家不改一字。
//   - deps 键清单与每个工具用到的子集见 src/tools/deps.js 顶部注释。
import { createToolDeps } from './tools/deps.js'
import { createTaskCreateTool } from './tools/task-create.js'
import { createTaskListTool } from './tools/task-list.js'
import { createTaskStatusTool } from './tools/task-status.js'
import { createTaskDetailTool } from './tools/task-detail.js'
import { createTaskMessageTool } from './tools/task-message.js'
import { createReadWorkspaceTool } from './tools/read-workspace.js'
import { createContextTool } from './tools/context.js'
import { createMemoryNoteTool } from './tools/memory-note.js'
import { createTaskReportTool } from './tools/task-report.js'
import { createPlanSaveTool } from './tools/plan-save.js'
import { createArtifactSaveTool } from './tools/artifact-save.js'
import { createCapabilityPackTool } from './tools/capability-pack.js'
import { createModelRoutesTool } from './tools/model-routes.js'
import { createRoleManageTool } from './tools/role-manage.js'

/** 工具名册：顺序即注册顺序（schema 指纹测试锁住这份名单）。 */
export function createTools(root) {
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

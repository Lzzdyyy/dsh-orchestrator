// `capability_pack`：能力包工具（协调者专用；worker/包会话由 preset-tools deny 掉）：
// list/describe/create/update/delete/open/install/uninstall/health/export-static。
//
// 实现留在 src/pack/tool.js（参数校验 + 文案）与 src/pack/service.js（闸门/回滚）：
// 本文件只是注册仪式的装配（与 src/tool-docs.js 拆出来之前的协议一致）。
import { createCapabilityPackTool as createPackTool } from '../../../pack/src/tool.ts'
import { objectSchema, str, wrap } from '../../../kernel/src/tool-kit.ts'
import type { ToolDefinition } from '../../../kernel/src/tool-kit.ts'
import type { ToolDeps } from './deps.ts'

export function createCapabilityPackTool(deps: ToolDeps): ToolDefinition {
  return createPackTool({ packs: deps.capabilityPacks, wrap, schema: { objectSchema, str } })
}

// 子会话「彻底不可达」的唯一判定：被删 / 不是直接子级才算；协调者未加载不是孤儿
// （那条走 COORDINATOR_OFFLINE，调用方早在失败分支前就 return 了）。
//
// 工具层 `tools/task-message.js` 与面板 `panel-actions.js` 共用这一份。刻意做成**叶子模块**：
// 不 import `src/` 内任何东西，避免 tools ↔ panel 之间成环。
export const UNREACHABLE_CODES = new Set([
  'NOT_FOUND', 'SUBAGENT_NOT_FOUND', 'UNAUTHORIZED', 'CONTINUATION_UNAVAILABLE', 'UNSUPPORTED_CAPABILITY',
])

export const isUnreachable = error => {
  if (UNREACHABLE_CODES.has(error?.code)) return true
  const message = error?.message ?? ''
  if (/未找到协调者会话/.test(message)) return false
  return /not a direct child|does not exist|doesn't exist|not found|会话不存在|子会话不可达/i.test(message)
}

// 六个场景的人话文案（从 client/src/views.js 拆出；纯数据模块，不含 JSX / hooks）。
//
// 标题 ≤20 字、说明 ≤40 字单句；不用「台账/幂等/门控」这类黑话。
// 旧写法是行内确认条上的一串问句——「确认停止？」「确认交付完成？」「确认删除？」「确认退出协调者？」，
// 与按钮挤在同一排、没有「会怎样/能不能撤销」；现在统一成弹层标题 + 一句说明（口径见补丁 §7.11.2）。
type ConfirmCopyKey = 'stop' | 'close' | 'delete' | 'leave' | 'archive' | 'automation'

// 键集合是封闭的：具名键（.archive / .automation）直接可读，`someKind` 下标仍按未知键处理。
export const CONFIRM_COPY: Readonly<Record<string, [string, string]> & Record<ConfirmCopyKey, [string, string]>> = {
  stop: ['停止这个任务？', '会立刻结束子会话；记录保留，可重派。'],
  close: ['确认这条已交付？', '确认后立即完成，不能撤回。'],
  delete: ['删除这条任务？', '会清掉任务和消息，不能恢复。'],
  leave: ['退出协调者？', '不再当协调者，任务记录都保留。'],
  archive: ['归档这个组？', '只是从列表隐藏，随时可取消。'],
  automation: ['删除这条自动化？', '不再定时触发，已派任务不受影响。'],
}

// 客户端插件入口：注册 main 面板、侧栏「主会话」入口与回复底部协调者状态条。构建产物是 dist/client.js。
import { CoordinatorStatusChip } from './coordinator-status/component.tsx'
import { LauncherIcon, LauncherPanel, MAIN_PANEL_ID, openMain } from './launcher.tsx'
import type { HostCtx } from './types.ts'

export const inject = ['slots', 'layout', 'uiWorkspace']

export function apply(ctx: HostCtx): void {
  const clearPanel = () => ctx.layout.selectPanel(null)

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: MAIN_PANEL_ID,
    inject: () => ({ openMain: () => openMain(ctx), clearPanel }),
  }, LauncherPanel))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: MAIN_PANEL_ID,
    order: 5,
    label: () => '主会话',
  }, LauncherIcon))

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: 'orchestrator-coordinator-status',
    order: 20,
    inject: () => ({
      // 宿主切会话的唯一官方入口（uiWorkspace.openSession → replaceMain）；与侧栏「主会话」同一个调用。
      openSession: (sessionId: string) => ctx.uiWorkspace.openSession(sessionId),
    }),
  }, CoordinatorStatusChip))
}

// 客户端插件入口：注册 main 面板与侧栏「主会话」入口。构建产物是 dist/client.js。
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
}

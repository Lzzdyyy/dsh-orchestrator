// 只声明客户端实际用到的宿主最小接口；宿主服务形状变化时按可选能力降级。
export interface SessionsService {
  create?: (options: { workspaceId?: string; cwd?: string; agentPreset?: string }) => Promise<string>
}

export interface WorkspaceView {
  workspaceId?: string
  title?: string
  path?: string
}

export interface WorkspaceListSnapshot {
  items?: WorkspaceView[]
}

export interface WorkspacesService {
  list?: {
    getSnapshot?: () => WorkspaceListSnapshot | null | undefined
  }
}

export interface SlotService {
  inject(slot: string, run: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

export interface HostCtx {
  get?: (name: string) => unknown
  layout: { selectPanel: (key: string | null) => unknown }
  slots: SlotService
  uiWorkspace: { openSession: (target: string) => unknown }
}

export interface OpenMainResult {
  ok: boolean
  reason?: string
}

export interface LauncherPanelProps {
  openMain: () => Promise<OpenMainResult>
  clearPanel: () => unknown
}

export interface LauncherIconProps {
  size?: number
}

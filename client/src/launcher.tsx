// 左栏「主会话」入口：打开已有助理会话；没有就在「指挥舱」工作区新建一个。
import { useCallback, useEffect, useRef, useState } from 'react'
import { ASSISTANT_AGENT_PRESET } from './coordinator-status/constants.ts'
import type {
  HostCtx, LauncherIconProps, LauncherPanelProps, OpenMainResult,
  SessionsService, WorkspaceView, WorkspacesService,
} from './types.ts'

export const MAIN_PANEL_ID = 'orch-assistant-main'
// v2：丢弃指挥舱之前按 cwd 创建的旧会话 id，确保首次打开落在指挥舱。
export const MAIN_SESSION_KEY = 'dsh-orch.main-session.v2'
export const ASSISTANT_PRESET = ASSISTANT_AGENT_PRESET
export const CABIN_TITLE = '指挥舱'

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

const storage = (): Storage | undefined => {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

const readMainSession = (): string | undefined => {
  try {
    const id = storage()?.getItem(MAIN_SESSION_KEY)?.trim()
    return id === undefined || id === '' ? undefined : id
  } catch {
    return undefined
  }
}

const rememberMainSession = (sessionId: unknown): void => {
  if (typeof sessionId !== 'string' || sessionId === '') return
  try {
    storage()?.setItem(MAIN_SESSION_KEY, sessionId)
  } catch {
    // 隐私模式/配额不足时记不住，不影响本次打开。
  }
}

const serviceOf = <T,>(ctx: HostCtx, name: string): T | undefined => {
  try {
    return ctx.get?.(name) as T | undefined
  } catch {
    return undefined
  }
}

const cabinOf = (ctx: HostCtx): WorkspaceView | undefined => {
  const workspaces = serviceOf<WorkspacesService>(ctx, 'workspaces')
  try {
    const items = workspaces?.list?.getSnapshot?.()?.items ?? []
    return items.find(row => row.title === CABIN_TITLE)
      ?? items.find(row => /[\\/]state[\\/]orchestrator[\\/]workspace[\\/]?$/.test(row.path ?? ''))
  } catch {
    return undefined
  }
}

const openExisting = (ctx: HostCtx, sessionId: string): boolean => {
  try {
    ctx.uiWorkspace.openSession(sessionId)
    return true
  } catch {
    return false
  }
}

export const openMain = async (ctx: HostCtx): Promise<OpenMainResult> => {
  const stored = readMainSession()
  if (stored !== undefined && openExisting(ctx, stored)) return { ok: true }

  const cabin = cabinOf(ctx)
  const workspaceId = typeof cabin?.workspaceId === 'string' && cabin.workspaceId !== '' ? cabin.workspaceId : undefined
  if (workspaceId === undefined) {
    return { ok: false, reason: '指挥舱工作区尚未就绪，请稍后重试。' }
  }
  const sessions = serviceOf<SessionsService>(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.create !== 'function') {
    return { ok: false, reason: '宿主 sessions.create 不可用，无法创建助理会话。' }
  }
  try {
    const sessionId = await sessions.create({ workspaceId, agentPreset: ASSISTANT_PRESET })
    rememberMainSession(sessionId)
    ctx.uiWorkspace.openSession(sessionId)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: `创建助理会话失败：${errorText(error)}` }
  }
}

export function LauncherPanel({ openMain: open, clearPanel }: LauncherPanelProps) {
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)
  const run = useCallback(async () => {
    setError(null)
    const result = await open()
    if (result.ok) clearPanel()
    else setError(result.reason ?? '打开主会话失败')
  }, [open, clearPanel])
  useEffect(() => {
    if (started.current) return
    started.current = true
    void run()
  }, [run])
  return (
    <div style={{ padding: '64px 24px', textAlign: 'center' }}>
      <div style={{ fontSize: 14, color: 'var(--text-secondary, #888)' }}>
        {error === null ? '正在打开主会话…' : error}
      </div>
      {error === null ? null : (
        <button type="button" style={{ marginTop: 12 }} onClick={() => void run()}>重试</button>
      )}
    </div>
  )
}

// 与官方侧栏项同规格：盒子是 size × size 的正方形，墨迹在 viewBox 居中。
export function LauncherIcon({ size = 16 }: LauncherIconProps) {
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <path d="M12 3l9 9-9 9-9-9z" />
      <path d="M12 8.4l3.6 3.6-3.6 3.6-3.6-3.6z" />
    </svg>
  )
}

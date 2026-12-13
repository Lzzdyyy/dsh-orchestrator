// 空闲看门狗：协调者派出的子代理长时间没有活动时，向协调者投递一次提醒。
// 只提醒，不取消、不改任务状态；活动水位抬高后允许再次提醒。
import { randomUUID } from 'node:crypto'

export const DEFAULT_WATCHDOG_IDLE_MS = 15 * 60_000
export const DEFAULT_WATCHDOG_INTERVAL_MS = 5 * 60_000
const COORDINATOR_PRESET = 'orch-coordinator'
const MINUTE_MS = 60_000

/** 看门狗投递给父会话的消息（结构兼容 DSH 的 UserMessage）。 */
export interface WatchdogMessage {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: string; form: 'notice'; summary: string }
}

export interface WatchdogParent {
  followup(message: WatchdogMessage): void
}

export interface TrackedChild {
  id: string
  preset: string
  status: 'idle' | 'running'
  lastSeenAt: number
  parent: WatchdogParent
}

export type WatchdogEventHook = (event: string, handler: (...args: unknown[]) => void) => () => void

export interface WatchdogContext {
  on: WatchdogEventHook
  /**
   * 惰性取宿主 `agents` 服务：`subagent/start` 只把 info 传给监听器，
   * 父 agent 必须按 `info.parentSessionId` 反查（见宿主事件签名 `(this, info)`）。
   */
  agents?: () => unknown
  logger?: { warn?: (message: string) => unknown }
  effect?: (register: () => () => void) => unknown
  idleMs?: number
  intervalMs?: number
  now?: () => number
}

export interface StalledChild {
  id: string
  preset: string
  idleMs: number
  lastSeenAt: number
  parent: WatchdogParent
}

const fieldOf = (value: unknown, key: string): unknown =>
  value === null || typeof value !== 'object' ? undefined : (value as Record<string, unknown>)[key]

const idOf = (value: unknown): string | undefined => {
  const direct = fieldOf(value, 'id')
  if (typeof direct === 'string') return direct
  const id = fieldOf(fieldOf(value, 'agent'), 'id')
  return typeof id === 'string' ? id : undefined
}

const presetOf = (value: unknown): string | undefined => {
  const agent = fieldOf(value, 'agent') ?? value
  const preset = fieldOf(fieldOf(fieldOf(agent, 'session'), 'header'), 'agentPreset')
  return typeof preset === 'string' ? preset : undefined
}

const parentOf = (value: unknown): WatchdogParent | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  return typeof (value as { followup?: unknown }).followup === 'function' ? value as WatchdogParent : undefined
}

const statusOf = (value: unknown): string | undefined => {
  const status = fieldOf(value, 'status')
  return typeof status === 'string' ? status : undefined
}

/** 宿主 agents 服务：`get(共享 agent/session id)` 返回 live agent；形状不合就当未命中。 */
const agentById = (service: unknown, id: string): unknown => {
  const get = fieldOf(service, 'get')
  return typeof get === 'function' ? get.call(service, id) : undefined
}

/** 纯判定：running 且超过空闲阈值，且同一活动水位尚未提醒过。 */
export function findStalled(
  children: Iterable<TrackedChild>,
  now: number,
  idleMs: number,
  alerted: ReadonlyMap<string, number>,
): StalledChild[] {
  const stalled: StalledChild[] = []
  for (const child of children) {
    if (child.status !== 'running') continue
    const idle = now - child.lastSeenAt
    if (idle < idleMs || (alerted.get(child.id) ?? -1) >= child.lastSeenAt) continue
    stalled.push({ ...child, idleMs: idle })
  }
  return stalled
}

/** 提醒文案明确「只提醒不改状态」，避免协调者误以为看门狗已经动过任务。 */
export const watchdogMessage = (child: StalledChild): WatchdogMessage => {
  const minutes = Math.max(1, Math.round(child.idleMs / MINUTE_MS))
  const summary = `子代理 ${child.preset} 已 ${minutes} 分钟无活动`
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `[系统·空闲看门狗] ${summary}，可能卡住。用 list_agents 查看；需要追问用 send_message，确认走错方向用 interrupt_agent。看门狗只提醒，不取消、不改任务状态。`,
    }],
    source: { kind: 'orchestrator-watchdog', form: 'notice', summary },
  }
}

export interface Watchdog {
  scan: () => StalledChild[]
  stop: () => void
}

/** 接线：subagent/start 建档，活动事件更新水位，定时器只做纯判定与一次投递。 */
export function createWatchdog({
  on, agents, logger, effect, idleMs = DEFAULT_WATCHDOG_IDLE_MS,
  intervalMs = DEFAULT_WATCHDOG_INTERVAL_MS, now = () => Date.now(),
}: WatchdogContext): Watchdog {
  const children = new Map<string, TrackedChild>()
  const alerted = new Map<string, number>()
  const warn = (message: string): void => { try { logger?.warn?.(message) } catch { /* 忽略 */ } }
  const touch = (id: string | undefined, preset?: string): void => {
    if (id === undefined) return
    const child = children.get(id)
    if (child === undefined) return
    children.set(id, { ...child, lastSeenAt: now(), ...preset === undefined ? {} : { preset } })
  }

  let warnedNoAgents = false
  on('subagent/start', info => {
    const id = idOf(info)
    const parentSessionId = fieldOf(info, 'parentSessionId')
    if (id === undefined || typeof parentSessionId !== 'string') return
    // 宿主只以单个 info 调监听器；父 agent 按 parentSessionId 从 agents 服务反查。
    const service = agents?.()
    if (service === undefined || service === null) {
      if (!warnedNoAgents) {
        warnedNoAgents = true
        warn('orchestrator: agents 服务不可用，空闲看门狗无法解析父会话')
      }
      return
    }
    const parent = agentById(service, parentSessionId)
    const target = parentOf(parent)
    if (target === undefined || presetOf(parent) !== COORDINATOR_PRESET) return
    children.set(id, { id, preset: 'subagent', status: 'running', lastSeenAt: now(), parent: target })
  })
  on('subagent/end', info => {
    const id = idOf(info)
    if (id === undefined) return
    children.delete(id)
    alerted.delete(id)
  })
  on('agent/status', payload => {
    const id = idOf(payload)
    const child = id === undefined ? undefined : children.get(id)
    if (id === undefined || child === undefined) return
    if (statusOf(payload) === 'idle') children.set(id, { ...child, status: 'idle' })
    else touch(id, presetOf(payload))
  })
  on('agent/assistant-stream', payload => touch(idOf(payload), presetOf(payload)))
  on('tools/result', exec => touch(idOf(exec), presetOf(exec)))

  const scan = (): StalledChild[] => {
    const stalled = findStalled(children.values(), now(), idleMs, alerted)
    for (const child of stalled) {
      try {
        child.parent.followup(watchdogMessage(child))
        alerted.set(child.id, child.lastSeenAt)
      } catch (error) {
        warn(`orchestrator watchdog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return stalled
  }

  let timer: ReturnType<typeof setInterval> | undefined
  const stop = (): void => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
  scan()
  timer = setInterval(scan, intervalMs)
  timer.unref?.()
  effect?.(() => stop)
  return { scan, stop }
}

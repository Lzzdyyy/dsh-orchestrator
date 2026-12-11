// 观测事实（全部**只读**，失败一律降级为「未知」而不抛）：压力 / 日志体积 / 压缩次数 / 压缩能力探测。
import { stat } from 'node:fs/promises'
import { errorMessage } from '../../../kernel/src/util.ts'

/** 错误转可读文本（**不带 code 前缀**：这里的 degraded / warn 文案按原样给用户看）。 */
export const errorText = (error: unknown): string => errorMessage(error)

/** 时间戳归一：数字 / 数字串 → 毫秒；其余一律 null。 */
export const millisOf = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

/** 比例转百分比整数（文案用）；非数字 → null。 */
export const pct = (value: unknown): number | null =>
  (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : null)

/** settings 里的 JSON 串解析成对象；坏值 / 非对象一律 null（按「没写过」处理）。 */
export const parseObject = (value: unknown): Record<string, unknown> | null => {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

const MIB = 1024 * 1024

const positive = (value: unknown): number | null =>
  (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)

/** 宿主 compaction-basic 的默认压力比（读不到宿主实际配置时的兜底；只用于展示，不参与任何判定）。 */
const HOST_DEFAULT_THRESHOLD_RATIO = 0.8

/** 日志 stat 的结果（只读 size / mtime）。 */
export interface StatFileInfo {
  size?: unknown
  mtimeMs?: unknown
}

/** 日志 stat 的可注入替身。 */
export type StatFile = (path: string) => Promise<StatFileInfo>

/** 默认的日志文件 stat（单测可注入 statFile 替身）。 */
export const defaultStatFile: StatFile = async (path: string): Promise<StatFileInfo> => {
  const info = await stat(path)
  return { size: info.size, mtimeMs: info.mtimeMs }
}

/** 会话头（观测只需要 id / cwd）。 */
export interface SessionHeader {
  id?: unknown
  cwd?: unknown
}

/** 一个存活会话（`agent.session` / `ctx.sessions.get(id)`）；只读 header。 */
export interface SessionLike {
  header?: SessionHeader
  [key: string]: unknown
}

/** 宿主 tokenMeter 的最小结构面。 */
export interface TokenMeter {
  contextPressure: (session: unknown) => TokenPressure | null | undefined
}

/** tokenMeter.contextPressure 的返回形状。 */
export interface TokenPressure {
  pressureTokens?: unknown
  contextWindow?: unknown
}

/** 观测审计日志口。 */
export type ContextLog = (event: string, fields?: Record<string, unknown>) => void

/** 压力观测结果（`degraded` 说明哪些字段没读到）。 */
export interface ContextPressureResult {
  pressureTokens: number | null
  contextWindow: number | null
  ratio: number | null
  degraded: string[]
  error?: string
}

/** 读一次上下文压力的输入。 */
export interface ReadPressureOptions {
  session?: SessionLike | null
  tokenMeter?: TokenMeter | null
}

/**
 * 读一次上下文压力。**参数是 session 对象**（任意存活会话都能传，不绑死主会话）：
 * 以后要把观测范围扩到「所有存活会话」，只需要遍历 `ctx.sessions.list()` 逐个调用它。
 */
export function readContextPressure({ session, tokenMeter }: ReadPressureOptions = {}): ContextPressureResult {
  const degraded: string[] = []
  const result: ContextPressureResult = { pressureTokens: null, contextWindow: null, ratio: null, degraded }
  if (session === undefined || session === null) {
    degraded.push('session-missing')
    return result
  }
  if (tokenMeter === undefined || tokenMeter === null || typeof tokenMeter.contextPressure !== 'function') {
    degraded.push('token-meter-missing')
    return result
  }
  try {
    const pressure = tokenMeter.contextPressure(session)
    result.pressureTokens = typeof pressure?.pressureTokens === 'number' && Number.isFinite(pressure.pressureTokens)
      ? pressure.pressureTokens
      : null
    result.contextWindow = positive(pressure?.contextWindow)
    if (result.pressureTokens === null || result.contextWindow === null) degraded.push('pressure-unknown')
  } catch (error) {
    degraded.push('pressure-failed')
    result.error = errorText(error)
    return result
  }
  if (result.pressureTokens !== null && result.contextWindow !== null) {
    result.ratio = result.pressureTokens / result.contextWindow
  }
  return result
}

/** 宿主 sessionPersistence 的最小结构面（只 read locate）。 */
export interface PersistenceLike {
  locate: (target: { id: string; cwd: string }) => { path?: unknown } | null | undefined
}

/** 日志体积观测结果。 */
export interface LogSizeResult {
  logMiB: number | null
  logPath: string | null
  degraded: string | null
}

/** 日志体积观测的输入。 */
export interface ReadLogSizeOptions {
  session?: SessionLike | null
  persistence?: PersistenceLike | null
  statFile?: StatFile
}

/**
 * 读主会话日志体积（压缩后大小，MiB）。失败 = 未知（null），不按 0 算。
 */
export async function readLogSize({
  session,
  persistence,
  statFile = defaultStatFile,
}: ReadLogSizeOptions = {}): Promise<LogSizeResult> {
  const header = session?.header
  if (persistence === undefined || persistence === null || typeof persistence.locate !== 'function') {
    return { logMiB: null, logPath: null, degraded: 'persistence-missing' }
  }
  if (typeof header?.id !== 'string' || typeof header?.cwd !== 'string') {
    return { logMiB: null, logPath: null, degraded: 'header-missing' }
  }
  try {
    const located = persistence.locate({ id: header.id, cwd: header.cwd })
    const path = located?.path
    if (typeof path !== 'string' || path === '') throw new Error('locate 没有返回日志路径')
    const info = await statFile(path)
    if (typeof info?.size !== 'number' || !Number.isFinite(info.size)) throw new Error('stat 没有返回 size')
    return { logMiB: info.size / MIB, logPath: path, degraded: null }
  } catch (error) {
    return { logMiB: null, logPath: null, degraded: errorText(error) }
  }
}

/** 宿主压缩事件的一行。 */
export interface SessionEvent {
  type?: unknown
  data?: {
    turn?: unknown
    shadowedTokenCount?: unknown
    [key: string]: unknown
  }
  time?: unknown
  [key: string]: unknown
}

/** observeSession 的返回（只读 events；`Symbol.dispose` 释放观测）。 */
export interface ObservedSession {
  events?: unknown[]
  [Symbol.dispose]?: () => void
}

/** 宿主 sessionQuery 的最小结构面。 */
export interface SessionQueryLike {
  observeSession: (sessionId: string, options?: { projectionMode?: string }) => Promise<ObservedSession | null | undefined>
}

/** 压缩次数统计。 */
export interface CompactionStats {
  manual: number | null
  auto: number | null
  lastAt: number | null
  lastKind: 'manual' | 'auto' | null
  lastShadowedTokens: number | null
  degraded: string | null
}

/** 压缩统计的输入。 */
export interface ReadCompactionStatsOptions {
  sessionId?: unknown
  sessionQuery?: SessionQueryLike | null
  log?: ContextLog
}

/**
 * 从会话事件里数压缩次数（`compaction/start` 的 `data.turn`：null = 手动、数字 = 宿主自动）。
 * 数据来自宿主 `sessionQuery.observeSession()`（live 优先，非存活会话也能读，代价是一次日志装载）。
 * 失败只降级为「未知」，绝不影响面板其它分区。
 */
export async function readCompactionStats({
  sessionId,
  sessionQuery,
  log = () => {},
}: ReadCompactionStatsOptions = {}): Promise<CompactionStats> {
  const empty: CompactionStats = {
    manual: null, auto: null, lastAt: null, lastKind: null, lastShadowedTokens: null, degraded: null,
  }
  if (typeof sessionId !== 'string' || sessionId === '') return { ...empty, degraded: 'no-session' }
  if (sessionQuery === undefined || sessionQuery === null || typeof sessionQuery.observeSession !== 'function') {
    return { ...empty, degraded: 'session-query-missing' }
  }
  let observation: ObservedSession | null | undefined
  try {
    observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
    const events: unknown[] = Array.isArray(observation?.events) ? observation.events : []
    let manual = 0
    let auto = 0
    let lastAt: number | null = null
    let lastKind: 'manual' | 'auto' | null = null
    let lastShadowedTokens: number | null = null
    for (const raw of events) {
      const event = typeof raw === 'object' && raw !== null ? raw as SessionEvent : null
      if (event?.type === 'compaction/start') {
        if (event.data?.turn === null || event.data?.turn === undefined) manual += 1
        else auto += 1
        lastAt = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : lastAt
        lastKind = event.data?.turn === null || event.data?.turn === undefined ? 'manual' : 'auto'
        lastShadowedTokens = null
      } else if (event?.type === 'compaction/summary') {
        if (typeof event.data?.shadowedTokenCount === 'number' && Number.isFinite(event.data.shadowedTokenCount)) {
          lastShadowedTokens = event.data.shadowedTokenCount
        }
      }
    }
    return { manual, auto, lastAt, lastKind, lastShadowedTokens, degraded: null }
  } catch (error) {
    log('main.context.compaction-stats.failed', { detail: { sessionId, error: errorText(error) } })
    return { ...empty, degraded: errorText(error) }
  } finally {
    try { observation?.[Symbol.dispose]?.() } catch { /* 释放失败不阻断 */ }
  }
}

/** 宿主 agentPresets 的最小结构面（只 read serviceFor）。 */
export interface AgentPresetsLike {
  serviceFor: (agent: unknown, name: string) => unknown
}

/** 压缩能力探测结果（只读；不触发任何压缩）。 */
export interface CompactionProbe {
  available: boolean
  compactNow: boolean
  thresholdRatio: number
  thresholdSource: string
  auto: boolean | null
  reason: string | null
}

/** 压缩能力探测的输入。 */
export interface ProbeCompactionOptions {
  agent?: unknown
  agentPresets?: AgentPresetsLike | null
  tokenMeter?: TokenMeter | null
}

/** 宿主编译引擎暴露的只读配置。 */
interface CompactionEngineConfig {
  thresholdRatio?: unknown
  auto?: unknown
}

/** 宿主编译引擎对象。 */
interface CompactionEngine {
  compactNow?: unknown
  config?: CompactionEngineConfig | null
}

/**
 * 只读探测压缩能力（**不触发任何动作**）：`serviceFor(agent,'compaction')` 是否取到实例、
 * `compactNow` 是否存在、能否读到宿主自己的 `thresholdRatio` / `auto`。
 *
 * 事实依据（rc.5）：`BasicCompactionEngine` 有 public `readonly config: ResolvedConfig`
 * （dsh-compaction-basic/src/index.ts:129-130，含 thresholdRatio/auto，见 src/types.ts:59-73）；
 * cordis 的 Service 不加 invoke 时注册的就是原对象（cordis/src/service.ts:45-58）——
 * **真机未验证**，读不到就退回默认值并注明来源。
 */
export function probeCompaction({
  agent,
  agentPresets,
  tokenMeter,
}: ProbeCompactionOptions = {}): CompactionProbe {
  const result: CompactionProbe = {
    available: false,
    compactNow: false,
    thresholdRatio: HOST_DEFAULT_THRESHOLD_RATIO,
    thresholdSource: 'assumed-default',
    auto: null,
    reason: null,
  }
  if (agent === undefined || agent === null) return { ...result, reason: 'no-agent' }
  if (agentPresets === undefined || agentPresets === null || typeof agentPresets.serviceFor !== 'function') {
    return { ...result, reason: 'agent-presets-missing' }
  }
  let engine: unknown
  try {
    engine = agentPresets.serviceFor(agent, 'compaction')
  } catch (error) {
    return { ...result, reason: `service-for-failed: ${errorText(error)}` }
  }
  if (engine === undefined || engine === null) return { ...result, reason: 'compaction-not-mounted' }
  const mounted = engine as CompactionEngine
  result.available = true
  result.compactNow = typeof mounted.compactNow === 'function'
  try {
    const hostConfig = mounted.config
    if (typeof hostConfig?.thresholdRatio === 'number' && Number.isFinite(hostConfig.thresholdRatio) && hostConfig.thresholdRatio > 0) {
      result.thresholdRatio = hostConfig.thresholdRatio
      result.thresholdSource = 'host'
    } else {
      result.thresholdSource = 'assumed-default(host-field-missing)'
    }
    if (typeof hostConfig?.auto === 'boolean') result.auto = hostConfig.auto
  } catch (error) {
    result.thresholdSource = `assumed-default(read-failed: ${errorText(error)})`
  }
  if (tokenMeter === undefined || tokenMeter === null || typeof tokenMeter.contextPressure !== 'function') {
    result.reason = 'token-meter-missing'
  }
  return result
}

// 观测事实（全部**只读**，失败一律降级为「未知」而不抛）：压力 / 日志体积 / 压缩次数 / 压缩能力探测。
import { stat } from 'node:fs/promises'
import { errorText } from './coerce.js'

const MIB = 1024 * 1024

const positive = value => (Number.isFinite(value) && value > 0 ? value : null)

/** 宿主 compaction-basic 的默认压力比（读不到宿主实际配置时的兜底；只用于展示，不参与任何判定）。 */
export const HOST_DEFAULT_THRESHOLD_RATIO = 0.8

/** 默认的日志文件 stat（单测可注入 statFile 替身）。 */
export const defaultStatFile = async path => {
  const info = await stat(path)
  return { size: info.size, mtimeMs: info.mtimeMs }
}

/**
 * 读一次上下文压力。**参数是 session 对象**（任意存活会话都能传，不绑死主会话）：
 * 以后要把观测范围扩到「所有存活会话」，只需要遍历 `ctx.sessions.list()` 逐个调用它。
 * @param {object} opts
 * @param {object} [opts.session] 存活会话（`agent.session` / `ctx.sessions.get(id)`）
 * @param {object} [opts.tokenMeter] 平台 tokenMeter 服务
 * @returns {{pressureTokens:number|null, contextWindow:number|null, ratio:number|null, degraded:string[]}}
 */
export function readContextPressure({ session, tokenMeter } = {}) {
  const degraded = []
  const result = { pressureTokens: null, contextWindow: null, ratio: null, degraded }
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
    result.pressureTokens = Number.isFinite(pressure?.pressureTokens) ? pressure.pressureTokens : null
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

/**
 * 读主会话日志体积（压缩后大小，MiB）。失败 = 未知（null），不按 0 算。
 * @returns {Promise<{logMiB:number|null, logPath:string|null, degraded:string|null}>}
 */
export async function readLogSize({ session, persistence, statFile = defaultStatFile } = {}) {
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
    if (!Number.isFinite(info?.size)) throw new Error('stat 没有返回 size')
    return { logMiB: info.size / MIB, logPath: path, degraded: null }
  } catch (error) {
    return { logMiB: null, logPath: null, degraded: errorText(error) }
  }
}

/**
 * 从会话事件里数压缩次数（`compaction/start` 的 `data.turn`：null = 手动、数字 = 宿主自动）。
 * 数据来自宿主 `sessionQuery.observeSession()`（live 优先，非存活会话也能读，代价是一次日志装载）。
 * 失败只降级为「未知」，绝不影响面板其它分区。
 */
export async function readCompactionStats({ sessionId, sessionQuery, log = () => {} } = {}) {
  const empty = { manual: null, auto: null, lastAt: null, lastKind: null, lastShadowedTokens: null, degraded: null }
  if (typeof sessionId !== 'string' || sessionId === '') return { ...empty, degraded: 'no-session' }
  if (sessionQuery === undefined || sessionQuery === null || typeof sessionQuery.observeSession !== 'function') {
    return { ...empty, degraded: 'session-query-missing' }
  }
  let observation
  try {
    observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
    const events = Array.isArray(observation?.events) ? observation.events : []
    let manual = 0
    let auto = 0
    let lastAt = null
    let lastKind = null
    let lastShadowedTokens = null
    for (const event of events) {
      if (event?.type === 'compaction/start') {
        if (event.data?.turn === null || event.data?.turn === undefined) manual += 1
        else auto += 1
        lastAt = Number.isFinite(event.time) ? event.time : lastAt
        lastKind = event.data?.turn === null || event.data?.turn === undefined ? 'manual' : 'auto'
        lastShadowedTokens = null
      } else if (event?.type === 'compaction/summary') {
        if (Number.isFinite(event.data?.shadowedTokenCount)) lastShadowedTokens = event.data.shadowedTokenCount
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

/**
 * 只读探测压缩能力（**不触发任何动作**）：`serviceFor(agent,'compaction')` 是否取到实例、
 * `compactNow` 是否存在、能否读到宿主自己的 `thresholdRatio` / `auto`。
 *
 * 事实依据（rc.5）：`BasicCompactionEngine` 有 public `readonly config: ResolvedConfig`
 * （dsh-compaction-basic/src/index.ts:129-130，含 thresholdRatio/auto，见 src/types.ts:59-73）；
 * cordis 的 Service 不加 invoke 时注册的就是原对象（cordis/src/service.ts:45-58）——
 * **真机未验证**，读不到就退回默认值并注明来源。
 */
export function probeCompaction({ agent, agentPresets, tokenMeter } = {}) {
  const result = {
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
  let engine
  try {
    engine = agentPresets.serviceFor(agent, 'compaction')
  } catch (error) {
    return { ...result, reason: `service-for-failed: ${errorText(error)}` }
  }
  if (engine === undefined || engine === null) return { ...result, reason: 'compaction-not-mounted' }
  result.available = true
  result.compactNow = typeof engine.compactNow === 'function'
  try {
    const hostConfig = engine.config
    if (Number.isFinite(hostConfig?.thresholdRatio) && hostConfig.thresholdRatio > 0) {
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

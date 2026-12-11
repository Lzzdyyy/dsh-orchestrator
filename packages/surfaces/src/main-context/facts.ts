// 观测事实（只读，失败一律降级为「未知」而不抛）：只保留压力读取，供提醒判定使用。
import { errorMessage, parseJsonValue } from '../../../kernel/src/util.ts'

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
  const parsed = parseJsonValue(value)
  return parsed !== null && parsed !== undefined && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
}

const positive = (value: unknown): number | null =>
  (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)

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
 * 读一次上下文压力。**参数是 session 对象**（任意存活会话都能传，不绑死主会话）。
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

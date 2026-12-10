// 结构化日志：$DSH_HOME/state/orchestrator/<subdir>/<prefix>-YYYY-MM-DD.jsonl
// 默认 logs/orchestrator-*（运行日志）；交接契约（P2-3 / src/handoff.ts）用 handoff/handoff-*，
// 两边共用同一套「按天分文件 + 超 maxBytes 换新 + 保留 N 天」的实现，避免两份轮转逻辑漂移。
// 写失败只 warn 一次，不影响主流程。
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { isObject, pad } from './util.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const dateKey = (ms: number): string => {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const truncate = (value: unknown, max = 80): unknown => typeof value === 'string' && value.length > max
  ? `${value.slice(0, max)}…`
  : value

const sanitize = (detail: unknown): Record<string, unknown> => {
  if (detail === null || typeof detail !== 'object') return {}
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(detail)) {
    if (key === 'user_verbatim' || key === 'verbatim') continue
    clean[key] = key === 'goal' || key === 'summary' ? truncate(value) : value
  }
  return clean
}

const escapeRegExp = (value: unknown): string => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 结构化 JSONL 写入器（`log` 追加一行；`pathForDay` 只为测试/诊断给出当天的文件路径）。 */
export interface Logger {
  /** 字段袋：`taskId` / `sessionId` / `agentId` 原样透传，`detail` 先脱敏再落盘；非对象值按空袋。 */
  log: (event: string, fields?: object) => void
  pathForDay: (day?: string) => string
}

/** `createLogger` 的可注入依赖（缺省值即产线口径；测试可注入 `now` / 临时 `stateDir`）。 */
export interface LoggerOptions {
  stateDir: string
  maxBytes?: number
  keepDays?: number
  now?: () => number
  onWarn?: (message: string) => void
  /** 子目录 / 文件名前缀：默认是运行日志；交接事件用 handoff/ + handoff-。 */
  subdir?: string
  filePrefix?: string
}

export function createLogger({
  stateDir,
  maxBytes = 5 * 1024 * 1024,
  keepDays = 7,
  now = Date.now,
  onWarn = () => {},
  subdir = 'logs',
  filePrefix = 'orchestrator',
}: LoggerOptions): Logger {
  const dir = join(stateDir, subdir)
  const namePattern = new RegExp(`^${escapeRegExp(filePrefix)}-(\\d{4}-\\d{2}-\\d{2})(?:\\.\\d+)?\\.jsonl$`)
  let warned = false
  let currentDay = ''
  let currentIndex = 0

  const warnOnce = (error: unknown): void => {
    if (warned) return
    warned = true
    onWarn(`dsh-orchestrator: 日志写入失败：${errorTextOf(error)}`)
  }

  const cleanup = (day: string): void => {
    if (!existsSync(dir)) return
    const cutoff = new Date(`${day}T00:00:00`).getTime() - (keepDays - 1) * DAY_MS
    for (const name of readdirSync(dir)) {
      const match = namePattern.exec(name)
      if (match === null) continue
      const created = new Date(`${match[1]}T00:00:00`).getTime()
      if (created < cutoff) {
        try { unlinkSync(join(dir, name)) } catch { /* 删不掉不影响日志 */ }
      }
    }
  }

  const ensureDay = (): void => {
    const day = dateKey(now())
    if (day === currentDay) return
    currentDay = day
    currentIndex = 0
    try {
      mkdirSync(dir, { recursive: true })
      cleanup(day)
    } catch (error) {
      warnOnce(error)
    }
  }

  const fileFor = (bytes: number): string => {
    for (;;) {
      const name = currentIndex === 0
        ? `${filePrefix}-${currentDay}.jsonl`
        : `${filePrefix}-${currentDay}.${currentIndex + 1}.jsonl`
      const file = join(dir, name)
      let size = 0
      try {
        if (existsSync(file)) size = statSync(file).size
      } catch { /* 读不到大小就当空文件 */ }
      if (size + bytes <= maxBytes) return file
      currentIndex += 1
    }
  }

  return {
    log(event, fields = {}) {
      const bag = isObject(fields) ? fields : {}
      const line = JSON.stringify({
        at: new Date(now()).toISOString(),
        event,
        ...(bag.taskId === undefined ? {} : { taskId: bag.taskId }),
        ...(bag.sessionId === undefined ? {} : { sessionId: bag.sessionId }),
        ...(bag.agentId === undefined ? {} : { agentId: bag.agentId }),
        detail: sanitize(bag.detail ?? {}),
      })
      const bytes = Buffer.byteLength(line, 'utf8') + 1
      try {
        ensureDay()
        appendFileSync(fileFor(bytes), `${line}\n`, 'utf8')
      } catch (error) {
        warnOnce(error)
      }
    },
    pathForDay(day = dateKey(now())) {
      return join(dir, `${filePrefix}-${day}.jsonl`)
    },
  }
}

/** 错误消息（非 Error 值原样转文本，避免日志层依赖 util 的业务口径）。 */
const errorTextOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

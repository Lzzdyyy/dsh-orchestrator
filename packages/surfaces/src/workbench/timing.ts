import { pad, text } from '../../../kernel/src/util.ts'

/** 宿主 `ScheduleTiming` 的白名单形状（只允许每天/每周/cron，rrule 直通）。 */
export type ScheduleTiming =
  | { kind: 'daily'; daily: { time: string; time_zone: string } }
  | { kind: 'weekly'; weekly: { time: string; time_zone: string; weekdays: number[] } }
  | { kind: 'cron'; cron: { expression: string; time_zone: string } }
  | { kind: 'rrule'; rrule: string }

/** 面板时间选择器发来的原始输入（字段按 unknown 收窄）。 */
export interface TimingInput {
  time_zone?: unknown
  kind?: unknown
  time?: unknown
  weekdays?: unknown
  expression?: unknown
  rrule?: unknown
}

/** 归一结果：成功给宿主 timing，失败给可读原因。 */
export type TimingResult =
  | { ok: true; timing: ScheduleTiming }
  | { ok: false; reason: string }

/** 本地时区名（宿主没有 zone 服务；与日报 `digest.ts` 同口径，取系统时区）。 */
export function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** `HH:MM` / `HH:MM:SS` → 宿主要求的 `HH:MM:SS.SSS`；非法返回 null。 */
function normalizeTime(value: unknown): string | null {
  const match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text(value))
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] === undefined ? 0 : Number(match[3])
  if (!(hour <= 23 && minute <= 59 && second <= 59)) return null
  return `${pad(hour)}:${pad(minute)}:${pad(second)}.000`
}

const CRON_FIELD = /^[0-9*/,LW#-]+$/i

/**
 * 把面板发来的时间选择器归一成宿主 `ScheduleTiming`（**只允许**白名单三种 + rrule 直通）。
 */
export function normalizeTiming(input: unknown, { zone }: { zone?: unknown } = {}): TimingResult {
  const raw: TimingInput = typeof input === 'object' && input !== null ? input as TimingInput : {}
  const timeZone = text(raw.time_zone) || text(zone) || localZone()
  const kind = text(raw.kind)
  if (kind === 'daily') {
    const time = normalizeTime(raw.time)
    if (time === null) return { ok: false, reason: '每天触发需要一个 HH:MM 时间' }
    return { ok: true, timing: { kind: 'daily', daily: { time, time_zone: timeZone } } }
  }
  if (kind === 'weekly') {
    const time = normalizeTime(raw.time)
    if (time === null) return { ok: false, reason: '每周触发需要一个 HH:MM 时间' }
    const weekdaysRaw: unknown[] = Array.isArray(raw.weekdays) ? raw.weekdays : []
    const weekdays = [...new Set(weekdaysRaw.map(Number))]
      .filter(day => Number.isSafeInteger(day) && day >= 1 && day <= 7).sort((a, b) => a - b)
    if (weekdays.length === 0) return { ok: false, reason: '每周触发至少要选一天（周一到周日）' }
    return { ok: true, timing: { kind: 'weekly', weekly: { time, time_zone: timeZone, weekdays } } }
  }
  if (kind === 'cron') {
    const expression = text(raw.expression).split(/\s+/).filter(Boolean)
    if (expression.length !== 5 || expression.some(field => !CRON_FIELD.test(field))) {
      return { ok: false, reason: 'cron 需要 5 段（分 时 日 月 周），例如 0 9 * * 1-5' }
    }
    return { ok: true, timing: { kind: 'cron', cron: { expression: expression.join(' '), time_zone: timeZone } } }
  }
  if (kind === 'rrule') {
    const rrule = text(raw.rrule).replace(/\s+/g, ' ')
    if (!/^FREQ=/i.test(rrule)) return { ok: false, reason: 'rrule 需要以 FREQ= 开头，例如 FREQ=DAILY' }
    return { ok: true, timing: { kind: 'rrule', rrule } }
  }
  return { ok: false, reason: '支持的触发方式：每天 / 每周 / cron / rrule' }
}

const WEEKDAY_TEXT = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** 人类可读的触发规则（面板与工具返回共用；不从宿主读，避免两处文案漂移）。 */
export function timingText(timing: unknown): string {
  if (timing === null || typeof timing !== 'object') return '（未知节奏）'
  const record = timing as {
    kind?: unknown
    daily?: { time?: unknown } | null
    weekly?: { time?: unknown; weekdays?: unknown } | null
    cron?: { expression?: unknown } | null
    rrule?: unknown
  }
  if (record.kind === 'daily' && record.daily) {
    const time = String(record.daily.time ?? '').slice(0, 5)
    return `每天 ${time || '--:--'}`
  }
  if (record.kind === 'weekly' && record.weekly) {
    const time = String(record.weekly.time ?? '').slice(0, 5)
    const days = Array.isArray(record.weekly.weekdays)
      ? record.weekly.weekdays.map(day => WEEKDAY_TEXT[Number(day) - 1] ?? `周${day}`).join('、')
      : ''
    return `每${days} ${time || '--:--'}`
  }
  if (record.kind === 'cron' && record.cron) return `cron ${String(record.cron.expression ?? '')}`
  if (record.kind === 'rrule') return `rrule ${String(record.rrule ?? '')}`
  return '（未知节奏）'
}

/** 到期话术的输入（组/任务引用 + 可选「要做什么」）。 */
export interface DefaultPromptInput {
  kind?: unknown
  refId?: unknown
  what?: unknown
}

/** 到期发给协调者的话术：只描述意图（交给协调者自己 task_list 核对后 task_create）。 */
export function defaultPrompt({ kind, refId, what = '' }: DefaultPromptInput = {}): string {
  const ask = text(what) === '' ? '推进这里还没完成的事' : text(what)
  if (kind === 'group') {
    const group = text(refId).replace(/[\r\n]+/g, ' ')
    return [
      `到点了：请处理任务组「${group}」——${ask}。`,
      `先 task_list({ group: '${group}' }) 看组内现状，只补需要推进的任务（task_create({ group: '${group}', ... })），已存在或已完成的不重复派；没有要做的就只回一句「无需派单」。`,
    ].join('\n')
  }
  if (kind === 'task') {
    return `到点了：请跟进任务 ${text(refId)}——${ask}。先 task_status 看进展，需要续派用 task_message，不要新建重复任务；不需要动作就只回一句「无需派单」。`
  }
  return `到点了：${ask}。先 task_list({ view: 'inbox' }) 与 task_list 看现状，只补需要推进的任务（task_create），已存在的不重复派；没有要做的就只回一句「无需派单」。`
}

/** 宿主时间戳字符串 → 毫秒；空值/非法值返回 null。 */
export const parseStamp = (value: unknown): number | null => {
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

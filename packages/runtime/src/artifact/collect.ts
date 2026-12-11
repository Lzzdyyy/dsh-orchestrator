// 从 DSH 的 workspaceChanges 摘要里收集任务改动文件（artifact/collect）。
//
// 平台在每回合 stopping 时追加一条 `workspace/changes` 事件，摘要服务
// `workspaceChanges.summary(sessionId, seq)` 只对仍然存活的会话可读。这里不猜
// 文件名：遍历子会话自己的事件，逐条取摘要，按绝对路径去重合并。
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { sessionEventsOf, type SessionEvent } from '../../../kernel/src/session-events.ts'

/** 产物库单任务上限（与 ledger.MAX_TASK_ARTIFACTS 对齐；本模块不反向依赖 ledger）。 */
const MAX_AUTO_ARTIFACTS = 50

/** 收集到的一条产物。 */
export interface CollectedArtifact {
  path: string
  label: string
  exists: boolean
}

/** 一次收集的结果。 */
export interface CollectArtifactsResult {
  artifacts: CollectedArtifact[]
  turns: number
  omitted: number
}

/** 子会话 `workspace/changes` 事件（`seq` 已判为有限数字）。 */
export interface ChangedEvent extends SessionEvent {
  type: 'workspace/changes'
  seq: number
}

/** workspaceChanges 摘要服务（外部能力，方法可选）。 */
export interface WorkspaceChangesService {
  summary?: (sessionId: string | undefined, seq: number) => unknown
}

/** 摘要的一回合（字段按 unknown 收窄）。 */
export interface WorkspaceTurnSummary {
  cwd?: unknown
  files?: unknown
}

/** 摘要里的一条文件（字段按 unknown 收窄）。 */
export interface WorkspaceFileSummary {
  path?: unknown
  binary?: unknown
  oversized?: unknown
  added?: unknown
  deleted?: unknown
}

/** `collectWorkspaceArtifacts` 的入参。 */
export interface CollectArtifactsOptions {
  session?: unknown
  workspaceChanges?: WorkspaceChangesService | null
  fallbackCwd?: unknown
  max?: unknown
  events?: unknown
  summaryFor?: (seq: number) => unknown
}

const existsAt = (path: string): boolean => {
  try {
    const stats = statSync(path)
    return stats.isFile() || stats.isDirectory()
  } catch {
    return false
  }
}

const fileOf = (file: unknown): WorkspaceFileSummary =>
  file !== null && typeof file === 'object' ? file as WorkspaceFileSummary : {}

const labelOf = (file: WorkspaceFileSummary): string => {
  if (file.binary === true) return '二进制文件'
  if (file.oversized === true) return '大文件'
  const added = Number.isFinite(file.added) ? file.added as number : 0
  const deleted = Number.isFinite(file.deleted) ? file.deleted as number : 0
  return added === 0 && deleted === 0 ? '有改动' : `+${added}/-${deleted}`
}

/** 子会话自己的 `workspace/changes` 事件；读通道不可用等同于「没有事件」。 */
export function changedEventsOf(session: unknown): ChangedEvent[] {
  const events = (sessionEventsOf(session) ?? [])
    .filter(event => event?.type === 'workspace/changes' && Number.isFinite(event.seq))
  return events as ChangedEvent[]
}

/**
 * 汇总一个子会话所有回合的改动文件。
 *
 * - `path` 用摘要里的 cwd 解析成绝对路径（摘要在 cwd 内给相对路径，cwd 外给绝对路径）；
 * - 同一文件在多个回合出现时按路径去重，保留最后一次的计数标签；
 * - 服务缺失、会话不存在、摘要已随会话释放都只返回空结果，不让回报失败。
 * - `events` / `summaryFor` 可选：调用方已取好事件数组、且要复用同一份摘要取值时传入，
 *   避免同一个会话被重复遍历、同一个 seq 被重复问一次（否则按原判据自行取）。
 *
 * @returns {{ artifacts: Array<{path: string, label: string, exists: boolean}>, turns: number, omitted: number }}
 */
export function collectWorkspaceArtifacts({ session, workspaceChanges, fallbackCwd, max = MAX_AUTO_ARTIFACTS, events, summaryFor }: CollectArtifactsOptions = {}): CollectArtifactsResult {
  const empty: CollectArtifactsResult = { artifacts: [], turns: 0, omitted: 0 }
  const sessionId = session !== null && typeof session === 'object' && 'id' in session
    ? (session as { id?: unknown }).id
    : undefined
  // 注入 `summaryFor` 时由调用方负责「可读性」判定；否则保持原判据（服务缺席/会话不存在都返回空）。
  if (typeof summaryFor !== 'function' && (workspaceChanges === null || workspaceChanges === undefined || typeof workspaceChanges.summary !== 'function')) return empty
  if (sessionId === undefined || sessionId === null) return empty
  const service = workspaceChanges
  const source = Array.isArray(events) ? events as ChangedEvent[] : changedEventsOf(session)
  const readSummary: (seq: number) => unknown = typeof summaryFor === 'function'
    ? summaryFor
    : seq => {
        if (service === null || service === undefined || typeof service.summary !== 'function') return undefined
        try {
          return service.summary(String(sessionId), seq)
        } catch {
          return undefined
        }
      }
  const byPath = new Map<string, CollectedArtifact>()
  let turns = 0
  for (const event of source) {
    const summary = readSummary(event.seq)
    if (summary === null || summary === undefined) continue
    turns += 1
    const turn = summary as WorkspaceTurnSummary
    const cwd = typeof turn.cwd === 'string' && turn.cwd !== '' ? turn.cwd : fallbackCwd
    const files: unknown[] = Array.isArray(turn.files) ? turn.files : []
    for (const item of files) {
      const file = fileOf(item)
      const raw = typeof file.path === 'string' ? file.path.trim() : ''
      if (raw === '') continue
      let absolute: string
      if (isAbsolute(raw)) absolute = raw
      else if (typeof cwd === 'string' && cwd !== '') absolute = resolve(cwd, raw)
      else continue
      byPath.set(absolute, { path: absolute, label: labelOf(file), exists: existsAt(absolute) })
    }
  }
  const all = [...byPath.values()]
  const limit = Math.max(1, Math.floor(Number.isFinite(max) ? max as number : MAX_AUTO_ARTIFACTS))
  return {
    artifacts: all.slice(0, limit),
    turns,
    omitted: Math.max(0, all.length - limit),
  }
}

/** 读出元素上的 `path` 字符串（非对象/非字符串一律视为没有）。 */
const pathOf = (item: unknown): unknown =>
  item !== null && typeof item === 'object' && 'path' in item ? (item as { path?: unknown }).path : undefined

/** 只把当前产物里没有的路径追加进去（保留显式产物的标签，不覆盖）。 */
export function appendMissingArtifacts(current: unknown, incoming: unknown): unknown[] {
  const existing = new Set<string>()
  for (const item of Array.isArray(current) ? current : []) {
    const path = pathOf(item)
    if (typeof path === 'string' && path !== '') existing.add(path)
  }
  return (Array.isArray(incoming) ? incoming : [])
    .filter(item => {
      const path = pathOf(item)
      return typeof path === 'string' && path !== '' && !existing.has(path)
    })
}

// 观测 + 提醒面：`createContextObserver`（唯一提醒出口，**不代压、不自动切换**）。
import type { DatabaseSync } from 'node:sqlite'
import { deleteSetting, getSetting, setSetting } from '../../../runtime/src/ledger.ts'
import { statusesWith } from '../../../kernel/src/status-facts.ts'
import {
  defaultStatFile, errorText, millisOf, parseObject, pct, probeCompaction, readCompactionStats, readContextPressure, readLogSize,
} from './facts.ts'
import type {
  AgentPresetsLike, CompactionProbe, CompactionStats, ContextLog, ContextPressureResult, PersistenceLike,
  SessionLike, SessionQueryLike, StatFile, TokenMeter,
} from './facts.ts'

// ── 压力提醒：阈值常量 + 去重状态读写 + 判定（`decideAlert` 是纯函数） ───────────

/** 压力提醒的去重状态（只存这一条事实，不存判定结论）。 */
export const MAIN_CONTEXT_ALERT_KEY = 'main_context_alert'

/** 提醒阈值默认值 / 区间（与 src/config-fields.js 的字段规格同源，由单测守）。 */
export const CONTEXT_PRESSURE_THRESHOLD_DEFAULT = 0.4
export const CONTEXT_PRESSURE_THRESHOLD_MIN = 0.1
export const CONTEXT_PRESSURE_THRESHOLD_MAX = 0.95

/** band 步长与滞回：0.4 → 0.5 → 0.6 各问一次；回落到 阈值−0.05 才重新武装。 */
const ALERT_BAND_STEP = 0.1
const ALERT_HYSTERESIS = 0.05

/**
 * 「有任务在跑就不要换主会话」的状态集合（t-a79e12d8）：`active` 能力去掉 `delivered`
 *（已交付待确认，子会话已结束，没有回报会再投回主会话）。
 */
export const DEFERRED_TASK_STATUSES = Object.freeze(
  statusesWith('active').filter(status => status !== 'delivered'),
)

/** 问题卡三个选项（label 就是答案值，改文案时同步 src/copy.ts 与文档）。 */
export const ALERT_OPTION_CREATE = '新建协调者会话'
export const ALERT_OPTION_CONTINUE = '继续当前会话'
export const ALERT_OPTION_LATER = '稍后再说'

/** 提醒去重状态（settings `main_context_alert` 的一行）。 */
export interface AlertState {
  at: number | null
  ratio: number | null
  band: number | null
  state: string
}

/** 提醒判定结果。`action`：ask 弹卡 / defer 有任务在跑先不问 / clear 压力回落后清状态 / skip 不动。 */
export interface AlertDecision {
  action: 'ask' | 'defer' | 'clear' | 'skip'
  reason: string
  band: number | null
  threshold: number
  at?: number
  taskIds?: string[]
}

/** 读提醒去重状态（缺键/坏值一律 null，按「没提过」处理）。 */
export function readAlertState(db: DatabaseSync): AlertState | null {
  const record = parseObject(getSetting(db, MAIN_CONTEXT_ALERT_KEY))
  if (record === null) return null
  return {
    at: millisOf(record.at),
    ratio: typeof record.ratio === 'number' && Number.isFinite(record.ratio) ? record.ratio : null,
    band: typeof record.band === 'number' && Number.isFinite(record.band) ? record.band : null,
    state: typeof record.state === 'string' ? record.state : 'asked',
  }
}

/** 写提醒状态；传 null 删除（压力回落/已处理时清）。 */
function writeAlertState(db: DatabaseSync, value: { at?: unknown; ratio?: unknown; band?: unknown; state?: unknown } | null | undefined): AlertState | null {
  if (value === null || value === undefined) {
    deleteSetting(db, MAIN_CONTEXT_ALERT_KEY)
    return null
  }
  const record: AlertState = {
    at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : Date.now(),
    ratio: typeof value.ratio === 'number' && Number.isFinite(value.ratio) ? value.ratio : null,
    band: typeof value.band === 'number' && Number.isFinite(value.band) ? value.band : null,
    state: typeof value.state === 'string' ? value.state : 'asked',
  }
  setSetting(db, MAIN_CONTEXT_ALERT_KEY, JSON.stringify(record))
  return record
}

/** 该行是不是「还在跑」的任务（字符串 id 也认）。 */
const isDeferredTask = (task: unknown): boolean => {
  if (task === null || task === undefined || typeof task !== 'object') return false
  const status = (task as { status?: unknown }).status
  return DEFERRED_TASK_STATUSES.some(deferred => deferred === status)
}

/**
 * 判定这次要不要弹问题卡（纯函数）。
 *
 * - 压力未知 / 低于阈值 → 不弹；低于 `阈值 − 滞回` 且此前有 alert → 清 alert（重新武装）；
 * - 同一 band 只问一次；`declined`（继续当前会话）在本 band 内不再问，下一 band 会再问；
 * - `snoozed`（稍后再说）在本段压力内不再问，直到压力回落后重新武装；
 * - `failed`（代建/切指针失败）把 band 降到上一档记录，下一次打开允许重试；
 * - **有非终态任务 → `defer`**（t-a79e12d8）：本该 `ask` 时若还有 `DEFERRED_TASK_STATUSES` 的任务，
 *   返回 `{action:'defer', reason:'tasks-active', taskIds}`，调用方只记审计、不写 settings。
 */
export function decideAlert({
  ratio, threshold, previous, now, activeTasks,
}: {
  ratio?: unknown
  threshold?: unknown
  previous?: AlertState | null
  now?: unknown
  activeTasks?: Array<unknown> | null
} = {}): AlertDecision {
  const limit = typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : CONTEXT_PRESSURE_THRESHOLD_DEFAULT
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const busy = (Array.isArray(activeTasks) ? activeTasks : [])
    .filter(task => typeof task === 'string' ? task !== '' : isDeferredTask(task))
    .map(task => (typeof task === 'string' ? task : (task as { id?: unknown }).id))
    .filter((id): id is string => typeof id === 'string' && id !== '')
  // 所有「问」的出口都先过这道闸：有在跑的任务就改成延后（不占 band、不写 asked）。
  const ask = (reason: string, band: number): AlertDecision => (busy.length > 0
    ? { action: 'defer', reason: 'tasks-active', band, threshold: limit, at, taskIds: busy }
    : { action: 'ask', reason, band, threshold: limit, at })
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
    return { action: 'skip', reason: 'pressure-unknown', band: null, threshold: limit }
  }
  if (ratio < limit - ALERT_HYSTERESIS) {
    return previous === null || previous === undefined
      ? { action: 'skip', reason: 'below-threshold', band: null, threshold: limit }
      : { action: 'clear', reason: 'pressure-dropped', band: null, threshold: limit }
  }
  if (ratio < limit) return { action: 'skip', reason: 'below-threshold', band: null, threshold: limit }
  const band = Math.floor(ratio / ALERT_BAND_STEP)
  if (previous === null || previous === undefined) return ask('raised', band)
  if (previous.state === 'snoozed') return { action: 'skip', reason: 'snoozed', band, threshold: limit }
  if (previous.band === null || band > previous.band) return ask('next-band', band)
  return { action: 'skip', reason: 'already-asked', band, threshold: limit }
}


/** 日志软阈值（MiB）：超过它给一次「该换新会话了」的提示（提示过就记标记，不重复弹）。 */
const MAIN_LOG_HINT_MIB = 16

/** 「16 MiB 提示已弹过」的 settings 键。 */
const MAIN_LOG_HINT_KEY = 'main_log_hint_shown'

/** 配置里观测只读这一项（其余键一律不看）。 */
export interface ObserverConfig {
  contextPressureThreshold?: unknown
}

/** 会话仓库（只 read `get`）。 */
export interface SessionsStore {
  get?: (id: string) => SessionLike | null | undefined
}

/** 宿主 userQuestions 服务（只 read `ask`）。 */
export interface UserQuestionsService {
  ask: (request: { questions: readonly unknown[]; agent?: unknown }) => Promise<QuestionAnswerResult | null | undefined>
}

/** 问题卡回答（只读 answers[].selected）。 */
export interface QuestionAnswerResult {
  answers?: Array<{ id?: unknown; selected?: readonly unknown[] }> | null
}

/** 「新建协调者会话」的注入实现。 */
export type RequestNewCoordinator = (
  input: { ratio: unknown; sessionId: unknown },
) => Promise<RequestNewCoordinatorOutcome | null | undefined> | RequestNewCoordinatorOutcome | null | undefined

/** 代建结果（成功给新会话 id，失败给稳定 code / 可读原因）。 */
export interface RequestNewCoordinatorOutcome {
  ok?: unknown
  sessionId?: unknown
  code?: unknown
  error?: unknown
  params?: { reason?: unknown }
  /** 满员腾位时由 adopt/created 成功回执带出；其余变体为 undefined。 */
  evicted?: unknown
}

/** 一个存活 agent（观测只 read session / id）。 */
export interface LiveAgent {
  session?: SessionLike
  id?: unknown
}

/** 压力分区快照。 */
export interface PressureSnapshot {
  pressureTokens: number | null
  contextWindow: number | null
  ratio: number | null
  threshold: number
  degraded: string[]
}

/** 提醒分区快照。 */
export interface AlertSnapshot {
  active: boolean
  state: string | null
  band: number | null
  ratio: number | null | undefined
  decision: string
  reason: string
  taskIds?: string[]
}

/** 日志提示（一次性的 16 MiB 提示）。 */
export interface LogHint {
  visible: boolean
  text: string
}

/** 一次观测结果（缓存给 snapshot 端点）。 */
export interface ContextObservation {
  at: number
  source: string
  sessionId: string
  live: boolean
  pressure: PressureSnapshot
  logMiB: number | null
  logPath: string | null
  compactions: CompactionStats
  probe: CompactionProbe
  hint: LogHint
  alert: AlertSnapshot
}

/** 观测入口输入。 */
export interface ObserveInput {
  mainSessionId?: unknown
  liveAgent?: LiveAgent | null
  source?: string
}

/** 提醒结果（六个 action；create 的成败各成一个成员）。 */
export type RemindResult =
  | { action: 'clear' }
  | { action: 'defer'; reason: string; taskIds?: string[] }
  | { action: 'skip'; reason: string }
  | { action: 'create'; ok: true; sessionId: string | null }
  | { action: 'create'; ok: false; reason?: string; code: string | null }
  | { action: 'later' }
  | { action: 'continue' }

/** 取压力的输入（存活会话对象，或按 sessionId 从仓库取）。 */
export interface PressureInput {
  sessionId?: unknown
  session?: SessionLike | null
}

/** createContextObserver 的装配依赖（值或 getter 都接受，后者用于惰性取宿主服务）。 */
export interface ContextObserverOptions {
  db: DatabaseSync
  config?: ObserverConfig | (() => ObserverConfig | undefined)
  tokenMeter?: TokenMeter | (() => TokenMeter | undefined)
  persistence?: PersistenceLike | (() => PersistenceLike | undefined)
  sessionQuery?: SessionQueryLike | (() => SessionQueryLike | undefined)
  agentPresets?: AgentPresetsLike | (() => AgentPresetsLike | undefined)
  sessions?: SessionsStore | (() => SessionsStore | undefined)
  userQuestions?: UserQuestionsService | (() => UserQuestionsService | undefined)
  requestNewCoordinator?: RequestNewCoordinator
  activeTasks?: Array<unknown> | (() => Array<unknown>)
  now?: () => number
  statFile?: StatFile
  log?: ContextLog
  onWarn?: (message: string) => void
}

/** 值或 getter 归一（惰性宿主服务统一走这里）。 */
const resolve = <T>(value: T | (() => T | undefined) | undefined): T | undefined =>
  typeof value === 'function' ? (value as () => T | undefined)() : value

/**
 * 观测 + 提醒面：给 main-session / index / host-route 用。
 *
 * - `observe()`：打开主会话时跑一次（异步、不阻塞），结果缓存给 snapshot 端点；
 * - `remind()`：根据观测结果决定要不要弹问题卡（唯一提醒出口），**不自动做任何切换**；
 * - `pressure({ sessionId })`：按会话取压力（任意存活会话）；
 * - `requestNewCoordinator`：由 index 注入 —— 用户明确选了「新建协调者会话」后才调用（插件代建 + adopt）。
 */
export function createContextObserver({
  db,
  config = {},
  tokenMeter,
  persistence,
  sessionQuery,
  agentPresets,
  sessions,
  userQuestions,
  requestNewCoordinator,
  activeTasks,
  now = () => Date.now(),
  statFile = defaultStatFile,
  log = () => {},
  onWarn,
}: ContextObserverOptions) {
  const warn = (message: string): void => { if (typeof onWarn === 'function') onWarn(message) }
  /** 台账里还没收尾的任务行（有就延后提醒；读失败按「没有」降级，不能因此挡住提醒）。 */
  const busyTasks = (): Array<unknown> => {
    try {
      const rows = resolve(activeTasks)
      return Array.isArray(rows) ? rows : []
    } catch { return [] }
  }
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string): boolean => {
    if (warned.has(key)) return false
    warned.add(key)
    warn(message)
    return true
  }
  const threshold = (): number => {
    const raw = resolve(config)?.contextPressureThreshold
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return CONTEXT_PRESSURE_THRESHOLD_DEFAULT
    return Math.min(CONTEXT_PRESSURE_THRESHOLD_MAX, Math.max(CONTEXT_PRESSURE_THRESHOLD_MIN, raw))
  }
  let latest: ContextObservation | null = null
  let reminding = false
  // 最近一次观测到的**存活**协调者 agent（提醒要用它做作用域路由，见 remind() 的注释）。
  // 带 sessionId 一起存：新建主会话时那条观测还没有 agent，不能把旧主会话的 agent 拿来用。
  let latestLive: { sessionId: string; agent: LiveAgent } | null = null
  // 延后提醒的审计去重键（band + 任务集合）：同一次压力段、同一批任务只记一条 deferred。
  let deferredKey: string | null = null

  /** 按 sessionId 取压力（存活会话；未加载返回未知）。任意会话都能用，不绑主会话。 */
  const pressure = ({ sessionId, session }: PressureInput = {}): ContextPressureResult => {
    let target: SessionLike | null | undefined = session
    if (target === undefined && typeof sessionId === 'string' && sessionId !== '') {
      try {
        const store = resolve(sessions)
        target = store?.get?.(sessionId)
      } catch { target = undefined }
    }
    return readContextPressure({ session: target, tokenMeter: resolve(tokenMeter) })
  }

  /** 一次性提示：日志超过软阈值时给一次，写标记后不再弹。 */
  const hintOf = (logMiB: number | null): LogHint => {
    if (typeof logMiB !== 'number' || !Number.isFinite(logMiB) || logMiB < MAIN_LOG_HINT_MIB) {
      return { visible: false, text: '' }
    }
    let shown = false
    try { shown = millisOf(getSetting(db, MAIN_LOG_HINT_KEY)) !== null } catch { shown = false }
    if (shown) return { visible: false, text: '' }
    try { setSetting(db, MAIN_LOG_HINT_KEY, String(now())) } catch { /* 写不进就只本次显示 */ }
    log('main.context.log-hint', { detail: { logMiB, thresholdMiB: MAIN_LOG_HINT_MIB } })
    return {
      visible: true,
      text: `主会话日志已 ${Math.round(logMiB)} MiB（≥ ${MAIN_LOG_HINT_MIB} MiB）：压缩只减请求、不减日志。`
        + '需要更轻的会话就在当前工作区（或任意已登记工作区）新建会话、选「协调者」预设，再点会话头的「设为协调者」；旧会话可自行归档。',
    }
  }

  /** 观测一次主会话（异步、只读、永不抛）。结果写进内存缓存供 snapshot 端点读取。 */
  const observe = async ({ mainSessionId, liveAgent, source = 'open' }: ObserveInput = {}): Promise<ContextObservation | null> => {
    if (typeof mainSessionId !== 'string' || mainSessionId === '') return null
    try {
      const at = now()
      const session = liveAgent?.session
      const press = readContextPressure({ session, tokenMeter: resolve(tokenMeter) })
      const size = await readLogSize({ session, persistence: resolve(persistence), statFile })
      const compactions = await readCompactionStats({ sessionId: mainSessionId, sessionQuery: resolve(sessionQuery), log })
      const probe = probeCompaction({
        agent: liveAgent,
        agentPresets: resolve(agentPresets),
        tokenMeter: resolve(tokenMeter),
      })
      const hint = hintOf(size.logMiB)
      const limit = threshold()
      const alert = readAlertState(db)
      const tasks = busyTasks()
      const decision = decideAlert({
        ratio: press.ratio, threshold: limit, previous: alert, now: at, activeTasks: tasks,
      })
      const live = liveAgent !== undefined && liveAgent !== null
      if (live) latestLive = { sessionId: mainSessionId, agent: liveAgent }
      latest = {
        at,
        source,
        sessionId: mainSessionId,
        live,
        pressure: {
          pressureTokens: press.pressureTokens,
          contextWindow: press.contextWindow,
          ratio: press.ratio,
          threshold: limit,
          degraded: press.degraded,
        },
        logMiB: size.logMiB,
        logPath: size.logPath,
        compactions,
        probe,
        hint,
        alert: {
          active: alert !== null,
          state: alert?.state ?? null,
          band: alert?.band ?? null,
          ratio: alert?.ratio ?? null,
          decision: decision.action,
          reason: decision.reason,
        },
      }
      log('main.context.observed', {
        detail: {
          source,
          sessionId: mainSessionId,
          live: latest.live,
          ratio: press.ratio,
          threshold: limit,
          pressureTokens: press.pressureTokens,
          contextWindow: press.contextWindow,
          logMiB: size.logMiB,
          manualCompactions: compactions.manual,
          autoCompactions: compactions.auto,
          hostAutoCompactionThreshold: probe.thresholdRatio,
          hostAutoCompactionDisabled: probe.auto === false,
          alertDecision: decision.action,
          alertReason: decision.reason,
          // 只在 defer 时有值：这次被「有任务在跑」挡住的任务 id 个数（排查提醒为什么不出现）。
          deferTaskCount: decision.taskIds?.length ?? 0,
        },
      })
      return latest
    } catch (error) {
      warn(`dsh-orchestrator: 主会话上下文观测失败（不影响打开主会话）：${errorText(error)}`)
      log('main.context.observe-failed', { detail: { source, error: errorText(error) } })
      return latest
    }
  }

  /** 观测结果 + 提醒（open 主会话后调用；fire-and-forget）。 */
  const observeAndRemind = async ({ mainSessionId, liveAgent, source = 'open' }: ObserveInput = {}): Promise<ContextObservation | null> => {
    const observation = await observe({ mainSessionId, liveAgent, source })
    if (observation !== null) await remind({ observation, mainSessionId })
    return observation
  }

  /**
   * 压力提醒的唯一出口：`ctx.userQuestions.ask()` 弹一张问题卡。
   * 三个选项：去新建（插件代建 + 切指针，客户端再跳过去）/ 继续当前会话（抬 band）/ 稍后再说（静默）。
   * 任何失败都只 warn + 记审计，不影响打开主会话、不自动动作。
   * **有非终态任务时不问**（decision `defer`，见 `decideAlert`）：只记一次审计，settings 一个字节都不写。
   *
   * **作用域（0.25.0 真机验证修的第二处）**：`ask()` 必须带上主会话的 live agent。
   * 宿主 `UserQuestionService.ask()` 在 `agent === undefined` 时走**全局** waterfall
   * `ctx.waterfall('user-questions/request', ...)`；而浏览器端 answerer 是
   * `ctx.remote.$on('user-questions/request', ...)` 注册的，它第一件事是
   * `ctx.sessions.scopeOf(owner)` —— 全局派发时没有会话作用域，直接 `next()` 放行，
   * 宿主拿到 noAnswerer → `NO_PROVIDER`，卡片永远不弹（0.25.0 真机实测：日志
   * `main.context.alert.asked` 后紧接 `main.context.alert.no-provider`）。
   * 带 agent 后走 `scopeTarget(agent, agent)`，请求才会落到该会话的 answerer 上。
   * 拿不到 live agent（刚建出来还没起 agent）时退回全局 ask，并 warn 一次说明卡片可能不出现。
   */
  const remind = async ({ observation, mainSessionId }: { observation?: ContextObservation | null; mainSessionId?: unknown } = {}): Promise<RemindResult> => {
    try {
      const ratio = observation?.pressure?.ratio
      const limit = observation?.pressure?.threshold ?? threshold()
      const previous = readAlertState(db)
      const tasks = busyTasks()
      const decision: AlertDecision = decideAlert({ ratio, threshold: limit, previous, now: now(), activeTasks: tasks })
      if (decision.action === 'clear') {
        writeAlertState(db, null)
        log('main.context.alert.cleared', { detail: { reason: decision.reason, ratio } })
        if (latest !== null) latest.alert = { active: false, state: null, band: null, ratio: null, decision: 'clear', reason: decision.reason }
        return { action: 'clear' }
      }
      if (decision.action === 'defer') {
        // 延后：**不写 settings**（不写 asked、不占 band），任务收尾后下一次 open 自然还会问。
        // 审计按「band + 这批任务」去重：同一次打开/同一批任务只记一条，任务换了一批再记一条。
        const taskIds = decision.taskIds ?? []
        if (latest !== null) {
          latest.alert = {
            active: false, state: null, band: null, ratio, decision: 'defer', reason: decision.reason, taskIds,
          }
        }
        const key = `${typeof mainSessionId === 'string' ? mainSessionId : ''}|${decision.band}|${taskIds.join(',')}`
        if (deferredKey !== key) {
          deferredKey = key
          log('main.context.alert.deferred', {
            detail: {
              reason: decision.reason,
              ratio,
              threshold: limit,
              band: decision.band,
              sessionId: mainSessionId ?? null,
              taskIds,
              taskCount: taskIds.length,
            },
          })
        }
        return { action: 'defer', reason: decision.reason, taskIds }
      }
      if (decision.action !== 'ask') return { action: 'skip', reason: decision.reason }
      const service = resolve(userQuestions)
      if (service === undefined || service === null || typeof service.ask !== 'function') {
        warnOnce('user-questions-missing',
          'dsh-orchestrator: 上下文压力已到提醒阈值，但宿主没有 userQuestions 服务，无法弹问题卡（本次不提醒；可手动在任意已登记工作区新建协调者会话）')
        writeAlertState(db, { at: now(), ratio, band: decision.band, state: 'unavailable' })
        return { action: 'skip', reason: 'user-questions-missing' }
      }
      if (reminding) return { action: 'skip', reason: 'busy' }
      reminding = true
      // 作用域：只认「同一个主会话」的存活 agent，避免拿上一个主会话的 agent 去路由。
      const agent = latestLive !== null && latestLive.sessionId === mainSessionId ? latestLive.agent : undefined
      const agentId = agent === undefined
        ? null
        : (typeof agent?.session?.id === 'string' ? agent.session.id : (typeof agent?.id === 'string' ? agent.id : null))
      if (agent === undefined) {
        warnOnce('ask-without-agent',
          'dsh-orchestrator: 压力提醒拿不到主会话的存活 agent（会话刚建、agent 还没起）：问题卡可能不会出现在任何客户端；'
          + '本次仍按全局作用域提问，可手动在任意已登记工作区新建协调者会话')
      }
      // 先记 band 再提问：防止同一段压力弹两次（用户关掉卡片也不会重复弹）。
      writeAlertState(db, { at: now(), ratio, band: decision.band, state: 'asked' })
      log('main.context.alert.asked', {
        detail: { ratio, threshold: limit, band: decision.band, sessionId: mainSessionId, agentId, hasAgent: agent !== undefined },
      })
      const question = {
        id: 'main-context-pressure',
        header: '主会话上下文压力',
        question: `主会话上下文压力已达 ${pct(ratio)}%（插件提醒阈值 ${pct(limit)}%）。要换一个新的协调者会话吗？`,
        detail: '换会话只切换「谁是协调者」：旧会话保留可回看，台账/任务/记忆/偏好都不搬。'
          + '宿主仍会按自己的阈值（默认 0.8）自动压缩当前会话。',
        options: [
          { label: ALERT_OPTION_CREATE, description: '新建一个空白协调者会话、切过去并跳到新会话（旧会话保留）' },
          { label: ALERT_OPTION_CONTINUE, description: '留在当前会话继续；压力再高一档才会再问' },
          { label: ALERT_OPTION_LATER, description: '这次不问；压力回落后才会重新提醒' },
        ],
      }
      let answer: QuestionAnswerResult | null | undefined
      try {
        answer = await service.ask({ questions: [question], ...(agent === undefined ? {} : { agent }) })
      } catch (error) {
        const code = typeof (error as { code?: unknown } | null)?.code === 'string'
          ? (error as { code: string }).code
          : ''
        if (code === 'NO_PROVIDER') {
          warnOnce('user-questions-no-provider',
            'dsh-orchestrator: 上下文压力已到提醒阈值，但当前没有在线客户端可以回答问题卡（本次不提醒；可手动在任意已登记工作区新建协调者会话）')
          writeAlertState(db, { at: now(), ratio, band: decision.band, state: 'unavailable' })
          log('main.context.alert.no-provider', { detail: { ratio, band: decision.band, agentId, hasAgent: agent !== undefined } })
          return { action: 'skip', reason: 'no-provider' }
        }
        warn(`dsh-orchestrator: 压力提醒问题卡失败（不影响使用）：${errorText(error)}`)
        log('main.context.alert.ask-failed', { detail: { ratio, band: decision.band, error: errorText(error), agentId, hasAgent: agent !== undefined } })
        writeAlertState(db, { at: now(), ratio, band: Number(decision.band) - 1, state: 'failed' })
        return { action: 'skip', reason: 'ask-failed' }
      }
      const chosen = answer?.answers?.find(item => item.id === question.id)?.selected?.[0] ?? ''
      if (chosen === ALERT_OPTION_CREATE) {
        if (typeof requestNewCoordinator !== 'function') {
          warn('dsh-orchestrator: 缺少「新建协调者会话」的实现（插件装配不完整），本次不新建')
          writeAlertState(db, { at: now(), ratio, band: Number(decision.band) - 1, state: 'failed' })
          return { action: 'create', ok: false, reason: 'not-wired', code: null }
        }
        const outcome = await requestNewCoordinator({ ratio, sessionId: mainSessionId })
        if (outcome?.ok === true) {
          writeAlertState(db, null)
          log('main.context.alert.resolved', {
            detail: { action: 'created', newId: outcome.sessionId ?? null, oldId: mainSessionId, ratio },
          })
          if (latest !== null) latest.alert = { active: false, state: null, band: null, ratio: null, decision: 'resolved-created', reason: 'created' }
          const createdSessionId = typeof outcome.sessionId === 'string' ? outcome.sessionId : null
          return { action: 'create', ok: true, sessionId: createdSessionId }
        }
        // 失败不清 alert：把 band 降一档，下次打开还能再问/再试（用户可重试）。
        // 可读原因优先取 `params.reason`（ADOPT_* 的稳定 code 只说类别），浏览器侧会另给一条提示。
        const reason = outcome?.params?.reason ?? outcome?.error ?? outcome?.code ?? '未知原因'
        warn(`dsh-orchestrator: 新建协调者会话失败（保持原协调者）：${reason}`)
        log('main.context.alert.create-failed', {
          detail: { oldId: mainSessionId, code: outcome?.code ?? null, reason, ratio },
        })
        writeAlertState(db, { at: now(), ratio, band: Number(decision.band) - 1, state: 'failed' })
        const failureCode = typeof outcome?.code === 'string' ? outcome.code : null
        return { action: 'create', ok: false, code: failureCode }
      }
      if (chosen === ALERT_OPTION_LATER) {
        writeAlertState(db, { at: now(), ratio, band: decision.band, state: 'snoozed' })
        log('main.context.alert.snoozed', { detail: { ratio, band: decision.band } })
        return { action: 'later' }
      }
      // 默认「继续当前会话」（含用户关闭卡片没选）：抬 band，本档内不再问。
      writeAlertState(db, { at: now(), ratio, band: decision.band, state: 'declined' })
      log('main.context.alert.declined', { detail: { ratio, band: decision.band } })
      return { action: 'continue' }
    } catch (error) {
      warn(`dsh-orchestrator: 压力提醒失败（不影响使用）：${errorText(error)}`)
      log('main.context.alert.failed', { detail: { error: errorText(error) } })
      return { action: 'skip', reason: 'failed' }
    } finally {
      reminding = false
    }
  }

  /** 最近一次观测结果（同步；没观测过返回 null）。 */
  const snapshot = (): ContextObservation | null => latest

  /** adopt 成功后清提醒（手动「设为协调者」也算用户处理过）。 */
  const clearAlert = ({ reason = 'adopted' }: { reason?: string } = {}): void => {
    try {
      writeAlertState(db, null)
      log('main.context.alert.cleared', { detail: { reason } })
      if (latest !== null) latest.alert = { active: false, state: null, band: null, ratio: null, decision: 'clear', reason }
    } catch { /* 清失败不影响 adopt 结果 */ }
  }

  return { observe, observeAndRemind, remind, snapshot, pressure, probe: probeCompaction, clearAlert }
}

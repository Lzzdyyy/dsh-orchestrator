import { text } from './util.ts'
import type { MainSessionCoordinatorResult } from './main-session.ts'
import type { RequestNewCoordinatorOutcome } from './main-context/observer.ts'

// 主会话导航待办（压力提醒「新建协调者会话」确认之后的那一步）。
//
// 为什么要有这个模块（t-a79e12d8 真机证据）：服务端能 create + 切指针，但**跳转到新会话是
// 客户端能力**（宿主的 `uiWorkspace.openSession(sessionId)` 只在浏览器插件里）。0.25.0 的实现
// 只做到切指针：`main.adopt.created` 之后用户仍停在旧会话，旧会话又已不是「主会话」（会话头从
// 「任务」变成「设为协调者」），于是用户看到的就是「既没新建、也没跳转」。真机日志：
// 2026-11-21T08:29:20 代建成功（newId=session-341c…），08:33:52 用户又在旧会话点了「设为协调者」
// 把指针切了回去——正是「没有跳转」的直接后果。
//
// 分工（别再往服务端塞导航）：
//   - 服务端**只记一条待办**（进程内，不写台账/settings）：`{ id, kind, sessionId?, text?, at }`；
//   - 客户端每 5s 轮询 `main-nav` 端点，读到后按 kind 处理：`navigate` → `uiWorkspace.openSession`
//     成功后 `main-nav-ack` 清掉；`notice` → 面板顶部一条可读提示后 ack；
//   - 任何一步失败都只降级：指针不动（指针在服务端早已切好）、客户端给可读提示（用户可在会话列表
//     找到「主会话」）。服务端不归档、不删除任何会话。
//
// 待办是**短命**的：默认 5 分钟过期（客户端不在线时别在半小时后突然把人拽走）；同一时刻只有一条，
// 后一条覆盖前一条（后一条一定是更新的事实）。
export const MAIN_NAV_TTL_MS = 5 * 60_000

/** 待办种类：`navigate` = 跳到 sessionId；`notice` = 只显示一段可读文字（不跳转）。 */
export type MainNavKind = 'navigate' | 'notice'

const MAIN_NAV_KINDS: readonly string[] = Object.freeze(['navigate', 'notice'])

/** 待办文案表（服务端产出、客户端原样显示）。 */
export interface MainNavText {
  pointerFailed: (reason: string) => string
  createFailed: (reason: string) => string
  busy: () => string
  evicted: () => string
}

/**
 * 需要给用户看的中文文案（服务端产出、客户端原样显示，避免两边各写一份而漂移）。
 * 失败态都由**代建结果**决定，不是猜的：`ADOPT_CREATE_FAILED` = create 失败（零处置，旧主会话还在）；
 * `ADOPT_FAILED` = 新会话已建好但指针没切（旧主会话仍在位，新会话留着可用）。
 */
const MAIN_NAV_TEXT: MainNavText = Object.freeze({
  pointerFailed: (reason: string) => `新建的协调者会话已建好，但主会话指针没切成功（旧主会话保持不动）：${reason}。可稍后重试，或在会话列表里手动打开它。`,
  createFailed: (reason: string) => `新建协调者会话失败（旧主会话保持不动）：${reason}。可稍后重试。`,
  busy: () => '另一次协调者切换正在进行，本次没有新建（旧主会话保持不动）。可稍后再试。',
  evicted: () => '协调者名单已满，已让最早加入的协调者退出（会话保留，可随时再设为协调者）。',
})

/** 跳转待办：指针已切好，只差客户端跳过去。 */
export interface CoordinatorNavNavigate {
  kind: 'navigate'
  sessionId: string
  text?: string
}

/** 提示待办：只显示一段可读文字，不跳转。 */
export interface CoordinatorNavNotice {
  kind: 'notice'
  tone: 'error'
  code: string
  text: string
}

/** `planCoordinatorNav` 的产物：跳转 / 提示 / 无需待办（null）。 */
export type CoordinatorNavPlan = CoordinatorNavNavigate | CoordinatorNavNotice

/**
 * 把协调者回执收敛成导航输入（U11）：drop 不产生导航待办；失败保留稳定 code 与 params。
 * 逐变体映射见 `.omc/plans/ralplan-adt-phases-1-3.md` §5.3。
 */
export function coordinatorToNavInput(
  result: MainSessionCoordinatorResult | null | undefined,
): RequestNewCoordinatorOutcome | null | undefined {
  if (result === null || result === undefined) return result
  if (result.ok !== true) return { ok: false, code: result.code, params: result.params }
  switch (result.change) {
    case 'unchanged':
      return { ok: true, sessionId: result.sessionId, evicted: undefined }
    case 'added':
    case 'created':
      return { ok: true, sessionId: result.sessionId, evicted: result.evicted ?? undefined }
    case 'dropped':
      return undefined
  }
}

/**
 * 把「代建结果」翻译成一条导航待办（纯函数，index.js 与单测共用）。
 *
 * - `ok === true` → `{ kind:'navigate', sessionId }`（指针已经切好，只差客户端跳过去；
 *   满员腾位时额外带一条 `text`，客户端跳转前先提示）；
 * - `ADOPT_BUSY` → notice：另一次切换进行中，本次什么都没做；
 * - 其余失败 → notice：create 失败 / 指针失败各一句可读原因（`params.reason` 优先）。
 */
export function planCoordinatorNav(outcome: RequestNewCoordinatorOutcome | null | undefined): CoordinatorNavPlan | null {
  const sessionId = text(outcome?.sessionId)
  if (outcome?.ok === true && sessionId !== '') {
    return {
      kind: 'navigate',
      sessionId,
      ...(text(outcome.evicted) === '' ? {} : { text: MAIN_NAV_TEXT.evicted() }),
    }
  }
  const code = text(outcome?.code)
  if (code === '') return null
  const reason = text(outcome?.params?.reason) || code
  const notice = code === 'ADOPT_BUSY'
    ? MAIN_NAV_TEXT.busy()
    : code === 'ADOPT_FAILED'
      ? MAIN_NAV_TEXT.pointerFailed(reason)
      : MAIN_NAV_TEXT.createFailed(reason)
  return { kind: 'notice', tone: 'error', code, text: notice }
}

/** 一条进程内待办记录。 */
export interface MainNavRecord {
  id: string
  kind: MainNavKind
  at: number
  sessionId?: string
  tone?: string
  text?: string
  code?: string
}

/** `publish` 的入参（原始回执；全部按 unknown 校验后收窄）。 */
export interface MainNavPublishPayload {
  id?: unknown
  kind?: unknown
  at?: unknown
  sessionId?: unknown
  tone?: unknown
  text?: unknown
  code?: unknown
}

/** `ack` 的入参（客户端回执）。 */
export interface MainNavAckPayload {
  id?: unknown
  ok?: unknown
  error?: unknown
}

/** `ack` 的回执：清掉时给出被清的那条待办（客户端日志用），没清就只有 `cleared:false`。 */
export type MainNavAckResult =
  | { cleared: false }
  | { cleared: true; kind: MainNavKind; sessionId: string | null }

/** 审计日志的字段形状（与 logger.log 的第二个参数一致）。 */
export interface MainNavLogFields {
  detail?: Record<string, unknown>
}

/** `createMainNav` 的可注入依赖。 */
export interface MainNavOptions {
  now?: () => number
  ttlMs?: number
  idOf?: () => string
  log?: (event: string, fields?: MainNavLogFields) => unknown
}

/** 进程内「主会话导航待办」的读写口。 */
export interface MainNavHandle {
  /** 写一条待办（覆盖旧的）；kind 不合法/缺 sessionId 时返回 null，不抛。 */
  publish: (payload?: MainNavPublishPayload) => MainNavRecord | null
  /** 读当前待办（过期即丢，返回 null）。只读，不清。 */
  read: () => MainNavRecord | null
  /** 客户端确认处理过这条待办：id 不匹配 → 不清、返回 cleared:false。 */
  ack: (payload?: MainNavAckPayload) => MainNavAckResult
  /** 仅供测试/诊断：当前待办（不判过期）。 */
  peek: () => MainNavRecord | null
}

/**
 * 进程内「主会话导航待办」：一条待办 + 读/确认。**不写台账、不写 settings、不碰会话**。
 *
 * 日志（都进插件审计日志，排查「为什么没跳过去」只看这几条）：
 *   - `main.nav.pending`：写入待办（kind / sessionId / code）；
 *   - `main.nav.expired`：读到时已过期（> ttlMs），丢弃；
 *   - `main.nav.consumed`：客户端 ack 且跳转成功；
 *   - `main.nav.navigate-failed`：客户端 ack 且跳转失败（带 error，指针保持不动）。
 */
export function createMainNav({
  now = () => Date.now(),
  ttlMs = MAIN_NAV_TTL_MS,
  idOf,
  log = () => {},
}: MainNavOptions = {}): MainNavHandle {
  let current: MainNavRecord | null = null
  let seq = 0
  const nextId = typeof idOf === 'function' ? idOf : () => `nav-${++seq}`
  return {
    publish(payload: MainNavPublishPayload = {}): MainNavRecord | null {
      const kind = text(payload.kind)
      if (!MAIN_NAV_KINDS.includes(kind)) return null
      const sessionId = text(payload.sessionId)
      if (kind === 'navigate' && sessionId === '') return null
      const at = typeof payload.at === 'number' && Number.isFinite(payload.at) ? payload.at : now()
      const record: MainNavRecord = {
        id: text(payload.id) || nextId(),
        kind: kind as MainNavKind,
        at,
        ...(sessionId === '' ? {} : { sessionId }),
        ...(text(payload.tone) === '' ? {} : { tone: text(payload.tone) }),
        ...(text(payload.text) === '' ? {} : { text: text(payload.text) }),
        ...(text(payload.code) === '' ? {} : { code: text(payload.code) }),
      }
      current = record
      log('main.nav.pending', { detail: { id: record.id, kind, sessionId: record.sessionId ?? null, code: record.code ?? null } })
      return record
    },
    read(): MainNavRecord | null {
      if (current === null) return null
      if (now() - current.at > ttlMs) {
        log('main.nav.expired', { detail: { id: current.id, kind: current.kind, ageMs: now() - current.at } })
        current = null
        return null
      }
      return current
    },
    ack({ id, ok, error }: MainNavAckPayload = {}): MainNavAckResult {
      if (current === null) return { cleared: false }
      if (text(id) !== current.id) return { cleared: false }
      const record = current
      current = null
      const succeeded = ok === true
      log(succeeded ? 'main.nav.consumed' : 'main.nav.navigate-failed', {
        detail: {
          id: record.id,
          kind: record.kind,
          sessionId: record.sessionId ?? null,
          ...(succeeded ? {} : { error: text(error) || '未知原因' }),
        },
      })
      return { cleared: true, kind: record.kind, sessionId: record.sessionId ?? null }
    },
    peek: () => current,
  }
}

// 动作错误唯一口径：面板动作（stop/retry/message）与工具层（task_message 的 action: stop/retry/close）
// 共用同一套 code、门控语义和文案函数，避免两个通道各说一套。
//
// - 面板：失败结果 { ok:false, code, error }；HTTP 状态由 code 映射（host-route）。
// - 工具层：保持历史「返回可读字符串」的契约，文本也从这里渲染。
// - 新增错误码时同时补 panel/tool 文案（按通道使用的可只写一个），并在
//   test/panel/action-errors.test.js 断言 code 唯一、状态合法、两个通道取词不抛错。
//
// 表项用四个小工厂构造（B=两通道同文、P=仅面板、T=仅工具、PT=面板/工具分文），
// 一行一个码，新增时只加一行、不复制结构。
export type ErrorParams = Record<string, unknown>

/** 一个错误码的定义：HTTP 状态 + 两个通道各自的文案渲染器（按通道使用的可只写一个）。 */
export interface ActionErrorDefinition {
  http: number
  panel?: (params: ErrorParams) => string
  tool?: (params: ErrorParams) => string
  /** 两个通道文案逐字相同时只写这一份，define 会同时挂到 panel / tool。 */
  both?: (params: ErrorParams) => string
}

const B = (http: number, both: (params: ErrorParams) => string): ActionErrorDefinition => Object.freeze({ http, panel: both, tool: both })
const P = (http: number, panel: (params: ErrorParams) => string): ActionErrorDefinition => Object.freeze({ http, panel })
const T = (http: number, tool: (params: ErrorParams) => string): ActionErrorDefinition => Object.freeze({ http, tool })
const PT = (http: number, panel: (params: ErrorParams) => string, tool: (params: ErrorParams) => string): ActionErrorDefinition => Object.freeze({ http, panel, tool })

/**
 * 派发层拒绝码：写域判定不许授予时可写根**不注册**、消息**不外发**。
 * 三个入口共用（`dispatch.spawn` / `dispatch.send` / `queue.pump` preflight），
 * 由 `src/write/gate.ts` 的 `decideDispatchGrant` 产出；不是面板/工具错误码，所以不进下表。
 */
export const WRITE_DOMAIN_DENIED = 'WRITE_DOMAIN_DENIED'

// 台账 / 任务：错误文案**不回声入参**——面板 toast 与工具回执都是用户面出口，
// 把入参里的 `t-xxxx` 拼回来等于自己泄漏（回显编号是 0.19.x 的老行为，这次一并去掉）。
export const ACTION_ERRORS = Object.freeze({
  TASK_NOT_FOUND: PT(404, () => '找不到这个任务（可能已被删除或面板数据过期），刷新面板再试。', ({ hint = '' }) => `找不到这个任务引用。${hint}`),
  STOP_TASK_ENDED: B(409, ({ label, statusLabel }) => `任务「${label}」已结束（${statusLabel}），无需停止。`),
  STOP_FAILED: P(500, ({ reason }) => `停止失败：${reason}`),
  RETRY_NOT_ALLOWED: B(409, ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，只有失败、会话丢失或等你决定的任务能重派；在跑的任务用 task_message，排队中的用 task_message({ action: 'stop' }) 取消后重建。`),
  RETRY_DUPLICATE_ACTIVE: B(409, ({ label, statusLabel }) => `已存在同名同目标的另一条活跃任务「${label}」（${statusLabel}），这次没有重派；先停止它，或用 task_create 换标题/目标。`),
  RETRY_DEPENDS_INVALID: B(409, ({ reason }) => `不能重派：${reason}。`),
  MAIN_SESSION_UNAVAILABLE: B(409, () => '主会话已失效，请从面板「打开主会话」重建。'),
  RETRY_FAILED: B(500, ({ reason }) => String(reason ?? '') || '子会话创建失败'),
  MESSAGE_EMPTY: P(400, () => '消息不能为空'),
  MESSAGE_TASK_ENDED: B(409, ({ label, statusLabel }) => `任务「${label}」已结束（${statusLabel}），不能续派；需要新工作请 task_create。`),
  MESSAGE_WAITING_DEP: B(409, ({ label, depends }) => `任务「${label}」还在等待前置任务（${depends}），依赖完成后会派发，暂不能续派；要取消用 task_message({ action: 'stop' })。`),
  MESSAGE_QUEUED: T(409, ({ label, ahead }) => `任务「${label}」正在排队（前面还有 ${ahead} 个），轮到时自动派发，暂不能续派。`),
  MESSAGE_NO_SESSION: B(409, ({ label }) => `任务「${label}」还没有子会话，先停止再重建。`),
  MESSAGE_NOT_FOLLOWABLE: PT(409,
    ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，不能续派；失败任务用「重派」按原 brief 新起一条，要新工作请 task_create。`,
    ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，不能续派；失败任务用 task_message({ action: 'retry' }) 按原 brief 新起一条，要新工作请 task_create。`),
  MESSAGE_DELIVERY_FAILED: PT(502,
    ({ reason }) => `续派失败：${reason}`,
    ({ label, reason }) => `续派失败：任务「${label}」已转为「等你确认」（已重试 3 次）。原因：${reason}`),
  MESSAGE_WRITE_CONFLICT: B(409, ({ label, reason }) => `未把消息追给任务「${label}」：${reason}`),
  RESUME_WRITE_CONFLICT: PT(409,
    ({ label, reason }) => `未续跑任务「${label}」：${reason}`,
    ({ label, reason }) => `未续跑任务「${label}」（状态、死因、续跑次数都没变）：${reason}`),
  RETRY_WRITE_CONFLICT: PT(409,
    ({ label, reason }) => `未重派任务「${label}」（没有新建任务）：${reason}`,
    ({ label, reason }) => `未重派任务「${label}」——台账没有新增任务：${reason}`),
  PLAN_APPROVE_WRITE_CONFLICT: PT(409,
    ({ label, reason }) => `未续派任务「${label}」：计划已批准，但沙箱这次没切回可写（可重试）。${reason}`,
    ({ label, reason }) => `未把消息追给任务「${label}」：计划已是「已批准执行」（可重试），但沙箱这次没切回可写——投递已取消、没有写入消息行。${reason}`),
  MESSAGE_UNREACHABLE: B(502, ({ label, reason }) => `续派失败：任务「${label}」的子会话已不可达，已标「会话丢失」，可重建。原因：${reason}`),
  RESUME_NOT_ALLOWED: PT(409,
    ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，只有失败 / 会话丢失（或超时自动完成）的任务能续跑；在跑的用「追加」，跑偏了用「重派（新会话）」。`,
    ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，只有失败 / 会话丢失（或超时自动完成）的任务能续跑；在跑的用 task_message，跑偏了用 task_message({ action: 'retry' }) 新开一条。`),
  RESUME_CLOSED: PT(409,
    ({ label, closeReason }) => `任务「${label}」是确认完成（${closeReason}），不能续跑；要接着改请重派新任务，并把上次产物路径带上。`,
    ({ label, closeReason }) => `任务「${label}」是确认完成（${closeReason}），不能续跑；要接着改请 task_message({ action: 'retry' }) 重派，或在 brief 里带上上次产物路径。`),
  RESUME_NO_SESSION: PT(409,
    ({ label }) => `任务「${label}」还没有子会话（派发前就失败了），没有可续跑的会话；请用「重派（新会话）」。`,
    ({ label }) => `任务「${label}」还没有子会话（派发前就失败了），没有可续跑的会话；请用 task_message({ action: 'retry' })。`),
  RESUME_CHECKOUT_CLEANED: PT(409,
    ({ label }) => `任务「${label}」的隔离检出已清理，原会话写不进去；请用「重派（新会话）」，插件会按原基线重建检出。`,
    ({ label }) => `任务「${label}」的隔离检出已清理，原会话写不进去；请用 task_message({ action: 'retry' })（按原基线重建检出）。`),
  RESUME_UNREACHABLE: PT(502,
    ({ reason }) => `续跑失败：子会话不可达（不能冷恢复），未新建任务。原因：${reason}`,
    ({ label, reason }) => `续跑失败：任务「${label}」的子会话不可达（不能冷恢复）。**没有自动新建任务**——确认要重来请用 task_message({ action: 'retry' })。原因：${reason}`),
  RESUME_DELIVERY_FAILED: PT(502,
    ({ reason }) => `续跑投递失败（已重试 3 次），任务状态未变、未新建任务。原因：${reason}`,
    ({ label, reason }) => `续跑投递失败：任务「${label}」状态未变、**未新建任务**（已重试 3 次；可再续跑一次，或改用 task_message({ action: 'retry' })）。原因：${reason}`),
  CLOSE_TASK_ENDED: B(409, ({ label, statusLabel }) => `任务「${label}」已结束（${statusLabel}），无需确认。`),
  CLOSE_NOT_DELIVERED: PT(409,
    ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，只有「待确认」的任务能确认完成；在跑的先等它交付，卡住的用「追加」续派或「停止」取消。`,
    ({ label, statusLabel }) => `任务「${label}」当前是${statusLabel}，只有「待确认」的任务能确认完成；在跑的先等它交付，卡住的用 task_message 续派或 task_message({ action: 'stop' }) 取消。`),
  // P0-4 显式计划批准（task_message action:'approve'）：只有工具通道（面板刻意没有批准入口）。
  PLAN_APPROVE_NOT_PLAN: T(409, ({ label }) => `任务「${label}」不是计划任务（gate:"plan"），没有计划可批准；要推进直接 task_message 续派，要新活请 task_create。`),
  PLAN_APPROVE_NOT_WAITING: T(409, ({ label, detail }) => `任务「${label}」现在不能批准：${detail}。`),
  PLAN_APPROVE_NO_BLOCKED: T(409, ({ label }) => `任务「${label}」还没交回计划（plan_state=planning，子会话仍在只读探索）：等它 task_report blocked 上报摘要 + 计划文档路径后再批准。`),
  PLAN_APPROVE_NO_PLAN_PATH: T(409, ({ label }) => `任务「${label}」还没有落盘的计划文档（plan_path 为空）：让子会话先 plan_save 把计划写进 reports/plans/，再批准。`),
  DELETE_TASK_ACTIVE: PT(409,
    ({ label, statusLabel }) => `任务「${label}」还在${statusLabel}，不能删除；先「停止」再删。`,
    ({ label, statusLabel }) => `任务「${label}」还在${statusLabel}，不能删除；先 task_message({ action: 'stop' }) 再删。`),
  DELETE_HAS_ACTIVE_DEPENDENTS: B(409, ({ label, links }) => `还有活跃任务依赖「${label}」（${links}），删了会让它们变成缺前置；先处理下游再删。`),
  ARTIFACT_NOT_FOUND: P(404, ({ path }) => `这条任务的产物里没有 ${path ?? ''}`),
  ARTIFACT_MISSING: P(404, ({ path }) => `产物文件不存在：${path ?? ''}`),
  ARTIFACT_NOT_FILE: P(400, ({ path }) => `只能预览普通文件：${path ?? ''}`),
  ARTIFACT_READ_FAILED: P(500, ({ reason }) => `读取产物失败：${reason ?? ''}`),
  // 工作台 v1（P11）：组元数据 / 计划日 / 自动化。全部只服务面板端点，不暴露成工具。
  GROUP_NOT_FOUND: P(404, ({ groupId }) => `没有组 ${groupId ?? ''}：组来自 task_create({ group })，工作台不直接造任务。`),
  GROUP_NAME_INVALID: P(400, ({ reason }) => `组名不可用：${reason ?? '需要 1–40 个字'}`),
  GROUP_NAME_TAKEN: P(409, ({ name }) => `已经有一个组叫「${name ?? ''}」，换个名字再试。`),
  GROUP_CONFLICT: P(409, () => '这个组刚被别处改过：刷新后再改一次（不会静默覆盖）。'),
  GROUP_ARCHIVED: P(409, ({ groupId }) => `组 ${groupId ?? ''} 已归档：先取消归档再改。`),
  GROUP_NOT_CONFIRMED: P(409, () => '归档需要二次确认：请勾选确认后再提交。'),
  PLAN_TASK_NOT_FOUND: P(404, ({ taskId }) => `没有任务 ${taskId ?? ''}，无法排期。`),
  PLAN_TASK_ENDED: P(409, ({ label, statusLabel }) => `任务「${label}」已经结束（${statusLabel}），排期只对活跃/待确认任务有意义。`),
  PLAN_TIME_INVALID: P(400, ({ reason }) => `排期时间不可用：${reason ?? '需要 ISO 时间或 null（清除排期）'}`),
  AUTOMATION_UNAVAILABLE: P(502, () => '宿主没有可用的自动化（schedule）服务：装好 @deepseek-ai/dsh-tool-schedule 并彻底重启 DSH 后再试；现有任务编排不受影响。'),
  AUTOMATION_TARGET_INVALID: P(409, () => '自动化只能投递到唯一主会话（this_session）：先打开主会话再建。'),
  AUTOMATION_TIMING_INVALID: P(400, ({ reason }) => `触发时间不可用：${reason ?? '支持 每天/每周/自定义 cron'}`),
  AUTOMATION_CONFLICT: P(409, () => '这条自动化刚被别处改过（或宿主侧已变更）：刷新后再改，不会强行覆盖。'),
  AUTOMATION_NOT_FOUND: P(404, ({ id }) => `没有这条自动化 ${id ?? ''}。`),
  AUTOMATION_NOT_CONFIRMED: P(409, () => '创建/修改/删除自动化需要你明确授权：请勾选确认后再提交。'),
  AUTOMATION_FAILED: P(502, ({ reason }) => `宿主拒绝了这次自动化操作：${reason ?? '未知原因'}`),
  // host-route（路由层兜底，不是 panel/工具动作本身）
  PANEL_ACTIONS_UNAVAILABLE: P(500, () => 'panel-actions-unavailable'),
  ACTION_FAILED: P(500, ({ reason }) => `动作失败：${reason}`),
  OPEN_MAIN_UNAVAILABLE: P(500, () => 'open-main-unavailable'),
  OPEN_MAIN_FAILED: P(500, ({ reason }) => `打开主会话失败：${reason}`),
  // adopt（0.25.0）：把已有会话设为协调者（会话头「设为协调者」按钮）。只切指针，不归档旧会话。
  ADOPT_UNAVAILABLE: P(500, () => '缺少「设为协调者」实现（插件装配不完整）'),
  ADOPT_NO_SESSION: P(409, () => '会话不存在或还没加载：请先打开那个会话再试。'),
  ADOPT_NOT_COCKPIT: P(409, ({ cwd }) => `只能把已登记工作区里的会话设为协调者（该会话目录：${cwd ?? '未知'}，不是任何已登记工作区）。`
    + '先在目标工作区新建一个空白会话、选「协调者」预设，再点「设为协调者」。'),
  ADOPT_NOT_LIVE: P(409, () => '该会话还没加载（agent 未起）：先在它里面发一条消息，然后再点「设为协调者」。'),
  ADOPT_PRESET_LOCKED: P(409, ({ preset, reason }) => `该会话已经用其他预设开始（${preset ?? '未知'}），宿主不允许中途换预设：`
    + '请在该会话所在工作区新建一个空白会话并选「协调者」预设，再设为协调者（任意已登记工作区同理）。'
    + `${reason === undefined ? '' : `（${reason}）`}`),
  ADOPT_BUSY: P(409, () => '另一次「设为协调者」正在进行，请稍后再试。'),
  ADOPT_FAILED: P(500, ({ reason }) => `切换协调者失败：${reason ?? '未知原因'}`),
  ADOPT_CREATE_FAILED: P(502, ({ reason }) => `新建协调者会话失败（原协调者保持不变）：${reason ?? '未知原因'}`),
  // drop（0.36.0）：让一个会话退出协调者名单（面板「本会话退出协调者」）。
  DROP_UNAVAILABLE: P(500, () => '缺少「退出协调者」实现（插件装配不完整）'),
  DROP_NO_SESSION: P(409, () => '没有指定要退出的会话：请刷新面板后重试。'),
  DROP_NOT_FOUND: P(409, () => '这个会话已经不在协调者名单里了：刷新面板即可。'),
  DROP_FAILED: P(500, ({ reason }) => `退出协调者失败：${reason ?? '未知原因'}`),
  // 派发/投递目标（任务创建者）当时没打开（0.36.0 多协调者，用户拍板：直接失败，不回落主协调者）。
  TASK_DISPATCH_COORDINATOR_OFFLINE: P(409, ({ sessionId }) => `创建这条任务的协调者会话（${sessionId ?? '未知'}）当前没打开：`
    + '请先在左侧会话列表打开它，或把任务重派给当前协调者。'),
  UNKNOWN_ENDPOINT: P(400, () => 'unknown-endpoint'),
  // 非阻断警告：stop 已成功，但收子会话/队列/写权限释放失败（只在面板 warnings 里出现）
  STOP_DISPATCH_FAILED: P(200, ({ reason }) => `停止子会话失败：${reason}`),
  STOP_QUEUE_FAILED: P(200, ({ reason }) => `停止时更新队列失败：${reason}`),
  STOP_RELEASE_FAILED: P(200, ({ reason }) => `释放写权限失败：${reason}`),
} satisfies Record<string, ActionErrorDefinition>)

/** 错误码联合（从既有常量派生；新增/删除码只改上面一处）。 */
export type ActionErrorCode = keyof typeof ACTION_ERRORS

/** 通道联合（面板 / 工具）。 */
export type ActionErrorChannel = 'panel' | 'tool'

/** 按通道渲染错误文案。code 或通道未定义属于编程错误，直接抛，避免静默成 400。 */
export function actionErrorText(channel: ActionErrorChannel, code: string, params: ErrorParams = {}): string {
  const found: ActionErrorDefinition | undefined = (ACTION_ERRORS as Readonly<Record<string, ActionErrorDefinition>>)[code]
  if (found === undefined) throw new Error(`未定义的动作错误码：${code}`)
  const render = found[channel]
  if (typeof render !== 'function') throw new Error(`动作错误码 ${code} 没有 ${channel} 文案`)
  return render(params)
}

/** 面板统一失败结果。 */
export interface PanelFailure {
  ok: false
  code: string
  error: string
  [key: string]: unknown
}

export function panelFailure(code: string, params: ErrorParams = {}, extra: Record<string, unknown> = {}): PanelFailure {
  return { ok: false, code, error: actionErrorText('panel', code, params), ...extra }
}

/** 工具层保持字符串返回，文案同样来自上表。 */
export function toolFailure(code: string, params: ErrorParams = {}): string {
  return actionErrorText('tool', code, params)
}

/** 面板动作结果 → HTTP 状态：成功 200；已知 code 用映射；旧格式（无 code）保持 400。 */
export function panelHttpStatus(result: unknown): number {
  if (result !== null && typeof result === 'object' && (result as { ok?: unknown }).ok === true) return 200
  const code = result !== null && typeof result === 'object' ? (result as { code?: unknown }).code : undefined
  const found = typeof code === 'string' ? (ACTION_ERRORS as Readonly<Record<string, ActionErrorDefinition>>)[code] : undefined
  return found?.http ?? 400
}

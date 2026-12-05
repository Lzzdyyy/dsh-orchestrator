/**
 * 面板与宿主的 HTTP 契约（P7 / T7.2 迁入）：全部走 POST ${ROUTE}，payload 带 endpoint。
 *
 * - 只读：snapshot / detail / artifacts / preview / session-role
 * - 写动作：stop / retry / message / delete（幂等键 clientRequestId）、open-main
 * 端点白名单与零写入约束由服务端 src/host-route.js 与 test/host-route.test.js 兜住。
 */
import { ROUTE } from './constants.js'

export const readSnapshot = async signal => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'snapshot' }),
    signal,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = await response.json()
  if (body === null || typeof body !== 'object' || body.ok !== true) throw new Error((body && body.error) || 'bad-response')
  return body
}

// 固定入口：由插件创建/打开唯一主会话，创建后直接跳过去。
export const openMainSession = async () => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'open-main' }),
  })
  const body = await response.json()
  if (body && body.ok === true && typeof body.sessionId === 'string') return body
  throw new Error((body && body.error) || '打开主会话失败')
}

// 面板动作统一失败格式是 { ok:false, code, error }；code 稳定可编程，error 是给人看的中文。
// Error 上同时挂 code/status，runPanel 才能把错误码显示在面板里。
export const actionFailure = (body, status) => {
  const failure = new Error((body && body.error) || `HTTP ${status}`)
  if (body && typeof body.code === 'string' && body.code !== '') failure.code = body.code
  failure.status = status
  return failure
}

// 每次 message 点击生成一个请求 id：host-route 按 (taskId, clientRequestId) 去重，
// 网络重发/重复点击不会把同一条消息投递两次。
export const newRequestId = () => {
  const source = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (source && typeof source.randomUUID === 'function') return source.randomUUID()
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// 面板动作：detail/artifacts 只读，stop/retry/message 是写动作。
export const readDetail = async taskId => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'detail', taskId }),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

// 产物库：一次取最多 200 条，前端按项目/日期分组；预览端点只读文件前 64 KiB。
export const readArtifacts = async (limit = 200, signal) => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'artifacts', limit }),
    signal,
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

export const readPreview = async (taskId, path) => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'preview', taskId, path }),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

export const panelAction = async (endpoint, taskId, extra = {}) => {
  const payload = { endpoint, taskId, ...extra }
  if (endpoint === 'message' && (typeof payload.clientRequestId !== 'string' || payload.clientRequestId === '')) {
    payload.clientRequestId = newRequestId()
  }
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

// 面板按钮和侧栏启动器共用同一条 open-main；并发点击合并成一次（平台侧创建没有互斥）。
let openMainInFlight = null
export const openMainOnce = () => {
  if (openMainInFlight !== null) return openMainInFlight
  const run = openMainSession()
  openMainInFlight = run
  const clear = () => { if (openMainInFlight === run) openMainInFlight = null }
  run.then(clear, clear)
  return run
}

// 0.25.0 / 0.36.0：把指定会话设为协调者（会话头「设为协调者」= 加入协调者名单，不改主协调者）。
// 服务端不改名、不归档、不退役旧会话；失败返回稳定 code（宿主渲染中文文案）。
export const adoptCoordinator = async sessionId => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'adopt-session', sessionId }),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

// 0.36.0：让指定会话退出协调者名单（面板「主会话」行的「本会话退出」，仍需两步确认）。
// 服务端只改名单：删首位则下一位升主；删光等价「尚未打开主会话」。
export const dropCoordinator = async sessionId => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'drop-coordinator', sessionId }),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

// ---------------------------------------------------------------------------
// 工作台 v1（P11）：组 / 排期（L1）/ 自动化（L2）
// 只读端点：groups / group / calendar / automations；写端点：group-save / group-archive /
// plan-set / automation-save / automation-toggle / automation-delete。
// 写端点统一带 clientRequestId（服务端按 endpoint+目标+id 做进程内幂等）与 confirm（危险动作）。
// ---------------------------------------------------------------------------
const postEndpoint = async (payload, signal) => {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal === undefined ? {} : { signal }),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw actionFailure(body, response.status)
}

export const readGroups = (signal) => postEndpoint({ endpoint: 'groups' }, signal)

// t-a79e12d8：主会话导航待办（服务端只建会话 + 切指针，跳转只能客户端做）。
// 轮询 `main-nav`；处理完（成功或最终失败）用 `main-nav-ack` 让服务端丢掉这条待办。
export const readMainNav = () => postEndpoint({ endpoint: 'main-nav' })
export const ackMainNav = ({ id, ok, error } = {}) => postEndpoint({
  endpoint: 'main-nav-ack',
  id,
  ok: ok === true,
  ...(typeof error === 'string' && error !== '' ? { error } : {}),
})

export const readGroup = (groupId, signal) => postEndpoint({ endpoint: 'group', groupId }, signal)

export const readCalendar = (from, to, signal) => postEndpoint({ endpoint: 'calendar', from, to }, signal)

export const readAutomations = (signal) => postEndpoint({ endpoint: 'automations' }, signal)

/** 复盘页：窗口内交付/确认/平均时长/失败归因/产物类型/组排行（服务端只读台账既有时间戳）。 */
export const readStats = (days, signal) => postEndpoint({ endpoint: 'stats', days }, signal)

/** 工作台写动作：统一补 clientRequestId，失败按 code 抛（与面板动作同一套错误格式）。 */
const workbenchAction = (endpoint, payload) => postEndpoint({
  endpoint,
  ...payload,
  clientRequestId: payload?.clientRequestId ?? newRequestId(),
})

export const saveGroup = payload => workbenchAction('group-save', payload)

export const archiveGroup = (id, archived) => workbenchAction('group-archive', { id, archived, confirm: true })

export const setPlan = (taskId, plannedAt) => workbenchAction('plan-set', { taskId, plannedAt })

export const toggleAutomation = (id, active) => workbenchAction('automation-toggle', { id, active, confirm: true })

export const deleteAutomation = id => workbenchAction('automation-delete', { id, confirm: true })

// ---------------------------------------------------------------------------
// 0.32.0 能力包（P4）：一个只读快照 + 窄写口。
// 写动作统一带 clientRequestId（服务端按 endpoint+id+ref 去重）与 confirm；
// env-set 的值只在请求体里过一手，响应与日志都不回显。
// ---------------------------------------------------------------------------
export const readPackSnapshot = (signal) => postEndpoint({ endpoint: 'pack-snapshot' }, signal)

export const describePack = id => postEndpoint({ endpoint: 'pack-describe', id })

export const openPackSession = (id, cwd) => postEndpoint({
  endpoint: 'pack-open',
  id,
  ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
  clientRequestId: newRequestId(),
})

export const installPackCli = (id, cliId, planHash) => postEndpoint({
  endpoint: 'pack-install', id, cliId, planHash, confirm: true, clientRequestId: newRequestId(),
})

export const uninstallPackCli = (id, cliId) => postEndpoint({
  endpoint: 'pack-uninstall', id, cliId, clientRequestId: newRequestId(),
})

export const deletePack = id => postEndpoint({
  endpoint: 'pack-delete', id, confirm: true, clientRequestId: newRequestId(),
})

export const copyPackEnvCommand = (id, ref) => postEndpoint({ endpoint: 'pack-env-copy', id, ref })

export const setPackEnv = (id, ref, value) => postEndpoint({
  endpoint: 'pack-env-set', id, ref, value, confirm: true, clientRequestId: newRequestId(),
})

// ---------------------------------------------------------------------------
// 插件页角色编辑器：一个只读投影（当前角色 + 可派路由）+ 一个窄写口（整表保存）。
// 写口只能走 `roles-save`（服务端 → src/roles.js#saveRoles）；页面不直写配置。
// 失败时把 `problems`/`efforts` 挂到 Error 上，供字段下内联报错。
// ---------------------------------------------------------------------------
const withRoleProblems = (body, failure) => {
  if (Array.isArray(body?.problems)) failure.problems = body.problems
  if (Array.isArray(body?.efforts)) failure.efforts = body.efforts
  return failure
}

export const readRolesSnapshot = sessionId => postEndpoint({
  endpoint: 'roles-snapshot',
  ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
})

// 路由下拉目录（provider → model → reasoning 档位）：服务端读宿主 llm 注册表，与保存期校验同一份。
export const readRolesCatalog = sessionId => postEndpoint({
  endpoint: 'roles-catalog',
  ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
})

export const saveRolesTable = async ({ roles, revision, sessionId }) => {
  const payload = {
    endpoint: 'roles-save',
    roles,
    // 整表版本（roles-snapshot 下发）：与当前表不一致 → 409 ROLES_CONFLICT，不静默覆盖别的页面。
    revision,
    clientRequestId: newRequestId(),
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
  }
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await response.json()
  if (body && body.ok === true) return body
  throw withRoleProblems(body, actionFailure(body, response.status))
}

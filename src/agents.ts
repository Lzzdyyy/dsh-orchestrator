// 宿主 `agents` 服务与 `subagent/*` 载荷的通用反查。
// 宿主事件只把 info 传给监听器（`(this, info)`），父 agent 要用 `agents.get(info.parentSessionId)` 取。
export const agentById = (service: unknown, id: string): unknown => {
  if (service === null || typeof service !== 'object') return undefined
  const get = Reflect.get(service, 'get')
  if (typeof get !== 'function') return undefined
  return get.call(service, id)
}

export const parentSessionIdOf = (info: unknown): string | undefined => {
  if (info === null || typeof info !== 'object') return undefined
  const id: unknown = Reflect.get(info, 'parentSessionId')
  if (typeof id !== 'string' || id === '') return undefined
  return id
}

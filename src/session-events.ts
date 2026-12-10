// 会话事件读通道：宿主三种形状（live 会话 `ownEvents()` → `snapshotEvents()` → `events` 数组）。
//
// 只归一「怎么读」，「读不到怎么办」留给调用方：
//   - worker-authorizer：`undefined` = 读通道不可用（fail closed 成 WORKER_UNSUPPORTED）；
//   - artifact/collect：`?? []` = 没有事件。
//
// 宿主事件按契约是对象（`{type, seq, time, data, …}`）：返回类型按对象数组收窄，读取方不必逐个判空。
export interface SessionEvent {
  type?: unknown
  seq?: unknown
  time?: unknown
  data?: unknown
  [key: string]: unknown
}

/** 宿主会话三种事件读法的最小形状（结构判定，不要求真会话对象）。 */
export interface SessionEventsSource {
  ownEvents?: () => unknown
  snapshotEvents?: () => unknown
  events?: unknown
}

/** 事件数组，或 undefined（三种形状都取不到 / 读的时候抛错）。 */
export function sessionEventsOf(session: unknown): SessionEvent[] | undefined {
  if (session === null || session === undefined) return undefined
  const source = session as SessionEventsSource
  try {
    let events: unknown
    if (typeof source.ownEvents === 'function') events = source.ownEvents()
    else if (typeof source.snapshotEvents === 'function') events = source.snapshotEvents()
    else if (Array.isArray(source.events)) events = source.events
    return Array.isArray(events) ? (events as SessionEvent[]) : undefined
  } catch {
    return undefined
  }
}

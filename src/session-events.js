// 会话事件读通道：宿主三种形状（live 会话 `ownEvents()` → `snapshotEvents()` → `events` 数组）。
//
// 只归一「怎么读」，「读不到怎么办」留给调用方：
//   - worker-authorizer：`undefined` = 读通道不可用（fail closed 成 WORKER_UNSUPPORTED）；
//   - artifact-collect：`?? []` = 没有事件。
//
// @returns 事件数组，或 undefined（三种形状都取不到 / 读的时候抛错）。
export function sessionEventsOf(session) {
  if (session === null || session === undefined) return undefined
  try {
    let events
    if (typeof session.ownEvents === 'function') events = session.ownEvents()
    else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
    else if (Array.isArray(session.events)) events = session.events
    return Array.isArray(events) ? events : undefined
  } catch {
    return undefined
  }
}

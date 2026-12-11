// runtime 族内共享的纯小工具（只放语义逐字一致的判定，不放业务渲染）。

/** 可 then 的返回值（同步 send / 异步通道同一口径）。 */
export const isThenable = (value: unknown): value is Promise<unknown> =>
  value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function'

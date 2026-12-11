// 能力包面板的服务端投影（P4）：只做「读快照 / 窄写口」，不新增任何派发语义。
//
// 为什么要单独一层而不是让路由直接调 service：
//   - 路由层只该做「鉴权 → 参数 → 结果 → HTTP」，投影里要处理「哪些字段能下发、只读投影不许写」；
//   - 面板与工具共用 service 闸门（confirm/planHash/幂等），这层只做参数窄化与字段白名单，
//     不复制业务判断（复制就一定会漂移）。
//
// 硬约束：
//   - `snapshot()` **不写盘、不 spawn**（`persist:false`：不写 health.json、不清理 trash）；
//   - `envSet` 的值只在调用栈里过一手，绝不进返回值/日志（service 已保证，这里也不附加）；
//   - 打开包会话/安装/删除都要宿主侧再判一次（面板按钮不是授权）。

/** 只读快照的形状（包列表 + 可用性）。 */
export interface PackListSnapshot {
  ok: boolean
  usable: boolean
  code?: string
  error?: string
  packs: unknown[]
}

/** service 暴露给面板的窄口（其余字段转发，语义在 service）。 */
export interface PackPanelService {
  list: (options?: { persist?: boolean }) => { ok: boolean; usable?: boolean; code?: string; error?: string; packs?: unknown[] }
  describe: (id: string) => unknown
  open: (id: string, options?: { cwd?: string }) => unknown
  install: (id: string, cliId: string, options?: { confirm?: boolean; expectedPlanHash?: string }) => unknown
  uninstall: (id: string, cliId: string) => unknown
  delete: (id: string, options?: { confirm?: boolean }) => unknown
  envCopy: (id: string, ref: string) => unknown
  envSet: (id: string, ref: string, value: string, options?: { confirm?: boolean }) => unknown
}

export function createPackPanel({ service }: { service?: PackPanelService } = {}): {
  snapshot: () => PackListSnapshot
  describe: (id: string) => unknown
  open: (id: string, cwd?: string) => unknown
  install: (id: string, cliId: string, options?: { confirm?: boolean; planHash?: string }) => unknown
  uninstall: (id: string, cliId: string) => unknown
  remove: (id: string, options?: { confirm?: boolean }) => unknown
  envCopy: (id: string, ref: string) => unknown
  envSet: (id: string, ref: string, value: string, options?: { confirm?: boolean }) => unknown
} {
  if (service === undefined) throw new Error('createPackPanel 需要 service')

  /** 只读快照：包列表 + 可用性 + 实测安装数据。 */
  const snapshot = (): PackListSnapshot => {
    const result = service.list({ persist: false })
    return {
      ok: result.ok === true,
      usable: result.usable === true,
      ...(result.ok === true ? {} : { code: result.code, error: result.error }),
      packs: result.packs ?? [],
    }
  }

  const describe = (id: string) => service.describe(id)

  const open = (id: string, cwd?: string) => service.open(id, { cwd })

  const install = (id: string, cliId: string, { confirm, planHash }: { confirm?: boolean; planHash?: string } = {}) => service.install(id, cliId, { confirm, expectedPlanHash: planHash })

  const uninstall = (id: string, cliId: string) => service.uninstall(id, cliId)

  const remove = (id: string, { confirm }: { confirm?: boolean } = {}) => service.delete(id, { confirm })

  const envCopy = (id: string, ref: string) => service.envCopy(id, ref)

  const envSet = (id: string, ref: string, value: string, { confirm }: { confirm?: boolean } = {}) => service.envSet(id, ref, value, { confirm })

  return { snapshot, describe, open, install, uninstall, remove, envCopy, envSet }
}

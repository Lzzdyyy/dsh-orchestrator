// 类型声明：mirror-sync.mjs 被 TypeScript 测试引用（scripts 目录不在 tsc 检查范围内）。
// 只声明测试面用到的常量与函数；实现保持原样，运行期不受影响。

/** 注入用的 fetch 响应（测试桩只需要状态，PUT 路径才读 text）。 */
export interface MirrorFetchResponse {
  ok?: boolean
  status: number
  text?: () => Promise<string>
  json?: () => Promise<unknown>
}

/** 注入用的 fetch 实现。 */
export type MirrorFetch = (url: string, init?: { method?: string; headers?: Record<string, string> }) => Promise<MirrorFetchResponse>

export interface MirrorProbe {
  state: 'ready' | 'absent' | 'unknown'
  status?: number
  reason?: string
  hint?: string
  url: string
}

export interface MirrorMainDeps {
  fetchImpl?: MirrorFetch
  sleepImpl?: (ms: number) => Promise<unknown>
  now?: () => number
}

export interface MirrorArgs {
  check: boolean
  wait: boolean
  help: boolean
  timeout: number
  interval: number
  retrigger: number
  version?: string
  packageName?: string
}

export const ENDPOINT: string
export const UPSTREAM: string
export function syncUrl(name: string, endpoint?: string): string
export function versionUrl(name: string, version: string, endpoint?: string): string
export function cacheBust(url: string, now?: number): string
export function probeVersion(name: string, version: string, options?: { endpoint?: string; now?: number; fetchImpl?: MirrorFetch }): Promise<MirrorProbe>
export function describeUnknown(probe: MirrorProbe): string
export function parseArgs(argv: string[]): MirrorArgs
export function main(argv: string[], deps?: MirrorMainDeps): Promise<number>

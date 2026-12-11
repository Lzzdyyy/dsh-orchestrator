// worker 钉（provider/model）：形状校验 + 派发期路由校验。
// 判据单源在 worker-authorizer（`pickWorkerPin` / `workerRouteProblem`），这里只做 backend 能力检查与复查。
import { pickWorkerPin, workerRouteProblem } from '../../../kernel/src/worker-authorizer.ts'
import type { LlmRegistryLike, WorkerPin } from '../../../kernel/src/worker-authorizer.ts'
import type { AgentLike, ProviderBackend, SubagentsService } from './parent.ts'

/** 带 `code` 的错误（派发层的拒绝码统一这样抛）。 */
export const workerError = (code: string): Error & { code: string } => Object.assign(new Error(code), { code })

/** `createWorkerGuard` 的入参。 */
export interface WorkerGuardOptions {
  /** 平台 subagents 服务（读 provider 能力用）。 */
  subagents: SubagentsService
  provider: string
  /** 模型路由表（惰性取；不可用时路由校验 fail closed）。 */
  llm?: () => LlmRegistryLike | undefined
}

export function createWorkerGuard({ subagents, provider, llm }: WorkerGuardOptions) {
  const nativeWorkerProvider = (): ProviderBackend => {
    const backend = provider === 'spawn' ? subagents.getProvider?.(provider) : undefined
    if (backend === undefined || backend.capabilities?.agentOptions !== true) {
      throw workerError('WORKER_UNSUPPORTED')
    }
    return backend
  }
  // 只做形状校验：判据单源在 worker-authorizer 的 `pickWorkerPin`（角色默认路由同一套）。
  // 抛错条件与错误码逐字不变：非对象/数组/白名单外键/缺 provider·model/空值或带首尾空白 → INVALID_WORKER。
  const validateWorkerShape = (worker: unknown): WorkerPin => {
    const pin = pickWorkerPin(worker)
    if (pin === undefined) throw workerError('INVALID_WORKER')
    return pin
  }
  // 派发期：路由校验的单点在 worker-authorizer 的 `workerRouteProblem`（读策略 + 判定 + 预检 + 拒派码）。
  // 这里只留 backend 能力检查、abort 透传与「解析期间 backend 被换掉」的复查。
  const validateWorker = async (worker: unknown, signal: AbortSignal | undefined, parent: AgentLike): Promise<WorkerPin> => {
    const pin = validateWorkerShape(worker)
    const backend = nativeWorkerProvider()
    const problem = await workerRouteProblem({
      session: parent.session,
      parent: { session: parent.session ?? undefined, options: parent.options },
      pin,
      registry: llm?.(),
      signal,
    })
    if (problem !== undefined) throw workerError(problem)
    signal?.throwIfAborted()
    // backend 在解析期间被换掉：解析结果不再对应现行后端，按不可兑现处理。
    if (nativeWorkerProvider() !== backend) {
      throw workerError('WORKER_UNSUPPORTED')
    }
    return pin
  }
  return { validateWorker }
}

// 宿主能力快照：装配完成后记一次，尽量反映真实可用面（服务仍可能晚加载，缺失如实记录、不猜）。
// 面板诊断行与工具返回后续直接读 host.report()，不另存副本。
import { probeCompaction } from '../packages/surfaces/src/main-context.ts'
import type { AgentPresetsLike, TokenMeter } from '../packages/surfaces/src/main-context/facts.ts'
import type { Logger } from '../packages/kernel/src/log.ts'
import type { createHostCapabilities } from '../packages/kernel/src/host-capabilities.ts'
import type { CoordinatorAgent } from './context.ts'

export interface HostReportInput {
  host: ReturnType<typeof createHostCapabilities>
  logger: Logger
  coordinator: () => CoordinatorAgent | undefined
  serviceAs: <T>(name: string) => T | undefined
}

export function logHostCapabilities({ host, logger, coordinator, serviceAs }: HostReportInput): void {
  const hostReport = host.report()
  // 0.25.0：压缩能力只读探测（serviceFor/compactNow 存在性 + 能否读到宿主 thresholdRatio）。
  // 只记诊断，不触发任何动作——压缩始终由宿主自己做。
  const compactionProbe = (() => {
    try {
      return probeCompaction({
        agent: coordinator(),
        agentPresets: serviceAs<AgentPresetsLike>('agentPresets'),
        tokenMeter: serviceAs<TokenMeter>('tokenMeter'),
      })
    } catch { return null }
  })()
  logger.log('host.capabilities', {
    detail: {
      version: hostReport.version.version ?? null,
      versionSource: hostReport.version.source,
      versionStatus: hostReport.version.status,
      available: hostReport.available,
      total: hostReport.total,
      missing: hostReport.missing,
      compaction: compactionProbe,
    },
  })
}

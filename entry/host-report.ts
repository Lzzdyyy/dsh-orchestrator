// 宿主能力快照：装配完成后记一次，尽量反映真实可用面（服务仍可能晚加载，缺失如实记录、不猜）。
// 面板诊断行与工具返回后续直接读 host.report()，不另存副本。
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
  logger.log('host.capabilities', {
    detail: {
      version: hostReport.version.version ?? null,
      versionSource: hostReport.version.source,
      versionStatus: hostReport.version.status,
      available: hostReport.available,
      total: hostReport.total,
      missing: hostReport.missing,
    },
  })
}

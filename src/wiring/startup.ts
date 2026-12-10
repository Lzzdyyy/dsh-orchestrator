// 启动期自愈与迁移：apply() 打开台账之后立刻跑的那一段。全部幂等、失败只 warn、不阻断加载。
import type { DatabaseSync } from 'node:sqlite'
import type { ConfigShape } from '../config.ts'
import { getMainSessionId, getSetting, setCoordinatorIds } from '../ledger.ts'
import { parseCoordinatorIds, serializeCoordinatorIds } from '../coordinator-set.ts'
import { cleanupLegacyRotation } from '../main-context.ts'
import { maintainMemories, reconcileStateExpiry } from '../memory.ts'
import { migrateLegacyPreferences } from '../preferences.ts'

/** 宿主版本自检视图（只读；实际实现见 src/host-capabilities.ts 的 version()）。 */
export interface StartupHostVersion {
  version?: unknown
  status?: unknown
  baseline?: unknown
}

/** 本文件只消费宿主访问层的版本自检一个入口。 */
export interface StartupHost {
  version: () => StartupHostVersion
}

/** 装配依赖（logger 一定有 `log`，`info` 是可选的人类可读通道）。 */
export interface StartupWiringDeps {
  db: DatabaseSync
  config: ConfigShape
  logger: {
    log: (event: string, fields?: Record<string, unknown>) => unknown
    info?: (message: string) => unknown
  }
  warnings: (message: string) => void
  host: StartupHost
}

/** 错误的可读文本（与原 `${error?.message ?? error}` 等价）。 */
const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return String(message ?? error)
}

/**
 * 跑一遍启动期的历史数据自愈 + 迁移 + 宿主版本自检。
 *
 * 顺序不能改：轮换残留 → 协调者名单自愈 → 旧偏好迁移 → 记忆生命周期 → 宿主版本诊断。
 */
export function runStartupMaintenance({ db, config, logger, warnings, host }: StartupWiringDeps): void {
  const log = (event: string, fields?: Record<string, unknown>): void => { logger.log(event, fields) }
  // 0.25.0：轮换删除后，老 profile 里残留的 main_rotation_* / main_session_created_at 一次性清掉
  // （marker 必须清：留着的话回滚旧版本会按它「补完轮换」去归档一个毫不相干的会话）。
  cleanupLegacyRotation({ db, log })
  // 0.36.0 多协调者：名单与镜像键自愈（幂等、只写 settings、绝不建会话/改会话）。
  //   - 名单里有非法项/重复/超上限 → 清洗后重写（`main.session.ids-sanitized`）；
  //   - 名单存在但 `main_session_id` 不是首位（手改/降级残留）→ 以名单为准修复（`main.session.ids-repaired`）。
  // 名单缺失时什么都不做：读路径会回落老的 `main_session_id`（存量单协调者零迁移）。
  try {
    const rawList = getSetting(db, 'main_session_ids')
    if (rawList !== undefined) {
      const mirrorBefore = getMainSessionId(db)
      const parsed = parseCoordinatorIds(rawList)
      const expected = parsed[0]
      if (serializeCoordinatorIds(parsed) !== rawList) {
        setCoordinatorIds(db, parsed)
        logger.log('main.session.ids-sanitized', { detail: { ids: parsed, raw: String(rawList).slice(0, 200) } })
      }
      const mirrorDirty = expected === undefined
        ? mirrorBefore !== undefined && mirrorBefore !== ''
        : mirrorBefore !== expected
      if (mirrorDirty) {
        setCoordinatorIds(db, parsed)
        logger.log('main.session.ids-repaired', { detail: { mirror: mirrorBefore ?? null, primary: expected ?? null, ids: parsed } })
      }
    }
  } catch (error) {
    warnings(`dsh-orchestrator: 协调者名单自愈失败（不影响加载）：${errorTextOf(error)}`)
  }
  // 0.25.1：旧版 `memory_note(kind:'preference', 不传 project)` 写在 memories 的死数据一次性搬进 settings
  // （渲染侧只读 settings，那几条以前永不生效）。幂等标记在 settings；失败不阻断加载、下次启动重试。
  try {
    migrateLegacyPreferences({ db, log })
  } catch (error) {
    warnings(`dsh-orchestrator: 旧偏好迁移失败（不影响加载，下次启动重试）：${errorTextOf(error)}`)
  }
  // 记忆生命周期（2026-11-29）：openLedger 之后先回填 + 按当前 TTL 重算，再跑一轮确定性整理。
  // 两步都幂等、只软失效；任一步失败只 warn，不阻断加载（读侧默认「全可见」，不会丢记忆）。
  try {
    const reconciled = reconcileStateExpiry(db, {
      ttlDays: config.memoryStateTtlDays,
      log,
    })
    if (reconciled.changed > 0 || reconciled.backfilled > 0) {
      logger.info?.(`dsh-orchestrator: 记忆生命周期回填 ${reconciled.backfilled} 条最后确认时间、`
        + `按 ${reconciled.ttlDays} 天重算 ${reconciled.changed} 条过期时间（已过期 ${reconciled.expired} 条）`)
    }
  } catch (error) {
    warnings(`dsh-orchestrator: 记忆生命周期回填/TTL 重算失败（不影响加载，下次启动重试）：${errorTextOf(error)}`)
  }
  try {
    maintainMemories(db, { log, onWarn: warnings })
  } catch (error) {
    warnings(`dsh-orchestrator: 记忆整理失败（不影响加载）：${errorTextOf(error)}`)
  }
  // 宿主自检（只诊断）：版本落在声明基线外时 warn 一次。真正拦人的是宿主：`package.json` 的
  // `engines.dsh` 会让宿主在**装载前**禁用本插件（装的时候拒装、启动的时候行被禁用），所以这条 warn
  // 基本只在「profile 的 compatibility.json 给了精确豁免」「本地 link / 非 profile 加载」时看得见。
  // 保留它的理由：那种场景下要能一眼看到实际版本与区间，而不是静默跑在未知形状上。
  const hostVersion = host.version()
  if (hostVersion.status === 'below' || hostVersion.status === 'above') {
    warnings(`dsh-orchestrator: 宿主版本 ${String(hostVersion.version)} ${hostVersion.status === 'below' ? '低于' : '高于'}声明的兼容基线 ${String(hostVersion.baseline)}：本行说明插件是在豁免 / 非 profile 加载下跑起来的，接口形状可能已变；升级/降级宿主后先跑 docs/compat.md 的冒烟 3 条`)
  }
}

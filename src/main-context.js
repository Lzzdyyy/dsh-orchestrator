// 主会话上下文观测 + 压力提醒（0.25.0「宿主自压 + 插件只提醒 + 手动 adopt」）：**不代压**。
//
// 分工（改动前先读）：
//   - **压缩**完全归宿主 compaction-basic（`agent/pre-step` 压力 / `agent/request-error` 溢出恢复，
//     阈值 thresholdRatio 默认 0.8，挂在每个 agent 预设的 isolate 组里）。插件**不调用 compactNow、
//     不写宿主阈值、不重试**。
//   - **插件只做两件事**：①观测（压力 / 日志体积 / 压缩次数）②压力达到**插件自己的提醒阈值**
//     （配置键 `contextPressureThreshold`，默认 0.4）时**弹一张问题卡**问用户「要不要换新协调者会话」。
//   - 用户的答案只有三个出口：去新建（插件代建并 adopt）、继续当前会话（抬 band）、稍后再说（静默）。
//     三个出口都**不改宿主压缩行为**，也不碰子会话。
//
// 数据来源（都可按任意会话取，不绑死主会话）：
//   1. 压力：`tokenMeter.contextPressure(session)` → { pressureTokens, contextWindow }；
//   2. 日志体积：`sessionPersistence.locate({ id, cwd })` + `stat`；
//   3. 压缩次数/最近一次：`sessionQuery.observeSession(sessionId).events` 里的 `compaction/*` 事件
//      （`data.turn === null` = 手动 /compact，数字 = 宿主自动）。
//
// 去重与节流（避免每回合刷屏）：
//   - 只在「打开主会话」时算一次压力（open 后异步、不阻塞），结果进内存缓存；
//   - settings `main_context_alert = { at, ratio, band, state }`：同一 band（0.1 步长）只问一次；
//     压力回落到 `阈值 − 0.05` 以下才清 alert，允许下一段再问；
//   - 提问/代建进行中不重复弹（进程内 busy 标志）；
//   - **有运行中的任务就先不问**（t-a79e12d8）：判定得出「该问」时若台账里还有非终态任务
//     （`DEFERRED_TASK_STATUSES`），改记 `main.context.alert.deferred` 并**什么都不写**——不写 asked、
//     不占 band；任务收尾后的下一次「打开主会话」自然还会问（同一 band）。原因：此时换协调者会让
//     在跑任务的回报投给旧会话，用户报告的就是这个坑。
//
// 实现按职责拆在 src/main-context/*.js（facts 观测事实 / alert 阈值与判定 / observer 观测+提醒面 /
// legacy 老键清理 / coerce 目录内共用小工具）；本文件只保留**对外导出面**，调用方 import 路径不变。
export {
  HOST_DEFAULT_THRESHOLD_RATIO, probeCompaction, readCompactionStats, readContextPressure, readLogSize,
} from './main-context/facts.js'
export {
  ALERT_BAND_STEP, ALERT_HYSTERESIS, ALERT_OPTION_CONTINUE, ALERT_OPTION_CREATE, ALERT_OPTION_LATER,
  CONTEXT_PRESSURE_THRESHOLD_DEFAULT, CONTEXT_PRESSURE_THRESHOLD_MAX, CONTEXT_PRESSURE_THRESHOLD_MIN,
  DEFERRED_TASK_STATUSES, MAIN_CONTEXT_ALERT_KEY, decideAlert, readAlertState, writeAlertState,
} from './main-context/alert.js'
export { LEGACY_ROTATION_KEYS, cleanupLegacyRotation } from './main-context/legacy.js'
export { MAIN_LOG_HINT_KEY, MAIN_LOG_HINT_MIB, createContextObserver } from './main-context/observer.js'

// 跨项目记忆：task_report done 自动沉淀，协调者可用 context({ mode: 'history' }) / memory_note 读写。
// 存储是台账同库的 memories 表；检索用关键词（CJK 二元组 + ASCII 词）+ 项目过滤，
// 不依赖平台 sessionQuery，sessionQuery 只作为 context({ mode: 'history' }) 的补充来源。
//
// M1 记忆分层（2026-11-15）：
// - 日志层 task-log（旧版本写成 task-done）：任务完成记录，只归档，**永不注入 brief**；
// - 事实层 lesson / decision / preference / note：蒸馏后的原子事实，才允许注入 brief。
// 未知 kind 一律按日志层处理（白名单），避免新 kind 意外把长文本带进 brief。
//
// M2 记忆优化（2026-11-21，审计 §7 最小落地包）：
// - 检索质量门槛：多词查询要求命中 ≥2 个词或 score ≥2，通用词进停用词（不再「永远 3 条、20% 相关」）；
// - 分层配额：decision/preference 一次最多 2 条，其余槽位给 lesson/note；
// - 淘汰分层：只有日志层参与淘汰（单项目 task-log 留最新 200 条），事实层永不删；
// - 多键检索：normalizeProjectKeys 支持单键 / 多键数组 / 'all'（context history 的 project 参数）。
//
// 实现按职责拆在 src/memory/*.ts（text 纯判定 / store 读写 / render 展示 / lessons 经验文件 /
// maintenance 生命周期）；本文件只保留**对外导出面**，调用方 import 路径不变。
export {
  DEFAULT_STATE_TTL_DAYS, FACT_CORRECTION_MARKER, GLOBAL_PROJECT, LESSONS_DIRNAME, LESSON_KIND,
  MARKER_SUPERSEDE_JACCARD, MARKER_SUPERSEDE_SHARED, MAX_FACT_CHARS, MAX_LESSON_SUMMARY_CHARS, MAX_LOG_CHARS,
  MAX_MEMORY_BLOCK, MAX_STATE_TTL_DAYS, MAX_TASK_LOG_PER_PROJECT, MAX_WORKER_MEMORIES_PER_TASK,
  MEMORY_FACT_KINDS, MEMORY_LAYERS, MEMORY_LIVE_SQL, MEMORY_SOURCE_WORKER, MEMORY_STATUS_ACTIVE,
  MEMORY_STATUS_ARCHIVED, MEMORY_STATUS_SUPERSEDED, STATE_ANCHOR_PATTERN, STATE_FACT_PATTERN,
  STATE_SUPERSEDE_JACCARD, STATE_SUPERSEDE_SHARED, TASK_LOG_KIND, distillFact, distillFacts, distillLessons,
  distillText, isInjectableKind, isStateFact, memoryHash, memoryInvalidLabel, memoryKindLabel, memoryLayerOf,
  memoryRowState, memoryTokens, normalizeStateTtlDays, projectKeyOf, stateExpiryAt, supersedeRule, taskLogText,
} from './memory/text.ts'
export type {
  DistillResult, MemoryCandidate, MemoryEntry, MemoryFactKind, MemoryLabelRow, MemoryLayer, MemoryRow,
  MemoryRowState, MemorySource, MemoryStateRow, MemoryStatus, SupersedeRule,
} from './memory/text.ts'
export {
  addMemory, countWorkerMemories, memoryHiddenCounts, normalizeProjectKeys, searchMemories,
} from './memory/store.ts'
export type {
  AddMemoryOptions, MemoryHiddenCounts, MemoryHiddenOptions, MemorySearchOptions, MemoryWriteResult,
} from './memory/store.ts'
export {
  MEMORY_AGE_HINT, buildMemoryBlock, memoryAgeLabel, memoryBlockFromRows, memoryLineLabel,
} from './memory/render.ts'
export {
  buildLessonBlock, lessonFilePath, lessonPointerBlock, renderLessonFile, writeLessonFile,
} from './memory/lessons.ts'
export type { LessonBlockResult } from './memory/lessons.ts'
export {
  forgetMemory, maintainMemories, migrateLegacyTaskDone, reconcileStateExpiry, remember,
} from './memory/maintenance.ts'
export type {
  ForgetMemoryOptions, ForgetMemoryResult, MaintenanceCounts, ReconcileResult,
} from './memory/maintenance.ts'

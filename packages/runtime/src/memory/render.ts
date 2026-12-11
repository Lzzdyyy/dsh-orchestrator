// 记忆的展示：行标签、年龄标注、内联注入块与 brief 紧凑块（只读，不写库）。
import type { DatabaseSync } from 'node:sqlite'

import { searchMemories } from './store.ts'
import {
  DAY_MS, GLOBAL_PROJECT, MAX_MEMORY_BLOCK, MEMORY_FACT_KINDS, MEMORY_LAYERS, clip, isInjectableKind,
  isStateFact, memoryKindLabel, memoryLayerOf,
} from './text.ts'
import type { MemoryEntry, MemoryLabelRow } from './text.ts'

const dateOf = (createdAt: unknown): Date =>
  new Date(typeof createdAt === 'number' ? createdAt : String(createdAt))

export const dayOf = (createdAt: unknown): string => {
  const date = dateOf(createdAt)
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} `
}
/** 注入块用的短日期（MM-DD）：省预算，同时保留「哪天写的」。 */
export const shortDayOf = (createdAt: unknown): string => {
  const date = dateOf(createdAt)
  return Number.isNaN(date.getTime())
    ? ''
    : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
const ageDaysOf = (createdAt: unknown, now: number = Date.now()): number | null => {
  const time = dateOf(createdAt).getTime()
  if (Number.isNaN(time)) return null
  return Math.max(0, Math.floor((now - time) / DAY_MS))
}
/** 年龄标注：今天 / N 天前（检索与注入都要让人看见「这条多旧」）。 */
export function memoryAgeLabel(createdAt: unknown, now: number = Date.now()): string {
  const days = ageDaysOf(createdAt, now)
  if (days === null) return ''
  return days <= 0 ? '今天' : `${days} 天前`
}
/** 行标签：状态/快照类事实统一显示「现状」，其余沿用 kind 标签（日志层不参与状态判定）。 */
export function memoryLineLabel(row: MemoryLabelRow | undefined): string {
  const isFact = memoryLayerOf(row?.kind) === MEMORY_LAYERS.fact
  return isFact && isStateFact(String(row?.text ?? '')) ? '现状' : memoryKindLabel(row?.kind)
}
const truncatedOf = (row: { truncated?: unknown } | undefined): boolean =>
  Number(row?.truncated) === 1 || row?.truncated === true
export const truncationSuffix = (row: { truncated?: unknown } | undefined): string =>
  (truncatedOf(row) ? '（写入时截断）' : '')
/** 「用前核对」页脚：注入块与指针块都带一句（体积 ≈26 字，仍受 maxChars 约束）。 */
export const MEMORY_AGE_HINT = '（涉及版本/状态/进度的记忆可能已过时，用前先核对）'
const inlineMemoryLine = (row: MemoryEntry, now: number = Date.now()): string => {
  const age = memoryAgeLabel(row.createdAt, now)
  return `- ${shortDayOf(row.createdAt)}${age === '' ? '' : `（${age}）`}[${memoryLineLabel(row)}] ${clip(row.text, 300)}${truncationSuffix(row)}`
}

/** 内联记忆块（context 的项目背景 / 降级路径用）：每条一行，总长受 maxChars 约束。 */
export function memoryBlockFromRows(rows: readonly MemoryEntry[], { maxChars = MAX_MEMORY_BLOCK, now = Date.now() }: { maxChars?: number; now?: number } = {}): string {
  const list = rows
  if (list.length === 0) return ''
  let block = `【历史经验】\n${list.map(row => inlineMemoryLine(row, now)).join('\n')}\n${MEMORY_AGE_HINT}`
  if (block.length > maxChars) block = `${block.slice(0, maxChars - 1)}…`
  return block
}

/**
 * 可注入分层的检索入口：层过滤 + 检索失败一律空数组（brief 块与经验文件共用同一份判据）。
 */
export function injectableRows(db: DatabaseSync, projectKey: string, query: string, limit: number, kinds: readonly string[] = MEMORY_FACT_KINDS): MemoryEntry[] {
  const injectable = (Array.isArray(kinds) ? kinds : MEMORY_FACT_KINDS).filter(isInjectableKind)
  if (injectable.length === 0) return []
  try { return searchMemories(db, { projectKey, query, limit, kinds: injectable }) } catch { return [] }
}

/**
 * brief 注入用的紧凑块；没有命中返回空串。
 * 只取事实层（lesson/decision/preference/note）：任务日志 task-log 不注入，避免 brief 被完成记录灌水。
 */
export function buildMemoryBlock(db: DatabaseSync, {
  projectKey = GLOBAL_PROJECT,
  query = '',
  limit = 3,
  maxChars = MAX_MEMORY_BLOCK,
  kinds = MEMORY_FACT_KINDS,
}: {
  projectKey?: string
  query?: string
  limit?: number
  maxChars?: number
  kinds?: readonly string[]
} = {}): string {
  return memoryBlockFromRows(injectableRows(db, projectKey, query, limit, kinds), { maxChars })
}

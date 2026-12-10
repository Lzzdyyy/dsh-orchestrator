// 经验文件：brief 只给短摘要 + 文件指针，完整经验写进 $DSH_HOME/state/orchestrator/lessons/。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import { MEMORY_AGE_HINT, dayOf, memoryAgeLabel, memoryBlockFromRows, memoryLineLabel, shortDayOf, truncationSuffix } from './render.ts'
import { searchMemories } from './store.ts'
import {
  GLOBAL_PROJECT, LESSONS_DIRNAME, MAX_LESSON_SUMMARY_CHARS, MAX_MEMORY_BLOCK, MEMORY_FACT_KINDS, clip,
  hashOf, isInjectableKind, normalizeKey,
} from './text.ts'
import type { MemoryEntry } from './text.ts'

// ---- 经验文件（L1 brief 精简） -------------------------------------------------
// brief 里只放「短摘要 + 文件指针」，完整经验写进 $DSH_HOME/state/orchestrator/lessons/，
// 子会话用 worker 预设自带的 read 就能读全文，brief 不再背整块记忆。

/** 项目目录名（可读）+ 项目键短 hash（唯一），例如 dsh-orchestrator-1a2b3c4d.md。 */
const projectSlug = (projectKey: unknown): string => {
  const key = normalizeKey(projectKey)
  if (key === GLOBAL_PROJECT) return 'global'
  const base = key.split(/[\\/]+/).filter(Boolean).pop() ?? ''
  const ascii = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return ascii === '' ? 'project' : ascii.slice(0, 32)
}

/** 记忆文件路径：同一项目始终落到同一个文件（每次派发覆盖为最新快照）。 */
export function lessonFilePath(stateDir: unknown, projectKey: string = GLOBAL_PROJECT): string {
  const key = normalizeKey(projectKey)
  return join(resolve(String(stateDir)), LESSONS_DIRNAME, `${projectSlug(key)}-${hashOf(key).slice(0, 8)}.md`)
}

/** 记忆文件正文：markdown，含完整事实文本与来源，便于子会话直接 read。 */
export function renderLessonFile({ projectKey = GLOBAL_PROJECT, rows = [], now = Date.now() }: { projectKey?: string; rows?: readonly MemoryEntry[]; now?: number } = {}): string {
  const key = normalizeKey(projectKey)
  const generated = new Date(now)
  const stamp = Number.isNaN(generated.getTime()) ? '' : generated.toISOString()
  const head = [
    `# 项目经验：${key === GLOBAL_PROJECT ? '全局（跨项目）' : key}`,
    '',
    '> 由 dsh-orchestrator 自动生成（台账 memories 事实层）。brief 里只给摘要和本文件路径，',
    '> 这里才是完整内容；要改记忆请用 memory_note / context({ mode: \'history\' })，手改会在下次派发时被覆盖。',
    ...(stamp === '' ? [] : [`> 生成时间：${stamp}`]),
    '',
  ]
  const list = rows
  const body = list.map((row, index) => {
    const meta = [
      `id：${row.id ?? '-'}`,
      row.sourceTaskId === null || row.sourceTaskId === undefined ? '' : `来源任务：${row.sourceTaskId}`,
      row.sourceSessionId === null || row.sourceSessionId === undefined ? '' : `来源会话：${row.sourceSessionId}`,
    ].filter(Boolean).join('｜')
    return [
      `## ${index + 1}. [${memoryLineLabel(row)}]${dayOf(row.createdAt).trim() === '' ? '' : ` ${dayOf(row.createdAt).trim()}`}`,
      '',
      `${String(row.text ?? '')}${truncationSuffix(row)}`,
      '',
      `- ${meta}`,
      '',
    ].join('\n')
  })
  return [...head, ...body].join('\n')
}

/** 写记忆文件；stateDir 缺失或写失败返回 undefined（调用方退回内联块）。 */
export function writeLessonFile({ stateDir, projectKey = GLOBAL_PROJECT, rows = [], now = Date.now() }: { stateDir?: unknown; projectKey?: string; rows?: readonly MemoryEntry[]; now?: number } = {}): string | undefined {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') return undefined
  if (rows.length === 0) return undefined
  try {
    mkdirSync(resolve(String(stateDir), LESSONS_DIRNAME), { recursive: true })
    const path = lessonFilePath(stateDir, projectKey)
    writeFileSync(path, renderLessonFile({ projectKey, rows, now }), 'utf8')
    return path
  } catch {
    return undefined
  }
}

/** brief 里的指针块：条数 + 每条一句短摘要 + 文件路径。路径行永不截断。 */
export function lessonPointerBlock(rows: readonly MemoryEntry[], path: unknown, { maxChars = MAX_MEMORY_BLOCK, now = Date.now() }: { maxChars?: number; now?: number } = {}): string {
  const list = rows
  if (list.length === 0 || typeof path !== 'string' || path.trim() === '') return ''
  const header = `【历史经验】${list.length} 条｜完整内容见经验文件（可 read 全文）`
  const pathLine = `完整经验：${path.trim()}`
  let lines = list.map(row => {
    const age = memoryAgeLabel(row.createdAt, now)
    return `- ${shortDayOf(row.createdAt)}${age === '' ? '' : `（${age}）`}[${memoryLineLabel(row)}] ${clip(row.text, MAX_LESSON_SUMMARY_CHARS)}`
  })
  const render = () => [header, ...lines, pathLine, MEMORY_AGE_HINT].join('\n')
  let block = render()
  // 超上限先丢摘要行，路径保留：拿不到摘要还能去文件里看，丢了路径就什么都看不到了。
  while (block.length > maxChars && lines.length > 0) {
    lines = lines.slice(0, -1)
    block = render()
  }
  return block
}

/** `buildLessonBlock` 的返回形状：指针式或降级内联。 */
export interface LessonBlockResult {
  block: string
  path?: string
  count: number
  mode: 'pointer' | 'inline'
}

/**
 * brief 用的记忆块（L1）：完整经验写记忆文件，brief 只给短摘要 + 指针。
 * 降级（mode='inline'）：stateDir 缺失 / 写文件失败 / 无命中时退回旧的内联块或无块。
 */
export function buildLessonBlock(db: DatabaseSync, {
  stateDir,
  projectKey = GLOBAL_PROJECT,
  query = '',
  limit = 3,
  maxChars = MAX_MEMORY_BLOCK,
  kinds = MEMORY_FACT_KINDS,
  now = Date.now(),
}: {
  stateDir?: unknown
  projectKey?: string
  query?: string
  limit?: number
  maxChars?: number
  kinds?: readonly string[]
  now?: number
} = {}): LessonBlockResult {
  const injectable = (Array.isArray(kinds) ? kinds : MEMORY_FACT_KINDS).filter(isInjectableKind)
  if (injectable.length === 0) return { block: '', count: 0, mode: 'inline' }
  let rows: MemoryEntry[]
  try {
    rows = searchMemories(db, { projectKey, query, limit, kinds: injectable })
  } catch {
    rows = []
  }
  if (rows.length === 0) return { block: '', count: 0, mode: 'inline' }
  const path = writeLessonFile({ stateDir, projectKey, rows, now })
  if (path === undefined) {
    return { block: memoryBlockFromRows(rows, { maxChars, now }), count: rows.length, mode: 'inline' }
  }
  return { block: lessonPointerBlock(rows, path, { maxChars, now }), path, count: rows.length, mode: 'pointer' }
}

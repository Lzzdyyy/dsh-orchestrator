// 记忆遗忘与整理（v2 计划 §11）：状态判定 / TTL / 写时取代 / 读侧过滤 / 审计窗口 / 回填重算 /
// 启动整理幂等 / 不碰经验文件 / 手工遗忘。全部在临时台账上跑，不碰真实台账。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openLedger } from '../../src/ledger.ts'
import {
  DEFAULT_STATE_TTL_DAYS, GLOBAL_PROJECT, LESSON_KIND, LESSONS_DIRNAME, MAX_FACT_CHARS, MEMORY_AGE_HINT,
  MEMORY_STATUS_ACTIVE, MEMORY_STATUS_ARCHIVED, MEMORY_STATUS_SUPERSEDED, TASK_LOG_KIND, addMemory,
  forgetMemory, isStateFact, lessonPointerBlock, maintainMemories, memoryAgeLabel, memoryBlockFromRows,
  memoryHiddenCounts, memoryInvalidLabel, memoryLineLabel, memoryRowState, projectKeyOf, reconcileStateExpiry,
  renderLessonFile, remember, searchMemories,
} from '../../src/memory.ts'
import type { MemoryEntry, MemoryWriteResult } from '../../src/memory.ts'
import type { ForgetMemoryResult, MaintenanceCounts, ReconcileResult } from '../../src/memory.ts'
import { tempDir } from '../helpers.ts'

const DAY = 86_400_000

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

const rowOf = <T>(value: unknown): T => value as T
const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : []
const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}

type RowWriteResult = Extract<MemoryWriteResult, { outcome: 'written' | 'revived' | 'renewed' }>

/** 行字段只存在于真的落到某一行上的回执；测试读字段前先把结局钉住。 */
const rowResultOf = (result: MemoryWriteResult | undefined): RowWriteResult => {
  const row = foundOf(result, '期望写入回执存在')
  if (row.outcome === 'written' || row.outcome === 'revived' || row.outcome === 'renewed') return row
  throw new Error(`期望 written/revived/renewed 回执，实际 ${row.outcome}`)
}

type ForgetMissing = Extract<ForgetMemoryResult, { outcome: 'missing' }>
type ForgetForgotten = Extract<ForgetMemoryResult, { outcome: 'forgotten' }>
type ForgetRefused = Extract<ForgetMemoryResult, { outcome: 'refused' }>
type ForgetDeleted = Extract<ForgetMemoryResult, { outcome: 'deleted' }>

/** 读 `code`/`row`/`already` 前先把结局钉住（失败与成功成员的字段面不同）。 */
const missingOf = (result: ForgetMemoryResult): ForgetMissing => {
  if (result.outcome !== 'missing') throw new Error(`期望 missing 回执，实际 ${result.outcome}`)
  return result
}
const forgottenOf = (result: ForgetMemoryResult): ForgetForgotten => {
  if (result.outcome !== 'forgotten') throw new Error(`期望 forgotten 回执，实际 ${result.outcome}`)
  return result
}
const refusedOf = (result: ForgetMemoryResult): ForgetRefused => {
  if (result.outcome !== 'refused') throw new Error(`期望 refused 回执，实际 ${result.outcome}`)
  return result
}
const deletedOf = (result: ForgetMemoryResult): ForgetDeleted => {
  if (result.outcome !== 'deleted') throw new Error(`期望 deleted 回执，实际 ${result.outcome}`)
  return result
}

const supersededResultOf = (
  result: MemoryWriteResult | undefined,
): Extract<MemoryWriteResult, { outcome: 'superseded' }> => {
  const row = foundOf(result, '期望被取代回执存在')
  if (row.outcome === 'superseded') return row
  throw new Error(`期望 superseded 回执，实际 ${row.outcome}`)
}

/** 读投影用的最小行（渲染只读 id/kind/text/createdAt/truncated）。 */
const entryOf = (row: { id: string, kind: string, text: string, createdAt: number, truncated?: boolean }): MemoryEntry => ({
  ...row,
  projectKey: GLOBAL_PROJECT,
  sourceTaskId: null,
  sourceSessionId: null,
  source: null,
  confirmedAt: null,
  useCount: 0,
  status: MEMORY_STATUS_ACTIVE,
  expiresAt: null,
  supersededBy: null,
  invalidReason: null,
  truncated: row.truncated === true,
})

/** 写入回执 → 渲染行（经验文件只读已写入的正文与元数据）。 */
const entryOfResult = (result: MemoryWriteResult): MemoryEntry => {
  if (result.outcome !== 'written') throw new Error(`entryOfResult 只接受 written 回执，实际 ${result.outcome}`)
  return entryOf({
    id: result.id, kind: result.kind, text: result.text, createdAt: result.createdAt,
    truncated: result.truncated,
  })
}

/** `memories` 表按列读回的行（测试按查询取用其中的列）。 */
interface SqlRow {
  id: string
  status: string | null
  expires_at: number | null
  last_confirmed_at: number | null
  superseded_by: string | null
  invalid_reason: string | null
  text: string
  created_at: number
  truncated: number
  n: number
}

const sqlRow = (value: unknown): SqlRow => rowOf<SqlRow>(value)

/**
 * 直接落库：隔离写时对账，专门测整理/读侧本身的判定。只写行需要的列，其余走库默认值。
 */
const insertRow = (db: DatabaseSync, {
  id, projectKey, kind = 'note', text, createdAt = Date.now(), status = MEMORY_STATUS_ACTIVE,
  expiresAt = null, truncated = 0, lastConfirmedAt = null,
}: {
  id: string
  projectKey: string
  kind?: string
  text: string
  createdAt?: number
  status?: string
  expiresAt?: number | null
  truncated?: number
  lastConfirmedAt?: number | null
}): void => {
  db.prepare(`INSERT INTO memories
    (id, project_key, kind, text, hash, created_at, status, expires_at, truncated, last_confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, projectKey, kind, text, `hash-${id}`, createdAt, status, expiresAt, truncated, lastConfirmedAt)
}

interface LogEvent {
  event: string
  fields?: { detail?: Record<string, unknown> }
}

const runMaintain = (db: DatabaseSync, extra: { now?: number } = {}): { counts: MaintenanceCounts, events: LogEvent[] } => {
  const events: LogEvent[] = []
  const counts = maintainMemories(db, { log: (event, fields) => events.push({ event, fields }), ...extra })
  return { counts, events }
}

test('1. isStateFact：状态词 + 版本/提交锚点才算；过程类文本、只有版本号都不算', () => {
  // 真·状态/快照（本机实测 19 条这一族）。
  assert.equal(isStateFact('dsh-orchestrator 现状已远超 0.3.5：HEAD e78fa19 = tag v0.5.0 = npm 0.5.0'), true)
  assert.equal(isStateFact('工作区索引快照（采样 2026-11-28T15:29+08:00，8 个登记工作区）：仅「协调插件」（main/180b69eb）'), true)
  assert.equal(isStateFact('结论：0.35.2 已完整发布（七面全通，无缺口）'), true)
  assert.equal(isStateFact('结论：当前 stable = 0.2.2-rc.5（放行）'), true)
  assert.equal(isStateFact('结论：远端已发布到 0.20.0，本地停在 0.18.2'), true)
  // 过程类/技巧类：含「已发布/版本号」但不是现状断言 → 不算（否则 7 天后会误伤可复用经验）。
  assert.equal(isStateFact('发版 0.32.1 实测：tag 打完后补的文档修正不会进入已发布 npm tarball'), false)
  assert.equal(isStateFact('发版前 web 冒烟可复用配方：隔离 DSH_HOME + dsh --profile'), false)
  assert.equal(isStateFact('README 4 处版本点位同步 0.23.1（L5 定位行、L12 安装命令）'), false)
  assert.equal(isStateFact('登录模块统一走 session cookie'), false)
  assert.equal(isStateFact(''), false)
})

test('2. 写入即带 TTL：状态事实 created_at+7d；非状态事实 NULL；ttlDays=0 关闭', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-ttl')
  const state = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text: '当前版本 0.37.2（npm latest，带 provenance）' }))
  assert.equal(state.state, true)
  assert.ok(Number.isFinite(foundOf(state.expiresAt)))
  assert.equal(Math.round((foundOf(state.expiresAt) - foundOf(state.createdAt)) / DAY), DEFAULT_STATE_TTL_DAYS)
  const row = sqlRow(db.prepare('SELECT status, expires_at FROM memories WHERE id = ?').get(foundOf(state.id)))
  assert.equal(row.status, MEMORY_STATUS_ACTIVE)
  assert.equal(Number(row.expires_at), state.expiresAt)
  const durable = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '登录统一走 session cookie' }))
  assert.equal(durable.state, false)
  assert.equal(durable.expiresAt, null)
  // 0 = 关闭：状态事实仍会被取代，但不设 expires_at（换个主题避免与上面那条互相取代）。
  const off = rowResultOf(addMemory(db, {
    projectKey: project, kind: 'note', text: '工作区索引快照（采样 2026-11-28T15:29+08:00）：main/180b69eb', stateTtlDays: 0,
  }))
  assert.equal(off.state, true)
  assert.equal(off.expiresAt, null)
  db.close()
})

test('3. 状态取代：同主题新状态把旧状态标成 superseded，只软失效（text/created_at 不变）', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-state')
  const older = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）' }))
  const before = sqlRow(db.prepare('SELECT text, created_at FROM memories WHERE id = ?').get(foundOf(older.id)))
  const newer = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：0.35.2 已完整发布（七面全通，无缺口）' }))
  assert.deepEqual(newer.superseded, [older.id])
  const row = sqlRow(db.prepare('SELECT status, superseded_by, invalid_reason, text, created_at FROM memories WHERE id = ?').get(foundOf(older.id)))
  assert.equal(row.status, MEMORY_STATUS_SUPERSEDED)
  assert.equal(row.superseded_by, newer.id)
  assert.equal(row.invalid_reason, 'superseded')
  assert.equal(row.text, before.text, '软失效不改文本')
  assert.equal(Number(row.created_at), Number(before.created_at), '软失效不改 created_at')
  // 默认检索只剩新条；审计视图能看到旧条并标「已失效·被取代」。
  const live = searchMemories(db, { projectKey: project, query: '完整发布' })
  assert.deepEqual(live.map(item => item.id), [newer.id])
  const audit = searchMemories(db, { projectKey: project, query: '完整发布', includeInvalid: true })
  assert.equal(audit.length, 2)
  assert.equal(memoryRowState(audit[0]), MEMORY_STATUS_ACTIVE)
  assert.equal(memoryRowState(audit[1]), MEMORY_STATUS_SUPERSEDED)
  assert.equal(memoryInvalidLabel(audit[1].invalidReason), '已失效·被取代')
  // 行还在（零 DELETE）。
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE project_key = ?').get(project)).n, 2)
  db.close()
})

test('4. 取代方向：只新取代旧；更早时间戳的「更正」不能反向取代更晚的结论', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-order')
  const base = Date.now() - 10 * DAY
  const older = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text: '当前版本 0.30.0（npm latest）', now: base }))
  const newer = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text: '当前版本 0.37.2（npm latest）', now: base + DAY }))
  assert.deepEqual(newer.superseded, [older.id], '后写的结论取代先写的旧版本')
  // 后补一条 created_at 更早的「更正」：不能反过来把更晚的结论标失效（created_at 守卫）。
  const lateCorrection = rowResultOf(addMemory(db, {
    projectKey: project, kind: 'note', text: '更正：当前版本实为 0.28.0（npm latest）', now: base - DAY,
  }))
  assert.deepEqual(lateCorrection.superseded, [])
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(newer.id))).status, MEMORY_STATUS_ACTIVE)
  db.close()
})

test('5. 更正取代：同 kind + 高重合才并；长文本泛词（0.12 档）不误并', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-marker')
  const oldRule = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '登录统一走 session cookie 校验' }))
  const corrected = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '更正上一条：登录统一走 session cookie + CSRF token 校验' }))
  assert.deepEqual(corrected.superseded, [oldRule.id])
  // 不同 kind：更正标记不跨 kind 取代（避免 note 里的「修正」吃掉 decision）。
  addMemory(db, { projectKey: project, kind: 'decision', text: '构建顺序固定：先 vite 再 node 打包' })
  const note = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text: '修正一下：构建顺序固定先 vite 再 node 打包' }))
  assert.deepEqual(note.superseded, [])
  // 长文本里只有泛词重合（commit/single/main）：不取代（0.12 阈值会误并 16 对无关结论）。
  const a = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：P2-2 完成并落成单 commit `c242208 refactor: P2-2 配置面收缩`（本地 main，未 push）' }))
  const b = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：v6 全量 + v7 三处修正的结构性修复已完成并单 commit（98366e6，本地 main）' }))
  assert.deepEqual(b.superseded, [])
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(a.id))).status, MEMORY_STATUS_ACTIVE)
  db.close()
})

test('6. 近似重复：数字不同不合并（0.35.1/0.35.2），数字一致且 J≥0.90 才按 merged-dup 合并', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-near-dup')
  const first = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: 'README 版本点位：4 处点位改到 0.23.1（含定位行与安装命令）' }))
  const second = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: 'README 版本点位：4 处点位改到 0.30.0（含定位行与安装命令）' }))
  assert.deepEqual(second.superseded, [], '数字不同的版本链不是重复')
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(first.id))).status, MEMORY_STATUS_ACTIVE)
  // 数字一致、只是标点不同（Jaccard≥0.9）→ 合并为 merged-dup（旧条留审计）。
  const dupA = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '发版清单核对：tag、npm、镜像三面一致' }))
  const dupB = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '发版清单核对：tag、npm、镜像三面一致！' }))
  assert.deepEqual(dupB.superseded, [dupA.id])
  assert.equal(sqlRow(db.prepare('SELECT invalid_reason FROM memories WHERE id = ?').get(foundOf(dupA.id))).invalid_reason, 'merged-dup')
  db.close()
})

test('7. 不跨项目、不跨层：global 旧快照不被项目快照取代；task-log 永不参与', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-cross')
  const globalSnap = rowResultOf(addMemory(db, { projectKey: GLOBAL_PROJECT, kind: 'decision', text: '工作区索引快照（采样 2026-11-21T22:24+08:00）：仅协调插件' }))
  const projectSnap = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '工作区索引快照（采样 2026-11-28T15:29+08:00）：仅协调插件' }))
  assert.deepEqual(projectSnap.superseded, [])
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(globalSnap.id))).status, MEMORY_STATUS_ACTIVE)
  // task-log（日志层）即便文本像状态断言，也不设 TTL、不参与取代。
  const logRow = rowResultOf(addMemory(db, { projectKey: project, kind: TASK_LOG_KIND, text: '任务「发版 0.35.2」完成：0.35.2 已完整发布' }))
  assert.equal(logRow.state, false)
  assert.equal(logRow.expiresAt, null)
  assert.deepEqual(logRow.superseded, [])
  // 启动重算也不能给日志层补 TTL（isStateFact 只看文本，必须靠 kind 白名单兜住）。
  reconcileStateExpiry(db, { ttlDays: 7 })
  assert.equal(sqlRow(db.prepare('SELECT expires_at FROM memories WHERE id = ?').get(foundOf(logRow.id))).expires_at, null)
  assert.deepEqual(memoryHiddenCounts(db, { projectKeys: [project] }), { superseded: 0, archived: 0, expired: 0, total: 0 })
  db.close()
})

test('8. 读侧过滤：默认不含过期；includeInvalid 可见并标「已过期」；隐藏计数分三类', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-expired')
  const now = Date.now()
  insertRow(db, { id: 'm-expire01', projectKey: project, text: '当前版本 0.37.2（npm latest）', createdAt: now - 2 * DAY, expiresAt: now + 3 * DAY })
  insertRow(db, { id: 'm-expire02', projectKey: project, text: '当前版本 0.30.0（npm latest）', createdAt: now - 2 * DAY, expiresAt: now - DAY })
  const hits = searchMemories(db, { projectKey: project, query: '当前版本' })
  assert.deepEqual(hits.map(item => item.id), ['m-expire01'])
  const audit = searchMemories(db, { projectKey: project, query: '当前版本', includeInvalid: true })
  assert.equal(audit.length, 2)
  assert.equal(memoryRowState(audit.find(item => item.id === 'm-expire02')), 'expired')
  // 隐藏计数：过期 / 被取代 / 已遗忘分别计数，不重复计。
  assert.deepEqual(memoryHiddenCounts(db, { projectKeys: [project] }), { superseded: 0, archived: 0, expired: 1, total: 1 })
  insertRow(db, { id: 'm-expire03', projectKey: project, text: '登录模块旧方案走 token 参数', createdAt: now - 2 * DAY, status: MEMORY_STATUS_SUPERSEDED })
  insertRow(db, { id: 'm-expire04', projectKey: project, text: '登录模块旧方案走 form 参数', createdAt: now - 2 * DAY, status: MEMORY_STATUS_ARCHIVED })
  assert.deepEqual(memoryHiddenCounts(db, { projectKeys: [project] }), { superseded: 1, archived: 1, expired: 1, total: 3 })
  db.close()
})

test('9. 审计窗口独立：invalidOnly 有独立窗口且不吃 decision 配额（limit=5 时按时间取满、active 不受影响）', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-window')
  const now = Date.now()
  for (let index = 0; index < 6; index += 1) {
    insertRow(db, { id: `m-live${index}`, projectKey: project, text: `发布流程经验 ${index}：先跑 check:docs 再打包`, createdAt: now - index * 1000 })
  }
  // 失效池 8 条（> 窗口 5）：最新 5 条全是 decision。审计块若走 pickLayered 的 decision 配额，
  // 只会剩 2 条 decision + 3 条更旧的 note，正好丢掉要复核的旧结论（F1 那一类问题）。
  for (let index = 0; index < 5; index += 1) {
    insertRow(db, {
      id: `m-gonedec${index}`,
      projectKey: project,
      kind: 'decision',
      text: `发布流程旧决策 ${index}：先手工发版再补测`,
      createdAt: now - (index + 1) * 3600_000,
      status: MEMORY_STATUS_SUPERSEDED,
    })
  }
  for (let index = 0; index < 3; index += 1) {
    insertRow(db, {
      id: `m-gonenote${index}`,
      projectKey: project,
      text: `发布流程旧记录 ${index}：先手工跑全量测试`,
      createdAt: now - (index + 2) * DAY,
      status: MEMORY_STATUS_SUPERSEDED,
    })
  }
  const live = searchMemories(db, { projectKey: project, query: '发布流程', limit: 5 })
  assert.equal(live.length, 5)
  // F1 回归：失效块用的是独立查询 + 独立窗口，不会被 active 的 limit 挤掉；
  // 且**不参与 pickLayered 的 decision 配额**（最新 5 条全是 decision，仍要全部给出）。
  const invalidOnly = searchMemories(db, {
    projectKey: project, query: '发布流程', limit: 5, includeInvalid: true, invalidOnly: true,
  })
  assert.equal(invalidOnly.length, 5, '审计块要按稳定顺序取满窗口')
  assert.equal(invalidOnly.filter(item => item.kind === 'decision').length, 5,
    '5 条最新失效 decision 一条都不能少（走配额只剩 2 条）')
  assert.ok(invalidOnly.every(item => memoryRowState(item) === MEMORY_STATUS_SUPERSEDED))
  db.close()
})

test('10. 年龄与标注：注入/指针块带（N 天前）、[现状]、「用前先核对」；截断带标记', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-age')
  const createdAt = Date.now() - 6 * DAY
  assert.equal(memoryAgeLabel(createdAt), '6 天前')
  assert.equal(memoryAgeLabel(Date.now()), '今天')
  assert.equal(memoryLineLabel({ kind: 'decision', text: '当前版本 0.37.2（npm latest）' }), '现状')
  assert.equal(memoryLineLabel({ kind: 'decision', text: '登录统一走 session cookie' }), '决策')
  assert.equal(memoryLineLabel({ kind: TASK_LOG_KIND, text: '任务完成：当前版本 0.37.2' }), '日志')
  const row = entryOf({ id: 'm-age', kind: 'note', text: '当前版本 0.37.2（npm latest）', createdAt })
  const block = memoryBlockFromRows([row], { now: Date.now() })
  assert.match(block, /（6 天前）/)
  assert.match(block, /\[现状\]/)
  assert.equal(block.includes(MEMORY_AGE_HINT), true)
  const pointer = lessonPointerBlock([row], 'C:/tmp/lessons/x.md', { now: Date.now() })
  assert.match(pointer, /\[现状\]/)
  assert.equal(pointer.includes(MEMORY_AGE_HINT), true)
  // 截断信号：边界裁剪不加省略号，只能靠 truncated 标记；经验文件里也要标出来。
  const long = `结论：${'很长的结论内容。'.repeat(40)}`
  const saved = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: long }))
  assert.equal(saved.truncated, true)
  assert.ok(foundOf(saved.text).length <= MAX_FACT_CHARS)
  assert.equal(foundOf(saved.text).includes('…'), false)
  assert.equal(Number(sqlRow(db.prepare('SELECT truncated FROM memories WHERE id = ?').get(foundOf(saved.id))).truncated), 1)
  assert.match(renderLessonFile({ projectKey: project, rows: [entryOfResult(saved)] }), /（写入时截断）/)
  db.close()
})

test('11. 同文续期：active 已过期 → 刷新 expires_at、不新增行、不改 created_at；未过期仍 duplicate', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-renew')
  const now = Date.now()
  const text = '当前版本 0.37.2（npm latest，带 provenance）'
  const first = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text, now }))
  assert.equal(first.state, true)
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(now - 1, foundOf(first.id))
  const renewed = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text, now, stateTtlDays: 3 }))
  assert.equal(renewed.outcome, 'renewed')
  assert.equal(renewed.id, first.id, '续期原行，不新增重复行')
  assert.equal(renewed.createdAt, first.createdAt, 'created_at 不变（年龄还是第一次记下的）')
  assert.equal(renewed.expiresAt, now + 3 * DAY)
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE project_key = ?').get(project)).n, 1)
  // 未过期时同文重写仍按「已经记过」处理，不会每次都刷新 TTL。
  assert.equal(foundOf(addMemory(db, { projectKey: project, kind: 'note', text, now })).outcome, 'duplicate')
  assert.equal(Number(sqlRow(db.prepare('SELECT expires_at FROM memories WHERE id = ?').get(foundOf(first.id))).expires_at), now + 3 * DAY)
  // TTL=0 时续期要清掉 expires_at（关闭过期），而不是保留旧值。
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(now - 1, foundOf(first.id))
  const off = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text, now, stateTtlDays: 0 }))
  assert.equal(off.outcome, 'renewed')
  assert.equal(off.expiresAt, null)
  db.close()
})

test('12. 复活：archived 同文重写回 active；superseded 同文重写仍失效（不静默回滚结论）', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-revive')
  const row = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '登录统一走 session cookie' }))
  forgetMemory(db, { id: row.id })
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(row.id))).status, MEMORY_STATUS_ARCHIVED)
  const again = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '登录统一走 session cookie' }))
  assert.equal(again.outcome, 'revived')
  assert.equal(again.id, row.id, '复活原行，不新增重复行')
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(row.id))).status, MEMORY_STATUS_ACTIVE)
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE project_key = ?').get(project)).n, 1)
  // superseded 不复活：旧结论已被新结论取代，重新声明旧说法只按「已记过（失效）」处理。
  const older = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）' }))
  const newer = rowResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：0.35.2 已完整发布（七面全通，无缺口）' }))
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(older.id))).status, MEMORY_STATUS_SUPERSEDED)
  const reasserted = supersededResultOf(addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）' }))
  assert.equal(reasserted.outcome, 'superseded')
  assert.equal(reasserted.supersededBy, newer.id)
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(older.id))).status, MEMORY_STATUS_SUPERSEDED)
  db.close()
})

test('13. 遗忘：默认软删（可审计）；hard 缺 confirm 不删；两参齐才物理删；非法/不存在 id 不写库', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-forget')
  const row = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '登录用 cookie' }))
  const before = sqlRow(db.prepare('SELECT count(*) AS n FROM memories').get()).n
  const bad: ForgetMemoryResult = forgetMemory(db, { id: 'not-an-id' })
  assert.equal(bad.outcome, 'missing')
  assert.equal(missingOf(bad).code, 'invalid-id')
  assert.equal(missingOf(forgetMemory(db, { id: 'm-nothere' })).code, 'not-found')
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories').get()).n, before, '非法/不存在 id 不写库')
  const soft = forgetMemory(db, { id: row.id, reason: '写错了' })
  assert.equal(soft.outcome, 'forgotten')
  assert.equal(forgottenOf(soft).already, false)
  const afterSoft = sqlRow(db.prepare('SELECT status, invalid_reason FROM memories WHERE id = ?').get(foundOf(row.id)))
  assert.equal(afterSoft.status, MEMORY_STATUS_ARCHIVED)
  assert.equal(afterSoft.invalid_reason, 'forgot')
  assert.equal(searchMemories(db, { projectKey: project, query: '登录' }).length, 0, '软删后默认检索不可见')
  // 已失效条再软删：already（不重复改状态）。
  assert.equal(forgottenOf(forgetMemory(db, { id: row.id })).already, true)
  // 硬删：不给 confirm 被拒；两参齐给才物理删除。
  assert.equal(refusedOf(forgetMemory(db, { id: row.id, hard: true })).code, 'confirm-required')
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE id = ?').get(foundOf(row.id))).n, 1)
  const hard = forgetMemory(db, { id: row.id, hard: true, confirm: true })
  assert.equal(hard.outcome, 'deleted')
  assert.equal(deletedOf(hard).changes, 1)
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE id = ?').get(foundOf(row.id))).n, 0)
  db.close()
})

test('14. 回填/重算：旧行补 last_confirmed_at 与 expires_at；重跑同值；7→30 延长、→0 清空；截断回填', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-reconcile')
  const now = Date.now()
  const createdAt = now - 10 * DAY
  // 模拟升级前的旧行：只给老列（status/expires_at/last_confirmed_at/truncated 全走默认值）。
  const insertLegacy = (id: string, text: string): void => {
    db.prepare(`INSERT INTO memories (id, project_key, kind, text, hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, project, 'note', text, `hash-${id}`, createdAt)
  }
  insertLegacy('m-legacy01', '结论：0.35.1 已完整发布（七面全通，无缺口）')
  insertLegacy('m-legacy02', '登录模块统一走 session cookie 校验')
  insertLegacy('m-legacy03', `${'很长的事实正文。'.repeat(30)}`)
  const first: ReconcileResult = reconcileStateExpiry(db, { ttlDays: 7, now })
  assert.equal(first.backfilled, 3, '所有旧行都补 last_confirmed_at = created_at')
  assert.equal(first.expired, 1, 'created_at+7d 已经过去 3 天')
  assert.equal(first.truncated, 1, '旧长行按长度近似回填截断标记')
  const rows: Record<string, SqlRow> = Object.fromEntries(
    rowsOf<SqlRow>(db.prepare('SELECT id, expires_at, last_confirmed_at, truncated FROM memories WHERE project_key = ?').all(project))
      .map(row => [row.id, row]),
  )
  assert.equal(Number(rows['m-legacy01'].expires_at), createdAt + 7 * DAY)
  assert.equal(Number(rows['m-legacy01'].last_confirmed_at), createdAt)
  assert.equal(rows['m-legacy02'].expires_at, null, '非状态事实不设过期')
  assert.equal(Number(rows['m-legacy03'].truncated), 1)
  // 幂等：第二次什么都不改（同值不写）。
  const second = reconcileStateExpiry(db, { ttlDays: 7, now })
  assert.equal(second.backfilled, 0)
  assert.equal(second.changed, 0)
  assert.equal(second.truncated, 0)
  // 回填后旧状态条默认检索不可见、审计视图可见。
  assert.equal(searchMemories(db, { projectKey: project, query: '完整发布' }).length, 0)
  assert.equal(searchMemories(db, { projectKey: project, query: '完整发布', includeInvalid: true }).length, 1)
  // TTL 7 → 30 延长（基线取 last_confirmed_at）；30 → 0 关闭并清空。
  const extended = reconcileStateExpiry(db, { ttlDays: 30, now })
  assert.equal(extended.changed, 1)
  assert.equal(Number(sqlRow(db.prepare('SELECT expires_at FROM memories WHERE id = ?').get('m-legacy01')).expires_at), createdAt + 30 * DAY)
  const off = reconcileStateExpiry(db, { ttlDays: 0, now })
  assert.equal(off.changed, 1)
  assert.equal(sqlRow(db.prepare('SELECT expires_at FROM memories WHERE id = ?').get('m-legacy01')).expires_at, null)
  db.close()
})

test('15. 启动整理：首轮取代 3 类各 1 条，第二轮写步全 0（幂等），日志计数正确', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-maintain')
  const now = Date.now()
  insertRow(db, { id: 'm-old00001', projectKey: project, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）', createdAt: now - 2 * DAY })
  insertRow(db, { id: 'm-new00001', projectKey: project, kind: LESSON_KIND, text: '结论：0.35.2 已完整发布（七面全通，无缺口）', createdAt: now - DAY })
  insertRow(db, { id: 'm-dec00001', projectKey: project, kind: 'decision', text: '协调插件方向：尽量重派小任务、并行提速', createdAt: now - 3 * DAY })
  insertRow(db, { id: 'm-dec00002', projectKey: project, kind: 'decision', text: '更正：协调插件方向改为「尽量重派小任务、并行提速」→ 改为主会话判断复用已有上下文', createdAt: now - 2 * DAY })
  insertRow(db, { id: 'm-dup00001', projectKey: project, kind: LESSON_KIND, text: '发版清单核对：tag、npm、镜像三面一致', createdAt: now - 2 * DAY })
  insertRow(db, { id: 'm-dup00002', projectKey: project, kind: LESSON_KIND, text: '发版清单核对：tag、npm、镜像三面一致！', createdAt: now - DAY })
  const { counts, events } = runMaintain(db, { now })
  assert.equal(counts.supersededState, 1)
  assert.equal(counts.supersededMarker, 1)
  assert.equal(counts.mergedDup, 1)
  assert.equal(counts.supersededTotal, 3)
  const older = sqlRow(db.prepare('SELECT status, superseded_by, invalid_reason FROM memories WHERE id = ?').get('m-old00001'))
  assert.equal(older.status, MEMORY_STATUS_SUPERSEDED)
  assert.equal(older.superseded_by, 'm-new00001')
  assert.equal(older.invalid_reason, 'superseded')
  assert.equal(sqlRow(db.prepare('SELECT invalid_reason FROM memories WHERE id = ?').get('m-dup00001')).invalid_reason, 'merged-dup')
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get('m-new00001')).status, MEMORY_STATUS_ACTIVE)
  const event = events.find(item => item.event === 'memory.maintenance')
  assert.ok(event !== undefined, '必须落 memory.maintenance 日志')
  assert.equal(recordOf(foundOf(event.fields?.detail)).supersededTotal, 3)
  // 第二轮：只处理 live 行，写步全 0，指纹与首轮一致。
  const fingerprint = (): unknown[] => db.prepare('SELECT id, status, superseded_by, expires_at FROM memories ORDER BY id').all()
  const firstFingerprint = fingerprint()
  const second = runMaintain(db, { now })
  assert.equal(second.counts.supersededState, 0)
  assert.equal(second.counts.supersededMarker, 0)
  assert.equal(second.counts.mergedDup, 0)
  assert.equal(second.counts.supersededTotal, 0)
  assert.deepEqual(fingerprint(), firstFingerprint)
  db.close()
})

test('16. 整理不碰文件：lessons/ 文件数与字节不变，不新增/删除文件', async () => {
  const db = await openLedger(tempDir())
  const stateDir = tempDir()
  const project = projectKeyOf('C:/work/lifecycle-files')
  const lessons = join(stateDir, LESSONS_DIRNAME)
  mkdirSync(lessons, { recursive: true })
  const file = join(lessons, 'existing-01234567.md')
  const content = '# 项目经验：既有快照\n\n> 内容不应被整理改写\n'
  writeFileSync(file, content, 'utf8')
  insertRow(db, { id: 'm-file0001', projectKey: project, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）', createdAt: Date.now() - 2 * DAY })
  insertRow(db, { id: 'm-file0002', projectKey: project, kind: LESSON_KIND, text: '结论：0.35.2 已完整发布（七面全通，无缺口）', createdAt: Date.now() - DAY })
  const before = readdirSync(lessons).sort()
  const beforeMtime = statSync(file).mtimeMs
  const { counts } = runMaintain(db)
  assert.equal(counts.supersededState, 1)
  assert.deepEqual(readdirSync(lessons).sort(), before, '整理不新增/删除经验文件')
  assert.equal(readFileSync(file, 'utf8'), content, '整理不改写经验文件字节')
  assert.equal(statSync(file).mtimeMs, beforeMtime, '整理连 mtime 都不碰')
  assert.equal(existsSync(join(lessons, 'nonexistent.md')), false)
  db.close()
  // remember 只写台账：不传 stateDir 时不创建/触碰任何文件。
  const db2 = await openLedger(tempDir())
  const saved = foundOf(remember(db2, { projectKey: project, kind: 'note', text: '当前版本 0.37.2（npm latest）' }))
  assert.equal(saved.outcome, 'written')
  db2.close()
})

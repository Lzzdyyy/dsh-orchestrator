// 记忆遗忘与整理（v2 计划 §11）：状态判定 / TTL / 写时取代 / 读侧过滤 / 审计窗口 / 回填重算 /
// 启动整理幂等 / 不碰经验文件 / 手工遗忘。全部在临时台账上跑，不碰真实台账。
import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openLedger } from '../../packages/runtime-core/src/ledger.ts'
import {
  DEFAULT_STATE_TTL_DAYS, GLOBAL_PROJECT, LESSON_KIND, LESSONS_DIRNAME, MAX_FACT_CHARS, MEMORY_AGE_HINT,
  MEMORY_STATUS_ACTIVE, MEMORY_STATUS_ARCHIVED, MEMORY_STATUS_SUPERSEDED, TASK_LOG_KIND, addMemory,
  forgetMemory, isStateFact, lessonPointerBlock, maintainMemories, memoryAgeLabel, memoryBlockFromRows,
  memoryHiddenCounts, memoryInvalidLabel, memoryLineLabel, memoryRowState, projectKeyOf, reconcileStateExpiry,
  renderLessonFile, remember, searchMemories,
} from '../../packages/runtime-core/src/memory.ts'
import type { MemoryEntry, MemoryWriteResult } from '../../packages/runtime-core/src/memory.ts'
import type { ForgetMemoryResult, MaintenanceCounts, ReconcileResult } from '../../packages/runtime-core/src/memory.ts'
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
/** 读 `code`/`row`/`already` 前先把结局钉住（失败与成功成员的字段面不同）。 */
const outcomeOf = <T extends ForgetMemoryResult['outcome']>(
  result: ForgetMemoryResult, outcome: T,
): Extract<ForgetMemoryResult, { outcome: T }> => {
  if (result.outcome !== outcome) throw new Error(`期望 ${outcome} 回执，实际 ${result.outcome}`)
  return result as Extract<ForgetMemoryResult, { outcome: T }>
}
const supersededResultOf = (result: MemoryWriteResult | undefined): Extract<MemoryWriteResult, { outcome: 'superseded' }> => {
  const row = foundOf(result, '期望被取代回执存在')
  if (row.outcome === 'superseded') return row
  throw new Error(`期望 superseded 回执，实际 ${row.outcome}`)
}
/** 读投影用的最小行（渲染只读 id/kind/text/createdAt/truncated）。 */
const entryOf = (row: { id: string, kind: string, text: string, createdAt: number, truncated?: boolean }): MemoryEntry => ({
  ...row, projectKey: GLOBAL_PROJECT, sourceTaskId: null, sourceSessionId: null, source: null,
  confirmedAt: null, useCount: 0, status: MEMORY_STATUS_ACTIVE, expiresAt: null, supersededBy: null,
  invalidReason: null, truncated: row.truncated === true,
})
/** 写入回执 → 渲染行（经验文件只读已写入的正文与元数据）。 */
const entryOfResult = (result: MemoryWriteResult): MemoryEntry => {
  if (result.outcome !== 'written') throw new Error(`entryOfResult 只接受 written 回执，实际 ${result.outcome}`)
  return entryOf({ id: result.id, kind: result.kind, text: result.text, createdAt: result.createdAt, truncated: result.truncated })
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
/** 直接落库：隔离写时对账，专门测整理/读侧本身的判定。只写行需要的列，其余走库默认值。 */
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
  assert.deepEqual([row.status, Number(row.expires_at)], [MEMORY_STATUS_ACTIVE, state.expiresAt])
  const durable = rowResultOf(addMemory(db, { projectKey: project, kind: 'decision', text: '登录统一走 session cookie' }))
  assert.deepEqual([durable.state, durable.expiresAt], [false, null])
  const off = rowResultOf(addMemory(db, {
    projectKey: project, kind: 'note', text: '工作区索引快照（采样 2026-11-28T15:29+08:00）：main/180b69eb', stateTtlDays: 0,
  }))
  assert.deepEqual([off.state, off.expiresAt], [true, null])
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
  assert.deepEqual([row.status, row.superseded_by, row.invalid_reason], [MEMORY_STATUS_SUPERSEDED, newer.id, 'superseded'])
  assert.equal(row.text, before.text, '软失效不改文本')
  assert.equal(Number(row.created_at), Number(before.created_at), '软失效不改 created_at')
  const live = searchMemories(db, { projectKey: project, query: '完整发布' })
  assert.deepEqual(live.map(item => item.id), [newer.id])
  const audit = searchMemories(db, { projectKey: project, query: '完整发布', includeInvalid: true })
  assert.equal(audit.length, 2)
  assert.deepEqual(
    [memoryRowState(audit[0]), memoryRowState(audit[1]), memoryInvalidLabel(audit[1].invalidReason)],
    [MEMORY_STATUS_ACTIVE, MEMORY_STATUS_SUPERSEDED, '已失效·被取代'],
  )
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
  const logRow = rowResultOf(addMemory(db, { projectKey: project, kind: TASK_LOG_KIND, text: '任务「发版 0.35.2」完成：0.35.2 已完整发布' }))
  assert.deepEqual([logRow.state, logRow.expiresAt, logRow.superseded], [false, null, []])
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
      id: `m-gonedec${index}`, projectKey: project, kind: 'decision', text: `发布流程旧决策 ${index}：先手工发版再补测`,
      createdAt: now - (index + 1) * 3600_000, status: MEMORY_STATUS_SUPERSEDED,
    })
  }
  for (let index = 0; index < 3; index += 1) {
    insertRow(db, {
      id: `m-gonenote${index}`, projectKey: project, text: `发布流程旧记录 ${index}：先手工跑全量测试`,
      createdAt: now - (index + 2) * DAY, status: MEMORY_STATUS_SUPERSEDED,
    })
  }
  const live = searchMemories(db, { projectKey: project, query: '发布流程', limit: 5 })
  assert.equal(live.length, 5)
  // F1 回归：失效块用的是独立查询 + 独立窗口，不会被 active 的 limit 挤掉；
  // 且**不参与 pickLayered 的 decision 配额**（最新 5 条全是 decision，仍要全部给出）。
  const invalidOnly = searchMemories(db, { projectKey: project, query: '发布流程', limit: 5, includeInvalid: true, invalidOnly: true })
  assert.equal(invalidOnly.length, 5, '审计块要按稳定顺序取满窗口')
  assert.equal(invalidOnly.filter(item => item.kind === 'decision').length, 5, '5 条最新失效 decision 一条都不能少（走配额只剩 2 条）')
  assert.ok(invalidOnly.every(item => memoryRowState(item) === MEMORY_STATUS_SUPERSEDED))
  db.close()
})

test('10. 年龄与标注：注入/指针块带（N 天前）、[现状]、「用前先核对」；截断带标记', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-age')
  const createdAt = Date.now() - 6 * DAY
  assert.deepEqual([memoryAgeLabel(createdAt), memoryAgeLabel(Date.now())], ['6 天前', '今天'])
  assert.deepEqual([
    memoryLineLabel({ kind: 'decision', text: '当前版本 0.37.2（npm latest）' }),
    memoryLineLabel({ kind: 'decision', text: '登录统一走 session cookie' }),
    memoryLineLabel({ kind: TASK_LOG_KIND, text: '任务完成：当前版本 0.37.2' }),
  ], ['现状', '决策', '日志'])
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

test('11-12. 同文续期与复活：active 过期→续期原行；archived→复活；superseded 不静默回滚', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/lifecycle-renew')
  const now = Date.now()
  const text = '当前版本 0.37.2（npm latest，带 provenance）'
  const first = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text, now }))
  assert.equal(first.state, true)
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(now - 1, foundOf(first.id))
  const renewed = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text, now, stateTtlDays: 3 }))
  assert.deepEqual(
    [renewed.outcome, renewed.id, renewed.createdAt, renewed.expiresAt],
    ['renewed', first.id, first.createdAt, now + 3 * DAY],
    '续期原行/created_at 不变（年龄还是第一次记下的）/不新增重复行',
  )
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE project_key = ?').get(project)).n, 1)
  assert.equal(foundOf(addMemory(db, { projectKey: project, kind: 'note', text, now })).outcome, 'duplicate')
  assert.equal(Number(sqlRow(db.prepare('SELECT expires_at FROM memories WHERE id = ?').get(foundOf(first.id))).expires_at), now + 3 * DAY)
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(now - 1, foundOf(first.id))
  const off = rowResultOf(addMemory(db, { projectKey: project, kind: 'note', text, now, stateTtlDays: 0 }))
  assert.deepEqual([off.outcome, off.expiresAt], ['renewed', null])
  // 复活：archived 同文重写回 active；superseded 同文重写仍失效（不静默回滚结论）。
  const reviveProject = projectKeyOf('C:/work/lifecycle-revive')
  const row = rowResultOf(addMemory(db, { projectKey: reviveProject, kind: 'decision', text: '登录统一走 session cookie' }))
  forgetMemory(db, { id: row.id })
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(row.id))).status, MEMORY_STATUS_ARCHIVED)
  const again = rowResultOf(addMemory(db, { projectKey: reviveProject, kind: 'decision', text: '登录统一走 session cookie' }))
  assert.deepEqual([again.outcome, again.id], ['revived', row.id], '复活原行，不新增重复行')
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(row.id))).status, MEMORY_STATUS_ACTIVE)
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE project_key = ?').get(reviveProject)).n, 1)
  // superseded 不复活：旧结论已被新结论取代，重新声明旧说法只按「已记过（失效）」处理。
  const older = rowResultOf(addMemory(db, { projectKey: reviveProject, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）' }))
  const newer = rowResultOf(addMemory(db, { projectKey: reviveProject, kind: LESSON_KIND, text: '结论：0.35.2 已完整发布（七面全通，无缺口）' }))
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get(foundOf(older.id))).status, MEMORY_STATUS_SUPERSEDED)
  const reasserted = supersededResultOf(addMemory(db, { projectKey: reviveProject, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）' }))
  assert.deepEqual([reasserted.outcome, reasserted.supersededBy], ['superseded', newer.id])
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
  assert.equal(outcomeOf(bad, 'missing').code, 'invalid-id')
  assert.equal(outcomeOf(forgetMemory(db, { id: 'm-nothere' }), 'missing').code, 'not-found')
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories').get()).n, before, '非法/不存在 id 不写库')
  const soft = forgetMemory(db, { id: row.id, reason: '写错了' })
  assert.deepEqual([soft.outcome, outcomeOf(soft, 'forgotten').already], ['forgotten', false])
  const afterSoft = sqlRow(db.prepare('SELECT status, invalid_reason FROM memories WHERE id = ?').get(foundOf(row.id)))
  assert.deepEqual([afterSoft.status, afterSoft.invalid_reason], [MEMORY_STATUS_ARCHIVED, 'forgot'])
  assert.equal(searchMemories(db, { projectKey: project, query: '登录' }).length, 0, '软删后默认检索不可见')
  assert.equal(outcomeOf(forgetMemory(db, { id: row.id }), 'forgotten').already, true)
  assert.equal(outcomeOf(forgetMemory(db, { id: row.id, hard: true }), 'refused').code, 'confirm-required')
  assert.equal(sqlRow(db.prepare('SELECT count(*) AS n FROM memories WHERE id = ?').get(foundOf(row.id))).n, 1)
  const hard = forgetMemory(db, { id: row.id, hard: true, confirm: true })
  assert.deepEqual([hard.outcome, outcomeOf(hard, 'deleted').changes], ['deleted', 1])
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
    db.prepare(`INSERT INTO memories (id, project_key, kind, text, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, project, 'note', text, `hash-${id}`, createdAt)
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
  assert.deepEqual([Number(rows['m-legacy01'].expires_at), Number(rows['m-legacy01'].last_confirmed_at)], [createdAt + 7 * DAY, createdAt])
  assert.equal(rows['m-legacy02'].expires_at, null, '非状态事实不设过期')
  assert.equal(Number(rows['m-legacy03'].truncated), 1)
  const second = reconcileStateExpiry(db, { ttlDays: 7, now })
  assert.deepEqual([second.backfilled, second.changed, second.truncated], [0, 0, 0])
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

test('15-16. 启动整理：首轮取代 3 类各 1 条，第二轮写步全 0（幂等）；不碰经验文件', async () => {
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
  assert.deepEqual(
    [counts.supersededState, counts.supersededMarker, counts.mergedDup, counts.supersededTotal],
    [1, 1, 1, 3],
  )
  const older = sqlRow(db.prepare('SELECT status, superseded_by, invalid_reason FROM memories WHERE id = ?').get('m-old00001'))
  assert.deepEqual([older.status, older.superseded_by, older.invalid_reason], [MEMORY_STATUS_SUPERSEDED, 'm-new00001', 'superseded'])
  assert.equal(sqlRow(db.prepare('SELECT invalid_reason FROM memories WHERE id = ?').get('m-dup00001')).invalid_reason, 'merged-dup')
  assert.equal(sqlRow(db.prepare('SELECT status FROM memories WHERE id = ?').get('m-new00001')).status, MEMORY_STATUS_ACTIVE)
  const event = events.find(item => item.event === 'memory.maintenance')
  assert.ok(event !== undefined, '必须落 memory.maintenance 日志')
  assert.equal(recordOf(foundOf(event.fields?.detail)).supersededTotal, 3)
  const fingerprint = (): unknown[] => db.prepare('SELECT id, status, superseded_by, expires_at FROM memories ORDER BY id').all()
  const firstFingerprint = fingerprint()
  const second = runMaintain(db, { now })
  assert.deepEqual(
    [second.counts.supersededState, second.counts.supersededMarker, second.counts.mergedDup, second.counts.supersededTotal],
    [0, 0, 0, 0],
  )
  assert.deepEqual(fingerprint(), firstFingerprint)
  const stateDir = tempDir()
  const filesProject = projectKeyOf('C:/work/lifecycle-files')
  const lessons = join(stateDir, LESSONS_DIRNAME)
  mkdirSync(lessons, { recursive: true })
  const file = join(lessons, 'existing-01234567.md')
  const content = '# 项目经验：既有快照\n\n> 内容不应被整理改写\n'
  writeFileSync(file, content, 'utf8')
  insertRow(db, { id: 'm-file0001', projectKey: filesProject, kind: LESSON_KIND, text: '结论：0.35.1 已完整发布（七面全通，无缺口）', createdAt: Date.now() - 2 * DAY })
  insertRow(db, { id: 'm-file0002', projectKey: filesProject, kind: LESSON_KIND, text: '结论：0.35.2 已完整发布（七面全通，无缺口）', createdAt: Date.now() - DAY })
  const before = readdirSync(lessons).sort()
  const beforeMtime = statSync(file).mtimeMs
  const { counts: fileCounts } = runMaintain(db)
  assert.equal(fileCounts.supersededState, 1)
  assert.deepEqual(readdirSync(lessons).sort(), before, '整理不新增/删除经验文件')
  assert.equal(readFileSync(file, 'utf8'), content, '整理不改写经验文件字节')
  assert.equal(statSync(file).mtimeMs, beforeMtime, '整理连 mtime 都不碰')
  assert.equal(existsSync(join(lessons, 'nonexistent.md')), false)
  db.close()
  const db2 = await openLedger(tempDir())
  const saved = foundOf(remember(db2, { projectKey: filesProject, kind: 'note', text: '当前版本 0.37.2（npm latest）' }))
  assert.equal(saved.outcome, 'written')
  db2.close()
})

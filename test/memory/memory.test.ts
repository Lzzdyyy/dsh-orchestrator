import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openLedger } from '../../packages/runtime-core/src/ledger.ts'
import type { DatabaseSync } from 'node:sqlite'
import {
  GLOBAL_PROJECT, LESSONS_DIRNAME, LESSON_KIND, MAX_FACT_CHARS, MAX_LESSON_SUMMARY_CHARS, MAX_LOG_CHARS,
  MAX_TASK_LOG_PER_PROJECT, MAX_WORKER_MEMORIES_PER_TASK, MEMORY_SOURCE_WORKER, TASK_LOG_KIND, addMemory,
  buildLessonBlock, buildMemoryBlock, countWorkerMemories, distillFacts, distillLessons, distillText,
  lessonFilePath, lessonPointerBlock, memoryLayerOf, memoryTokens, normalizeProjectKeys, projectKeyOf,
  renderLessonFile, searchMemories, taskLogText, writeLessonFile,
} from '../../packages/runtime-core/src/memory.ts'
import type { MemoryEntry, MemoryWriteResult } from '../../packages/runtime-core/src/memory.ts'
import { tempDir } from '../helpers.ts'
const rowOf = <T>(value: unknown): T => value as T
const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : []
const foundOf = <T>(value: T | null | undefined, message = '期望值应存在'): T => {
  assert.ok(value, message)
  return value
}
/** 行字段只存在于真的写入了新行的回执；测试读字段前先把结局钉住。 */
const writtenOf = (result: MemoryWriteResult | undefined): Extract<MemoryWriteResult, { outcome: 'written' }> => {
  const row = foundOf(result, '期望写入回执存在')
  if (row.outcome !== 'written') throw new Error(`期望 written 回执，实际 ${row.outcome}`)
  return row
}
/** 只读 id/kind/text/createdAt 的最小行（lessons 渲染只用这几个键）。 */
const entryOf = (row: { id: string, kind: string, text: string, createdAt: number }): MemoryEntry => row as MemoryEntry
interface DbMemoryRow {
  id: string
  project_key: string
  kind: string
  text: string
  source: string | null
  source_task_id: string | null
  source_session_id: string | null
}
const dbRows = (db: DatabaseSync): DbMemoryRow[] =>
  rowsOf<DbMemoryRow>(db.prepare('SELECT * FROM memories ORDER BY created_at, rowid').all())

test('projectKeyOf / memoryTokens：路径归一与关键词切分', () => {
  assert.equal(projectKeyOf(undefined), GLOBAL_PROJECT)
  assert.equal(projectKeyOf('  '), GLOBAL_PROJECT)
  const key = projectKeyOf(process.platform === 'win32' ? 'C:/Work/Project' : '/Work/Project')
  if (process.platform === 'win32') {
    assert.equal(key, projectKeyOf('C:\\Work\\Project'))
    assert.equal(key, key.toLowerCase())
  }
  const tokens = memoryTokens('修复登录模块 Login Bug')
  assert.ok(tokens.includes('登录'))
  assert.ok(tokens.includes('login'))
  assert.ok(tokens.includes('bug'))
  assert.equal(tokens.includes('任务'), false)
})

test('addMemory 幂等/空内容不落行；searchMemories 按项目隔离并命中中文关键词', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/a')
  const text = '登录模块统一走 session cookie，不再新增 token 参数'
  assert.ok(foundOf(addMemory(db, { projectKey: project, kind: 'decision', text })))
  assert.equal(foundOf(addMemory(db, { projectKey: project, kind: 'decision', text })).outcome, 'duplicate')
  addMemory(db, { projectKey: projectKeyOf('C:/work/b'), kind: 'note', text: '登录模块用另一个方案' })
  addMemory(db, { projectKey: GLOBAL_PROJECT, kind: 'preference', text: '用户偏好 pnpm' })
  const hits = searchMemories(db, { projectKey: project, query: '登录模块 token', limit: 5 })
  assert.deepEqual([hits.length, hits[0].text.includes('session cookie'), hits[0].kind], [1, true, 'decision'])
  assert.equal(hits.some(row => row.text.includes('另一个方案')), false)
  // global 记忆在任意项目查询里都能召回（不能把 'global' 当相对路径）。
  const globalHits = searchMemories(db, { projectKey: project, query: 'pnpm', limit: 5 })
  assert.deepEqual([globalHits.length, globalHits[0].projectKey], [1, GLOBAL_PROJECT])
  // 空内容/纯日志不写库。
  const emptyProject = projectKeyOf('C:/work/empty')
  const before = dbRows(db).length
  assert.equal(foundOf(addMemory(db, { projectKey: emptyProject, kind: 'note', text: '  \n\t  ' })).outcome, 'empty')
  assert.equal(foundOf(addMemory(db, { projectKey: emptyProject, kind: 'note', text: '```js\nconsole.log(1)\n```\n$ npm test\n> 原话' })).outcome, 'empty')
  assert.equal(dbRows(db).length, before, '空内容不写库')
  db.close()
})

test('记忆来源审计：source/taskId/sessionId 落行并可检索，countWorkerMemories 按单任务计数', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/source')
  const first = writtenOf(addMemory(db, {
    projectKey: project, kind: 'lesson', text: '写项目记忆前先查已有经验',
    source: MEMORY_SOURCE_WORKER, sourceTaskId: 't-1a2b3c4d', sourceSessionId: 'w-1',
  }))
  addMemory(db, { projectKey: project, kind: 'note', text: '协调者手记一条' })
  addMemory(db, {
    projectKey: project, kind: 'decision', text: '另一个任务的项目决策',
    source: MEMORY_SOURCE_WORKER, sourceTaskId: 't-deadbeef', sourceSessionId: 'w-2',
  })
  // 行上留痕：worker 写入带 source + 任务/会话；协调者写入 source 为空。
  const firstId = foundOf(first.id)
  const rows = dbRows(db)
  const stored = foundOf(rows.find(row => row.id === firstId))
  assert.deepEqual([stored.source, stored.source_task_id, stored.source_session_id], [MEMORY_SOURCE_WORKER, 't-1a2b3c4d', 'w-1'])
  assert.equal(foundOf(rows.find(row => row.text.includes('协调者手记'))).source, null)
  // 检索结果也带来源（排障时能回答「这条是谁记的」）。
  const workerHit = foundOf(searchMemories(db, { projectKey: project, query: '项目记忆 经验', limit: 5 }).find(row => row.id === firstId))
  assert.equal(workerHit.source, MEMORY_SOURCE_WORKER)
  assert.deepEqual([countWorkerMemories(db, 't-1a2b3c4d'), countWorkerMemories(db, 't-deadbeef'), countWorkerMemories(db, 't-none')], [1, 1, 0])
  assert.equal(MAX_WORKER_MEMORIES_PER_TASK, 3)
  db.close()
})

test('searchMemories 排序/上限/多键范围：无关键词按时间倒序、block 有上限、projectKeys 合并', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/c')
  addMemory(db, { projectKey: project, kind: 'note', text: '第一条'.repeat(400) })
  await new Promise(resolve => setTimeout(resolve, 2))
  addMemory(db, { projectKey: project, kind: 'note', text: '第二条' })
  assert.equal(searchMemories(db, { projectKey: project })[0].text, '第二条')
  const block = buildMemoryBlock(db, { projectKey: project, limit: 2, maxChars: 80 })
  assert.ok(block.startsWith('【历史经验】'))
  assert.ok(block.length <= 80)
  assert.equal(buildMemoryBlock(db, { projectKey: project, query: '完全不存在的词xyz', limit: 2 }), '')
  // projectKeys 合并多项目、all 跨项目、单键自动补 global。
  const a = projectKeyOf('C:/work/merge-a')
  const b = projectKeyOf('C:/work/merge-b')
  addMemory(db, { projectKey: a, kind: 'decision', text: '甲项目：登录用 cookie' })
  addMemory(db, { projectKey: b, kind: 'decision', text: '乙项目：登录用 token' })
  addMemory(db, { projectKey: GLOBAL_PROJECT, kind: 'preference', text: '全局：登录相关先查 README' })
  assert.deepEqual(searchMemories(db, { projectKeys: [a, b], query: '登录' }).map(row => row.projectKey).sort(), [a, b, GLOBAL_PROJECT].sort())
  assert.equal(searchMemories(db, { projectKeys: 'all', query: '登录' }).length, 3)
  assert.deepEqual(searchMemories(db, { projectKey: a, query: '登录' }).map(row => row.projectKey).sort(), [a, GLOBAL_PROJECT].sort())
  assert.equal(normalizeProjectKeys('all'), null)
  assert.deepEqual(normalizeProjectKeys([a, a]), [a, GLOBAL_PROJECT])
  assert.deepEqual(normalizeProjectKeys(undefined), [GLOBAL_PROJECT])
  db.close()
})

test('M1 分层：事实层注入、日志层可检索但不注入；addMemory 按层截断', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/layer')
  // 白名单：lesson/decision/preference/note 是事实层；task-log 与旧 task-done 是日志层；未知 kind 兜底为日志层。
  assert.deepEqual([memoryLayerOf(LESSON_KIND), memoryLayerOf('decision'), memoryLayerOf('preference'), memoryLayerOf('note')], ['fact', 'fact', 'fact', 'fact'])
  assert.deepEqual([memoryLayerOf(TASK_LOG_KIND), memoryLayerOf('task-done'), memoryLayerOf('whatever')], ['log', 'log', 'log'])
  addMemory(db, { projectKey: project, kind: TASK_LOG_KIND, text: '任务「登录修复」完成：改用 session cookie' })
  addMemory(db, { projectKey: project, kind: 'task-done', text: '任务「旧版登录」完成：登录 cookie 改造' })
  addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '登录模块先查半成品再动手，避免重做' })
  const block = buildMemoryBlock(db, { projectKey: project })
  assert.ok(block.includes('先查半成品'))
  assert.equal(block.includes('task-log'), false)
  assert.equal(block.includes('任务「登录修复」完成'), false)
  assert.equal(block.includes('任务「旧版登录」完成'), false)
  assert.match(block, /\[经验\]/)
  // 日志层不注入，但 history 用的检索仍能查到（不只查事实层）。
  // P0 质量门槛：多词查询要求命中 ≥2 个词，所以这里用只出现在日志层里的 'cookie' 做单词查询。
  assert.deepEqual(searchMemories(db, { projectKey: project, query: 'cookie' }).map(row => row.kind).sort(), ['task-done', 'task-log'])
  assert.equal(searchMemories(db, { projectKey: project, query: 'cookie', kinds: [LESSON_KIND, 'decision', 'preference', 'note'] }).length, 0)
  // 写入即蒸馏：日志层一行、事实层一条原子事实。
  const distillProject = projectKeyOf('C:/work/distill')
  const log = writtenOf(addMemory(db, { projectKey: distillProject, kind: TASK_LOG_KIND, text: '完成：' + '很长的日志'.repeat(100) }))
  const fact = writtenOf(addMemory(db, { projectKey: distillProject, kind: 'note', text: '注意：先查半成品。' + '很长的日志'.repeat(100) }))
  assert.ok(foundOf(log.text).length <= MAX_LOG_CHARS)
  assert.ok(foundOf(fact.text).length <= MAX_FACT_CHARS)
  assert.ok(foundOf(fact.text).includes('先查半成品'))
  db.close()
})

test('M1 蒸馏与 task-log 格式：代码块/命令/verbatim/路径不进库，原子事实限量，日志一行', () => {
  const raw = [
    '改完发现 ```js\nconst a = 1\n``` 这段是日志',
    '$ npm test -- --watch',
    '> 用户原话：把整个日志贴给我',
    '结论：先查半成品再继续',
    '经验：小步提交，避免一次改太多',
    'C:\\work\\a\\src\\brief.ts',
  ].join('\n')
  const facts = distillFacts(raw, { max: 5 })
  assert.deepEqual(facts, ['结论：先查半成品再继续', '经验：小步提交，避免一次改太多'])
  assert.ok(facts.every(fact => fact.length <= MAX_FACT_CHARS))
  assert.equal(facts.some(fact => fact.includes('const a = 1')), false)
  assert.equal(facts.some(fact => fact.startsWith('$ ')), false)
  assert.equal(facts.some(fact => fact.startsWith('> ')), false)
  assert.equal(facts.some(fact => fact.startsWith('C:')), false)
  // 长分句 = 长日志/verbatim：整条丢弃，不做截断写入。
  assert.deepEqual(distillFacts('很长的日志'.repeat(200)), [])
  const many = '结论一：先查半成品。结论二：小步提交。结论三：注意回归。结论四：避免大改。'
  assert.deepEqual(distillFacts(many, { max: 2 }), ['结论一：先查半成品', '结论二：小步提交'])
  assert.deepEqual(distillFacts('结论一样：别急。结论一样：别急。'), ['结论一样：别急'])
  // 只留有经验/教训标记的 lesson；完成任务记录（日志层措辞）不算经验，哪怕带「改用」。
  assert.deepEqual(distillLessons('改完文件。结论：先查半成品。', { max: 2 }), ['结论：先查半成品'])
  assert.deepEqual(distillLessons('改完文件。npm test 全绿。'), [])
  assert.deepEqual(distillLessons('任务「A」完成：改用 session cookie'), [])
  // 写入清洗统一按上限截断，不留半句之外的日志。
  assert.ok(distillText('第一条'.repeat(400)).length <= MAX_FACT_CHARS)
  assert.equal(distillText('$ ls\n> 引用'), '')
  const one = taskLogText('登录修复', '改用 session cookie')
  assert.equal(one, '任务「登录修复」完成：改用 session cookie')
  assert.ok(one.length <= MAX_LOG_CHARS)
  // 摘要自带「任务「…」完成」前缀时不重复拼；长摘要按日志上限截断。
  assert.equal(taskLogText('登录修复', one), one)
  assert.ok(taskLogText('登录修复', '改用 session cookie。' + '补充'.repeat(200)).length <= MAX_LOG_CHARS)
  assert.equal(taskLogText('登录修复', '```js\nconsole.log(1)\n```\n$ npm test\n> 原话'), '任务「登录修复」完成')
})

// ---- L1 brief 精简：经验写记忆文件 + brief 短摘要/指针 + 降级 ----

test('L1 经验文件：完整内容写 lessons/ + brief 短摘要/指针；无命中返回空块且不建目录', async () => {
  // 场景一：指针模式，文件是完整内容，再次派发路径稳定。
  const db = await openLedger(tempDir())
  const stateDir = tempDir()
  const project = projectKeyOf('C:/work/l1')
  const lesson = '登录模块先查半成品再动手，避免重做'
  addMemory(db, { projectKey: project, kind: LESSON_KIND, text: lesson, sourceTaskId: 't-12345678' })
  addMemory(db, { projectKey: project, kind: 'decision', text: '统一走 session cookie' })
  const result = buildLessonBlock(db, { stateDir, projectKey: project, limit: 2 })
  const path = foundOf(result.path)
  assert.deepEqual([result.mode, result.count, typeof result.path], ['pointer', 2, 'string'])
  assert.equal(path, join(stateDir, LESSONS_DIRNAME, foundOf(path.split(/[\\/]/).pop())))
  assert.match(result.block, new RegExp(`【历史经验】2 条`))
  assert.equal(result.block.includes(`完整经验：${path}`), true)
  const body = readFileSync(path, 'utf8')
  assert.equal(body.includes(lesson), true)
  assert.equal(body.includes('统一走 session cookie'), true)
  assert.match(body, /\[经验\]/)
  assert.match(body, /\[决策\]/)
  assert.match(body, /来源任务：t-12345678/)
  assert.match(body, /生成时间：/)
  assert.equal((await buildLessonBlock(db, { stateDir, projectKey: project, limit: 2 })).path, result.path)
  assert.equal(writeLessonFile({ stateDir, projectKey: project, rows: [], now: 1 }), undefined)
  db.close()
  // 场景二：brief 里的摘要被截短，长事实不进 brief。
  const longDb = await openLedger(tempDir())
  const longProject = projectKeyOf('C:/work/l1-long')
  const long = `结论：${'很长的经验'.repeat(30)}`
  addMemory(longDb, { projectKey: longProject, kind: LESSON_KIND, text: long })
  const longResult = buildLessonBlock(longDb, { stateDir: tempDir(), projectKey: longProject })
  assert.equal(longResult.mode, 'pointer')
  assert.equal(readFileSync(foundOf(longResult.path), 'utf8').includes('很长的经验'.repeat(30)), true)
  // 摘要行最多 MAX_LESSON_SUMMARY_CHARS + 省略号，完整长尾不出现在 brief 块里。
  const summaryLine = longResult.block.split('\n').find(line => line.startsWith('- '))
  assert.ok(summaryLine !== undefined)
  assert.ok(summaryLine.length <= MAX_LESSON_SUMMARY_CHARS + 24, summaryLine)
  assert.equal(longResult.block.includes('很长的经验'.repeat(30)), false)
  longDb.close()
  // 场景三：无命中返回空块，且不创建 lessons/ 目录。
  const noneDb = await openLedger(tempDir())
  const noneState = tempDir()
  const none = buildLessonBlock(noneDb, { stateDir: noneState, projectKey: projectKeyOf('C:/work/l1-none'), query: '完全不存在的词xyz' })
  assert.deepEqual({ block: none.block, mode: none.mode, count: none.count }, { block: '', mode: 'inline', count: 0 })
  assert.equal(existsSync(join(noneState, LESSONS_DIRNAME)), false)
  noneDb.close()
})

test('L1 降级：没有 stateDir / lessons/ 写不进去 → 退回内联记忆块（不丢经验、不写文件）', async () => {
  const inlineDb = await openLedger(tempDir())
  const inlineProject = projectKeyOf('C:/work/l1-inline')
  addMemory(inlineDb, { projectKey: inlineProject, kind: LESSON_KIND, text: '登录模块先查半成品再动手' })
  const inline = buildLessonBlock(inlineDb, { projectKey: inlineProject })
  assert.equal(inline.mode, 'inline')
  assert.equal(inline.path, undefined)
  assert.match(inline.block, /【历史经验】\n/)
  assert.equal(inline.block.includes('先查半成品'), true)
  assert.equal(inline.block.includes('完整经验：'), false)
  inlineDb.close()
  // lessons/ 位置被同名文件占位（EACCES）。
  const db = await openLedger(tempDir())
  const stateDir = tempDir()
  writeFileSync(join(stateDir, LESSONS_DIRNAME), '占位：这不是目录', 'utf8')
  const project = projectKeyOf('C:/work/l1-eacces')
  addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '经验：小步提交，避免一次改太多' })
  const result = buildLessonBlock(db, { stateDir, projectKey: project })
  assert.equal(result.mode, 'inline')
  assert.equal(result.path, undefined)
  assert.equal(result.block.includes('小步提交'), true)
  db.close()
})

test('L1 渲染与路径：指针块超上限先丢摘要、路径稳定可读、文件无行只有头', () => {
  const rows = [
    entryOf({ id: 'm-1', kind: LESSON_KIND, text: '经验'.repeat(80), createdAt: Date.now() }),
    entryOf({ id: 'm-2', kind: 'decision', text: '决策'.repeat(80), createdAt: Date.now() }),
  ]
  const path = join(tempDir(), LESSONS_DIRNAME, 'demo-01234567.md')
  const block = lessonPointerBlock(rows, path, { maxChars: 120 })
  assert.equal(block.includes(path), true)
  assert.ok(block.length <= 120 + path.length)
  assert.match(block, /完整经验：/)
  // 空输入/空路径返回空串（调用方据此不追加小节）。
  assert.equal(lessonPointerBlock([], path), '')
  assert.equal(lessonPointerBlock(rows, '  '), '')
  const dir = tempDir()
  const a = lessonFilePath(dir, projectKeyOf('C:/work/Alpha'))
  const c = lessonFilePath(dir, projectKeyOf('C:/work/Beta'))
  assert.equal(a, lessonFilePath(dir, projectKeyOf('C:/work/Alpha')))
  assert.notEqual(a.split(/[\\/]/).pop(), c.split(/[\\/]/).pop())
  assert.match(foundOf(a.split(/[\\/]/).pop()), /^alpha-[0-9a-f]{8}\.md$/)
  assert.match(foundOf(lessonFilePath(dir, GLOBAL_PROJECT).split(/[\\/]/).pop()), /^global-[0-9a-f]{8}\.md$/)
  const empty = renderLessonFile({ projectKey: 'global', rows: [], now: 0 })
  assert.match(empty, /# 项目经验：全局（跨项目）/)
  assert.match(empty, /生成时间：1970-01-01T00:00:00.000Z/)
  const one = renderLessonFile({ projectKey: GLOBAL_PROJECT, rows: [entryOf({ id: 'm-9', kind: 'note', text: '甲\n乙', createdAt: 0 })], now: 0 })
  assert.equal(one.includes('甲\n乙'), true)
  assert.match(one, /id：m-9/)
})

// ---- M2 记忆优化（t-3e27f4b4）：淘汰分层 / 质量门槛 / 多键检索 ----

test('M2 淘汰分层：task-log 单项目限 200，事实层不参与淘汰', async () => {
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/evict')
  // 手记事实先写（最老），再灌 260 条 task-log：旧口径（300 条混算）会先把这几条删掉。
  addMemory(db, { projectKey: project, kind: 'decision', text: '决策甲：登录统一走 cookie，不再新增 token' })
  addMemory(db, { projectKey: project, kind: 'note', text: '笔记乙：发布前先跑 pnpm test' })
  addMemory(db, { projectKey: project, kind: LESSON_KIND, text: '经验丙：先查半成品再动手' })
  for (let index = 0; index < 260; index += 1) addMemory(db, { projectKey: project, kind: TASK_LOG_KIND, text: `任务「第 ${index} 号」完成：改了一处` })
  const countOfKind = (kind: string): number =>
    rowOf<{ n: number }>(db.prepare('SELECT count(*) AS n FROM memories WHERE project_key = ? AND kind = ?').get(project, kind)).n
  assert.equal(countOfKind(TASK_LOG_KIND), MAX_TASK_LOG_PER_PROJECT)
  assert.equal(MAX_TASK_LOG_PER_PROJECT, 200)
  assert.deepEqual([countOfKind('decision'), countOfKind('note'), countOfKind(LESSON_KIND)], [1, 1, 1])
  // 淘汰的是最老的日志（第 0–59 号），最新的留下。
  const logTexts = rowsOf<{ text: string }>(db.prepare('SELECT text FROM memories WHERE project_key = ? AND kind = ?').all(project, TASK_LOG_KIND)).map(row => row.text)
  assert.deepEqual([logTexts.some(text => text.includes('第 0 号')), logTexts.some(text => text.includes('第 259 号'))], [false, true])
  db.close()
})

test('M2 检索：通用词停用、多词门槛与分层配额', async () => {
  const tokens = memoryTokens('测试 代码 文件 实现 插件 登录')
  for (const stop of ['测试', '代码', '文件', '实现', '插件']) assert.equal(tokens.includes(stop), false, stop)
  assert.equal(tokens.includes('登录'), true)
  const db = await openLedger(tempDir())
  const project = projectKeyOf('C:/work/threshold')
  addMemory(db, { projectKey: project, kind: 'note', text: '登录模块统一走 session cookie' })
  addMemory(db, { projectKey: project, kind: 'note', text: '发布流程先跑 pnpm test' })
  // 两个词各命中一条 note：单条只命中 1 个词（score 1）→ 两条都不算相关。
  assert.deepEqual(searchMemories(db, { projectKey: project, query: '登录 发布' }), [])
  // decision 有 +2 权重：只命中 1 个词也能过（score ≥2），这是「高价值事实放宽」的那一侧。
  addMemory(db, { projectKey: project, kind: 'decision', text: '登录走统一网关' })
  assert.deepEqual(searchMemories(db, { projectKey: project, query: '登录 发布' }).map(row => row.kind), ['decision'])
  // 单词查询沿用「命中即相关」。
  assert.equal(searchMemories(db, { projectKey: project, query: 'pnpm' }).length, 1)
  db.close()
  // 分层配额：decision/preference 最多占 2 条，剩余槽位留给 lesson；没有其它层可补时按分数补回。
  const quota = await openLedger(tempDir())
  const quotaProject = projectKeyOf('C:/work/quota')
  for (let index = 0; index < 3; index += 1) addMemory(quota, { projectKey: quotaProject, kind: 'decision', text: `登录事项${index}：走 cookie 校验` })
  addMemory(quota, { projectKey: quotaProject, kind: LESSON_KIND, text: '登录先查半成品再动手' })
  const hits = searchMemories(quota, { projectKey: quotaProject, query: '登录 cookie', limit: 3 })
  assert.equal(hits.length, 3)
  assert.equal(hits.filter(row => row.kind === 'decision').length, 2)
  assert.equal(hits.some(row => row.kind === LESSON_KIND), true)
  const onlyDecision = await openLedger(tempDir())
  const onlyProject = projectKeyOf('C:/work/quota-only-decision')
  for (let index = 0; index < 3; index += 1) addMemory(onlyDecision, { projectKey: onlyProject, kind: 'decision', text: `登录事项${index}：走 cookie 校验` })
  assert.equal(searchMemories(onlyDecision, { projectKey: onlyProject, query: '登录 cookie', limit: 3 }).length, 3)
  quota.close()
  onlyDecision.close()
})

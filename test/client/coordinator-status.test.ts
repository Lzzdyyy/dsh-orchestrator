import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ASSISTANT_AGENT_PRESET,
  COORDINATOR_AGENT_PRESET,
  DAY_MS,
  HOUR_MS,
  MAX_VISIBLE_COORDINATORS,
  MINUTE_MS,
} from '../../client/src/coordinator-status/constants.ts'
import { formatRelativeTime, isLatestTurn, selectCoordinatorChips } from '../../client/src/coordinator-status/selector.ts'
import type {
  CoordinatorSources, SessionProjectionSnapshotLike, SessionRowLike, SessionStatusLike,
} from '../../client/src/coordinator-status/selector.ts'

const NOW = Date.UTC(2026, 11, 14, 8, 0, 0)
const MAIN = 's-main'
const COORDINATOR = COORDINATOR_AGENT_PRESET

interface FixtureRow {
  readonly id: string
  readonly preset?: string | null
  readonly title?: string | null
  readonly lastPromptAt?: number | null
  readonly updatedAt?: number
  readonly parentId?: string
  readonly parentSessionId?: string
  readonly origin?: string
  readonly running?: boolean
  readonly children?: readonly string[]
  readonly status?: SessionStatusLike
}

const build = (rows: readonly FixtureRow[]): CoordinatorSources => {
  const ids = rows.map(row => row.id)
  const byId: Record<string, SessionRowLike> = {}
  const projectionsBySession: Record<string, SessionProjectionSnapshotLike> = {}
  const statuses = new Map<string, SessionStatusLike>()
  for (const row of rows) {
    byId[row.id] = {
      ...(row.title !== undefined ? { title: row.title } : {}),
      ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
      ...(row.parentId !== undefined ? { parentId: row.parentId } : {}),
      ...(row.parentSessionId !== undefined ? { parentSessionId: row.parentSessionId } : {}),
      ...(row.origin !== undefined ? { origin: row.origin } : {}),
      ...(row.running !== undefined ? { running: row.running } : {}),
      ...(row.lastPromptAt !== undefined
        ? { projectionValues: { sessionListMetadata: { lastPromptAt: row.lastPromptAt } } }
        : {}),
    }
    projectionsBySession[row.id] = {
      values: {
        ...(row.preset !== undefined ? { agentPreset: row.preset } : {}),
        ...(row.title !== undefined ? { title: row.title } : {}),
        ...(row.lastPromptAt !== undefined
          ? { sessionListMetadata: { lastPromptAt: row.lastPromptAt } }
          : {}),
        ...(row.children !== undefined
          ? { subagentCatalog: row.children.map(id => ({ id })) }
          : {}),
      },
    }
    if (row.status !== undefined) statuses.set(row.id, row.status)
  }
  return { ids, byId, projectionsBySession, statuses }
}

const coordinator = (id: string, extra: Omit<FixtureRow, 'id' | 'preset'> = {}): FixtureRow => ({
  id,
  preset: COORDINATOR,
  ...extra,
})

const withMain = (rows: readonly FixtureRow[], main: Partial<FixtureRow> = {}): FixtureRow[] => [
  { id: MAIN, preset: ASSISTANT_AGENT_PRESET, title: '主会话', ...main },
  ...rows,
]

test('两个协调者按最后活动排序，非协调者不出现', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c-old', { title: '发布 1.7', lastPromptAt: NOW - 2 * HOUR_MS, status: { pendingInteraction: { kind: 'approval' } } }),
    coordinator('c-new', { title: '修复登录', lastPromptAt: NOW - 5 * MINUTE_MS, status: { running: true } }),
    { id: 'worker', preset: 'orch-executor', title: '执行者', lastPromptAt: NOW - 1_000 },
  ])), MAIN, NOW)
  assert.equal(chips.total, 2)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['c-new', 'c-old'])
  assert.equal(chips.visible[0]?.title, '修复登录')
  assert.equal(chips.visible[0]?.statusLabel, '运行中')
  assert.equal(chips.visible[0]?.relative, '5 分钟前')
  assert.equal(chips.visible[1]?.title, '发布 1.7')
  assert.equal(chips.visible[1]?.statusLabel, '等待交互')
  assert.equal(chips.visible[1]?.relative, '2 小时前')
})

test('空列表与全是非协调者都返回空，不留占位', () => {
  const empty = selectCoordinatorChips(build(withMain([])), MAIN, NOW)
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.visible, [])
  const nonCoordinators = selectCoordinatorChips(build(withMain([
    { id: 'w1', preset: 'orch-executor', title: '执行者' },
    { id: 'w2', preset: 'orch-verifier', title: '验收者' },
  ])), MAIN, NOW)
  assert.equal(nonCoordinators.total, 0)
  assert.deepEqual(nonCoordinators.visible, [])
})

test('最多显示两个协调者，其余折算为 +N', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1 * MINUTE_MS }),
    coordinator('c2', { lastPromptAt: NOW - 2 * MINUTE_MS }),
    coordinator('c3', { lastPromptAt: NOW - 3 * MINUTE_MS }),
  ])), MAIN, NOW)
  assert.equal(chips.total, 3)
  assert.equal(chips.visible.length, MAX_VISIBLE_COORDINATORS)
  assert.equal(chips.overflow, 1)
})

test('最后活动相同时按 id 稳定排序', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c-b', { lastPromptAt: NOW - 1_000 }),
    coordinator('c-a', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['c-a', 'c-b'])
})

test('当前会话不作为 chip 出现', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.equal(chips.total, 1)
  assert.ok(chips.visible.every(chip => chip.id !== MAIN))
})

test('子会话即使标了协调者 preset 也被排除', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('child-parent', { parentId: MAIN }),
    coordinator('child-parent-session', { parentSessionId: MAIN }),
    coordinator('child-origin', { origin: 'subagent' }),
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.equal(chips.total, 1)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['c1'])
})

test('五态逐条映射：运行中 / 等待交互 / 失败 / 完成未读 / 空闲', () => {
  const labelFor = (status: SessionStatusLike | undefined): string | undefined => selectCoordinatorChips(
    build(withMain([coordinator('c1', { lastPromptAt: NOW - 1_000, ...(status !== undefined ? { status } : {}) })])),
    MAIN,
    NOW,
  ).visible[0]?.statusLabel
  assert.equal(labelFor({ running: true }), '运行中')
  assert.equal(labelFor({ pendingInteraction: { kind: 'approval' } }), '等待交互')
  assert.equal(labelFor({ completionFailed: true, completionUnread: true }), '失败')
  assert.equal(labelFor({ completionUnread: true }), '完成未读')
  assert.equal(labelFor(undefined), '空闲')
})

test('状态优先级 running > completionFailed > pendingInteraction > completionUnread', () => {
  const labelFor = (status: SessionStatusLike): string | undefined => selectCoordinatorChips(
    build(withMain([coordinator('c1', { lastPromptAt: NOW - 1_000, status })])),
    MAIN,
    NOW,
  ).visible[0]?.statusLabel
  assert.equal(labelFor({ running: true, pendingInteraction: { kind: 'approval' }, completionFailed: true, completionUnread: true }), '运行中')
  assert.equal(labelFor({ pendingInteraction: { kind: 'approval' }, completionFailed: true, completionUnread: true }), '失败')
  assert.equal(labelFor({ pendingInteraction: { kind: 'approval' }, completionUnread: true }), '等待交互')
  assert.equal(labelFor({ completionUnread: true }), '完成未读')
})

test('父会话空闲 + 一个子会话运行中：整体运行中并计数', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, children: ['sub-1'] }),
    { id: 'sub-1', preset: 'orch-executor', parentId: 'c1', status: { running: true } },
  ])), MAIN, NOW)
  const chip = chips.visible[0]
  assert.equal(chip?.statusLabel, '运行中')
  assert.equal(chip?.tone, 'running')
  assert.equal(chip?.runningSubagentCount, 1)
  assert.equal(chip?.failedSubagentCount, 0)
  assert.equal(chip?.statusDetail, '运行中（1 个子任务在跑）')
})

test('父会话与子会话都空闲：整体空闲且计数为 0', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, children: ['sub-1'] }),
    { id: 'sub-1', preset: 'orch-executor', parentId: 'c1', status: {} },
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.statusLabel, '空闲')
  assert.equal(chips.visible[0]?.runningSubagentCount, 0)
})

test('子会话状态缺失时回退父会话状态，不抛错', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, children: ['sub-missing'] }),
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.statusLabel, '空闲')
  assert.equal(chips.visible[0]?.runningSubagentCount, 0)
})

test('父会话运行中：整体运行中，无运行中子会话时不加子任务后缀', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, status: { running: true }, children: ['sub-1'] }),
    { id: 'sub-1', preset: 'orch-executor', parentId: 'c1', status: {} },
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.statusLabel, '运行中')
  assert.equal(chips.visible[0]?.runningSubagentCount, 0)
  assert.equal(chips.visible[0]?.statusDetail, '运行中')
})

test('父会话失败 + 子会话运行中：running 优先整体显示运行中', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, status: { completionFailed: true }, children: ['sub-1'] }),
    { id: 'sub-1', preset: 'orch-executor', parentId: 'c1', status: { running: true } },
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.statusLabel, '运行中')
  assert.equal(chips.visible[0]?.runningSubagentCount, 1)
})

test('父会话失败 + 子会话空闲：整体仍为失败', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, status: { completionFailed: true }, children: ['sub-1'] }),
    { id: 'sub-1', preset: 'orch-executor', parentId: 'c1', status: {} },
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.statusLabel, '失败')
  assert.equal(chips.visible[0]?.failedSubagentCount, 0)
})

test('子会话失败 + 父会话空闲：整体空闲，失败子任务单独标注', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000, children: ['sub-1'] }),
    { id: 'sub-1', preset: 'orch-executor', parentId: 'c1', status: { completionFailed: true } },
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.statusLabel, '空闲')
  assert.equal(chips.visible[0]?.failedSubagentCount, 1)
  assert.match(chips.visible[0]?.statusDetail ?? '', /子任务失败/)
})

test('缺 subagentCatalog 时按 0 处理且不抛错', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.runningSubagentCount, 0)
  assert.equal(chips.visible[0]?.failedSubagentCount, 0)
  assert.equal(chips.visible[0]?.statusLabel, '空闲')
})

test('字段缺失按约定降级且不抛错', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1'),
  ])), MAIN, NOW)
  assert.equal(chips.total, 1)
  assert.equal(chips.visible[0]?.title, '—')
  assert.equal(chips.visible[0]?.statusLabel, '空闲')
  assert.equal(chips.visible[0]?.lastActivity, undefined)
  assert.equal(chips.visible[0]?.relative, '—')
})

test('缺 lastPromptAt 时回退 byId.updatedAt', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { updatedAt: NOW - 3 * MINUTE_MS }),
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.lastActivity, NOW - 3 * MINUTE_MS)
  assert.equal(chips.visible[0]?.relative, '3 分钟前')
})

test('主会话门控：助理 preset 渲染，缺 preset 退化为 root，非助理不渲染', () => {
  const rows = [coordinator('c1', { lastPromptAt: NOW - 1_000 })]
  assert.equal(selectCoordinatorChips(build(withMain(rows)), MAIN, NOW).total, 1)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: undefined })), MAIN, NOW).total, 1)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: null })), MAIN, NOW).total, 0)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: COORDINATOR })), MAIN, NOW).total, 0)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: 'standard' })), MAIN, NOW).total, 0)
})

test('缺 preset 且当前会话带父会话时不做 root 退化', () => {
  const sources = build([
    { id: MAIN, title: '子会话', parentId: 's-parent' },
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])
  assert.equal(selectCoordinatorChips(sources, MAIN, NOW).total, 0)
})

test('formatRelativeTime 边界：59s/60s/59m/60m/23h/24h', () => {
  assert.equal(formatRelativeTime(NOW, NOW - 59_000), '刚刚')
  assert.equal(formatRelativeTime(NOW, NOW - 60_000), '1 分钟前')
  assert.equal(formatRelativeTime(NOW, NOW - 59 * MINUTE_MS), '59 分钟前')
  assert.equal(formatRelativeTime(NOW, NOW - 60 * MINUTE_MS), '1 小时前')
  assert.equal(formatRelativeTime(NOW, NOW - 23 * HOUR_MS), '23 小时前')
  assert.equal(formatRelativeTime(NOW, NOW - 24 * HOUR_MS), '1 天前')
  assert.equal(formatRelativeTime(NOW, undefined), '—')
  assert.equal(formatRelativeTime(NOW, null), '—')
  assert.equal(formatRelativeTime(NOW, NOW + 5_000), '刚刚')
})

test('isLatestTurn 比较 TurnLocation.turn 与 timeline 末轮', () => {
  assert.equal(isLatestTurn({ turn: 12 }, { turnOrder: [10, 11, 12] }), true)
  assert.equal(isLatestTurn({ turn: 11 }, { turnOrder: [10, 11, 12] }), false)
  assert.equal(isLatestTurn(12, { turnOrder: [10, 11, 12] }), true)
  assert.equal(isLatestTurn({ turn: 12 }, { turnOrder: [] }), false)
  assert.equal(isLatestTurn(undefined, { turnOrder: [12] }), false)
  assert.equal(isLatestTurn({ turn: 12 }, undefined), false)
})

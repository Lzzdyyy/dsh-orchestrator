import test from 'node:test'
import assert from 'node:assert/strict'
import { inferWorkspaceTarget, pathTail } from '../../packages/kernel/src/workspace-match.ts'
import type { WorkspaceRecord, WorkspaceTarget } from '../../packages/kernel/src/workspace-match.ts'

const ws = (id: string, title: string, path: string): WorkspaceRecord => ({ id, title, path })

/** 唯一命中用例的统一收窄：断言命中后返回工作区（未命中时断言先失败）。 */
const matched = (target: WorkspaceTarget): WorkspaceRecord | undefined => {
  assert.equal(target.ok, true, '应当唯一命中')
  return target.ok ? target.workspace : undefined
}

const WORKSPACES = [
  ws('w-gzh', '公众号文章', 'C:/Users/me/公众号文章'),
  ws('w-gzh2', '公众号文章（旧）', 'D:/backup/公众号文章（旧）'),
  ws('w-bot', 'DS Bot', 'C:/Users/me/.dsh/bot/workspace'),
  ws('w-ai', 'ai', 'C:/tmp/ai'),
  ws('w-ms', '指挥舱', 'C:/Users/me/.dsh/state/orchestrator/workspace'),
]
// 通用词末段被黑的宿主原案：指挥舱（末段 workspace）与 default-workspace。
const GENERIC_TAIL_WORKSPACES = [
  ws('w-ms', '指挥舱', 'C:/Users/me/.dsh/state/orchestrator/workspace'),
  ws('w-dw', 'default-workspace', 'D:/default-workspace'),
]

test('pathTail 跨平台取末段', () => {
  for (const [input, tail] of [['C:\\a\\b', 'b'], ['/a/b/', 'b'], ['C:/', 'C:']] as const) {
    assert.equal(pathTail(input), tail)
  }
  assert.equal(pathTail(undefined), '')
})

type HitCase = { name: string; input: { title?: string, goal?: string }; workspaces: WorkspaceRecord[] }

const SINGLE_HITS: Array<HitCase & { expected: string }> = [
  { name: '精确名优先：title 全等忽略别的工作区的子串命中', input: { title: '公众号文章', goal: '写下一篇' }, expected: 'w-gzh', workspaces: WORKSPACES },
  { name: '精确名也看 goal；大小写不敏感', input: { title: '随手任务', goal: 'ds bot' }, expected: 'w-bot', workspaces: WORKSPACES },
  { name: '子串唯一命中：标题里出现工作区名', input: { title: '整理公众号文章选题', goal: '给下一篇做准备' }, expected: 'w-gzh', workspaces: WORKSPACES },
  {
    name: '包含消歧：被更具体名字包含的泛命中丢掉（orchestrator ⊂ dsh-orchestrator）',
    input: { title: 'dsh-orchestrator 重构', goal: '' }, expected: 'specific',
    workspaces: [ws('broad', 'orchestrator', 'C:/x/orchestrator'), ws('specific', 'dsh-orchestrator', 'C:/x/dsh-orchestrator')],
  },
  { name: '通用词末段被黑仍命中 default-workspace', input: { title: 'default-workspace 真机推断验证', goal: '' }, expected: 'w-dw', workspaces: GENERIC_TAIL_WORKSPACES },
  { name: '同一工作区 title 与路径末段都命中只算一个', input: { title: '公众号文章', goal: '公众号文章 选题' }, expected: 'same', workspaces: [ws('same', '公众号文章', 'C:/x/公众号文章')] },
  { name: '精确全等不受短键过滤影响（2 字 title 全等命中）', input: { title: 'AI', goal: '' }, expected: 'w-ai', workspaces: [ws('w-ai', 'AI', 'C:/tmp/ai')] },
  { name: 'CJK 两字键可以匹配', input: { title: '公号排版', goal: '' }, expected: 'w-gz', workspaces: [ws('w-gz', '公号', 'C:/x/公号')] },
  { name: '通用词末段被黑不影响显示名：title 叫 app 的工作区仍能精确命中', input: { title: 'app', goal: '' }, expected: 'w-app', workspaces: [ws('w-app', 'app', 'C:/x/app')] },
  { name: '通用词末段被黑不影响显示名：app 还能子串命中', input: { title: 'app 部署', goal: '' }, expected: 'w-app', workspaces: [ws('w-app', 'app', 'C:/x/app')] },
  { name: '命中的是指挥舱本身（允许）', input: { title: '指挥舱整理', goal: '' }, expected: 'w-ms', workspaces: WORKSPACES },
]

test('唯一命中：精确名/子串/包含消歧/CJK/短键精确全等', () => {
  for (const { name, input, expected, workspaces } of SINGLE_HITS) {
    assert.equal(matched(inferWorkspaceTarget(input, workspaces))?.id, expected, name)
  }
})

const MULTI_HITS: Array<HitCase & { ids: string[]; paths?: string[] }> = [
  {
    name: '子串多命中：列候选、不猜，按 title 稳定排序',
    input: { title: '项目甲和项目乙的对比', goal: '' },
    workspaces: [ws('a', '项目甲', 'C:/x/项目甲'), ws('b', '项目乙', 'C:/x/项目乙')],
    ids: ['a', 'b'], paths: ['C:/x/项目甲', 'C:/x/项目乙'],
  },
  {
    name: '包含消歧不能吞掉真正多命中：互不包含仍列候选',
    input: { title: 'alpha 和 beta 一起改', goal: '' },
    workspaces: [ws('a', 'alpha', 'C:/x/alpha'), ws('b', 'beta', 'C:/x/beta')],
    ids: ['a', 'b'],
  },
  {
    name: '包含消歧不能吞掉同名工作区（key 完全相同仍走候选）',
    input: { title: '同名项目 排期', goal: '' },
    workspaces: [ws('n1', '同名项目', 'C:/a/同名项目'), ws('n2', '同名项目', 'D:/b/同名项目')],
    ids: ['n1', 'n2'],
  },
]

test('多命中：列候选、不猜，按 title 稳定排序', () => {
  for (const { name, input, workspaces, ids, paths } of MULTI_HITS) {
    const result = inferWorkspaceTarget(input, workspaces)
    assert.equal(result.ok, false, name)
    assert.deepEqual(result.candidates.map(item => item.id), ids, name)
    if (paths !== undefined) assert.deepEqual(result.candidates.map(item => item.path), paths, name)
  }
})

const NO_HITS: HitCase[] = [
  { name: '只写 workspace 这类通用词不再弹候选', input: { title: 'workspace 清理一下', goal: '顺手整理' }, workspaces: GENERIC_TAIL_WORKSPACES },
  { name: '末段为 documents 的工作区不参与路径末段匹配', input: { title: 'documents 归档', goal: '' }, workspaces: [ws('w-docs', '我的资料', 'C:/Users/me/documents')] },
  { name: '无命中落指挥舱', input: { title: '无关任务', goal: '随便干点' }, workspaces: WORKSPACES },
  {
    name: '短 ASCII 键不参与匹配（ai 这类不误伤）',
    input: { title: 'ai 辅助流程', goal: '随便看看' },
    workspaces: [ws('w-ai', 'ai', 'C:/tmp/ai'), ws('w-gomoku', 'gomoku-ai 项目', 'C:/tmp/gomoku-ai')],
  },
]

test('无命中返回 ok:true 且 workspace 为空（落指挥舱）', () => {
  for (const { name, input, workspaces } of NO_HITS) {
    const result = inferWorkspaceTarget(input, workspaces)
    assert.equal(result.ok, true, name)
    assert.equal(matched(result), undefined, name)
  }
})

test('空文本/空列表/非法工作区都不崩', () => {
  assert.equal(matched(inferWorkspaceTarget({}, WORKSPACES)), undefined)
  assert.equal(matched(inferWorkspaceTarget({ title: 'x' }, [])), undefined)
  // 运行时容忍非法工作区行：显式以 unknown[] 模拟脏数据，验证守卫不崩。
  const invalid: unknown[] = [null, {}, { id: 'ok', title: '', path: '' }]
  assert.equal(matched(inferWorkspaceTarget({ title: 'x' }, invalid as readonly WorkspaceRecord[])), undefined)
})

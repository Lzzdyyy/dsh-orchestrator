// Step 1 安全网（重构前先补网）：`task_create` 回执是协调者/用户看到的契约，但它由**两份顺序不同**的
// note 列表拼出来（`waiting_dep` 一份、已派发一份，:2004 / :2021）。此前测试只断言首行句式
// （contract-snapshot.test.js），note 的**成员与顺序**完全没有护栏——Step 4 要动的正是它。
//
// 这里对代表性组合做整段文本快照：回执里的引用（tk-）、子会话 id（c-N）是随机/自增的，只归一化这两处
// 与临时目录，其余一个字都不许变（含标点、换行、重复行）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { openLedger, listTasks } from '../../src/ledger.ts'
import { createTools } from '../../src/tools.ts'
import { createQueue } from '../../src/queue.ts'
import { asConfig, asDispatcher, sampleBrief, tempDir } from '../helpers.ts'
import type { ConfigShape } from '../../src/config.ts'
import type { ToolDefinition } from '../../src/tool-kit.ts'
import type { RepoFacts } from '../../src/worktree.ts'

function fakeDispatcher() {
  let counter = 0
  return {
    async spawn(input: { name: string }) { counter += 1; return { id: `c-${counter}`, name: input.name, sessionId: `c-${counter}`, target: `c-${counter}` } },
    async sendReliable() { return { messageId: 'm-1' } },
    async stop() {},
    releaseWritableRoots() {},
    slug() { counter += 1; return `task-${counter}` },
  }
}

/** 只实现 task_create 会碰到的四个方法（建树/探测/基线/重名）。 */
function fakeWorktree(facts: { isRepo?: boolean; repoRoot?: string } = {}) {
  return {
    async probeRepo(): Promise<RepoFacts> {
      if (facts.isRepo === false) return { isRepo: false, code: 'NOT_A_REPO', message: '不是仓库' }
      return {
        isRepo: true, repoRoot: facts.repoRoot ?? '/repo', defaultBranch: 'main', head: 'abc1234',
        n: 1, recentBranches: [{ name: 'main', committerdate: 0, subject: '' }], suggestedBase: 'main',
      }
    },
    async refExists() { return true },
    async branchExists() { return false },
    async create(args: { path: string; branch: string; base: string }) { return { ok: true, path: args.path, branch: args.branch, base: args.base } },
    async ensureExcluded() { return { outcome: 'added', path: '/repo/.git/info/exclude' } },
    async remove() { return { outcome: 'removed', checkout: true, branch: false, unmerged: 0 } },
  }
}

function fakeTeamBoard() {
  return { link: (agent: unknown, teamTaskId: string) => ({ ok: true, task: { id: teamTaskId, revision: 2, status: 'in_progress' }, note: '' }) }
}

const makeNotifier = () => ({ pushed: [] as unknown[], push(item: unknown) { this.pushed.push(item) } })

interface ReceiptsOfOptions {
  config?: Partial<ConfigShape>
  worktree?: ReturnType<typeof fakeWorktree>
  teamBoard?: ReturnType<typeof fakeTeamBoard>
}

/**
 * 建一套工具、按顺序派任务，返回最后一条回执（已归一化随机值）。
 * @param briefs 依次派发的任务入参（最后一个的回执即被测对象）
 */
async function receiptsOf(briefs: readonly Record<string, unknown>[], { config: overrides = {}, worktree, teamBoard }: ReceiptsOfOptions = {}): Promise<string[]> {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const notifier = makeNotifier()
  const config: Partial<ConfigShape> = { staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1', ...overrides }
  const queue = createQueue({ db, dispatcher, config: asConfig(config) })
  const tools: Record<string, ToolDefinition> = Object.fromEntries(createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier, config: asConfig(config),
    worktree: worktree ?? fakeWorktree(),
    teamBoard,
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    defaultCwd: () => tempDir(),
  }).map(tool => [tool.name, tool]))
  const texts: string[] = []
  for (const brief of briefs) {
    texts.push(String(await tools.task_create.execute(sampleBrief(brief), { agent: { id: 's-1' } })))
  }
  db.close()
  return texts
}

const normalize = (text: string, dirs: readonly string[] = []): string => {
  let out = text
  for (const dir of dirs) out = out.split(dir).join('<TMP>')
  return out.replace(/tk-[0-9a-z]{6}/g, 'tk-REF').replace(/c-\d+/g, 'c-N')
}

const only = (texts: readonly string[], dirs: readonly string[]): string => normalize(texts.at(-1) ?? '', dirs)

test('回执全序：waiting_dep（带前置）', async () => {
  const db = await openLedger(tempDir())
  const dispatcher = fakeDispatcher()
  const notifier = makeNotifier()
  const config: Partial<ConfigShape> = { staleMinutes: 30, maxQueue: 50, coordinatorSession: 's-1' }
  const queue = createQueue({ db, dispatcher, config: asConfig(config) })
  const tools: Record<string, ToolDefinition> = Object.fromEntries(createTools({
    db, dispatcher: asDispatcher(dispatcher), queue, notifier, config: asConfig(config),
    coordinatorStatus: () => ({ id: 's-1', live: true }),
    defaultCwd: () => tempDir(),
  }).map(tool => [tool.name, tool]))
  const asMain = async (args: Record<string, unknown>): Promise<string> =>
    String(await tools.task_create.execute(sampleBrief(args), { agent: { id: 's-1' } }))
  await asMain({ title: '前置', goal: 'g' })
  const first = listTasks(db)[0]
  const text = await asMain({ title: '等待', goal: 'g', dependsOn: [first.ref] })
  assert.equal(normalize(text), '任务「等待（tk-REF）」已创建，等待前置任务完成。'
    + '\n前置任务：「前置（tk-REF）」（进行中）'
    + '\n依赖完成由插件队列自动晋升（不占回合、不用轮询）；本回合没有别的事就结束，到点自动派发')
  db.close()
})

test('回执全序：纯派发（没有任何 note 时不留尾巴）', async () => {
  const [text] = await receiptsOf([{ title: '普通', goal: 'g' }])
  assert.equal(normalize(text), '任务「普通（tk-REF）」已派发，子会话 c-N。')
})

test('回执全序：sandbox:"readonly" 不追加 note', async () => {
  const [text] = await receiptsOf([{ title: '只读', goal: 'g', sandbox: 'readonly' }])
  assert.equal(normalize(text), '任务「只读（tk-REF）」已派发，子会话 c-N。')
})

test('回执全序：gate:"plan" 追加计划模式说明', async () => {
  const [text] = await receiptsOf([{ title: '计划', goal: 'g', gate: 'plan' }])
  assert.equal(normalize(text), '任务「计划（tk-REF）」已派发，子会话 c-N。'
    + '\n计划模式：子会话只读探索（仓库不可写、临时文件可写（$TMPDIR 或主会话工作区 scratch/<任务引用>/）），'
    + '探索完先 plan_save 把计划写入任务产物目录的 docs/计划-<版本>.md（文件名=任务名加版本，自动登记为产物），'
    + '再用 task_report 报 blocked 只上报 3–8 行摘要 + 计划文档绝对路径 + 待拍板问题清单；'
    + '你转交用户，用户明确批准后先 task_message({ action: "approve" }) 再 task_message 续派'
    + '（插件不会因为普通 message 自动批准）。')
})

test('回执全序：checks 追加验收说明', async () => {
  const [text] = await receiptsOf([{
    title: '检查', goal: 'g', target: tempDir(), checks: [{ name: 'c1', command: ['node', '--version'] }],
  }])
  assert.equal(normalize(text), '任务「检查（tk-REF）」已派发，子会话 c-N。'
    + '\n验收：已配置 1 条可执行检查（交付前在任务目录自动执行；未通过则拒绝交付、任务保持进行中）。')
})

test('回执全序：worktree 降级（降级说明出现且只出现一次，逐字锁定）', async () => {
  const [text] = await receiptsOf(
    [{ title: '降级', goal: 'g', target: tempDir(), worktree: true, worktreeBranch: 'chore/degrade' }],
    { worktree: fakeWorktree({ isRepo: false }) },
  )
  const line = '\n目标不是 git 仓库，隔离已降级为普通模式；产物落在你当前工作树。'
  // 整段逐字相等：既锁住「这句话在场」，也锁住「只出现一次」（多一行就会不等）。
  assert.equal(normalize(text), `任务「降级（tk-REF）」已派发，子会话 c-N。${line}`)
  assert.equal(normalize(text).split('目标不是 git 仓库，隔离已降级为普通模式').length - 1, 1)
})

test('回执全序：chain:"auto"（兼容参数）不再给回执加任何一行', async () => {
  const [text] = await receiptsOf([{ title: '链', goal: 'g', chain: 'auto' }])
  assert.equal(normalize(text), '任务「链（tk-REF）」已派发，子会话 c-N。',
    '传与不传 chain 行为完全一样：回执里不该再有链式放行那一行')
})

test('回执全序：goalRounds + teamTaskId（两条 note 的相对顺序）', async () => {
  const [text] = await receiptsOf(
    [{ title: '续跑', goal: 'g', goalRounds: 3, teamTaskId: ' task-3 ' }],
    { teamBoard: fakeTeamBoard() },
  )
  assert.equal(normalize(text), '任务「续跑（tk-REF）」已派发，子会话 c-N。'
    + '\n续跑：goalRounds=3（平台 goal 保持 armed，由宿主 goal 轮次驱动；进度看 task_status 的「目标轮次」）。'
    + '\n官方板：已关联「task-3」（创建时 revision 2）；确认交付时按 CAS 反写完成，冲突只提示、不阻塞本地交付。')
})

test('回执全序：并发风险（warn 档）在派发回执里排在 noteworktree 之后、前置之前', async () => {
  const shared = tempDir()
  const texts = await receiptsOf(
    [{ title: '占位', goal: 'g', target: shared }, { title: '冲突', goal: 'g', target: shared }],
    { config: { sameDirGuard: 'warn' } },
  )
  assert.equal(only(texts, [shared]), '任务「冲突（tk-REF）」已派发，子会话 c-N。'
    + `\n并发风险（配置 sameDirGuard="warn"，本应拒绝，已降级为警告）：目标目录 ${'<TMP>'} 与活跃任务重叠——`
    + '两个子会话可能同时改同一份工作树，冲突要你/用户自己兜。'
    + `\n- 「占位（tk-REF）」（进行中）：${'<TMP>'}`)
})

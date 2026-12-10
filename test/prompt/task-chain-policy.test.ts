// 任务链（0.28.0）：dependsOn 的判断口径归协调者 L1。
//
// 为什么单独一个文件：`dependsOn` 的机制早就在执行层（waiting_dep + `promoteDependents` 自动晋升），
// 但提示词里只有「有先后关系时用 dependsOn」一句——模型不知道**什么时候**建链、也不知道建完不用等，
// 于是「等 A 完成再派 B」把一条自动链走成两次人工往返。这组用例锁三件事：
//   1. L1 段只渲染**一句判据**（`TASK_CHAIN_CRITERIA`）+ 技能指针 `orch-task-chain`；
//      `task_create.dependsOn` 也只留判据 + 自动晋升事实，五条细则不再常驻 schema；
//   2. 判据与执行层现状一致（不是新语义）：用 `src/deps.js` 的纯函数证明 delivered 不算 done、
//      done 后自动晋升、失败向下游传播；展开细则下沉到 `skills/orch-task-chain/SKILL.md`（本文件断言两处都有）；
//   3. 归层：任务链属 L1（协调者的派单判断），L2 brief / L3 task_detail 不许复述。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { createTask, getTask, openLedger } from '../../src/ledger.ts'
import { dependencyState, promoteDependents } from '../../src/deps.ts'
import {
  CHAIN_AUTO_TOOL_DESC, TASK_CHAIN_CRITERIA, TASK_CHAIN_LINES, TASK_CHAIN_TOOL_DESC, TASK_CHAIN_WAITING_NOTE,
} from '../../src/copy.ts'
import { layerViolations, renderTaskChainPolicy } from '../../src/prompt-layers.ts'
import { renderCoordinatorPolicy } from '../../index.ts'
import { createTools } from '../../src/tools.ts'
import { loadConfig } from '../../src/config.ts'
import { renderBrief } from '../../src/brief.ts'
import { renderTaskDetail } from '../../src/task/detail.ts'
import { sampleBrief, serverSource, tempDir } from '../helpers.ts'

const policy = () => renderCoordinatorPolicy({})
const chainSection = () => renderTaskChainPolicy()

/** 工具表（内存 db 占位；配置走默认值，只为读工具描述文案）。 */
const toolsOf = (): ReturnType<typeof createTools> => createTools({ db: {} as DatabaseSync, config: loadConfig({}) })

/** `task_create` 的参数 schema（缺失即测试失败，而不是访问 undefined）。 */
const taskCreateParameters = (): ReturnType<typeof createTools>[number]['parameters'] => {
  const tool = toolsOf().find(item => item.name === 'task_create')
  assert.ok(tool !== undefined, '工具表缺少 task_create')
  return tool.parameters
}

/**
 * 完整展开版的细则句：现在只在工具描述/回执里逐字出现（L1 段已压成判据一句）。
 */
const RULES = [
  TASK_CHAIN_LINES.criteria,
  TASK_CHAIN_LINES.buildNow,
  TASK_CHAIN_LINES.notBlocking,
  TASK_CHAIN_LINES.upstreamFailed,
  TASK_CHAIN_LINES.deliveredNotDone,
  TASK_CHAIN_LINES.worktreeSerial,
]

/** 展开细则的落点：技能文件（L1 只留判据 + 指针，细节按需加载）。 */
const SKILL = readFileSync(new URL('../../skills/orch-task-chain/SKILL.md', import.meta.url), 'utf8')

test('任务链段是 L1 的独立一段：排在推进循环之后、worktree 与写域之前', () => {
  const text = policy()
  const chain = text.indexOf('## 任务链（dependsOn：依赖完成自动开始，不占你的回合）')
  assert.ok(chain > 0, 'L1 缺少任务链段')
  // 建链属于「推进」那一类动作：先讲回报之后做什么，再讲有先后关系怎么派。
  assert.ok(chain > text.indexOf('## 推进循环'), '任务链应在推进循环之后')
  // 同一检出串行的规则要先读到，再读 worktree 隔离/写域判定。
  assert.ok(chain < text.indexOf('## worktree 隔离'), '任务链应在 worktree 段之前')
  assert.ok(chain < text.indexOf('## 同写域并发防护'), '任务链应在写域段之前')
})

test('任务链段只留一句判据 + 技能指针：细则句不再摊在 L1（C2-3b）', () => {
  const block = chainSection()
  // 改判据版：段落 = 标题 + 一句判据（逐字来自 copy.ts 的 TASK_CHAIN_CRITERIA）。
  // 原断言「五条细则句逐字出现在 L1」改为「判据句逐字出现」，因为细则已下沉到 orch-task-chain 技能，
  // L1 每回合只保留判断口径；判据句本身仍单源在 copy.ts（不是各写一套）。
  assert.ok(block.includes(TASK_CHAIN_CRITERIA), '任务链段缺少判据句')
  assert.ok(policy().includes(TASK_CHAIN_CRITERIA), 'L1 policy 缺少判据句')
  assert.match(block, /^## 任务链（dependsOn：依赖完成自动开始，不占你的回合）\n\n任务链判据：/)
  // 技能指针：判据句自己带 skill({ name: 'orch-task-chain' })，加载入口必须能对上真实技能目录。
  assert.match(block, /详见 skill\(\{ name: 'orch-task-chain' \}\)/)
  assert.ok(readdirSync(new URL('../../skills/', import.meta.url)).includes('orch-task-chain'), '技能指针指向的技能目录必须存在')
  // 判据三要素：B 的输入是 A 的产物 / 同一回合建 B（判据与建链时机压进一句）。
  assert.match(block, /B 的输入是 A 的产物就是一条链/)
  assert.match(block, /派 A 的同一回合就建 B/)
  // 反回涨：展开版的细则句不许再回到 L1（细则只在工具描述/回执/技能里）。
  for (const line of RULES) {
    assert.equal(block.includes(line), false, `L1 段不该再摊开细则句：${line.slice(0, 24)}…`)
  }
  // 细则确实有落点：技能文件承载展开版，工具描述仍逐字同源（下面那条用例锁工具描述）。
  for (const fragment of ['建链时机', '不是阻塞等待', '前置失败 → 下游自动 failed', '不算 done', '必须用 dependsOn 串行', '有下游在等就自动确认完成']) {
    assert.ok(SKILL.includes(fragment), `技能文件缺少细则：${fragment}`)
  }
})

test('task_create 的 dependsOn 描述只留判据 + 自动晋升事实 + 技能指针（细则不常驻 schema）', () => {
  const parameters = taskCreateParameters()
  const description = parameters.properties.dependsOn.description
  assert.equal(description, TASK_CHAIN_TOOL_DESC, 'dependsOn 描述应直接引用 copy.ts 的 TASK_CHAIN_TOOL_DESC')
  // 只写「依赖完成才派发」会让人以为要自己等——所以这两句必须在 schema 里。
  assert.match(description, /自动晋升/)
  assert.match(description, /不占你的回合/)
  assert.match(description, /不算 done/)
  assert.match(description, /skill\(\{ name: 'orch-task-chain' \}\)/)
  // 判据归 L1/skill；schema 只留参数契约，不再重抄「什么时候建链」。
  assert.doesNotMatch(description, /B 的输入是 A 的产物时建链/)
  // 反回涨：五条细则的完整展开版在技能文件里，schema 只留判断口径。
  for (const line of RULES) assert.equal(description.includes(line), false, `schema 不该再摊开细则：${line.slice(0, 24)}…`)
  assert.ok([...description].length <= 180, `dependsOn 描述回涨到 ${[...description].length} 字`)
})

test('task_create 入参 schema 总量不超预算（细节留给 description 的必要契约）', () => {
  const parameters = taskCreateParameters()
  const size = [...JSON.stringify(parameters)].length
  // 2026-12-05（PR #5）：可选 worker（provider/model/reasoningEffort 三段）实测 +278（3317 → 3595）；
  // 压缩 description 必须把三条字段说明全删光才可能贴近 3500（删光仍 3511，还得再删 required），按契约流程抬到 3620（余 25）。
  // 2026-12-05（R6）：可选 role +83（3595 → 3678），按契约流程抬到 3700；单参数 ≤220 防「一个参数讲一千字」。
  // 2026-12-05（group 必填）：required +21、group 描述 133 → 100（-33），实测 3666；之后 chain 描述 207 → 166
  // （A 交付即自动收 done 的文案同步）落到实测 3625，上限 3700 不动。
  assert.ok(size <= 3700, `task_create schema 回涨到 ${size} 字符`)
  for (const [key, spec] of Object.entries(parameters.properties)) {
    const length = [...(spec.description ?? '')].length
    assert.ok(length <= 220, `${key} 的 description 回涨到 ${length} 字`)
  }
})

test('waiting_dep 创建回执写明「自动晋升、不占回合」', () => {
  assert.match(TASK_CHAIN_WAITING_NOTE, /自动晋升/)
  assert.match(TASK_CHAIN_WAITING_NOTE, /不占回合/)
  assert.match(TASK_CHAIN_WAITING_NOTE, /不用轮询/)
  assert.equal(TASK_CHAIN_WAITING_NOTE.includes(TASK_CHAIN_LINES.notBlocking), false, '回执只留一句结论，不搬展开版')
  // 静态断言：回执真的用上了这句（不是只在 copy.ts 里躺着）。
  // 扫整个 `src/**`（serverSource）而不是钉某个文件名：回执装配在哪个模块里都能成立。
  assert.match(serverSource(), /TASK_CHAIN_WAITING_NOTE/)
})

test('机制与文案一致：delivered 不算 done、done 后自动晋升、失败向下游传播', async () => {
  const db = await openLedger(tempDir())
  try {
    // 前置停在「已交付待确认」：下游不能晋升（就绪只认 done）。
    const delivered = createTask(db, { brief: sampleBrief({ title: '前置交付' }), coordinatorSession: 's-1', status: 'delivered' })
    assert.ok(delivered !== undefined, '前置任务应创建成功')
    const waiter = createTask(db, {
      brief: sampleBrief({ title: '下游等确认' }), coordinatorSession: 's-1', dependsOn: [delivered.id], status: 'waiting_dep',
    })
    assert.ok(waiter !== undefined, '下游任务应创建成功')
    assert.equal(dependencyState(db, waiter).ready, false, 'delivered 不该让下游就绪')
    const enqueued: string[] = []
    promoteDependents(db, { enqueue: (id: string) => { enqueued.push(id) } })
    assert.equal(dependencyState(db, waiter).ready, false)
    assert.deepEqual(enqueued.slice(), [], 'delivered 不晋升')
    assert.equal(waiter.status, 'waiting_dep')

    // 前置 done：下游自动晋升 pending 并入队（不占协调者回合）。
    const finished = createTask(db, { brief: sampleBrief({ title: '前置完成' }), coordinatorSession: 's-1', status: 'done' })
    assert.ok(finished !== undefined, '前置任务应创建成功')
    const next = createTask(db, {
      brief: sampleBrief({ title: '下游开始' }), coordinatorSession: 's-1', dependsOn: [finished.id], status: 'waiting_dep',
    })
    assert.ok(next !== undefined, '下游任务应创建成功')
    const promoted = promoteDependents(db, { enqueue: (id: string) => { enqueued.push(id) } })
    assert.deepEqual(promoted.promoted, [next.id])
    const nextRow = getTask(db, next.id)
    assert.ok(nextRow !== undefined, '下游任务应能读回')
    assert.equal(nextRow.status, 'pending')
    assert.deepEqual(enqueued, [next.id])

    // 前置 failed：下游直接失败的，原因写明「前置任务未完成」。
    const broken = createTask(db, { brief: sampleBrief({ title: '前置失败' }), coordinatorSession: 's-1', status: 'failed' })
    assert.ok(broken !== undefined, '前置任务应创建成功')
    const downstream = createTask(db, {
      brief: sampleBrief({ title: '下游连坐' }), coordinatorSession: 's-1', dependsOn: [broken.id], status: 'waiting_dep',
    })
    assert.ok(downstream !== undefined, '下游任务应创建成功')
    const propagated = promoteDependents(db, { enqueue: (id: string) => { enqueued.push(id) } })
    assert.deepEqual(propagated.failed, [downstream.id])
    const failedRow = getTask(db, downstream.id)
    assert.ok(failedRow !== undefined, '失败的下游任务应能读回')
    assert.equal(failedRow.status, 'failed')
    assert.ok(typeof failedRow.error === 'string', '失败任务应带 error')
    assert.match(failedRow.error, /前置任务未完成/)
  } finally {
    db.close()
  }
})

test('归层：任务链属 L1，brief / task_detail 不复述协调者的建链判断', () => {
  assert.deepEqual(layerViolations('L1', policy()), [])
  for (const leaked of ['任务链：B 的输入是 A 的产物', 'dependsOn 不是阻塞等待：先落 waiting_dep']) {
    assert.notDeepEqual(layerViolations('L2', leaked), [], `L2 不该复述：${leaked}`)
    assert.notDeepEqual(layerViolations('L3', leaked), [], `L3 不该复述：${leaked}`)
  }
  const legacyBriefInput = { taskId: 't-1a2b3c4d', taskRef: undefined }
  const brief = renderBrief(legacyBriefInput)
  assert.equal(brief.includes('任务链'), false, 'brief 只指路，不建链')
  const detail = renderTaskDetail(
    { id: 't-1', title: '示例', status: 'running', brief: { title: '示例', goal: '目标', acceptance: ['验收'] } },
    { dependencies: '【前置任务】\n- 任务「上游」已完成：结论' },
  )
  assert.equal(detail.includes('任务链'), false, 'task_detail 只给前置事实，不讲建链规则')
  // 但前置事实本身还在（L3 的职责没被这条规则吃掉）。
  assert.match(detail, /【前置任务】/)
})

test('与既有口径兼容：不轮询 / 能直接回答就不派任务 / 推进循环 / 交付两段式都还在', () => {
  const text = policy()
  assert.match(text, /禁止使用 wait_agent/)
  // 结构重排后 L1 写的是「禁止使用 wait_agent 与阻塞等待」；不 sleep/不轮询的展开在 approval-flow 技能里。
  assert.match(text, /阻塞等待/)
  assert.match(readFileSync(new URL('../../skills/approval-flow/SKILL.md', import.meta.url), 'utf8'), /不 sleep、不轮询、不阻塞等待/)
  assert.match(text, /能直接回答就不派任务/)
  assert.match(text, /## 推进循环/)
  assert.match(text, /不是终态/)
  // 改判据版后，L1 段只剩判据一句（「与既有口径的关系」这条细则随展开版一起下沉到技能文件），
  // 但既有硬规则本身一条没动——这里直接锁硬规则与「不许授权人工等待」的反例。
  assert.match(SKILL, /不推翻「禁止阻塞等待\/不轮询」「能直接回答就不派任务」「推进循环」「交付两段式」/)
  assert.match(SKILL, /建链属于「推进」那一类动作/)
  // 反例：不允许出现「等 A 完成再派 B」这类把自动链走成人工等待的授权句式。
  for (const pattern of [/先等前置任务完成再派/, /等 A 结束后再建 B/, /为等前置可以 sleep/]) {
    assert.doesNotMatch(text, pattern, `policy 出现人工等待口径：${pattern}`)
  }
})

test('chain:"auto" 归同一个任务链段：细则单源、dependsOn 描述不被撑大、无下游不放行写清楚', () => {
  const block = chainSection()
  // 改判据版：chain:"auto" 的展开句不再进 L1（L1 只留判据），它的落点是 task_create.chain 的工具描述
  // 与 orch-task-chain 技能——原来「L1 段要有这一条」的断言改为锁这两处，语义（口径不被拆散/丢失）不变。
  assert.equal(block.includes(TASK_CHAIN_LINES.chainAuto), false, 'L1 段不再摊开 chain:"auto" 的细则')
  assert.ok(SKILL.includes('链式自动放行'), '技能文件要写 chain:"auto" 的自动放行')
  assert.match(SKILL, /没有追问窗口/)
  assert.match(SKILL, /没有下游时照旧停在/)
  const parameters = taskCreateParameters()
  // dependsOn 的描述不多讲一个它不管的开关；chain 自己一句，且同样写清「没有下游不放行」。
  assert.equal(parameters.properties.dependsOn.description, TASK_CHAIN_TOOL_DESC)
  assert.equal(parameters.properties.chain.description, CHAIN_AUTO_TOOL_DESC)
  assert.match(parameters.properties.chain.description, /没有下游时保持/)
  // 0.34.0：chain 放行的 done 进 resume 白名单 → 文案从「不能追问/续跑」改成「不能追问，可 resume」。
  assert.match(parameters.properties.chain.description, /不能追问/)
  assert.match(parameters.properties.chain.description, /resume/)
})

test('文案单源：任务链的规则句只在 src/copy.ts 定义一次', () => {
  const dir = new URL('../../src/', import.meta.url)
  const files: Array<[string, string]> = readdirSync(dir).filter(file => file.endsWith('.js') || file.endsWith('.ts'))
    .map((file): [string, string] => [file, readFileSync(new URL(file, dir), 'utf8')])
  files.push(['index.ts', readFileSync(new URL('../../index.ts', import.meta.url), 'utf8')])
  const filesWith = (marker: string): string[] => files.filter(([, text]) => text.includes(marker)).map(([file]) => file)
  for (const marker of ['依赖完成自动开始', '不要等 A 完成再来建 B', '插件队列自动晋升']) {
    assert.deepEqual(filesWith(marker), ['copy.ts'], `「${marker}」在其它模块又写了一份（应引用 src/copy.ts）`)
  }
})

test('文档同口径：README 依赖节与协作节奏、ARCHITECTURE 依赖节都写了任务链', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  const arch = readFileSync(new URL('../../docs/ARCHITECTURE.md', import.meta.url), 'utf8')
  for (const [name, text] of [['README.md', readme], ['docs/ARCHITECTURE.md', arch]]) {
    assert.match(text, /任务链/, `${name} 没写任务链`)
    assert.match(text, /不占[^，。；\n]{0,6}回合/, `${name} 没写「不占回合」`)
    assert.match(text, /已交付待确认|delivered/, `${name} 没写前置交付不算 done`)
    assert.match(text, /串行/, `${name} 没写同一检出串行`)
  }
  // 协作节奏一节也要提一句（用户看的是「什么时候派、派完要不要等」）。
  const rhythm = readme.slice(readme.indexOf('### 协作节奏'))
  assert.match(rhythm.slice(0, rhythm.indexOf('\n## ')), /任务链/)
  assert.match(arch, /renderTaskChainPolicy/)
})

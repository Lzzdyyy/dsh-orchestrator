// Step 1 安全网（重构前先补网）：schema 是模型看到的契约，**描述文本也是契约**。
//
// 为什么需要它：`test/scenarios/contract-snapshot.test.js` 只锁 `{type, enum, items}`——把 schema 搬到另一个文件时
// 文案被顺手改掉不会红。这里对每个工具的 `parameters` 整个对象记 sha256：改一个字都要显式改这份指纹，
// 也就是一次「我知道我在改契约」的动作，而不是「重构顺带改了提示词」。
//
// 更新方式（只在**有意**改契约时）：跑
//   node -e "import('./src/tools.js').then(async m=>{const{createHash}=await import('node:crypto');for(const t of m.createTools({}))console.log(t.name, createHash('sha256').update(JSON.stringify(t.parameters)).digest('hex'))})"
// 把对应行的指纹替换掉，并在 commit message 里写清「改了哪句文案 → 为什么」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createTools } from '../../src/tools.js'

/** 基线 = feat/expert-role-library @ eb39a31（task_create 26 参数 / 3678 字）；group 必填后 3666 字，
 *  链可靠推进 A 把 `chain` 描述压到 166 后实测 3625 字。
 *  2026-12-05 链可靠推进 A：`chain` 的描述文案从「带标记才自动放行」改成「默认有下游即自动放行、参数仅兼容」
 *  （`src/copy.js` 的 CHAIN_AUTO_TOOL_DESC），因此 task_create 指纹随之更新——只改描述文本，参数名/类型/enum 未动。 */
const FINGERPRINTS = {
  // 2026-12-06 阶段 2（角色预设化）：权限参数面一次性切换——删 readOnly / planFirst / access 三字段，
  // 加两个原子字段 sandbox（write/readonly/full）与 gate（none/plan），worktree / goalRounds 描述里的
  // 互斥措辞跟着换；其余参数名/类型/枚举一字未动。
  task_create: '3c86345077a492d097e04b0f750f75057708e73fde82f1f4bcd7a014d94999e3',
  task_list: '79067e52efd48f4f3af816c9cda860d4ad4d99fe9cbd555683778e739ceb095e',
  task_status: '61ed08508452326ff3b1e42320485b263a24b0320f2603cf880caa9ca8937e17',
  task_detail: '4ff73b6258b82c764a097651abd4595855ff4bb204b9c3d6953d71d487ef1bf3',
  task_message: 'b91652582237ba89fe7797f5bb84bdfc057280407f74a4a0308d8bdbf87c1afe',
  read_workspace: 'fbf0de44533aa898d47a3c79f4f38dcf60dd39f971d2dd201b02a125d5373e13',
  context: '40aed2ffd43344474af797e2dbe3d58cd668322f0960c15286e9625a7ee7420d',
  memory_note: '4d80cddf7f5d202f2396144bc358b36b44d7ba858dd29295a9e7e54d656217d5',
  task_report: '5115c2350e36477276a4f2e30b6c8eec370a628ad497e6417f1e59b88bc9a089',
  // 2026-12-06 计划侧简洁口径：`content` 的描述文案从「目标、步骤、要改的文件、验证方式、风险与待拍板问题」
  //  改成引用 `src/copy.js` 的 `PLAN_CONCISE_RULE`（不逐文件罗列）——只改描述文本，参数名/类型未动。
  plan_save: 'a2e58f2308fda6e109c304bfcf4abfe764f7a9a7b4ca094edb82c9aa0a082252',
  artifact_save: 'c1fff54d3edec71f961b0908b84561cea87f88b679c977b0e019e50905f34931',
  capability_pack: '5a0e7412c544e15d53e2df3218f35ead656a1dc592b402bc149b523ee15dab5c',
  model_routes: '5e9f3a66bbbcb56e99f4c57bbe70582e3ec05cba58d1a84d61feb94339c6c559',
  // 2026-12-05 内置角色 + 目录校验：描述改为「内置六角色 + 自定义角色 / 宿主目录校验 / save·delete 必带 revision」，
  // 并新增 `revision` 参数（整表乐观并发，与面板同一份判据）。
  // 2026-12-06 文案去工程术语：`worker` 描述里的「不钉路由」改成「默认继承 worker」，只改描述文本，参数名/类型未动。
  // 2026-12-06 阶段 2：save 增两个可选枚举参数 sandbox / gate（角色默认），描述同步。
  role_manage: '5062ddc7fba50d60ecc125e1d836f2681c6e10d1927882e580ce7cb4d5248839',
}

const fingerprintOf = parameters => createHash('sha256').update(JSON.stringify(parameters)).digest('hex')
const toolOf = name => createTools({}).find(tool => tool.name === name)

test('schema 指纹：工具名单与顺序不变（增删工具必须显式改这份表）', () => {
  assert.deepEqual(createTools({}).map(tool => tool.name), Object.keys(FINGERPRINTS))
})

for (const [name, expected] of Object.entries(FINGERPRINTS)) {
  test(`schema 指纹：${name}.parameters 逐字不变（含描述文本）`, () => {
    const tool = toolOf(name)
    assert.ok(tool, `工具不存在：${name}`)
    assert.equal(fingerprintOf(tool.parameters), expected,
      `${name}.parameters 的指纹变了：参数名/类型/枚举/描述文本任一被改。`
      + '若这次改动是有意的，按本文件头注释更新指纹并在提交信息里写明原因。')
  })
}

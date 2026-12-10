// schema 的**结构契约**指纹：参数名 / 类型 / 枚举 / items / required / 嵌套形状。
//
// 描述文本不在这里锁：文案只在参数定义层（`src/task/create-args.ts` 等 schema 真源）维护一份，
// 改措辞不该要求同步改测试；对外可观察语义由行为用例覆盖（task_create 的 required 另由
// `test/scenarios/contract-snapshot.test.js` 冻结）。这里只回答「参数面结构有没有被顺手改掉」。
//
// 更新方式（只在**有意**改结构时）：跑
//   node -e "import('./src/tools.ts').then(async m=>{const{createHash}=await import('node:crypto');const strip=v=>Array.isArray(v)?v.map(strip):(v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([k])=>k!=='description').map(([k,x])=>[k,strip(x)])):v);for(const t of m.createTools({}))console.log(t.name+' '+createHash('sha256').update(JSON.stringify(strip(t.parameters))).digest('hex'))})"
// 把对应行的指纹替换掉，并在提交信息里写清改了哪个参数/类型/必填性。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createTools } from '../../src/tools.ts'
import type { ToolDefinition } from '../../src/tool-kit.ts'

/** 各工具 parameters 去掉 description 后的结构指纹（历史结构变更见行内注释）。 */
const FINGERPRINTS = {
  // 2026-12-06 阶段 2：删 readOnly / planFirst / access，加 sandbox / gate 两个原子字段。
  // 2026-12-07：role 从可选改必填（required = group + role）。
  task_create: 'acf4c2edbd2d08b693a7bb6a55eca6fe8473622d8b34ef21452fa2e31cd2c74e',
  task_list: '85b0fe190a7d959783176f9262684dc6701cc7675c6dc1ab526e024b1ba75c37',
  task_status: '427a608a197bff9b09d0028c23088cc2d05fcb4bff0987de12f9d71fec5db70f',
  task_detail: '7ae86fdd9ed9a32e98bf4b0556ea20986db45efd247a539890afb25ac55f6b19',
  task_message: '3010804aab6da44b78eb08c7652f1be8748239289a144b6e101347ed9880d069',
  read_workspace: '6ad76f56daafbe8a77eb9caa4c3845ad35da54e169af11e974724c3ca892b151',
  context: 'ab34d50112382cf1e4c209b0a08a7e716c45f280dbc7bed61944c3dccfda9cf3',
  memory_note: '65e80072544390025c0860ae9c9b5722f839af2df5343d339e2d03b7ac8c07d5',
  task_report: '0f0361018a06c91292ac2d53d9ece0e36f8d8084d4e9c4d9183bcbda17cf9e35',
  plan_save: 'd89171b322393286663a3ebe2a8ed3e7db9af8248abe539375cc3461a670cec4',
  artifact_save: '4c43a16f8575fc41548cf40436b1fb1ecff6b25c303f93db64a21ce3bd49665f',
  capability_pack: '4de3cbd7e5b04283e372e951a3f64b817706c79b5cfbb80f48176d449324404c',
  model_routes: '8b8db4ef13a66ca2b5304aa99c5ed85be09a6f1905b06df7444ceb818a534973',
  // 2026-12-05 新增 revision；2026-12-06 加 sandbox / gate 两个可选枚举。
  role_manage: '63310bba2583d835f357954ab7b6a141d07e5816db3a431e2682541a13411f7c',
}

/** 去掉所有层级的 description，只留结构。 */
const structural = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(item => structural(item))
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key !== 'description')
    .map(([key, item]) => [key, structural(item)]))
}

const fingerprintOf = (parameters: unknown): string => createHash('sha256').update(JSON.stringify(structural(parameters))).digest('hex')
const toolOf = (name: string): ToolDefinition | undefined => createTools({}).find(tool => tool.name === name)

test('schema 指纹：工具名单与顺序不变（增删工具必须显式改这份表）', () => {
  assert.deepEqual(createTools({}).map(tool => tool.name), Object.keys(FINGERPRINTS))
})

for (const [name, expected] of Object.entries(FINGERPRINTS)) {
  test(`schema 指纹：${name}.parameters 结构不变（描述文本不参与）`, () => {
    const tool = toolOf(name)
    assert.ok(tool, `工具不存在：${name}`)
    assert.equal(fingerprintOf(tool.parameters), expected,
      `${name}.parameters 的结构变了：参数名/类型/枚举/items/required/嵌套形状任一被改。`
      + '若这次改动是有意的，按本文件头注释更新指纹并在提交信息里写明原因。')
  })
}

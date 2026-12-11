// `cordis.patch.yml` 的结构护栏：package.json 的 `dsh.bundle.patch` 就是这份文件，
// 它一旦不是合法 YAML，发布/安装 worker 预设时直接解析失败（发布即断），而既有断言全是**子串匹配**，
// 缩进错层不会红。这里用只看结构的极简解析器（不依赖 `yaml`，锁两条硬规则）：
//   1. 同一父节点下的兄弟必须同列（`All mapping items must start at the same column`）；
//   2. 标量 / 序列项不能再带子行（缩进错层的另一半表现）。
// 再做两处 preset-tools 的 config 形状断言（deny / keep 都是字符串数组）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const PATCH_FILE = new URL('../../cordis.patch.yml', import.meta.url)
/** 解析树里的一个节点（结构行；不解释 YAML 类型）。 */
interface YamlRow {
  lineNumber: number
  indent: number
  text: string
  children: YamlRow[]
  parent: YamlRow | undefined
}
/** `key: value` 的拆解结果。 */
interface KeyEntry {
  key: string
  value: string
}
/** `key: value` / `- key: value`；返回 undefined 表示这一行不是映射项（标量 / 序列项）。 */
const keyOf = (text: string): KeyEntry | undefined => {
  const match = /^(?:-\s+)?([A-Za-z0-9_.@$/-]+):(?:\s+(.*))?$/.exec(text)
  return match === null ? undefined : { key: match[1], value: (match[2] ?? '').trim() }
}
/** 块的开头：`key:`（值留空）、单独一个 `-`，或序列项 `- key: value`（它的块映射在下一层继续）。 */
const blockOpener = (text: string): boolean => text === '-' || text.endsWith(':') || text.startsWith('- ')
/** 序列项 / 标量的字面值（去掉列表前缀与键名）。 */
const scalarOf = (node: YamlRow): string => {
  if (node.text.startsWith('- ')) return node.text.slice(2).trim()
  return keyOf(node.text)?.value ?? node.text
}
/** 按缩进解析整份文件的**结构**（不解释类型），返回根节点。 */
function parseYamlStructure(source: string, label = 'cordis.patch.yml'): YamlRow {
  const rows: YamlRow[] = []
  source.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) return
    const indentText = raw.slice(0, raw.length - raw.trimStart().length)
    if (indentText.includes('\t')) throw new Error(`${label}:${index + 1} 缩进里有 Tab（YAML 不允许用 Tab 缩进）`)
    rows.push({ lineNumber: index + 1, indent: indentText.length, text: raw.trim(), children: [], parent: undefined })
  })
  const root: YamlRow = { lineNumber: 0, indent: -1, text: '', children: [], parent: undefined }
  const stack: YamlRow[] = [root]
  for (const row of rows) {
    while (stack.length > 1 && row.indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent !== root && !blockOpener(parent.text)) {
      throw new Error(`${label}:${row.lineNumber} 上一行「${parent.text}」（第 ${parent.lineNumber} 行）是标量/序列项，`
        + '不能再带子行（缩进错层）')
    }
    const sibling: YamlRow | undefined = parent.children[0]
    if (sibling !== undefined && sibling.indent !== row.indent) {
      throw new Error(`${label}:${row.lineNumber} 同一层的键必须同列（All mapping items must start at the same column）：`
        + `本行 ${row.indent} 空格，第 ${sibling.lineNumber} 行是 ${sibling.indent} 空格`)
    }
    // 同一层还有另一种硬规则：兄弟要么都是序列项（`- `），要么都是映射键——混着写就是错层。
    if (sibling !== undefined && sibling.text.startsWith('- ') !== row.text.startsWith('- ')) {
      throw new Error(`${label}:${row.lineNumber} 同一层不能混着写序列项与映射键（第 ${sibling.lineNumber} 行是`
        + `「${sibling.text}」）：YAML 的块序列与块映射是两种节点`)
    }
    row.parent = parent
    parent.children.push(row)
    stack.push(row)
  }
  return root
}
/** 深度优先找节点。 */
function findAll(node: YamlRow, predicate: (node: YamlRow) => boolean): YamlRow[] {
  const hits: YamlRow[] = []
  for (const child of node.children) {
    if (predicate(child)) hits.push(child)
    hits.push(...findAll(child, predicate))
  }
  return hits
}
/** 取某个键的子节点（`config:`、`deny:` …）。 */
const childOf = (node: YamlRow, key: string): YamlRow | undefined => node.children.find(item => keyOf(item.text)?.key === key)
/** 取 `key:` 下的字符串数组（`- a` / `- b`）。 */
function listOf(node: YamlRow, key: string): string[] {
  const entry = childOf(node, key)
  if (entry === undefined) throw new Error(`第 ${node.lineNumber} 行的节点缺少 ${key}: 列表`)
  const values = entry.children.map(scalarOf)
  for (const value of values) {
    if (value === '' || value.includes(':')) throw new Error(`${key}: 里不是纯字符串项：${JSON.stringify(value)}`)
  }
  return values
}
const presetRows = (): YamlRow[] => findAll(
  parseYamlStructure(readFileSync(PATCH_FILE, 'utf8')),
  node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'preset-tools',
)

test('cordis.patch.yml 整文件结构可解析（同层键同列、标量不带子行）', () => {
  const tree = parseYamlStructure(readFileSync(PATCH_FILE, 'utf8'))
  assert.ok(tree.children.length > 0, '整份文件必须解析出顶层节点（不能是空的）')
  // 两处 preset-tools 行都要在树里出现（解析成功 = 它们所在的层级没有错乱）。
  const rows = presetRows()
  assert.equal(rows.length, 2, '协调者与 worker 各有一条 preset-tools 行')
})

test('两处 preset-tools 的 config 形状：deny / keep 都是字符串数组', () => {
  const rows = presetRows()
  for (const row of rows) {
    const config = childOf(row, 'config')
    assert.ok(config !== undefined, `${row.lineNumber} 行的 preset-tools 缺 config`)
    assert.ok(listOf(config, 'deny').length > 0, `${row.lineNumber} 行的 config.deny 不能为空`)
    assert.ok(listOf(config, 'keep').length > 0, `${row.lineNumber} 行的 config.keep 不能为空`)
  }
  // worker（子会话）那条：三个协调者专属工具被点名遮挡，四个只读/记忆工具 keep 住。
  const worker = rows.at(-1)
  assert.ok(worker !== undefined, '两侧 preset-tools 里必须有 worker 那条')
  const workerConfig = childOf(worker, 'config')
  assert.ok(workerConfig !== undefined, `${worker.lineNumber} 行的 preset-tools 缺 config`)
  assert.deepEqual(listOf(workerConfig, 'deny'), ['capability_pack', 'model_routes', 'role_manage'])
  assert.deepEqual(listOf(workerConfig, 'keep'), ['context', 'task_detail', 'task_report', 'memory_note'])
})

test('解析器能抓住阻断 1 的两种错层形态（否则这条护栏等于没写）', () => {
  // ① 同层键错列（0982678 的原样形态：`deny:` 比 `name:` / `config:` 少两格）。
  const sameColumn = [
    '- insert:', '    - id: preset-tools', "      name: '@wjj865-code/dsh-orchestrator/preset-tools'",
    '      config:', '    deny:', '      - capability_pack', '        keep:', '          - context',
  ].join('\n')
  assert.throws(() => parseYamlStructure(sameColumn), /同一层的键必须同列|不能混着写/)
  // ② 标量带子行：`config:` 值留空才对，写成 `config: {}` 之后再缩进就是错层。
  const scalarChildren = ['- insert:', '    - id: x', '      config: {}', '        deny:', '          - role_manage'].join('\n')
  assert.throws(() => parseYamlStructure(scalarChildren), /不能再带子行/)
})

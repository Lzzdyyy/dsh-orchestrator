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
/** 块的开头：`key:`（值留空）、`key: &anchor`、单独一个 `-`，或序列项 `- key: value`。 */
const blockOpener = (text: string): boolean =>
  text === '-' || text.endsWith(':') || text.startsWith('- ') || /^[^:]+:\s*&[A-Za-z0-9_-]+$/.test(text)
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
/** 沿着 parent 链回到文档根（用于解析 YAML 锚点）。 */
function rootOf(node: YamlRow): YamlRow {
  let current: YamlRow = node
  while (current.parent !== undefined) current = current.parent
  return current
}
/** `*alias` → 同一文档里 `&alias` 所在节点的子项（YAML 锚点复用）。 */
function anchoredChildren(node: YamlRow, name: string): string[] {
  const hits = findAll(rootOf(node), item => keyOf(item.text)?.value === `&${name}`)
  const anchor = hits[0]
  if (anchor === undefined) throw new Error(`第 ${node.lineNumber} 行引用了未定义的锚点 &${name}`)
  return anchor.children.map(scalarOf)
}
/** 取 `key:` 下的字符串数组（`- a` / `- b`，也可以是 `*alias`）。 */
function listOf(node: YamlRow, key: string): string[] {
  const entry = childOf(node, key)
  if (entry === undefined) throw new Error(`第 ${node.lineNumber} 行的节点缺少 ${key}: 列表`)
  const alias = /^\*([A-Za-z0-9_-]+)$/.exec(keyOf(entry.text)?.value ?? '')
  const values = alias !== null ? anchoredChildren(entry, alias[1] as string) : entry.children.map(scalarOf)
  for (const value of values) {
    if (value === '' || value.includes(':')) throw new Error(`${key}: 里不是纯字符串项：${JSON.stringify(value)}`)
  }
  return values
}
const rowsWhereId = (id: string): YamlRow[] => findAll(
  parseYamlStructure(readFileSync(PATCH_FILE, 'utf8')),
  node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === id,
)

test('cordis.patch.yml 整文件结构可解析（同层键同列、标量不带子行）', () => {
  const tree = parseYamlStructure(readFileSync(PATCH_FILE, 'utf8'))
  assert.ok(tree.children.length > 0, '整份文件必须解析出顶层节点（不能是空的）')
  // 五个角色预设各一条 preset-tools（四个只读角色 + 助理）；执行者不收窄工具面。
  assert.equal(rowsWhereId('preset-tools').length, 5, '助理与四个只读角色各一条 preset-tools 行')
})

test('v1 bundle 拓扑：cordis:group 收口 6 个静态 preset 与内核', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  const tree = parseYamlStructure(source)
  const groups = findAll(tree, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'dsh-orchestrator-bundle')
  assert.equal(groups.length, 1, '必须有一个 dsh-orchestrator-bundle 组')
  const group = groups[0]
  assert.ok(group !== undefined)
  // 组内直接子节点（config 下的 - id: 行）包含 1 个内核 + 1 个 worktree 服务 + 6 个 preset。
  const config = childOf(group, 'config')
  assert.ok(config !== undefined)
  const ids = config.children.flatMap(row => findOwnId(row))
  for (const expected of ['orchestrator', 'orch-cabin', 'orch-worktree-service', 'orch-assistant-preset', 'orch-coordinator-preset', 'orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset']) {
    assert.ok(ids.includes(expected), `bundle 组缺少 ${expected}`)
  }
  // worktree 是根服务：宿主的 forge 等 bundle 已经注册时，本行必须跳过，否则重复注册会让
  // 整行激活失败并触发插件管理器回滚（1.0.0-rc.1 的 desktop 安装失败形态）。
  const worktreeRows = rowsWhereId('orch-worktree-service')
  assert.equal(worktreeRows.length, 1, '必须只有一行 orch-worktree-service')
  const worktreeGuard = childOf(worktreeRows[0] as YamlRow, 'disabled')
  assert.ok(worktreeGuard !== undefined, 'orch-worktree-service 必须带 disabled 守卫')
  assert.match(worktreeGuard.text, /ctx\.loader\.entries\(\)/)
  assert.match(worktreeGuard.text, /@deepseek-ai\/dsh-experimental-worktree/)
  for (const preset of ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
    assert.ok(source.includes(`id: ${preset}`), `缺少静态 preset id：${preset}`)
  }
  // agent-team 默认启用，team_task_* 才对新会话暴露。
  const agentTeam = findAll(tree, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'agent-team')
  assert.equal(agentTeam.length, 1, '必须有一行 agent-team 覆盖')
  const teamConfig = childOf(agentTeam[0] as YamlRow, 'config')
  assert.ok(teamConfig !== undefined)
  const defaultEnabled = childOf(teamConfig, 'defaultEnabled')
  assert.ok(defaultEnabled !== undefined && defaultEnabled.text.endsWith('true'), 'agent-team.defaultEnabled 必须为 true')
})

/** 一个节点自身行的 id（`- id: x`）或它唯一子节点里的 id。 */
function findOwnId(node: YamlRow): string[] {
  const own = keyOf(node.text)
  if (own?.key === 'id' && own.value !== '') return [own.value]
  return node.children.flatMap(findOwnId)
}

test('助理预设挂助理工具并兜底遮掉写/Shell', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  assert.ok(source.includes("name: '@wjj865-code/dsh-orchestrator/assistant'"), '助理预设缺少 assistant 模块')
  const assistant = rowsWhereId('orch-assistant-preset')[0]
  assert.ok(assistant !== undefined, '缺少 orch-assistant-preset')
  const config = childOf(assistant, 'config')
  assert.ok(config !== undefined)
  const plugins = childOf(config, 'plugins')
  assert.ok(plugins !== undefined)
  const presetTools = findAll(plugins, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'preset-tools')[0]
  assert.ok(presetTools !== undefined, '助理预设缺少 preset-tools')
  const toolConfig = childOf(presetTools, 'config')
  assert.ok(toolConfig !== undefined)
  const deny = listOf(toolConfig, 'deny')
  for (const tool of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'orch_mode', 'team_task_create']) {
    assert.ok(deny.includes(tool), `助理预设必须遮掉 ${tool}`)
  }
  for (const tool of ['terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'exec_command', 'write_stdin', 'cua_run_code']) {
    assert.ok(deny.includes(tool), `助理预设必须遮掉 ${tool}`)
  }
})

test('指挥舱模块在 bundle 组内挂载', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  assert.ok(source.includes("name: '@wjj865-code/dsh-orchestrator/cabin'"), '缺少指挥舱模块挂载')
  assert.equal(rowsWhereId('orch-cabin').length, 1, '必须只有一行 orch-cabin')
})

test('协调者预设挂官方 session_send_message（完成回报）', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  assert.ok(source.includes("name: '@deepseek-ai/dsh-tool-session-control'"), '协调者缺少 tool-session-control')
})

test('preset-tools 的 config 形状：deny 是非空字符串数组，五个预设都不暴露 wait_agent', () => {
  const rows = rowsWhereId('preset-tools')
  for (const row of rows) {
    const config = childOf(row, 'config')
    assert.ok(config !== undefined, `${row.lineNumber} 行的 preset-tools 缺 config`)
    const deny = listOf(config, 'deny')
    assert.ok(deny.length > 0, `${row.lineNumber} 行的 config.deny 不能为空`)
    assert.ok(deny.includes('wait_agent'), `${row.lineNumber} 行必须遮掉 wait_agent（等待结果卡片的来源）`)
    for (const tool of ['terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'exec_command', 'write_stdin', 'cua_run_code']) {
      assert.ok(deny.includes(tool), `${row.lineNumber} 行必须遮掉终端类工具 ${tool}`)
    }
  }
})

test('只读角色的名称级边界：四个预设共用一份 deny 名单，写与 Shell 只在这里声明', () => {
  const denyOf = (preset: string): string[] => {
    const row = rowsWhereId(preset)[0]
    assert.ok(row !== undefined, `缺少 ${preset}`)
    const plugins = childOf(childOf(row, 'config') as YamlRow, 'plugins')
    assert.ok(plugins !== undefined, `${preset} 缺 plugins`)
    const presetTools = findAll(plugins, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'preset-tools')[0]
    assert.ok(presetTools !== undefined, `${preset} 缺 preset-tools`)
    return listOf(childOf(presetTools, 'config') as YamlRow, 'deny')
  }
  const coordinator = denyOf('orch-coordinator-preset')
  const expected = [
    'write', 'edit', 'apply_patch', 'applyPatch', 'multiedit', 'bash', 'pwsh',
    'exec_command', 'write_stdin', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list',
    'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'cua_run_code',
    'wait_agent', 'working_directory', 'plugin_manager',
  ]
  for (const tool of expected) {
    assert.ok(coordinator.includes(tool), `只读 deny 名单必须包含 ${tool}`)
  }
  assert.deepEqual(denyOf('orch-explorer-preset'), coordinator, '探索者与协调者必须逐字同名单')
  assert.deepEqual(denyOf('orch-planner-preset'), coordinator, '计划者与协调者必须逐字同名单')
  // 验收者自己挂载 bash / pwsh，deny 只遮继承来的同名工具，不能遮掉自己挂的。
  assert.deepEqual(denyOf('orch-verifier-preset'), coordinator.filter(tool => tool !== 'bash' && tool !== 'pwsh'))
  // 运行期 tools.guard 不再重复名称级边界。
  const guards = readFileSync(new URL('../../src/guards.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(guards, /COORDINATOR_PRESET\) \{/, 'guard 不应再有协调者分支')
  assert.doesNotMatch(guards, /独立验收者禁止修改文件/, 'guard 不应再有验收者写工具分支')
})

test('协调者 persona 带技能路由：官方技能目录不会自动加载正文', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  const persona = source.split(/\r?\n/).find(line => line.includes('你是编排协调者'))
  assert.ok(persona !== undefined, '缺少协调者 persona 行')
  for (const skill of ['orch-plan', 'orch-execute', 'orch-verify']) {
    assert.ok(persona.includes(skill), `协调者 persona 缺少 ${skill} 路由`)
  }
  assert.match(persona, /skill 工具/)
})

test('dsh-auto-memory 插入行：已有实例或模块不可解析时跳过（缺失不致命）', () => {
  const rows = rowsWhereId('orch-auto-memory')
  assert.equal(rows.length, 1, '必须且只有一行 orch-auto-memory')
  const row = rows[0] as YamlRow
  const nameRow = childOf(row, 'name')
  assert.ok(nameRow !== undefined, 'orch-auto-memory 缺少 name')
  assert.equal(nameRow.text, 'name: dsh-auto-memory')
  const guard = childOf(row, 'disabled')
  assert.ok(guard !== undefined, 'orch-auto-memory 必须带 disabled 守卫')
  // 守卫必须是 !!js 表达式：宿主的静态检查把带表达式的行判为 conditional，模块缺失只降级不致命。
  assert.ok(guard.text.startsWith("disabled: !!js '"), `守卫必须是 !!js 单引号表达式：${guard.text}`)
  // 条件 A：已有其他实例（排除自身 id）时不重复注册。
  assert.match(guard.text, /ctx\.loader\.entries\(\)/)
  assert.match(guard.text, /entry\.options\.name === ''dsh-auto-memory''/)
  assert.match(guard.text, /entry\.options\.id !== ''orch-auto-memory''/)
  // 条件 B：模块不可解析时禁用该行。
  assert.match(guard.text, /createRequire\(baseUrl\)\.resolve\(''dsh-auto-memory''\)/)
  assert.match(row.text, /- id: orch-auto-memory/)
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

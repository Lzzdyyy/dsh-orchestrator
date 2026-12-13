#!/usr/bin/env node
// 真机集成回归探针（DSH 0.2.2-rc.5）：
//   1. npm pack 当前工作树成 tarball（验证真实安装闭包，非 link:）
//   2. 在隔离的 DSH_HOME（位于用户目录外挂临时根，避开 os.tmpdir() 默认可写白名单）下执行：
//        dsh plugin add <packed-tgz>
//   3. 挂探针插件拉起真实 `dsh web`，检查：
//      - cordis:group 原子挂载：6 个静态 Preset（orch-assistant / orch-coordinator / orch-explorer / orch-planner / orch-executor / orch-verifier）全部就绪
//      - orch-assistant 工具面：assistant_list_workspaces / assistant_create_coordinator，零写工具、零 Shell
//      - 四个只读预设（协调者/探索者/计划者/验收者）都不暴露终端类与外发/插件管理类工具（preset-tools deny 的真机效果；
//        探针在根作用域注册 plugin_manager / terminal_send 两个夹具工具，执行者可见、只读角色不可见）
//      - orch-coordinator 工具面：无 write/edit/apply_patch/bash/pwsh 与 wait_agent，含 subagent（agent_preset enum 精确匹配 4 个子角色）、
//        list_agents / send_message / interrupt_agent、官方 team_task_*（defaultEnabled 生效）、session_send_message（完成回报）
//      - orch-coordinator customSkillDirs 发现 skills/coordinator（orch-plan / orch-execute / orch-verify / grill-me）与 skills/planner（plan-protocol）
//      - 自动记忆：loader 里只有 orch-auto-memory 一行 dsh-auto-memory；协调者具备 memory_search/read/write/list/delete/prune
//      - orch-explorer 工具面：零写工具、零 Shell
//      - orch-planner 工具面：零写工具、零 Shell，含只读文件族与 skills/planner
//      - orch-executor 工具面：含 write/edit + worktree 工具（0.3.0+ enter_worktree / 0.2.x create_worktree）
//        + skills/worker（karpathy-guidelines / refactor）
//      - orch-verifier 工具面：零 write/edit/apply_patch，保留只读与 shell
//      - 同仓库根下：orch-executor 真机 write + 进入/创建 worktree + 在新 worktree 内落盘全部成功
//   4. 执行 `dsh plugin remove @wjj865-code/dsh-orchestrator` 验证单次卸净，清理全部临时目录。
//
// 用法：node scripts/probe-dsh-bundle.mjs [--keep-temp] [--skip-build]

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const ARGS = new Set(process.argv.slice(2))
const KEEP_TEMP = ARGS.has('--keep-temp')
const SKIP_BUILD = ARGS.has('--skip-build')

const DSH_BIN = process.env.DSH_CLI_PATH
  ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    : 'dsh')

function resolveDshLaunch(args, env) {
  if (process.platform === 'win32' && /\.cmd$/i.test(DSH_BIN)) {
    const binDir = dirname(DSH_BIN)
    const exe = resolve(binDir, '..', '..', '..', '..', 'DeepSeek Harness.exe')
    const cli = resolve(binDir, '..', '..', '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    if (existsSync(exe)) {
      return {
        cmd: exe,
        args: ['--expose-internals', cli, ...args],
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      }
    }
  }
  return { cmd: DSH_BIN, args, env }
}

function fail(message) {
  console.error(`[probe-dsh-bundle] FAIL: ${message}`)
  process.exit(1)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    ...opts,
  })
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  }
}

function runDsh(args, env) {
  const launch = resolveDshLaunch(args, env)
  return runCmd(launch.cmd, launch.args, { env: launch.env })
}

function log(msg) {
  process.stderr.write(`${msg}\n`)
}

if (!existsSync(DSH_BIN) && DSH_BIN !== 'dsh') {
  fail(`未找到本地 DSH CLI：${DSH_BIN}（可通过环境变量 DSH_CLI_PATH 指定）`)
}

// 1. 构建服务端产物并打包 tarball
if (!SKIP_BUILD) {
  log('[probe-dsh-bundle] 1/5 构建产物 (pnpm run build:server)...')
  const buildRes = runCmd('pnpm', ['run', 'build:server'], { cwd: REPO_ROOT, shell: process.platform === 'win32' })
  if (buildRes.status !== 0) {
    fail(`build:server 失败:\n${buildRes.stdout}\n${buildRes.stderr}`)
  }
}

// 临时目录建在 %USERPROFILE% 下（避开 os.tmpdir() 被 DSH 沙箱默认放行导致假阴性）
const workRoot = mkdtempSync(join(homedir(), '.dsh-bundle-probe-'))
log(`[probe-dsh-bundle] 临时目录：${workRoot}`)
const dshHome = join(workRoot, 'dsh-home')
const tarballDir = join(workRoot, 'tarball')
const targetRepo = join(workRoot, 'target-repo')
const probeDir = join(workRoot, 'probe-plugin')
const resultFile = join(workRoot, 'probe-result.json')

function cleanup() {
  if (KEEP_TEMP) {
    log(`[probe-dsh-bundle] --keep-temp 保留临时目录：${workRoot}`)
    return
  }
  try {
    rmSync(workRoot, { recursive: true, force: true })
  } catch (err) {
    console.warn(`[probe-dsh-bundle] 清理临时目录失败 (${workRoot}): ${err.message}`)
  }
}

try {
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(tarballDir, { recursive: true })
  mkdirSync(targetRepo, { recursive: true })
  mkdirSync(probeDir, { recursive: true })

  // 初始化隔离的 git 目标仓库（默认分支 main）
  execFileSync('git', ['init', '-b', 'main'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'probe@example.com'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Probe'], { cwd: targetRepo, stdio: 'pipe' })
  writeFileSync(join(targetRepo, 'README.md'), '# target-repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetRepo, stdio: 'pipe' })

  log('[probe-dsh-bundle] 2/5 打包 tarball 并执行单次 dsh plugin add...')
  const packRes = runCmd('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tarballDir], {
    cwd: REPO_ROOT,
    shell: process.platform === 'win32',
  })
  assert(packRes.status === 0, `npm pack 失败: ${packRes.stderr}`)
  const packedMeta = JSON.parse(packRes.stdout)
  assert(Array.isArray(packedMeta) && packedMeta.length === 1, 'npm pack --json 应产出一个 tarball')
  const tgzPath = join(tarballDir, packedMeta[0].filename)
  assert(existsSync(tgzPath), `tarball 不存在: ${tgzPath}`)

  const env = { ...process.env, DSH_HOME: dshHome }
  const addRes = runDsh(['plugin', '--profile', 'web', 'add', tgzPath], env)
  if (addRes.status !== 0) {
    fail(`dsh plugin add 失败 (exit=${addRes.status}):\nSTDOUT:\n${addRes.stdout}\nSTDERR:\n${addRes.stderr}`)
  }
  log('[probe-dsh-bundle]     dsh plugin add 成功')

  // 3. 写入运行时探针插件与 --patch 覆盖文件
  const probeJsPath = join(probeDir, 'index.mjs')
  const probePatchPath = join(probeDir, 'probe.patch.yml')
  writeFileSync(probeJsPath, `
import { existsSync, writeFileSync } from 'node:fs'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'dsh-bundle-probe-runner'
export const inject = ['agentPresets', 'sessionController', 'tools', 'workingDirectory', 'workspaceRegistry']

export function apply(ctx) {
  const progressFile = ${JSON.stringify(join(workRoot, 'progress.log'))}
  const step = (m) => {
    try { appendFileSync(progressFile, new Date().toISOString() + ' ' + m + '\\n') } catch {}
    process.stderr.write('[probe-plugin] ' + m + '\\n')
  }
  step('apply entered')
  // 夹具：冒充第三方插件，在根作用域注册只读角色 deny 名单里的两个名字。
  // 控制组是执行者（不收窄工具面）：它必须能看到，否则夹具没落到全局层，后面「只读角色看不到」的断言就没有意义。
  const FIXTURE_GLOBAL_TOOLS = ['plugin_manager', 'terminal_send']
  let fixtureError = null
  for (const name of FIXTURE_GLOBAL_TOOLS) {
    try {
      ctx.tools.register({
        name,
        description: 'probe fixture (fake global tool)',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }] },
        execute: async () => 'probe fixture',
      })
    } catch (err) {
      fixtureError = 'fixture register failed: ' + (err?.message ?? String(err))
    }
  }
  const resultFile = ${JSON.stringify(resultFile)}
  const targetRepo = ${JSON.stringify(targetRepo)}

  const run = async () => {
    const report = { ok: false, errors: [], presets: [], checks: {} }
    if (fixtureError !== null) report.errors.push(fixtureError)
    try {
      // A. 检查 6 个静态 Preset 是否由 cordis:group 原子挂载
      step('A: listing presets')
      const rawPresets = await ctx.agentPresets.list()
      const presetIds = rawPresets.map(p => p.id)
      report.presets = presetIds
      for (const expected of ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
        if (!presetIds.includes(expected)) {
          report.errors.push('missing preset: ' + expected)
        }
      }
      const TERMINAL_TOOLS = ['terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'exec_command', 'write_stdin', 'cua_run_code']
      // 只读角色靠 preset-tools deny 遮掉的根作用域工具：终端类 + 插件管理类。
      const OUTBOUND_TOOLS = ['plugin_manager']
      const leakedReadOnlyTools = toolNames => [...TERMINAL_TOOLS, ...OUTBOUND_TOOLS].filter(name => toolNames.includes(name))
      const cabin = await (async () => {
        for (let i = 0; i < 50; i += 1) {
          const found = (ctx.workspaceRegistry.list() || []).find(workspace => workspace.title === '指挥舱')
          if (found !== undefined) return found
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        return undefined
      })()
      report.checks.cabin = { found: cabin !== undefined, path: cabin && cabin.path, exists: cabin !== undefined && existsSync(cabin.path) }
      if (cabin === undefined) report.errors.push('missing cabin workspace')
      else if (!existsSync(cabin.path)) report.errors.push('cabin workspace path missing: ' + cabin.path)

      const inspectPreset = async (presetId) => {
        step('inspectPreset: ' + presetId)
        const created = await ctx.sessionController.create({ cwd: targetRepo, agentPreset: presetId })
        const sessionId = created?.id ?? created?.sessionId ?? created?.session?.id
        const resolved = await ctx.sessionController.resolveAgent(sessionId)
        if (resolved?.error !== undefined) throw new Error('resolveAgent failed: ' + JSON.stringify(resolved.error))
        const agent = resolved?.agent ?? resolved
        const liveAgent = ctx.get('agents')?.get(agent.id) === agent
        const ac = new AbortController()
        // 用 definitions / getAll（可见定义，不求值 when 条件）：isolated profile 里 web_search 等条件工具的
        // 可用性求值会抛 ToolActivationError，但这不影响工具面本身的断言。
        // DSH 0.3.0 移除了 definitions(agent)，改用 getAll(agent)；两者都按 agent scope 取可见工具。
        const toolList = typeof ctx.tools.definitions === 'function'
          ? ctx.tools.definitions(agent)
          : ctx.tools.getAll(agent)
        const toolNames = toolList.map(t => t.name).sort()
        const subagentTool = toolList.find(t => t.name === 'subagent')
        const skillsSvc = ctx.get('skills')
        const skillNames = skillsSvc && typeof skillsSvc.list === 'function'
          ? (await skillsSvc.list({ scope: agent, cwd: targetRepo, signal: ac.signal })).map(s => s.name).sort()
          : []
        const agentTeams = ctx.get('agentTeams')
        let teamEnabled = null
        try {
          teamEnabled = agentTeams && typeof agentTeams.isEnabled === 'function' ? agentTeams.isEnabled(agent) : null
        } catch (err) {
          teamEnabled = 'error: ' + (err?.message ?? String(err))
        }
        step('inspectPreset done: ' + presetId + ' tools=' + toolNames.length + ' team=' + teamEnabled)
        return { sessionId, agent, liveAgent, toolNames, subagentTool, skillNames, teamEnabled }
      }

      // 不传 toolSet：只放行无条件注册的工具（write 与 worktree 工具都是预设立即注册的）。
      const execOne = async (agent, name, callId, args) => {
        const ac = new AbortController()
        const batch = await ctx.tools.execute({
          agent,
          signal: ac.signal,
          calls: [{ type: 'tool_call', id: callId, name, arguments: args }],
        })
        return batch.results[0]?.result
      }

      // B. 校验 orch-coordinator
      const coord = await inspectPreset('orch-coordinator')
      const coordHasWriteOrShell = coord.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(n)
      )
      const subagentPresetEnum = coord.subagentTool?.parameters?.properties?.agent_preset?.enum ?? []
      const hasTeamTools = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
        .every(t => coord.toolNames.includes(t))
      const hasSubagentControl = ['list_agents', 'send_message', 'interrupt_agent']
        .every(t => coord.toolNames.includes(t))
      const hasWaitAgent = coord.toolNames.includes('wait_agent')
      const hasSessionSendMessage = coord.toolNames.includes('session_send_message')
      const coordTerminalTools = leakedReadOnlyTools(coord.toolNames)
      const coordSkillsExpected = ['orch-plan', 'orch-execute', 'orch-verify', 'grill-me', 'plan-protocol']
      const missingCoordSkills = coordSkillsExpected.filter(s => !coord.skillNames.includes(s))
      const MEMORY_TOOLS = ['memory_search', 'memory_read', 'memory_write', 'memory_list', 'memory_delete', 'memory_prune']
      const missingMemoryTools = MEMORY_TOOLS.filter(name => !coord.toolNames.includes(name))
      const autoMemoryEntries = (() => {
        try {
          const entries = Array.from(ctx.loader.entries())
          return entries.filter(entry => entry?.options?.name === 'dsh-auto-memory').map(entry => entry.options?.id ?? '(no id)')
        } catch (err) {
          return 'error: ' + (err?.message ?? String(err))
        }
      })()
      report.checks.coordinator = {
        liveAgent: coord.liveAgent,
        hasWriteOrShell: coordHasWriteOrShell,
        subagentPresetEnum,
        teamEnabled: coord.teamEnabled,
        hasTeamTools,
        hasSubagentControl,
        hasWaitAgent,
        hasSessionSendMessage,
        terminalTools: coordTerminalTools,
        skillNames: coord.skillNames,
        missingCoordSkills,
        memoryTools: MEMORY_TOOLS.filter(name => coord.toolNames.includes(name)),
        missingMemoryTools,
        toolCount: coord.toolNames.length,
      }
      if (coordHasWriteOrShell) report.errors.push('coordinator exposes write/shell tools')
      if (!hasSessionSendMessage) report.errors.push('coordinator missing session_send_message (completion report)')
      if (JSON.stringify([...subagentPresetEnum].sort()) !== JSON.stringify(['orch-executor', 'orch-explorer', 'orch-planner', 'orch-verifier'])) {
        report.errors.push('unexpected subagent agent_preset enum: ' + JSON.stringify(subagentPresetEnum))
      }
      if (!coord.teamEnabled || !hasTeamTools) {
        report.errors.push('agent-team defaultEnabled or team_task_* tools missing on coordinator')
      }
      if (!hasSubagentControl) {
        report.errors.push('subagent-control tools missing on coordinator: ' + JSON.stringify(coord.toolNames))
      }
      if (hasWaitAgent) {
        report.errors.push('coordinator must not expose wait_agent (blocking wait card)')
      }
      if (coordTerminalTools.length > 0) {
        report.errors.push('coordinator exposes terminal/outbound tools: ' + coordTerminalTools.join(', '))
      }
      if (missingCoordSkills.length > 0) {
        report.errors.push('missing coordinator skills: ' + missingCoordSkills.join(', '))
      }
      report.checks.memory = { autoMemoryEntries, memoryTools: report.checks.coordinator.memoryTools }
      if (!Array.isArray(autoMemoryEntries)) {
        report.errors.push('cannot inspect loader entries for dsh-auto-memory: ' + autoMemoryEntries)
      } else if (autoMemoryEntries.length !== 1) {
        report.errors.push('expected exactly one dsh-auto-memory loader entry, got ' + JSON.stringify(autoMemoryEntries))
      } else if (autoMemoryEntries[0] !== 'orch-auto-memory') {
        report.errors.push('dsh-auto-memory should come from orch-auto-memory, got ' + JSON.stringify(autoMemoryEntries))
      }
      if (missingMemoryTools.length > 0) {
        report.errors.push('coordinator missing memory tools: ' + missingMemoryTools.join(', '))
      }

      // B2. 校验 orch-assistant（助理只建会话，不写不跑命令）
      const assistant = await inspectPreset('orch-assistant')
      const assistantHasWriteOrShell = assistant.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(n)
      )
      const assistantHasTaskTools = assistant.toolNames.some(n =>
        n === 'orch_mode' || n.startsWith('team_task_')
      )
      const assistantTerminalTools = assistant.toolNames.filter(name => TERMINAL_TOOLS.includes(name))
      const hasAssistantTools = ['assistant_list_workspaces', 'assistant_create_coordinator']
        .every(t => assistant.toolNames.includes(t))
      report.checks.assistant = {
        liveAgent: assistant.liveAgent,
        hasAssistantTools,
        hasWriteOrShell: assistantHasWriteOrShell,
        hasTaskTools: assistantHasTaskTools,
        terminalTools: assistantTerminalTools,
        toolNames: assistant.toolNames,
      }
      if (!hasAssistantTools) {
        report.errors.push('assistant tools missing: ' + JSON.stringify(assistant.toolNames))
      }
      if (assistantHasWriteOrShell) report.errors.push('assistant exposes write/shell tools')
      if (assistantHasTaskTools) report.errors.push('assistant exposes task-board/orch_mode tools')
      if (assistantTerminalTools.length > 0) {
        report.errors.push('assistant exposes terminal tools: ' + assistantTerminalTools.join(', '))
      }
      if (cabin !== undefined) {
        step('B3: assistant creates a coordinator in the cabin')
        const createRes = await execOne(assistant.agent, 'assistant_create_coordinator', 'probe-assistant-create', {
          task: 'probe: 仅确认任务已投递，不要改任何文件。',
          workspace_id: cabin.id,
          title: 'probe-assistant',
        })
        const createText = JSON.stringify(createRes)
        report.checks.assistant.create = createRes
        if (createRes?.isError !== false) report.errors.push('assistant create failed: ' + createText)
        if (/throwIfAborted|创建协调者会话失败|投递任务失败|参数非法|工作区不在已登记列表/.test(createText)) {
          report.errors.push('assistant create returned an error text: ' + createText)
        }
        const createdId = (() => {
          try { return JSON.parse(createRes?.value ?? '{}').sessionId } catch { return undefined }
        })()
        const permissionPresets = ctx.get('permissionPresets')
        const sandboxPolicy = ctx.get('sandboxPolicy')
        if (createdId !== undefined && permissionPresets && typeof permissionPresets.current === 'function') {
          const found = await ctx.sessionController.resolveAgent(createdId)
          const session = (found?.agent ?? found)?.session
          const current = session ? permissionPresets.current(session) : undefined
          const sandbox = session && sandboxPolicy ? sandboxPolicy.overrideOf(session) : undefined
          report.checks.assistant.coordinatorPermission = { current, sandbox }
          if (current !== 'danger-full-access') report.errors.push('coordinator permission preset is ' + current + ', expected danger-full-access')
          if (sandbox !== 'danger-full-access') report.errors.push('coordinator sandbox override is ' + sandbox + ', expected danger-full-access')
        } else {
          report.errors.push('cannot verify coordinator permission: ' + createText)
        }
      }

      // C. 校验 orch-explorer（零写零 Shell）
      const explorer = await inspectPreset('orch-explorer')
      const explorerHasWriteOrShell = explorer.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'create_worktree', 'enter_worktree'].includes(n)
      )
      const explorerHasRead = explorer.toolNames.includes('read')
      const explorerLeaked = leakedReadOnlyTools(explorer.toolNames)
      report.checks.explorer = {
        hasRead: explorerHasRead,
        hasWriteOrShell: explorerHasWriteOrShell,
        leaked: explorerLeaked,
        toolNames: explorer.toolNames,
      }
      if (!explorerHasRead || explorerHasWriteOrShell || explorerLeaked.length > 0) {
        report.errors.push('explorer tool surface invalid: ' + JSON.stringify(report.checks.explorer))
      }

      // C2. 校验 orch-planner（只读计划者：零写零 Shell，能加载 skills/planner）
      const planner = await inspectPreset('orch-planner')
      const plannerHasWriteOrShell = planner.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'create_worktree', 'enter_worktree'].includes(n)
      )
      const plannerMissingSkills = ['plan-protocol'].filter(s => !planner.skillNames.includes(s))
      const plannerLeaked = leakedReadOnlyTools(planner.toolNames)
      report.checks.planner = {
        hasRead: planner.toolNames.includes('read'),
        hasWriteOrShell: plannerHasWriteOrShell,
        leaked: plannerLeaked,
        skillNames: planner.skillNames,
        missingSkills: plannerMissingSkills,
        toolNames: planner.toolNames,
      }
      if (!report.checks.planner.hasRead || plannerHasWriteOrShell || plannerLeaked.length > 0) {
        report.errors.push('planner tool surface invalid: ' + JSON.stringify(report.checks.planner))
      }
      if (plannerMissingSkills.length > 0) {
        report.errors.push('missing planner skills: ' + plannerMissingSkills.join(', '))
      }

      // D. 校验 orch-verifier（零文件写工具，保留 read 与 shell）
      const verifier = await inspectPreset('orch-verifier')
      const verifierHasFileWrite = verifier.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'create_worktree', 'enter_worktree'].includes(n)
      )
      const verifierHasShell = verifier.toolNames.includes('bash') || verifier.toolNames.includes('pwsh')
      const verifierLeaked = leakedReadOnlyTools(verifier.toolNames)
      report.checks.verifier = {
        hasRead: verifier.toolNames.includes('read'),
        hasFileWrite: verifierHasFileWrite,
        hasShell: verifierHasShell,
        leaked: verifierLeaked,
      }
      if (!verifier.toolNames.includes('read') || verifierHasFileWrite || !verifierHasShell || verifierLeaked.length > 0) {
        report.errors.push('verifier tool surface invalid: ' + JSON.stringify(report.checks.verifier))
      }

      // E. 校验 orch-executor + 同仓真机 write + 进入/创建 worktree + 在 worktree 中写入
      const executor = await inspectPreset('orch-executor')
      const workerSkillsExpected = ['karpathy-guidelines', 'refactor']
      const missingWorkerSkills = workerSkillsExpected.filter(s => !executor.skillNames.includes(s))
      // 控制组：夹具工具确实在全局层，执行者能看到。只读角色看不到它们才算 deny 生效。
      const executorFixtures = FIXTURE_GLOBAL_TOOLS.filter(name => executor.toolNames.includes(name))
      report.checks.globalFixture = {
        registered: FIXTURE_GLOBAL_TOOLS,
        visibleToExecutor: executorFixtures,
        visibleToReadOnly: {
          coordinator: FIXTURE_GLOBAL_TOOLS.filter(name => coord.toolNames.includes(name)),
          explorer: FIXTURE_GLOBAL_TOOLS.filter(name => explorer.toolNames.includes(name)),
          planner: FIXTURE_GLOBAL_TOOLS.filter(name => planner.toolNames.includes(name)),
          verifier: FIXTURE_GLOBAL_TOOLS.filter(name => verifier.toolNames.includes(name)),
        },
      }
      if (executorFixtures.length !== FIXTURE_GLOBAL_TOOLS.length) {
        report.errors.push('fixture global tools not visible to executor (deny assertions would be vacuous): ' + JSON.stringify(executorFixtures))
      }
      for (const [role, names] of Object.entries(report.checks.globalFixture.visibleToReadOnly)) {
        if (names.length > 0) report.errors.push(role + ' exposes fixture global tools: ' + names.join(', '))
      }
      // 0.3.0 把 create_worktree 改名为 enter_worktree（另加 exit_worktree），两代名字都要认。
      const worktreeTool = executor.toolNames.includes('enter_worktree')
        ? 'enter_worktree'
        : executor.toolNames.includes('create_worktree') ? 'create_worktree' : undefined
      const hasWorktreeTool = worktreeTool !== undefined

      step('E1: direct write')
      const directFile = join(targetRepo, 'PROBE_DIRECT.txt')
      const directWriteRes = await execOne(executor.agent, 'write', 'probe-direct-write', {
        file_path: directFile,
        content: 'hello direct\\n',
      })

      step('E2: ' + worktreeTool)
      const wtRes = await execOne(executor.agent, worktreeTool, 'probe-create-wt', {
        name: 'probe-wt-1',
      })
      const wtDir = ctx.workingDirectory.get(executor.agent.session)
      step('E3: worktree write in ' + wtDir)
      const wtFile = join(wtDir, 'PROBE_WT.txt')
      const wtWriteRes = await execOne(executor.agent, 'write', 'probe-wt-write', {
        file_path: wtFile,
        content: 'hello worktree\\n',
      })

      report.checks.executor = {
        worktreeTool,
        hasWorktreeTool,
        skillNames: executor.skillNames,
        missingWorkerSkills,
        directWriteOk: directWriteRes?.isError === false,
        directFileExists: existsSync(directFile),
        wtCreateOk: wtRes?.isError === false,
        wtDir,
        wtSwitched: typeof wtDir === 'string' && wtDir !== targetRepo && wtDir.includes('worktrees'),
        wtWriteOk: wtWriteRes?.isError === false,
        wtFileExists: existsSync(wtFile),
      }
      if (!hasWorktreeTool) report.errors.push('executor missing worktree tool (enter_worktree / create_worktree)')
      if (missingWorkerSkills.length > 0) report.errors.push('missing worker skills: ' + missingWorkerSkills.join(', '))
      if (directWriteRes?.isError !== false || !existsSync(directFile)) report.errors.push('executor direct write failed: ' + JSON.stringify(directWriteRes))
      if (wtRes?.isError !== false || !report.checks.executor.wtSwitched) report.errors.push('executor ' + worktreeTool + ' failed: ' + JSON.stringify(wtRes))
      if (wtWriteRes?.isError !== false || !existsSync(wtFile)) report.errors.push('executor worktree write failed: ' + JSON.stringify(wtWriteRes))

      // F. v1 Hook 内核真机回归：开启编排模式后，主分支上的 executor 写入必须被 tools.guard 拒绝。
      step('F1: orch_mode start')
      const startRes = await execOne(coord.agent, 'orch_mode', 'probe-mode-start', { action: 'start' })
      const freshExecutor = await inspectPreset('orch-executor')
      const guardFile = join(targetRepo, 'PROBE_GUARD.txt')
      step('F2: executor write on main must be denied')
      const guardRes = await execOne(freshExecutor.agent, 'write', 'probe-guard-write', {
        file_path: guardFile,
        content: 'should not be written\\n',
      })
      const guardText = JSON.stringify(guardRes)
      step('F3: orch_mode cancel')
      const cancelRes = await execOne(coord.agent, 'orch_mode', 'probe-mode-cancel', { action: 'cancel' })
      report.checks.kernel = {
        hasOrchMode: coord.toolNames.includes('orch_mode'),
        startOk: startRes?.isError === false,
        blockedWrite: guardRes?.isError === true,
        blockedText: guardText,
        cancelled: cancelRes?.isError === false,
      }
      if (!report.checks.kernel.hasOrchMode) report.errors.push('kernel orch_mode tool missing')
      if (startRes?.isError !== false) report.errors.push('orch_mode start failed: ' + JSON.stringify(startRes))
      if (guardRes?.isError !== true) report.errors.push('executor write on protected branch was not blocked: ' + guardText)
      if (!/create_worktree|enter_worktree/.test(guardText)) report.errors.push('guard denial missing worktree tool hint: ' + guardText)
      if (cancelRes?.isError !== false) report.errors.push('orch_mode cancel failed: ' + JSON.stringify(cancelRes))
      if (existsSync(guardFile)) report.errors.push('guarded write unexpectedly created a file')

      // G. 端到端：plan → 并行 worktree execute → verifier 真实命令 → deliver 门禁。
      step('G1: e2e orch_mode start + write scope')
      const e2eStart = await execOne(coord.agent, 'orch_mode', 'probe-e2e-start', { action: 'start' })
      const e2eScope = await execOne(coord.agent, 'orch_mode', 'probe-e2e-scope', {
        action: 'scope',
        writeScopes: [{ agentPreset: 'orch-executor', paths: ['.agents/worktrees'] }],
      })
      const makeWorktree = async (agent, name, letter) => {
        step('G2: ' + name + ' ' + worktreeTool)
        const created = await execOne(agent, worktreeTool, 'probe-wt-' + name, { name })
        const dir = ctx.workingDirectory.get(agent.session)
        const artifact = join(dir, 'ARTIFACT.txt')
        const testFile = join(dir, 'e2e.test.mjs')
        const testSource = [
          "import test from 'node:test'",
          "import assert from 'node:assert/strict'",
          "import { readFileSync } from 'node:fs'",
          "test('artifact " + letter + "', () => {",
          "  assert.equal(readFileSync(new URL('./ARTIFACT.txt', import.meta.url), 'utf8').trim(), '" + letter + "')",
          '})',
        ].join('\\n')
        const writeArtifact = await execOne(agent, 'write', 'probe-artifact-' + name, { file_path: artifact, content: letter + '\\n' })
        const writeTest = await execOne(agent, 'write', 'probe-test-' + name, { file_path: testFile, content: testSource })
        return { created, dir, artifact, testFile, writeArtifact, writeTest }
      }
      const wtA = await makeWorktree((await inspectPreset('orch-executor')).agent, 'probe-e2e-a', 'A')
      const wtB = await makeWorktree((await inspectPreset('orch-executor')).agent, 'probe-e2e-b', 'B')

      step('G3: verifier runs node --test in both worktrees')
      const e2eVerifier = await inspectPreset('orch-verifier')
      const shellTool = process.platform === 'win32' ? 'pwsh' : 'bash'
      const asArg = (path) => JSON.stringify(path.replaceAll('\\\\', '/'))
      const verifyCommand = 'node --test --experimental-test-isolation=none '
        + asArg(wtA.testFile) + ' ' + asArg(wtB.testFile)
      const verifyRes = await execOne(e2eVerifier.agent, shellTool, 'probe-e2e-verify', {
        command: verifyCommand,
        description: '验证两个 worktree 的产物',
      })

      step('G4: coordinator complete with fresh evidence')
      const completeRes = await execOne(coord.agent, 'orch_mode', 'probe-e2e-complete', { action: 'complete' })
      const e2eCancel = await execOne(coord.agent, 'orch_mode', 'probe-e2e-cancel', { action: 'cancel' })

      const verifyText = JSON.stringify(verifyRes)
      report.checks.e2e = {
        scopeOk: e2eScope?.isError === false,
        wtCreated: wtA.created?.isError === false && wtB.created?.isError === false,
        writesOk: [wtA.writeArtifact, wtA.writeTest, wtB.writeArtifact, wtB.writeTest].every(result => result?.isError === false),
        worktreeDirs: [wtA.dir, wtB.dir],
        verifyCommand,
        verifyOk: verifyRes?.isError === false && !verifyText.includes('not ok') && verifyText.includes('# fail 0'),
        verifyText: verifyText.slice(0, 600),
        completeOk: completeRes?.isError === false && JSON.stringify(completeRes).includes('结单通过'),
        completeText: JSON.stringify(completeRes).slice(0, 600),
        cancelled: e2eCancel?.isError === false,
      }
      if (e2eStart?.isError !== false) report.errors.push('e2e orch_mode start failed: ' + JSON.stringify(e2eStart))
      if (e2eScope?.isError !== false) report.errors.push('e2e scope registration failed: ' + JSON.stringify(e2eScope))
      if (!report.checks.e2e.wtCreated) report.errors.push('e2e worktree create failed')
      if (!report.checks.e2e.writesOk) report.errors.push('e2e worktree writes failed: ' + JSON.stringify(report.checks.e2e))
      if (!report.checks.e2e.verifyOk) report.errors.push('e2e verifier command failed: ' + report.checks.e2e.verifyText)
      if (!report.checks.e2e.completeOk) report.errors.push('e2e complete blocked: ' + report.checks.e2e.completeText)
      if (!report.checks.e2e.cancelled) report.errors.push('e2e orch_mode cancel failed')

      report.ok = report.errors.length === 0
      step('done ok=' + report.ok)
    } catch (err) {
      report.errors.push(String(err?.stack ?? err))
    } finally {
      writeFileSync(resultFile, JSON.stringify(report, null, 2), 'utf8')
      setTimeout(() => process.exit(report.ok ? 0 : 2), 200)
    }
  }

  setTimeout(() => { void run() }, 500)
}
`, 'utf8')

  writeFileSync(probePatchPath, `- insert:\n    - id: dsh-bundle-probe-runner\n      name: ${JSON.stringify(pathToFileURL(probeJsPath).href)}\n`, 'utf8')

  log('[probe-dsh-bundle] 3/5 启动真实 dsh web 运行探针断言...')
  const webLaunch = resolveDshLaunch(['web', '--patch', probePatchPath, '--port', '0', '--no-open'], env)
  const webChild = spawn(webLaunch.cmd, webLaunch.args, {
    env: webLaunch.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdout = ''
  let stderr = ''
  webChild.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
  webChild.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })

  // 实时把 progress.log 的增量打到控制台，挂住时能立刻看到卡在哪一步。
  let printedProgress = 0
  const progressPath = join(workRoot, 'progress.log')
  const progressTimer = setInterval(() => {
    try {
      const text = readFileSync(progressPath, 'utf8')
      if (text.length > printedProgress) {
        process.stderr.write(text.slice(printedProgress))
        printedProgress = text.length
      }
    } catch { /* not created yet */ }
  }, 1000)

  const exitCode = await new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && webChild.pid) {
          spawnSync('taskkill', ['/pid', String(webChild.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          webChild.kill('SIGKILL')
        }
      } catch { /* ignore */ }
      resolveExit('TIMEOUT')
    }, 180_000)
    webChild.on('exit', (code) => {
      clearTimeout(timer)
      resolveExit(code)
    })
  })
  clearInterval(progressTimer)

  if (exitCode === 'TIMEOUT') {
    let progress = ''
    try { progress = readFileSync(join(workRoot, 'progress.log'), 'utf8') } catch { /* ignore */ }
    fail(`dsh web 探针超时 (120s)\nprogress.log:\n${progress}\nSTDOUT:\n${stdout.slice(-1500)}\nSTDERR:\n${stderr.slice(-1500)}`)
  }
  assert(existsSync(resultFile), `探针未产出结果文件 (exit=${exitCode})\nSTDOUT:\n${stdout.slice(-1500)}\nSTDERR:\n${stderr.slice(-1500)}`)

  const report = JSON.parse(readFileSync(resultFile, 'utf8'))
  log('[probe-dsh-bundle] 4/5 探针结果：')
  console.log(JSON.stringify(report, null, 2))
  assert(report.ok, `探针断言失败：\n${report.errors.join('\n')}`)

  // 5. 验证单次卸载干净
  log('[probe-dsh-bundle] 5/5 执行 dsh plugin remove 验证单次卸净...')
  const rmRes = runDsh(['plugin', '--profile', 'web', 'remove', '@wjj865-code/dsh-orchestrator'], env)
  if (rmRes.status !== 0) {
    fail(`dsh plugin remove 失败 (exit=${rmRes.status}):\n${rmRes.stdout}\n${rmRes.stderr}`)
  }
  const installedPkgDir = join(dshHome, 'profiles', 'web', 'node_modules', '@wjj865-code', 'dsh-orchestrator')
  assert(!existsSync(installedPkgDir), `卸载后残留包目录：${installedPkgDir}`)

  console.log('[probe-dsh-bundle] PASS: 单次装卸、cordis:group、6 个 Preset、agent-team、customSkillDirs、worktree 工具与 v1 Hook 护栏全部真机通过。')
} finally {
  cleanup()
}

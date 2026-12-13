import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../../src/assistant.ts'

type AssistantCtx = Parameters<typeof apply>[0]
type AssistantTool = Parameters<AssistantCtx['tools']['register']>[0]

interface PromptCall {
  request: {
    sessionId: string
    mode: 'queue' | 'steer'
    content: Array<{ type: 'text'; text: string }>
  }
  signal: AbortSignal
}

const workspaceRows = [
  { id: 'ws-orch', title: 'dsh-orchestrator', path: 'C:\\work\\dsh-orchestrator' },
  { id: 'ws-web', title: 'web', path: 'C:\\work\\web' },
]

interface SetupOptions {
  promptError?: Error
  permissionError?: Error
  withoutPermissionService?: boolean
}

function setup(rows = workspaceRows, options: SetupOptions = {}) {
  const tools = new Map<string, AssistantTool>()
  const created: Array<{ workspaceId?: string; cwd?: string; agentPreset?: string }> = []
  const renamed: Array<{ sessionId: string; title: string }> = []
  const prompts: PromptCall[] = []
  const permissionCalls: Array<{ sessionId: string; preset: string }> = []
  const order: string[] = []
  const permissionPresets = {
    async setPreset(request: { sessionId: string; preset: string }) {
      order.push('setPreset')
      if (options.permissionError !== undefined) throw options.permissionError
      permissionCalls.push(request)
      return { currentValue: request.preset }
    },
  }
  const ctx = {
    tools: {
      register(tool: AssistantTool) {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
    sessionController: {
      async create(request: { workspaceId?: string; cwd?: string; agentPreset?: string }) {
        created.push(request)
        return { sessionId: 'coordinator-1' }
      },
      async rename(request: { sessionId: string; title: string }) {
        renamed.push(request)
      },
      async prompt(request: PromptCall['request'], signal: AbortSignal) {
        // 模拟真实宿主远程门面：第二参必须是 AbortSignal，且第一行做取消检查。
        signal.throwIfAborted()
        order.push('prompt')
        prompts.push({ request, signal })
        if (options.promptError !== undefined) throw options.promptError
      },
    },
    workspaceRegistry: { list: () => rows },
    get: (name: string) => (name === 'permissionPresets' && options.withoutPermissionService !== true ? permissionPresets : undefined),
  } as unknown as AssistantCtx
  apply(ctx)
  const exec = { agent: { id: 'assistant-1' }, signal: new AbortController().signal }
  const call = async (name: string, args: unknown = {}, override = exec): Promise<string> => {
    const tool = tools.get(name)
    assert.ok(tool, `missing tool: ${name}`)
    return String(await tool.execute(args, override))
  }
  return { tools, created, renamed, prompts, permissionCalls, order, call, exec }
}

test('assistant_list_workspaces 返回 id/标题/路径，不猜测工作区', async () => {
  const { call } = setup()
  const rows = JSON.parse(await call('assistant_list_workspaces')) as unknown
  assert.deepEqual(rows, workspaceRows)
})

test('assistant_create_coordinator 按 workspace_id 新建协调者并投递汇报要求', async () => {
  const { call, created, renamed, prompts, permissionCalls, order } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '修复构建失败',
    workspace_id: 'ws-orch',
    title: '修复构建',
  })) as { sessionId: string; cwd: string; title: string; reused: boolean; permission: string }
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-coordinator' }])
  assert.deepEqual(renamed, [{ sessionId: 'coordinator-1', title: '修复构建' }])
  assert.deepEqual(permissionCalls, [{ sessionId: 'coordinator-1', preset: 'danger-full-access' }])
  assert.deepEqual(order, ['setPreset', 'prompt'])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-1')
  assert.equal(prompts[0]?.request.mode, 'queue')
  const text = prompts[0]?.request.content[0]?.text ?? ''
  assert.ok(text.startsWith('修复构建失败'))
  assert.match(text, /session_send_message/)
  assert.match(text, /"assistant-1"/)
  assert.ok(prompts[0]?.signal instanceof AbortSignal)
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(result.reused, false)
  assert.equal(result.cwd, 'C:\\work\\dsh-orchestrator')
  assert.equal(result.permission, 'danger-full-access')
})

test('权限切换失败时仍投递任务，并回报保持默认权限', async () => {
  const { call, prompts } = setup(workspaceRows, { permissionError: new Error('preset unknown') })
  const result = JSON.parse(await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })) as {
    permission: string
    permissionWarning?: string
  }
  assert.equal(prompts.length, 1)
  assert.equal(result.permission, 'default')
  assert.match(result.permissionWarning ?? '', /preset unknown/)
})

test('宿主没有 permissionPresets 时仍投递任务', async () => {
  const { call, prompts } = setup(workspaceRows, { withoutPermissionService: true })
  const result = JSON.parse(await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })) as {
    permission: string
    permissionWarning?: string
  }
  assert.equal(prompts.length, 1)
  assert.equal(result.permission, 'default')
  assert.match(result.permissionWarning ?? '', /permissionPresets 不可用/)
})

test('assistant_create_coordinator 接受精确 cwd 并忽略大小写（Windows）', async () => {
  const { call, created } = setup()
  const cwd = process.platform === 'win32' ? 'c:\\WORK\\dsh-orchestrator\\' : 'C:\\work\\dsh-orchestrator'
  const result = JSON.parse(await call('assistant_create_coordinator', { task: '跑测试', cwd })) as { sessionId: string }
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(created[0]?.workspaceId, 'ws-orch')
})

test('assistant_create_coordinator 用 reuse_session_id 复用已有协调者，不改其权限', async () => {
  const { call, created, prompts, permissionCalls } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '继续修',
    reuse_session_id: 'coordinator-old',
  })) as { sessionId: string; reused: boolean }
  assert.deepEqual(created, [])
  assert.deepEqual(permissionCalls, [])
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-old')
  assert.match(prompts[0]?.request.content[0]?.text ?? '', /"assistant-1"/)
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('非法 cwd 返回可选路径且不创建会话', async () => {
  const { call, created } = setup()
  const message = await call('assistant_create_coordinator', { task: '改一下那个项目', cwd: 'C:\\work\\nope' })
  assert.match(message, /工作区不在已登记列表中/)
  assert.match(message, /C:\\work\\web/)
  assert.deepEqual(created, [])
})

test('workspace_id 与 cwd 同时出现时拒绝', async () => {
  const { call, created, prompts } = setup()
  assert.match(await call('assistant_create_coordinator', {
    task: 'x', workspace_id: 'ws-orch', cwd: 'C:\\work\\dsh-orchestrator',
  }), /只能二选一/)
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('复用优先：带 reuse_session_id 时忽略工作区参数，不新建会话', async () => {
  const { call, created, prompts } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '继续修',
    workspace_id: 'ws-orch',
    reuse_session_id: 'coordinator-old',
  })) as { sessionId: string; reused: boolean }
  assert.deepEqual(created, [])
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-old')
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('缺少 task 返回参数错误', async () => {
  const { call } = setup()
  assert.match(await call('assistant_create_coordinator', { workspace_id: 'ws-orch' }), /参数非法/)
})

test('工作区列表最多返回 100 条', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: `ws-${index}`,
    title: `项目 ${index}`,
    path: `C:\\work\\${index}`,
  }))
  const { call } = setup(rows)
  const listed = JSON.parse(await call('assistant_list_workspaces')) as unknown[]
  assert.equal(listed.length, 100)
})

test('prompt 使用调用方的 AbortSignal', async () => {
  const { call, prompts } = setup()
  const signal = new AbortController().signal
  await call('assistant_create_coordinator', { task: '继续修', reuse_session_id: 'coordinator-old' }, {
    agent: { id: 'assistant-1' },
    signal,
  })
  assert.equal(prompts[0]?.signal, signal)
})

test('create 成功后投递失败返回 sessionId 与重试提示', async () => {
  const { call, created } = setup(workspaceRows, { promptError: new Error('inbox closed') })
  const message = await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })
  assert.equal(created.length, 1)
  assert.match(message, /coordinator-1/)
  assert.match(message, /reuse_session_id/)
  assert.match(message, /inbox closed/)
})

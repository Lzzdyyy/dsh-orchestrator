import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../helpers.ts'
import { apply, name } from '../../preset-tools.ts'
import type { PresetToolsConfig, PresetToolsContext } from '../../preset-tools.ts'
// 审计日志目录通过 config.stateDir 注入临时目录，不改 process.env（避免与 index.test 的 DSH_HOME 交错）。
const logHome = tempDir('orch-preset-log-')
const logStateDir = join(logHome, 'state', 'orchestrator')
const applyIsolated = (ctx: PresetToolsContext, config: PresetToolsConfig = {}): void => apply(ctx, { stateDir: logStateDir, ...config })
after(() => { rmSync(logHome, { recursive: true, force: true }) })
/** `restrict` 收到的过滤条件。 */
interface RestrictFilter {
  allow?: string[]
  deny?: string[]
}
/** `restrict` 返回的撤销函数（测试里用 `called` 记录是否被调用）。 */
interface FakeLift {
  (): void
  called: boolean
}
/** 假 ctx：除插件上下文外，露出测试用的调用记录与模拟入口。 */
interface FakeCtx extends PresetToolsContext {
  calls: RestrictFilter[]
  lifts: FakeLift[]
  logLines: string[]
  setGlobals: (next: string[]) => void
  fire: () => void
  visible: (presetOwned?: string[]) => string[]
  listenerCount: () => number
  cleanup: () => void
}
/** 假 ctx：模拟预设 scope 的 tools/change 事件、restrict 返回值与 effect 清理。`legacy=false` 模拟 0.3.0 起没有 `view()` 的宿主。`reentrant=true` 模拟平台在 `restrict` 内同步发 `tools/change`。 */
const makeCtx = (globals: string[] = [], legacy = true, reentrant = false): FakeCtx => {
  let names = [...globals]
  const listeners: Array<() => void> = []
  const calls: RestrictFilter[] = []
  const lifts: FakeLift[] = []
  const cleanups: Array<() => void> = []
  const logLines: string[] = []
  return {
    tools: {
      ...legacy ? { view: () => ({ restrictableNames: new Set(names) }) } : {},
      restrict: filter => {
        calls.push(filter)
        const lift: FakeLift = Object.assign(() => { lift.called = true }, { called: false })
        lifts.push(lift)
        if (reentrant) for (const listener of [...listeners]) listener()
        return lift
      },
    },
    on: (event, listener) => {
      assert.equal(event, 'tools/change')
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    effect: fn => { cleanups.push(fn()); return () => {} },
    logger: { info: (message: string) => logLines.push(message) },
    setGlobals: next => { names = [...next] },
    fire: () => { for (const listener of [...listeners]) listener() },
    calls, lifts, logLines,
    // 协调者最终能看到的工具表：全局工具去掉被 deny 的，加上预设自有工具。
    visible: (presetOwned: string[] = []) => {
      const denied = new Set(calls.flatMap(call => call.deny ?? []))
      return [...names.filter(item => !denied.has(item)), ...presetOwned].sort()
    },
    listenerCount: () => listeners.length,
    cleanup: () => { for (const fn of cleanups) fn() },
  }
}

test('preset-tools 用 deny 补集保留 allow，不把 allow 交给 restrict', () => {
  const ctx = makeCtx(['task_create', 'read', 'bash'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.calls, [{ deny: ['read', 'bash'] }]); assert.equal(name, 'dsh-orchestrator-preset-tools')
})

test('mount 后动态注册的全局工具被 deny，协调者工具表不增加', () => {
  const ctx = makeCtx(['task_create', 'read'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
  // 模拟别的插件后注册一个新工具（不写死工具名，按「不在 allow 的全局工具」判定）。
  ctx.setGlobals(['task_create', 'read', 'exec_shell'])
  ctx.fire()
  assert.deepEqual(ctx.calls.at(-1), { deny: ['exec_shell'] })
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
})

test('mount 时一次性 deny 已存在的全部非 allow 全局工具，并写审计日志', () => {
  const ctx = makeCtx(['task_create', 'read', 'bash', 'glob'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.calls, [{ deny: ['read', 'bash', 'glob'] }])
  assert.deepEqual(ctx.logLines, ['preset-tools: deny read, bash, glob'])
  ctx.setGlobals(['task_create', 'read', 'bash', 'glob', 'web_search'])
  ctx.fire()
  assert.deepEqual(ctx.logLines.at(-1), 'preset-tools: deny web_search')
})

test('后注册的全局工具在 tools/change 后补 deny，且不重复', () => {
  const ctx = makeCtx(['task_create', 'task_query'])
  applyIsolated(ctx, { allow: ['task_create', 'task_query'] })
  assert.equal(ctx.calls.length, 0)
  ctx.setGlobals(['task_create', 'task_query', 'show_view'])
  ctx.fire()
  assert.deepEqual(ctx.calls, [{ deny: ['show_view'] }])
  ctx.fire()
  assert.equal(ctx.calls.length, 1)
})

test('allow 名单里的工具即使后注册也不会被 deny', () => {
  const ctx = makeCtx([])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.equal(ctx.calls.length, 0)
  ctx.setGlobals(['task_create', 'task_query'])
  ctx.fire()
  assert.deepEqual(ctx.calls, [{ deny: ['task_query'] }])
})

test('四个原生自动化工具初始及晚注册均保留，未知工具继续 deny', () => {
  const schedule = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
  for (const initial of [schedule, []]) {
    const ctx = makeCtx([...initial, 'read', 'bash', 'task_report', 'spawn_teammate'])
    applyIsolated(ctx, { allow: ['task_create', ...schedule] })
    ctx.setGlobals([...schedule, 'task_create', 'read', 'bash', 'task_report', 'spawn_teammate', 'schedule_future'])
    ctx.fire()
    assert.deepEqual(ctx.visible(), [...schedule, 'task_create'].sort())
    assert.deepEqual(ctx.calls.flatMap(call => call.deny), ['read', 'bash', 'task_report', 'spawn_teammate', 'schedule_future'])
    ctx.cleanup()
    assert.equal(ctx.listenerCount(), 0); assert.ok(ctx.lifts.every(lift => lift.called))
  }
})

test('run_code 不可 deny，跳过', () => {
  const ctx = makeCtx(['run_code', 'read'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.calls, [{ deny: ['read'] }])
})

test('空 allow 直接报错（避免协调者工具全开或全空）', () => {
  assert.throws(() => apply(makeCtx(['read']), {}), /allow/)
  assert.throws(() => apply(makeCtx(['read']), { allow: [] }), /allow/)
})

test('遮挡式（deny）：只遮点名工具，其余全局工具原样继承', () => {
  const ctx = makeCtx(['context', 'memory_note', 'task_query', 'task_report', 'read'])
  applyIsolated(ctx, { deny: ['memory_note'] })
  assert.deepEqual(ctx.calls, [{ deny: ['memory_note'] }])
  assert.deepEqual(ctx.visible(), ['context', 'read', 'task_query', 'task_report'])
})

test('遮挡式：后注册的 deny 目标经 tools/change 补遮，且不重复', () => {
  const ctx = makeCtx(['context'])
  applyIsolated(ctx, { deny: ['memory_note'] })
  assert.equal(ctx.calls.length, 0)
  ctx.setGlobals(['context', 'memory_note'])
  ctx.fire()
  assert.deepEqual(ctx.calls, [{ deny: ['memory_note'] }])
  ctx.fire()
  assert.equal(ctx.calls.length, 1); assert.deepEqual(ctx.visible(), ['context'])
})

test('keep 是「出生即可用」的正向声明：确认后写 preset.keep 审计，未注册时静默等待', () => {
  const ctx = makeCtx(['memory_note', 'task_report'])
  applyIsolated(ctx, { deny: ['memory_note'], keep: ['context', 'task_query', 'task_report'] })
  // 只确认已注册的 task_report；context / task_query 还没注册 → 不抛、不误报。
  assert.deepEqual(ctx.calls, [{ deny: ['memory_note'] }])
  assert.deepEqual(ctx.logLines, ['preset-tools: deny memory_note', 'preset-tools: keep task_report'])
  // 稍后注册上来的 keep 目标补确认（幂等，不重复记）。
  ctx.setGlobals(['memory_note', 'task_report', 'context', 'task_query'])
  ctx.fire()
  assert.deepEqual(ctx.logLines.at(-1), 'preset-tools: keep context, task_query')
  ctx.fire()
  assert.equal(ctx.logLines.filter(line => line.startsWith('preset-tools: keep')).length, 2)
  // keep 的工具有没有被误遮：没有（context 与 task_report 都还在）。
  assert.deepEqual(ctx.visible(), ['context', 'task_query', 'task_report'])
})

test('keep-only（deny 为空）：不遮任何工具，只做「出生即可用」正向声明', () => {
  // 子会话预设 0.29.x 起就是这一形态：不再遮 memory_note（子会话可写项目记忆），只 keep 声明。
  const ctx = makeCtx(['context', 'memory_note', 'task_query', 'task_report'])
  applyIsolated(ctx, { keep: ['context', 'task_query', 'task_report', 'memory_note'] })
  assert.deepEqual(ctx.calls, [], '没有 deny 名单 → 一次 restrict 都不该发')
  assert.deepEqual(ctx.logLines, ['preset-tools: keep context, task_query, task_report, memory_note'])
  // memory_note 不被遮：子会话工具表里保留它（写权限由执行层按任务归属校验）。
  assert.deepEqual(ctx.visible(), ['context', 'memory_note', 'task_query', 'task_report'])
})

test('配置互斥：allow 与 deny 只能二选一，deny 与 keep 不许重叠，keep 只用于遮挡式', () => {
  assert.throws(() => apply(makeCtx([]), { allow: ['task_create'], deny: ['memory_note'] }), /二选一/)
  assert.throws(() => apply(makeCtx([]), { deny: ['memory_note'], keep: ['memory_note'] }), /冲突/)
  assert.throws(() => apply(makeCtx([]), { allow: ['task_create'], keep: ['context'] }), /keep/)
  // 三份名单全空是配置错误（工具表要么全空要么全开）；keep-only 合法，见上一条。
  assert.throws(() => apply(makeCtx([]), {}), /allow|deny/)
  assert.throws(() => apply(makeCtx([]), { deny: [], keep: [] }), /allow|deny/)
})

test('dispose 时移除 tools/change 监听并解除 deny', () => {
  const ctx = makeCtx(['read'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.equal(ctx.listenerCount(), 1); assert.equal(ctx.calls.length, 1)
  ctx.cleanup()
  assert.equal(ctx.listenerCount(), 0); assert.equal(ctx.lifts[0].called, true)
})

test('0.3.0（无 view）：deny 一次点名，未注册的工具也覆盖，后续注册不再补', () => {
  const ctx = makeCtx(['context'], false)
  applyIsolated(ctx, { deny: ['memory_note'] })
  assert.deepEqual(ctx.calls, [{ deny: ['memory_note'] }])
  ctx.setGlobals(['context', 'memory_note'])
  ctx.fire()
  assert.equal(ctx.calls.length, 1)
  assert.deepEqual(ctx.visible(), ['context'])
  ctx.cleanup()
  assert.equal(ctx.lifts[0].called, true)
})

test('0.3.0：allow 直接交给 restrict，不再做 deny 补集', () => {
  const ctx = makeCtx(['read'], false)
  applyIsolated(ctx, { allow: ['read'] })
  assert.deepEqual(ctx.calls, [{ allow: ['read'] }])
})

test('0.3.0：keep 只做声明与审计，不依赖名字视图', () => {
  const ctx = makeCtx([], false)
  applyIsolated(ctx, { deny: ['memory_note'], keep: ['context', 'task_query'] })
  assert.deepEqual(ctx.calls, [{ deny: ['memory_note'] }])
  assert.deepEqual(ctx.logLines, ['preset-tools: deny memory_note', 'preset-tools: keep context, task_query'])
  ctx.fire()
  assert.equal(ctx.logLines.length, 2)
})

test('0.3.0：restrict 内同步补发 tools/change 时不重入（只发一次，不栈溢出）', () => {
  const denyCtx = makeCtx([], false, true)
  applyIsolated(denyCtx, { deny: ['memory_note'], keep: ['context'] })
  assert.deepEqual(denyCtx.calls, [{ deny: ['memory_note'] }])
  denyCtx.fire()
  assert.equal(denyCtx.calls.length, 1)
  const allowCtx = makeCtx([], false, true)
  applyIsolated(allowCtx, { allow: ['read'] })
  assert.deepEqual(allowCtx.calls, [{ allow: ['read'] }])
  allowCtx.fire()
  assert.equal(allowCtx.calls.length, 1)
})

test('0.3.0：run_code 仍不可 deny，跳过', () => {
  const ctx = makeCtx([], false)
  applyIsolated(ctx, { deny: ['run_code', 'read'] })
  assert.deepEqual(ctx.calls, [{ deny: ['read'] }])
})

test('deny 审计同时写插件自己的 JSONL', () => {
  const ctx = makeCtx(['read', 'bash'])
  applyIsolated(ctx, { allow: ['task_create'] })
  const dir = join(logStateDir, 'logs')
  const files = readdirSync(dir).filter(file => file.endsWith('.jsonl'))
  assert.ok(files.length > 0, '没有写日志文件')
  const text = files.map(file => readFileSync(join(dir, file), 'utf8')).join('')
  assert.match(text, /"event":"preset\.deny"/); assert.match(text, /read/)
  assert.match(text, /bash/); assert.deepEqual(ctx.logLines, ['preset-tools: deny read, bash'])
})

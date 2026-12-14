#!/usr/bin/env node
/**
 * L1 证据：助理回复底部「协调者会话状态」条的真实组件产物 + 可截图页面。
 *
 * 做法：把 **构建产物** `dist/client.js` 当经典脚本在 vm 里跑（与平台加载方式一致），
 * 用假 ctx 注册槽位，再拿真实的 conversation.chat.turnTail 注册项渲染一次 —— 得到的 HTML
 * 就是组件真正产出的标记（不是手抄的样例）。React 由探针里的最小替身提供；样式（含旋转 @keyframes
 * 与 reduced-motion 降级）随组件内联下发，点击回调也在组件树上直接触发并观察宿主 openSession 入参。
 *
 * 用法: node docs/probes/qa-taskchip-dom.mjs [dist/client.js] [outDir]
 * 产物: <outDir>/taskchip-dom.html（可截图） + <outDir>/taskchip-dom.fragment.html（裸片段）
 * 退出码: 0 全 PASS，1 有 FAIL
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import vm from 'node:vm'

const target = process.argv[2] ?? 'dist/client.js'
const outDir = process.argv[3] ?? '.dsh-orch/reports'

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`)
  else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ---------- 经典脚本加载 ----------
let loaded
const registered = []
const createNode = (type, props, ...children) => ({ type, props, children })
// jsx/jsxs 把子节点放在 props.children；HTML 渲染器需要拆成 children 数组。
const jsx = (type, props) => {
  const list = props?.children
  return createNode(type, props, ...(Array.isArray(list) ? list : list === undefined ? [] : [list]))
}
const requireFn = id => (id === 'react/jsx-runtime'
  ? { jsx, jsxs: jsx }
  : {
      createElement: createNode,
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useRef: initial => ({ current: initial }),
      useCallback: fn => fn,
      useEffect: () => {},
      useMemo: fn => fn(),
    })
const openedSessions = []
const ctx = {
  slots: {
    inject: (_name, factory) => { factory(); return () => {} },
    register: (spec, component) => { registered.push({ spec, component }); return () => {} },
  },
  layout: { selectPanel: () => {} },
  uiWorkspace: { openSession: sessionId => { openedSessions.push(sessionId) } },
  get: () => undefined,
  effect: callback => {
    const dispose = callback()
    if (typeof dispose === 'function') dispose()
    return () => {}
  },
}
const sandbox = {
  window: { __ModuleLoader__: { load: ({ id, factory }) => { loaded = { id, ...factory(requireFn) } } } },
  fetch: () => Promise.reject(new Error('probe: offline')),
  setTimeout: () => 0,
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
  console,
}
vm.runInNewContext(readFileSync(target, 'utf8'), sandbox)
check('产物以经典脚本加载并注册 factory', typeof loaded?.apply === 'function', loaded?.id ?? '(none)')
loaded.apply(ctx)

const row = registered.find(item => item.spec.name === 'conversation.chat.turnTail')
check('注册到官方 conversation.chat.turnTail 槽位', row !== undefined)
check('list 槽位用本项目自己的 id/order', row?.spec.id === 'orchestrator-coordinator-status' && row?.spec.order === 20,
  `id=${row?.spec.id} order=${row?.spec.order}`)

// 宿主把 register 的 inject 业务面合并进组件 props（slots README：业务 share 由 inject 推导）。
const injected = typeof row?.spec.inject === 'function' ? row.spec.inject() : {}
check('注册项注入跳转能力 openSession', typeof injected?.openSession === 'function')

// ---------- 字符串渲染（假 React：createElement 直接产出 HTML） ----------
const escapeHtml = text => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const HTML_ATTR_OF = { className: 'class', htmlFor: 'for', tabIndex: 'tabindex' }
const cssProperty = key => (key.startsWith('--') ? key : key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`))
const renderStyle = style => (style === undefined || style === null
  ? ''
  : Object.entries(style)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${cssProperty(key)}:${value}`)
    .join(';'))
const html = node => {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(html).join('')
  if (typeof node.type === 'function') return html(node.type({ ...(node.props ?? {}), children: node.children }))
  const props = node.props ?? {}
  const attrs = Object.entries(props)
    .filter(([key, value]) => key !== 'children' && value !== undefined && value !== null && value !== false
      && typeof value !== 'function')
    .map(([key, value]) => {
      if (key === 'style') return ` style="${renderStyle(value)}"`
      const name = HTML_ATTR_OF[key] ?? key
      return value === true ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`
    })
    .join('')
  return `<${node.type}${attrs}>${html(node.children)}</${node.type}>`
}

// ---------- 宿主快照替身 ----------
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const MAIN = 's-main'
const COORDINATOR = 'orch-coordinator'
const ASSISTANT = 'orch-assistant'
const now = Date.now()

const makeState = ({ main = {}, rows = [] }) => {
  const all = [{ id: MAIN, preset: ASSISTANT, title: '主会话', ...main }, ...rows]
  const ids = all.map(item => item.id)
  const byId = {}
  const projectionsBySession = {}
  const statuses = new Map()
  for (const item of all) {
    byId[item.id] = {
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
      ...(item.parentId !== undefined ? { parentId: item.parentId } : {}),
      ...(item.origin !== undefined ? { origin: item.origin } : {}),
      ...(item.running !== undefined ? { running: item.running } : {}),
      ...(item.lastPromptAt !== undefined
        ? { projectionValues: { sessionListMetadata: { lastPromptAt: item.lastPromptAt } } }
        : {}),
    }
    projectionsBySession[item.id] = {
      values: {
        ...(item.preset !== undefined ? { agentPreset: item.preset } : {}),
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.lastPromptAt !== undefined
          ? { sessionListMetadata: { lastPromptAt: item.lastPromptAt } }
          : {}),
        ...(item.children !== undefined
          ? { subagentCatalog: item.children.map(id => ({ id, createdAt: now })) }
          : {}),
      },
    }
    if (item.status !== undefined) statuses.set(item.id, item.status)
  }
  return { ids, byId, projectionsBySession, statuses }
}

const coord = (id, extra = {}) => ({ id, preset: COORDINATOR, title: id, ...extra })

// 把函数组件展开成宿主节点（与 html() 的渲染口径一致），断言才能拿到真正的 button。
const resolve = node => {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(resolve)
  if (typeof node.type === 'function') return resolve(node.type({ ...(node.props ?? {}), children: node.children }))
  return { ...node, children: resolve(node.children) }
}
const renderTree = ({ state, turn = { turn: 12 }, turnOrder = [10, 11, 12], sessionId = MAIN }) => resolve(row.component({
  ...injected,
  turn,
  sessionId,
  useChat: selector => selector({ timeline: { turnOrder } }),
  useSessions: selector => selector(state),
  useSessionStatus: selector => selector(state.statuses),
}))
const render = options => html(renderTree(options))
const visit = (node, callback) => {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach(child => visit(child, callback)); return }
  callback(node)
  visit(node.children, callback)
}
const chipNodeOf = (tree, sessionId) => {
  let found = null
  visit(tree, node => {
    if (node.props?.['data-orch-session-id'] === sessionId) found = node
  })
  return found
}

// ---------- 可断言的事实 ----------
const twoCoordinators = makeState({
  rows: [
    coord('c-run', { title: '修复登录', lastPromptAt: now - 3 * MINUTE_MS, status: { running: true } }),
    coord('c-wait', { title: '发布 1.7', lastPromptAt: now - 2 * HOUR_MS, status: { pendingInteraction: { kind: 'approval' } } }),
    { id: 'w1', preset: 'orch-executor', title: '执行者', lastPromptAt: now - 1_000 },
  ],
})
const live = render({ state: twoCoordinators })
check('主会话 + 最新轮渲染状态条', live.includes('data-orch-coordinator-status="true"'))
check('显示协调者总数', live.includes('2 个协调者'))
check('按最后活动排序并显示标题/状态/相对时间',
  live.indexOf('修复登录') >= 0 && live.indexOf('修复登录') < live.indexOf('发布 1.7')
  && live.includes('运行中') && live.includes('等待交互')
  && live.includes('3 分钟前') && live.includes('2 小时前'))
check('只渲染协调者，不混入执行者', !live.includes('执行者'))
check('每个 chip 都带完整可读提示', live.includes('title="修复登录｜运行中｜3 分钟前"')
  && live.includes('aria-label="修复登录｜运行中｜3 分钟前"'))
check('内联样式使用宿主 token', live.includes('style="color:var(--dsw-alias') || live.includes('style="background:var(--dsw-alias'))
check('class 落成 HTML 的合法属性', !live.includes('className='))

const liveTree = renderTree({ state: twoCoordinators })
const runChip = chipNodeOf(liveTree, 'c-run')
const waitChip = chipNodeOf(liveTree, 'c-wait')
const runHtml = runChip === null ? '' : html(runChip)
const waitHtml = waitChip === null ? '' : html(waitChip)
check('每个协调者项是可点击 button，带协调者 session id',
  runChip?.type === 'button' && waitChip?.type === 'button'
  && runChip?.props.type === 'button' && waitChip?.props.type === 'button'
  && runHtml.includes('data-orch-session-id="c-run"') && waitHtml.includes('data-orch-session-id="c-wait"'))
check('运行中指示器带旋转动画类，其他状态静止',
  runHtml.includes('data-state="running"') && runHtml.includes('orch-coordinator-spin')
  && waitHtml.includes('data-state="waiting"') && !waitHtml.includes('orch-coordinator-spin'))
openedSessions.length = 0
if (typeof runChip?.props.onClick === 'function') runChip.props.onClick()
check('点击协调者项调用宿主 openSession(该会话 id)',
  openedSessions.length === 1 && openedSessions[0] === 'c-run',
  `opened=${JSON.stringify(openedSessions)}`)
check('样式表含 @keyframes 旋转与 prefers-reduced-motion 降级',
  live.includes('@keyframes orch-coordinator-rotate') && live.includes('prefers-reduced-motion')
  && live.includes('.orch-coordinator-spin'))
check('旧 chip 样式数值搬运（24 高 / 12 字号 / 6 间距 / 999 圆角 / 260 上限 / 9-8 内边距）',
  live.includes('height:24px') && live.includes('font-size:12px') && live.includes('gap:6px')
  && live.includes('border-radius:999px') && live.includes('max-width:260px')
  && live.includes('padding:0 9px 0 8px'))
check('hover / focus-visible 使用宿主交互 token',
  live.includes('.orch-coordinator-chip:hover') && live.includes('.orch-coordinator-chip:focus-visible')
  && live.includes('--dsw-alias-interactive-bg-hover') && live.includes('--dsw-focus-ring-color'))

const threeCoordinators = makeState({
  rows: [
    coord('c1', { lastPromptAt: now - 1 * MINUTE_MS }),
    coord('c2', { lastPromptAt: now - 2 * MINUTE_MS }),
    coord('c3', { lastPromptAt: now - 3 * MINUTE_MS }),
  ],
})
const overflow = render({ state: threeCoordinators })
check('最多两个 chip，其余折算成 +1', (overflow.match(/data-orch-session-id=/g) ?? []).length === 2
  && overflow.includes('+1') && overflow.includes('还有 1 个协调者会话'))

check('没有协调者时不渲染', render({ state: makeState({ rows: [] }) }) === '')
check('全是非协调者时不渲染', render({
  state: makeState({ rows: [{ id: 'w1', preset: 'orch-executor', title: '执行者' }] }),
}) === '')
check('历史轮不渲染', render({ state: twoCoordinators, turn: { turn: 11 }, turnOrder: [10, 11, 12, 13] }) === '')
check('子会话（当前会话带父会话）不渲染', render({
  state: makeState({ main: { preset: undefined, parentId: 's-parent' }, rows: [coord('c1')] }),
}) === '')
check('非助理 preset 不渲染', render({
  state: makeState({ main: { preset: 'standard' }, rows: [coord('c1')] }),
}) === '')

const failed = render({
  state: makeState({
    rows: [coord('c-fail', { title: '构建失败', lastPromptAt: now - 5 * MINUTE_MS, status: { completionFailed: true, completionUnread: true } })],
  }),
})
check('失败态使用错误色 token', failed.includes('失败') && failed.includes('--dsw-alias-state-error-primary'))

// 侧栏口径：父会话 idle + 子会话 running 仍算运行中（宿主 runningChildCount 同一数据源/谓词）。
const subagentRun = makeState({
  rows: [
    coord('c-sub', { title: '子任务在跑', lastPromptAt: now - 1 * MINUTE_MS, children: ['c-sub-child'] }),
    { id: 'c-sub-child', preset: 'orch-executor', parentId: 'c-sub', title: '子任务', status: { running: true } },
  ],
})
const subagentRunHtml = render({ state: subagentRun })
const subagentRunChip = chipNodeOf(renderTree({ state: subagentRun }), 'c-sub')
const subagentRunChipHtml = subagentRunChip === null ? '' : html(subagentRunChip)
check('父空闲 + 子运行中：chip 显示运行中并计数',
  subagentRunChipHtml.includes('data-state="running"')
  && subagentRunHtml.includes('data-orch-subagent-running="1"')
  && subagentRunHtml.includes('data-orch-child-failed="0"'),
  `chip=${subagentRunChipHtml.slice(0, 120)}`)
check('父空闲 + 子运行中：指示器带旋转动画类',
  subagentRunChipHtml.includes('orch-coordinator-spin'))
check('父空闲 + 子运行中：title/aria 说明子任务数',
  subagentRunChipHtml.includes('title="子任务在跑｜运行中（1 个子任务在跑）')
  && subagentRunChipHtml.includes('aria-label="子任务在跑｜运行中（1 个子任务在跑）'))

const degraded = render({
  state: makeState({ rows: [coord('c-empty')] }),
})
check('标题/时间缺失时降级为「—」', degraded.includes('—') && degraded.includes('空闲'))

// ---------- 生成可截图页面 ----------
const fragment = live
const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>orchestrator — 回复底部协调者状态</title>
<style>
  html, body { margin: 0; padding: 0; background: var(--dsw-alias-bg-base, #fff); }
  body { font-family: var(--dsw-font-family, -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif); color: var(--dsw-alias-label-primary, #1f1f1f); }
  .page { width: 860px; padding: 28px 32px 34px; }
  .hint { margin: 0 0 18px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #8a8f99); }
  .turn { max-width: 720px; margin-left: 38px; }
  .reply { font-size: 15px; line-height: 1.7; }
  .reply p { margin: 0 0 10px; }
  .mock-actions { display: flex; align-items: center; gap: 8px; height: 28px; margin-top: 14px; margin-left: -6px; color: var(--dsw-alias-label-tertiary, #8a8f99); }
  .mock-action { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 6px; border: 0; border-radius: 8px; background: transparent; color: inherit; }
  .mock-action svg { width: 17px; height: 17px; }
  .mock-clock { margin-left: 8px; font-size: 12px; }
  .section { margin: 26px 0 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #8a8f99); }
  .stack { display: flex; flex-direction: column; gap: 14px; margin-left: 38px; }
  .badge { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8a8f99); margin-bottom: 4px; }
</style>
</head>
<body>
<div class="page">
  <p class="hint">官方槽位 conversation.chat.turnTail · 组件产物由 dist/client.js 在 vm 中真实渲染</p>

  <div class="turn">
    <div class="reply">
      <p>已把这一单拆好并派出去了：一个在跑，一个等你确认。</p>
    </div>
    ${fragment}
    <div class="mock-actions">
      <span class="mock-action"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 9h10v10H9z"/><path d="M15 5H5v10"/></svg></span>
      <span class="mock-action"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4v9a3 3 0 0 0 3 3h9"/><path d="M15 12l3 4-3 4"/></svg></span>
      <span class="mock-clock">05:41</span>
    </div>
  </div>

  <div class="section">状态矩阵（同一组件的真实输出；每行最多两条 + N）</div>
  <div class="stack">
    <div><div class="badge">运行中 / 等待交互 / 失败 / 完成未读 / 空闲</div>
      ${render({ state: makeState({ rows: [
        coord('m-run', { title: '跑测试中', lastPromptAt: now - 1_000, status: { running: true } }),
        coord('m-wait', { title: '等你确认', lastPromptAt: now - 2_000, status: { pendingInteraction: { kind: 'approval' } } }),
      ] }) })}
      ${render({ state: makeState({ rows: [
        coord('m-fail', { title: '构建失败', lastPromptAt: now - 1_000, status: { completionFailed: true, completionUnread: true } }),
        coord('m-unread', { title: '刚跑完', lastPromptAt: now - 2_000, status: { completionUnread: true } }),
      ] }) })}
      ${render({ state: makeState({ rows: [
        coord('m-idle', { title: '空闲中', lastPromptAt: now - 3_000 }),
        coord('m-overflow-1', { title: '第三个', lastPromptAt: now - 4_000 }),
        coord('m-overflow-2', { title: '第四个', lastPromptAt: now - 5_000 }),
      ] }) })}
    </div>
  </div>
</div>
</body>
</html>
`
mkdirSync(outDir, { recursive: true })
writeFileSync(`${outDir}/taskchip-dom.html`, page)
writeFileSync(`${outDir}/taskchip-dom.fragment.html`, `${fragment}\n`)
console.log(`wrote ${outDir}/taskchip-dom.html`)
process.exit(failures === 0 ? 0 : 1)

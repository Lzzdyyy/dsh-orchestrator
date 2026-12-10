/**
 * 面板外圈的两个入口：会话头「任务 / 设为协调者」按钮、侧栏图标、回复尾部的关联任务 chip 行、
 * 侧栏「主会话」启动器面板。
 *
 * 关联规则、状态映射与截断都是 logic.js 的纯函数，组件只做装配（单测直接断言纯函数 + 首帧结构）。
 */
import { errorMessageOf } from '../error-text.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { TONE_COLOR } from '../constants.ts'
import {
  chipOpenTargetOf, chipTooltipOf, chipViewOf, chipVisibleTitle, isLatestTurn,
  mostActiveCoordinatorOf, selectTaskChips,
} from '../logic.ts'
// 打开「刚创建出来的会话」的等待/重试（与开包会话同一条路；宿主 retain 只认已进会话目录的 id）。
import { openSessionWhenReady } from '../open-session.ts'
import { Banner, Icon } from '../ui.tsx'
import type { PanelSnapshot, PanelTask } from '../types.ts'
import type { OpenMainBody } from '../api.ts'

// 会话头入口（0.25.0，2026-11-22 收敛为三种角色）：
//   - 主会话 → 「任务」按钮（打开任务面板）；
//   - 普通根会话（官方新建会话 / 能力包会话 / schedule 新建会话…）→ 「设为协调者」按钮
//     （把**当前会话**加入协调者名单；不改主协调者，旧会话保留可回看）；
//   - 子智能体会话（origin=subagent）→ **两个入口都不渲染**（闸门给 'hidden'，组件返回 null）。
// 三个形态共用一个槽位（conversation.header.leading 是 single），按 hooks.mainView 的角色切换。
export function AdoptButton({ adopt, readSessionId, refreshRole }: {
  adopt?: (sessionId: string) => unknown
  readSessionId?: () => unknown
  refreshRole?: () => unknown
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async () => {
    if (busy) return
    let sessionId
    try { sessionId = typeof readSessionId === 'function' ? readSessionId() : undefined } catch { sessionId = undefined }
    if (typeof sessionId !== 'string' || sessionId === '') {
      setError('拿不到当前会话')
      return
    }
    if (typeof adopt !== 'function') {
      setError('缺少 adopt 实现')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await adopt(sessionId)
      if (typeof refreshRole === 'function') await refreshRole()
    } catch (failure) {
      setError(errorMessageOf(failure))
    } finally {
      setBusy(false)
    }
  }
  const label = busy ? '切换中…' : (error === null ? '设为协调者' : '设为协调者失败')
  return (
    <button
      type="button"
      title={error === null ? '把当前会话加入协调者名单（不改主会话；台账/任务/偏好都不搬）' : error}
      aria-label="设为协调者"
      className={`orch-btn orch-btn--entry${error === null ? '' : ' orch-btn--danger'}`}
      onClick={run}
      disabled={busy}
      data-orch-adopt={error === null ? (busy ? 'busy' : 'idle') : 'error'}
    >
      <span className="orch-entry-mark"><Icon name="sparkle" size={12} /></span>
      <span className="orch-entry-label">{label}</span>
    </button>
  )
}

// 会话头「任务」入口：仅主会话显示。useMainView 由 conversation.header.leading 的 inject
// 以 hooks.mainView 提供，快照是角色（'main' | 'adopt' | 'hidden'）：
//   - 'main'   → 「任务」按钮；
//   - 'adopt'  → 有 adopt 能力才给「设为协调者」，没有就保持历史行为（不渲染）；
//   - 'hidden' → 一律不渲染（子智能体会话、判定不出来、信号失败）。这是「未渲染」，不是 CSS 隐藏。
// 视觉按面板顶栏 .orch-brand 的语言：品牌色方块装内联 SVG 图标 + 半粗文字（不再用裸字符 ☰）。
export function HeaderButton({ openPanel, useMainView, adopt, readSessionId, refreshRole }: {
  openPanel: () => unknown
  useMainView?: (selector: (role: unknown) => unknown) => unknown
  adopt?: (sessionId: string) => unknown
  readSessionId?: () => unknown
  refreshRole?: () => unknown
}) {
  const role = typeof useMainView === 'function' ? useMainView((value: unknown) => value) : 'hidden'
  if (role === 'adopt') {
    if (typeof adopt !== 'function') return null
    return <AdoptButton adopt={adopt} readSessionId={readSessionId} refreshRole={refreshRole} />
  }
  if (role !== 'main') return null
  // props 键序/键名与迁移前一致（快照按 props 序列化顺序比对）。
  return (
    <button
      type="button" title="任务面板" aria-label="打开任务面板"
      className="orch-btn orch-btn--entry" onClick={openPanel}
    >
      <span className="orch-entry-mark"><Icon name="menu" size={12} /></span>
      <span className="orch-entry-label">{'任务'}</span>
    </button>
  )
}

// 侧栏「插件」下方的入口图标（面板行渲染的是这个组件）。
//
// 对齐约定（与宿主侧栏项同规格）：宿主把这里注册的组件当成本行的**直接图标子元素**塞进
// `.panelGlyph`（inline-flex 居中、不带尺寸），并按行状态传 `size`（展开 16 / 收起 18）；
// 官方项在这一格放的是 `size × size` 的内联 SVG（见 dsh-client-ui-schedule 的
// TaskManagerIcon 注释：图标必须是行的直接图标子，包一层行内 wrapper 会让它落到行盒基线上、
// 比文字「抬高」）。我们原来放的是裸字符 `◈`：盒子是 13×16 的行盒、墨迹中线比文字中线低
// 0.5px、收起态边长还是 16（官方 18）——三样叠加就是肉眼看到的「图标没跟文字对齐」。
// 现在按官方约定画成 SVG：盒子 = size 的正方形、墨迹在 viewBox 居中，展开/收起两态都与
// 官方项同规格（中线差按 computed style 实测为 0）。
export const LauncherIcon = ({ size = 16 }: { size?: number }) => (
  <Icon name="navMain" size={size} className="orch-nav-glyph" />
)

// 回复底部「关联任务」chip 行：挂在 ui-chat 官方 conversation.chat.turnTail 列表槽位里，
// 只在「主会话 + 最新一轮已完成回复」尾部渲染（历史回复不带 chip，子会话一个也收不到）。
// 数据来自共享 feed（client.js 注入的 chips 可观测源），这里只在需要时订阅：
// 非最新轮次 / 非主会话不订阅 → 没有 chip 的会话开着一个轮询都没有。
// 点击：有子会话 → 交给 injected.openTask 跳该子会话；没有 → 同一个 openTask 负责降级打开任务详情，
// tooltip 与 cursor 都按 chipOpenTargetOf 的结果区分（不假装能跳会话）。
export function TaskChipRow({ turn, sessionId, useMainView, useChat, chips, openTask, openPanel }: {
  turn: unknown
  sessionId: unknown
  useMainView?: (selector: (role: unknown) => unknown) => unknown
  useChat?: (selector: (snapshot: unknown) => unknown) => unknown
  chips?: { subscribe?: (listener: () => void) => (() => void) | undefined; getSnapshot?: () => { tasks?: unknown } | null }
  openTask?: (task: PanelTask) => unknown
  openPanel?: () => unknown
}) {
  // 闸门快照是角色（'main' | 'adopt' | 'hidden'），只有 'main' 才出 chip：普通根会话（含能力包会话）
  // 是 'adopt'、子智能体是 'hidden'，两者都不该看到主会话的任务 chip。旧实现按布尔 `=== true` 判断，
  // 角色化后会恒假（主会话也不出 chip），这里显式锁 'main' 并写了单测。
  const isMain = typeof useMainView === 'function' ? useMainView((value: unknown) => value === 'main') : false
  const latest = typeof useChat === 'function' ? useChat((snapshot: unknown) => isLatestTurn(snapshot, turn)) : false
  const enabled = isMain === true && latest === true
  // 订阅只为「数据变了要重渲染」这一个信号；值本身不参与渲染（渲染直接读 getSnapshot）。
  const [, setRevision] = useState(0)
  useEffect(() => {
    if (!enabled || chips === undefined || chips === null || typeof chips.subscribe !== 'function') return undefined
    return chips.subscribe(() => setRevision(value => value + 1))
  }, [enabled, chips])
  if (!enabled) return null
  const snapshot = chips !== undefined && chips !== null && typeof chips.getSnapshot === 'function'
    ? chips.getSnapshot()
    : null
  // 空状态：没有关联任务就整行不渲染（不占位、不出骨架、不报错）。
  const view = snapshot === null ? null : selectTaskChips(snapshot.tasks, { sessionId, now: Date.now() })
  if (view === null) return null
  const chipNode = (task: PanelTask) => {
    const visual = chipViewOf(task.status)
    const tooltip = chipTooltipOf(task)
    // 点击目标由快照字段决定（logic.js 的 R5）：有子会话 → 跳子会话；没有 → 降级任务详情。
    // data-orch-chip-open 同时给 CSS（cursor 不误导）和测试一个稳定的观察点。
    const target = chipOpenTargetOf(task)
    const clickable = typeof openTask === 'function' && typeof task.id === 'string' && task.id !== ''
    return (
      <button
        key={`chip-${task.id}`}
        type="button"
        className="orch-taskchip"
        data-state={visual.state}
        data-task-id={task.id}
        data-orch-chip-open={target.kind}
        title={tooltip}
        aria-label={tooltip}
        onClick={clickable ? () => openTask(task) : undefined}
      >
        <span
          className="orch-taskchip-mark"
          style={{ color: TONE_COLOR[visual.tone] || TONE_COLOR.muted }}
          aria-hidden="true"
        >
          <Icon
            name={visual.icon}
            size={12}
            className={visual.className === '' ? undefined : visual.className}
          />
        </span>
        <span className="orch-taskchip-title">{chipVisibleTitle(task.title)}</span>
      </button>
    )
  }
  const more = view.rest > 0
    ? (
        <button
          key="chip-more"
          type="button"
          className="orch-taskchip orch-taskchip--more"
          title={`还有 ${view.rest} 个关联任务`}
          aria-label={`还有 ${view.rest} 个关联任务`}
          onClick={typeof openPanel === 'function' ? openPanel : undefined}
        >{`+${view.rest}`}
        </button>
      )
    : null
  return (
    <div
      className="orch-chips"
      data-orch-chip-row="true"
      data-orch-chip-total={String(view.total)}
    >{[...view.chips.map(chipNode), more]}
    </div>
  )
}

// 启动器面板：侧栏「主会话」点击 → 拉一次快照，优先打开运行中任务最多的协调者会话；
// 没有 running / 快照失败 → 现有 open-main（打开或创建主协调者）。
export function LauncherPanel({ openMain, openSession, clearPanel, readSnapshot }: {
  openMain: () => Promise<OpenMainBody>
  openSession: (sessionId: string) => unknown
  clearPanel: () => unknown
  readSnapshot: () => Promise<PanelSnapshot>
}) {
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)
  const run = useCallback(async () => {
    setError(null)
    try {
      let target = null
      try {
        const snap = typeof readSnapshot === 'function' ? await readSnapshot() : null
        const main = snap !== null && typeof snap === 'object' ? snap.mainSession : undefined
        const ids = Array.isArray(main?.ids) ? main.ids : (typeof main?.id === 'string' ? [main.id] : [])
        target = mostActiveCoordinatorOf(snap?.tasks, ids)
      } catch { target = null }
      if (target !== null) {
        const opened = await openSessionWhenReady(openSession, target.id, { attempts: 1 })
        if (opened.ok === true) {
          clearPanel()
          return
        }
      }
      const body = await openMain()
      // open-main 首次会现建会话，它的目录行经 WebSocket 到达、与 HTTP 结果没有顺序保证：
      // 宿主 retain 会同步抛 unknown session。与开包/自动化同一条等待重试（open-session.js），
      // 否则「点主会话」第一下只会看到失败提示。
      const opened = await openSessionWhenReady(openSession, body.sessionId)
      if (opened.ok !== true) throw new Error(opened.reason === '' ? '宿主不接受这个会话' : opened.reason)
      clearPanel()
    } catch (failure) {
      setError(`打开主会话失败：${errorMessageOf(failure)}`)
    }
  }, [openMain, openSession, clearPanel, readSnapshot])
  useEffect(() => {
    if (started.current) return
    started.current = true
    void run()
  }, [run])
  return (
    <div className="orch-shell orch-launcher">
      <div className="orch-launcher-card">
        <span className="orch-brand-mark"><Icon name="sparkle" size={14} /></span>
        <div className="orch-title">{error === null ? '正在打开主会话…' : '打开主会话失败'}</div>
        {error === null ? <div className="orch-skeleton" style={{ width: 120 }} /> : null}
        {error === null ? null : (
          <button type="button" className="orch-btn orch-btn--primary" onClick={run}>{'重试'}</button>
        )}
      </div>
      {error === null ? null : (
        <div style={{ width: 'min(420px, 100%)' }}><Banner tone="error">{error}</Banner></div>
      )}
    </div>
  )
}

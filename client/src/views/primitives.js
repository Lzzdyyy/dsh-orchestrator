/**
 * 面板共用的只读片段与三个小纯函数（从 client/src/views.js 拆出）：
 * 状态徽标 / 计划四态 / 日历窗口 / 任务引用正文 / 圆点行 / 键值对网格。
 *
 * P2-5（S9′）：渲染收敛——标签兜底、圆点行、键值对这些重复片段各抽一次，卡片 / 抽屉 / 依赖行共用。
 */
import { labelOf, toneOf } from './labels.js'

export function createPrimitives({ h, Badge, Chip, TONE_COLOR, STATUS_LABEL, STATUS_TONE, refSegmentsOf, monthGrid }) {
  // P0-4 计划四态：批准前的三态（运行期只读）才占视觉；approved 正常执行、rejected 已结束都不加小标。
  const PLAN_OPEN_STATES = ['planning', 'waiting_user', 'revising']
  const PLAN_OPEN_BADGE = { planning: '计划中', waiting_user: '计划待批', revising: '修订中' }
  const planOpen = task => task?.planFirst === true && PLAN_OPEN_STATES.includes(task.planState)
  // 日历窗口：当前可见的 42 格（周一起始、固定 6 行）→ 服务端 calendar 端点的时间窗。
  const monthGridRange = anchorMs => {
    const grid = monthGrid(anchorMs)
    const first = grid.cells[0]
    const last = grid.cells[grid.cells.length - 1]
    return { from: first.ms, to: last.ms + 24 * 60 * 60 * 1000 }
  }
  // 状态徽标（卡片 / 抽屉 / 依赖行共用一处口径：文案与 tone 都不在各处抄状态表）。
  const statusBadge = status => (
    <Badge tone={toneOf(STATUS_TONE, status)} title={labelOf(STATUS_LABEL, status)}>
      {labelOf(STATUS_LABEL, status)}
    </Badge>
  )
  // R3：正文里的任务引用（tk-xxxxxx）渲染成「任务名」chip，其余文字原样。
  // 没有引用时直接返回原字符串（零额外节点、不改既有快照的 DOM 形状）。
  // 查表来源：面板快照 tasks（现名 + 同名判定）+ 详情 refs（含已删除的墓碑引用）；
  // 查不到/已删除的引用**原样显示**（logic.js 的 refDisplayOf 负责五种兜底）。
  const RefText = ({ text, tasks, refs }) => {
    const value = typeof text === 'string' ? text : String(text ?? '')
    if (value === '') return value
    const segments = refSegmentsOf(value, { tasks, refs })
    if (!segments.some(segment => segment.type === 'ref')) return value
    return segments.map((segment, index) => {
      if (segment.type !== 'ref') return <span key={`t${index}`}>{segment.text}</span>
      const display = segment.display
      return (
        <Chip
          key={`r${index}`}
          tone={display === null ? 'muted' : display.tone}
          title={display === null ? segment.ref : display.tooltip}
        >{display === null ? segment.ref : display.label}</Chip>
      )
    })
  }
  // 只读圆点行：产物 / 验收检查 / 依赖 / 官方板共用（行内没有动作，按钮由调用方补）。
  const DotRow = ({ tone, children }) => (
    <div className="orch-artifact">
      <span
        className="orch-dot"
        style={{ background: TONE_COLOR[tone] || TONE_COLOR.muted, color: TONE_COLOR[tone] || TONE_COLOR.muted }}
      />
      {children}
    </div>
  )
  // 键值对网格：概览 / 目标状态 / 交接三处共用（键序稳定，值一律字符串化）。
  const KvRows = ({ rows }) => rows.flatMap(([key, value]) => [
    <span key={`${key}:k`} className="orch-kv-key">{key}</span>,
    <span key={`${key}:v`} className="orch-kv-val">{String(value ?? '')}</span>,
  ])
  return { PLAN_OPEN_BADGE, planOpen, monthGridRange, statusBadge, RefText, DotRow, KvRows }
}

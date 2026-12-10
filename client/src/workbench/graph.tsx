/**
 * 组关系图（未发布，只读）：竖直分层 + 干道（最长链）+ 影响面高亮 + 分支色 / 单段 S 曲线。
 * 布局纯函数在 logic.js，这里只把坐标摊成 SVG 边层与绝对定位节点层。
 */
import { useState } from 'react'
import { STATUS_LABEL, TONE_COLOR } from '../constants.ts'
import {
  BRANCH_COLORS, dependencyGraph, displayNameOf, elapsedTextOf, impactOf, planWhenLabel,
} from '../logic.ts'
import type { GraphEdge } from '../logic.ts'
import type { PanelTask } from '../types.ts'
import { statusTone } from './shared.tsx'

// ---- 关系图（未发布，只读）：竖直分层 + 干道（最长链）+ 影响面高亮 + 分支色 / 单段 S 曲线 ----
// 布局纯函数在 logic.js（dependencyGraph / impactOf / elapsedTextOf / BRANCH_COLORS）；
// 这里只把坐标摊成 SVG 边层（一条线 + 两端接点）与绝对定位节点层。
// 只读：节点是 button（点开详情抽屉），边层 pointer-events:none；没有拖拽、没有写动作、没有按钮。
export function GraphView({ tasks, truncated, onOpenDetail }: {
  tasks: PanelTask[]
  truncated?: boolean
  onOpenDetail: (id: string) => unknown
}) {
  // 一个状态（focusId）同时服务「追上游」「拖垮谁」「只看某条链」：hover 与键盘焦点都写它。
  const [focusId, setFocusId] = useState<string | null>(null)
  const layout = dependencyGraph(tasks)
  const at = new Map(layout.nodes.map(node => [node.id, node]))
  const byId = new Map<string, PanelTask>(tasks.map(task => [task.id, task]))
  const main = new Set(layout.mainIds)
  const impact = focusId === null ? null : impactOf(layout, focusId)
  const lit = impact === null ? null : new Set([focusId, ...impact.up, ...impact.down])
  const colorOf = (branch: number) => BRANCH_COLORS[branch % BRANCH_COLORS.length]
  // 说明行（只放「解释」不放术语）：正常情况不出现任何文字，方向与归属靠图自己表达。
  const note = layout.cycleIds.length > 0
    ? `有 ${layout.cycleIds.length} 个任务在循环依赖里，相关连线用红色虚线标出。`
    : layout.missingIds.length > 0
      ? `有 ${layout.missingIds.length} 个前置任务已不存在，连线画不出来。`
      : layout.edges.length === 0
        ? '组内任务还没有互相依赖。'
        : null
  // 层带：每层一条（奇偶交替上底色），纵向取该层节点的包围盒 + 上下半个层距。
  const band = new Map<number, { y: number; bottom: number }>()
  for (const node of layout.nodes) {
    const row = band.get(node.depth)
    band.set(node.depth, row === undefined
      ? { y: node.y, bottom: node.y + node.h }
      : { y: Math.min(row.y, node.y), bottom: Math.max(row.bottom, node.y + node.h) })
  }
  // 边（G2）：直连 = 单段竖直 S 贝塞尔，i = clamp(24, 96, 两接点间距/2)，两端各离卡 6px；
  // 跨层（depth 差 ≥2）/ 夹在同层中间行 / 环的回边 = 右侧通道（x = width - 8，多条 3px 错开），
  // 同样两端离卡 6px。接点用 circle 不用 marker：方向靠「上=前置、下=下游」表达。
  let lane = 0
  const edgeShape = (edge: GraphEdge) => {
    const from = at.get(edge.from)
    const to = at.get(edge.to)
    if (from === undefined || to === undefined) return { direct: false, d: '', x1: 0, y1: 0, x2: 0, y2: 0 }
    const x1 = from.x + from.w / 2
    const y1 = from.y - 6
    const x2 = to.x + to.w / 2
    const y2 = to.y + to.h + 6
    const topRow = from.y === band.get(from.depth)?.y
    const lastRow = to.y + to.h === band.get(to.depth)?.bottom
    if (from.depth - to.depth === 1 && topRow && lastRow) {
      const i = Math.min(96, Math.max(24, (y1 - y2) / 2))
      return { direct: true, d: `M${x1} ${y1}C${x1} ${y1 - i} ${x2} ${y2 + i} ${x2} ${y2}`, x1, y1, x2, y2 }
    }
    const ch = layout.width - 8 - 3 * (lane++ % 3)
    const exit = y1 - (topRow ? 18 : 0)
    const entry = lastRow ? y2 + 4 : to.y - 9
    const tip = lastRow ? y2 : to.y - 6
    return {
      direct: false,
      d: `M${x1} ${y1}C${x1} ${exit} ${ch} ${exit} ${ch} ${exit}C${ch} ${entry} ${ch} ${entry} ${ch} ${entry}C${ch} ${entry} ${x2} ${entry} ${x2} ${tip}`,
      x1,
      y1,
      x2,
      y2: tip,
    }
  }
  const externalCount = layout.nodes.filter(node => byId.get(node.id)?.external === true).length
  return (
    <div className="orch-wb-graphwrap">
      {truncated
        ? <div className="orch-muted">{`组太大，图只画了一部分任务（最多 300 条任务${externalCount > 0 ? '、最多 60 个其它组的前置' : ''}）。`}</div>
        : null}
      <div className="orch-wb-graph" style={{ width: `${layout.width}px`, height: `${layout.height}px` }} role="group" aria-label="组关系图">
        <svg className="orch-wb-gedges" width={layout.width} height={layout.height} aria-hidden="true">
          {[...band].map(([depth, row]) => (
            <rect
              key={`band${depth}`}
              className="orch-wb-gband"
              data-band={depth % 2 === 0 ? 'even' : 'odd'}
              data-depth={depth}
              x={0}
              y={row.y - 12}
              width={layout.width}
              height={row.bottom - row.y + 24}
            />
          ))}
          {layout.edges.map(edge => {
            const shape = edgeShape(edge)
            const color = edge.cycle ? TONE_COLOR.bad : colorOf(at.get(edge.from)?.branch ?? 0)
            const onChain = lit !== null && lit.has(edge.from) && lit.has(edge.to)
            return (
              <g key={`${edge.from}>${edge.to}`}>
                <path
                  className="orch-wb-gedge"
                  data-route={shape.direct ? 'direct' : 'channel'}
                  data-cycle={edge.cycle ? 'true' : 'false'}
                  data-main={main.has(edge.from) && main.has(edge.to) ? 'true' : 'false'}
                  data-focus={focusId !== null && (edge.from === focusId || edge.to === focusId) ? 'true' : 'false'}
                  data-lit={onChain ? 'true' : 'false'}
                  data-dim={lit !== null && !onChain ? 'true' : 'false'}
                  d={shape.d}
                  style={{ stroke: color }}
                />
                <circle className="orch-wb-gjoint" cx={shape.x1} cy={shape.y1} r={edge.from === focusId ? 3 : 2} style={{ fill: color }} />
                <circle className="orch-wb-gjoint" cx={shape.x2} cy={shape.y2} r={edge.to === focusId ? 3 : 2} style={{ fill: color }} />
              </g>
            )
          })}
        </svg>
        {layout.nodes.map(node => {
          const task = byId.get(node.id)
          if (task === undefined) return null
          const external = task.external === true
          // 第二行只放「卡在哪、多急」= 待前置 N + P{priority}；**状态只由 11px 圆点表达**（不印状态字）。
          // 两者都没有时这一行留空（圆点仍在）：卡高固定 76、行高固定 14，所以层级节奏不跳、不需要第三层补位。
          // 状态的可访问性兜底走卡片 title，不新增可见文案；别组来的前置用一句人话说明它来自哪个组。
          const groupName = task.groupName || '未分组'
          const facts = external
            ? (groupName === '未分组' ? '前置在未分组任务上' : `前置在「${groupName}」组`)
            : [
              ['waiting_dep', 'pending'].includes(task.status) && (task.dependencies ?? 0) > 0 ? `待前置 ${task.dependencies}` : '',
              task.priority ? `P${task.priority}` : '',
            ].filter(Boolean).join(' · ')
          const statusLabel = STATUS_LABEL[task.status] || task.status || '未知'
          return (
            <button
              key={node.id}
              type="button"
              className="orch-wb-tcard orch-wb-gnode"
              data-external={external ? 'true' : 'false'}
              data-main={main.has(node.id) ? 'true' : 'false'}
              data-focus={focusId === node.id ? 'true' : 'false'}
              data-dim={lit !== null && !lit.has(node.id) ? 'true' : 'false'}
              style={{
                left: `${node.x}px`,
                top: `${node.y}px`,
                width: `${node.w}px`,
                height: `${node.h}px`,
                borderTopColor: colorOf(node.branch),
              }}
              title={`${task.title} · ${statusLabel}`}
              onMouseEnter={() => setFocusId(node.id)}
              onMouseLeave={() => setFocusId(null)}
              onFocus={() => setFocusId(node.id)}
              onBlur={() => setFocusId(null)}
              onClick={() => onOpenDetail(task.id)}
            >
              <span className="orch-wb-ttitle">{displayNameOf(task, tasks)}</span>
              <span className="orch-wb-gfactline">
                <span
                  className="orch-wb-gdot"
                  role="img"
                  aria-label={statusLabel}
                  style={{ background: TONE_COLOR[statusTone(task.status)] }}
                />
                <span className="orch-wb-gfact">{facts}</span>
              </span>
              <span className="orch-wb-gmeta">
                <span>{external ? '' : elapsedTextOf(task)}</span>
                <span>{external || !task.updatedAt ? '' : `更新 ${planWhenLabel(task.updatedAt)}`}</span>
              </span>
            </button>
          )
        })}
      </div>
      {note === null ? null : <div className="orch-muted">{note}</div>}
    </div>
  )
}

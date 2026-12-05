/**
 * 任务卡与排期控件（从 client/src/workbench.js 拆出）：看板 / 排期右栏 / 组页共用的卡片，
 * 排期控件是键盘与触屏的非拖拽路径。
 */
import { displayNameOf, planWhenLabel } from '../logic.js'
import { DND_TYPE, fromLocalInput, statusTone, toLocalInput } from './shared.js'

export function createTaskCardModule({ React, h, Icon, Chip, statusBadge }) {
  const { useState } = React
  // ---- 排期控件（非拖拽路径：键盘/触屏都能用）----
  // 时间空/非法时「保存」禁用 + title 说明（不再静默 return：点了没反应是最难查的坏交互）。
  const PlanControl = ({ task, onPlan, compact }) => {
    const [open, setOpen] = useState(false)
    const [value, setValue] = useState(() => toLocalInput(task.plannedAt ?? Date.now()))
    const valid = fromLocalInput(value) !== null
    const submit = () => {
      const ms = fromLocalInput(value)
      if (ms === null) return
      onPlan(task.id, ms)
      setOpen(false)
    }
    return (
      <span className="orch-wb-plan">
        <button
          type="button" className={compact ? 'orch-btn orch-btn--quiet orch-btn--sm' : 'orch-btn orch-btn--quiet'}
          onClick={() => { setValue(toLocalInput(task.plannedAt ?? Date.now())); setOpen(!open) }}
          title={task.plannedAt ? '修改排期' : '排到某天'}
          aria-expanded={open}
        >
          <Icon name="calendar" size={12} />{task.plannedAt ? planWhenLabel(task.plannedAt) : '排期'}
        </button>
        {open
          ? (
              <span className="orch-wb-planform">
                <input
                  type="datetime-local" className="orch-input" value={value} aria-label="排期时间"
                  onChange={event => setValue(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit() } }}
                />
                <button
                  type="button" className="orch-btn orch-btn--primary orch-btn--sm"
                  disabled={!valid}
                  title={valid ? '保存这条排期' : '先选一个时间再保存'}
                  onClick={submit}
                >{'保存'}</button>
                {task.plannedAt
                  ? <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={() => { onPlan(task.id, null); setOpen(false) }}>{'清除'}</button>
                  : null}
                <button type="button" className="orch-btn orch-btn--quiet orch-btn--sm" onClick={() => setOpen(false)}>{'取消'}</button>
              </span>
            )
          : null}
      </span>
    )
  }

  const TaskCard = ({ task, tasks, onOpenDetail, onPlan, draggable }) => (
    <div
      className="orch-wb-tcard"
      data-tone={statusTone(task.status)}
      draggable={draggable === true}
      onDragStart={draggable === true
        ? event => { event.dataTransfer.setData(DND_TYPE, task.id); event.dataTransfer.effectAllowed = 'move' }
        : undefined}
    >
      <button type="button" className="orch-wb-ttitle" onClick={() => onOpenDetail(task.id)} title={task.title}>
        {displayNameOf(task, tasks)}
      </button>
      <div className="orch-wb-tmeta">
        {statusBadge(task.status)}
        {task.plannedAt ? <Chip title="计划日"><Icon name="clock" size={10} />{planWhenLabel(task.plannedAt)}</Chip> : null}
        {task.priority ? <Chip title="优先级">{`P${task.priority}`}</Chip> : null}
        {task.dependencies > 0 ? <Chip title="依赖数">{`依赖 ${task.dependencies}`}</Chip> : null}
        {task.artifactCount > 0 ? <Chip title="产物数">{`产物 ${task.artifactCount}`}</Chip> : null}
        {task.question ? <Chip tone="warn" title={task.question}>{'等你回答'}</Chip> : null}
        {task.planFirst === true && ['planning', 'waiting_user', 'revising'].includes(task.planState) ? <Chip tone="warn">{'计划待批'}</Chip> : null}
        {task.worktreeState && task.worktreeState !== 'none' ? <Chip title={task.worktreeBranch || ''}>{'隔离'}</Chip> : null}
      </div>
      <div className="orch-wb-tfoot">
        <span className="orch-msg-at">{`更新 ${task.updatedAt ? planWhenLabel(task.updatedAt) : '-'}`}</span>
        <span className="orch-wb-grow" />
        {task.canPlan === false ? null : <PlanControl task={task} onPlan={onPlan} compact />}
      </div>
    </div>
  )
  return { PlanControl, TaskCard }
}

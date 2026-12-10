/**
 * 自动化页（从 client/src/workbench.js 拆出）：只读镜像列表 + 「创建自动化」入口（预填提示词交给协调者）。
 */
import { useState } from 'react'
import { automationStateLabel, planWhenLabel } from '../logic.ts'
import { Badge, Banner, EmptyState, Icon, SkeletonList } from '../ui.tsx'
import { ConfirmDialog } from '../views/confirm-dialog.tsx'
import { CONFIRM_COPY } from '../views/confirm-copy.ts'
import type { ResourceState } from '../views/tasks-panel/store.ts'
import type { AutomationsBody } from '../api.ts'

// 自动化（0.33.0）：创建入口收敛为**一个按钮**，对齐 DSH 官方「在会话中创建」。
// 面板不再自己调 schedule 接口建任务：点按钮 → 打开唯一主会话 + 预填提示词 → 由协调者在该会话里
// 用官方 schedule_create 创建（默认绑定主会话）。右侧自定义表单（绑定对象/触发方式/星期/标题/
// 到点做什么/授权勾选）整块删除：现在只有「全部任务（收件箱巡检）」一种范围语义，写在提示词里。
// 列表仍只读本插件的镜像表（宿主任务请去官方「自动化任务」页看，入口在卡尾）。
// 0.37.0：卡头只留主操作（创建）；行压到 56 高两段；删除走 ConfirmDialog（不再一点就删）。
export function AutomationsPage({ state, busy, onReload, onCreate, onOpenSchedules, onOpenSession, onToggle, onDelete }: {
  state: ResourceState<AutomationsBody>
  busy: boolean
  onReload: () => unknown
  onCreate: () => unknown
  onOpenSchedules?: (() => unknown) | null
  onOpenSession: (sessionId: unknown) => unknown
  onToggle: (id: string, active: boolean) => unknown
  onDelete: (id: string) => unknown
}) {
  const [deleteId, setDeleteId] = useState<string | null>(null)
  if (state.data === null) {
    return <SkeletonList rows={3} />
  }
  const data = state.data
  const rows = data.rows || []
  const creatable = data.available === true && typeof onCreate === 'function'
  const disabledReason = '当前宿主没有自动化服务：装 @deepseek-ai/dsh-tool-schedule 并彻底重启 DSH'
  return (
    <div className="orch-wb-page orch-wb-automations">
      {data.available !== true
        ? (
            <Banner tone="notice" icon="alert">
              {'当前宿主没有自动化服务：本页只读，已记录的自动化不会触发。'}
            </Banner>
          )
        : null}
      {state.error !== null
        ? <Banner tone="error" icon="alert" action={<button type="button" className="orch-btn orch-btn--sm" onClick={onReload}>{'重试'}</button>}>{`自动化读取失败：${state.error}`}</Banner>
        : null}
      <section className="orch-wb-card">
        <header className="orch-wb-cardhead">
          <span className="orch-wb-cardtitle">{'已配置'}</span>
          <span className="orch-muted">{`${rows.length} 条`}</span>
          <span className="orch-wb-grow" />
          <button
            type="button" className="orch-btn orch-btn--ghost orch-btn--sm orch-wb-refresh"
            onClick={onReload}
            title="重新拉取自动化列表"
          >
            <Icon name="refresh" size={12} />
            <span>{'刷新'}</span>
          </button>
          {typeof onOpenSchedules === 'function'
            ? (
                <button
                  type="button" className="orch-btn orch-btn--ghost orch-btn--sm orch-wb-official"
                  onClick={onOpenSchedules}
                  title="官方「自动化任务」页：会话里创建的自动化都在这里（可手动创建、暂停、删除）"
                >
                  <Icon name="external" size={12} />
                  <span>{'官方自动化任务页'}</span>
                </button>
              )
            : null}
          <button
            type="button" className="orch-btn orch-btn--primary orch-btn--lg"
            data-orch-create-automation=""
            disabled={!creatable || busy}
            onClick={onCreate}
            title={creatable ? '打开协调者会话（优先当前会话）并预填提示词：由协调者用官方 schedule_create 创建，到期投给该会话' : disabledReason}
          >
            <Icon name="plus" size={14} />
            {'创建自动化'}
          </button>
        </header>
        {rows.length === 0
          ? <EmptyState icon="bolt" title="还没有自动化" hint="在协调者会话里写清要做什么、什么时候。" />
          : (
              <ul className="orch-wb-autolist">
                {rows.map(row => (
                  <li key={row.id} className="orch-wb-autorow">
                    <div className="orch-wb-automain">
                      <div className="orch-wb-autotitle">
                        {row.title}
                        <Badge tone={row.active ? 'info' : 'muted'}>{row.active ? '启用' : '已暂停'}</Badge>
                        {row.hostMissing ? <Badge tone="bad">{'宿主侧已不存在'}</Badge> : null}
                        {row.targetMissing ? <Badge tone="warn" title="绑定的会话已不是协调者：到期不会处理，请改指或删除">{'目标会话已不是协调者'}</Badge> : null}
                      </div>
                      <div className="orch-wb-autometa">
                        <span>{row.kind === 'group' ? `组 ${row.refId ?? ''}` : row.kind === 'task' ? `任务 ${row.refLabel || row.refId || ''}` : '全部任务'}</span>
                        <span>{row.timingText}</span>
                        <span>{automationStateLabel(row)}</span>
                        {row.lastDeliveryAt ? <span>{`最近投递 ${planWhenLabel(row.lastDeliveryAt)}`}</span> : null}
                      </div>
                      <details className="orch-wb-details">
                        <summary className="orch-btn orch-btn--ghost orch-btn--sm orch-wb-details-summary">
                          <Icon name="chevron" size={12} className="orch-wb-details-caret" />
                          <span className="orch-wb-details-label orch-wb-details-label--closed">{'查看到期话术'}</span>
                          <span className="orch-wb-details-label orch-wb-details-label--open">{'收起到期话术'}</span>
                        </summary>
                        <pre className="orch-pre orch-wb-prompt">{row.prompt}</pre>
                      </details>
                    </div>
                    <div className="orch-wb-autoactions">
                      {typeof onOpenSession === 'function' && typeof row.targetSession === 'string' && row.targetSession !== ''
                        ? (
                            <button
                              type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
                              onClick={() => onOpenSession(row.targetSession)}
                              title="打开这条自动化绑定的会话"
                            >
                              <Icon name="external" size={12} />
                              <span>{'打开'}</span>
                            </button>
                          )
                        : null}
                      <button
                        type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
                        disabled={data.available !== true || busy}
                        title={data.available !== true ? disabledReason : (row.active ? '暂停这条自动化' : '恢复这条自动化')}
                        onClick={() => onToggle(row.id, !row.active)}
                      >{row.active ? '暂停' : '恢复'}</button>
                      <button
                        type="button" className="orch-btn orch-btn--quiet orch-btn--sm orch-btn--danger"
                        disabled={data.available !== true || busy}
                        title={data.available !== true ? disabledReason : '删除这条自动化（需要二次确认）'}
                        onClick={() => setDeleteId(row.id)}
                      >{'删除'}</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
      </section>
      {deleteId === null
        ? null
        : (
            <ConfirmDialog
              title={CONFIRM_COPY.automation[0]}
              note={CONFIRM_COPY.automation[1]}
              confirmLabel="确认删除"
              danger
              busy={busy}
              onConfirm={() => { const id = deleteId; setDeleteId(null); onDelete(id) }}
              onCancel={() => setDeleteId(null)}
            />
          )}
    </div>
  )
}

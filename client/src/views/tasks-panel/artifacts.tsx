/**
 * 产物库（A4，按视图拆出）：按项目/日期分组 + 行内预览 + 复制路径 + 打开子会话。
 *
 * 数据与加载态在 store（由 use-artifacts.js 写入），分组方式与行内预览是纯 UI 状态；
 * 「重新加载 / 复制路径 / 打开会话 / 开详情 / 右侧栏预览」由根组件按组件嵌套传进来。
 */
import { STATUS_LABEL, TONE_COLOR } from '../../constants.ts'
import { groupArtifacts, timeLabel } from '../../logic.ts'
import { Banner, Chip, EmptyState, Icon, SkeletonList } from '../../ui.tsx'
import { labelOf } from '../labels.ts'
import { artifactItemsOf } from './selectors.ts'
import { setArtifactGroup, usePanel } from './store.ts'
import type { PanelActions } from './actions.ts'
import type { ArtifactItem, PreviewData } from '../../types.ts'

  // ---- 产物库（A4）：按项目/日期分组 + 预览 + 复制路径 + 打开子会话 ----
export function ArtifactView({ actions }: { actions: PanelActions }) {
  const { artifactData, artifactError, artifactLoading, artifactGroup, preview } = usePanel()
  const { loadArtifacts, copyPath, open, openDetail, previewInSidebar } = actions
  const artifactItems = artifactItemsOf(artifactData)
  // 预览体只算内容，外壳统一包一次（原来 5 个分支各包一层 .orch-preview）。
  const previewBody = () => {
    if (preview === null) return null
    if (preview.loading === true) {
      return [
        <div key="loading" className="orch-muted">{'加载预览…'}</div>,
        <div key="skeleton" className="orch-skeleton" style={{ width: '72%' }} />,
      ]
    }
    if (preview.error !== null) return <Banner tone="error">{`预览失败：${preview.error}`}</Banner>
    const data: PreviewData = preview.data ?? {}
    if (data.kind === 'text') {
      return [
        <div key="size" className="orch-muted">{`${data.size ?? 0} 字节${data.truncated === true ? '（仅显示前 64 KiB）' : ''}`}</div>,
        <pre key="text" className="orch-pre">{data.text === '' ? '（空文件）' : data.text}</pre>,
      ]
    }
    if (data.kind === 'directory') {
      return <Banner tone="notice" icon="folder">{'这是目录，不能预览内容；复制路径后在文件管理器打开。'}</Banner>
    }
    if (data.kind === 'binary') {
      return <Banner tone="notice" icon="alert">{'二进制文件，不能按文本预览；复制路径后在本地打开。'}</Banner>
    }
    return <div className="orch-muted">{'没有可预览的内容。'}</div>
  }
  const previewBlock = () => preview === null ? null : <div className="orch-preview">{previewBody()}</div>

  // 路径拆成「文件名 + 目录」两行：长绝对路径整段塞进 flex 会被 anywhere 折成竖条，
  // 文件名又是扫列表时最需要先看到的部分。目录只显示一行省略，完整路径留在 title。
  const artifactPathParts = (value: unknown) => {
    const text = typeof value === 'string' ? value : ''
    const trimmed = text.length > 1 ? text.replace(/[\\/]+$/, '') : text
    const at = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
    if (at <= 0 || at >= trimmed.length - 1) return { name: text, dir: '' }
    return { name: trimmed.slice(at + 1), dir: trimmed.slice(0, at) }
  }

  const artifactRow = (item: ArtifactItem) => {
    const key = `${item.taskId}:${item.path}`
    const parts = artifactPathParts(item.path)
    return (
      <article key={key} className="orch-artifact-row" data-missing={item.exists === false ? 'true' : 'false'}>
        <span
          className="orch-dot orch-artifact-dot"
          style={{ background: TONE_COLOR[item.exists === false ? 'bad' : 'good'], color: TONE_COLOR[item.exists === false ? 'bad' : 'good'] }}
        />
        <div className="orch-artifact-main">
          <div className="orch-artifact-titleline">
            <span className="orch-artifact-name" title={item.path}>{parts.name}</span>
            {item.exists === false ? <Chip tone="bad">{'未找到'}</Chip> : null}
          </div>
          {parts.dir === '' ? null : <div className="orch-artifact-dir" title={item.path}>{parts.dir}</div>}
          <div className="orch-artifact-subline">
            <Chip title="来源任务">{`${item.title || item.taskId}${item.status ? ` · ${labelOf(STATUS_LABEL, item.status)}` : ''}`}</Chip>
            {item.label ? <span className="orch-artifact-label" title={item.label}>{item.label}</span> : null}
            <span className="orch-msg-at">{timeLabel(item.at)}</span>
          </div>
        </div>
        <div className="orch-artifact-actions">
          {/* 产物库这一行本身能渲染行内预览，所以右侧栏不可用时退到这里（inlineFallback）。 */}
          <button
            type="button" className="orch-btn orch-btn--ghost orch-btn--sm"
            disabled={item.exists === false}
            onClick={() => void previewInSidebar(item.taskId, item.path, true)}
          >{'预览'}</button>
          <button
            type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
            onClick={() => void copyPath(item.path)}
          >{'复制路径'}</button>
          {item.childSessionId
            ? (
                <button
                  type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
                  onClick={() => open(item.childSessionId)}
                >{'打开子会话'}</button>
              )
            : null}
          <button
            type="button" className="orch-btn orch-btn--quiet orch-btn--sm"
            onClick={() => void openDetail(item.taskId)}
          >{'详情'}</button>
        </div>
        {/* 回退：右侧栏不可用时 previewInSidebar 会退到行内预览，这里渲染它的内容。 */}
        {preview !== null && preview.key === key ? previewBlock() : null}
      </article>
    )
  }

  if (artifactData === null) {
    if (artifactError !== null) {
      return (
        <Banner
          tone="error" icon="alert"
          action={
            <button
              type="button" className="orch-btn orch-btn--sm"
              onClick={() => void loadArtifacts(undefined)}
            >{'重新加载'}</button>
          }
        >{`产物加载失败：${artifactError}`}</Banner>
      )
    }
    return artifactLoading
      ? <SkeletonList rows={3} />
      : <EmptyState icon="folder" title="产物库还没加载" hint="点「刷新」重新拉取产物库。" />
  }
  return (
    <div className="orch-stack orch-stack--md">
      <div className="orch-artifact-toolbar">
        <span className="orch-artifact-count">
          <Icon name="folder" size={13} />
          <b>{artifactItems.length}</b>
          {` 个产物${artifactError !== null ? '（刷新失败，显示上次结果）' : ''}`}
        </span>
        <div className="orch-seg">
          <button
            type="button" className="orch-seg-item"
            data-active={artifactGroup === 'project' ? 'true' : 'false'}
            onClick={() => setArtifactGroup('project')}
          >{'按项目'}</button>
          <button
            type="button" className="orch-seg-item"
            data-active={artifactGroup === 'date' ? 'true' : 'false'}
            onClick={() => setArtifactGroup('date')}
          >{'按日期'}</button>
        </div>
      </div>
      {artifactError !== null ? <Banner tone="error" icon="alert">{`产物加载失败：${artifactError}`}</Banner> : null}
      {artifactItems.length === 0
        ? (
            <EmptyState
              icon="folder"
              title="还没有产物"
              hint="还没有产物。任务 done 时会自动收集改动文件；也可以显式传 task_report.artifacts。"
            />
          )
        : (
            <div className="orch-stack orch-stack--lg">
              {groupArtifacts(artifactItems, artifactGroup).map(([name, rows]) => (
                <section key={`${artifactGroup}:${name}`} className="orch-group">
                  <div className="orch-group-head">
                    <span className="orch-group-title">{name}</span>
                    <span className="orch-muted">{`${rows.length} 个`}</span>
                  </div>
                  <div className="orch-artifact-rows">{rows.map(artifactRow)}</div>
                </section>
              ))}
            </div>
          )}
    </div>
  )
}

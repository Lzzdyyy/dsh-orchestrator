/**
 * 三段式任务面板（按视图拆分后的根组件）。
 *
 * 根组件只做三件事：1) 从 store 读状态；2) 把宿主注入的 props 闭包成动作包 `actions`，按组件嵌套
 * 下发给各视图（视图自己不碰宿主）；3) 渲染 shell（顶栏 / 工作台主体 / 抽屉层 / 确认弹层）。
 * 展示片段在 `tasks-panel/{chrome,task-list,artifacts,drawer,workbench-pages,confirm,controls,sections}.js`，
 * 副作用（轮询 / 拉取 / 存储 / 监听 / 订阅）在 `tasks-panel/use-*.js`。
 *
 * React 直接从宿主平台模块表 import（构建里 react 是 external，见 vite.client.config.mjs）；
 * 常量 / 纯逻辑 / API / 展示组件直接 import，不再由 client.js 用工厂参数透传。
 */
import { useCallback, useRef } from 'react'
import {
  archiveGroup, deleteAutomation, openMainOnce, panelAction, readDetail, readPreview, readSnapshot,
  saveGroup, setPlan, toggleAutomation,
} from '../api.js'
import { AUTOMATION_CREATE_PROMPT, STATUS_LABEL } from '../constants.js'
import { composerDecisions, coordinatorSummaryOf, panelJumpTargetOf } from '../logic.js'
// 打开「刚创建出来的会话」的等待/重试（与开包会话同一条路；宿主 retain 只认已进会话目录的 id）。
import { openSessionWhenReady } from '../open-session.js'
import { labelOf } from './labels.js'
import { Alerts, Topbar } from './tasks-panel/chrome.js'
import { PanelConfirm } from './tasks-panel/confirm.js'
import { Drawer } from './tasks-panel/drawer.js'
import { tasksOf } from './tasks-panel/selectors.js'
import {
  detailLoadingOf, setActionError, setActionNotice, setBusy, setConfirm, setCopyNotice, setDetail,
  setDetailError, setDetailTaskId, setFocusNotice, setGroupId, setOpenedMain, setOpeningMain, setPage,
  setPreview, setRefreshing, setResource, setSnapshot, setSnapshotError, setWbBusy, usePanel,
} from './tasks-panel/store.js'
// 副作用隔离：轮询 / 拉取 / 存储 / 事件监听 / 外部订阅都在 hooks 里，组件体只管渲染与派发回调。
import { useArtifacts } from './tasks-panel/use-artifacts.js'
import { useEscapeKey, useFocusRequest, useNoticeSource } from './tasks-panel/use-external-signals.js'
import { useSnapshotPoll } from './tasks-panel/use-snapshot-poll.js'
import { useWorkbenchData } from './tasks-panel/use-workbench-data.js'
import { WorkbenchNav, WorkbenchPage } from './tasks-panel/workbench-pages.js'

export function TasksPanel({ openSession, openArtifactPreview, focus, notice, prefillDraft, openSchedules, readSessionId, readPanelSource, dropCoordinator }) {
  // 状态单源在 tasks-panel/store.js（拆视图后顶栏 / 列表 / 抽屉 / 弹层都要读同一份）。
  const panel = usePanel()
  const {
    snapshot, filter, detail, detailTaskId, detailError, preview,
    page, groupId, monthAnchor, openingMain, wbBusy, artifactData,
  } = panel
  // 抽屉加载态是派生态（有任务 id、无正文、无错误），不单独存一份再各处同步。
  const detailLoading = detailLoadingOf(panel)
  // 当前会话 id（0.36.0 列出「本会话是否协调者」需要）：宿主没注入 readSessionId 时按未知处理。
  const sessionIdNow = () => (typeof readSessionId === 'function' ? readSessionId() : undefined)
  // 同一 (动作, 任务) 只允许一个请求在途：双击不会发两条 stop/retry/message。
  const inFlight = useRef(new Set())
  // 详情请求序号：慢响应不能覆盖后点开的另一个任务。
  const detailSeq = useRef(0)
  const tasks = tasksOf(snapshot)

  const load = useCallback(async (signal) => {
    try {
      const next = await readSnapshot(signal)
      setSnapshot(next)
      setSnapshotError(null)
      return true
    } catch (failure) {
      if (signal === undefined || !signal.aborted) setSnapshotError(String((failure && failure.message) || failure))
      return false
    }
  }, [])

  // 快照轮询（2s + 失败退避）的定时器收在 use-snapshot-poll.js。
  useSnapshotPoll(load)

  // ---- 工作台 v1（P11）：五份数据源（组 / 组详情 / 日历 / 自动化 / 复盘）的轮询与存储在 use-workbench-data.js ----
  const { loadGroups, loadGroup, loadCalendar, loadAutomations, loadReview } = useWorkbenchData()
  // 产物库（按筛选拉取 + 取消）收在 use-artifacts.js。
  const { loadArtifacts } = useArtifacts()

  // 工作台写动作：统一 busy / 错误通道，成功后按影响面刷新对应数据源。
  const runWorkbench = async (work, after) => {
    setWbBusy(true)
    setActionError(null)
    setActionNotice(null)
    try {
      const result = await work()
      if (after !== undefined) await after(result)
      return result
    } catch (failure) {
      setActionError(String((failure && failure.message) || failure))
      return null
    } finally {
      setWbBusy(false)
    }
  }

  const renameGroup = (id, name) => runWorkbench(
    () => saveGroup({ id, name }),
    async () => {
      await loadGroups()
      if (groupId === id) await loadGroup(id)
      setActionNotice('组名已更新（组键不变，任务与 worktree 复用不受影响）')
    },
  )
  const setGroupArchived = (id, archived) => runWorkbench(
    () => archiveGroup(id, archived),
    async () => {
      await loadGroups()
      if (groupId === id) await loadGroup(id)
      setActionNotice(archived ? '组已归档（任务与产物都没动）' : '组已取消归档')
    },
  )
  const planTask = (taskId, plannedAt) => runWorkbench(
    () => setPlan(taskId, plannedAt),
    async () => {
      await load()
      if (page === 'schedule') await loadCalendar(monthAnchor)
      if (page === 'group') await loadGroup(groupId)
      setActionNotice(plannedAt === null ? '已清除排期' : '已排期（只改计划日，不改任务状态）')
    },
  )
  // 自动化创建（0.33.0 起对齐 DSH 官方「在会话中创建」）：面板不自己建任务。
  // 流程：确定目标协调者会话 → 打开它 → 把提示词写进它的输入框
  // （conversation.input.requestDraftInitialization，官方会话创建用的同一入口）→ 用户补一句后发送，
  // 由该协调者调官方 schedule_create 创建（target:this_session = 该协调者）。
  // 0.36.0（用户拍板决策 4）：**绑创建它的协调者**——当前会话就是名单成员时用它；否则打开主协调者。
  // prefillDraft 由 client.js 注入（返回是否写入成功）；注入缺失时只打开会话并如实提示。
  const createAutomationEntry = async () => {
    if (wbBusy) return
    setWbBusy(true)
    try {
      const currentId = sessionIdNow()
      const self = coordinatorSummaryOf(snapshot, currentId)
      let sessionId = self.isSelf ? currentId : undefined
      if (typeof sessionId !== 'string' || sessionId === '') {
        const body = await openMainOnce()
        sessionId = body?.sessionId
      }
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('宿主没返回会话编号')
      // 刚建出来的会话可能还没进客户端会话目录 → 宿主 retain 会同步抛 unknown session。
      // 与开包会话同一条等待/重试（open-session.js），不在这里另写一套。
      const opened = await openSessionWhenReady(openSession, sessionId)
      if (opened.ok !== true) throw new Error(opened.reason === '' ? '宿主不接受这个会话' : opened.reason)
      setActionError(null)
      let prefilled = false
      try {
        prefilled = typeof prefillDraft === 'function' ? prefillDraft(sessionId, AUTOMATION_CREATE_PROMPT) === true : false
      } catch { prefilled = false }
      setActionNotice(prefilled
        ? '已打开协调者会话并预填提示词：补一句「做什么、什么时候」后发送，协调者会用官方 schedule_create 创建（到期投给该会话）'
        : '协调者会话已打开。提示词没能自动预填，请直接说明要创建什么自动化（到期只投该会话）')
    } catch (failure) {
      setActionNotice(null)
      setActionError(`打开会话失败：${String((failure && failure.message) || failure)}`)
    } finally {
      setWbBusy(false)
    }
  }
  const switchAutomation = (id, active) => runWorkbench(
    () => toggleAutomation(id, active),
    async () => {
      await loadAutomations()
      setActionNotice(active ? '自动化已恢复' : '自动化已暂停')
    },
  )
  const removeAutomation = id => runWorkbench(
    () => deleteAutomation(id),
    async result => {
      await loadAutomations()
      setActionNotice(result?.note ?? '自动化已删除')
    },
  )

  const openGroup = id => {
    setGroupId(id)
    setResource('group', { data: null, error: null })
    setPage('group')
  }

  const refresh = async () => {
    setRefreshing(true)
    await load(undefined)
    if (filter === 'artifacts') await loadArtifacts(undefined)
    setRefreshing(false)
  }

  const open = id => {
    if (typeof id !== 'string' || id === '') return
    try {
      openSession(id)
      setActionError(null)
    } catch (failure) {
      setActionError(`打开会话失败：${String((failure && failure.message) || failure)}`)
    }
  }

  const handleOpenMain = async () => {
    // 双击会并发两次 open-main；主会话创建没有互斥，客户端先自己挡一层。
    if (openingMain) return
    setOpeningMain(true)
    setOpenedMain(false)
    try {
      // 定序（用户 2026-12-05 拍板）：来源会话 → 运行中任务最多 → 主协调者。
      const summary = coordinatorSummaryOf(snapshot, sessionIdNow())
      const target = panelJumpTargetOf({
        source: typeof readPanelSource === 'function' ? readPanelSource() : null,
        current: sessionIdNow(),
        coordinatorIds: summary.ids,
        tasks: snapshot?.tasks,
      })
      if (target.kind !== 'primary') {
        // 已在宿主会话目录里的老会话，不需要「新建后等目录」的重试窗口。
        const opened = await openSessionWhenReady(openSession, target.sessionId, { attempts: 1 })
        if (opened.ok === true) {
          setActionError(null)
          setOpenedMain(true)
          return
        }
      }
      const body = await openMainOnce()
      // 刚建出来的会话可能还没进客户端会话目录 → retain 抛 unknown session；与启动器同一套等待重试。
      const opened = await openSessionWhenReady(openSession, body.sessionId)
      if (opened.ok !== true) {
        setActionError(`打开主会话失败：${opened.reason === '' ? '宿主不接受这个会话' : opened.reason}`)
        return
      }
      setActionError(null)
      // 静态提示（不做 mainView 检测）：Bot 模式下主视图其实已切，错位的是 ds-bot 的皮肤/输入框。
      setOpenedMain(true)
    } catch (failure) {
      setActionError(`打开主会话失败：${String((failure && failure.message) || failure)}`)
    } finally {
      setOpeningMain(false)
    }
  }

  // 0.36.0：本会话退出协调者名单（面板「主会话」行的两步确认按钮）。
  // 只改名单：任务记录/任务/历史都不动；删首位时服务端会让下一位升主。
  const leaveCoordinator = async () => {
    const sessionId = sessionIdNow()
    if (typeof sessionId !== 'string' || sessionId === '') return setActionError('读不到当前会话：刷新后重试。')
    try {
      await dropCoordinator(sessionId)
      setConfirm(null)
      setActionError(null)
      setActionNotice('本会话已退出协调者名单（任务与记录不受影响）')
      await refresh()
    } catch (failure) {
      setActionError(`退出协调者失败：${String((failure && failure.message) || failure)}`)
    }
  }

  // 抽屉打开：先清旧内容再拉详情（骨架屏），并按时序丢弃过期响应。
  const openDetail = async id => {
    if (typeof id !== 'string' || id === '') return
    const turn = ++detailSeq.current
    setDetailTaskId(id)
    setDetail(null)
    setDetailError(null)
    setCopyNotice(null)
    setConfirm(null)
    try {
      const body = await readDetail(id)
      if (turn !== detailSeq.current) return
      setDetail(body)
    } catch (failure) {
      if (turn !== detailSeq.current) return
      setDetailError(`详情加载失败：${String((failure && failure.message) || failure)}`)
    }
  }

  const closeDetail = () => {
    detailSeq.current += 1
    setDetail(null)
    setDetailError(null)
    setDetailTaskId(null)
    setCopyNotice(null)
    setConfirm(null)
    // 降级提示只属于这一次「chip 点击 → 抽屉」，关掉抽屉就该收走（见下面的 focusNotice）。
    setFocusNotice(null)
  }

  // 抽屉打开时按 Esc 关闭（与平台菜单一致的习惯）——监听收在 use-external-signals.js。
  const drawerOpen = detailLoading || detail !== null || detailError !== null
  useEscapeKey(drawerOpen, closeDetail)

  // 关联任务 chip 的「打开并定位」：一次性请求由 use-focus-request 消费（挂载时 take 一次），
  // 这里只决定拿到 { id, notice, context } 之后做什么。notice 是降级原因（点了「跳子会话」但宿主
  // 不认那个会话 id）：跟着同一次请求显示在抽屉顶部，关掉抽屉即清空，不残留到下一次打开面板。
  useFocusRequest(focus, ({ id, notice: text, context }) => {
    if (typeof text === 'string' && text !== '') setFocusNotice(text)
    // 工作台 v1：chip 只带任务 id，有 groupId 上下文时直接落到组工作台（而不是总览列表）。
    if (context !== null && typeof context === 'object' && typeof context.groupId === 'string' && context.groupId !== '') {
      setGroupId(context.groupId)
      setResource('group', { data: null, error: null })
      setPage('group')
    }
    if (typeof id === 'string' && id !== '') void openDetail(id)
  })

  // t-a79e12d8：「新建协调者会话」后客户端没跳过去（宿主拒绝/没有 openSession）时的可读提示。
  // 面板已挂载 → 订阅即时收到；刚被切过来（未挂载）→ 挂载时 take 一次。两者都落到同一条 banner。
  useNoticeSource(notice, setActionNotice)

  // 产物路径复制：优先 Clipboard API，老宿主退回 textarea + execCommand；都不行就报可读错误。
  const copyPath = async path => {
    const value = String(path ?? '')
    if (value === '') return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value)
      } else if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const copied = document.execCommand('copy')
        document.body.removeChild(area)
        if (!copied) throw new Error('浏览器拒绝写入剪贴板')
      } else {
        throw new Error('当前环境不支持剪贴板')
      }
      setActionError(null)
      setCopyNotice(`已复制路径：${value}`)
    } catch (failure) {
      setCopyNotice(null)
      setActionError(`复制路径失败：${String((failure && failure.message) || failure)}`)
    }
  }

  // 预览：同一行再点一次收起；请求带 key，避免慢响应覆盖后来点的另一行。
  const togglePreview = async (taskId, path) => {
    const key = `${taskId}:${path}`
    if (preview !== null && preview.key === key && preview.loading !== true) {
      setPreview(null)
      return
    }
    setPreview({ key, loading: true, data: null, error: null })
    try {
      const data = await readPreview(taskId, path)
      setPreview(current => current !== null && current.key === key ? { key, loading: false, data, error: null } : current)
    } catch (failure) {
      const message = String((failure && failure.message) || failure)
      setPreview(current => current !== null && current.key === key ? { key, loading: false, data: null, error: message } : current)
    }
  }

  // 服务端 preview 端点只读「本任务已登记产物」（panel-actions.js 先查 task.artifacts 再读盘）。
  // 右侧栏链路是宿主直接读文件、不过这道校验，所以等价校验挪到前端：只允许预览台账下发给面板的产物路径。
  // 三个来源都是服务端下发的（快照卡片 / 产物库 / 详情抽屉），并起来就是「已登记」的等价集合。
  const isRegisteredArtifact = path => typeof path === 'string' && path !== '' && [
    ...tasks.flatMap(task => Array.isArray(task.artifacts) ? task.artifacts : []),
    ...(Array.isArray(artifactData?.items) ? artifactData.items : []),
    ...(Array.isArray(detail?.task?.artifacts) ? detail.task.artifacts : []),
  ].some(item => item?.path === path)

  // 预览：优先在会话右侧栏打开（宿主 dockkit 的 file Tab，Markdown/代码/图片/PDF/Office 都有渲染器）。
  // 只有「产物库」那一行有就地渲染的位置（inlineFallback=true），能退回旧 preview 端点；
  // 卡片/抽屉里没有可渲染的位置，只提示并给出手动路径，不假装成功。
  //
  // 提示的落点跟着失败路径走（P1-1）：openArtifactPreview 已在返回前把面板切回来（若是它切的），
  // 所以这里的 setActionNotice 一定落在还活着的面板上；它没切过面板就说明失败发生在切换之前，面板本来就在。
  const previewInSidebar = async (taskId, path, inlineFallback = false) => {
    if (!isRegisteredArtifact(path)) {
      setActionNotice('这个路径不是本任务的已登记产物，不能预览；先「复制路径」再本地打开')
      return
    }
    const opened = openArtifactPreview(path)
    if (opened.ok === true) {
      setPreview(null)
      setActionError(null)
      return
    }
    // 失败原因分四档，提示要能区分：缺侧栏服务 / 没会话 id / 路径非法 / 宿主拒绝（含原始 message）。
    const why = opened.reason === 'sidebar-missing'
      ? '当前宿主没有右侧栏预览能力'
      : opened.reason === 'no-session'
        ? '拿不到当前会话，无法定位预览作用域'
        : opened.reason === 'bad-path'
          ? '这条产物路径不可用'
          : `宿主拒绝打开${opened.message === undefined ? '' : `：${opened.message}`}`
    if (inlineFallback === true) {
      setActionNotice(`右侧栏不可用（${why}），已改为行内预览`)
      await togglePreview(taskId, path)
      return
    }
    setActionNotice(`右侧栏不可用（${why}）：到「产物」页可看行内预览，或先「复制路径」再本地打开`)
  }

  const runPanel = async (endpoint, id, extra = {}, origin) => {
    const key = `${endpoint}:${id}`
    if (inFlight.current.has(key)) return
    inFlight.current.add(key)
    setBusy(key)
    setActionError(null)
    setActionNotice(null)
    setConfirm(null)
    try {
      const scope = origin?.scope ?? panel.decisionScope
      if (scope && (endpoint === 'close' || endpoint === 'decision-release')) {
        const next = await readSnapshot()
        setSnapshot(next)
        const version = origin?.version ?? extra.decisionVersion
        if (sessionIdNow() !== scope.sessionId || !composerDecisions(next, scope.sessionId).some(row =>
          row.id === id && row.decision.kind === scope.kind && (version === undefined || row.decision.version === version)
          && (endpoint !== 'decision-release' || row.decision.capabilities?.includes('release')))) {
          setActionNotice('这条待办已变化，请重新查看。')
          return
        }
      }
      const result = await panelAction(endpoint, id, extra)
      // 幂等命中：stop 已结束 / retry 已有活跃重派 / message 重复投递 / close 已完成，都按提示处理而不是报错。
      if (result && result.already === true) {
        if (endpoint.startsWith('question-')) setActionNotice('已处理同一请求，未重复投递')
        else if (endpoint === 'message') setActionNotice('这条消息已发送过，未重复投递')
        else if (endpoint === 'retry') {
          setActionNotice(`已有活跃重派任务（${labelOf(STATUS_LABEL, result.status, '处理中')}），未重复创建`)
        } else if (endpoint === 'close') {
          setActionNotice('任务已完成，无需重复确认')
        } else {
          setActionNotice(`任务已是该状态（${labelOf(STATUS_LABEL, result.status, '已结束')}），无需重复停止`)
        }
      }
      if (endpoint === 'close' && result && result.ok === true && result.already !== true) {
        setActionNotice('已确认交付，任务完成')
      }
      if (endpoint === 'delete' && result && result.ok === true) {
        // 删除成功：台账记录没了，抽屉里的详情也失效，直接收起。
        setActionNotice('已删除这条任务记录（消息/通知已级联清理）')
      }
      await load(undefined)
      if (filter === 'artifacts') await loadArtifacts(undefined)
      // 抽屉正开着同一个任务：动作后刷新详情（状态/消息都变了）；已删除则直接关闭。
      if (detailTaskId === id) {
        if (endpoint === 'delete') closeDetail()
        else await openDetail(id)
      }
    } catch (failure) {
      const code = failure && typeof failure.code === 'string' && failure.code !== '' ? `（${failure.code}）` : ''
      setActionError(`${endpoint} 失败${code}：${String((failure && failure.message) || failure)}`)
      if (endpoint.startsWith('question-')) await load(undefined)
    } finally {
      inFlight.current.delete(key)
      setBusy(null)
    }
  }

  // 动作包：根组件闭包宿主 props 后按组件嵌套下发（视图只声明自己要哪几个）。
  const actions = {
    refresh,
    open,
    handleOpenMain,
    leaveCoordinator,
    openSchedules,
    openGroup,
    openDetail,
    closeDetail,
    copyPath,
    previewInSidebar,
    runPanel,
    loadArtifacts,
    loadGroups,
    loadGroup,
    loadCalendar,
    loadAutomations,
    loadReview,
    renameGroup,
    setGroupArchived,
    planTask,
    createAutomationEntry,
    switchAutomation,
    removeAutomation,
    sessionIdNow,
    dropCoordinator,
  }

  return (
    <div className="orch-shell">
      <Topbar actions={actions} />
      <div className="orch-body orch-body--workbench">
        <main className="orch-main orch-wb-shell">
          <Alerts actions={actions} />
          <WorkbenchNav />
          <WorkbenchPage actions={actions} />
        </main>
      </div>
      {/* 第三段：抽屉常驻挂载，靠 data-open 触发 transform 过渡（关闭时滑出而不是瞬移）。 */}
      <div className="orch-layer">
        <div
          className="orch-scrim"
          data-open={drawerOpen ? 'true' : 'false'}
          aria-hidden="true"
          onClick={closeDetail}
        />
        <aside
          className="orch-drawer"
          data-open={drawerOpen ? 'true' : 'false'}
          aria-hidden={drawerOpen ? 'false' : 'true'}
          aria-label="任务详情"
        >{drawerOpen ? <Drawer actions={actions} /> : null}</aside>
      </div>
      {/* 唯一确认弹层挂在这一层：盖住抽屉与列表，居中、铺满面板。 */}
      <PanelConfirm actions={actions} />
    </div>
  )
}

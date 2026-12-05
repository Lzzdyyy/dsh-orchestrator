/**
 * 面板派生值（纯函数）：从 store 状态算出各视图要用的形状，谁需要谁算，不进 store。
 *
 * 拆视图之后「快照 → 任务列表 / 计数 / 可见行」这套派生会被顶部栏、列表、抽屉各算一次；
 * 收在这里保证口径只有一份（原来集中在组件体里的一段 const）。
 */
import { coordinatorSummaryOf, countTasks, displayNameOf, matchesFilter, matchesQuery } from '../../logic.js'

/** 快照里的任务行（形状不对按空）。 */
export const tasksOf = snapshot => (Array.isArray(snapshot?.tasks) ? snapshot.tasks : [])

/** 各筛选档的计数（与指标卡、筛选轨共用）。 */
export const countsOf = tasks => countTasks(tasks)

/** 当前筛选 + 搜索词下的可见任务。 */
export const visibleTasksOf = (tasks, filter, query) => tasks.filter(task => matchesFilter(task, filter) && matchesQuery(task, query))

/** 主会话（没有就给出「未创建」的空形状）。 */
export const mainSessionOf = snapshot => (snapshot && snapshot.mainSession) || { id: null, live: false }

/** 顶栏的「待你决定」计数。 */
export const inboxCountOf = snapshot => Number(snapshot && snapshot.inboxCount) || 0

/** 0.36.0 多协调者：名单摘要（本会话是不是成员、能不能退出）——判据与服务端 session-role 同源。 */
export const coordinatorsOf = (snapshot, sessionId) => coordinatorSummaryOf(snapshot, sessionId)

/** 主会话状态文案（失效/在线 + 协调者人数）。 */
export const mainStateOf = (mainSession, coordinators) => (mainSession.id === null
  ? '主会话未创建'
  : (mainSession.live ? '主会话在线' : '主会话已失效')
    + (coordinators.count > 1 ? ` · 协调者 ${coordinators.count}` : ''))

/** 抽屉里的任务行（详情还没到 / 形状不对 → null）。 */
export const detailTaskOf = detail => (detail !== null && detail !== undefined && detail.task !== null && typeof detail.task === 'object'
  ? detail.task
  : null)

/** 抽屉标题：正文在路上时也能先显示任务名。 */
export const drawerTitleOf = (detailTask, detailTaskId, tasks) => (detailTask === null
  ? (detailTaskId === null ? '任务详情' : `任务 ${detailTaskId}`)
  : displayNameOf(detailTask, tasks))

/** 产物库行（形状不对按空）。 */
export const artifactItemsOf = artifactData => (Array.isArray(artifactData && artifactData.items) ? artifactData.items : [])

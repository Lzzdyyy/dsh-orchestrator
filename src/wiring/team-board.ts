// 官方 Team 板（P2-4 / D6）：只读视图 + 确认交付时的 CAS 反写 sink。
import {
  confirmOnBoard, linkBoardTask, readTeamBoard, setTeamBoardSink, shouldReverseConfirm, teamLinkView,
} from '../team-board.ts'
import type {
  LinkBoardTaskResult, TeamBoardConfirmContext, TeamBoardReadResult, TeamBoardSinkTask, TeamLinkView, TeamTaskLinkable,
} from '../team-board.ts'

/** 装配依赖（host 这里只消费 agentTeams；协调者按需懒取）。 */
export interface TeamBoardWiringDeps {
  host: { agentTeams: () => unknown }
  logger: { log: (event: string, fields?: Record<string, unknown>) => unknown }
  warnings: (message: string) => void
  resolveCoordinator: () => unknown
}

/** 装配产物：面板/详情用的只读视图 + 进程级 sink 的解绑函数。 */
export interface TeamBoardWiring {
  teamBoard: {
    read: (agent: unknown) => TeamBoardReadResult
    link: (agent: unknown, teamTaskId: unknown) => LinkBoardTaskResult
    linkView: (task: TeamTaskLinkable | null) => TeamLinkView | null
  }
  disposeTeamBoardSink: () => void
}

/** 错误的可读文本（与原 `${error?.message ?? error}` 等价）。 */
const errorTextOf = (error: unknown): string => {
  const message = error !== null && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return String(message ?? error)
}

/**
 * 装上 Team 板只读视图与确认反写的进程级 sink。
 */
export function wireTeamBoard({ host, logger, warnings, resolveCoordinator }: TeamBoardWiringDeps): TeamBoardWiring {
  // P2-4（D6）：官方 Team 板只读视图 + 可选反写。三件事都只碰 `agentTeams` 的只读方法
  // （`isEnabled/listTasks`）与唯一的 `updateTask({action:'complete'})`——不接管官方派发/生命周期，
  // 也不新增任何 root 会话派发路径（计划 §6：D6 优先，不做 workspace 第二后端）。
  // 读一律用**当前协调者的活 agent**（官方 API 要的是 caller，不是 session id）；未加载时按降级返回。
  const teamBoard = {
    read: (agent: unknown): TeamBoardReadResult => readTeamBoard({ agentTeams: host.agentTeams(), agent }),
    link: (agent: unknown, teamTaskId: unknown): LinkBoardTaskResult => linkBoardTask({ agentTeams: host.agentTeams(), agent, teamTaskId }),
    linkView: (task: TeamTaskLinkable | null): TeamLinkView | null => teamLinkView({ agentTeams: host.agentTeams(), agent: resolveCoordinator(), task }),
  }
  // 确认反写的进程级 sink：工具 / 面板 / 超时 / 链式自动放行四条路径共用 `closeDelivered`，这里接一次就全覆盖。
  // 失败只 warn + 记日志，绝不回滚本地 done（`closeDelivered` 早已把状态落库）。
  // **不是人的确认就不反写**：`acceptedBy='timeout'`（超时自动完成）与 `acceptedBy='chain'`
  // （`task_create.chain:'auto'` 的链式自动放行）都只记一条 `team.board.skipped` 留痕，不动官方板。
  const disposeTeamBoardSink = setTeamBoardSink((task: TeamBoardSinkTask, context: TeamBoardConfirmContext): unknown => {
    if (!shouldReverseConfirm(context?.acceptedBy)) {
      const reason = context?.acceptedBy === 'chain' ? 'chain' : 'timeout'
      if (typeof task.team_task_id === 'string' && task.team_task_id !== '') {
        logger.log('team.board.skipped', {
          taskId: task.id,
          detail: {
            code: reason === 'chain' ? 'TEAM_BOARD_CHAIN' : 'TEAM_BOARD_TIMEOUT',
            reason,
            message: reason === 'chain'
              ? '链式自动放行不是人的确认，不反写官方 Team 板'
              : '超时自动完成不是人的确认，不反写官方 Team 板',
            teamTaskId: task.team_task_id,
          },
        })
      }
      return null
    }
    const attempt = confirmOnBoard({ agentTeams: host.agentTeams(), agent: resolveCoordinator(), task })
    return Promise.resolve(attempt).then(outcome => {
      if (outcome?.ok === true) {
        logger.log('team.board.confirmed', {
          taskId: task.id,
          detail: {
            teamTaskId: outcome.taskId ?? null,
            revision: outcome.revision ?? null,
            fromRevision: outcome.fromRevision ?? null,
            reRead: outcome.reRead === true,
            acceptedBy: context?.acceptedBy ?? null,
          },
        })
        return outcome
      }
      if (outcome?.skipped === true) {
        // 没关联 / 服务缺失 / Team 未开启：正常降级，只记日志（确认完成这一下不该吓用户）。
        logger.log('team.board.skipped', {
          taskId: task.id,
          detail: { code: outcome?.code ?? null, reason: outcome?.reason ?? null },
        })
        return outcome
      }
      // 冲突或官方拒绝：报告即可，不重试轰炸；本地任务照常完成。
      const stale = outcome?.code === 'TEAM_TASK_STALE_REVISION'
      logger.log(stale ? 'team.board.stale' : 'team.board.confirm-failed', {
        taskId: task.id,
        detail: { teamTaskId: task.team_task_id ?? null, code: outcome?.code ?? null, reason: outcome?.reason ?? null },
      })
      warnings(`dsh-orchestrator: 官方 Team 板未反写成功（${outcome?.reason ?? outcome?.code ?? '未知原因'}）；本地任务已照常完成`)
      return outcome
    }).catch(error => {
      logger.log('team.board.confirm-failed', { taskId: task.id, detail: { error: errorTextOf(error) } })
      return null
    })
  })
  return { teamBoard, disposeTeamBoardSink }
}

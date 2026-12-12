// 角色库接线：`role_manage` 工具与侧栏「专家角色」面板共用的写入口 + 读口 + 协调者门禁。
import {
  createRoleWriteGuard, listRoles, roleCatalog, saveRoleTable,
} from '../../../runtime-agents/src/role-service.ts'
import type {
  LlmCatalogLike, RoleCatalogResult, RoleListResult, RolePersistOutcome, RoleProblemDetail, RoleWriteGuard,
  SaveRoleTableFailure, SaveRoleTableSuccess,
} from '../../../runtime-agents/src/role-service.ts'
import { saveRoles } from '../../../runtime-agents/src/roles.ts'
import type { ConfigEditorLike } from '../../../runtime-agents/src/roles.ts'
import type { RoleRow } from '../../../runtime-agents/src/builtin-roles.ts'
import type { CoordinatorAgentLike } from '../../../kernel/src/worker-authorizer.ts'

/** 角色面板 / 端点的读入参（`sessionId` 由页面带，可为空 = 回落主协调者）。 */
export interface RolesReadInput {
  sessionId?: unknown
}

/** 角色面板 / 端点的整表写参（`roles` / `revision` 来自页面快照）。 */
export interface RolesWriteInput {
  sessionId?: unknown
  roles?: unknown
  revision?: unknown
}

/** 非协调者会话的拒绝回执（与 role_manage / 面板共用文案）。 */
export interface RolesAccessDenied {
  ok: false
  code: 'ROLES_MAIN_ONLY'
  error: string
}

/** 本文件从宿主 ctx 读取的两个位置。 */
export interface RolesWiringContext {
  get?: (name: string) => unknown
  fiber?: { entry?: unknown }
}

/** `wireRoles` 的装配依赖。 */
export interface RolesWiringDeps {
  ctx: RolesWiringContext
  currentRoles: () => RoleRow[]
  resolveCoordinator: () => CoordinatorAgentLike | undefined
  coordinatorAgentOf: (id: string) => CoordinatorAgentLike | undefined
  resolvedCoordinatorIds: () => string[]
  llmService: () => unknown
  onRolesSaved?: () => unknown
}

/** `wireRoles` 的装配产物。 */
export interface RolesWiring {
  persistRoles: (nextRoles: RoleRow[]) => Promise<RolePersistOutcome | undefined>
  roleGuard: RoleWriteGuard
  effectiveRoles: () => readonly RoleRow[]
  readRoles: (input: RolesReadInput) => RoleListResult | RolesAccessDenied
  readRolesCatalog: (input: RolesReadInput) => Promise<RoleCatalogResult | RoleProblemDetail | RolesAccessDenied>
  writeRoles: (input: RolesWriteInput) => Promise<SaveRoleTableSuccess | SaveRoleTableFailure | RolesAccessDenied>
}

/** 只把「有 edit 方法」的对象当 configEditor（其余等同于没有该服务）。 */
const configEditorOf = (value: unknown): ConfigEditorLike | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const edit = (value as { edit?: unknown }).edit
  return typeof edit === 'function' ? value as ConfigEditorLike : undefined
}

/** 宿主 llm 服务按结构面收窄（roleCatalog / saveRoleTable 内部自会校验方法是否齐全）。 */
const llmCatalogOf = (value: unknown): LlmCatalogLike | undefined =>
  value !== null && typeof value === 'object' ? value as LlmCatalogLike : undefined

/**
 * 建角色库的写入口、写闸门与三个读/写口（面板投影、路由目录、整表保存）。
 */
export function wireRoles({
  ctx, currentRoles, resolveCoordinator, coordinatorAgentOf, resolvedCoordinatorIds, llmService, onRolesSaved,
}: RolesWiringDeps): RolesWiring {
  // 角色库写入口：`role_manage` 与侧栏「专家角色」面板共用（→ src/roles.js#saveRoles → configEditor.edit）。
  const persistRoles = async (nextRoles: RoleRow[]): Promise<RolePersistOutcome | undefined> => {
    const saved = await saveRoles({ editor: configEditorOf(ctx.get?.('configEditor')), entry: ctx.fiber?.entry, nextRoles })
    if (saved?.ok === true) {
      try { await onRolesSaved?.() } catch { /* 预设重注册失败不影响已写入的角色表 */ }
    }
    return saved
  }
  // 写闸门：`reload-required` 之后读回待生效表、后续写入全部拒绝（见 src/role-service.js#createRoleWriteGuard）。
  const roleGuard = createRoleWriteGuard()
  // **生效表的唯一读口**：有待重载的写入时回闸门记住的那份（= 已写进配置的新表），否则回运行时配置。
  // 面板 / role_manage / task_create / L1 角色目录都走它——否则会出现「面板显示新角色、派活仍用旧路由」。
  const effectiveRoles = (): readonly RoleRow[] => roleGuard.rolesOf(currentRoles)
  // 角色面板/端点只对协调者开放：会话 id 由页面带，取不到就回落主协调者；带了但不在协调者名单里 → 403。
  const roleAgentOf = (sessionId: unknown): CoordinatorAgentLike | undefined => {
    if (typeof sessionId !== 'string' || sessionId === '') return resolveCoordinator()
    if (!resolvedCoordinatorIds().includes(sessionId)) return undefined
    return coordinatorAgentOf(sessionId) ?? resolveCoordinator()
  }
  const roleAccessOf = (sessionId: unknown): RolesAccessDenied | undefined => (typeof sessionId === 'string' && sessionId !== '' && !resolvedCoordinatorIds().includes(sessionId)
    ? { ok: false, code: 'ROLES_MAIN_ONLY', error: '专家角色库只对协调者会话开放：请从协调者会话打开面板' }
    : undefined)
  const rolesWritable = (): boolean => configEditorOf(ctx.get?.('configEditor')) !== undefined
  const readRoles = ({ sessionId }: RolesReadInput): RoleListResult | RolesAccessDenied => roleAccessOf(sessionId)
    ?? listRoles(currentRoles, roleAgentOf(sessionId), { guard: roleGuard, writable: rolesWritable() })
  // 路由下拉目录：宿主 llm 注册表（magpie / deepseek 账号等 provider 都在里面），与保存期校验同一份。
  const readRolesCatalog = ({ sessionId }: RolesReadInput): Promise<RoleCatalogResult | RoleProblemDetail | RolesAccessDenied> => {
    const denied = roleAccessOf(sessionId)
    return denied === undefined ? roleCatalog(llmCatalogOf(llmService())) : Promise.resolve(denied)
  }
  const writeRoles = ({ sessionId, roles, revision }: RolesWriteInput): Promise<SaveRoleTableSuccess | SaveRoleTableFailure | RolesAccessDenied> => {
    const denied = roleAccessOf(sessionId)
    if (denied !== undefined) return Promise.resolve(denied)
    return saveRoleTable({
      roles: currentRoles,
      nextRoles: roles,
      revision,
      persistRoles,
      llm: llmCatalogOf(llmService()),
      agent: roleAgentOf(sessionId),
      guard: roleGuard,
    })
  }
  return { persistRoles, roleGuard, effectiveRoles, readRoles, readRolesCatalog, writeRoles }
}

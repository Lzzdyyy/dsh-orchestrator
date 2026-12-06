// 角色库接线：`role_manage` 工具与侧栏「专家角色」面板共用的写入口 + 读口 + 协调者门禁。
import { createRoleWriteGuard, listRoles, roleCatalog, saveRoleTable } from '../role-service.js'
import { saveRoles } from '../roles.js'

/**
 * 建角色库的写入口、写闸门与三个读/写口（面板投影、路由目录、整表保存）。
 *
 * @returns {{ persistRoles, roleGuard, effectiveRoles, readRoles, readRolesCatalog, writeRoles }}
 */
export function wireRoles({ ctx, currentRoles, resolveCoordinator, coordinatorAgentOf, resolvedCoordinatorIds, llmService, onRolesSaved }) {
  // 角色库写入口：`role_manage` 与侧栏「专家角色」面板共用（→ src/roles.js#saveRoles → configEditor.edit）。
  const persistRoles = async nextRoles => {
    const saved = await saveRoles({ editor: ctx.get?.('configEditor'), entry: ctx.fiber?.entry, nextRoles })
    if (saved?.ok === true) {
      try { await onRolesSaved?.() } catch { /* 预设重注册失败不影响已写入的角色表 */ }
    }
    return saved
  }
  // 写闸门：`reload-required` 之后读回待生效表、后续写入全部拒绝（见 src/role-service.js#createRoleWriteGuard）。
  const roleGuard = createRoleWriteGuard()
  // **生效表的唯一读口**：有待重载的写入时回闸门记住的那份（= 已写进配置的新表），否则回运行时配置。
  // 面板 / role_manage / task_create / L1 角色目录都走它——否则会出现「面板显示新角色、派活仍用旧路由」。
  const effectiveRoles = () => roleGuard.rolesOf(currentRoles)
  // 角色面板/端点只对协调者开放：会话 id 由页面带，取不到就回落主协调者；带了但不在协调者名单里 → 403。
  const roleAgentOf = sessionId => {
    if (typeof sessionId !== 'string' || sessionId === '') return resolveCoordinator()
    if (!resolvedCoordinatorIds().includes(sessionId)) return undefined
    return coordinatorAgentOf(sessionId) ?? resolveCoordinator()
  }
  const roleAccessOf = sessionId => (typeof sessionId === 'string' && sessionId !== '' && !resolvedCoordinatorIds().includes(sessionId)
    ? { ok: false, code: 'ROLES_MAIN_ONLY', error: '专家角色库只对协调者会话开放：请从协调者会话打开面板' }
    : undefined)
  const rolesWritable = () => typeof ctx.get?.('configEditor')?.edit === 'function'
  const readRoles = ({ sessionId }) => roleAccessOf(sessionId)
    ?? listRoles(currentRoles, roleAgentOf(sessionId), { guard: roleGuard, writable: rolesWritable() })
  // 路由下拉目录：宿主 llm 注册表（magpie / deepseek 账号等 provider 都在里面），与保存期校验同一份。
  const readRolesCatalog = ({ sessionId }) => roleAccessOf(sessionId) ?? roleCatalog(llmService())
  const writeRoles = ({ sessionId, roles, revision }) => roleAccessOf(sessionId) ?? saveRoleTable({
    roles: currentRoles,
    nextRoles: roles,
    revision,
    persistRoles,
    llm: llmService(),
    agent: roleAgentOf(sessionId),
    guard: roleGuard,
  })
  return { persistRoles, roleGuard, effectiveRoles, readRoles, readRolesCatalog, writeRoles }
}

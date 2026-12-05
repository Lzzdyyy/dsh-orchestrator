/**
 * 侧栏「专家角色」面板（独立 main panel + 侧栏入口，放在「能力包」上方）。
 *
 * 为什么是独立入口而不是塞进插件页配置卡：角色是**派活时反复要挑的能力包式资产**（协调者每回合按
 * task_create.role 引用），放在配置卡里要先进插件页才看得到；侧栏入口与「能力包」同级、紧挨着，
 * 边界与用法一眼可见。
 *
 * 页面外壳（`orch-body--packs` › `orch-packs-shell`，滚动与阅读宽度都在这一层）与页头、卡片全部复用
 * 能力包那套 class，由编辑器自己渲染（它要拿可写/表单状态）；这里只做装配：
 * 读 `roles-snapshot`、写 `roles-save`（服务端唯一写入口），面板不直写配置、不自己判定授权。
 */
import { createRolesEditor } from './roles-editor.js'

export function createExpertRolesPanel({ React, h, Icon, Badge, Banner, EmptyState, SkeletonList, readRoles, saveRoles, loadModelCatalog, openPluginsPanel }) {
  const RolesEditor = createRolesEditor({ React, h, Icon, Badge, Banner, EmptyState, SkeletonList })

  const ExpertRolesPanel = () => (
    <RolesEditor read={readRoles} save={saveRoles} loadModels={loadModelCatalog} openPlugins={openPluginsPanel} />
  )

  // 侧栏入口图标：与「主会话」/「能力包」同一规格（宿主按 size 传边长，展开 16 / 收起 18）。
  const ExpertRolesIcon = ({ size = 16 }) => (
    <Icon name="navRoles" size={size} className="orch-nav-glyph" />
  )

  return { ExpertRolesPanel, ExpertRolesIcon }
}

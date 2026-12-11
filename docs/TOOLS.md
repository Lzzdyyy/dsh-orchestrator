# 工具与能力面

插件注册的全部工具、角色差异与配套能力。**日常使用看 [README](../README.md)**；机制与取舍看 [ARCHITECTURE](ARCHITECTURE.md)，边界看 [LIMITATIONS](LIMITATIONS.md)。

## 工具清单

插件**全局注册 14 个工具**：协调者 10 个；任务执行者可用 `context`、`memory_note` 及 4 个专属工具。工作写入范围 `writeScopes` 仍用于冲突防护，不是产物目录。

协调者（10 个）：

| 工具 | 作用 |
|---|---|
| `task_create` | 建任务并派发。`group`（**必填**，1–80 字）/ `dependsOn` / `chain`（兼容保留：只接受 `'auto'`，传与不传行为完全一样——交付时还有下游在等就自动确认完成，没有下游仍返回「已交付待确认」）/ `writeScopes` / `priority` / `sandbox`（`'write'`/`'readonly'`/`'full'`）/ `gate`（`'none'`/`'plan'`）/ `worktree*` / `allowConcurrent` / `checks`（交付前机器验收）/ `goalRounds`（续跑预算，默认 0 不续跑）/ `worker`（钉原生 worker：`provider`+`model` 必填、`reasoningEffort` 可选；须在宿主「允许 Agent 为子智能体选择模型」白名单内（关闭时只能等于父模型），越界报 `WORKER_NOT_AUTHORIZED`，不退化默认 worker）/ `role`（专家角色 id，见配置 `roles`；只给职责与默认路由，显式 `worker` 覆盖；没钉路由的内置角色在创建期继承协调者当前路由，本会话不可派则**早拒不建任务**）/ `teamTaskId`（关联官方 Team 板，确认时按 CAS 反写 `complete`） |
| `task_list` | 活跃/历史任务（`active` / `group` 过滤）；`view:'inbox'` 是收件箱：待决、待确认、失败/丢失、长时间没动静 |
| `task_status` | 单任务详情：依赖、写域、分组、优先级、问题、交付/关闭时间、验收（每条检查的退出码/耗时）、交接、目标状态与轮次（`x/y`）、官方 Team 关联、最近消息、最近一次结构化工具失败（工具/category/可重试性/证据首行）；`include:'full'` 从宿主会话日志冷读最新回复全文（读不到给摘要 + 原因） |
| `task_message` | 子任务动作统一入口：`action:'message'`（默认，续派/追问，复用原会话；计划任务上只记讨论或转修订，**不批准**）/ `'approve'` 显式批准计划（前置：已交回 blocked 报告 + 计划文档已落盘 + 子会话停在等你确认；成功切回可写 + 落审批审计，之后再用 message 续派）/ `'resume'` 续跑失败·丢失（或超时完成）任务的原会话 / `'stop'` 停止 / `'retry'` 重派 failed·orphaned·等你决定（新任务新会话）/ `'close'` 把「已交付待确认」确认成 `done` |
| `context` | 只读读上下文（协调者与子会话都能调）：`mode:'history'`（默认，记忆/历史任务/历史会话；首行【检索范围】，查项目记忆要传 `project`；默认只给未失效/未过期的记忆并打印【隐藏】计数，`includeInvalid:true` 加一块独立窗口的审计视图）/ `'project'`（项目白名单文件含 `docs/ARCHITECTURE.md`、结构、最近任务、相关记忆）/ `'workspaces'`（已登记工作区与仓库采样索引） |
| `memory_note` | 记忆操作统一入口。`action:'remember'`（默认）：记一条跨任务有效的决策/经验/偏好；协调者可写任意项目与全局偏好，任务子会话只能写**自己任务 `target_dir`** 的项目记忆（`note`/`lesson`/`decision`，单任务最多 3 条、同 `kind`+`text` 幂等），写 `preference` 与全局/跨项目记忆会被拒并给替代路径；`kind:'preference'` 不传 `project` 时写进协调者偏好（每回合注入、立即生效）；版本/现状类事实默认 7 天后过期，同文重写按当前 TTL 续期。`action:'forget'`（仅协调者，需 `id`）：默认软删（`archived`，可审计可恢复），`hard:true + confirm:true` 才物理删除 |
| `read_workspace` | 读产物正文：主会话工作区内文件/目录，或任务已登记产物；越界/`../`/符号链接逃逸/未登记均被拒；大文件按行窗口截断给续读 `offset` |
| `capability_pack` | 能力包工厂：`list` / `describe` / `create` / `update` / `delete` / `open` / `install` / `uninstall` / `health` / `export-static`。写动作先不传 `confirm` 看 dry-run 计划（文件树 + 预设行 + 安装确认卡），再带 `confirm:true` + `clientRequestId` 执行；装 CLI 须先看确认卡（实测体积/耗时）再带 `planHash`；内置包只读；包会话是普通根会话（不写台账、不进队列） |
| `model_routes` | **只读**：列本会话可派发的 provider/model + effort 档位（`task_create.worker` 能填什么）。数据源只有会话冻结策略 `subagent/model-selection-policy` 与宿主 llm 注册表，不读配置文件、不写任何东西、不加常驻提示词。不传参数列全部路由（每条带 `inPolicy`、`efforts`、默认档 `defaultEffort`）；可选 `provider` 过滤。无策略的老会话只返回父路由并注明「未授权其它模型」；注册表不可用给 `registry.available:false` + 原因；策略事件损坏给错误码 `MODEL_SELECTION_POLICY_INVALID` / `MODEL_SELECTION_POLICY_UNREADABLE` |
| `role_manage` | 管理专家角色库（配置键 `roles`；**只协调者**）：`list` / `save` / `delete`。角色表 = 六个内置角色（`plan` / `research` / `implement` / `fix` / `refactor` / `review`）+ 自定义角色：内置永远存在，同 id 的 `save` 是覆盖、`delete` 是恢复默认（未改动的内置删了不写配置）。`list` 列全部角色（`id`/`name`/`responsibility`/`worker` + 是否内置 `builtin` / 已覆盖 `overridden` + 本会话是否可派 `dispatchable`）；`save` 按 id 新增或更新（未给的字段沿用原值），校验 `id`（`^[a-z0-9][a-z0-9-]*$`）/`responsibility` 非空/`worker` 形状，以及 `provider`/`model`/`reasoningEffort` 在**宿主模型目录**里存在（不看本会话白名单；目录读不到回 `ROLES_CATALOG_UNAVAILABLE`）；`save`/`delete` 必须带 `list` 下发的 `revision`（整表乐观并发，不一致回 `ROLES_CONFLICT`）。写入统一走 `packages/runtime/src/roles.ts#saveRoles` → 宿主 `configEditor.edit`（与侧栏「专家角色」面板同一入口、同一份校验）：回读一致回 `applied:'immediate'`（不重启、不重载插件即生效），读回旧值则 `reload-required` 并挡住后续写入直到重载插件 |

子任务（4 个，外加与协调者共用的只读 `context`）：

| 工具 | 作用 |
|---|---|
| `task_report` | `progress` / `done` / `blocked` / `needs_auth`，可带 `question` / `options` / `artifacts`；失败时用可选 `failure`（tool/code/category/message/exit_code/retryable/action）结构化上报，summary 留一句后果；`done` 落「已交付待确认」，配了 `checks` 的先跑验收、失败拒绝交付；`progress` 会作为进度信号送达（合并 + 同任务水位，追问后的第一条必达） |
| `task_detail` | 读自己任务的创建详情（只读）：目标全文、验收标准、可执行检查、约束、背景、用户原话、工作目录与权限、前置任务、经验文件、已有产物、最近一次工具失败 |
| `plan_save` | 计划模式专用：计划正文写入任务产物目录 `docs/<任务名>-<版本>.md`，保留旧版本并更新最新计划路径；正文按计划模式提示的 3–5 小节口径写，结构与证据产物是技能约定，工具层不解析 |
| `artifact_save` | 执行者专用：`task_id/name/content` 保存自己的 Markdown 阶段文档；固定目录、版本化、调用重放幂等；只读任务也可保存文档但不能修改工作区。计划约定用固定名：分析证据 `plan-evidence`、执行回流 `plan-corrections`（见 `plan-protocol` 技能） |

### 角色差异（预设层遮挡）

14 个工具**全局注册**（`index.ts` 的 `createTools(...).map(ctx.tools.register)`），角色差异在**预设层**：协调者遮「编排正确性」项与四个执行者专属工具；worker 保留产物保存工具。`model_routes` 与 `role_manage` 只对协调者开放（预设 `deny` 之外，执行层还有同一道 `requireMain` 闸门，子会话调用被拒）。直连子代理工具 `subagent_codex` / `subagent_claude_code` **只允许子会话用**：协调者预设 `deny` 与执行层 `COORDINATOR_DENY` 都遮，worker 预设不遮。`task_report.checkpoint:true` 请求阶段快照，`changedFiles` 补充工作文件；done 在回合结束保存后交付。非 Git 文件只保存捕获范围，缺失、拒绝和截断进入清单；不完整阶段不自动 chain。

- `context` 与 `memory_note` 子会话都能调：`context` **只读**、与协调者同一条实现（同参数输出逐字一致）；`memory_note` 在子会话里只能写自己任务目录的项目记忆。
- `task_report` / `task_detail` / `plan_save` 只对任务自己的子会话开放。

### 派发时的 brief（只留一次性参数）

派发给子会话的 **brief 只留一次性参数**（2–3 行，`sandbox:'full'` 多一行）：任务引用（`tk-xxxxxx`）+ 一行「先调 `task_detail`」指针。目标、验收、经验、前置、产物都不内联进提示词，由子会话用 `task_detail` 现读。执行中怎么上报、交付怎么回报、隔离任务装依赖、主动读 `context` 这些静态提示由 **W1「任务执行者 policy」每回合注入**（分层见 [ARCHITECTURE](ARCHITECTURE.md) 的「提示词分层」一节）。

### 只读工具与技能

- **`read_workspace` + 只读子任务**：协调者预设不挂 `tool-fs` / `tool-fs-search`（0.39.x 用户拍板直接关闭），工具表里**没有 `read` / `glob` / `grep`**；文件读取的唯一入口是全局工具 `read_workspace`（工作区 ∪ 已登记产物）。核对子会话说的改动、看 target 里的某个文件、检索代码，都派一条 `sandbox:'readonly'` 子任务去取证，不必也不允许自己整机读。协调者工具表里**没有任何写或命令工具**；直连子代理工具（`subagent_codex` / `subagent_claude_code`）只允许子会话用，协调者不直调。风险与边界见 [LIMITATIONS](LIMITATIONS.md#协调者不读整机文件readglobgrep-已移除)。
- **`skill` + 随包技能**：插件随包发 `skills/`（清单见 `packages/pack/src/skill-bundled.ts`：grill-me、5 个编排指引、plan-protocol、karpathy-guidelines、refactor），注册模块 `@wjj865-code/dsh-orchestrator/skill-bundled` 在**预设作用域**里调 `ctx.skills.register`——协调者预设挂清单全量，worker 预设只挂通用子集（`karpathy-guidelines` 写码行为准则 + `plan-protocol` 计划/找 bug 的机制分析与证据分级 + `refactor` 重构，按任务类型路由），不在清单里的技能目录里看不到。grill-me 是多轮**前沿提问**的澄清协议：一次只问一个决定性问题、每问带推荐、事实自己查、决策归用户、最多 **2 轮 8 问**、最后给一张「决策点｜你定的｜影响」三栏决策记录。**grill ≠ 批准**：澄清完仍要按闸门确认，计划批准只能由用户拍板。目录里除了随包技能，还有**用户本地全局技能**与项目技能根——0.35.0 起协调者预设补挂 `skill-filesystem`（宿主把本地技能发现下放给预设），否则主会话只看得见宿主内置技能（详见 [ARCHITECTURE](ARCHITECTURE.md#协调者只读工具与-grill-me-技能0260t-48e8ce06)）。
- **不挂 `working_directory`**：这个宿主全局工具会把**协调者会话的 cwd** 改掉，而 cwd 是指挥锚（`task_create` 不给 `target` 时子会话继承它、工作区/写域判定与项目记忆键推断都以它为准），会话内切目录会让锚点静默漂移。协调者读产物用 `read_workspace`，不需要切目录。
- `present` 与 `schedule_*` 是协调者预设自带的宿主原生工具，不计入上面 14 个。

### 原生自动化工具

协调者预设挂载宿主 `@deepseek-ai/dsh-tool-schedule`，不另造调度器、不计入插件全局 14 个工具（契约核实于 DSH `0.2.2-rc.3`，升级宿主需复核）。

| 原生工具 | 用法 |
|---|---|
| `schedule_create` | 必填 `title` / `prompt` / `rrule` / `target` |
| `schedule_list` | `active?` / `limit?` / `offset?` 分页查询 |
| `schedule_view` | `id` 查看最新任务 |
| `schedule_edit` | `id` + `action:'update'` / `'delete'`；暂停 `active:false`、恢复 `active:true`；编辑携带最新 `updatedAt` 为 `expectedUpdatedAt`（可用时） |

- **Host-wide**：能看到并按 id 管理其他会话创建的任务；创建/修改/暂停/恢复/删除需用户**明确授权**，冲突 `schedule_conflict` 先重读、不强行覆盖。授权提示是模型行为约束，不是人工审批硬门禁。
- **自动编排只支持 `target:'this_session'`**：到期唤醒**创建该自动化的协调者会话**（面板会带当前会话 id；未带时回落主协调者），按已授权 prompt 调 `task_list` 核对后再 `task_create`。`new` / `new_once` 仍是原生选项，但创建普通 root 会话、**不在协调者名单**的 id 无法直接 `task_create`；目标会话退出名单后该自动化到点没人处理（面板标「目标会话已不是协调者」），不转发、不自改名单。
- **默认 worker 不新增**自动化包；自定义 worker 即使有 schema，宿主仍返回 `subagent_session`。`sandbox:'full'` 只改沙箱，**不增加工具**、不绕过委派校验或审批。
- Host 必须运行；投递成功不等于子任务完成，崩溃可能重复投递，删除不撤回已排队消息，不承诺 exactly-once。

### 旧工具名迁移

旧名（`task_stop` / `task_retry` / `task_close` / `task_inbox` / `history_search` / `project_context`）**已删除**、不注册，照旧名调用会拿到一条可读迁移提示；映射表见 [README「工具迁移映射」](../README.md#从旧版本升级工具迁移映射) 与 [CHANGELOG](../CHANGELOG.md)。真源是 [`packages/kernel/src/tool-migrations.ts`](../packages/kernel/src/tool-migrations.ts)。

# 工具与能力面

本插件服务端注册 `orch_mode` 与两个助理工具；其余工具全部来自 DSH 官方插件或预设自带。日常使用看 [README](../README.md)，机制看 [ARCHITECTURE](ARCHITECTURE.md)。

## `orch_mode`

查询、开启、切换与结束编排，登记写域，并在结单前校验新鲜证据。

| `action` | 参数 | 行为 |
|---|---|---|
| `status` | — | 返回 `active` / `phase` / 写域 / 证据（含 `stale`）/ `lastWriteAt` 的 JSON |
| `start` | — | `active=true`、`phase=plan`、清空证据与 `lastWriteAt` |
| `phase` | `phase`: `plan` / `execute` / `verify` / `deliver` | 编排开启时切换阶段；未开启时返回提示 |
| `scope` | `writeScopes[]` | 覆盖登记写域；每项 `{ agentPreset?, agentId?, paths[] }`，至少一个匹配键，`paths` 相对仓库根 |
| `complete` | — | 要求最后一次写入后有新鲜验证证据；通过后 `active=false`、`phase=deliver` |
| `cancel` | — | 重置为默认状态（关闭编排、清空写域与证据） |

`complete` 的拒绝文案区分两种情况：从未有任何验证证据；最后一次文件写入之后没有新的验证证据。

## 助理工具（`orch-assistant`）

| 工具 | 参数 | 行为 |
|---|---|---|
| `assistant_list_workspaces` | — | 返回已登记工作区的 `{ id, title, path }`，最多 100 条 |
| `assistant_create_coordinator` | `task`；`workspace_id` 或 `cwd`；`title?`；`reuse_session_id?` | 新建 `orch-coordinator` 会话、切到完整权限并投递任务，或向已有协调者会话投递；首条任务尾部追加向助理会话汇报的要求 |

新建成功时返回 `{ sessionId, cwd, permission: 'danger-full-access', title?, reused: false }`；宿主缺 `permissionPresets` 或切换失败时 `permission` 为 `default` 并带 `permissionWarning`，任务照常投递。`reuse_session_id` 路径不改权限，返回 `{ sessionId, reused: true }`。

`cwd` 必须是列表里的原样路径（Windows 忽略大小写）；非法时返回可选路径，不创建会话。工作区选择、复用/新建与是否追问都由模型决定，工具不做启发式匹配。助理预设用 `preset-tools` 遮掉写工具、Shell、终端类工具（`terminal_*` / `user_terminal_*` / `exec_command` / `write_stdin` / `cua_run_code`）、`orch_mode` 与 `team_task_*`，只保留会话入口与 `ask_user_question`。协调者、探索者、计划者、验收者共用一份 deny 名单（协调者行定义 YAML 锚点，探索者/计划者引用，验收者去掉自己挂载的 `bash` / `pwsh`），遮掉写与 Shell、终端类、`wait_agent`、`working_directory`、`plugin_manager`；`run_code` 是平台保留传输，不能 deny。

协调者因此挂载官方 `dsh-tool-session-control`，用 `session_send_message` 向发起任务的助理会话回报结论、改动、验证结果与风险；先结论后证据，不复述过程。

## 各角色工具面

| 工具 | 协调者 | 探索者 | 计划者 | 执行者 | 验收者 | 来源 |
|---|:-:|:-:|:-:|:-:|:-:|---|
| `orch_mode` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（五个编排角色都能看到全局工具；助理不用它） |
| `subagent` / 子代理控制 | ✓ | — | — | — | — | `dsh-tool-subagent` / `dsh-tool-subagent-control`（协调者遮掉 `wait_agent`，派发后结束回合） |
| `team_task_*` | ✓ | — | — | — | — | `dsh-agent-team`（`defaultEnabled`） |
| `session_send_message` | ✓ | — | — | — | — | `dsh-tool-session-control`（向助理会话回报） |
| `ask_user_question` | ✓ | — | — | — | — | `dsh-tool-ask-user` |
| `schedule_*` | ✓ | — | — | — | — | `dsh-tool-schedule` |
| `present` | ✓ | — | — | ✓ | — | `dsh-tool-present` |
| `read` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs` |
| `write` / `edit` / `apply_patch` | — | — | — | ✓ | — | `dsh-tool-fs` |
| `glob` / `grep` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs-search` |
| `bash` / `pwsh` | — | — | — | ✓ | ✓ | `dsh-tool-bash` / `dsh-tool-pwsh` |
| 终端类、`plugin_manager` | — | — | — | — | — | 根作用域工具；四个只读角色用 `preset-tools` deny 遮掉 |
| `enter_worktree` / `exit_worktree`（0.2.x：`create_worktree`） | — | — | — | ✓ | — | `dsh-experimental-tool-worktree` |
| `web_fetch` / `web_search` | — | ✓ | ✓ | ✓ | — | `dsh-tool-web` |
| `skill` | ✓ | — | ✓ | ✓ | — | `dsh-tool-skill` |
| `todo` / `jobs` | — | — | — | ✓ / ✓ | — / ✓ | `dsh-tool-todo` / `dsh-tool-jobs` |

协调者没有 `read` / `glob` / `grep`：要读代码就派 `orch-explorer`，追问优先用 `send_message` 续派同一探索者；需要先计划时派 `orch-planner`，它同样是零写零 Shell。验收者只读文件并跑验证命令，不写源码。`working_directory` 被 `preset-tools` 遮掉，避免协调者会话 cwd 漂移。名称级边界只声明在预设的 deny 名单里，运行期 `tools.guard` 只做执行者的分支/写域与验收者的命令内容检查。

## 官方 Team 板工具

协调者用官方 Team 工具维护任务图，插件不包装、不存储：

| 工具 | 用途 |
|---|---|
| `team_task_create` | 建任务：`subject` / `description` / `blockedBy` / `writeScopes` 等 |
| `team_task_update` | 改状态、认领、完成；带 `expectedRevision` 时做 CAS |
| `team_task_list` / `team_task_get` | 读任务板与单任务 |

任务板是任务图的唯一真源；插件只从 `.dsh-orch/state.json` 读阶段、写域与证据。

## 技能

| 预设 | 技能目录 | 技能 |
|---|---|---|
| 协调者 | `skills/coordinator`、`skills/planner` | `grill-me`、`orch-plan`（按需计划与计划预算）、`orch-execute`（回报格式）、`orch-verify`（按需复核）、`plan-protocol` |
| 计划者 | `skills/planner` | `plan-protocol`（机制分析、不变量、计划草稿） |
| 执行者 | `skills/worker` | `karpathy-guidelines`、`refactor` |

技能由官方 `skill-filesystem` 发现、`skill` 工具按需加载；正文不进系统提示，只有名称与描述出现在技能目录。用户本地技能（`~/.agents/skills`、项目 `.agents/skills` 等）仍按宿主规则合并。

## 旧工具

`task_create` / `task_query` / `task_message` / `task_report` / `plan_save` / `artifact_save` / `memory_note` / `read_workspace` / `capability_pack` 等旧工具**已删除**。任务图改用 `team_task_*`，派发改用 `subagent`，执行者回报用子代理自身结果；迁移说明见 [README「从 0.55.x 升级」](../README.md#从-055x-升级)。

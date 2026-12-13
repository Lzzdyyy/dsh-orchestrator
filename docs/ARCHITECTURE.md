# 架构与关键机制

面向维护者。用户使用看 [README](../README.md)；工具面看 [TOOLS](TOOLS.md)；边界看 [LIMITATIONS](LIMITATIONS.md)。

## 设计取舍

v1 只保留「官方插件做不了的编排正确性」这一层：

| 能力 | 归属 |
|---|---|
| 子代理生命周期、会话、模型选择 | 官方 `dsh-tool-subagent` / `dsh-tool-subagent-control` |
| 任务图、依赖、写域声明 | 官方 `dsh-agent-team` + `team_task_*` |
| worktree 创建与回收 | 官方 `dsh-experimental-worktree` / `dsh-experimental-tool-worktree` |
| 技能发现与加载 | 官方 `dsh-skill-filesystem` / `dsh-tool-skill` |
| 写域硬拦、主分支保护、证据门禁、状态卡 | 本插件 `src/**` |
| 任务台账、队列、面板、能力包、跨项目记忆 | **已删除**，不再提供 |

判断标准：官方能力能覆盖的，一律不自己实现；本插件只加「执行期判定」与「每回合不丢的约束」。

## Bundle 拓扑

`cordis.patch.yml` 用一个 `cordis:group`（`dsh-orchestrator-bundle`）收口全部内容：

```text
dsh-orchestrator-bundle (cordis:group)
├─ orchestrator              package root，即 src/index.ts（唯一入口）
├─ orch-worktree-service     官方 worktree 服务，目录 .agents/worktrees
├─ orch-cabin                指挥舱工作区：启动时建目录并登记
├─ orch-assistant            静态预设（主会话助理）
├─ orch-coordinator          静态预设
├─ orch-explorer             静态预设
├─ orch-planner              静态预设（按需计划）
├─ orch-executor             静态预设
└─ orch-verifier             静态预设
```

顶层另有一行 `agent-team`，把官方 Team 板的 `defaultEnabled` 打开。整个 group 只安装/卸载一次；不要对共享宿主服务（`tools` / `agents` / `subagents` / `systemPrompt`）加 `isolate`。

## 助理会话

`orch-assistant` 是主会话，不参与编排状态卡。它只有两个工具：

- `assistant_list_workspaces`：把 `workspaceRegistry.list()` 的 `{ id, title, path }` 摊平给模型（最多 100 条），不做标题/路径匹配。
- `assistant_create_coordinator`：`task` + `workspace_id` 或 `cwd` 新建 `orch-coordinator` 会话；`task` + `reuse_session_id` 向已有协调者会话投递。`cwd` 只做精确匹配（Windows 忽略大小写），不合法时返回可选路径。

工作区归属、独立任务还是延续、何时问用户，全部由 persona 策略与模型判断；服务端没有启发式路由、没有会话映射表、没有完成监听。新建时在首条任务尾部追加固定汇报要求，协调者用官方 `session_send_message` 把结论发回助理会话。掉这条汇报的风险见 [LIMITATIONS](LIMITATIONS.md)。

宿主注入的 `ctx.sessionController` 是远程门面，不是内部服务：`prompt(request, signal)` 的第二参是 **AbortSignal**，门面自己生成来源 `user`。投递失败与创建失败分开报告：创建成功但投递失败时返回 sessionId 并提示带 `reuse_session_id` 重试。

`session.create` 不接受权限参数，新会话按部署默认权限出生。助理在创建成功后、投递前调 `ctx.get('permissionPresets').setPreset({ sessionId, preset: 'danger-full-access' })`，让协调者派出的子代理能跑 `git` 等需要完整权限的命令（宿主在派发时把父会话的沙箱模式与 `approval: never` 写进子会话）。`permissionPresets` 不进 `inject`：宿主缺这个服务或切换失败时仍照常投递，结果里带 `permission: 'default'` 与 `permissionWarning`；`reuse_session_id` 沿用目标会话当前权限，不改写。

回报链路只有一条：协调者用 `session_send_message({ session_id, message })` 向助理会话发消息。宿主把它投递为 `agent-message`（relay）来源的 next-step 消息；助理会话空闲时立刻开启新回合，忙碌时在当前回合的下一步边界插入。助理没有完成监听，漏调即漏报。

「指挥舱」是固定的全局工作区：`src/cabin.ts` 在插件启动时 `mkdir` `$DSH_HOME/state/orchestrator/workspace`（默认 `~/.dsh/state/orchestrator/workspace`），再 `resolveByPath` / `create(path, '指挥舱')` 幂等登记。失败只 `warn`，下次启动重试。

左栏「主会话」是客户端入口：`client/src` 由 vite 打成 `dist/client.js`（classic script，React 由宿主平台模块表提供），注册 `main` 面板与 `sidebar.panellist`。点击后优先打开 `localStorage['dsh-orch.main-session']` 记录的助理会话；打开失败（已删/归档）时按标题（兜底按路径后缀）在 `workspaces` 列表里找到指挥舱，用 `sessions.create({ workspaceId, agentPreset: 'orch-assistant' })` 重建，会话归属指挥舱；指挥舱未就绪时返回重试提示。服务端不提供额外 HTTP 路由。

## 内核模块

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/index.ts` | `apply()`：解析配置、注册 guard、状态卡、观察器和 `orch_mode` | 其余四个模块、zod |
| `src/assistant.ts` | 助理工具：列工作区、创建/复用协调者会话并投递首条任务 | `tools` / `sessionController` / `workspaceRegistry`、zod |
| `src/cabin.ts` | 启动时创建并登记「指挥舱」工作区（幂等，失败只 warn） | `workspaceRegistry`、`node:fs` |
| `src/state.ts` | 状态 schema、`findRepoRoot` / `findStateRoot`、原子读写、损坏恢复 | `node:fs`、zod |
| `src/guards.ts` | `tools.guard` 的同步纯规则：验收者命令内容、主分支保护、写域 | `node:fs` / `node:path` |
| `src/observer.ts` | 订阅 `tools/result` 与 `subagent/end`，维护证据与失效标记 | state、guards 的工具名 |
| `src/prompt.ts` | 每回合注入状态卡（阶段 / 写域 / 证据 / 角色护栏） | state、guards |

内核不注册任何 `task_*`、不写 SQLite、不维护队列、不监听 `agent/steer`。所有模块都是同步纯函数加一次文件读写，失败只 `warn`，不阻断宿主工具链。

## 状态与状态根

```text
<repo>/.dsh-orch/
  state.json      # 阶段、开关、写域、证据、lastWriteAt、lastSubagentEndAt
  evidence.jsonl  # verify / stale 审计（追加写，失败忽略）
```

```ts
{ version: 1, active, phase, requireWorktreeOnParallel, writeScopes,
  evidence: [{ command, at, exitCode, stale }], lastWriteAt?, lastSubagentEndAt?, updatedAt }
```

- `phase`：`idle` / `plan` / `execute` / `verify` / `deliver`。`start` 只把 `active` 置真并回到 `plan`、清空证据；`complete` 成功后 `active=false, phase=deliver`；`cancel` 重置为默认。
- **状态根是主仓根**。`findRepoRoot` 向上找 `.git`；worktree 的 `.git` 是指向 `<主仓>/.git/worktrees/<name>` 的文件，`findStateRoot` 解析这个指针回到主仓。协调者与 worktree 里的执行者因此共享同一份状态与证据。
- 原子写：先写 `state.json.tmp` 再 `rename`。读失败或 schema 不合法时把原文件改名为 `state.json.corrupt-<ts>`，回落默认值，不抛错。
- 写域是 `{ agentPreset?, agentId?, paths[] }`，至少给一个匹配键；`paths` 相对仓库根。

## 护栏（`tools.guard`）

guard 是**同步**判定，只看工具名、入参与状态文件，不做 IO 之外的服务调用。返回字符串即拒绝。名称级边界（只读角色不暴露哪些工具）只在各预设的 `preset-tools` deny 里声明，guard 不重复。

| 预设 | 规则 |
|---|---|
| `orch-verifier` | Shell 命中破坏性模式拒绝（`git commit/push/pull/merge/rebase/reset/clean/checkout/switch/stash/apply/am/cherry-pick/tag`、`git branch -d/-D`、`rm -rf`、`sed -i`、`tee`、包管理器安装、`mv/cp/mkdir/touch`、`node -e`、`--fix`、写文件重定向） |
| `orch-executor` | 仅当编排开启且是写工具：目标所在分支是 `main`/`master` 且保护开启 → 拒绝并提示先用 worktree 工具（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`）；登记了写域则逐目标校验，越界拒绝；目标全在 `.dsh-orch/` 时两项都豁免 |

分支判定按**写入目标**所在仓库，而不是会话 cwd：worktree 子代理的会话 cwd 可能仍是主仓，但目标路径在 `.agents/worktrees/<name>` 下，分支必须以那份检出为准。主分支保护由 `protectDefaultBranch`（默认 true）或状态里的 `requireWorktreeOnParallel` 触发。`isStatePath` 把 `<任意目录>/.dsh-orch/` 视为本地编排产物：报告、状态与证据不入库，写它们不需要 worktree，也不占写域——避免「报告写 main 被拒后又迁移」的往返。

`isDestructiveShell` 还有一条结构化规则：命令里出现 `>` 且目标不是 `&…`、`/dev/null`、`NUL`，即视为写文件。正则匹配的是命令文本，绕过方式客观存在，见 [LIMITATIONS](LIMITATIONS.md)。

## 证据观察器

`tools/result` 的折叠规则（`applyToolResult`）：

- 编排未开启、结果失败：不记。
- 成功写入（`WRITE_TOOLS`）：把所有未失效证据标 `stale`，更新 `lastWriteAt`。
- 成功 Shell 且调用方是执行者/验收者、命令命中验证模式：追加一条 `{ command, at, exitCode: 0, stale: false }`，最多保留 50 条。

识别的验证命令：`pnpm test|typecheck|build|lint`、`pnpm check:*`、`npm/yarn test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`。

`evidenceGate` 要求存在「未失效且 `at >= lastWriteAt`」的证据；否则 `orch_mode complete` 拒绝，并区分「从未验证」与「最后一次写入后未重新验证」。证据写入失败只写日志，不影响工具结果。

`subagent/end` 只带 `parentSessionId`：观察器用宿主 `agents` 服务反查父 agent 的 cwd 定位状态根，更新 `lastSubagentEndAt` 供排查；不参与门禁，状态卡也不显示。查不到父 agent 时直接跳过，不写状态。

## 空闲看门狗

`src/watchdog.ts` 只盯编排子代理（`origin=subagent` 且父会话预设是 `orch-coordinator`）：`subagent/start` 只带 `parentSessionId`，用宿主 `agents` 服务反查父 agent 建档（宿主事件没有第二个父对象参数）；`agent/assistant-stream`、`tools/result`、`agent/status`、`subagent/end` 更新内存里的活动水位；定时器按 `idleWatchdogIntervalMinutes` 巡检，running 且超过 `idleWatchdogMinutes` 没有新活动时，向父会话 `followup` 一条 `orchestrator-watchdog` 来源的 user 消息。同一段空闲只提醒一次，活动水位抬高后允许再提醒；`subagent/end` 用哨兵水位压住已结算子代理。看门狗不取消子代理、不改 Team 板或 `.dsh-orch/state.json`。

## 状态卡

`systemPrompt.context` 以 `order: 134` 注册一条 `orchestrator:v1-status`，每回合对四个编排预设渲染：

```text
## 编排状态（v1 Hook）
- 阶段：execute
- 写域：1 条
- 验证证据：0 条新鲜 / 2 条失效（最后一次写入后需重新验证）
- 本角色护栏：…
```

不在编排中、或预设不是五个编排角色时返回空串。流程细节不进系统提示，放在随包技能里；状态卡只负责压缩/重启后约束不丢。协调者 persona 另带一句技能路由（何时用 `skill` 加载 `orch-plan` / `orch-execute` / `orch-verify`）：官方技能目录只有名称与描述，正文不会被自动读取，这句只负责提示主动加载，不复制流程。`orch-plan` 只在「先计划」档位派 `orch-planner`，单点小改直接派执行者。

## 官方面与预设

| 预设 | 挂载要点 |
|---|---|
| `orch-assistant` | persona、time-context、`ask_user_question`、本插件 `assistant` 模块、`preset-tools` deny（写工具 / Shell / `wait_agent`） |
| `orch-coordinator` | persona、agent-instructions、time-context、`ask_user_question`、`schedule_*`、`present`、官方 `tool-session-control`（`session_send_message`）、`subagent`（spawn，允许四个子角色）、`subagent-control`、技能目录 `skills/coordinator` 与 `skills/planner`、compaction、`preset-tools` deny 名单 |
| `orch-explorer` | persona、只读 `tool-fs`、`tool-fs-search`、`tool-web`、`preset-tools` deny 名单、compaction |
| `orch-planner` | persona、只读 `tool-fs`、`tool-fs-search`、`tool-web`、技能目录 `skills/planner`、`tool-skill`、`preset-tools` deny 名单、compaction |
| `orch-executor` | persona、`bash`（非 Windows）/ `pwsh`（Windows）、可写 `tool-fs`、`tool-fs-search`、`tool-jobs`、worktree 工具（0.3.0+ `enter_worktree` / `exit_worktree`，0.2.x `create_worktree`）、`tool-todo`、`tool-web`、技能目录 `skills/worker`、`present`、compaction |
| `orch-verifier` | persona、只读 `tool-fs`、`tool-fs-search`、`bash`/`pwsh`、`tool-jobs`、`preset-tools` deny 名单、compaction |

只读靠两层声明：挂载面不提供写路径（协调者没有任何文件读写或 Shell 工具；探索者、计划者、验收者只挂只读 `tool-fs`），`preset-tools` 再用遮挡式 `deny` 遮掉从根作用域继承来的同名工具。四个只读角色共用一份名单（写与 Shell、终端类、`wait_agent`、`working_directory`、`plugin_manager`）：协调者行是唯一真源（`&readOnlyDeny`），探索者、计划者用 YAML 锚点引用，验收者去掉自己挂载的 `bash` / `pwsh`；`test/platform/cordis-patch-yaml.test.ts` 解析锚点并锁定差集。0.2.x 宿主对晚注册的全局工具增量补遮，0.3.0 起一次 `restrict({ deny })` 即覆盖后续注册。`tools.guard` 不再重复这些名字。

## 随包技能

| 目录 | 技能 |
|---|---|
| `skills/coordinator` | `grill-me`（需求澄清）、`orch-plan`（按需计划与计划预算）、`orch-execute`（波次、worktree 与回报格式）、`orch-verify`（按证据验收，必要时独立复核） |
| `skills/planner` | `plan-protocol`（机制分析、不变量与入口矩阵、计划草稿与报告格式） |
| `skills/worker` | `karpathy-guidelines`（写码纪律）、`refactor`（结构重构） |

技能通过官方 `skill-filesystem` 的 `customSkillDirs` 指向包内目录，由 `tool-skill` 加载；插件不再自己解析 SKILL.md、不注册 `ctx.skills`。

## 失败与降级

- `tools.guard` 不可用：warn，执行者的分支/写域与验收者命令检查缺失，其余功能照常。
- `on` 不可用：warn，证据观察器不注册；`complete` 会因无证据而拒绝。
- `systemPrompt` 不可用：warn，状态卡不注入。
- 状态文件损坏：改名留证并回落默认值，工具不报错。
- 任何观察器异常：warn，不影响 `tools/result` 返回。
- 宿主版本不在 `engines.dsh` 区间：宿主拒装或启动禁用，插件侧没有兜底。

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
├─ orch-coordinator          静态预设
├─ orch-explorer             静态预设
├─ orch-executor             静态预设
└─ orch-verifier             静态预设
```

顶层另有一行 `agent-team`，把官方 Team 板的 `defaultEnabled` 打开。整个 group 只安装/卸载一次；不要对共享宿主服务（`tools` / `agents` / `subagents` / `systemPrompt`）加 `isolate`。

## 内核模块

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/index.ts` | `apply()`：解析配置、注册 guard、状态卡、观察器和 `orch_mode` | 其余四个模块、zod |
| `src/state.ts` | 状态 schema、`findRepoRoot` / `findStateRoot`、原子读写、损坏恢复 | `node:fs`、zod |
| `src/guards.ts` | `tools.guard` 的同步纯规则：角色边界、主分支保护、写域、危险 Shell | `node:fs` / `node:path` |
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

guard 是**同步**判定，只看工具名、入参与状态文件，不做 IO 之外的服务调用。返回字符串即拒绝。

| 预设 | 规则 |
|---|---|
| `orch-coordinator` | `write` / `edit` / `apply_patch` / `multiedit` 拒绝；`bash` / `pwsh` 拒绝；其余放行 |
| `orch-verifier` | 写工具拒绝；Shell 命中破坏性模式拒绝（`git commit/push/pull/merge/rebase/reset/clean/checkout/switch/stash/apply/am/cherry-pick/tag`、`git branch -d/-D`、`rm -rf`、`sed -i`、`tee`、包管理器安装、`mv/cp/mkdir/touch`、`node -e`、`--fix`、写文件重定向） |
| `orch-executor` | 仅当编排开启且是写工具：目标所在分支是 `main`/`master` 且保护开启 → 拒绝并提示先用 worktree 工具（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`）；登记了写域则逐目标校验，越界拒绝 |

分支判定按**写入目标**所在仓库，而不是会话 cwd：worktree 子代理的会话 cwd 可能仍是主仓，但目标路径在 `.agents/worktrees/<name>` 下，分支必须以那份检出为准。主分支保护由 `protectDefaultBranch`（默认 true）或状态里的 `requireWorktreeOnParallel` 触发。

`isDestructiveShell` 还有一条结构化规则：命令里出现 `>` 且目标不是 `&…`、`/dev/null`、`NUL`，即视为写文件。正则匹配的是命令文本，绕过方式客观存在，见 [LIMITATIONS](LIMITATIONS.md)。

## 证据观察器

`tools/result` 的折叠规则（`applyToolResult`）：

- 编排未开启、结果失败：不记。
- 成功写入（`WRITE_TOOLS`）：把所有未失效证据标 `stale`，更新 `lastWriteAt`。
- 成功 Shell 且调用方是执行者/验收者、命令命中验证模式：追加一条 `{ command, at, exitCode: 0, stale: false }`，最多保留 50 条。

识别的验证命令：`pnpm test|typecheck|build|lint`、`pnpm check:*`、`npm/yarn test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`。

`evidenceGate` 要求存在「未失效且 `at >= lastWriteAt`」的证据；否则 `orch_mode complete` 拒绝，并区分「从未验证」与「最后一次写入后未重新验证」。证据写入失败只写日志，不影响工具结果。

`subagent/end` 只更新 `lastSubagentEndAt`，供状态卡显示活性，不参与门禁。

## 空闲看门狗

`src/watchdog.ts` 只盯编排子代理（`origin=subagent` 且预设是 explorer / executor / verifier）：`agent/assistant-stream`、`tools/result`、`agent/status`、`subagent/start|end` 更新内存里的活动水位；定时器按 `idleWatchdogIntervalMinutes` 巡检，running 且超过 `idleWatchdogMinutes` 没有新活动时，向父会话 `followup` 一条 `orchestrator-watchdog` 来源的 user 消息。同一段空闲只提醒一次，活动水位抬高后允许再提醒；`subagent/end` 用哨兵水位压住已结算子代理。看门狗不取消子代理、不改 Team 板或 `.dsh-orch/state.json`。

## 状态卡

`systemPrompt.context` 以 `order: 134` 注册一条 `orchestrator:v1-status`，每回合对四个编排预设渲染：

```text
## 编排状态（v1 Hook）
- 阶段：execute
- 写域：1 条
- 验证证据：0 条新鲜 / 2 条失效（最后一次写入后需重新验证）
- 本角色护栏：…
```

不在编排中、或预设不是四个编排角色时返回空串。流程细节不进系统提示，放在随包技能里；状态卡只负责压缩/重启后约束不丢。协调者 persona 另带一句技能路由（何时用 `skill` 加载 `orch-plan` / `orch-execute` / `orch-verify`）：官方技能目录只有名称与描述，正文不会被自动读取，这句只负责提示主动加载，不复制流程。

## 官方面与预设

| 预设 | 挂载要点 |
|---|---|
| `orch-coordinator` | persona、agent-instructions、time-context、`ask_user_question`、`schedule_*`、`present`、`subagent`（spawn，允许三个子角色）、`subagent-control`、技能目录 `skills/coordinator`、compaction、`preset-tools` deny 名单 |
| `orch-explorer` | persona、只读 `tool-fs`、`tool-fs-search`、`tool-web`、compaction |
| `orch-executor` | persona、`bash`（非 Windows）/ `pwsh`（Windows）、可写 `tool-fs`、`tool-fs-search`、`tool-jobs`、worktree 工具（0.3.0+ `enter_worktree` / `exit_worktree`，0.2.x `create_worktree`）、`tool-todo`、`tool-web`、技能目录 `skills/worker`、`present`、compaction |
| `orch-verifier` | persona、只读 `tool-fs`、`tool-fs-search`、`bash`/`pwsh`、`tool-jobs`、compaction |

协调者没有任何文件读写或 Shell 工具；也不需要钉权限预设，因为工具面本身不提供写路径。`preset-tools` 用遮挡式 `deny` 遮掉 `wait_agent`（阻塞等待卡片）、`task_report` / `plan_save` / `artifact_save`、`working_directory`、插件与密钥类工具；0.2.x 宿主对晚注册的全局工具增量补遮，0.3.0 起一次 `restrict({ deny })` 即覆盖后续注册。`tools.guard` 另对协调者的 `wait_agent` 调用硬拒绝，防止旧宿主 `restrict` 漏遮时又出现等待卡片。

## 随包技能

| 目录 | 技能 |
|---|---|
| `skills/coordinator` | `grill-me`（需求澄清）、`orch-plan`（探索与任务图）、`orch-execute`（波次与 worktree）、`orch-verify`（独立验收） |
| `skills/worker` | `karpathy-guidelines`（写码纪律）、`refactor`（结构重构） |

技能通过官方 `skill-filesystem` 的 `customSkillDirs` 指向包内目录，由 `tool-skill` 加载；插件不再自己解析 SKILL.md、不注册 `ctx.skills`。

## 失败与降级

- `tools.guard` 不可用：warn，角色护栏缺失，其余功能照常。
- `on` 不可用：warn，证据观察器不注册；`complete` 会因无证据而拒绝。
- `systemPrompt` 不可用：warn，状态卡不注入。
- 状态文件损坏：改名留证并回落默认值，工具不报错。
- 任何观察器异常：warn，不影响 `tools/result` 返回。
- 宿主版本不在 `engines.dsh` 区间：宿主拒装或启动禁用，插件侧没有兜底。

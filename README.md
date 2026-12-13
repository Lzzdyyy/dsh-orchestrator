# dsh-orchestrator

> **一句话定位**：给 DeepSeek Harness 加一套轻量编排——协调者只规划与派活，执行者在 worktree 里改码，验收者用真实命令取证；插件只保留一层写域护栏、证据门禁和状态卡。

- npm：`@wjj865-code/dsh-orchestrator`（当前 `1.4.0`）｜仓库：<https://github.com/wjj865-code/dsh-orchestrator>｜License：MIT
- Node `>= 22.18`｜兼容基线 **DSH 0.3.0-rc.1**（同时兼容 0.2.2-rc.2–rc.5）：`engines.dsh` 声明 `>=0.2.2-rc.2 <0.4.0-0`，区间外宿主拒装或启动时禁用（见 [docs/compat.md](docs/compat.md)）
- 安装：插件页「添加插件」→ 粘贴 `@wjj865-code/dsh-orchestrator@1.4.0` → **彻底退出 DSH 再启动**

**三分钟看懂**：装插件 → 新开 `orch-coordinator` 会话 → `orch_mode` 开启编排 → 用 `team_task_*` 拆任务、优先 `send_message` 续派已有子代理、没有可复用的才 `subagent` 新派 → 并行改码的执行者各开 worktree → 验收者跑真实测试 → 证据新鲜才允许 `orch_mode complete` 交付。也可以点左栏「主会话」：它在固定的「指挥舱」工作区里打开 `orch-assistant` 会话，由助理按任务选择工作区并创建协调者会话。

## 安装与升级

1. DSH → 插件 → **添加插件**，粘贴 `@wjj865-code/dsh-orchestrator@1.4.0`。编排内核、worktree 服务、客户端入口与 6 个 Preset 收口在一个 `cordis:group` 里，只需装这一次。
2. **彻底退出 DSH 再启动**（只关窗口不生效）：宿主侧代码在进程启动时加载，刷新页面不会换版本。
3. 自检：新建会话时能看到 `orch-assistant` / `orch-coordinator` / `orch-explorer` / `orch-planner` / `orch-executor` / `orch-verifier` 六个预设，左栏出现「主会话」，工作区列表里出现「指挥舱」；协调者会话的工具表里有 `orch_mode`、`subagent`、`team_task_*`、`session_send_message`，没有 `write` / `edit` / `pwsh` / `wait_agent` 与终端类工具。
4. 升级 = 装新版 + 彻底重启。`1.0.0` 是破坏性架构升级，旧 `0.55.x` 的 `task_*`、面板、能力包与 SQLite 台账已退役，迁移说明见下文「从 0.55.x 升级」。

从源码开发见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)。

## 六个角色

| 预设 | 定位 | 工具面 |
|---|---|---|
| `orch-assistant` | 主会话：判断工作区，创建或复用协调者会话并汇总回报 | `assistant_list_workspaces` / `assistant_create_coordinator` / `ask_user_question`；无写文件、无 Shell、无终端、无任务板工具 |
| `orch-coordinator` | 规划、拆 DAG、派子代理、按证据验收 | 无写文件、无 Shell、无终端；`subagent` / `subagent-control` / `team_task_*` / `orch_mode` / `session_send_message` / 技能 |
| `orch-explorer` | 只读调研、定位代码与根因 | 只读 `read` / `glob` / `grep` + web |
| `orch-planner` | 先计划时做机制分析并产出带证据的计划草稿 | 只读 `read` / `glob` / `grep` + web + `plan-protocol` 技能；无写工具、无 Shell |
| `orch-executor` | 按写域或独立 worktree 改码并自测 | 完整文件读写 + Shell + worktree 工具（`enter_worktree`，0.2.x 为 `create_worktree`）+ worker 技能 |
| `orch-verifier` | 独立复查 diff、跑测试与类型检查 | 只读文件 + Shell；Shell 禁写仓/提交/推送/删除/重定向 |

协调者的只读不是权限预设，而是预设层的事实：预设不挂写工具与 Shell，`preset-tools` 再声明式遮掉从根作用域继承来的写/Shell/终端/插件管理类工具（探索者、计划者、验收者共用同一份名单）。运行期 `tools.guard` 只管声明式表达不了的两类：执行者的分支与写域、验收者的命令内容。

助理新建的协调者会话在投递任务前切到完整权限（`danger-full-access`）：协调者自己没有 Shell，但 `git` 这类命令要靠它派出的执行者 / 验收者跑，子代理继承父会话的沙箱与审批策略。切换失败不阻断派发，结果里带 `permissionWarning`。

助理不做启发式路由：它先把 `workspaceRegistry` 的工作区列表交给模型，由模型按标题与路径判断归属、判断复用还是新建；判断不了就用 `ask_user_question` 问用户。左栏「主会话」只记住一个助理会话 id；打开失败时在服务端启动时登记的「指挥舱」工作区里重建，指挥舱未就绪则提示稍后重试。

## 一次完整编排

### 1. 开启编排

在 `orch-coordinator` 会话里：

```json
{ "action": "start" }
```

状态写进**仓库根**的 `.dsh-orch/state.json`。建议把 `.dsh-orch/` 加进项目 `.gitignore`。

### 2. 拆任务（官方 Team 板）

用 `team_task_create` / `team_task_update` 建任务图：`blockedBy` 表达依赖，`writeScopes` 表达写域。任务图只读展示在 DSH 原生 Team UI，插件不再维护自己的队列或面板。

### 3. 登记写域（可选，但推荐）

```json
{
  "action": "scope",
  "writeScopes": [
    { "agentPreset": "orch-executor", "paths": ["src/core", ".agents/worktrees"] }
  ]
}
```

写域路径相对仓库根。登记后，执行者写到范围外会被拒绝。

### 4. 派执行者

派发遵循「最少子代理」：先 `list_agents` 看有没有同角色、上下文可复用的已有子代理，有就用 `send_message` 续派，不新建；有依赖的任务串成链按顺序做；只有互不依赖且写域不重叠的任务才并行；调研默认只派一个 `orch-explorer`，追问续派同一个（规则全文在 `orch-plan` 与 `orch-execute` 技能里）。计划按需进入：单点、可回退、验收清楚的小改直接派执行者；跨仓库、≥5 文件、重构/迁移、不可逆或推远端/发布才走计划——派一个 `orch-planner` 做机制分析（基线、不变量、入口矩阵、接缝、分级证据），再把结论压成决策完备、形式紧凑的 3–5 小节计划。新建用官方 `subagent` 工具，按 `agent_preset` 选角色；并行改码时执行者先进入隔离 worktree（DSH 0.3.0+ 调 `enter_worktree`，0.2.x 调 `create_worktree`）：

- 官方 `@deepseek-ai/dsh-experimental-worktree` 在 `<repo>/.agents/worktrees/<name>` 建隔离检出；
- 会话切到新检出后，写入按该检出分支判定，主分支保护不会误伤；
- 写文件成功后，旧的验证证据全部标记失效。

报告就是子代理的结束消息；确需文件时写 `<仓库根>/.dsh-orch/reports/`——该目录不入库，不受主分支保护与写域限制，不用为写报告先进 worktree。

### 5. 验收（按需独立复核）

默认采信执行者自证充分的报告（命令、退出码、关键输出）；报告自证不足、高风险（安全/权限/迁移/发布）或跨模块大改时才派 `orch-verifier`。复核只覆盖改动面与直接依赖，失败修复后优先续派原验收者复验。以下命令成功会记一条新鲜证据：

`pnpm test` / `pnpm check:*` / `pnpm run typecheck|build|lint`、`npm test`、`yarn test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`。

### 6. 结单与交付

```json
{ "action": "complete" }
```

只要「最后一次写入之后没有新的验证证据」，`complete` 会拒绝并说明原因。通过后可 `present` 交付。`cancel` 重置状态。

## 护栏与证据

- **协调者 / 探索者 / 计划者**：写工具与 Shell 不在工具面里（预设不挂 + `preset-tools` deny），模型看不到也无从调用。
- **验收者**：不挂写工具；Shell 命中 `git commit/push/reset/checkout…`、`rm -rf`、`sed -i`、`tee`、包管理器安装、`mv/cp/mkdir/touch`、`node -e`、`--fix` 或文件重定向时拒绝。
- **执行者**：编排开启时，写入目标所在分支是 `main` / `master` 且开启 `protectDefaultBranch`（默认 true）→ 拒绝并提示先用 worktree 工具隔离（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`）；有写域时逐路径校验。`.dsh-orch/` 内的状态与报告不入库，豁免这两项检查。
- **证据**：只观察执行者/验收者的成功验证命令；任何成功写入都会让旧证据失效；状态卡每回合注入到四个编排预设。

## 状态与文件

| 路径 | 内容 |
|---|---|
| `<仓库根>/.dsh-orch/state.json` | 阶段、开关、写域、证据、最后写入时间；原子写，损坏自动改名留证并回落默认值 |
| `<仓库根>/.dsh-orch/evidence.jsonl` | `verify` / `stale` 审计事件，追加写，失败不阻断工具链路 |
| `<仓库根>/.dsh-orch/reports/` | 可选的长报告/产物落点；不入库，不受主分支保护与写域限制 |

worktree 的 `.git` 指针会解析回主仓根，所以协调者与 worktree 里的执行者共享同一份状态。旧版 `$DSH_HOME/state/orchestrator` 不会被读取或删除。

## 配置

配置写在当前 profile 的 `cordis.patch.yml`（`id: orchestrator` 那一行）：

```yaml
- id: orchestrator
  name: '@wjj865-code/dsh-orchestrator'
  config:
    protectDefaultBranch: true
    idleWatchdog: true
    idleWatchdogMinutes: 15
```

保存后重载插件或重启 DSH 生效。完整说明见 [docs/CONFIG.md](docs/CONFIG.md)。

## 从 0.55.x 升级

`1.0.0` 删除了自建重型运行时，以下能力不再由本插件提供：

| 旧能力 | 现在怎么办 |
|---|---|
| `task_create` / `task_query` / `task_message` / `task_report` 等 12 个工具 | 用官方 `team_task_*` 拆任务、`subagent` 派角色、子代理自身结果回报 |
| 任务台 / 主会话面板 / 能力包 / 专家角色 / 跨项目记忆 | 已移出核心；需要时用对应外部插件或 DSH 原生能力 |
| SQLite 台账、队列、自动续跑、日报 | 已删除；任务图与状态改由 Team 板 + `.dsh-orch/state.json` 承担。空闲看门狗以轻量形式保留（只提醒、不改状态） |
| `dsh-orchestrator-coordinator` / `dsh-orchestrator-worker` 预设 | 换成 `orch-coordinator` / `orch-executor`（另有 explorer / verifier） |
| 计划审批、worktree 分支命名、机器验收 `checks` | 用技能流程、官方 worktree 工具（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`）与真实验证命令 + 证据门禁 |
| 旧 `$DSH_HOME/state/orchestrator` 数据 | 保留不删；新版不读取。需要旧行为就继续用 `0.55.x` |

## 常见问题

| 现象 | 处理 |
|---|---|
| 装完还是旧行为 | 没有彻底退出 DSH 再启动；刷新页面不会换版本。 |
| 协调者工具表没有 `write` / `pwsh` | 设计如此：协调者只规划与派活。改码派 `orch-executor`。 |
| 协调者没有 `wait_agent` / 「等待结果」 | 设计如此：派发后结束回合，子代理完成消息自动接力；根会话保持空闲，用户随时可输入（Queue 或 Steer）。 |
| 执行者写文件被拒，提示先开 worktree | 当前在 `main`/`master` 上写。先调 worktree 工具（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`），或由协调者登记写域并允许直写（不推荐）。 |
| `orch_mode complete` 被拒 | 最后一次写入后没有新的测试/类型检查证据；重跑验证命令再结单。 |
| 找不到 `orch-*` 预设 | 宿主版本不在兼容区间，或安装后没重启；看插件页报错与 [docs/compat.md](docs/compat.md)。 |
| 技能没出现 | 协调者从 `skills/coordinator` 发现，执行者从 `skills/worker` 发现；确认插件包内 `skills/` 完整。 |
| 状态文件损坏 | 内核会把坏文件改名为 `state.json.corrupt-<时间戳>` 并回落默认值；重新 `orch_mode start` 即可。 |

## 安全边界

- 写域与主分支保护是**执行期硬拦**，不是提示词约束；
- 证据门禁只认可识别的验证命令，且要求发生在最后一次写入之后；
- 协调者不挂文件系统工具，需要看代码就派 `orch-explorer`，需要计划就派 `orch-planner`；
- 状态文件在仓库内，敏感信息不应写入任务描述或证据命令；
- 平台沙箱、Windows ACL、worktree 回收等限制见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md)。

## 深入了解

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 内核模块、状态机、护栏与观察器接线 |
| [docs/TOOLS.md](docs/TOOLS.md) | `orch_mode` 与各预设工具面、随包技能 |
| [docs/CONFIG.md](docs/CONFIG.md) | 配置键、状态文件与生效语义 |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | 单仓同根、沙箱与已退役能力边界 |
| [docs/compat.md](docs/compat.md) | 宿主兼容基线 |
| [docs/testing.md](docs/testing.md) | 测试、门禁与真机探针 |
| [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) | 开发、构建与发版 |
| [CHANGELOG.md](CHANGELOG.md) | 破坏性变更与版本历史 |

## License

MIT

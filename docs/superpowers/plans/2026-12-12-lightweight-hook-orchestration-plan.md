# DSH Orchestrator 轻量化架构改造正式方案（Cordis Group + 官方内置底座 + Hook 编排核）

- 日期：2026-12-12
- 适用基线：`@wjj865-code/dsh-orchestrator@0.55.1`（分支 `main`，`8db5166`）
- 目标宿主：**DeepSeek Harness (DSH) `>=0.2.2-rc.2 <0.3.0-0`**（已在本地真实 `0.2.2-rc.5` 隔离环境完成 P0 实测）
- 改造目标：
  1. **单次装卸**：用 `cordis:group` + `package.json` `dependencies` 组合自有编排核与依赖插件，用户只执行一次 `dsh plugin add` / `remove`。
  2. **去重外移**：把非核心任务编排能力（子代理派发、控制通信、团队任务板、Worktree、只读隔离、Skill 发现、定时/目标）全部交回 **DSH 官方内置插件**或经兼容验证的外部插件。
  3. **轻量化 Hook 内核**：将核心编排改为 OMC 风格的 **Hooks → Skills → Presets → File State** 形态，将宿主 API 耦合从 **17 个服务**压缩至 **4 个稳定公开面**。

---

## 1. 现状盘点与痛点量化

当前仓库（`8db5166`）已拆分为 10 个内部包，但仍属于“重型自建运行时”：

| 区域 | 文件数 | 代码行数 | 主要职责与现状问题 |
|---|---:|---:|---|
| `packages/runtime-core` | 36 | 5,720 | SQLite 台账、快照、记忆库、产物保护、子会话失败监听、日报 |
| `packages/runtime-task` | 24 | 4,186 | 自研子代理派发（调 `subagents.startActivation`）、写域门控/占位、验收执行器 |
| `packages/kernel` | 34 | 3,887 | 17 个宿主服务访问层、配置 Schema、日志与工具函数 |
| `packages/pack` | 15 | 3,137 | 能力包工厂、动态 preset 注册、随包技能注册器 |
| `packages/surfaces-tools` | 14 | 3,027 | 12 个自研模型工具（`task_create`/`task_query`/`task_message`/`task_report` 等） |
| `packages/surfaces-domain` | 6 | 2,934 | 自研“指挥舱”主会话管理、上下文观测、导航待办、权限钉死 |
| `packages/runtime-flow` | 9 | 2,570 | 队列调度、结算、启动对账、自动续跑、交付巡检、空闲看门狗 |
| `packages/runtime-agents` | 9 | 2,360 | 动态角色预设注册、内置 6 角色、Goal 桥接、交接契约 |
| `packages/surfaces-host` | 12 | 2,116 | 9 段宿主装配、协调者策略渲染、面板路由 |
| `packages/surfaces-core` | 9 | 1,738 | 上下文事实计算、引导流程、面板读模型 |
| `entry/` + `index.ts` + `preset-tools.ts` | 9 | 1,183 | 入口胶水与预设工具遮挡 |
| `client/src/` | 55 | 9,776 | 强耦合 8 个宿主 UI 模块的自定义任务台客户端 |
| **合计（不含 `test/`）** | **232** | **42,614** | **服务端 32,838 行 + 客户端 9,776 行；强依赖 17 个宿主内部/半公开服务** |

核心结构性矛盾：
- **重复造轮子**：DSH `0.2.2-rc.5` 已原生提供 `dsh-tool-subagent`（含 `allowedAgentPresets`、`modelSelection`、`modelDiscovery`）、`dsh-tool-subagent-control`（`list_agents`/`send_message`/`interrupt_agent`/`wait_agent`）、`dsh-agent-team`（`team_task_*` 含 `blockedBy` 与 `writeScopes`）、`dsh-experimental-worktree`、`dsh-skill-filesystem`（含 `customSkillDirs`）。当前插件在 `cordis.patch.yml` 中主动 **deny 掉这些原生工具**，再用 3 万行代码重建了一套近似体系。
- **高脆性宿主耦合**：直接操作 `subagents.startActivation`、`sessionController`、`sessions`、`sessionPersistence`、`permissionPresets`、`agentPresets.register/select`、`workspaceChanges`、`workspaceRegistry`、`tokenMeter`、`sessionQuery`、`goals`、`schedule`、`planMode` 与 8 个客户端 UI 槽位，宿主每次 rc 升级都需要大面积探针与适配。

---

## 2. P0 真机实测基线（DSH `0.2.2-rc.5`）

以下结论均已在隔离 `DSH_HOME` 中通过真实 `dsh.cmd` CLI + `dsh web` + 真实 Windows 沙箱执行验证，作为本方案的硬约束：

| 探针 | 实测结论 | 对方案的硬约束 |
|---|---|---|
| **P0-1 子代理跨目录写 & 权限继承** | 1. 父会话挂 `permissionPresets: read-only` 会传染给子代理，导致写子代理全拒。<br>2. 父会话在 `cockpit`、子代理 `cwd = target-repo` 时：子代理 `session.header.cwd` 仍是 `cockpit`；调 `sandboxPolicy.registerWritableRoot(child.session, targetDir)` 仅放行 `write` 工具，**Windows `windows-acl` 进程沙箱明确忽略 `additionalWritableRoots`**，子进程（`pwsh`/`git`/`create_worktree`）仍 `EPERM`。<br>3. 父会话直接打开在 `target-repo` 时，子代理 `write` 与 `create_worktree` 全通。 | **① 协调者严禁钉 `read-only` 权限预设**，只读靠“preset 不挂写/Shell 工具 + `tools.guard`”实现。<br>**② 主架构定位于单仓同根编排（协调者开在目标仓库根）**；若需多仓跨目录写，不能靠官方 `subagent({ cwd })`，必须显式走独立模式（见 §6 决策 D1）。 |
| **P0-2 官方 `subagent` + 只读 preset + `customSkillDirs` + `tools.guard`** | 1. `dsh-tool-subagent` 配 `allowedAgentPresets` 自动生成 `agent_preset` 枚举参数，并附带 `model`/`reasoning_effort`/`list_subagent_models`。<br>2. `dsh-tool-fs` 配 `{ read: true, write: false, edit: false, applyPatch: false }` 原生构造零写工具只读 preset。<br>3. `dsh-skill-filesystem` 配 `customSkillDirs` 原生发现随包 `SKILL.md`。<br>4. `ctx.tools.guard(exec => ...)` 实测可同步拦截落盘（读取 `exec.arguments`）。 | 全面采用官方 `subagent` + 静态角色 preset + 官方 `skill-filesystem` + `ctx.tools.guard`，彻底删除自研派发器、动态角色注册、`skill-bundled` 与 `model_routes`。 |
| **P0-3 `cordis:group` 单次装卸 & 外部插件门禁** | 1. 打包为 `.tgz`（或发 npm）后 `dsh plugin add` 自动拉起并 hoist `dependencies` 中的外部插件，`dsh plugin remove` 一次卸净。<br>2. `dsh-subagent-pro@1.3.2`（`engines.dsh: 0.2.0-rc.2`）与 `dsh-hooks-plugin@0.2.15`（`peerDependencies: ^0.1.0-rc.6`）被 `0.2.2-rc.5` 兼容硬门禁拒绝；`worktree-mgr` 不存在；仅 `dsh-worktree-guard@0.2.4` 通过门禁。<br>3. `dsh-worktree-guard` 在根 `cordis:group` 注册会把 9 个 `worktree_*` 工具暴露给所有 preset（含只读子代理）。 | **① 不依赖**不兼容的 `dsh-subagent-pro` / `dsh-hooks-plugin`。<br>**② 默认只依赖官方内置插件**；`dsh-worktree-guard@0.2.4` 作为可选增强，若引入必须收口作用域或由 `preset-tools` 对只读/协调者 preset 遮挡。<br>**③ 本地联调必须 `npm pack` → `dsh plugin add <tgz>`**（`link:` 不装 `dependencies`）。 |
| **P0-4 官方 `create_worktree`** | 同仓库根场景下，子代理调用 `create_worktree` 在 `<repo>/.agents/worktrees/<branch>` 建树成功，随后 `write` 写入新 worktree 直接成功，且会话归档时官方 `WorktreeService` 自带干净分支自动回收。 | 直接用官方 `@deepseek-ai/dsh-experimental-worktree`（根服务）+ `@deepseek-ai/dsh-experimental-tool-worktree`（仅挂在写执行者 preset），替代 1,418 行自研 `worktree/`。 |

另两项实测细节必记入配置规范：
- `@deepseek-ai/dsh-tool-fs-search` 挂载时必须显式写 `config: { sampleOverCapGlobResults: false }`，否则创建该 preset 会话时抛配置校验错误。
- `cordis:group` 的 `isolate` 仅用于组内私有服务（如 `compaction` / `toolResultPruner`），**禁止**隔离 `tools`、`agents`、`subagents`、`systemPrompt`、`worktrees`、`agentTeams` 等共享宿主服务。

---

## 3. 目标架构总览

新架构从“自建重型编排平台（42k 行 / 17 宿主服务）”转为 **“官方内置底座 + 极薄 Hook 编排核 + 声明式 Preset & Skills（~1.2k–1.8k 行核心代码 / 4 宿主公开面）”**：

```
┌─────────────────────────────────────────────────────────────────────────┐
│  安装与组合层（单次装卸）：@wjj865-code/dsh-orchestrator (1 npm pkg)      │
│  package.json (dsh.bundle.patch + optional external deps)               │
│  cordis.patch.yml ──► cordis:group (原子启停、统一卸载)                   │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
        ┌───────────────────────┴────────────────────────┐
        ▼                                                ▼
┌───────────────────────────────┐        ┌───────────────────────────────┐
│  DSH 官方内置能力底座（零自研） │        │  极轻 Hook 编排内核（~1.2k 行） │
│  • dsh-tool-subagent (派发/模型)│        │  仅依赖 4 个公开稳定面：        │
│  • dsh-tool-subagent-control  │        │  1. ctx.tools.guard           │
│    (list/send/interrupt/wait) │        │  2. ctx.systemPrompt.context  │
│  • dsh-agent-team + tool + ui │        │  3. ctx.on(tools/result,      │
│    (共享任务板/依赖/写域/UI)    │        │     subagent/end, agent/status)│
│  • dsh-experimental-worktree  │        │  4. ctx.tools.register (1工具) │
│    + tool-worktree (隔离+回收) │        │                               │
│  • dsh-agent-preset + tool-fs │        │  状态唯一真源：                │
│    (静态角色 + 零写只读 preset) │        │  <workspace>/.dsh-orch/       │
│  • dsh-skill-filesystem       │        │  (state.json + evidence.jsonl)│
│    (customSkillDirs 随包技能)  │        └───────────────┬───────────────┘
└───────────────────────────────┘                        │
                                                         ▼
                                         ┌───────────────────────────────┐
                                         │  声明式编排资产（纯 Markdown） │
                                         │  skills/                      │
                                         │   • orch-plan   (拆解+依赖+写域)│
                                         │   • orch-execute(波次派发+WT)  │
                                         │   • orch-verify (证据先行验收) │
                                         │   • grill-me / karpathy / ... │
                                         │  静态 Presets（4 个标准角色）：│
                                         │   • orch-coordinator (协调者) │
                                         │   • orch-explorer    (只读探索)│
                                         │   • orch-executor    (写执行者)│
                                         │   • orch-verifier    (只读验收)│
                                         └───────────────────────────────┘
```

---

## 4. 三大核心目标的详细设计

### 4.1 目标一：用 `cordis:group` 实现单次安装与原子管理

#### `package.json` 关键配置
```jsonc
{
  "name": "@wjj865-code/dsh-orchestrator",
  "version": "1.0.0",
  "type": "module",
  "main": "./lib/index.js",
  "exports": {
    ".": "./lib/index.js",
    "./preset-tools": "./lib/preset-tools.js",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json"
  },
  "engines": {
    "node": ">=22.18",
    "dsh": ">=0.2.2-rc.2 <0.3.0-0"
  },
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  },
  "dependencies": {
    "zod": "^4.6.7"
    // 如确认启用主分支强保护且接受外部包，可追加：
    // "dsh-worktree-guard": "^0.2.4"
  }
}
```

#### `cordis.patch.yml` 组合拓扑（所有编排服务与 Preset 收口到一个顶层 `cordis:group`）
```yaml
- insert:
    - id: dsh-orchestrator-bundle
      name: cordis:group
      group: true
      config:
        # 1) 极轻 Hook 编排核（仅注入 tools / systemPrompt，按需可选读取 agents）
        - id: orch-hook-core
          name: '@wjj865-code/dsh-orchestrator'

        # 2) 官方内置 Worktree 服务（根注册服务，工具仅挂载到写执行者 preset）
        - id: orch-worktree-service
          name: '@deepseek-ai/dsh-experimental-worktree'
          config:
            retainOnArchive: false
            directory: '.agents/worktrees'
            namePrefix: 'orch-'

        # 3) 协调者 Preset：零写工具、不钉 read-only 权限预设、直连官方 subagent + team_task
        - id: orch-coordinator-preset
          name: '@deepseek-ai/dsh-agent-preset'
          config:
            id: orch-coordinator
            name: 编排协调者
            description: 规划任务图、派发角色子代理、按证据验收；不直接改文件或跑写命令。
            order: 80
            plugins:
              - id: persona
                name: '@deepseek-ai/dsh-persona'
                config:
                  prefix: 你是编排协调者：拆解目标、用 team_task_* 建任务图、用 subagent 按角色派发并行子代理、用只读验收角色核验真实证据后交付；不直接写代码或跑构建命令。
              - id: agent-instructions
                name: '@deepseek-ai/dsh-agent-instructions'
                config: { maxBytes: 65536 }
              - id: time-context
                name: '@deepseek-ai/dsh-time-context'
              - id: tool-ask-user
                name: '@deepseek-ai/dsh-tool-ask-user'
              - id: tool-present
                name: '@deepseek-ai/dsh-tool-present'
              - id: delegation
                name: cordis:group
                group: true
                config:
                  - id: tool-subagent-control
                    name: '@deepseek-ai/dsh-tool-subagent-control'
                    config: { interrupt: true }
                  - id: tool-subagent
                    name: '@deepseek-ai/dsh-tool-subagent'
                    config:
                      provider: spawn
                      toolName: subagent
                      modelSelection: true
                      modelDiscovery: true
                      agentPreset: orch-explorer
                      allowedAgentPresets:
                        - orch-explorer
                        - orch-executor
                        - orch-verifier
              - id: skill-filesystem
                name: '@deepseek-ai/dsh-skill-filesystem'
                config:
                  customSkillDirs:
                    - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@wjj865-code/dsh-orchestrator/package.json')), 'skills/coordinator')
              - id: tool-skill
                name: '@deepseek-ai/dsh-tool-skill'
              - id: compaction
                name: cordis:group
                group: true
                isolate:
                  compaction: true
                  toolResultPruner: true
                config:
                  - id: compaction-basic
                    name: '@deepseek-ai/dsh-compaction-basic'
                  - id: command-compact
                    name: '@deepseek-ai/dsh-command-compact'
                  - id: tool-result-pruner
                    name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                    config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }
              - id: preset-tools
                name: '@wjj865-code/dsh-orchestrator/preset-tools'
                config:
                  # 仅遮挡会污染协调者职责的全局工具（保留官方 subagent / team_task_*）
                  deny:
                    - working_directory
                    - plugin_manager
                    - request_secret
                    - request_connector

        # 4) 只读探索者 Preset（零写工具 + 零 Shell）
        - id: orch-explorer-preset
          name: '@deepseek-ai/dsh-agent-preset'
          config:
            id: orch-explorer
            name: 只读探索者
            description: 检索代码、阅读文档与分析根因，零写入权限。
            order: 81
            plugins:
              - id: persona
                name: '@deepseek-ai/dsh-persona'
                config:
                  prefix: 你是只读探索子代理，负责查清代码结构、定位根因与返回带文件路径和行号的证据；不修改任何文件。
              - id: tool-fs
                name: '@deepseek-ai/dsh-tool-fs'
                config: { read: true, write: false, edit: false, applyPatch: false }
              - id: tool-fs-search
                name: '@deepseek-ai/dsh-tool-fs-search'
                config: { sampleOverCapGlobResults: false }
              - id: tool-web
                name: '@deepseek-ai/dsh-tool-web'
                config: { fetch: true, searchTimeoutMs: 60000 }

        # 5) 写执行者 Preset（完整读写 + Shell + 官方 create_worktree + 编码技能）
        - id: orch-executor-preset
          name: '@deepseek-ai/dsh-agent-preset'
          config:
            id: orch-executor
            name: 代码执行者
            description: 按分配的写域或独立 worktree 完成最小改动并自测。
            order: 82
            plugins:
              - id: persona
                name: '@deepseek-ai/dsh-persona'
                config:
                  prefix: 你是代码执行子代理。并行改码前优先用 create_worktree 隔离分支；严守指派的写域并给出真实命令验证结果。
              - id: agent-instructions
                name: '@deepseek-ai/dsh-agent-instructions'
                config: { maxBytes: 65536 }
              - id: tool-bash
                name: '@deepseek-ai/dsh-tool-bash'
                disabled: !!js process.platform === 'win32'
              - id: tool-pwsh
                name: '@deepseek-ai/dsh-tool-pwsh'
                disabled: !!js process.platform !== 'win32'
              - id: tool-fs
                name: '@deepseek-ai/dsh-tool-fs'
                config: { read: true, write: true, edit: true, applyPatch: true }
              - id: tool-fs-search
                name: '@deepseek-ai/dsh-tool-fs-search'
                config: { sampleOverCapGlobResults: false }
              - id: tool-jobs
                name: '@deepseek-ai/dsh-tool-jobs'
              - id: tool-worktree
                name: '@deepseek-ai/dsh-experimental-tool-worktree'
              - id: tool-todo
                name: '@deepseek-ai/dsh-tool-todo'
                config: { allowParallelInProgress: true }
              - id: skill-filesystem
                name: '@deepseek-ai/dsh-skill-filesystem'
                config:
                  customSkillDirs:
                    - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@wjj865-code/dsh-orchestrator/package.json')), 'skills/worker')
              - id: tool-skill
                name: '@deepseek-ai/dsh-tool-skill'

        # 6) 独立验收者 Preset（只读文件 + 受限测试命令；由 tools.guard 禁写）
        - id: orch-verifier-preset
          name: '@deepseek-ai/dsh-agent-preset'
          config:
            id: orch-verifier
            name: 独立验收者
            description: 独立复查 diff 并运行测试/类型检查，不修改业务代码。
            order: 83
            plugins:
              - id: persona
                name: '@deepseek-ai/dsh-persona'
                config:
                  prefix: 你是独立验收子代理：核查实际 diff 与测试输出，给出 PASS/FAIL 与命令证据；禁止修改源码。
              - id: tool-fs
                name: '@deepseek-ai/dsh-tool-fs'
                config: { read: true, write: false, edit: false, applyPatch: false }
              - id: tool-fs-search
                name: '@deepseek-ai/dsh-tool-fs-search'
                config: { sampleOverCapGlobResults: false }
              - id: tool-bash
                name: '@deepseek-ai/dsh-tool-bash'
                disabled: !!js process.platform === 'win32'
              - id: tool-pwsh
                name: '@deepseek-ai/dsh-tool-pwsh'
                disabled: !!js process.platform !== 'win32'
```

**安装与卸载体验**：
- 用户安装：`dsh plugin add @wjj865-code/dsh-orchestrator`（仅一次；Cordis 整组挂载所有服务与 4 个预设）。
- 用户停用：在插件页关闭 `dsh-orchestrator-bundle` 一个开关，全部 Hook、Worktree 服务与 4 个 Preset 原子卸载。
- 用户卸载：`dsh plugin remove @wjj865-code/dsh-orchestrator`，主包与任何 `dependencies` 一起清理干净。

---

### 4.2 目标二：非核心能力迁移与模块裁撤清单

按现有 10 个内部包 + 客户端逐项映射替代关系：

| 现有能力 / 包 | 当前体量 | 替代方案 | 处置 |
|---|---:|---|---|
| 子代理派发、模型路由、并发控制（`runtime-task/dispatch*`、`surfaces-tools/task-create`、`model-routes`） | ~4,800 行 | 官方 `@deepseek-ai/dsh-tool-subagent`（`allowedAgentPresets` + `modelSelection` + `modelDiscovery` + `list_subagent_models`） | **删除自研** |
| 子代理状态查寻、追问、中断、等待、通知与空闲看门狗（`task-query`、`task-message`、`notify`、`watchdog`、`child-tool-failure`） | ~3,200 行 | 官方 `@deepseek-ai/dsh-tool-subagent-control`（`list_agents`、`send_message`、`interrupt_agent`、`wait_agent`）+ DSH 原生子代理回报投递 | **删除自研** |
| 持久化任务板、依赖图、写域冲突提示、面板 UI（`runtime-core/ledger*`、`runtime-flow/queue*`、`client/src/*`） | ~14,500 行 | 官方 `@deepseek-ai/dsh-agent-team` + `dsh-tool-agent-team`（`team_task_create/get/list/update`，内置 `blockedBy`、`writeScopes`、`revision` 乐观锁与原生 `dsh-client-ui-agent-team` 投影 UI）+ `.dsh-orch/state.json` 极简模式状态 | **删除自研**（若用户坚持保留自定义看板则仅留 ≤300 行只读状态条） |
| Worktree 创建/清理/状态（`runtime-core/worktree*`、`wiring/worktree`） | ~1,600 行 | 官方 `@deepseek-ai/dsh-experimental-worktree` + `dsh-experimental-tool-worktree`（归档自动回收）；主分支防误写由 40 行 `tools.guard` 或可选 `dsh-worktree-guard@0.2.4` 补齐 | **删除自研** |
| 动态角色预设与角色管理（`runtime-agents/role-preset`、`builtin-roles`、`role-manage`） | ~1,800 行 | 静态声明在 `cordis.patch.yml` 的 4 个标准 Preset（`orch-coordinator`/`orch-explorer`/`orch-executor`/`orch-verifier`）+ 用户自行通过 DSH 原生 Preset 扩展 | **改为静态配置** |
| 自研随包技能注册（`packages/pack/src/skill-bundled.ts`） | ~350 行 | 官方 `@deepseek-ai/dsh-skill-filesystem` 的 `customSkillDirs`（按 `skills/coordinator/` 与 `skills/worker/` 目录隔离，无需写一行 TS） | **删除自研** |
| “指挥舱”独立主会话、上下文压力弹卡、引导、日报调度（`surfaces-domain/main-session*`、`main-context*`、`main-nav`、`onboarding`、`digest`） | ~4,600 行 | 用户直接在目标仓库打开会话并选 `orch-coordinator` 预设；上下文压缩用官方 `compaction-basic` + `command-compact`；定时任务直接用官方 `dsh-tool-schedule` | **删除自研** |
| Goal 桥接、结算对账、自动续跑、交付补收集（`runtime-agents/goal`、`runtime-flow/settlement/reconcile/auto-resume/delivered`） | ~2,600 行 | 官方 `dsh-subagent` 生命周期 + `dsh-agent-team` 持久化在 Lead Session Log（重启随会话自然恢复，无需外部 SQLite 对账） | **删除自研** |
| 产物存储、计划落盘、受控工作区读（`artifact-save`、`plan-save`、`read-workspace`、`artifact/*`） | ~2,100 行 | 项目内 `.dsh-orch/plans/` 与 `.dsh-orch/reports/` + 官方 `present` 工具交付；协调者如需看代码派 `orch-explorer` | **收口为文件约定** |
| 能力包工厂（`packages/pack/*`、`packs/*`、`capability-pack`） | ~3,400 行 | 非核心编排能力：拆为独立可选插件包，或改为普通 `skills/` 目录 | **移出核心包** |
| 跨项目记忆（`runtime-core/memory*`、`memory-note`） | ~1,600 行 | 非核心编排能力：拆为独立记忆插件，或借助项目级 `AGENTS.md` / `.dsh-orch/notes.md` | **移出核心包** |

**减码估算**：
- 服务端：`32,838 行` → **`~1,200–1,600 行`**（减少 **~95%**）
- 客户端：`9,776 行` → **`0 行`**（复用官方 `dsh-client-ui-agent-team` + `dsh-client-ui-subagent`；如需保留极简状态角标则 ≤300 行）
- 宿主服务耦合：`17 个服务` → **`4 个公开 API`**

---

### 4.3 目标三：极轻 Hook 编排内核设计（OMC 风格）

新内核定位为 **“规则执行器 + 状态投影器”**，而非“自建调度引擎”——调度、会话、模型、通信全归 DSH 官方，内核只做 **四件官方插件没做的事**：

#### 1. 仅保留的 4 个宿主 API 依赖（硬契约）
| 宿主 API | 用途 | 是否必需 |
|---|---|---|
| `ctx.tools.guard(fn)` | 同步工具前置拦截（核心护栏） | **必需**（`inject: ['tools', 'systemPrompt']`） |
| `ctx.systemPrompt.context(fn)` | 每回合注入当前编排模式、阶段、活跃约束与未清验收项 | **必需** |
| `ctx.on('tools/result' \| 'subagent/end' \| 'agent/status', fn)` | 观察工具执行与子代理结算，自动更新状态与记录验证命令证据 | **必需**（无事件时优雅降级） |
| `ctx.tools.register(tool)` | 仅注册 **1 个极薄工具 `orch_mode`**（切换/查询/取消编排模式与写入阶段检查点） | **必需** |

> 零依赖清单（彻底移除）：`subagents.startActivation`、`sessionController`、`sessions`、`sessionPersistence`、`permissionPresets`、`agentPresets`、`workspaceRegistry`、`tokenMeter`、`sessionQuery`、`workspaceChanges`、`planMode`、`goals`、`schedule`、`connection`、`dsh-client-ui-*`。

#### 2. 内核 5 个模块（合计 ~1,200 行 TypeScript，全量 `zod` 边界校验）
```
src/
├── index.ts              (~120 行)  Cordis 插件入口：注册 guard / prompt / listener / 1 个工具
├── state.ts              (~250 行)  .dsh-orch/state.json 原子读写（zod schema + 阶段判别联合 ADT）
├── guards.ts             (~320 行)  tools.guard 护栏规则集（纯函数，单测 100% 覆盖）
├── observer.ts           (~260 行)  tools/result & subagent/end 观察器（记录证据、防假完成）
├── prompt.ts             (~180 行)  每回合极简状态摘要注入（≤300 tokens，不重复 Skill 正文）
└── preset-tools.ts       (~120 行)  保留现有极薄 preset 作用域 deny 工具（从仓库复用）
```

#### 3. 核心 Hook 规则（`guards.ts` + `observer.ts`）

1. **角色硬边界护栏（`tools.guard`）**：
   - `orch-coordinator`：任何写文件/Shell 工具调用一律拒绝（即使未来用户自定义追加了全局写工具，仍双保险兜底）。
   - `orch-verifier`：允许运行测试/类型检查/只读 git 命令（`git status`/`git diff`/`git log`/`pnpm test`/`tsc` 等），**拒绝** `write`/`edit`/`apply_patch` 以及破坏性或写仓命令（`git commit`/`git push`/`rm -rf`/重定向写源码等）。
2. **主分支保护护栏（`tools.guard`）**：
   - 当 `.dsh-orch/state.json` 开启 `requireWorktreeOnParallel: true`（或配置开启 `protectDefaultBranch: true`）且 `orch-executor` 当前处于 `main`/`master` 分支时，拦截 `write`/`edit`/`apply_patch`，返回明确纠偏提示：`请先调用 create_worktree 创建隔离分支后再修改文件`。
   - **完全替代外部 `dsh-worktree-guard` 的核心价值**，且不往只读 preset 注入任何多余工具。
3. **写域越界护栏（`tools.guard`）**：
   - 若当前编排状态为子代理登记了 `allowedWritePaths`（从 `team_task` 的 `writeScopes` 或 `orch_mode` 同步），拦截子代理修改范围外的文件，把官方 `dsh-agent-team` 的 **advisory 写域提示升级为硬拦截**。
4. **证据先行验收门禁（`observer.ts` + `prompt.ts`）**：
   - `observer.ts` 监听 `tools/result`，自动捕获 `orch-executor` / `orch-verifier` 成功执行过的验证命令（测试/typecheck/build 退出码与时间戳）并追加到 `.dsh-orch/evidence.jsonl`；一旦之后又发生文件写入，自动把既有验证证据标记为 `stale`。
   - 在 `orch_mode({ action: 'complete' })` 或进入 `deliver` 阶段时，若缺少“最后一次写入之后的新鲜验证证据”，拒绝结单并列出缺失项（落实 `No fake completion` 红线）。
5. **会话状态回注（`prompt.ts`）**：
   - `ctx.systemPrompt.context` 每回合按 `agent.session.header.agentPreset` 注入极短状态卡（当前阶段 `plan | execute | verify | idle`、活跃任务数、验证证据是否过期、必须遵守的当前阶段护栏），让主/子代理在压缩或重启后零丢失续跑。

#### 4. 编排闭环（Skills 承载流程，Hook 承载底线）
- `skills/coordinator/orch-plan/SKILL.md`：引导协调者先派 `orch-explorer` 摸清代码，再用官方 `team_task_create` 建 DAG（填 `blockedBy` + `writeScopes`），必要时用 `ask_user_question` 澄清。
- `skills/coordinator/orch-execute/SKILL.md`：按依赖波次并发调用官方 `subagent({ agent_preset: 'orch-executor', model, prompt })`，要求并行写任务先调 `create_worktree`。
- `skills/coordinator/orch-verify/SKILL.md`：强制派独立 `orch-verifier` 复查 diff 与跑测试；未拿到 fresh PASS 证据不得交付。
- `skills/worker/karpathy-guidelines/SKILL.md` & `refactor/SKILL.md`：直接复用现有高价值 worker 技能。

---

## 5. 必须先拍板的 3 个架构决策

在开始动代码前，以下 3 项边界决定最终代码形态与保留范围：

| 编号 | 决策点 | 选项 A（推荐：彻底轻量化） | 选项 B（折中保留） |
|---|---|---|---|
| **D1** | **单仓编排 vs 跨仓 Cockpit** | **单仓同根**：协调者直接在目标仓库根打开，100% 走官方 `subagent` + `create_worktree`，Windows 进程沙箱全通，零自研派发代码。 | 保留一个独立的跨仓子会话启动器（仅在 `targetDir !== parent.cwd` 时绕开官方 `subagent` 创建独立 `header.cwd = targetDir` 会话，多留 ~500 行 + `sessionController` 耦合）。 |
| **D2** | **任务板与 UI** | **全面切换官方 `dsh-agent-team`**：复用 `team_task_*` + 官方 `dsh-client-ui-agent-team` 面板，删除 SQLite 台账与 `client/src`（-24k 行）。 | 保留 `.dsh-orch/state.json` + 一个 ≤300 行的极简状态栏客户端组件（只读展示当前模式与验证状态，不重建任务台）。 |
| **D3** | **能力包 & 跨项目记忆** | **移出本包**：`packs/` 改为普通 Skill 或独立仓库；跨项目记忆单独拆包，本包聚焦纯编排。 | 作为本包内两个**零宿主耦合**的独立可选子插件（独立 `cordis:group` 条目，默认关闭）。 |

---

## 6. 分阶段实施路线图

建议在新分支（如 `feat/v1-lightweight-hook-arch`）按 4 个阶段推进，每阶段均有可独立验收的里程碑：

### Phase 1：官方底座组合与 `cordis:group` 单次装卸（约 1–2 天）
- **改动**：
  - 拆分 `skills/` 为 `skills/coordinator/` 与 `skills/worker/`，精简并改写 `orch-plan` / `orch-execute` / `orch-verify` 以对齐官方 `subagent` + `team_task_*` + `create_worktree`。
  - 新增新一代 `cordis.patch.yml`（先用独立分支或开关验证），完整配置 `dsh-orchestrator-bundle` `cordis:group` 与 4 个静态 Preset。
  - 将 P0 探针沉淀为可重复执行的 `scripts/probe-dsh-bundle.mjs`（自动 `npm pack` → 隔离 `DSH_HOME` → `dsh plugin add` → `dsh web` 实测 → `dsh plugin remove`）。
- **验收标准**：
  - `node scripts/probe-dsh-bundle.mjs` 全绿：单次装卸干净、4 个 Preset 工具面符合预期、同仓 `write` 与 `create_worktree` 成功、`customSkillDirs` 发现全部随包技能。

### Phase 2：极轻 Hook 编排内核实现（约 2–3 天）
- **改动**：
  - 实现 `src/state.ts`、`src/guards.ts`、`src/observer.ts`、`src/prompt.ts`、`src/index.ts`（含单一 `orch_mode` 工具）。
  - 编写完整单元测试（覆盖全部 `tools.guard` 拦截规则、写域匹配、主分支保护、证据新鲜度失效、状态文件损坏恢复）。
  - 在 `scripts/probe-dsh-bundle.mjs` 中追加真机 Hook 回归：验证协调者写拒、验收者写拒、主分支写拒、越界写域拒、验证证据落盘与 stale 判定。
- **验收标准**：
  - 单元测试 100% 通过 + 真机探针全绿；内核代码总量 ≤ 1,500 行；`inject` 仅包含 `['tools', 'systemPrompt']`。

### Phase 3：旧重型运行时退役与依赖清理（约 2–3 天）
- **改动**：
  - 按决策 D1/D2/D3 删除已被替代的 `packages/*`、`entry/*`、`client/src/*`、旧 `test/*` 以及 `vite` / `react` / `zustand` 等重型客户端构建依赖（若 D2 选 A）。
  - 若 D3 选择保留能力包或记忆，则先抽成独立仓库或独立包后再清理主仓。
  - 更新 `scripts/check-metrics.ts`、`scripts/check-boundaries.ts`、`scripts/check-contracts.ts` 以匹配新架构基线。
- **验收标准**：
  - `pnpm run typecheck && pnpm test` 全绿；
  - `package.json` 不再声明 8 个 `dsh-client-ui-*` 强注入依赖（若选 D2-A）；
  - 宿主耦合审计仅剩 4 个公开 API。

### Phase 4：文档重写、迁移说明与发布验证（约 1 天）
- **改动**：
  - 更新 `README.md`、`docs/ARCHITECTURE.md`、`docs/TOOLS.md`、`docs/CONFIG.md`、`docs/compat.md`、`docs/LIMITATIONS.md`、`CHANGELOG.md`（写清从 `0.55.x` 升级的破坏性变更与旧 `$DSH_HOME/state/orchestrator` 处理说明）。
  - 升版本为 `1.0.0-rc.1`（破坏性架构升级，遵循 semver）。
- **验收标准**：
  - `pnpm run prepublishOnly` 全绿（含 `check:docs`、`check:docrefs`、`check:version`）；
  - 真实 `dsh plugin add <packed-tgz>` 在本机 `DSH 0.2.2-rc.5` 跑通一次完整的 `plan → parallel worktree execute → verifier verify → deliver` 端到端任务。

---

## 7. 风险矩阵与底线保障

| 风险 | 影响 | 缓解策略 |
|---|---|---|
| 官方 `@deepseek-ai/dsh-experimental-worktree` 仍带 `experimental` 前缀，后续 DSH 版本可能改名或转正 | 升级 DSH 时 `cordis.patch.yml` 找不到包 | `engines.dsh` 继续锁 `<0.3.0-0`；在 `scripts/probe-dsh-bundle.mjs` 里做发版前真机门禁；如转正只需改 `cordis.patch.yml` 一行。 |
| 官方 `dsh-agent-team` 默认 `defaultEnabled: false`（新会话需先启用 Team 模式才会暴露 `team_task_*`） | 若未启用，`team_task_*` 不可见 | 在 `orch-coordinator` 的 `orch-plan` skill 中说明先确认 Team 模式，或在 `cordis.patch.yml` 评估是否配 `dsh-agent-team` 的 `defaultEnabled: true`（Phase 1 探针实测确认）。 |
| `dsh-tool-subagent` 派生子代理时父会话若被用户手动切到 `read-only` 权限预设，写子代理会被沙箱拦截 | 执行者无法落盘 | `prompt.ts` 检测（或首步工具失败观察到 `read-only mode` 标记时）立刻提示用户将主会话权限切回 `workspace-write`，协调者自身安全已由无写工具 + `tools.guard` 保证。 |
| 历史用户从 `0.55.x` 升级后存在旧 SQLite 台账与旧预设名（`dsh-orchestrator-coordinator`） | 旧会话切换或历史数据预期落差 | 升主版本 `1.0.0`，不删除用户 `$DSH_HOME/state/orchestrator` 旧目录；在 `CHANGELOG.md` 提供清晰的“保留旧版 `0.55.x` 或迁移至 `1.0.0`”说明。 |

---

## 8. 不可弱化红线核对

- **只读协调者红线**：Preset 不挂写/Shell 工具 + `tools.guard` 双保险，不依赖脆性的父会话 `read-only` 权限预设。
- **并行写安全红线**：`orch-executor` 并行改码强制 worktree 隔离 + `tools.guard` 主分支保护 + `writeScopes` 写域硬拦截。
- **验收真实性红线**：`observer.ts` 追踪真实命令退出与写后失效标记，杜绝跳过测试直接宣称完成。
- **最小依赖与原子装卸红线**：`cordis:group` 一键启停/卸载，宿主依赖收敛至 4 个公开 API，零第三方不兼容插件。

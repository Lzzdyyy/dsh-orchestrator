---
name: orch-execute
description: 按依赖波次派发子代理执行任务图：每个任务先判「续派已有子代理（send_message）还是新建（subagent）」，有依赖的串行、互不依赖且写域不重叠的并行，并行写先要求子代理调 enter_worktree/create_worktree 隔离分支；派发后结束回合由完成消息接力，用官方 list_agents / send_message / interrupt_agent 管理执行并同步 team_task_update。
whenToUse: 任务图已经就绪、准备派发子代理查代码或改代码，或者一批任务在并发运行中需要协调波次推进、追问纠偏与状态更新时。
---

# orch-execute：续派优先、依赖定串并、并行必隔离

目标：用最少的子代理安全推进任务图：能续派就不新建，有依赖就串行，只有互不依赖且写域不重叠的任务才并行。

## 每个任务先判「续派」还是「新建」

1. `list_agents` 看已有子代理。
2. 命中 **同角色 + 上下文覆盖该任务**（同模块或同批文件、基于它的结论或改动继续、追问细节）+ **已结束或空闲** → 用 `send_message` 把任务发给原智能体续做，不调用 `subagent`。它保留了已读文件、已进的 worktree 与已有改动，省掉重复读取。
3. 续派失败（找不到、已归档、拒收）或没有可复用的 → `subagent` 新建。

续派和新建一样要写清下面「派发 Prompt 必含 4 要素」——复用的是上下文，不是省略要求。

## 波次派发规则

1. **只派发未阻塞任务**
   - 查看任务板（`team_task_list`），找出所有 `status === 'pending'` 且 `blockedBy` 已全部 `completed` 的任务，组成当前波次。
   - 依赖链上的任务等前置完成后再派；同一波次里只有互不依赖且写域不重叠的任务才并发调用 `subagent`。
   - 互不依赖但写域重叠的任务不要并发：留到前一任务结束后，优先 `send_message` 续派给做它的那个执行者。
   - 调研一次只派一个 `orch-explorer`，追问和深挖走续派；只有问题之间互不依赖、且每个问题都要读一批互不重叠的资料时，才并发多个。

2. **按角色选择 `agent_preset`**
   - 纯代码阅读/根因排查：`agent_preset: 'orch-explorer'`（零写权限）。
   - 代码实现/测试编写/重构：`agent_preset: 'orch-executor'`（完整读写 + Shell + worktree 工具：0.3.0+ `enter_worktree` / 0.2.x `create_worktree`）。
   - 独立代码审查与验收：`agent_preset: 'orch-verifier'`（零写文件工具，仅读与跑验证命令，详见 `orch-verify`）。
   - 如需按复杂度选模型，先用 `list_subagent_models` 查看可用模型，再在 `subagent` 中传入 `model` / `reasoning_effort`。

3. **并行写强制 Worktree 隔离**
   - 当同波次有 **2 个及以上写任务**，或用户/项目规范要求不在默认分支（`main`/`master`）直接修改时，必须在派发 prompt 中明确要求 `orch-executor`：
     > 动手修改任何文件前，先进入隔离 worktree：DSH 0.3.0+ 调用 `enter_worktree({ name: '<type>/<slug>' })`（已有同名 worktree 则直接进入，否则新建；回到源检出用 `exit_worktree`），0.2.x 调用 `create_worktree({ name: '<type>/<slug>' })`。工具只接受 `name` 和 `from`，没有 `branch` 参数；`name` 同时是分支名和检出目录，省略 `name` 会自动生成 `orch-<id>-<rand>`。在新 worktree 内完成改动与自测，汇报实际分支名、worktree 路径、改动文件列表与实测命令输出；实际分支与预期不符时停下来报告。
   - 单个串行小改动且允许在当前特性分支直接改时，可省略 worktree 隔离，但仍必须遵守任务的 `writeScopes`。
   - **同一 worktree 不允许两个写任务同时修改**；需要复用同一分支继续改时，先等前一个任务结束，再用 `send_message` 续派给原执行者。

4. **派发 Prompt 必含 4 要素**
   - **目标**：要达成什么可观测结果。
   - **写域约束**：允许修改哪些文件/目录（与 `writeScopes` 一致），明确禁止越界修改无关文件。
   - **隔离要求**：是否必须先进入 worktree（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`，参数 `{ name: '<type>/<slug>' }`），以及建议的 `name`（同时作为分支名和检出目录）。
   - **自测要求**：完成前必须实际运行的验证命令及需要回报的输出摘要。

## 执行期管理

- **派发后结束回合**：`subagent` 调用会立即返回「started」，子代理完成时 DSH 自动投递 settlement 消息——父会话空闲时该消息开启新回合，忙碌时在下一步送达。当前波次派完后若只剩等结果，直接结束回合让完成消息接力，不要轮询。
- **不主动阻塞**：协调者工具面已禁用 `wait_agent`，用户随时可以输入新消息。需要查看全局活跃子代理时用 `list_agents`；确需在同一回合收齐结果时，结束回合让完成消息接力，不要把等待塞回工具调用。
- **追问与纠偏**：子代理汇报缺项、跑偏或需要补充测试时，优先用 `send_message` 在原会话继续；明确走错方向且无法挽回时，用 `interrupt_agent` 及时止损。
- **同步任务板**：每次派发/完成/失败后，用 `team_task_update` 更新任务状态与最新 `revision`；每波完成后立刻派发新解锁的下游波次。
- **严防主会话 `read-only` 沙箱误伤**：若 `orch-executor` 回报 `sandbox: file access denied under read-only mode`，说明当前会话被切到了只读权限预设，请立刻提示用户将主会话切回 `workspace-write`（协调者自身只读已由无写工具与 Hook 护栏保证）。
- **沙箱拒绝不是代码失败**：执行者或验收者回报 `EPERM`、`Access is denied`、命名管道等拒绝时，不要重试或改代码绕过；用 `ask_user_question` 让用户把权限切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access` 可覆盖新建子代理）或在本地终端重跑，再复验。

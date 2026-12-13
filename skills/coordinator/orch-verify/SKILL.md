---
name: orch-verify
description: 交付前的独立验收协议：所有代码改动完成后必须派独立的 orch-verifier 复查真实 git diff 并运行测试/类型检查/构建命令；没有最后一次改动之后的新鲜 PASS 证据不得宣称完成或交付。
whenToUse: 实现子代理汇报完成、准备收尾合并、或准备向用户宣布任务完成之前；严禁跳过独立验收直接结单。
---

# orch-verify：证据先行独立验收

核心红线：**没有在最后一次代码写入之后新鲜执行通过的命令证据，一律不得宣称完成。**

## 验收三步

1. **派发独立 `orch-verifier`（不可由写代码的执行者自审替代）**
   - 调用 `subagent({ agent_preset: 'orch-verifier', prompt: '...' })`，给出：
     - 原始需求目标与关键决策（来自 `orch-plan` / `grill-me`）；
     - 需要检查的分支或 worktree 路径与预期改动范围；
     - 必须实际运行的验收命令（如 `pnpm run typecheck`、`pnpm test`、`pnpm run build` 等）。
   - `orch-verifier` 只能读文件与执行只读/验证命令，不能修改源码。

2. **核查验收报告的硬性内容**
   - **真实 Diff 审查**：确认改动未越界、无遗留 `TODO`/占位实现/`test.skip`/`.only`、无硬编码临时路径或调试垃圾。
   - **环境阻塞单独归类**：命令因 `EPERM`、`Access is denied`、`\\.\pipe\tsgo-` 等沙箱拒绝失败时，不要判成代码回归；结论写 `VERDICT: ENV-BLOCKED`，附原始报错与受影响命令，并建议用户切到 `danger-full-access` 或本地终端重跑后复验。
   - **新鲜命令输出**：每项验收命令必须给出实际命令、退出码（0）及关键摘要输出（例如 `pass N / fail 0`），不能用“应该通过”“之前跑过”敷衍。
   - **明确结论**：报告必须明确给出 `VERDICT: PASS`、`VERDICT: FAIL` 或 `VERDICT: ENV-BLOCKED`（列出阻塞项与精确 `file:line`）。

3. **闭环处理与交付**
   - 若 `VERDICT: ENV-BLOCKED`：不要重试或改代码绕过；协调者用 `ask_user_question` 请用户把权限切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access` 可覆盖新建子代理）或在本地终端重跑，然后重新派 `orch-verifier` 复验。
   - 若 `VERDICT: FAIL`：不要强行结单；用 `send_message`（或新派 `orch-executor`）按阻塞项定点修复，修复后**必须复验**（旧的验证证据在写文件后自动失效）：优先 `send_message` 让原验收者复验（它已掌握 diff 与上次结论），原验收者不可用时才新派 `orch-verifier`；复验者不能是写代码的执行者。
   - 若 `VERDICT: PASS`：更新对应 `team_task_update` 为 `completed`，如有需交付的报告/产物文件使用 `present` 声明给用户，并在最终总结里写明：
     - 实际改动摘要（含各 worktree 分支与路径，如有）；
     - 独立验收跑过的命令与真实结果；
     - 任何尚未合并或需要用户确认的后续动作（绝不擅自 push 或合入默认分支）。

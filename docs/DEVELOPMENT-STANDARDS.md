# 插件开发标准
完整标准：[2026-12-14-development-standards.md](superpowers/specs/2026-12-14-development-standards.md)。
核心规则：最少子代理只优化成本，不得牺牲任务覆盖、依赖安全、写域隔离或验证质量；复杂任务先建含 `blockedBy`、`writeScopes`、角色和验收命令的任务图；仅无依赖且写域不重叠时并行，两个及以上写任务必须隔离 worktree；仅同角色且上下文覆盖时续派；最后一次写入后重新验证，独立复核按需；扩大范围前必须通过 Stop Ladder，不能用“未来可能有用”制造功能、抽象或限制。
流程见 `orch-plan`、`orch-execute`、`orch-verify`；测试入口见 [docs/testing.md](testing.md)。

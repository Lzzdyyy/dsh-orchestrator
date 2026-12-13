# 宿主兼容性

> 适用：`@wjj865-code/dsh-orchestrator` 1.x。本文件随包发布。

## 1. 声明基线

| 项 | 值 | 真源 |
|---|---|---|
| 兼容区间 | `>=0.2.2-rc.2 <0.3.0` | `package.json` 的 `engines.dsh` |
| 人类可读 | `0.2.2-rc.2` – `0.3.0-rc.*` | 真机验证于 `0.2.2-rc.5` 与 `0.3.0-rc.1` |
| 上界写法 | `<0.3.0` | 与 `dsh-auto-memory` 的 peer 声明一致；`0.3.0` 正式版及之后拒绝 |

区间外**不是只 warn**：宿主按 `engines.dsh` 做硬闸门，安装时拒绝、启动时禁用该 profile 行。想越界只能给 profile 的 `compatibility.json` 精确豁免（`dsh plugin allow-version … --accept-risk`），风险自担。

预发布版本参与比较，所以区间内包含 `0.2.2-rc.2` 起与 `0.3.0-rc.*`；`0.2.2-rc.1`、`0.2.1`、`0.3.0` 及之后一律拒绝。

## 2. 已核实版本

| 宿主 | 核实方式 | 结论 |
|---|---|---|
| `0.2.2-rc.2` | 历史 Web 全链路（0.55.x 重型运行时） | 声明下限；v1 未在本版复测全链路 |
| `0.2.2-rc.5` | 本机 Desktop 真机：插件安装、四个预设加载、`orch_mode`、guards、worktree E2E | v1 首个验收版本 |
| `0.3.0-rc.1` | 本机 Desktop 真机：同一套 probe 全绿（安装、四预设、工具面、worktree E2E、guards、证据门禁） | 当前基线；见下方契约差异 |
| `0.2.2-rc.3` / `rc.4` | 未单独复测 | 同 minor，按区间内声明，不承诺逐项验证 |

## 2.1 `0.3.0` 与 `0.2.x` 的宿主契约差异

| 宿主面 | `0.2.x` | `0.3.0+` | 插件处理 |
|---|---|---|---|
| 工具名视图 | `ctx.tools.view()` | 移除 | 无 `view` 时改走一次 `restrict({ deny })` |
| `restrict` 语义 | 只收已注册名字；`tools/change` 异步补遮 | 接受未注册名字，一次覆盖；`tools/change` 同步发出 | 同一入口；先置位再 `restrict`，避免重入 |
| worktree 工具 | `create_worktree` | `enter_worktree` / `exit_worktree` | 提示写两代名字；probe 按工具表选择 |
| `subagent/end` 载荷 | 带 `agent` / `session` | 只带 `runId` / `parentSessionId` / `id` | 观察器按 `parentSessionId` 反查父 agent 写 `lastSubagentEndAt`；不参与门禁 |
| 宿主自带 worktree 行 | forge bundle 会插入 | 同左 | `disabled: !!js` 用 `ctx.loader.entries()` 在组合期去重 |

## 3. 冒烟

```bash
pnpm test            # 单元 / 架构 / 发布包测试
pnpm run check:version
pnpm run probe       # 真机 E2E：plan → 并行 worktree 执行 → 独立验收 → complete
```

`probe` 用隔离的 `DSH_HOME` 加载桌面安装包，创建临时会话与 worktree 并在结束时清理；任一步报错都视为基线不成立，先核对宿主版本与安装副本再改断言。它验证四预设加载、`orch_mode` start/scope/complete/cancel、协调者写文件与 Shell 被拒、执行者进入 worktree 后写入成功且 `main` 上写入被拒、验收者跑 `node --test` 取证后 `complete` 通过。

## 4. 宿主能力依赖

| 服务 | 用途 | 缺失时 |
|---|---|---|
| `ctx.tools.register` | 注册 `orch_mode` | 插件无法提供入口 |
| `ctx.tools.guard` | 分支/写域硬拦与验收者命令检查 | warn，护栏缺失 |
| `ctx.systemPrompt.context` | 每回合状态卡 | warn，状态卡不注入 |
| `ctx.on('tools/result')` | 证据观察 | warn，`complete` 恒因无证据拒绝 |
| `ctx.on('subagent/end')` | 子代理结束时间 | 跳过更新（需 `agents` 服务反查父会话） |

官方插件（subagent、agent-team、worktree、skill、fs、shell、web、compaction）由 `cordis.patch.yml` 随包声明，不满足版本时宿主按各自规则禁用；本插件没有第二套实现。升级 DSH 后先跑 `pnpm run probe`，失败优先怀疑平台契约漂移。

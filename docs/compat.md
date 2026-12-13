# 宿主兼容性

> 适用：`@wjj865-code/dsh-orchestrator` 1.x。本文件随包发布。

## 1. 声明基线

| 项 | 值 | 真源 |
|---|---|---|
| 兼容区间 | `>=0.2.2-rc.2 <0.3.0-0` | `package.json` 的 `engines.dsh` |
| 人类可读 | `0.2.2-rc.2` – `rc.5` | 本次发布真机验证于 `0.2.2-rc.5` |
| 上界写法 | `<0.3.0-0` | 写 `<0.3.0` 会让 `0.3.0-rc.1` 被误判为兼容 |

区间外**不是只 warn**：宿主按 `engines.dsh` 做硬闸门，安装时拒绝、启动时禁用该 profile 行。想越界只能给 profile 的 `compatibility.json` 精确豁免（`dsh plugin allow-version … --accept-risk`），风险自担。

预发布版本参与比较，所以区间内包含 `rc.2`–`rc.5`；`0.2.2-rc.1`、`0.2.1`、`0.3.0-rc.1` 及之后一律拒绝。

## 2. 已核实版本

| 宿主 | 核实方式 | 结论 |
|---|---|---|
| `0.2.2-rc.2` | 历史 Web 全链路（0.55.x 重型运行时） | 声明下限；v1 未在本版复测全链路 |
| `0.2.2-rc.5` | 本机 Desktop 真机：插件安装、四个预设加载、`orch_mode`、guards、worktree E2E | 当前基线，v1 的验收版本 |
| `0.2.2-rc.3` / `rc.4` | 未单独复测 | 同 minor，按区间内声明，不承诺逐项验证 |

## 3. 冒烟

```bash
pnpm test            # 单元 / 架构 / 发布包测试
pnpm run check:version
pnpm run probe       # 真机 E2E：plan → 并行 worktree 执行 → 独立验收 → complete
```

`probe` 会读取本机 `DSH_HOME`、加载桌面安装包、创建临时会话与 worktree，并在结束时清理；需要本机已安装可用的 DSH Desktop。它验证的是：

1. 插件与四个预设加载成功；
2. `orch_mode` 的 start / scope / complete / cancel 可用；
3. 协调者写文件与 Shell 被 guard 拒绝；
4. 执行者在独立 worktree 写入成功、在 `main` 上写入被拒；
5. 验收者在 worktree 上跑 `node --test`，证据使 `complete` 通过。

失败判据：任何一步报错都视为基线不成立；先核对宿主版本与安装副本，再改断言。

## 4. 宿主能力依赖

v1 只依赖宿主公开的服务面：

| 服务 | 用途 | 缺失时 |
|---|---|---|
| `ctx.tools.register` | 注册 `orch_mode` | 插件无法提供入口 |
| `ctx.tools.guard` | 角色与写域硬拦 | warn，护栏缺失 |
| `ctx.systemPrompt.context` | 每回合状态卡 | warn，状态卡不注入 |
| `ctx.on('tools/result')` | 证据观察 | warn，`complete` 恒因无证据拒绝 |
| `ctx.on('subagent/end')` | 子代理结束时间 | 观察器 warn，状态卡少一项活性 |

官方插件（subagent、agent-team、worktree、skill、fs、shell、web、compaction）由 `cordis.patch.yml` 随包声明，不满足版本时宿主按各自规则禁用；本插件没有第二套实现。

平台 RC 契约可能变化。升级 DSH 后先跑 `pnpm run probe`，失败优先怀疑平台契约漂移。

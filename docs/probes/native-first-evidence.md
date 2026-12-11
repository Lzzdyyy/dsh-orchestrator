# Native-first 证据台账（P4）

- 日期：2026-12-11（骨架；探针尚未执行）
- 配套矩阵：[native-first-matrix.md](native-first-matrix.md)
- 状态：**未验证**。本文件只定义证据阈值、探针与记录格式；在 E1–E12 跑完并落表前，任何 `retire` 都不得执行。

## 证据阈值（P4 退出硬门槛）

| 项 | 阈值 | 记录位置 |
|---|---|---|
| 真实任务语料 | ≥30 个，非合成；每个任务 ID + 日期 + 平台 + 场景 + 结果 + owner | §3 证据日志 |
| 平台覆盖 | Windows 与 Linux 各一轮 | §3 |
| 故障覆盖 | 冷恢复、父离线、容量满、失败重试各 ≥3 次 | §3 |
| 回归窗口 | 一个完整 minor 版本零相关回归 | §4 发布记录 |
| durability parity | 每个 durability 行为有可观察等价物：状态可查、消息可送达、冷恢复可续、记录可读 | §2 |
| transport 删除 | ≥50% transport 代码行（矩阵口径） | 矩阵合计表 |
| 净减码 | P4 净代码行 ≥-1,000 | `check:metrics` |

日历依赖：「一个完整 minor」需真实发布时间，排期时必须写预计窗口；代码工作可与 P5 并行，退出签署等证据齐。

## 1. 探针清单

所有探针只读，不改用户配置、不写真实 `~/.dsh`。优先用临时 `DSH_HOME` 与独立 profile；涉及真机的能力（`list_agents`、`send_message`、冷恢复）需在 Windows 与 Linux 各跑一遍。

| ID | 场景 | 判据 | 命令 / 入口 | 状态 | owner |
|---|---|---|---|---|---|
| E1 | 本地 spawn → `list_agents` | 子会话出现在原生列表，id/状态可查；任务行不新增 | `dsh` 临时 profile，插件预设外的最小会话 | 待跑 | P4 owner |
| E2 | 双向消息 / 在线结算 | 父→子 `send_message` 可达；子结束后父能观察到终态 | 原生消息工具 + 会话事件日志 | 待跑 | P4 owner |
| E3 | 冷恢复 / 父离线 | 父重启后仍能查到子会话状态并续接消息；不依赖插件台账 | 关闭父会话进程后重开，查 `list_agents` / 会话记录 | 待跑 | P4 owner |
| E4 | 容量满 | 超出并发/队列时的原生错误可读，且不产生孤儿 | 填满 provider 并发后派发 | 待跑 | P4 owner |
| E5 | 同名 / 不可达 | 重名与不可达目标给出确定错误，不静默挂起 | 构造重复 agent 名 / 停掉目标 | 待跑 | P4 owner |
| E6 | 缺工具 | 原生轻量路径没有 `task_*` 时仍能完成调查/审查；缺能力时有可读降级 | 不挂 orchestrator 预设，只挂基础工具 | 待跑 | P4 owner |
| E7 | 只读越权 | 只读会话写文件被宿主拒绝，错误可读、无部分写入 | 只读模式下调用写工具 | 待跑 | P4 owner |
| E8 | `cwd` / worktree 权限 | 目标目录与 worktree 的越界写被拒；合法写成功 | 临时仓库 + 父/子不同 cwd | 待跑 | P4 owner |
| E9 | 原生任务面 parity | `list_agents` + 会话详情能替代 `task_status`/`task_list`/`task_detail`；`send_message` 能替代 `task_message` 的在线路径 | 同一任务分别走托管与原生路径，对照字段 | 待跑 | P4 owner |
| E10 | 通知/告警替代 | 会话事件 + 宿主 UI 能覆盖 progress/done/blocked/needs_auth 与空闲告警 | 触发四类事件，记录宿主可见结果 | 待跑 | P4 owner |
| E11 | 面板深链 | 插件面板能深链宿主会话/工作区；无快照读侧也能到达 | 客户端点击 + 路由日志 | 待跑 | P4 owner |
| E12 | durability parity | settlement carry/chain、reconcile、delivered 补收集、auto-resume、handoff、snapshot、audit 均有可观察等价物 | 每项一个真实任务 + 故障注入 | 待跑 | P4 owner |

## 2. durability parity 对照

| 行为 | 插件当前语义 | 需要证明的宿主等价物 | 证据 | 结论 |
|---|---|---|---|---|
| settlement carry/chain | `settled`/`failed` 推进任务终态，链式下游晋升 | 子会话结束事件可观察；下游能由父会话重新派发 | E3/E12 | 未验证 |
| reconcile | 启动时把孤儿/失联任务收口 | 重连后原生会话状态可查，孤儿可识别 | E3/E12 | 未验证 |
| delivered 补收集 | 子会话结束后仍可确认交付 | 会话记录/产物在父侧可读，确认动作可重放 | E3/E12 | 未验证 |
| auto-resume | 冷恢复续派/续接 | 父离线后重开能找回子会话并续消息 | E3 | 未验证 |
| handoff | 交接契约 JSONL 落盘 | 记录可读；原生面不丢交接字段 | E12 | 未验证 |
| snapshot | 面板只读快照 | 宿主会话/工作区查询覆盖同等事实 | E9/E11 | 未验证 |
| audit | 任务事件与审计日志 | 宿主日志/会话事件可追溯 | E10/E12 | 未验证 |

未满足 parity 的模块保留；矩阵中对应 `keep` 行不得被 transport 删除连带删除。

## 3. 证据日志（待填）

格式：`任务 ID | 日期 | 平台 | 场景 | 结果 | 证据路径 | owner`。真实任务才计数；合成脚本只作为探针，不计入 30 个语料。

| 任务 ID | 日期 | 平台 | 场景 | 结果 | 证据路径 | owner |
|---|---|---|---|---|---|---|
| — | — | — | — | 待跑 | — | — |

故障覆盖计数（每类 ≥3）：

| 故障类 | 已记录次数 | 任务 ID |
|---|---:|---|
| 冷恢复 | 0 | — |
| 父离线 | 0 | — |
| 容量满 | 0 | — |
| 失败重试 | 0 | — |

## 4. 发布回归窗口

| minor 版本 | 窗口起 | 窗口止 | 相关回归数 | 结论 | owner |
|---|---|---|---:|---|---|
| 待定 | — | — | — | 未开始 | P4 owner |

## 5. 复跑命令

```powershell
# 指标与矩阵口径（仓库根）
pnpm run check:metrics

# 真实任务语料按 §3 手工记录；探针脚本放 docs/probes/，只读、临时 DSH_HOME
$env:DSH_HOME = Join-Path $env:TEMP "dsh-native-probe"
```

Linux 侧用同一组命令，`DSH_HOME` 指向临时目录；两轮结果分别落 §3，不合并计数。

# Native-first 退役矩阵（P4 预算推导）

- 日期：2026-12-11
- 基线：`cd736e1`，`src/**/*.ts` 代码行 **30,382**（口径见 `test/architecture/metrics-baseline.json`）
- 用途：P4「原生优先编排」的预算推导与 P3 入口门；**expected 合计 ≥1,000** 才允许启动 P3。
- 证据状态：P4.0 探针尚未执行，本矩阵的证据列是**待验证探针编号**，不是已完成结论；探针清单与阈值见 [native-first-evidence.md](native-first-evidence.md)。

## 口径

- **总行 / 代码行**：按 `scripts/check-metrics.ts` 的行口径统计；目录行含其下全部 `.ts`。
- **transport**：通知投递、状态播报、读侧镜像、空闲告警，以及可被宿主原生会话面替代的读写入口。
- **durability**：结算 carry/chain、对账、交付补收集、worktree 清理、handoff、快照、审计。P4 只允许行为保持型重写，**不删语义**。
- **mixed**：模块内只有一部分是 transport；`transport 代码行` 列只计可退役的那部分，三档 delta 也只针对这部分。这样 50% 公式不会把保留的写侧算进分母。
- **delta**：净代码行变化（负数为减码）。三档是同一批动作的不同完成度，不是三套不同方案。
- 表面归属逐项决定：`task_status` / `task_list` / `task_detail` 计入 transport（读侧镜像）；`task_report` 计入 durability（交付记录）；`task_message` 计入 transport（子会话消息投递）；`panel-actions` / `host-route` 只把快照读侧计入 transport，动作写侧保留。

## 矩阵

| 模块 | 总行 | 代码行 | 归属 | transport 代码行 | 动作 | 保守 | 预期 | 激进 | 证据 / 调用方 |
|---|---:|---:|---|---:|---|---:|---:|---:|---|
| `src/notify.ts` | 786 | 537 | transport | 537 | retire 通知投递，保留事件落库 | -320 | -430 | -480 | E9/E10；调用方 `settlement`、`delivered`、`watchdog`、`panel-actions` |
| `src/watchdog.ts` | 321 | 250 | transport | 250 | retire 空闲告警，改宿主会话状态 | -180 | -250 | -250 | E10；启动于 `main-session`/`index.ts` |
| `src/tools/task-status.ts` | 195 | 167 | transport | 167 | replace-by-native：`list_agents` + 会话状态 | -100 | -167 | -167 | E9；协调者工具表 |
| `src/tools/task-list.ts` | 119 | 110 | transport | 110 | replace-by-native：`list_agents` | -60 | -110 | -110 | E9；协调者工具表 |
| `src/tools/task-detail.ts` | 42 | 33 | transport | 33 | replace-by-native：原生会话详情 | -20 | -33 | -33 | E9；协调者工具表 |
| `src/tools/task-message.ts` | 713 | 564 | transport | 564 | replace-by-native：`send_message`（保留离线排队则 keep） | -200 | -340 | -400 | E2/E9；`task_message` 工具与面板追问 |
| `src/panel-actions.ts` | 789 | 634 | mixed | 190 | 快照读侧 retire；动作写侧 keep | -100 | -190 | -250 | E11；`host-route`、`snapshot` |
| `src/host-route.ts` | 676 | 557 | mixed | 140 | 读路由深链宿主；动作窄口保留 | -80 | -140 | -200 | E11；客户端 `api.ts` |
| `src/read-workspace.ts` | 473 | 336 | mixed | 168 | replace-by-native：宿主 `read` 面 | -100 | -168 | -200 | E6/E7；协调者唯一读取入口 |
| `src/child-tool-failure.ts` | 542 | 417 | mixed | 210 | 通知面 retire；台账快照保留 | -120 | -210 | -260 | E2/E7；`tools/result` 观察者 |
| `src/settlement.ts` | 563 | 448 | durability | — | keep 语义，行为保持型重写 | -40 | -80 | -120 | E3/E12；`dispatch`、启动恢复 |
| `src/reconcile.ts` | 415 | 312 | durability | — | keep，重写状态对账 | -30 | -60 | -90 | E3/E12；启动与重连 |
| `src/auto-resume.ts` | 410 | 315 | durability | — | keep，重写恢复编排 | -30 | -55 | -85 | E3；启动恢复 |
| `src/delivered.ts` | 403 | 297 | durability | — | keep，重写补收集/超时 | -20 | -45 | -70 | E3/E12；`task_report`、sweeper |
| `src/acceptance.ts` | 676 | 549 | durability | — | keep，重写 runner | -35 | -70 | -100 | E8；`task_create` 验收 |
| `src/dispatch.ts` + `src/dispatch/` | 1,947 | 1,479 | mixed | — | keep 派发；重写传输/激活段 | -80 | -150 | -220 | E1/E2；队列、工具、恢复 |
| `src/queue.ts` | 565 | 464 | durability | — | keep 调度语义，重写状态推进 | -30 | -60 | -90 | E4；`task_create`、pump |
| `src/main-session.ts` | 799 | 561 | mixed | — | 轻量路径 native-first，重写装配 | -60 | -120 | -180 | E1；协调者会话 |
| `src/tools/`（其余） | 2,616 | 2,144 | durability | — | keep 写侧；重写共享 schema/校验 | -50 | -100 | -150 | E9/E12；`task_create`/`task_report`/`task_deps`/`memory_note` 等 |
| `src/handoff.ts` | 325 | 234 | durability | — | keep 契约 v1，结构简化 | -10 | -20 | -30 | E12；JSONL、面板 |
| `src/ledger/` | 1,874 | 1,398 | durability | — | keep 台账/SQL/审计 | 0 | 0 | 0 | E12；全部任务工具 |
| `src/memory/` | 1,495 | 1,131 | durability | — | keep 记忆语义 | 0 | 0 | 0 | E12；`memory_note`、面板 |
| `src/task/` | 1,569 | 1,086 | durability | — | keep 状态机/资源/任务事实 | 0 | 0 | 0 | E12；`task_create`、结算 |
| `src/worktree/` | 1,418 | 1,064 | durability | — | keep 检出语义 | 0 | 0 | 0 | E12；派发、面板 |
| `src/artifact/` | 1,003 | 771 | durability | — | keep 产物真源/保护 | 0 | 0 | 0 | E12；`artifact_save`、`task_report` |
| `src/goal.ts` | 360 | 297 | durability | — | keep goal 镜像与续跑委托 | 0 | 0 | 0 | E12；派发/面板 |

## 合计与门禁

| 档位 | transport 删除 | transport 删除率 | durability/重写减码 | 合计净减 |
|---|---:|---:|---:|---:|
| 保守 | 1,280 | 54.0% | 385 | **-1,665** |
| 预期 | 2,038 | 86.0% | 760 | **-2,798** |
| 激进 | 2,350 | 99.2% | 1,135 | **-3,485** |

- transport 分母 = 2,369 代码行（上表 `transport 代码行` 之和）。
- **P3 入口门**：expected 合计 **2,798 ≥ 1,000**，静态满足。P3 不在本次 P0 运行内启动；启动仍需用户确认。
- **P4 退出**：预期档同时满足「transport 删除 ≥50%」与「净代码行 ≥-1,000」；durability 模块的 0 delta 行是语义保留承诺，不是「无事可做」。
- 任何 `keep` 转为 `retire` 必须有 E 系列探针证据；无证据时按 `keep` 处理，不靠推断退役。

## 待办

- [ ] 执行 E1–E12，把 PASS/FAIL 与命令写入 `native-first-evidence.md`。
- [ ] 用真实任务语料复核 `task_message` 离线排队与 `task_report` 交付记录是否可被原生面等价替代。
- [ ] P3 启动前由用户确认矩阵 expected 与阶段预算。

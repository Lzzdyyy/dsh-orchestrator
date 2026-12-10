# 配置参考

插件全部配置键与默认值。日常其实只需要改几个（常用项与改法见 [README「配置」](../README.md#配置)）；**两种改法，等价**：① 在**插件页**（侧栏「插件」→ dsh-orchestrator 页面里的「配置」卡片）改；② 直接编辑当前 profile 的 `cordis.patch.yml`（`id: orchestrator` 那一行的 `config`）。

## 配置
| 字段 | 默认 | 说明 |
|---|---|---|
| `coordinatorSession` | — | 显式覆盖协调者名单（覆盖成单个会话）；不配则读 `settings.main_session_ids`（名单，首位是主协调者；缺失时回落 `settings.main_session_id`）。**页面只读**：运维兜底通道，仅手改 profile YAML；填错会让协调者指向不存在的会话 |
| `spawnProvider` | `spawn` | 本地 fresh 子会话 provider（只支持 `spawn`） |
| `workerPreset` | `dsh-orchestrator-worker` | 子会话预设；调试可切 `orch-debug`（生成器与说明已移出主包，见 [tools/debug-preset/README.md](../tools/debug-preset/README.md)，不随 npm 包发货） |
| `workerStartPrompt` | `''` | 「派发与队列 → 任务子会话首条消息前缀」：仅在新建任务子会话时，将填写的文本原样拼到首条自动任务消息正文前，不改任务目标，也不影响续派。仅作提示词，无法触发插件指令。留空或只填空白则不注入；需分隔时请在末尾填空格或换行 |
| `roles` | `''` | 专家角色库（JSON 数组字符串）：每项 `{id, name?, responsibility, worker?}`；`worker` 只认 `provider`/`model`/`reasoningEffort`，`task_create.role` 按 id 引用（显式 `worker` 覆盖角色默认路由）；留空 = 只有六个**内置角色** `plan` / `research` / `implement` / `fix` / `refactor` / `review`（同 id 的配置行是覆盖，删除 = 恢复默认，未改动的内置不占配置）。没钉路由的内置角色在 `task_create` 时**动态继承协调者当前 provider/model**，effort 取该角色偏好序列里模型支持的第一个档位。**页面只读**：用侧栏「专家角色」面板维护——保存走 `roles-save` → `roles.js#saveRoles`，校验 id 形状、职责非空、worker 形状，以及 `provider`/`model`/`reasoningEffort` **在宿主模型目录里存在**（角色库是跨会话资产，不看本会话白名单；本会话能不能派由列表的 `dispatchable` 标出，`task_create` 创建期早拒、派发期硬拒）；整表保存按 `roles-snapshot` 下发的 `revision` 做乐观并发校验，不一致返回 409 `ROLES_CONFLICT`；写入后本进程读不回新值时回 `reload-required` 并挡住后续写入（409 `ROLES_RELOAD_REQUIRED`）直到重载插件；手改走 profile YAML。整串解析不出角色（非字符串、JSON 坏、数组为空或全部项非法）→ 按「只有内置角色」运行 + warn 一次；单个角色的 `worker` 形状非法 → 保留职责、只丢默认路由、逐角色 warn 一次（带角色名与原因） |
| `staleMinutes` | `30` | 多久无动静标陈旧 / 卡住提醒间隔 |
| `deliveredTimeoutMinutes` | `60` | 「已交付待确认」多久没确认就自动 `done`（1–1440） |
| `idleWatchdog` | `true` | 空闲看门狗，只告警 |
| `watchdogIntervalMinutes` | `5` | 看门狗巡检间隔（1–1440） |
| `watchdogIdleMinutes` | `15` | 判空闲阈值（1–1440） |
| `digestAt` | `''` | 每日日报 `HH:MM`；空 = 关闭 |
| `digestTimeZone` | `''` | 日报时区；空 = 系统时区 |
| `maxQueue` | `50` | `pending` + `waiting_dep` 安全阀 |
| `autoResumeQueue` | `true` | 重启后自动恢复排队任务 |
| `memoryInject` | `true` | 新任务是否注入事实层记忆 |
| `memoryLimit` | `3` | 注入记忆条数（1–10） |
| `preferencesInject` | `true` | 是否把协调者偏好段（`settings.orchestrator_preferences`）注入 L1 提示词 |
| `preferencesMaxChars` | `2400` | 偏好段字数上限（条数上限固定 24 条，不可配） |
| `coordinatorDefaultDecompose` | `true` | 「主动拆分复杂任务」：只调整协调者提示词中的默认拆分策略。显式 `false` 后恢复按需判断，不影响用户明确要求拆分，也不改变原有并行、依赖或审批规则。缺省或非法值回落 `true` |
| `policyMaxChars` | `8000` | 协调者 policy 字符预算（2000–20000）：超出按「并行→任务链→worktree→写域→推进循环→三闸门」丢段，**硬规则段与拍板流程段永不丢**，每次丢段 warn 一次 |
| `promptProfile` | `full` | policy 档位：`full` 八段全渲染 / `minimal` 只留硬规则 + 拍板流程（省预算、不可逆闸门不丢） |
| `snapshotRetentionDays` | `7` | 台账快照保留天数（1–30） |
| `memoryStateTtlDays` | `7` | 状态/快照类事实（版本、发布状态、workspace 快照…）的过期天数（0–365，**0 = 关闭**并清空已有过期时间）；过期后不进 brief 注入与默认检索，`context(includeInvalid:true)` 审计视图仍可见；启动时按当前值重算已有状态事实 |
| `sameDirGuard` | `require` | 同写域并发防护：`require`（默认，拒绝）/ `warn`（只警告）/ `off`（关闭） |
| `questionAnswerPolicy` | `partial` | 普通题：`forward_all` 逐题转问、`partial` 归属协调者能答则答、`take_over` 只安排归属协调者代答。看板与插件设置即时生效 |
| `autoReleaseAll` | `false` | 自动确认低风险交付、按原只读权限继续。不代批计划、不代授权；关闭不撤回已发起的投递 |
| `worktreePolicy` | `auto` | `required` / `auto` / `off`；渲染进协调者 policy，只兜底「要不要隔离」，不包办分支名（名字由 `task_create.worktreeBranch` 传） |
| `worktreeRecentDays` | `7` | 「近期活跃分支」窗口（1–90） |
| `contextPressureThreshold` | `0.4` | **插件自己的提醒阈值**（0.1–0.95）：主会话最近一次请求 prompt 占上下文窗口的比例达到它时，弹一张问题卡问「要不要换新协调者会话」。**与宿主 compaction-basic 的 thresholdRatio（0.8）无关**，改它不会改变宿主压缩行为、也不影响子会话；插件只提醒、不压缩、不自动切换 |
| `capabilityPacks` | `true` | 能力包总开关：关掉后不注册内置包预设、`capability_pack` 返回停用、面板隐藏入口 |
| `capabilityPacksPanel` | `true` | 显示能力包面板（入口 + 包列表）；关掉不影响已注册的预设与会话 |
| `capabilityPacksAllowOnWeb` | `false` | Desktop-only 默认：Web 下不注册预设、工具返回 `PLATFORM_UNSUPPORTED`；打开后按 Desktop 处理（自担风险） |

字段规格的单一事实源是 [`src/config-fields.js`](../src/config-fields.js)，schema 投影在 [`src/config-schema.js`](../src/config-schema.js)，页面在 [`client/src/config-form.js`](../client/src/config-form.js)——三处都只投影 `loadConfig()` 真实存在的键。

前缀随派发消息交给子智能体，不会模拟在输入框提交命令。DSH 原生 `/` 命令（如 `/compact`）不会执行；Stop That Shit `0.2.7-dsh.1` 的模式指令也不会因此为子会话启用 `change`。

**出厂预制偏好清单**（`PRESET_PREFERENCES`，[`src/preferences.js`](../src/preferences.js)；不是配置项——装好即带，同 id 的用户条目整体覆盖，单条 ≤120 字）：`cli-access-full`（要跑包管理器/写仓库外用户级缓存/`--global` 安装才传 `sandbox:'full'`）、`worktree-build-access-full`（worktree 验收含装依赖/跑测试/跑构建时带 `sandbox:'full'`）、`review-on-evidence`（交付报告自证充分时**默认不派独立复核**，只有自证不足、安全·权限·审批·迁移、同处上轮复核发现过真问题才派）。

## 保存与生效

| 要点 | 说明 |
|---|---|
| 保存位置 | **当前 profile** 的 `cordis.patch.yml`，不是插件目录 |
| 生效方式 | `questionAnswerPolicy` 和 `autoReleaseAll` 即时生效；其他字段保存后在**重载插件或重启 DSH** 时生效（SQLite 台账不受影响） |
| 优先级 | 表单写 profile 层；若 home patch 或命令行 overlay 覆盖同一字段，保存被**拒绝**并提示原因 |
| 非法值 | 一律**回落默认**，不会让插件起不来（schema 用 `.loose()` 兜底，运行时再由 `loadConfig` 二次归一化） |
| 可编辑范围 | 除 `coordinatorSession` 外全部可编辑（含 `contextPressureThreshold`）；**`coordinatorSession` 只读**（运维兜底通道，仅在运维场景手改 profile YAML） |

## 已删除的键

老 profile 里留着已删键不影响加载——启动时各给一条弃用警告、按默认值运行。历史沿革：P1-A 删了 `backend` 与 5 个 `rotate*`；P2-2 删了续跑四键（续跑改用 `task_create({ goalRounds })`）与三个固定成常量的阈值键；0.25.0 删掉轮换的 8 个键（`mainRotation` + 7 个 `rotate*`），只留 `contextPressureThreshold`；0.32.0 新增能力包三键；0.35 起删 `worktreeBranchPrefix`——分支名改由 `task_create.worktreeBranch` 按 `<type>/<slug>` 传入（必填，漏传直接报错），旧键只 warn、值不回填。逐键迁移说明见 [CHANGELOG](../CHANGELOG.md#02302026-11-19)。

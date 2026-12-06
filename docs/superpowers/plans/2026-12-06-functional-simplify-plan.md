# dsh-orchestrator 函数式简化重构方案（待评审）

> 维护档案（`docs/superpowers/` 不进 `scripts/check-docs.mjs` 行数预算）。
> 状态：**待评审，未改任何代码**。本文只给判定与切分，不含实施。
> 与 `2026-12-06-refactor-convergence.md` 的关系：那一轮是「行为严格不变」的结构收敛，
> 已合并进 main；本轮目标更进一步（函数式、合并业务规则、允许最终一致性等价的行为变更），
> 因此必须先继承它的「修正记录」，避免重做已被实测否决的合并。

## 0. 结论先行

1. **「8 万行」里只有约 4 万行可动。** 测试 39.7k 行（115 文件）是验收闸门本身，
   `AGENTS.md` 的判据是重构后测试**零改动通过**——测试不是重构对象，是裁判。
2. **上一轮已经吃掉了大部分行数红利。** 本轮安全可合并的重复约 **3–5k 行**
   （占生产代码 8–12%），真正收益在**一致性、纯核化、6 个潜在 bug**，不在行数。
   想要大幅砍行数只能删真实场景，那是硬约束禁止的。
3. **覆盖率安全网有一个大洞：c8 测不到客户端。** `test/client/client.test.js:11,122`
   把 `dist/client.js` 当文本读进 `vm.runInNewContext`，V8 覆盖率不会归因到
   `client/src/*`，客户端会报 0% 却实际被大量执行。**这个洞可以补**——见阶段 0。
4. **发现 6 个潜在 bug**，其中 1 个（面板 followup 失败后任务永久 running）会造成
   用户可见的数据损坏。它们必须独立提交、先红后绿，不能混进重构提交。

## 1. 规模与可动范围

| 目录 | 文件 | 行数 | 本轮可动 |
| --- | --- | --- | --- |
| `src/` | 156 | 30,551 | ✅ 主战场 |
| `client/src/` | 51 | 8,522（含 801 CSS） | ✅ 受闸门约束 |
| `index.js` | 1 | 881 | ✅ 小心（插件装配） |
| `test/` | 115 | 39,683 | ❌ 裁判，零改动 |
| `scripts/` | 8 | 1,433 | ✅ 有重复 |
| `docs/*.md`（顶层） | 8 | 1,598 | ⚠️ 仅 23 行预算余量 |
| `docs/probes/` | 20 | 4,130 | ❌ 只增不改 |
| `packs/` + `skills/` | 24 | 1,712 | ⚠️ 纯数据，无逻辑重复 |
| `locale/` | 2 | 14 | ✅ 死代码（见 §7） |

`.agents/worktrees/`（9 个 worktree）与 `workspace/`（4 个 profile）是产物，无独有源码，
本轮不碰。

## 2. 必须先知道的三件事

### 2.1 覆盖率目前是零信息

仓库没有任何覆盖率工具。`pnpm test` 全绿是唯一安全网，而它只断言外部行为。
以下模块**没有任何测试直接 import**，是「能力不损失」当前无法验证的地方：

- `src/wiring/**` 全树（packs / lifecycle / worktree / handoff / roles / panel /
  team-board / notifier / startup，约 715 行）——只经 `index.js` 被间接触达
- `src/session-events.js`、`src/tool-kit.js`、`src/util.js`
- `index.js` 本身只被 10 个测试文件 import

另有 36 处 `t.skip`（16 个文件）全是环境能力门（管道 spawn 11、文件符号链接 6、
目录链接 3、Windows-only 4、root-only 1）。**Windows 未开开发者模式时符号链接那 6 处会跳**，
读基线时要知道实际执行数比文件数少。

### 2.2 客户端对 c8 不可见，但纯模块可以救

`client/src/logic.js`（948 行）**完全纯净**——只 import
`./constants.js`、`../../src/workbench/date.js`、`../../src/util.js`，零 React、零 DOM、
零 fetch。所以可以写一个直接 `import` 它的 node 测试（characterization test），
既给 c8 提供归因，也让拆文件有安全网。`api.js` 同理（用假 fetch 注入）。

这比「读 dist 文本」强得多，建议作为阶段 0 的一部分。

### 2.3 客户端被测试钉死的形状

以下是会因重构而红的**实现锁**（`AGENTS.md` 允许改，但本轮判据是零改动，所以等于禁区）：

- `test/client/client-build.test.js:162-172` — `deepEqual` 钉死 `__test` 对象的
  **50 个导出名**。改名、提取、内联任何一个客户端 helper 都会红。
- `test/client/client-build.test.js:180-188` — 钉死 12 个文件名**必须存在**
  （`index.js` `client.js` `views.js` `workbench.js` `ui.js` `styles.js` `styles.css`
  `logic.js` `api.js` `gate.js` `nav.js` `constants.js`），并断言 `runtime.js` 不存在。
  **所以客户端不能删文件、不能合并文件**，最便宜的收益只能来自文件内部与 CSS。
- `test/client/client.test.js:370-512` — 约 90 条字面量 `assert.match`，
  其中 `const actionFailure = (body, status)`、`const readArtifacts = async`、
  `const createAutomationEntry = async` 等**钉死了表达式文本与箭头/函数写法**。
  把 `const X = async` 改成箭头函数会红。
- `test/prompt/copy-consistency.test.js:497-498` — 硬编码 `client/src/constants.js` 文件名。
- `test/state/status-facts.test.js:152,167` — 按 **basename** 白名单
  （`status-facts.js` `state.js` `card.js`）扫 `src/`，且 `:160/:176` 匹配源码形状
  （`new Set([...])`、一行两个状态字面量）。**重命名 `src/card.js` 会红**；
  合法引入 `new Set([...])` 也会红。

## 3. 闸门清单（不可破）

| 闸门 | 判据 | 余量 |
| --- | --- | --- |
| `pnpm test` | fail = 0，skip 不增加（当前 36 处） | — |
| `pretest` | build + `check:client-size` + `check:docs` | — |
| `check:client-size` | `dist/client.js` ≤ 228 KiB（`scripts/check-client-size.mjs:81`） | 实测 226,437 B，**约 4.8–7 KiB** |
| `check:docs` | 顶层 `docs/*.md` + README ≤ **1830** 行（`check-docs.mjs:35`） | **仅 23 行** |
| `check:docs` | `docs/CONFIG.md` `## 配置` 表键 == `Object.keys(loadConfig({}))` | 集合相等，多/少/重都红 |
| `check:docs` | `docs/TOOLS.md` `## 工具清单` == `createTools()` | 同上 |
| `check:docs` | `docs/ARCHITECTURE.md` `### 契约字段` == `HANDOFF_FIELDS`（集合） | 只增不改 |
| `check:docs` | 预算文件里所有相对链接与锚点可解析 | — |
| `check-version` | 版本一致性 | — |
| CI 顺序 | `check-version` → `check-docs` → `pnpm test` → `check:client` | — |

## 4. 重复业务规则逐条判定

### 4.1 判定为「安全合并」（零行为变更、零测试改动）

| # | 候选 | 位置 | 依据 |
| --- | --- | --- | --- |
| A1 | `normalizedPath` + `pathsOverlap` | `src/write/hold.js:38-56` vs `src/write/guard.js:46-57,73-79` | **已逐行核对：逻辑完全相同**（`resolve` → `length>1` 时去尾分隔符 → win32 小写；`pathsOverlap` 三条判定一致）。唯一差异是局部命名（hold 用 `text`，guard 用 `text as trim`，同一个 `../util.js` 导出）。`hold.js:36-37` 注释自认是为躲 import cycle（`guard.js:37` 从 hold 导入 `heldTaskView`）。抽到叶子 `src/write/paths.js`（只 import `node:path` 与 `../util.js`），双方 import，**顺带解掉循环**。本轮置信度最高的一项 |
| A1b | `normalizeScope` 单值版复用 | `src/write/hold.js:57-62` vs `src/write/guard.js:82` | 逐元素变换**完全相同**（`text()` → `\\`→`/` → 去尾斜杠 → `slice(0,200)`）。hold 的数组版只是多了 `filter(非空)` + `Set` 去重。所以 `normalizeScopes` 可写成 `dedupe(scopes.map(normalizeScope))`。**`task/create-args.js:107` 不参与**（见 4.2） |
| A1c | `pathWithin` 归位 | `src/write/guard.js:65-70` | 第三个路径函数，方向性语义（`child` 落在 `parent` 内），与 `pathsOverlap` 的区别在 `:62-63` 有注释说明、**是刻意的**。可一起搬进 `paths.js`，但不要与 `pathsOverlap` 合并 |
| A2 | 状态集合的**13 处包装** | 见下 | 全部源自 `status-facts.js` 同一张 `STATUS_CAPS` 表，内容必然相同，差异只在**容器类型（数组 vs Set）与名字**。`status-facts.js:13` 自称「13 处引用自动跟上」——派生确实单源了，但**包装没有单源**。建议 `status-facts.js` 增一个 `statusSet(cap)`，把 Set 形态也收成一处；数组形态（`panel-gates.js:18,27,30` 与 `state.js:17`）保持导出不动，因为它们是既有 API |
| A2b | 同名不同型的两份 `ACTIVE_STATUSES` | `src/panel-gates.js:18` 与 `src/state.js:17` | 两处都 `export const ACTIVE_STATUSES = Object.freeze(statusesWith('active'))`，**同名、同内容、同类型，分属两个模块**。`panel-actions.js:28-31` 从 `panel-gates` 取，`tools/shared.js` 自己再包一层。收成一处即可 |
| A2c | 同名不同型的两份 `FOLLOWUP_STATUSES` | `src/panel-gates.js:30`（frozen 数组）vs `src/child-tool-failure.js:297`（`new Set(...)`） | 名字相同、容器不同。若合并要注意调用方分别用 `.includes` 与 `.has`，**不能直接互换** |

**13 处包装的完整清单**（全部派生自 `statusesWith(cap)`）：

| 能力 | 位置 | 形态 |
| --- | --- | --- |
| `active` | `panel-gates.js:18` | frozen 数组，导出 |
| `active` | `state.js:17` | frozen 数组，导出（与上同名） |
| `active` | `tools/shared.js:12` | Set，导出 |
| `active` | `panel-actions.js:40` | Set，本地（从 panel-gates 数组再包一层） |
| `active` | `workbench/projection.js:8` | 裸数组 `ACTIVE_FOR_GROUP` |
| `waiting` | `tools/shared.js:13` | Set，导出 |
| `waiting` | `panel-actions.js:41` | Set，本地 |
| `waiting` | `tools/artifact-save.js:6` | Set，本地（重复 shared.js:13） |
| `waiting` | `tools/plan-save.js:12` | Set，本地（重复 shared.js:13） |
| `resumable` | `tools/shared.js:16` | Set，导出（名 `RESUME_STATUS`） |
| `resumable` | `panel-actions.js:43` | Set，本地（名 `RESUMABLE`） |
| `terminal` | `panel-gates.js:27` | frozen 数组，导出 |
| `terminal` | `tools/shared.js:17` | Set，导出 |
| `terminal` | `panel-actions.js:39` | Set，本地 |
| `followup` | `panel-gates.js:30` | frozen 数组，导出 |
| `followup` | `child-tool-failure.js:297` | Set，本地 |

**不参与合并的三处复合集合**（它们不是单一能力，是表达式）：`host-route.js:56`
`new Set([...statusesWith('waiting'), 'delivered'])`、`main-context/alert.js:27`
`statusesWith('active').filter(s => s !== 'delivered')`、`ledger/tasks.js:243`
`statusesWith('planSettled')`（名字叫 `TERMINAL_PLAN_STATUSES`，**是另一个能力**，
内容是 `['delivered','done','failed','cancelled','orphaned']`，别被名字骗了）。
| A4 | `short()` | `src/deps.js:16` vs `src/tools/shared.js:20` | 逐字相同，仅默认 max 不同（100 vs 40）。**第三处 `panel-actions.js:63` 语义不同**（它折叠所有空白，另两处只取首行）——不合并 |
| A5 | `WAITING_STATUS` 重复构造 | `tools/artifact-save.js:6` `tools/plan-save.js:12` 各自重建，而 `tools/shared.js:13` 已导出 | 直接改 import |
| A6 | `clampNumber` | `src/config.js` 8 处 `Math.min(X, Math.max(Y, Math.floor(v)))`（`:92 :123 :126 :131 :158 :166 :172 :182`），5 组不同 min/max | 一个 `clampNumber(value, min, max, fallback)` 收掉约 20 行 |
| A7 | `delivery_pending` 判定谓词 | 12 个文件；`host-route.js:159` 与 `panel-actions.js:224` 用 `!== null`，其余 11 处用 truthy | `ledger/tasks.js:84` 保证该字段是 `null` 或对象，**今天 `!== null` ≡ truthy**，不是活 bug，但是手工 fixture 的陷阱。抽**一个谓词**统一口径；**文案不合并**（见 4.2） |
| A8a | `releaseSession` 闭包 | `wiring/lifecycle.js:62` `:87` `panel-actions.js:641` | **已核实：不是逐字相同。** `:62`/`:87` 是 `target => dispatcher.releaseWritableRoots?.(target)`（**抛错会向上传播**）；`panel-actions.js:641` 包了 `try { … } catch { /* 释放失败不影响关闭 */ }`（吞掉）。统一到**吞异常**那版是安全的——因为 `:62`/`:87` 的两个消费方 `settlement.js:343` 与 `delivered.js:109` 本来就各自 `try { releaseSession(...) } catch {}`；统一到不吞的那版今天也安全，但只靠这层包裹的巧合。归属明确：`src/dispatch.js:519` 拥有实现，`dispatch.js` 只 import 叶子模块（`:13-23`），抽共享 helper 无循环风险 |
| A8b | session-id 推导 | `tools/task-message.js:73-79` `releaseTaskSession` vs `queue.js:235,260,343` `reconcile.js:110` `panel-actions.js:392` `settlement.js:343` 内联 `task.session_id ?? task.target` | **不可静默统一。** `releaseTaskSession` 接受字符串或行、对 `null/undefined/''` **提前 return 不调用**；内联那几处**没有守卫，会带着 `null` 调下去**。对真 dispatcher 是 no-op（`dispatch/write-grant.js:67-69`、`:347-349`），但**对测试里的 spy 可观测**——所以这是真实的语义差异，不能顺手抹平。另外 `?? task.target` 实际是**死分支**：`queue.js:235/:260` 处 `session_id` 可证为 null（`queue.js:206` 跳过），且 `createTask` 从不写 `target`（`ledger/create.js:47-52`），两边都 null。`panel-actions.js:392` 还多一条 `ui.stop.release.failed` 警告日志，`test/panel/panel-actions.test.js:599-620` 守着它，**必须单独保留** |
| A9 | 写域 hold 惯用法 | `tools/task-message.js:47-70` `panel-actions.js:527-544` `auto-resume.js:282-307` 三处「acquire + 30s 心跳 + 幂等 release」，只有第三处给常量命名（`auto-resume.js:37`），另两处内联 `30_000` | 收进 `hold.js` 的 `withWriteHold` 组合子 |
| A10 | close-gate 错误映射 | `panel-actions.js:629-634` vs `tools/task-message.js:582-589` 同一 `terminal ? CLOSE_TASK_ENDED : CLOSE_NOT_DELIVERED` | **只合并谓词**：面板是 pre-flight 调 `closeGate`，工具层是 post-hoc 调 `closeDelivered` 且多处理 `not-found` |
| A11 | 客户端 fetch 样板 | `api.js:146` 已有 `postEndpoint`（约 25 处在用），但 `:11 :25 :54 :66 :78 :93 :117 :130 :259` 九处仍手写完整 `fetch(ROUTE, {method:'POST', ...})`；`readSnapshot`（`:11-21`）错误路径还与 `actionFailure` 不一致 | 合并预计省 **1.5–2 KiB**（minified），是客户端最大的单项收益 |
| A12 | 客户端状态徽章 | `views/primitives.js:25`（表驱动）vs `workbench/shared.js:39,45`（三元链）两套 `statusBadge`/`statusTone` | **不是纯重复，是分歧**：`waiting_dep` 在 `constants.js:64` 是 `'warn'`，在 `workbench/shared.js` 是 `'muted'`；且 `shared.js:45` 绕过 `views/labels.js:4-11` 的 `labelOf`/`toneOf` 直接 `STATUS_LABEL[status] \|\| status \|\| '未知'`。按 bug 修（先红），不按重复合 |
| A13 | 客户端时间/排序惯用法 | 三套 minute→hour→day 阶梯（`logic.js:165` `timeLabel`、`logic.js:850` `elapsedTextOf`、`workbench/shared.js:50` `durationLabel`）；三种 `lastEventAt` 降序写法（`logic.js:416` 用 `?? 0`，`:563` `:908` 用 `Number(x) \|\| 0`）；`logic.js:137` 手写 `padStart` 而 `:519` 与 `workbench/shared.js:25` 用 `util.js` 的 `pad`；9 处 `task === null \|\| task === undefined ? undefined : task.X`；10 处 `Array.isArray(x) ? x : []` | 统一惯用法。注意 `?? 0` 与 `Number(x) \|\| 0` 对 `NaN`/空串行为不同，合并前要确认 |
| A14 | 脚本公共层 | ROOT 推导 6 种（`check-docs.mjs:25` `check-version.mjs:12` `check-client-size.mjs:78` `verify-plan-scratch.mjs:21` `release-assets.mjs:39` `mirror-sync.mjs:137`）；package.json 读+解析 4 处；main-guard 4 处 2 种写法；参数解析 3 处 | 抽 `scripts/lib.mjs` |

### 4.2 判定为「刻意差异，禁止合并」

| 候选 | 依据 |
| --- | --- |
| `panel-actions.js` vs `tools/task-message.js` 的 retry/stop/message | 上一轮实测最长逐字相同段仅 7 行，剩余差异是刻意语义（面板主会话失效先拒绝 vs 工具层建完再标 failed；`artifactCwd()` vs `workspaceRoot()`；`ui.*` vs `task.*` 事件名；面板 stop 的 `already` 幂等 vs 工具层文案）。**本轮不重做** |
| `nextPlanned` vs `nextPlannedTask` | 上一轮已记录为故意不合并 |
| `normalizeScopes` 的第三份 | `write/hold.js:57` 与 `write/guard.js:82` 的逐元素变换相同（见 A1b，可合并）；**但 `task/create-args.js:107` 是第三种语义**：先 `trim` 再 `slice(0,200)`、`includes` 去重、**硬上限 20**，且 slice 在去重判定之后（见 B3）。这一份不合并 |
| `sameDir` vs `sameDirectory` | `main-session.js:50` 无条件小写；`dispatch.js:57` 仅 win32 小写且抛错回退原始比较；`hold.js:38` 去尾部分隔符。合并会改 `main-session` 行为——但无条件小写本身是 bug（见 §6），按 bug 修 |
| `delivery_pending` 的 8 条中文拒绝文案 | 每条对应不同动作（`追加`/`续跑`/`保存新计划`/`提交交付`），合并成一句会改用户可见输出并需改测试。**只统一谓词，不统一文案** |
| `preferences.js:199` vs `:298` 两个预算渲染器 | 对第 1 项处理相反（L1 无条件保留；worker 丢弃以腾出 footer），注释已声明有意为之 |
| `src/deps.js` vs `src/tools/deps.js` | **假线索**：前者是任务依赖图（`validateDepends`/`dependencyState`/`promoteDependents`），后者是 DI 容器（`createToolDeps` 注入 40 个 helper），零共享代码 |
| `src/read-workspace.js` vs `src/tools/read-workspace.js` | 小文件是薄包装，只重复了注释（`tools/read-workspace.js:14-20` 重述 `read-workspace.js:1-16` 的边界理由）。删注释即可，不动结构 |
| `src/memory.js` / `src/ledger.js` | 真 barrel，无逻辑。**但 `ledger.js` 用 `export *`，同名导出会静默 last-wins**，未来跨 7 个域模块重名不会报错——值得加一条断言 |
| 测试样板 `db.close()`(683) + `await openLedger`(286) | 约 970 行 = 2.6%。`t.after` 包装器虽然正确且不漏句柄，但要改 110 个文件；上一轮已判定不值得。**本轮在「零测试改动」判据下更不该碰**——任何测试文件改动都会污染重构的验收信号 |
| `docs/probes/` | 活引用档案，`check-docs.mjs:12-13` 明确只增不改 |

## 5. 纯函数切缝（函数式改造的落点）

已经纯净、不要动：`src/status-facts.js` 全量、`src/panel-gates.js`、`src/copy.js`、
`src/handoff.js`（`handoffOf`/`acceptedByOf`）、`src/acceptance.js` 的
`normalizeChecks`/`acceptanceGapOf`/`commandText`、`src/preferences.js` 的
`normalizePreferences` 与两个渲染器、`src/child-tool-failure.js:213` `classifyToolFailure`、
**`src/write/guard.js` 全量**（`decideWriteGuard:392`/`decideRegrantGuard:507`/
`decideFollowupGuard:588` 都是纯的，`write/gate.js` 已是 IO 外观）、
`src/worktree/facts.js`、`src/memory/text.js`、`src/ledger/tasks.js:256`。

值得切的缝：

| 位置 | 切法 |
| --- | --- |
| `src/notify.js:525` `flushGroup` | `:526-537` 文本组装对 `batch` 是纯的 → 抽 `renderBatchText(batch)`；watermark 与 `deliver` 留原处。本轮最大单项 |
| `src/notify.js:504` `pushCoalesced` | 三路路由（`answeredFollowup` / 过 watermark / defer）对 `(item, last, now, watermarkMs)` 是纯的 → 抽 `routeProgress(...)` |
| `src/acceptance.js:246` `runOne` | `:268-294` 的 `finish()` 只由 `(patch, stdout, stderr, timedOut, truncated, startedAt)` 决定结果 → 抽 `shapeCheckResult` |
| `src/deps.js:81` `promoteDependents` | 每任务判定对 `(dependencyState(db,task), canPromote(task))` 是纯的 → 抽 `promoteDecision(...)` 返回 `'fail-missing'\|'fail-failed'\|'wait'\|'defer'\|'promote'` |
| `src/write/hold.js` | `liveHolds:138` `componentsOf:187` `viewOf:168` `widestPath:157` 对 `(owners, now)` 都是纯的 → 抽 `viewsOf(ownersByTaskId, now)`；只有 `acquire/release/touch/activeWriteHolds/isWriteHeld` 碰 Map |
| `src/tools/task-message.js` | `messageTask:109-288` 与 `resumeTask:452-562` 是同一条九步链（gate→guard→reject-log→note-log→addMessage→hold→send→catch→post-send），分歧只在错误处理 → 抽共享前奏（gate→guard→verdict） |
| `src/worktree/service.js` | `:33 :41 :113 :137 :156` 五个纯 helper 移入叶子，让 `prepareTaskWorktree:467` 变成对注入 effect 的纯编排 |
| `client/src/logic.js` | **已 100% 纯，但混了五个不相关域**：面板展示/过滤/搜索/产物分组（`:18-178`）、资源地址编码（`:187-211`）、任务引用解析与 chip 数据（`:234-449`）、工作台日历/看板（`:503-567`）、**DAG 布局（`:578-839`，约 260 行自包含图模块）**、调度分桶（`:842-948`）。唯一有状态的是 `createFocusRequest:458-495`（`pending`/`pendingNotice`/`pendingContext` 闭包 + `take`/`peek`）→ 应移入 store |
| `client/src/views/tasks-panel/store.js` | `:91-123` 是 30 个几乎相同的一行 setter（纯 `update(key,value)` 包装），可机械收敛；`usePanel():84` 订阅**整个** store 导致任意字段变化全量重渲染；`selectors.js:10-44` 的派生函数未 memo 且被多处直接调用（`countTasks`/`visibleTasksOf` 每个消费者重算）；`nextAutomation` 在 `workbench-pages.js:37` 与 `workbench/overview.js:65` 各自独立派生 |

模块级可变状态（**本轮默认不动**，因为每个都有 `__reset*`/`set*` 逃生口被测试观察，
reify 成注入状态需要改测试）：`write/hold.js:25` `holds` Map、`:27` `logSink`、
`config.js:51` `warnedDeprecated` Set、`handoff.js:196` `sink`、
`ledger/tasks.js:269` `transitionObserver`、`dispatch.js:25` `slugify` 里的 `let counter = 0`。

## 6. 潜在 bug（独立提交，先红后绿，不混进重构）

| # | 位置 | 问题 | 影响 |
| --- | --- | --- | --- |
| B1 | `panel-actions.js:576-579` vs `tools/task-message.js:216-232` | followup 投递失败时两端口径不同。工具层：`isUnreachable(error)` 且可转 `orphaned` → **标 orphaned + 释放会话**；`waiting_user`/`delivered` → 只记 error；可转 `waiting_user` → 转；**否则 → `failed` + 释放会话**。面板：waiting/delivered → 只记 error；`running` → 转 `waiting_user`；**没有 unreachable 分支，也没有 failed 兜底**。`:575` 的注释声称「与工具层同口径」，**不成立** | `followup:true` 只有 `running`/`waiting_user`/`waiting_auth`/`delivered`（`status-facts.js:54-105`），所以面板「else 什么都不做」在正常时序下不可达；**真正的缺口是 unreachable**：面板把「子会话不可达」当普通投递失败，任务落到 `waiting_user` 而非 `orphaned`。`orphaned` 是 `releases:true`（`status-facts.js:101-105`），`waiting_user` 是 `releases:false`（`:70-74`）→ **可写根与平台 goal 不释放**，且用户看到「等确认」而非「会话丢失」，`orphaned` 的重派/续跑入口也不会出现。**需要你拍板语义** |
| B2 | `main-session.js:50` `sameDir` | 无条件小写。Linux/macOS 上两个大小写不同的目录会被判等。该函数门控 `acceptableWorkspace:153` 与 `ensureWorkspace:183` | `adopt` 可能接受一个**不同** POSIX 目录里的会话。`dispatch.js:57` 的实现是对的 |
| B3 | `task/create-args.js:112-114` | `slice(0,200)` 在去重判定**之后**，两个仅在第 200 字符后不同的 scope 都会以相同字符串存活 | `task.write_scopes` 可含重复项，`scopeConflicts`（`guard.js:222`）会把同一 scope 报两次 |
| B4 | `tools/task-message.js:522-527` | resume 路径的 `WRITE_DOMAIN_DENIED` 分支调了 `setMessageDelivery(...,'failed')` 但**漏了** `addMessage(kind:'delivery_failed')`（message 路径在 `:195-204` 有） | 消息行未被标记 |
| B5 | `tools/task-message.js:540-548` | resume 的 post-send 记账在**任何 try/catch 之外**，而 `messageTask` 把等价块（`:238-287`）包起来正是为了「投递已成功就绝不能变成投递失败」 | 投递成功后 `setMessageDelivery` 抛错会冒成工具错误，任务永不转 running |
| B6 | `dispatch.js:25` | `slugify` 里的进程级单调 `let counter = 0`，永不重置，跨所有 dispatcher 实例共享 | 命名不可预期、不可测试 |
| B7 | `child-tool-failure.js:445` | 去重键 `hit.category ?? hit.code`，但 `failureMeta` 总会设 `category`，`?? hit.code` 是死分支 | 无害，清理即可 |

## 7. 文档与脚本面

**文档互相矛盾（最高价值，零代码风险）：**

- `ci.yml:43` 写文档预算「≤2250」，真实预算是 **1830**（`check-docs.mjs:35`、`testing.md:17,81`、`CONTRIBUTING.md:50`）
- `check-client-size.mjs:80` 的 JSDoc 写「214 KiB」，**下一行** `:81` 就是 `228 * 1024`
- 工具数：`testing.md:40`（G8）说「全局工具 12 个」，而 `testing.md:76`、`TOOLS.md:7,35,49,53`、`README.md:30,199`、`CONTRIBUTING.md:22` 都说 14
- 配置键数三方不一致：`README.md:141`「24 个键」、`testing.md:40`「25 键」、`docs/CONFIG.md:8-35` 实际 28 行。**没有任何闸门管计数**（check-docs 只比集合）
- `testing.md:42` G10 叙述停在「200 → 212 KiB」，而行内断言 228 KiB
- `testing.md:93`「1,696 条 test()」vs 上一轮计划 `:13`「1735/1730 pass」

**规则被写多遍**（可指向单源，但注意 `docs/*.md` 只剩 23 行预算，改文档要算账）：
状态能力单源规则 5 处（`LIMITATIONS.md:148`、`ARCHITECTURE.md:104,224,226`、`testing.md:66`）；
文案单源规则 7 处；探针重跑流程 9 处。

**`locale/` 不是死代码（此前的判断有误，已纠正）：** 它在 `package.json:13,25` 被导出，
且 `test/config/config.test.js:532-544` 明确守着它——断言 `pkg.exports['./locale/*.json']`、
`pkg.files.includes('locale/*.json')`，并实际读 `locale/zh.json` / `locale/en.json`
（同一条用例还一起守 `icon.svg`、`docs/testing.md`、`docs/ARCHITECTURE.md`、`docs/LIMITATIONS.md`）。
它是**插件展示元数据契约**（locale/icon/docs），由宿主平台消费，不由 `src/` 引用。
删掉会红测试，也违反本轮「测试零改动」判据。**本轮不动。**

**`packs/` / `skills/`：** 纯声明式数据，无逻辑重复。`skills/refactor/SKILL.md` 646 行占 `skills/` 的 68%，已由 `src/skill-bundled.js:37` 注册。

## 8. 阶段划分

每个阶段独立提交、可单独回滚；每阶段结束跑全量 `pnpm test` 全绿。

| 阶段 | 内容 | 风险 | 预期 |
| --- | --- | --- | --- |
| **0 安全网** | 加 `c8` devDependency + `test:coverage` 脚本，跑出基线（行/分支，per-file）；为 `client/src/logic.js`（纯）与 `api.js`（注入假 fetch）写**直接 import 的 characterization 测试**，把客户端从「c8 不可见」救出来；记录 36 处 skip 的实际触发情况 | 低（只加不改） | 拿到可对比的基线；客户端纯模块获得覆盖 |
| **1 零风险合并** | A1 `write/paths.js`（顺带解 import cycle）、A2/A3 状态 Set、A4 `short()`、A5 `WAITING_STATUS`、A6 `clampNumber`、A7 `delivery_pending` 谓词、A14 `scripts/lib.mjs` | 极低（逐字相同或已证明等价） | 约 300–500 行；一致性提升 |
| **2 纯核抽取** | §5 的七个切缝（notify ×2、acceptance、deps、hold views、task-message 前奏、worktree 叶子） | 中（需确认纯/ impure 边界） | 结构收益为主，行数收益小 |
| **3 组合子与单源** | A8 会话释放单源、A9 `withWriteHold`、A10 close-gate 谓词 | 中（行为面，必须配红用例） | 消除三处重复的会话/写域惯用法 |
| **4 客户端** | A11 fetch 去重、A13 惯用法统一、`logic.js` 按五域拆分（**不删文件**——`client-build.test.js:180-188` 钉死 12 个文件名）、`createFocusRequest` 移入 store、store setter 收敛 + selector memo | 中（受 90 条字面量断言约束） | 3–6 KiB 体积余量（当前仅 4.8–7 KiB） |
| **5 bug 修复** | B1–B7，每条独立提交、**先补红用例再改实现**。B1 需你先定语义 | 中（B1 高） | 修掉 1 个数据损坏级 + 5 个一致性 bug |
| **6 文档与死代码** | §7 的六处矛盾数字、`ledger.js` `export *` 的重名断言。**`locale/` 不动**（见 §7 纠正） | 低 | 文档可信度恢复 |
| **7 可选：状态 reify** | 把 6 处模块级可变状态改成注入 | **高——需要改测试，与「零改动」判据冲突** | 可测性提升；**默认不做** |

## 9. 验收判据

- `pnpm test` 全绿，fail = 0，skip **不增加**（当前 36 处）
- 阶段 1–4：**测试文件零改动**。任何需要改测试的重构都视为越界，退回重划
- 阶段 5：每个 bug 一个红用例先失败、改完转绿，且该用例只断言外部行为
- `dist/client.js` ≤ 228 KiB（阶段 4 后应显著低于此）
- `check-docs` 通过且顶层文档 ≤ 1830 行（当前 1807，只剩 23 行）
- 每阶段 c8 覆盖率不低于阶段 0 基线（**不允许用覆盖率下降换行数**）
- 契约不变：`HANDOFF_FIELDS`、`createTools()`、`loadConfig()` 键集合、错误码、事件名

## 10. 执行环境约束

**本机是 Windows，仓库命令要在 PowerShell 里跑；而我目前只有 Linux 沙箱的 bash，
且它一直启动失败。** 即使它起来了，`node_modules` 是 Windows 装的（原生 sqlite 绑定），
在 Linux 侧跑 `pnpm test` 大概率失败。所以现实分工是：

- 我做只读分析与文件编辑
- 你在 PowerShell 里跑闸门，把失败输出贴回来，我据此修

阶段 0 需要的 PowerShell 命令：

```powershell
pnpm add -D c8
npx c8 --reporter=text --reporter=json-summary --all --include='src/**' --include='index.js' node --test --experimental-test-isolation=none
pnpm test
```

`--all --include` 是必要的，否则未被 import 的模块（`wiring/**`、`session-events.js`、
`tool-kit.js`、`util.js`）不会出现在报告里，而它们正是最需要看清的地方。

## 12. 执行分片（已获授权，自主推进）

**分片原则：按文件所有权切，不按功能切。** 多个合并项都落在同一批热点文件上
（`panel-actions.js`、`tools/task-message.js`、`tools/shared.js`），按功能切必然撞车；
按文件切则同一 wave 内各 shard 严格不相交，冲突只在 wave 之间、且由串行集成消解。

### Wave 0（串行，我自己做）
建分支 → `pnpm add -D c8` → 跑覆盖率基线（含 `--all --include`）→ 给
`client/src/logic.js` 与 `api.js` 写直接 import 的 characterization 测试（把客户端从
「c8 不可见」救出来）→ 记录 36 处 skip 的实际触发数。

### Wave 1（并行，5 个 shard，文件严格不相交）

| Shard | 拥有文件 | 内容 |
| --- | --- | --- |
| **S1 状态集合单源** | `status-facts.js` `panel-gates.js` `state.js` `tools/shared.js` `tools/artifact-save.js` `tools/plan-save.js` `child-tool-failure.js` `workbench/projection.js` `panel-actions.js`（仅 4 个本地 Set 与其 import） | A2 全部 13 处包装、A2b 同名 `ACTIVE_STATUSES`、A2c 同名异型 `FOLLOWUP_STATUSES`、A5 |
| **S2 write 域** | `src/write/**`（新建 `paths.js`） | A1 / A1b / A1c 解环与合并、hold 纯函数抽取（`viewsOf`）。**只改 write 域内部，不动任何调用方** |
| **S3 纯核抽取** | `notify.js` `acceptance.js` `deps.js` `config.js` | `renderBatchText` / `routeProgress` / `shapeCheckResult` / `promoteDecision` 抽取、A6 `clampNumber` |
| **S4 客户端** | `client/src/**` | A11 fetch 去重、A13 惯用法统一、`logic.js` 按五域拆分（**不删文件**）、A12 状态徽章分歧（先红后绿）、store setter 收敛与 selector memo |
| **S5 脚本与文档** | `scripts/**` 顶层 `docs/*.md` | A14 `scripts/lib.mjs`、§7 六处矛盾数字 |

S1 与 S3 的边界：`tools/shared.js` 归 S1，所以 `short()` 在 `deps.js` 与 `tools/shared.js`
之间的合并（A4）**不在 Wave 1**，留到 Wave 2。

### Wave 2（并行，Wave 1 全部落地后）

| Shard | 拥有文件 | 内容 |
| --- | --- | --- |
| **S6 面板深度** | `panel-actions.js` | A7 `delivery_pending` 谓词、A10 close-gate 谓词、A8a 吞异常版 `releaseSession` 统一、**B1 面板 followup 对齐（先红后绿）**、A9 的调用点 |
| **S7 工具层深度** | `tools/task-message.js` `auto-resume.js` | `messageTask`/`resumeTask` 共享前奏抽取、A9 `withWriteHold` 调用点、B4、B5 |
| **S8 剩余 bug 与小合并** | `main-session.js` `task/create-args.js` `dispatch.js` `deps.js` | B2 `sameDir` 大小写、B3 slice 顺序、B6 `slugify` 计数器、A4 `short()` 合并 |

A8b（session-id 推导统一）**不做**——`releaseTaskSession` 对 null 提前 return、内联站点带 null 调下去，
对 spy 可观测，属于真实语义差异。

### Wave 3（串行，我自己做）
合并 → 全量 `pnpm test`（fail = 0、skip 不增加）→ c8 对比 Wave 0 基线 →
`check-docs`（≤1830 行）→ `check-client-size`（≤228 KiB）→ 清理临时产物 → 汇报。

### 授权边界（用户 2026-12-06 追加：行为可变，只要插件可用能力不受影响）

**放开：** 内部调用形状可以变——函数合并/拆分、调用顺序、内部中间态、模块划分、
把一段流程拆成原子操作再组合，只要**对外可观察结果等价**（工具返回值、面板动作返回值、
台账状态、队列/通知副作用、落盘格式、错误码与事件名保持等价或更严格）。

**因此以下两项从「不做」改为「做，后置」：**

- **A8b session-id 推导统一**：原来判为不可静默统一（`releaseTaskSession` 对 null 提前 return，
  内联站点带 null 调下去）。这个差异**对真实 dispatcher 是 no-op**（`dispatch/write-grant.js:67-69`、
  `:347-349`），且**没有任何测试钉住那次 null 调用**——它只在 spy 上可观测，不构成能力差异。
  统一到「null 提前 return」那版（语义更严），Wave 2 做。
- **阶段 7 模块级状态 reify**：`hold.js` 的 `holds` Map、`config.js` 的 `warnedDeprecated`、
  `handoff.js` 的 `sink`、`ledger/tasks.js` 的 `transitionObserver`、`dispatch.js` 的 `slugify` 计数器
  改成注入态。内部形状变化、不影响能力，但**要改测试**（现在靠 `__reset*`/`set*` 逃生口观察）。
  按 `AGENTS.md`「允许为重构改测试，但只能放宽实现锁」执行，**不得削弱行为断言**。Wave 3 之后单独一波。

**契约可改（用户 2026-12-06 再次放宽），但按消费者分三级——「能力不损失」覆盖不到存量数据与外部宿主：**

| 级别 | 契约 | 消费者 | 本轮政策 |
| --- | --- | --- | --- |
| **L1 内部契约** | `src/` 模块间 API、内部导出、函数签名、模块划分 | 只有本仓库代码 | **自由改。** 这是本轮的主战场，原子化、合并、拆域都在这一层 |
| **L2 仓库内跨层契约** | 对外工具清单 `createTools()`、面板动作返回值形状、错误码、事件名、配置键集合、客户端打包产物形状 | 面板（`client/src`）+ 测试 + `docs/*.md`，**全在仓库内** | **可改，但必须同批次改齐**：改工具面就同步改 `docs/TOOLS.md`（`check-docs.mjs:195-198` 要求集合相等）与 `test/tools/tool-migrations.test.js`；改配置键就同步 `docs/CONFIG.md`（`:176-185`）；改 `HANDOFF_FIELDS`/`HANDOFF_EVENT` 就同步 `docs/ARCHITECTURE.md` 契约字段表（`:220-233`）；改客户端打包形状就同步 `client-build.test.js` 的 50 个 `__test` 导出名与 12 个文件名断言。**闸门不是障碍，是清单——照着改就不会漏** |
| **L3 落盘 / 跨版本契约** | 台账 schema 与行格式、JSONL、`handoff` 落盘字段、插件 `exports`（`package.json:13,25`） | **存量台账行 + 已发布的 0.53.1 + 宿主平台** | **默认不改。** 要改必须同时给出**兼容读或迁移**（旧行怎么读、新旧混用怎么办），否则宁可留 L1/L2 的清理也不动。理由：`status-facts.js:128-140` 的设计原则明确写着删转移边「不改任何存量行」；`docs/probes/` 存在的意义就是防平台契约漂移；宿主平台在仓库外，我无法验证它的兼容性 |

**L3 需要你知道的两个具体风险**（不是能力问题，是兼容问题）：

1. **存量台账**：改字段名或行格式后，历史行会读不出来或语义漂移。台账是 sqlite 落盘，用户的 `DSH_HOME` 里就有历史数据。
2. **宿主平台**：事件名、错误码、`handoff` 字段被平台消费。面板在本仓库里可以同步改，**平台不行**——我无法验证平台是否还认新名字。

如果这两类你确认也可以直接改（平台侧你会同步、或存量数据可以丢弃），告诉我，我再把 L3 解锁；在此之前我按上表执行。

**判据的措辞要改：** 原来写「阶段 1–4 测试文件零改动」。现在行为与 L2 契约都允许变，所以「零改动」从**硬闸门**
降级为**诊断信号**——零改动通过 = 证明确实是纯结构重构；需要改测试 = 必须逐条核对改的是
**实现锁**而非**行为断言**，且不得 `skip`、不得放宽对外部行为的覆盖。
每个 shard 结束时必须报告「改了哪些测试、每条属于实现锁还是行为断言」。

### 明确不做
- **L3 落盘 / 跨版本契约**（台账 schema、JSONL、`handoff` 落盘字段、插件 `exports`）——除非同时给出兼容读或迁移，见上表。
- **`locale/`**（发布契约，`test/config/config.test.js:532-544` 守着）、**`docs/probes/`**（只增不改）、**关系图视图**（线上在用）、**测试样板 970 行**（改 110 个文件、污染验收信号）——理由见各自条目。

## 14. Wave 1 执行结果（2026-12-06）

五个 shard 全部完成，均只改自己拥有的文件。**当时还没跑测试**（沙箱 bash 不可用）；
后续在 Wave 2 起逐步验证，最终状态见 §23。已逐个核对关键改动无悬空引用。

| Shard | 实际改动 | 主动拒绝的部分 |
| --- | --- | --- |
| **S1 状态集合** | `status-facts.js:133` 新增 `statusSet(cap)`（每次返回新 Set，避免跨模块共享可变实例）；`tools/shared.js` 4 个 Set、`child-tool-failure.js:297`、`panel-actions.js:39-43` 全部改用它；`artifact-save.js` / `plan-save.js` 改为从 `shared.js` import | `panel-gates.js:18,27,30` 与 `state.js:17` 的数组导出保持不动（既有 API，调用方用 `.includes`）；`workbench/projection.js:8` 是裸数组、无包装可删 |
| **S2 write 域** | 新建 `src/write/paths.js`（叶子，只 import `node:path` 与 `../util.js`），导出 `normalizePath` / `pathWithin` / `pathsOverlap` / `normalizeScope`；`guard.js:37,42` 改为 import + 原样再导出（调用点零改动），删掉本地四份实现与 `node:path` import；`hold.js` 删本地副本，`normalizeScopes` 变成 `map(normalizeScope) + filter + Set 去重` | 无。`pathWithin` 的方向性语义按要求保留 |
| **S3 纯核抽取** | `notify.js:315` `renderBatchText`、`notify.js:341` `routeProgress`（返回 `'answered'\|'deliver'\|'defer'`）、`acceptance.js:241` `shapeCheckResult`、`deps.js:73` `promoteDecision`（第二参用**惰性 thunk** 以保持 `canPromote` 的调用次数与顺序）、`config.js:89` `clampNumber` | **8 处 clamp 只应用了 5 处**：`memoryLimit` 与 `snapshotRetentionDays` 是 `Math.min(X, floor(v))` 无下界（套用会把 `0.5`/`-3` 变成 `1` 而非默认值）；`contextPressureThreshold` 无 `Math.floor` 且是小数（`0.1`–`0.95`，floor 会把 `0.5` 变成 `0.1`）。三处都不是那个 idiom，拒绝套用是对的 |
| **S4 客户端** | `api.js` 6 个函数改走 `postEndpoint`（`readDetail`/`readArtifacts`/`readPreview`/`panelAction`/`adoptCoordinator`/`dropCoordinator`）；`logic.js` 9 处长手写 null 守卫改可选链、`:137` 改用 `util.js` 的 `pad` | **3 个 fetch 没合并**：`readSnapshot`（`!response.ok` 抛 `HTTP ${status}` + `bad-response`）、`openMainSession`（多判 `typeof body.sessionId === 'string'` + 中文文案）、`saveRolesTable`（失败时要拿 `body` 挂 `problems`/`efforts`，`postEndpoint` 抛错时丢掉 body）。**`Array.isArray(x) ? x : []` 11 处没动**（`util.js` 无对应 helper，加 helper 是新抽象不是机械转换）。**`lastEventAt` 三种排序没统一**（`?? 0` 与 `Number(x)\|\|0` 对 `NaN`/非数字串行为不同，且 `:415` 处活跃任务的 `lastEventAt` 未经校验）。**`workbench/shared.js` 的 label 没换成 `labelOf`**（对 `0`/`false`/`NaN` 等非字符串假值不等价） |
| **S5 脚本与文档** | 新建 `scripts/lib.mjs`（65 行：`ROOT` / `readPackageJson(Sync)` / `isMainScript` / `isMainModule` / `parseFlags`），6 个脚本改用它；四个承重脚本的导出名与行为不变 | 文档矛盾 6 处修了 5 处；`docs/testing.md:93` 的「1,696 条 test()」**没动**——grep 数出 113 个 `*.test.js` 文件（文档写 110）、1750 行以 `test` 开头、1807 处裸 `test(`（文档写 1,696，计划写 1735/1730）。数字打架且无法跑测试，留给人工定 |

**文档预算**：S5 报告改完后仍是 1807 ≤ 1830（全部是行内改写，未加行）。

### Wave 1 新发现的潜在 bug（待 Wave 2/3 处理）

| # | 位置 | 问题 |
| --- | --- | --- |
| B8 | `src/notify.js:306` | `ADVANCE_STATUSES = new Set(['done','delivered','blocked','needs_auth'])` 里 `blocked` 与 `needs_auth` **不在 `STATUSES` 里**（状态机是 `waiting_auth`，没有 `blocked`）→ 这两个分支永远不会命中，是死状态集 |
| B9 | `src/tools/plan-save.js` | `WAITING_STATUS` 从未使用（原本地 Set 是死的，S1 把它变成了死 import）→ 应直接删掉 |
| B10 | `src/write/hold.js` `driveOf(normalizedPath(x))` | 盘根归一后变成 `c:`（尾分隔符被剥），而 `driveOf` 的正则要求盘符后有分隔符 → 返回 `''`，`write-hold.parallel-views` 诊断会把 `cross-drive` 误标成 `no-overlap`。仅诊断，不影响判定 |
| B11 | `src/write/paths.js` `normalizePath` | `catch` 分支是死的：`text()` 已保证返回字符串，`resolve()` 不会抛 |
| B12 | `client/src/logic.js:415` `selectTaskChips` | 排序比较器可能返回 `NaN` → 排序顺序不稳定 |
| B13 | `client/src/views/labels.js` 与 `workbench/shared.js` | 都用裸方括号查 `STATUS_LABEL`，状态为 `'constructor'` / `'toString'` 时会取到函数（React 渲染报错）；同文件 `toneOf` / `chipTooltipOf` 用的是 `Object.hasOwn`——三种写法，一种不安全 |
| B14 | `client/src/workbench/shared.js` `statusBadge` | 少传 `title` prop（`views/primitives.js` 有），工作台徽章没有 tooltip |
| B15 | `client/src/api.js` | `readSnapshot` 是唯一接受 `signal` 的读端点，`readDetail` / `readPreview` 无法中止 |
| B16 | `src/config.js:123` `maxQueue` | 只 `Math.floor` 无上界，而同级数值键都有上限 → 配置可以给出无界队列长度 |
| B17 | `src/deps.js` `dependencyState.ready` | 要求 `status === 'done'`，所以停在 `delivered` 的上游既不算 ready 也不算 `FAILED_DEP` → 下游一直 `waiting_dep` 直到确认或超时 |
| B18 | `src/acceptance.js` `MAX_OUTPUT_BYTES` | 实际作用在字符串长度（`tail` / `collect`）上，是字符数不是字节数 |
| B19 | `test/tools/model-routes.test.js:5` | 注释写「工具数 13」，而 `:181` 断言 14 |
| B20 | `docs/TOOLS.md:24` | 写「子任务（3 个…）」，表格实际 4 行 |
| B21 | `scripts/verify-plan-scratch.mjs` | 只剥尾部 `/`，Windows 上 `ROOT` 保留尾部 `\`（只用于 `join`/`realpath`，无害） |

## 15. Wave 2 执行结果（2026-12-06）

| Shard | 完成内容 | 自验结果 |
| --- | --- | --- |
| **S6 面板深度** | **B1 修复**：`panel-actions.js:596-619` 改为镜像工具层五分支（`isUnreachable` → `orphaned` + 释放会话 / `waiting_user` / `delivered` / 可转 `waiting_user` / else `failed` + 释放）。A7 新增导出 `isDeliveryPending`（truthy 口径 = 11 处多数派）、A10 改用 `hasCap(status,'terminal')`、A8a 把吞异常版 `releaseSession` 提到工厂级（`:138`）供 `close` 与 B1 共用 | `panel-actions.test.js` 46/46（新增 1 条 B1 场景用例，先红后绿） |
| **S7 工具层深度** | **B4** resume 写域被拒补写 `delivery_failed` 行、**B5** resume post-send 记账包进 try/catch（新增日志事件 `task.resume.post-send-failed`）、抽出 `deliveryPrologue`（gate → 写域判定 → 拒绝回执 + 并发写审计），`messageTask`/`resumeTask` 共用 | `tools.test.js` 125/125（基线 123，新增 2 条先红后绿）；`recovery`+`write-guard`+`plan-mode`+`tool-schema-fingerprint`+`tool-migrations` 111/111 |
| **S8 服务端 bug 与统一** | **B2** `sameDir` 改 win32-only 小写、**B3** slice 移到去重之前、**B6** `slugify` 改 `createSlugify()` 工厂（按实例隔离）、**B9** 删死 import、**B10** `driveOf` 正则改 `/^([a-z]:)(?:[\\/]\|$)/i`。`clampNumber` 扩 `floor` 选项并统一到 9 个调用点（含 `maxQueue` 补上界 10000、`memoryLimit`/`snapshotRetentionDays` 补下界 1） | `main-session` 56/56、`config` 27/27、`dispatch` 62/62、`write-hold` 13 通过 2 跳过；全部先红后绿 |
| **S9 客户端统一** | `lastEventAt` 三处统一到 `byLastEventAtDesc`（`Number(x)\|\|0`）并修掉 NaN 排序不稳定、`asArray` 加进 `src/util.js` 并用于 17 处、`labelOf`/`toneOf` 统一（`workbench/shared.js` 不再自带三元链）、**B13** 全部改 `Object.hasOwn`、**B14** 补 `title` | `test/client/*` 135/135（含用新构建产物跑的 `__test` 断言） |

### Wave 2 的行为变更（用户已授权「微小差异应该统一」）

1. **面板 followup 失败语义对齐工具层**（B1）——这是本轮唯一「修掉用户可见缺陷」的改动。
2. **`waiting_auth` 上 followup 失败**：原来面板保持状态只记 error，现在跟工具层一样落到 `failed` + 释放会话。**无测试覆盖过这条**，是镜像带来的副作用。
3. **配置值越界改为钳制而非回退默认**：`memoryLimit` / `snapshotRetentionDays` / `maxQueue` 的 `0`、负数、(0,1) 现在钳到下界 1（原来回退默认值）；`maxQueue` 新增上界 10000（与 `src/config-fields.js:70` 已声明的区间一致）。**S8 为此改了 `test/config/config.test.js` 里 3 条钉死「0 → 默认」的断言**——属于行为断言变更，不是实现锁放宽。
4. **客户端徽章色调统一**：`waiting_dep` muted → **warn**、`missing` muted → **bad**（改用 `STATUS_TONE` 单表）。
5. **非字符串假值状态的 label**：两条路径统一为回退 `'未知'`（而非返回原始值），因为它同时用作 React child 与 `title`。

### Wave 2 拒绝执行的部分（附理由）

- **B8 `notify.js` 的 `ADVANCE_STATUSES`——我原先的判断是错的，已撤回。** S8 指出 notify 里的 `item.status` 是 **task_report 的状态域**，不是台账 `STATUSES`：`tools/task-report.js:334` 推 `blocked`/`needs_auth`、`auto-resume.js:135` 推 `blocked`、`settlement.js:336` 推 `delivered`/`done`，且 `test/notify/notify.test.js:99` 断言这四个都拿到提示并通过。`blocked`/`needs_auth` 是真实状态，不是死分支。
- **`short()` 的 `tools/shared.js` 侧没改**：`deps.js` 已导出单实现，但 `tools/shared.js:20` 必须写成 `short = (value, max = 40) => shortText(value, max)`——裸再导出会把 `task_list` 的截断从 40 字放宽到 100 字（`task-list.js:21,28` 依赖默认值）。留给后续。
- **`isUnreachable` / `UNREACHABLE_CODES` 仍在工具层与面板各存一份**（工具层没导出）。应提到共享叶子。
- ~~`MESSAGE_UNREACHABLE` 在 `src/action-errors.js` 没有面板渲染器，面板仍返回 `MESSAGE_DELIVERY_FAILED`（502）。~~
  **Wave 4 已修**：补了 panel 渲染器（http 502，与 `MESSAGE_DELIVERY_FAILED` 同档），
  面板的 unreachable 分支改返回 `MESSAGE_UNREACHABLE`，两端同码同文案。

## 16. 最终验证（2026-12-06）

**测试：在 Linux 原生 `node_modules` 下 1774 通过 / 1 失败 / 4 跳过。**
唯一失败是「包管理器：固定 pnpm 版本…不再有 package-lock.json」——沙箱副本里 `npm install` 产生的
`package-lock.json` 所致，仓库内无此文件。

**那 4 条 schemastery 失败已证明是环境问题**：在 Windows 的 junction `node_modules` 下 `Config` 解析不出
（4 条红）；换 Linux 原生 `node_modules` 后 4 条全绿（`ok 213/214/220/228`）。**不是 peer 依赖能解决的**——
peer 依赖解析到同一个 Linux 读不了的目录。

| 闸门 | 结果 |
| --- | --- |
| 全量测试 | 1774 pass / 4 skip / 0 真实失败 |
| `check-docs` | 通过，1807 / 1830 行，配置 28 键、工具 14 个 |
| `check-version` | 通过，0.53.1 |
| `check-client-size` | 通过，**226,519 B** / 233,472 B（余 6,953 B） |
| 客户端体积对比 | HEAD 基线 228,007 B → 现 226,519 B，**净减 1,488 B**（同一套 npm 依赖解析下测得） |
| `test/client/*` | 135/135（用新构建产物，非陈旧 dist） |

### 需要在 Windows 上收尾的四件事

1. **重建 `dist/`**：仓库里的 `dist/client.js` 现在是沙箱（Linux）构建的产物。发布前在 PowerShell 跑 `pnpm run build`。
2. **删掉仓库根的空目录 `C:/`**：测试里的 Windows 路径用例在 Linux 上跑出来的污染，沙箱无权删除（`Operation not permitted`）。
3. **`git worktree prune`**：我在沙箱建过一个 HEAD 基线 worktree，`.git/worktrees/base` 元数据删不掉。
4. **在 Windows 上再跑一次 `pnpm test`** 作为最终确认（尤其那 4 条 config 用例与 `check:client-size`）。

### 当时仍未做的项（**Wave 3/4 已全部完成**，保留作历史记录）

- ✅ **A9 `withWriteHold` 组合子** 与 **A8b session-id 推导统一**——Wave 3 完成（详见 §18）。
- ✅ **`tools/shared.js` 的 `short()` 接入**——Wave 3 完成，显式转发 `max = 40`。
- ✅ **`isUnreachable` / `UNREACHABLE_CODES` 提到共享叶子**——Wave 3 新建 `src/unreachable.js`。
- ✅ **阶段 7 模块级状态 reify**——Wave 3 完成 3 处（`config` 的 `warnedDeprecated`、`handoff` 的 `sink`、`ledger/tasks` 的 `transitionObserver`）；`dispatch.js` 的 `slugify` 计数器在 Wave 2 按 B6 改成按实例；`write/hold.js` 的 `holds` Map 与 `logSink` 在 **Wave 5** 改为工厂 + 默认实例（详见 §26）。至此 `src/` 下不再有进程级可变的业务状态。
- ✅ **「一行两个状态字面量」冲突**——保持分行列出，`test/state/status-facts.test.js` 静态断言全绿。

## 18. Wave 3 执行结果（2026-12-06）

额度中断后重派，两个 shard 完成。**全量 1780 通过 / 0 失败 / 4 跳过**（Linux 原生 `node_modules`）。

| Shard | 完成内容 |
| --- | --- |
| **Y1 写域与外发** | **A9** 新增 `withWriteHold`（`write/hold.js:122-161`）+ `HOLD_HEARTBEAT_MS`，三处 acquire+心跳+幂等 release 收成一处；三处**并非完全相同**，差异只在 release 失败路径（工具层记 `*.hold-release-failed`，面板/auto-resume 静默）→ 用 `onReleaseError` 参数化。**A8b** 把 `sessionIdOf` / `releaseTaskSession` 提到 `src/delivered.js:23-46`（null/空串提前 return + 自带 try/catch），`queue` / `reconcile` / `panel-actions` / `settlement` / `tools` 全部改用它；`panel-actions.js:402-404` 保留 `ui.stop.release.failed` 与 `STOP_RELEASE_FAILED`。**A8c** 新建 `src/unreachable.js`（零 `src/` 内 import，保持无环）导出 `UNREACHABLE_CODES` / `isUnreachable`，工具层与面板共用。**A8a** `wiring/lifecycle.js:62,87` 改为委托 `releaseTaskSession` |
| **Y2 模块状态 reify** | **`config.js`** 删掉模块级 `warnedDeprecated`，改 `createConfigState()` → `{ warnedDeprecatedKeys }`，`loadConfig(raw, { onWarn, state })` 注入；删掉仅测试用的 `resetDeprecatedKeyWarnings()`。**`handoff.js`** 模块级 `let sink` 改 `createHandoffContext(initialSink)` 闭包态，同时保留 `setHandoffSink` / `emitHandoffDelivered` / `emitHandoffConfirmed` 的默认上下文（生产调用点零改动），上下文之间互相隔离。**`ledger/tasks.js`** 模块级 `transitionObserver` 改 `WeakMap<db, observer>` 按台账绑定，`setTransitionObserver(observer, { db })`；`wiring/handoff.js` 改为按 db 绑 |

### 测试改动（Y2，按 AGENTS.md 逐条核对）

| 文件 | 改动 | 性质 |
| --- | --- | --- |
| `test/config/config-deprecated.test.js` | 删 7 处 `resetDeprecatedKeyWarnings()` 及其 import；改共享 `createConfigState`；**新增**「独立实例互不可见」断言 | 实现锁移除，行为覆盖**增强** |
| `test/plugin/index.test.js` | 删 1 处 `resetDeprecatedKeyWarnings()` 及 import | 纯实现锁 |
| `test/settlement/handoff.test.js` | **新增**上下文隔离场景 | 行为覆盖**增强** |
| `test/ledger/ledger.test.js` | **新增**按台账 observer 隔离与解绑场景 | 行为覆盖**增强** |

没有任何行为断言被削弱、没有任何用例被 skip。

### Wave 3 的潜在发现

- **`src/ledger/tasks.js` `transition` 的 observer 载荷用 UPDATE **前**的行**取 `sessionId: task.session_id ?? null`，而 observer 在 UPDATE 之后才触发。通过 patch 写入 `session_id` 的迁移（如 `pending → running` 带 `{ sessionId }`）会对外报旧值/null，与「订阅者读迁移后行」的注释矛盾。handoff 事件本身不受影响（它自己 `getTask` 重读）。**（Wave 4 已修：UPDATE 后重读行并返回它）**
- `panel-actions.js` 的 B1 分支用迁移前的 `task` 快照释放会话而非 `latest`——语义未变。（Y1 报告，未修）
- `withWriteHold` 的心跳在「已 acquire 但还没把 release 交给 finally」的窗口里若抛错会一直续命；当前三个调用点都不会（中间的记账都在 try/catch 内）。（Y1 报告，未修）

## 19. 最终验证（2026-12-06，含 Wave 3）

| 闸门 | 结果 |
| --- | --- |
| **全量测试（Linux 原生依赖）** | **1780 pass / 0 fail / 4 skip** |
| 全量测试（Windows junction 依赖） | 1776 pass / 4 fail / 4 skip——4 条是 schemastery 解析环境问题，已在原生依赖下证明全绿 |
| `check-docs` | 通过，1807 / 1830 行，配置 28 键、工具 14 个 |
| `check-version` | 通过，0.53.1 |
| `check-client-size` | 通过，226,519 B / 233,472 B（余 6,953 B） |
| 客户端体积 vs HEAD | 228,007 B → 226,519 B，**净减 1,488 B** |

4 处跳过全是环境门：Windows 专有 `pnpm.CMD` / ComSpec 语义 2 条、盘符相关 2 条。

### 仍需在 Windows 上收尾

1. **重建 `dist/`**：仓库里现在是 Linux 构建的产物，发布前在 PowerShell 跑 `pnpm run build`。
2. **删掉仓库根的空目录 `C:/`**（测试的 Windows 路径用例在 Linux 上跑出来的；沙箱无权删）。
3. **`git worktree prune`**：清掉基线对比留下的 `.git/worktrees/base` 元数据。
4. **在 Windows 上再跑一次 `pnpm test`** 作最终确认。

## 20. 本轮全部行为变更清单（用户已授权）

1. 面板 followup 失败语义对齐工具层（含 `orphaned` + 释放会话）——**修掉用户可见缺陷**。
2. `waiting_auth` 上 followup 失败：保持状态 → 落 `failed` + 释放会话（镜像副作用，无既有测试覆盖）。
3. 配置越界改为钳制：`memoryLimit` / `snapshotRetentionDays` / `maxQueue` 的 `0`、负数、(0,1) 钳到下界 1；`maxQueue` 新增上界 10000。
4. 客户端徽章色调：`waiting_dep` muted → warn、`missing` muted → bad。
5. 非字符串假值的状态 label 统一回退 `'未知'`。
6. 会话释放：无 session 的任务不再以 `null` 调用释放（原先对真实 dispatcher 是 no-op，对 spy 可观测）。
7. 废弃键告警、handoff sink、transition observer 改为**按实例**隔离，不再进程级共享。

## 22. Wave 4 执行结果（2026-12-07）

三路并行，**全量 1783 通过 / 0 失败 / 4 跳过**（Linux 原生依赖）。

### 修掉的两个真实缺陷

| 位置 | 问题 | 修法 |
| --- | --- | --- |
| `src/ledger/tasks.js` `transition` | observer 载荷用 UPDATE **前**的行取 `sessionId`，而 observer 在 UPDATE 之后触发。通过 patch 写入 `session_id` 的迁移（`pending → running` 带 `{ sessionId }`）会对外报 `null` | UPDATE 后 `const updated = getTask(db, id)`，载荷用 `updated?.session_id ?? null`，并直接返回 `updated`（省掉原来重复的一次读）。`from` 仍用迁移前状态，这是对的 |
| `src/action-errors.js` + `src/panel-actions.js` | `MESSAGE_UNREACHABLE` 没有 panel 渲染器，面板只能返回 `MESSAGE_DELIVERY_FAILED` | 补 panel 渲染器（http 502，与 `MESSAGE_DELIVERY_FAILED` 同档），面板 unreachable 分支改返回 `MESSAGE_UNREACHABLE`，两端同码 |

两条都先补红用例：observer 用例断言收到新 `session_id`（修前 `null !== 'c-new'`）；panel 用例断言 `result.code === 'MESSAGE_UNREACHABLE'`（修前是 `MESSAGE_DELIVERY_FAILED`）。

### 死导出清理

扫了 218 个文件、1,533 个导出绑定（单次索引，非逐符号 grep）：

- **删除**：`planInPhase`（`src/plan-mode.js`，零引用，已被 `planPhaseMode` 取代）、`LAYER_L2_HINTS` / `LAYER_W1_HINTS`（`src/prompt-layers.js`，旧名兼容别名，零引用）、`guard.js` 里 `normalizeScope` 的多余再导出（叶子 `write/paths.js` 仍然导出）。
- **de-export 153 个**内部专用导出（49 个文件）：只删 `export` 关键字，函数体保留。例：`MAX_ARGV_ITEMS`、`TAIL_BYTES`、`DEFAULT_WRITE_HOLD_TTL_MS`、`shortId`、13 个 `check-docs.mjs` 辅助函数。
- **保留**：`src/copy.js` 与 `src/handoff.js` 的导出（明确不动）；215 个被 `test/` 或 `docs/` 引用的（本仓库把 docs 里的活引用也算引用）；68 个位于自述为「对外导出面」的门面文件里的显式再导出（`views.js` / `workbench.js` / `memory.js` / `main-context.js` 等）。
- 确认三个新模块都有引用者：`write/paths.js` ← `guard.js`/`hold.js`；`unreachable.js` ← `task-message.js`/`panel-actions.js`；`scripts/lib.mjs` ← 6 个脚本。

### 小项

- `test/tools/model-routes.test.js:5` 注释 13 → **14**（与 `:181` 断言一致）。
- `docs/TOOLS.md:24` 「3 个」→ **4 个**（表格实际 4 行）。
- `scripts/verify-plan-scratch.mjs` 的尾部 `/` 剥离改为 `/[\\/]$/`，Windows 上也正确。
- **`MAX_OUTPUT_BYTES` 现在真的按字节算**：原先作用在字符串长度（UTF-16 码元）上，中文会被少算到 1/3。改为保留末尾 N 个 UTF-8 字节、按码点回退截断（不切代理对），`truncated` 也用 `Buffer.byteLength` 判定。新增用例：10 个汉字（30 字节）/ 预算 12 → 4 字；两个 emoji（8 字节）/ 预算 6 → 一个 emoji 且无孤立代理项。

### 清理

- **`.pnpm-store/`（31MB / 375 文件）沙箱无权删除**（文件属主不是沙箱用户）。已加进 `.gitignore`，不再污染 `git status`；实际删除请在 Windows 上执行 `Remove-Item -Recurse -Force .pnpm-store`。
- 仓库根的空目录 `C:/`、`.git/worktrees/base` 元数据同样只能 Windows 侧清。

## 23. 最终状态（2026-12-07）

| 闸门 | 结果 |
| --- | --- |
| **全量测试（Linux 原生依赖）** | **1783 pass / 0 fail / 4 skip** |
| 全量测试（Windows junction 依赖） | 1779 pass / 4 fail（schemastery 环境）/ 4 skip |
| `check-docs` | 通过，1807 / 1830 行，配置 28 键、工具 14 个 |
| `check-version` | 通过，0.53.1 |
| `check-client-size` | 通过，226,519 B / 233,472 B（余 6,953 B） |

4 处跳过全是环境门（Windows `pnpm.CMD`/ComSpec 2 条、盘符 2 条）。

## 24. 需要你拍板的事（已全部有结论）
1. **B1（面板 followup 失败）的语义**：面板缺两件事——`isUnreachable` → `orphaned` + 释放会话，以及不可转 `waiting_user` 时的 `failed` + 释放兜底。要不要跟工具层对齐？**我的建议是对齐**：现在的行为会让子会话已消失的任务停在 `waiting_user`（`releases:false`），可写根与平台 goal 不释放，而工具层同样的失败会正确落到 `orphaned`（`releases:true`）。对齐后需要一条红用例（面板 followup 到已删除子会话 → 断言状态为 `orphaned` 且会话已释放）。
2. **阶段 7（状态 reify）做不做**：做就必须允许改测试，与本轮「零改动」判据冲突。
3. ~~`locale/` 是否可删~~ **已核实：不可删，此项作废。** `test/config/config.test.js:532-544`
   守着它（断言 `exports['./locale/*.json']`、`files.includes('locale/*.json')`，并实际读
   `zh.json` / `en.json`），它是插件展示元数据契约，由宿主平台消费。删掉会红测试。
4. ~~客户端 DAG 视图能否删~~ **已核实：不能删，此项作废。** `check-client-size.mjs` 头部那些「未发布」标注是**当时**的预算变更记录，不是视图现状：`package.json:3` 版本已是 `0.53.1`（越过 0.52.0），且 `GraphView` 真实接线在 `client/src/workbench/group-page.js:145`，`workbench.js:15` 也导出了它。关系图是**在用的线上视图**。那 260 行布局代码只能按 §5 拆域，不能删——删了等于砍功能。

## 25. B 项现状总表（截至 Wave 4）

| # | 状态 | 说明 |
| --- | --- | --- |
| B1 面板 followup 失败不对齐工具层 | ✅ 已修（Wave 2） | 补 `orphaned` + 释放会话 + `failed` 兜底 |
| B2 `sameDir` 无条件小写 | ✅ 已修（Wave 2） | 改 win32-only 小写 |
| B3 `slice` 在去重之后 | ✅ 已修（Wave 2） | slice 提前 |
| B4 resume 缺 `delivery_failed` 行 | ✅ 已修（Wave 2） | 补 `addMessage` |
| B5 resume post-send 在 try/catch 外 | ✅ 已修（Wave 2） | 包进 try/catch |
| B6 `slugify` 进程级计数器 | ✅ 已修（Wave 2） | `createSlugify()` 按实例 |
| B7 `?? hit.code` 死分支 | ⬜ 未修 | 无害，纯清理项 |
| B8 `ADVANCE_STATUSES` 含非法状态 | ❌ **判断有误，撤回** | `blocked`/`needs_auth` 是 task_report 状态域，有测试覆盖，不是死分支 |
| B9 `plan-save.js` 死 import | ✅ 已修（Wave 2） | 删除 |
| B10 `driveOf` 盘根误判 | ✅ 已修（Wave 2） | 正则改 `/^([a-z]:)(?:[\\/]\|$)/i` |
| B11 `normalizePath` 的 catch 是死的 | ⬜ 不改 | 实测 `resolve()` 对空串与空字节都不抛，确实是死分支；但属**防御性代码**，删了没有任何收益，保留 |
| B12 `selectTaskChips` 比较器返回 NaN | ✅ 已修（Wave 2） | 统一到 `byLastEventAtDesc` |
| B13 裸方括号查 `STATUS_LABEL` | ✅ 已修（Wave 2） | 全部改 `Object.hasOwn` |
| B14 工作台徽章缺 `title` | ✅ 已修（Wave 2） | 补上 |
| B15 只有 `readSnapshot` 接受 `signal` | ⬜ 不改 | 不是缺陷：其余读端点没有需要中止的长查询 |
| B16 `maxQueue` 无上界 | ✅ 已修（Wave 2） | 上界 10000（与 `config-fields.js:70` 声明一致） |
| B17 上游 `delivered` 时下游卡 `waiting_dep` | ⬜ 不改 | **刻意保守**：`delivered` 只是「已交付待确认」，确认前可能被驳回重做，下游此时启动会基于可能被推翻的产物。等确认或超时是正确的 |
| B18 `MAX_OUTPUT_BYTES` 按字符算 | ✅ 已修（Wave 4） | 改按 UTF-8 字节 + 码点回退截断 |
| B19 `model-routes.test.js` 注释 13 vs 14 | ✅ 已修（Wave 4） | 改正 |
| B20 `TOOLS.md` 子任务 3 vs 4 行 | ✅ 已修（Wave 4） | 改正 |
| B21 `verify-plan-scratch` 只剥 `/` | ✅ 已修（Wave 4） | 改 `/[\\/]$/` |
| 迁移观察者报 UPDATE 前的行 | ✅ 已修（Wave 4） | UPDATE 后重读并返回 |
| `MESSAGE_UNREACHABLE` 无面板渲染器 | ✅ 已修（Wave 4） | 补渲染器，两端同码 |

**仍开放但已判定不改的**：B7（无害清理）、B11（防御性代码）、B15（非缺陷）、B17（刻意保守）。
这四项都不是「能力缺失」，是设计取舍或零收益清理。

## 26. Wave 5：最后一处进程级状态（2026-12-07）

`write/hold.js` 的 `holds` Map 与 `logSink` 是全仓最后一处模块级可变状态。按 `handoff.js` 已验证的
「工厂 + 默认实例」模式改造：

- 新增 `createWriteHolds()`，实例内自带 `holds` / `logSink` / `log` / `liveHolds`，暴露
  `acquire` / `release` / `touch` / `withHold` / `activeHolds` / `owners` / `isHeld` / `count` / `reset` / `setLogger`。
- 模块级保留一个默认实例，**全部既有导出名**（`acquireWriteHold`、`releaseWriteHold`、`touchWriteHold`、
  `withWriteHold`、`activeWriteHolds`、`writeHoldOwners`、`isWriteHeld`、`writeHoldCount`、`__resetHolds`、
  `setWriteHoldLogger`、`HOLD_HEARTBEAT_MS`、`heldTaskView`）改为委托，**消费方一行未改**。
- 纯函数（`normalizeScopes` / `widestPath` / `viewOf` / `componentsOf` / `driveOf` / `publicView` /
  `heldTaskView`）留在模块作用域——它们只吃数据、不碰状态。
- 新增 3 条用例：实例间互相隔离且不影响默认实例、`setLogger` 不串实例、`decideCreate` 只认默认实例。

### 顺带修掉：匿名 token 的 hold 会被 TTL 掉

`withHold` 原先用调用方传入的 `ownerToken` 去 `touch`。不传 token 时 `acquire` 会生成一个匿名 token，
而心跳仍拿 `undefined` 去续期 → **这条 hold 到 TTL 就失效**，投递窗口后半段实际没有占位。
改为用 `acquire` 返回的实际 token 续期。已用反证确认：把修复退回原样，新用例立刻变红。

### Wave 5 验证

| 闸门 | 结果 |
| --- | --- |
| **全量测试（Linux 原生依赖）** | **1787 pass / 0 fail / 4 skip** |
| `check-docs` | 通过，1807 / 1830 行，28 键、14 工具 |
| `check-version` | 通过，0.53.1 |
| `check-client-size` | 通过，226,519 B / 233,472 B |

至此 `config` / `handoff` / `ledger/tasks` / `dispatch` / `write/hold` 五处模块级可变状态全部
改为实例态或按实例绑定；`src/` 下不再有进程级可变的业务状态。

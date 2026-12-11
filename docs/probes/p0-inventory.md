# P0 盘点：测试锁、随包面与工作树

- 日期：2026-12-11
- 基线：`cd736e1`（`main`），未提交工作树
- 用途：给 P3/P5 的测试减量与随包面收窄提供**文件:行**清单；本文件只盘点，不执行删除。
- 数据来源：`rg`/Node 脚本直接扫描 + `git worktree list` + `git status`；口径与 `scripts/check-metrics.ts` 一致。

## 1. 测试读文件

`test/**/*.test.ts` 共 **43 个文件 / 168 处** `readFileSync` / `readFile`；另 `test/helpers.ts` 有 **9 处**（多数源码断言都经它）。绝大多数是读临时产物或 fixture；需要关注的是「读源码/文档再断言文本」的那部分。

| 文件 | 次数 | 行 |
|---|---:|---|
| `test/acceptance/acceptance.test.ts` | 2 | 4,506 |
| `test/architecture/contracts.test.ts` | 2 | 5,12 |
| `test/artifact/artifact-delivery.test.ts` | 3 | 3,80,128 |
| `test/artifact/artifact-protection.test.ts` | 2 | 10,48 |
| `test/artifact/artifact-stage.test.ts` | 5 | 4,64,92,178,242 |
| `test/artifact/artifact-store.test.ts` | 2 | 3,32 |
| `test/client/client-build.test.ts` | 6 | 4,17,18,68,70,89 |
| `test/client/client-config-form.test.ts` | 4 | 3,14,269,288 |
| `test/client/client-packs.test.ts` | 3 | 3,46,63 |
| `test/client/client-ui-fixes.test.ts` | 2 | 12,20 |
| `test/client/client.test.ts` | 4 | 3,12,19,21 |
| `test/config/config.test.ts` | 14 | 3,250,302,318,352,367,396,447,464,504,536,539,545,556 |
| `test/helpers.ts`（非 `.test.ts`，但所有源码断言都经它） | 9 | 2,103,139,144,158,164,170,175,186 |
| `test/memory/memory-lifecycle.test.ts` | 2 | 6,538 |
| `test/memory/memory.test.ts` | 3 | 3,256,279 |
| `test/notify/child-tool-failure.test.ts` | 1 | 37 |
| `test/ops/log.test.ts` | 2 | 3,15 |
| `test/pack/pack-preset.test.ts` | 3 | 3,83,89 |
| `test/pack/pack-service.test.ts` | 2 | 3,507 |
| `test/pack/pack-store.test.ts` | 2 | 3,71 |
| `test/pack/pack-wenyan.test.ts` | 2 | 3,185 |
| `test/plan/plan-doc-name.test.ts` | 4 | 8,99,100,120 |
| `test/plan/plan-save.test.ts` | 8 | 7,121,156,160,262,264,307,310 |
| `test/platform/cordis-patch-yaml.test.ts` | 3 | 13,116,125 |
| `test/platform/engines-compat.test.ts` | 1 | 16（`readFile`） |
| `test/platform/host-capabilities.test.ts` | 2 | 270,284（`readFile`） |
| `test/platform/preset-tools.test.ts` | 2 | 3,230 |
| `test/platform/version-consistency.test.ts` | 1 | 8（`readFile`） |
| `test/plugin/index.test.ts` | 8 | 3,504,1629,1953,2087,2373,2469,2564 |
| `test/prompt/copy-consistency.test.ts` | 13 | 8,36,219,220,283,310,358,367,372,400,401,488,511 |
| `test/prompt/parallel-policy.test.ts` | 10 | 13,38,136,152,175,257,258,266,267,268 |
| `test/prompt/prompt-layers.test.ts` | 6 | 10,102,251,357,361,366 |
| `test/prompt/task-chain-policy.test.ts` | 7 | 13,54,202,237,238,246,247 |
| `test/scenarios/exit-gateway.test.ts` | 2 | 11,243 |
| `test/settlement/handoff.test.ts` | 2 | 7,57 |
| `test/settlement/settlement.test.ts` | 1 | 3 |
| `test/state/status-facts.test.ts` | 3 | 12,165,180 |
| `test/tools/model-routes.test.ts` | 2 | 8,218 |
| `test/tools/tool-migrations.test.ts` | 3 | 9,64,65 |
| `test/tools/tools.test.ts` | 4 | 3,1662,1700,2019 |
| `test/worktree/worktree-request.test.ts` | 2 | 5,354 |
| `test/worktree/worktree.test.ts` | 10 | 5,255,259,270,275,284,290,316,348,385 |
| `test/write/write-gate.test.ts` | 2 | 10,26 |
| `test/write/write-guard.test.ts` | 6 | 8,944,959,973,977,979 |

## 2. 实现锁候选（P5 减量目标）

分类用于 P5 决策：**contract** 保留（锁对外接口），**lock** 是改结构就红的实现断言，**mixed** 需要拆分。

| 文件:行 | 断言 | 分类 | 处置建议 |
|---|---|---|---|
| `test/client/client-build.test.ts:59` | `pkg.scripts.pretest` 全字符串逐字相等 | lock | P5 改成「包含各门禁命令」的断言，避免每次接线都改测试 |
| `test/client/client-build.test.ts:70-74,85-86` | vite 配置源码正则、`.gitignore` 正则 | contract | 保留：构建产物的对外约束 |
| `test/client/client-packs.test.ts:34-63` | `clientModuleSource('capability-packs')` 逐段包含端点名/JSX 属性 | lock | P5 优先转行为断言；保留「不直接 `fetch`」一条 |
| `test/client/client-ui-fixes.test.ts:20-75` | CSS 规则块文本 + 产物标记 | mixed | 保留产物标记；CSS 规则文本可转快照/视觉断言 |
| `test/client/client.test.ts:601,976,1080,1114,1163,2920` | 源码全文 `includes` / `match` 计数 / class/token 扫描 | lock | P5 分批转行为断言；产物 `artifact` 断言保留 |
| `test/config/config.test.ts:250-556` | 解析 `cordis.patch.yml` 后断言行/工具/插件 | contract | 保留：预设装配契约 |
| `test/prompt/copy-consistency.test.ts:36,219-511` | 读 SKILL.md 与源码，逐句断言文案 | mixed | 同值/同源断言保留；逐句 prose 断言按 AGENTS.md 不再新增，P5 评估 |
| `test/prompt/parallel-policy.test.ts:38-268` | 读 `skills/orch-parallel/SKILL.md` 后逐句 `match` | mixed | 同上 |
| `test/prompt/task-chain-policy.test.ts:54-247` | 读 `skills/orch-task-chain/SKILL.md` 后逐句 `match` | mixed | 同上 |
| `test/prompt/prompt-layers.test.ts:102-366` | 读 `skills/**/SKILL.md` / 源码，归层断言 | mixed | 归层 `layerViolations` 保留；逐句文本 P5 评估 |
| `test/tools/tool-migrations.test.ts:64-65` | 读 `CHANGELOG.md` / `README.md` 锁迁移口径 | contract | 保留 |
| `test/helpers.ts:139` | 注释仍写 `client/src/xxx` 的旧脚本后缀 | stale-comment | P5 顺手改 `.ts` |
| `test/helpers.ts:164` | `serverSource()` 仍接受旧脚本扩展名 | stale-code | P5 收窄为 `['.ts']` |
| `test/prompt/task-chain-policy.test.ts:7` | 注释写 `src/deps` 的旧脚本后缀 | stale-comment | P5 改 `src/deps.ts` |

## 3. 路径断言

真实文件系统（需要保留/复核）：

| 文件:行 | 断言 |
|---|---|
| `test/architecture/contracts.test.ts:12` | 读 `test/architecture/contract-baseline.json` |
| `test/pack/pack-preset.test.ts:23,89` | `join(ROOT,'packs/wechat-mp-article')`、`join(ROOT,'cordis.patch.yml')` |
| `test/config/config-schema.test.ts:146` | `join(process.cwd(),'schema-anchors-fixture')` |
| `test/worktree/worktree.test.ts:342` | 真 git `check-ignore .agents/worktrees/t-1/README.md` |

仅作为 fixture 字符串（不是当前工作树断言，P5 可安全改名/内联）：

- `test/client/client.test.ts:1816,1848`、`test/task/resources.test.ts:25`、`test/worktree/worktree-request.test.ts:116,119,254`、`test/worktree/worktree.test.ts:396-432,660-693,1181`、`test/write/write-guard.test.ts:165-303`。

## 4. skip / TODO

- **0** 个无条件 `test.skip` / `.only` / `TODO` / `FIXME`。
- **30** 处 `t.skip(...)`，全部按能力/平台条件短路，不是静默丢用例：
  - Windows 专有：`acceptance.test.ts` 8 处、`write-hold.test.ts` 2 处、`main-session.test.ts:867` 1 处。
  - 符号链接/junction 能力：`artifact-*.test.ts` 6 处、`read-workspace.test.ts` 2 处、`notify.test.ts` 2 处。
  - 管道/spawn 能力：`acceptance.test.ts` 以外的 `client-build`、`config-schema`、`temp-cleanup`、`tools` 共 6 处。
  - 权限降级：`worktree.test.ts:355` 1 处。
- P5 复核：CI 上这些条件是否真的覆盖了对应分支；不能把「本机跳过」当成「行为已验证」。

## 5. JSON.parse

`test/architecture/metrics-baseline.json` 记录 **22** 个站点：validated 9、checked-cast 7、best-effort 3、**unvalidated 3**。未校验站点：

| 文件:行 | 现状 | P3 处置 |
|---|---|---|
| `src/artifact/stage.ts:249` | 自写阶段快照，cast 后直接注册 | 加 zod/形状守卫 |
| `src/ledger/tasks.ts:361` | `brief_json` 直接作为 `Task.brief` | 加 brief schema 校验，坏数据降级 |
| `src/workspace/scan.ts:222` | 自写 setting 直接 cast 为 `WorkspaceIndexSnapshot` | 加 schema 或版本化迁移 |

## 6. 随包脚本

`package.json.files` 含 `scripts/`，当前 **13** 个脚本全部随包：

```text
scripts/check-client-size.ts   scripts/check-contracts.ts   scripts/check-docrefs.ts
scripts/check-docs.ts          scripts/check-metrics.ts     scripts/check-version.ts
scripts/lib.ts                 scripts/mirror-sync.ts       scripts/package-map.ts
scripts/release-assets.ts      scripts/verify-access-full.ts scripts/verify-plan-scratch.ts
scripts/workspace-index.ts
```

其中 `check-metrics` / `check-contracts` / `check-docrefs` / `package-map` / `mirror-sync` 是维护者门禁，不是运行时依赖。P5 可评估把 `files` 从整目录收窄到运行时脚本清单；收窄前需确认 `prepack`/用户安装路径不依赖被移出的脚本。

## 7. `src/.omc`

- 盘点时存在：`src/.omc/state/sessions/aa811a94-5195-4044-b8d6-79d386aaa517/pre-tool-advisory-throttle.json`（342 B，未跟踪）。
- `files` 含 `src/`，该目录会被打进发布包；这是 OMC 运行时状态误落进源码树的典型形态。
- 处置：**用户确认后已删除整个 `src/.omc/`**（2026-12-11）；运行时状态保留在仓库根 `.omc/`（已忽略）。

## 8. Git worktrees

`git worktree list` 共 **16** 项（主工作树 + 15 个 linked）：

| 路径 | 分支 / 状态 |
|---|---|
| `C:/Users/72489/Documents/dsh-orchestrator` | `main`（主工作树） |
| `/tmp/base` | detached，**locked: initializing** |
| `C:/Users/72489/.codex/worktrees/ed30/dsh-orchestrator` | `codex/memory` |
| `C:/Users/72489/.codex/worktrees/refactor-convergence/dsh-orchestrator` | `codex/refactor-convergence` |
| `C:/Users/72489/.codex/worktrees/state-convergence/dsh-orchestrator` | `codex/state-convergence` |
| `C:/Users/72489/.codex/worktrees/watchdog-owner-routing/dsh-orchestrator` | `codex/watchdog-owner-routing` |
| `.agents/worktrees/reapply-int` | `refactor/reapply-integration` |
| `.agents/worktrees/t-3a492d0b` | `chore/release-0-53-0` |
| `.agents/worktrees/t-4a89263b` | `refactor/adt-batch1-pack` |
| `.agents/worktrees/t-5376c9c7` | `docs/orch-task-chain-plan-rule` |
| `.agents/worktrees/t-60311816` | `feat/plan-concise-rule` |
| `.agents/worktrees/t-8b8aacf3` | `refactor/adt-batch2-worktree` |
| `.agents/worktrees/t-952cd0a3` | `fix/preset-count-expectation` |
| `.agents/worktrees/t-d6197109` | `refactor/queue-label-counts` |
| `.agents/worktrees/t-e390d053` | `refactor/artifact-closeout` |
| `.agents/worktrees/t-fc47c221` | `test/artifact-closeout-review` |

- `/tmp/base` 带 `locked` 标记；清理前先确认不是正在初始化的基线。
- 其余 worktree 的改动/分支可能仍有用；**不在 P0 删除**，等用户确认后按分支逐项归档或 `git worktree remove`。
- P1 前要保证新 workspace 结构不被这些旧 worktree 的脚本文件干扰；当前冻结在 `cd736e1` 已避开 origin/main 的删除冲突。

# 测试、门禁与真机探针

维护者入口。用户文档看 [README](../README.md)，架构看 [ARCHITECTURE](ARCHITECTURE.md)。

## 1. 怎么跑

| 命令 | 作用 | 判据 |
|---|---|---|
| `pnpm test` | `pretest`：typecheck → metrics → boundaries → build → contracts → docs → docrefs，然后 `node --test "test/**/*.test.ts"` | 0 fail，无挂起 |
| `pnpm run typecheck` | `tsconfig.json` / `tsconfig.test.json` / `tsconfig.scripts.json` | exit 0 |
| `pnpm run check:metrics` | 死导出、`JSON.parse` 分类、断言数量下限（文档行数只统计不设限） | 与 `test/architecture/metrics-baseline.json` 一致 |
| `pnpm run check:boundaries` | `src` / 根 / 脚本 / 测试的 import 边界 | exit 0 |
| `pnpm run check:contracts` | 包导出、`files`、插件入口、cordis 挂载、随包技能 | 与 `contract-baseline.json` 一致 |
| `pnpm run check:docs` | 文档总行数 ≤ 1,200、README 首屏四要素、内链可达 | exit 0 |
| `pnpm run check:docrefs` | 文档里引用的代码符号仍存在 | exit 0 |
| `pnpm run check:version` | `package.json` / README 版本点位 / CHANGELOG 首条 | exit 0 |
| `pnpm run probe` | 真机加载桌面包，跑完整 E2E | 自报 PASS |
| `pnpm run prepublishOnly` | typecheck + test + version + docs | exit 0 |

`pnpm install` 必须先跑；`node_modules/` 不入库。Windows 上 `workspace-write` 会拒绝 tsgo 命名管道与管道 stdio；`pnpm test` 需在 `danger-full-access` 或本地终端运行，`Access is denied` / `EPERM` 是环境阻塞，不是测试失败。

## 2. 测试布局

```text
test/kernel/        state / guards / observer / prompt / index
test/architecture/  contracts / package-graph / package-map / 基线 JSON
test/platform/      cordis 补丁、preset-tools、版本口径、探针短语、镜像
test/release/       tarball 冒烟（打包后加载入口）
```

约定：

- `node:test` + `assert/strict`，一条用例一个场景；行为断言优先，不锁源码文本或内部函数名。
- 不写内容断言去锁 SKILL.md / persona / 系统提示词；注册与目录存在用结构断言。
- 新增或修改行为先补一条会红的用例，再改实现。
- 用例不读写真实 `~`；状态类用例用 `test/helpers.ts` 的 `tempDir`。
- 不加 `test.skip` / `test.only` / TODO 占位；无法验证的路径要么实现，要么在报告里标为未验证。

## 3. 门禁语义

| 门禁 | 防的是什么 |
|---|---|
| `check:boundaries` | 内核反向依赖脚本/测试、根模块 import `src` 之外的东西 |
| `check:metrics` | 死导出回流、绕过 zod 的裸 `JSON.parse`、断言数量下降 |
| `check:contracts` | 导出键、`files` 必备资产、插件入口形状、cordis 挂载与技能目录漂移 |
| `check:docs` | 文档重新膨胀、README 首屏丢失「装什么/怎么跑」、相对链接 404 |
| `check:docrefs` | 文档引用了已删除的文件或符号 |
| `check:version` | README 与 CHANGELOG 落后于 `package.json` |

基线更新必须显式执行：`node scripts/check-contracts.ts --update`、`node scripts/check-metrics.ts --update`。更新前先确认变化是设计变更而不是回归。

## 4. 真机 E2E（`pnpm run probe`）

`scripts/probe-dsh-bundle.mjs` 在本机 DSH Desktop 上执行：

1. 加载安装包，确认插件与四个预设注册；
2. 开两个 `orch-executor` 会话，各建一个 worktree，写入产物与测试文件；
3. 在 `main` 上直接写入，确认被 guard 拒绝；
4. 开 `orch-verifier` 会话，在两个 worktree 上跑 `node --test`；
5. 协调者 `orch_mode complete` 必须因新鲜证据通过，然后 `cancel`；
6. 清理临时会话与 worktree。

输出 `checks.kernel` / `checks.guards` / `checks.e2e`，任一失败退出码非 0。探针依赖桌面安装包与当前宿主版本；升级 DSH 后先跑它，再动单元测试。

## 5. 发布包冒烟

`pnpm pack` 后用 `test/release/tarball-smoke.test.ts` 的同一口径检查：

- `files` 含 `lib/`、`skills/`、`cordis.patch.yml`、locale、icon、README、CHANGELOG 与七篇 docs；
- `main` 指向 `lib/src/index.js`，六个导出目标都存在；
- 包内没有 `packages/`、`client/`、`dist/`、`packs/`；
- 技能按 `group/skill` 出现在包内。

`prepublishOnly` 全绿后再打 tag。

# 贡献与发布

面向改这个仓库的人。用户文档看 [README](../README.md)，设计看 [ARCHITECTURE](ARCHITECTURE.md)，边界看 [LIMITATIONS](LIMITATIONS.md)。

## 环境

- Node `>= 22.18`（原生 type stripping 直接跑 `.ts`），pnpm 版本由 `packageManager` 固定。
- 运行时依赖只有 `zod`；devDependencies 只有 `@types/node` 与 `typescript`。
- 全部 TypeScript 使用 LF；`lib/` 是构建产物，不入库。

## 仓库结构

```text
src/index.ts      插件入口：配置、guard、状态卡、观察器、orch_mode
src/state.ts      状态 schema 与原子读写
src/guards.ts     角色 / 分支 / 写域 / 危险 Shell 判定
src/observer.ts   证据记录与失效
src/prompt.ts     每回合状态卡
preset-tools.ts   预设层工具遮挡（独立导出）
cordis.patch.yml  bundle、官方依赖插件、四个静态预设
skills/           coordinator 与 worker 两组随包技能
scripts/          门禁、版本口径、发布资产、真机探针
test/             kernel / architecture / platform / release
docs/             用户与维护者文档
```

## 本地开发

```bash
pnpm install
pnpm test                 # 全量门禁 + node --test
pnpm run typecheck        # 三份 tsconfig
pnpm run build:server     # src/** → lib/
```

只改文档时至少跑 `pnpm run check:docs` 与 `pnpm run check:docrefs`；改 `src/` 时跑 `pnpm test`。

安装到桌面做真机验证：

```powershell
dsh plugin --profile desktop add "link:C:/Users/72489/Documents/dsh-orchestrator"
```

`link:` 安装后，改代码需要 `pnpm run build:server`，然后**彻底退出 DSH 再启动**（刷新页面不会换服务端代码）。

## TypeScript 约定

- 严格模式 + `noUncheckedIndexedAccess`；`erasableSyntaxOnly` 与 `verbatimModuleSyntax` 开启，import 写 `.ts` 后缀。
- 对外输入一律过 zod；不要用 `as` 把未知值硬转成内部类型。
- 纯函数优先：判定、折叠、渲染与 IO 分开，测试直接断言纯函数。
- 失败路径返回可读中文，不把底层堆栈或内部列名抛给用户。
- 注释只解释「为什么」，不重复代码已表达的内容。

## 门禁

每个提交都要过：

| 门禁 | 命令 |
|---|---|
| 类型 | `pnpm run typecheck` |
| 测试 | `pnpm test`（含全部静态门禁） |
| 文档 | `pnpm run check:docs` / `check:docrefs` |
| 版本 | `pnpm run check:version` |
| 真机 | `pnpm run probe`（改 guard / 状态 / 预设后必跑） |

契约或度量基线只在确认是设计变更时更新：

```bash
node scripts/check-contracts.ts --update
node scripts/check-metrics.ts --update
```

## 改动边界

- `cordis.patch.yml` 的 group 只增不减地复用官方插件；新增共享服务时不要加 `isolate`。
- 新增预设行要同步 `preset-tools` 的 `deny` 与 `scripts/check-contracts.ts` 的工具提及清单。
- 状态 schema 变更必须兼容旧文件：新字段给默认值，不能直接让旧 `state.json` 解析失败。
- guard 是同步纯判定，不要在里面引入异步服务调用或网络 IO。
- 删除或重命名源码符号后跑 `check:docrefs`，同步文档引用。

## 发版

版本号唯一真源是 `package.json`，遵循 SemVer；`CHANGELOG.md` 首条必须与版本一致。

1. 更新 `CHANGELOG.md` 与 `package.json.version`；README 的「当前 `x.y.z`」与安装命令同步。
2. `pnpm run prepublishOnly` 全绿，`pnpm run probe` PASS。
3. 提交并打 tag，推送触发 release workflow：

   ```powershell
   git add package.json CHANGELOG.md README.md
   git commit -m "release: vX.Y.Z"
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main --follow-tags
   ```

4. 发布后核对 `npm view @wjj865-code/dsh-orchestrator dist-tags` 与 provenance，再等镜像同步（`pnpm run mirror:check`）。

不要在本机直接 `npm publish`；发布走 release workflow 的 `NPM_TOKEN` 与 provenance。

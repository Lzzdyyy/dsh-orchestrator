# AGENTS.md

本文件只约束「测试怎么写 / 怎么改」。怎么跑、门禁判据、已知 flaky 与真机矩阵的唯一入口是
[docs/testing.md](docs/testing.md)；这里只写重构期间最容易踩的那几条。

## 核心原则：测外部行为，不锁实现

- **断言可观察结果**：工具调用返回值、面板动作返回值、台账状态、队列/通知副作用、错误码与文案。
- **不断言实现细节**：源码文本（`readFileSync(...).includes(...)`、`fnBody(...)`、`source('x.js')`）、
  内部函数名、调用顺序、中间变量、模块怎么拆分、import 形态。
- **判据**：把模块拆开、给函数改名、把重复逻辑提成共享函数之后，测试应当**零改动通过**。
  需要改测试才能过重构 = 测试锁了实现，就该改测试。

## 场景化：一条用例一个场景

- 一条用例 = 一个用户场景（前置状态 → 一个动作 → 若干相关断言），不为每个内部函数单开用例。
- 同一场景下的多个相关断言合并到一条；重复覆盖同一行为的用例合并成一条场景用例。
- 断言用 `node:test` + `assert/strict`，台账类用例走临时 `DSH_HOME`（`test/helpers.js`）。

## 允许为重构改测试，但只能放宽实现锁

- **允许**：删掉/改写实现锁断言、把行为断言改写成场景断言、合并重复用例。
- **禁止**：为了绿而削弱对外部行为的覆盖——删行为断言、放宽错误码/字段名/事件名断言、把用例 `skip` 掉。
- 行为不许变：重构前后测试断言的外部结果必须一致。

## 源码文本断言怎么处置

- **优先转行为/场景断言**。先例：`test/write/write-gate.test.js` 的 S12 原本靠 `dispatch.includes('delivered = true')`
  这类文本断言（还假绿过），审计后删除，改由 `test/dispatch/dispatch.test.js` 的行为用例覆盖。
- **转不了的**（客户端 JSX 组件无法在 node 里执行）可以保留，但必须**扫描整个目录**
  （`client/src/**` 拼接后匹配）而不是钉死某个文件名，这样拆文件不会红。
- **属于契约的结构断言保留**：对外字段名、错误码、事件名、配置键集合、文档与代码同源
  （`test/prompt/copy-consistency.test.js`、`test/tools/tool-migrations.test.js`、`scripts/check-docs.mjs`）——
  它们锁的是接口，不是实现。
- **不要给技能/提示词正文新增内容断言**：SKILL.md、系统提示词、角色职责都是可读文本，用
  `readBundledSkill(...).content.includes(...)` 或正则锁某句话，改一个词就红，价值低且增加维护成本。
  它们的用途与分工写在 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（计划协议见「计划阶段（P8）」），
  口径冲突靠文档对照与评审发现。注册是否生效由 `BUNDLED_SKILL_NAMES`、预设清单等结构断言覆盖即可。

## 仍然必须守住的硬约束

- 新增/修改行为：**先补一条会红的用例**，再改实现。
- 未注入能力（`ctx.schedule`、`ctx.goals`、`sessionPersistence` 等）只测「缺失不崩 + 明确降级文案」，不模拟成功。
- 动 `client/src/**` 之后运行 `pnpm run check:client-size`（报告 `dist/client.js` 实际字节数；缺失、不可读或为空时失败）。
- 每个重构阶段结束跑全量 `pnpm test` 全绿（`pretest` = build + `check:client-size` + `check:docs`）。

## 反例（不要写）

- `assert.ok(source.includes('planRetry('))` —— 提取共享函数就红。
- 断言「A 在 B 之前被调用」「中间变量等于 X」 —— 只有实现知道这件事。
- 一个内部函数一条用例、断言其返回的内部结构 —— 拆模块就红。

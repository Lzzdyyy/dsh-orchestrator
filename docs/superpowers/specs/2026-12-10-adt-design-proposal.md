# 后端「可选字段 + 运行时检查」盘点与 ADT 设计提案

- 日期：2026-12-10
- 状态：提案（本文件不改变任何代码；所有类型名、文件位置均对应当前工作区）
- 范围：`src/**/*.ts`（161 个后端源文件）中的**结果/状态载体**
- 目标：把「字段在不在决定走哪条分支」的隐式变体，收窄为可穷尽检查的代数数据类型（ADT）

## 0. 结论摘要

1. 后端共有 **457 个类型声明含可选字段**。其中绝大多数是依赖注入 options、配置、SQLite 行与 JSON DTO，
   **不应该** ADT 化；真正属于「变体语义」的载体有 **44 个**（附录 A 全量列出）。
2. 这 44 个载体可归为 6 类：布尔信封、状态字符串、判别键 + 可选载荷、布尔标志组合、
   纯 presence 可选字段、补丁对象。共同病症是**非法状态可表示**：
   `ok: true` 同时带 `error`、`skipped: true` 同时带 `cwd`、`status: 'installed'` 却没 `record`。
3. 调用侧已有 **271 处**字面量判别比较与 **258 处**布尔标志/可选字段判定，说明这些隐式变体
   已经在承担分支职责，却没有类型层面的穷尽性保障。
4. 最高价值的 5 处改造：协调者结果（host-route / main-session）、worktree 四个操作结果、
   pack install 状态、memory 写入 outcome、task_create 的 worktree intent/decision。
5. 建议采用「**内部 ADT + 边界 DTO**」：模块内部用判别联合并 `switch` 穷尽；对面板/事件/磁盘 JSON
   保留现有线格式，用显式 `toWire()` 与 zod 解析隔离，避免破坏兼容性。
6. 迁移分三批，先模块内部、后跨面板契约；每批以「JSON 输出不变 + 全量测试绿 + 新增变体测试」为门禁。

## 1. 盘点方法与口径

### 1.1 扫描方法

- 用 TypeScript 语法结构扫描 `src/**/*.ts` 的 `interface` / 对象字面量 `type`，提取带 `?:` 的字段。
- 统计调用侧的运行时判定：字面量比较（`x === '...'`）、`=== undefined` / `!== undefined`、
  `Object.hasOwn` / `typeof`、布尔标志参与 `if` 的位置。
- 人工复核每一条候选，剔除「可选 = 有默认值 / 宿主可缺省」的注入与配置场景。

### 1.2 纳入与排除

| 纳入（本文讨论） | 排除（不建议 ADT 化） |
|---|---|
| 函数/操作的结果类型，字段有无改变调用方分支 | 依赖注入 `*Options` / `*Deps`（可选 = 用默认值或宿主缺省） |
| 状态载体：`status` / `kind` / `mode` / `action` / `outcome` + 旁路字段 | 配置对象（`ConfigShape`、`TaskCreateOptions`） |
| presence-only 字段：`error?` / `failure?` / `worktree?` / `interrupted?` | SQLite 行与持久化记录（`TaskRow`、`InstallRecord`、`WorkspaceIndexEntry`） |
| 补丁/迁移对象中「按目标状态才允许出现」的字段 | 回调/端口接口（`LoggerLike`、`SessionControllerLike`） |
| 读取/解析结果（`ok: true` + `kind` + `via?`） | 面板/通知线格式（`NotifyItem`）与 zod 输入形状 |

> 口径说明：`ok: true` / `ok: false` 字面量已经具备判别能力，但若生产者返回的是宽接口、
> 消费者仍用 `.ok` + 可选字段组合判断，仍计入「隐式变体」，建议合并成一个命名联合。

### 1.3 计数

| 指标 | 数量 |
|---|---|
| 含可选字段的类型声明 | 457 |
| 结果/状态载体（纳入本文） | 44 |
| 字面量判别比较（`status/mode/kind/action/outcome/reason === '...'`） | 271 |
| 布尔标志 / 可选字段运行时判定 | 258 |
| 已有显式判别联合（正面样例） | `TaskStatus`、`WorktreeState`、`PlanState`、`SpawnPlan`、`GitFailure`、`GrantResult` |

## 2. 模式总览

| # | 家族 | 现有形态 | 典型载体 | 典型非法状态 | 建议 |
|---|---|---|---|---|---|
| A | 布尔信封 | `ok: boolean` + 可选 `error/code/params/sessionId…` | `HostRouteOpenMainResult`、`MainSessionCoordinatorResult`、`InstallOutcome`、`RemoveResult` | `ok: true` 且有 `error`；`ok: false` 却没有原因 | 按操作定义 `XxxResult = XxxOk \| XxxFailure` |
| B | 状态字符串 | `status: string` + 每状态各自的旁路字段 | `InstallStatus`、`CliStatusView`、`StageFileRecord`、`PackEntry` | `installed` 无 `record`；`failed` 无 `tail` | 状态即判别键，封闭联合 |
| C | 判别键 + 可选载荷 | `action/kind/mode/outcome` 已是联合，其余字段全部可选 | `WorktreeIntent`、`WorktreeDecision`、`SettlementReportResult`、`MemoryWriteResult` | `action:'none'` 带 `path`；`outcome:'empty'` 带 `id` | 每个键成员携带自己的载荷 |
| D | 布尔标志组合 | 多个独立 boolean 表达一个枚举 | `MemoryWriteResult`（`renewed/duplicate/revived`）、`MainSessionOpenResult`（`created/loading/cold/...`） | 两个互斥标志同时为真；全为 false 无法归类 | 用一个判别键取代标志组合 |
| E | 纯 presence 字段 | 可选字段有没有值决定分支 | `NotifyItem.worktree/error`、`StageSnapshot.interrupted/complete`、`ArtifactStage.mode/complete/git`、`GoalState.phase` | 字段缺失时语义未定义，只能靠 `??` 猜 | 显式 `present \| absent` 或判别键 |
| F | 补丁/迁移对象 | 同一对象覆盖多个目标状态的可选列 | `TransitionPatch`、`TaskWorktreePatch`、`AutomationPatch`、`CheckPatch` | 迁到 `done` 却带 `error`；迁到 `failed` 却没 `error` | 用目标状态参数化，或在写入前收窄 |

## 3. 逐家族设计

### 3.1 家族 A：布尔信封 → 操作专属的 Result 联合

**现状**（[src/host-route.ts:75](src/host-route.ts:75)）：

```ts
export interface HostRouteOpenMainResult {
  ok?: boolean
  sessionId?: unknown
  created?: unknown
  onboardingError?: unknown
  error?: unknown
}
```

同样的形状出现在 `HostRouteCoordinatorResult`、`MainSessionOpenResult`、
`MainSessionCoordinatorResult`、`OnboardingStartResult`、`InstallOutcome`、`RemoveResult`、
`PrepareResult`、`CleanupResult`、`EnsureExcludedResult`、`PlanApproveGateResult` 等。

调用侧因此只能写成：

```ts
if (result.ok) { use(result.sessionId) } else { report(result.error) }
```

类型系统不知道「成功时 `sessionId` 必然存在」，也不知道「失败时 `code` 是哪个」。

**提案**：通用只保留最小工具类型，业务结果用命名联合。

```ts
// src/result.ts（新增，约 20 行）
export type Ok<T> = { ok: true; value: T }
export type Err<E> = { ok: false; error: E }
export type Result<T, E> = Ok<T> | Err<E>

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value })
export const err = <E>(error: E): Err<E> => ({ ok: false, error })

export function assertNever(value: never): never {
  throw new Error(`未处理的分支：${JSON.stringify(value)}`)
}
```

但**不要**把现有扁平结果一律换成 `Result<T, E>`：调用方与 JSON 线格式依赖扁平字段。
正确做法是每个操作一个命名联合，成功成员保留原有扁平字段：

```ts
export type OpenMainResult =
  | {
      ok: true
      sessionId: string
      created: boolean
      onboardingError?: string
    }
  | {
      ok: false
      code: 'no-session' | 'create-failed' | 'host-unavailable'
      error: string
      params?: Record<string, string>
    }
```

消费端用 `switch (result.ok)` + `assertNever` 的 `default`，新增失败分支时编译期报错。

**迁移要点**

- 失败成员必须有 `code`；`error` 只做人类可读文案。
- 成功成员把「成功时才存在」的字段改为必填（`sessionId`、`cwd`、`record`）。
- 线格式不变：`ok` 与原有字段原样保留，面板/工具输出不需要改协议。
- 涉及文件：`host-route.ts`、`main-session.ts`、`onboarding.ts`、`pack/install.ts`、
  `worktree/service.ts`、`plan-mode.ts`、`dispatch/write-grant.ts`、`acceptance.ts`。

### 3.2 家族 B：状态字符串 → 状态封闭联合

**现状**（[src/pack/install.ts:155](src/pack/install.ts:155)）：

```ts
export interface InstallStatus {
  status: string
  error?: string
  tail?: string
  at?: number | null
  installedVersion?: string
  version?: string
  reason?: string
  record?: InstallRecord
}
```

生产者的实际取值来自 `statusOf()`（[src/pack/install.ts:443](src/pack/install.ts:443)）：
`unknown | not-installed | failed | outdated | broken | installed`。每个值只带一个子集字段：

| status | 必带字段 |
|---|---|
| `installed` | `record` |
| `outdated` | `installedVersion`, `version` |
| `failed` | `tail`, `at` |
| `broken` | `reason` |
| `not-installed` | 无 |
| `unknown` | `error?`（仅「未声明的 CLI」时有） |

**提案**：

```ts
export type InstallStatus =
  | { status: 'installed'; record: InstallRecord }
  | { status: 'outdated'; installedVersion: string; version: string }
  | { status: 'failed'; tail: string; at: number | null }
  | { status: 'broken'; reason: string }
  | { status: 'not-installed' }
  | { status: 'unknown'; error?: string }
```

消费端（[src/pack/tool.ts:89](src/pack/tool.ts:89)、[src/pack/health.ts:73](src/pack/health.ts:73)、
[src/pack/wenyan.ts:129](src/pack/wenyan.ts:129)）改成 `switch (status.status)`，
`installed` 分支里 `record` 不再需要 `?.` 与兜底。

同类改造：

- `CliStatusView.status: string`（[src/pack/service.ts:101](src/pack/service.ts:101)）复用上面的联合，
  避免包服务层再维护一份字符串集合。
- `StageFileRecord.status: string`（[src/artifact/stage.ts:31](src/artifact/stage.ts:31)）收紧为
  `'git-reference' | 'document' | 'rejected'`（当前生产值见 [src/artifact/stage.ts:331](src/artifact/stage.ts:331)）。
- `PackEntry`（[src/pack/service.ts:85](src/pack/service.ts:85)）：`kind` 已是联合，
  `mode/error/registryEntry` 仍全部可选。改为
  `{ kind:'builtin'; manifest } | { kind:'factory'; mode:'runtime'|'static'; ... }`，
  把「builtin 也带 mode」这种无意义组合排除。
- `PackWriteResult` / `PackDryRunResult` / `PackFailure`（[src/pack/service.ts:149](src/pack/service.ts:149) 起）
  已经用 `ok: true/false` 字面量，但仍是三个互不引用的接口。合并为
  `type PackWriteResult = PackDryRunSuccess | PackWriteSuccess | PackFailure`，
  删掉 `error?: undefined` 这类占位字段。

**注意**：`InstallRecord` 是持久化记录，**不要**改成联合；读取时用 zod 解析成内部联合，
写盘前再序列化回现有扁平字段。

### 3.3 家族 C：判别键 + 可选载荷 → 按 action/outcome 分成员

**现状一**：[src/tools/task-create.ts:35](src/tools/task-create.ts:35)

```ts
interface WorktreeIntent {
  action: 'none' | 'reuse' | 'reject' | 'resolve'
  source: string
  hint?: string
  code?: string
  error?: string
  path?: string
  branch?: string
  repoRoot?: string | null
  base?: string
  mode?: string
  reuseTaskId?: string | null
}
```

`action` 已经具备判别键，但成员没有收窄：`action:'none'` 可以携带 `path/branch`，
`action:'reject'` 可以没有 `code`。下游只能按 `action` 再逐字段猜。

**提案**：

```ts
type WorktreeIntent =
  | { action: 'none'; source: string }
  | { action: 'reuse'; source: string; reuseTaskId: string; path: string; branch: string; mode?: string }
  | { action: 'reject'; source: string; code: string; error: string; hint?: string }
  | { action: 'resolve'; source: string; repoRoot: string; base: string; hint?: string }
```

`WorktreeDecision`（[src/tools/task-create.ts:50](src/tools/task-create.ts:50)）同理：
`'degrade' | 'ask' | 'reject' | 'create'` 四个成员各自携带候选/分支/错误字段。

**现状二**：[src/settlement.ts:154](src/settlement.ts:154)

```ts
export interface SettlementReportResult {
  action: string           // 实际值：skipped | captured | updated | failed
  reason?: unknown
  taskId?: string
  from?: TaskStatus
  to?: unknown
  changed?: boolean
  chainAuto?: boolean
  ...
}
```

**提案**：

```ts
type SettlementReportResult =
  | { action: 'skipped'; reason: 'lookup-failed' | 'no-task' | 'not-running'; taskId?: string; from?: TaskStatus }
  | { action: 'captured'; taskId: string; to: TaskStatus; summary?: string; lastMessage?: LastMessage }
  | { action: 'updated'; taskId: string; from: TaskStatus; to: TaskStatus; changed: boolean; chainAuto: boolean }
  | { action: 'failed'; reason: 'transition-failed'; taskId: string; from: TaskStatus }
```

`from/to` 继续使用 `TaskStatus`（已有的成功样例），不要退回 `unknown`。

**现状三**：`MemoryWriteResult`（[src/memory/store.ts:33](src/memory/store.ts:33)）同时使用了
`outcome: string` 与 5 个布尔标志（`state/truncated/renewed/duplicate/revived`）。
`outcome` 的实际取值是 `written | duplicate | superseded | revived | renewed | empty | unknown`。
**提案**：

```ts
export type MemoryWriteResult =
  | { outcome: 'written'; id: string; projectKey: string; kind: MemoryKind; text: string; createdAt: number; truncated: boolean }
  | { outcome: 'duplicate'; id: string; projectKey: string; text: string }
  | { outcome: 'superseded'; id: string; superseded: string[]; supersededBy: string | null }
  | { outcome: 'revived'; id: string; confirmedAt: number; expiresAt: number | null }
  | { outcome: 'renewed'; id: string; confirmedAt: number; expiresAt: number | null }
  | { outcome: 'empty' }
  | { outcome: 'unknown' }
```

删除 `renewed/duplicate/revived` 三个布尔标志 —— 它们与 `outcome` 重复，正是典型的
「同一条事实有两个真相源」。若面板线格式需要这些标志，在 `toWire()` 里派生。

消费端 [src/tools/memory-note.ts:247](src/tools/memory-note.ts:247) 已经是
`switch` 风格的 `if` 链，改起来机械且安全。`MemoryWriteResultInput` 保留为边界输入类型
（可选字段 + 索引签名），在 `normalizeMemoryWriteResult` 处解析成联合。

**同类**：`AutoResumeOutcome`（[src/auto-resume.ts:108](src/auto-resume.ts:108)）、
`ReconcileAutoResumeOutcome`（[src/reconcile.ts:64](src/reconcile.ts:64)）、
`PlanModeApplyResult`（[src/dispatch/plan-mode.ts:14](src/dispatch/plan-mode.ts:14)）。

### 3.4 家族 D：布尔标志组合 → 一个判别键

**现状**（[src/main-session.ts:134](src/main-session.ts:134)）：

```ts
export interface MainSessionOpenResult {
  ok: boolean
  created?: boolean
  loading?: boolean
  cold?: boolean
  presetMismatch?: boolean
  permissionRestored?: boolean
  ...
}
```

这些标志不是独立维度：`loading` 与 `created` 描述同一次打开的不同结果，
`cold` 与 `presetMismatch` 只在特定路径出现。调用方要读多个布尔才能决定提示语。

**提案**：用一个 `phase` 判别键取代组合，保留必要载荷：

```ts
type MainSessionOpenResult =
  | { ok: true; phase: 'created'; sessionId: string; agentPreset?: string }
  | { ok: true; phase: 'loading'; sessionId: string }
  | { ok: true; phase: 'reopened'; sessionId: string; cold: boolean; presetMismatch: boolean; permissionRestored: boolean }
  | { ok: false; code: 'open-failed' | 'onboarding-failed'; error: string }
```

`MainSessionCoordinatorResult` 同理：`added / promoted / evicted / unchanged / created / primaryChanged`
描述的是同一次协调动作的结果，应收敛成
`{ change: 'added' | 'promoted' | 'evicted' | 'unchanged' | 'created' }` + 对应字段。

`MemoryWriteResult` 的布尔组合已在 3.3 合并。

### 3.5 家族 E：presence-only 可选字段 → 显式 present/absent

**现状一**：`NotifyItem`（[src/notify.ts:38](src/notify.ts:38)）

```ts
export interface NotifyItem {
  taskId?: string
  status?: string
  worktree?: NotifyWorktree | null
  ...
}
```

`worktree` 存在与否、`error` 有没有值，都会改变面板渲染。当前代码只能靠
`item.worktree?.error`、`if (item.worktree)` 判断。

**建议**：这条**不改成内部联合**，因为它是跨进程/面板的线格式。做法是：

1. 生产侧增加 `buildNotice(kind, payload): NotifyItem`，按通知种类返回完整对象；
2. 消费侧（客户端）用 zod schema 解析成
   `type Notice = { kind:'task'; ... } | { kind:'worktree-failed'; error } | ...`；
3. 线格式保持 `NotifyItem` 不变，避免版本兼容问题。

**现状二**：`StageSnapshot`（[src/artifact/stage.ts:48](src/artifact/stage.ts:48)）
同时有 `mode: GitMode`、`interrupted: boolean`、`complete: boolean`。
`interrupted` 与 `complete` 互斥（中断的快照不可能完整），但类型允许
`{ interrupted: true, complete: true }`。

**提案**：

```ts
type StageSnapshot =
  | { ...; outcome: 'complete'; mode: GitMode; git: GitState }
  | { ...; outcome: 'incomplete'; reason: 'interrupted' | 'coverage-omitted' | 'artifact-omitted'; mode: GitMode; git: GitState }
  | { ...; outcome: 'interrupted'; mode: GitMode; git: GitState }
```

`ArtifactStage`（[src/ledger/tasks.ts:79](src/ledger/tasks.ts:79)）是持久化 JSON 列，
保留 `mode/complete/git` 线格式，读取时用 zod 解析成 `StageSnapshot` 联合。

**现状三**：`GoalState.phase?: string`（[src/ledger/tasks.ts:61](src/ledger/tasks.ts:61)）、
`LastMessage.digest?: string`（[src/ledger/tasks.ts:67](src/ledger/tasks.ts:67)）。
前者应收紧为 `'idle' | 'active' | 'paused' | 'done'` 之类的封闭联合（以实际生产值为准）；
后者建议改为 `{ kind:'available'; digest; ... } | { kind:'unavailable'; reason }`，
但同样保留磁盘 JSON 兼容。

### 3.6 家族 F：补丁/迁移对象 → 按目标状态参数化

**现状**（[src/ledger/tasks.ts:521](src/ledger/tasks.ts:521)）：

```ts
export interface TransitionPatch {
  sessionId?: string | null
  target?: string | null
  error?: string | null
  closeReason?: string | null
  lastStopReason?: string | null
}
```

`transition(db, id, to, patch)` 允许「迁到 `done` 带 `error`」「迁到 `failed` 不带 `error`」。
这是状态机的核心写入点，错误字段与目标状态强相关。

**提案**：用目标状态参数化 patch，或提供受限构造器：

```ts
type TransitionPatchFor<T extends TaskStatus> =
  T extends 'failed' ? { error: string; lastStopReason?: string | null }
  : T extends 'done' ? { closeReason: 'accepted' | 'timeout' }
  : T extends 'running' ? { lastStopReason?: string | null }
  : { sessionId?: string | null }

export function transition<T extends TaskStatus>(
  db: DatabaseSync, id: string, to: T, patch: TransitionPatchFor<T>,
): Task
```

`TaskWorktreePatch`（[src/ledger/tasks.ts:773](src/ledger/tasks.ts:773)）与
`AutomationPatch`（[src/ledger/automations.ts:28](src/ledger/automations.ts:28)）同理：
按 `state` 或 `deletedAt` 收紧允许的字段。`CheckPatch`（[src/acceptance.ts:135](src/acceptance.ts:135)）
表达「一次检查的补丁」，应改为按结果判别的联合：
`{ skipped: true } | { missing: true } | { exitCode; signal; error? }`。

**优先级最低**：这些对象是持久化写入的中介，改造收益集中在状态机正确性，
但会牵动 `transition` 的调用面（当前调用点较多）。建议放在第三批。

## 4. 统一工具箱与约束

1. **不引入新依赖**：`assertNever` + `switch` 足够；zod 只用于边界解析。
2. **穷尽性**：每个判别联合的 `switch` 必须有 `default: return assertNever(x)`。
3. **禁止 `as` 逃逸**：边界数据先 `unknown` → zod → 联合；内部只做收窄，不做断言。
4. **线格式稳定**：跨进程/磁盘的 JSON 字段名与可选性不变；内部联合通过 `toWire()` / `fromWire()` 转换。
5. **命名**：`XxxResult`（操作结果）、`XxxOutcome`（枚举化结果）、`XxxFailure`（错误载荷）、
   `XxxOk` / `XxxErr`（仅当需要泛型时）。
6. **成功成员字段必填**：把「成功时才存在」的字段从 `?` 改为必填，消灭 `?.` 兜底。
7. **失败成员必须有 `code`**：人类文案放 `error`/`message`，机器判断只认 `code`。

## 5. 不建议 ADT 化的清单

| 类别 | 代表 | 原因 |
|---|---|---|
| DI options | `ToolDepsInput`（26 个可选）、`DispatcherOptions`（20 个） | 可选 = 用默认值或宿主注入，不是互斥变体 |
| 配置/用户输入 | `ConfigShape`、`TaskCreateOptions`、`TaskDetailInput` | 输入域天然可缺省，应由 zod 归一化后进入内部类型 |
| 持久化行 | `TaskRow`、`InstallRecord`、`WorkspaceIndexEntry` | 扁平存储需要向后兼容；ADT 化会制造迁移负担 |
| 端口/回调 | `LoggerLike`、`SessionControllerLike`、`GoalBridge` | 可选方法 = 宿主能力差异，调用方已有 `?.()` 保护 |
| 通知线格式 | `NotifyItem` | 跨进程契约，应保持稳定 DTO；在消费端 parse 成联合 |
| zod 输入形状 | `MemoryWriteResultInput`、`TaskCreateAtoms` | 边界解析层，保留可选字段以兼容旧数据 |

## 6. 分阶段迁移计划

### Phase 0：工具箱与试点（0.5 天）

- 新增 `src/result.ts`（`Ok/Err/Result`、`ok/err`、`assertNever`）。
- 选一个模块内部、消费点少的载体试点：`MemoryWriteResult`。
- 新增测试：每个 `outcome` 成员一个用例；非法 JSON 输入回落 `unknown`。
- 门禁：`pnpm run typecheck` + `pnpm test` 全绿。

### Phase 0 试点结果（2026-12-10，已完成）

- 依赖：`ts-pattern@5.9.2`（MIT，无 peer 依赖）进入运行时 `dependencies`；只被后端
  `src/tools/memory-note.ts` 引用，未进入 `client/`，客户端体积门禁不变。
- TypeScript 7.0.2 兼容性实测：`tsc --strict` 下 `.exhaustive()` 对遗漏成员报
  `NonExhaustiveError`；Node 22 type stripping 直接运行通过。
- `MemoryWriteResult` 从「15 个可选字段 + 索引签名」改为 7 成员判别联合：
  `written | revived | renewed | duplicate | superseded | empty | unknown`。
  行字段收进 `MemoryWriteRow`；`superseded` 只出现在真的可能取代旧条的三支；
  重复布尔标记（`renewed` / `duplicate` / `revived`）删除。
- 两个消费点（协调者 / 子会话）改为 `match(...).exhaustive()`；日志 detail 的
  `outcome` / `state` / `superseded` / `renewed` 逐字段保持原值，回执文案逐字不变。
- 测试侧新增 `rowResultOf` / `supersededResultOf` / `writtenOf` 收窄帮手：
  读行字段前先钉住结局，类型守卫不代替行为断言。
- 与原计划偏差：没有新增 `src/result.ts`。本试点只需要消费者侧穷尽匹配；
  `Ok/Err` 工具箱留到出现「同一函数返回两类失败」的真需求时再引入，避免空抽象。
- 验收：`pnpm test` 全绿（1802 测试 / 1796 pass / 0 fail / 6 skip），
  typecheck 三配置 0 错，构建、客户端体积与文档门禁均不变。

结论：判别联合 + ts-pattern 的收益成立，且无需改动任何外部线格式；建议进入 Phase 1。

### Phase 1：模块内部结果（1–2 天，低风险）

- `MemoryWriteResult`、`SettlementReportResult`、`AutoResumeOutcome`、
  `ReconcileAutoResumeOutcome`、`PlanModeApplyResult`、`ForgetMemoryResult`、`OnboardingStartResult`。
- 特征：消费者集中在同模块或单个工具文件，线格式影响面小。
- 每个联合配一个 `assertNever` 的 `switch`；删除重复布尔标志。

### Phase 2：worktree 与 pack 结果（2–3 天，中风险）

- `PrepareResult`、`RemoveResult`、`CleanupResult`、`EnsureExcludedResult`；
  `InstallStatus`、`InstallOutcome`、`PackEntry`、`PackWriteResult` 三兄弟。
- 需要同步 `queue.ts`、`delivered.ts`、`tools/task-create.ts` 的读取点。
- 增加快照测试：同一输入下 `JSON.stringify` 结果与改造前逐字一致.

### Phase 3：跨面板/协调者结果（3–5 天，高风险）

- `HostRouteCoordinatorResult`、`MainSessionCoordinatorResult`、`MainSessionOpenResult`、
  `HostRouteOpenMainResult`、`HostRouteRolesResult`、`CoordinatorNavOutcome`。
- 这些类型同时被工具层、面板动作与宿主路由消费，必须先加 `toWire()/fromWire()`，
  再逐路由切换；用面板/工具测试锁定输出文案与字段。
- 最后处理 `TransitionPatch` / `TaskWorktreePatch` 的参数化（牵动 `transition` 调用面）。

### 每阶段验收标准

- 目标载体在类型层面不再允许矛盾组合（编译期用例：`// @ts-expect-error` 禁止使用，
  改用类型测试文件或 `satisfies` 反例由 tsc 直接报错）。
- 所有消费 `switch` 带 `assertNever`。
- 现有 JSON 输出/面板文案不变（快照或行为测试证明）。
- 全量 `pnpm test` 0 fail，`pnpm run typecheck` 0 错误。
- 不新增 `any`、`@ts-ignore`、`@ts-expect-error`。

## 7. 风险与取舍

| 风险 | 说明 | 缓解 |
|---|---|---|
| 线格式漂移 | 联合成员增删字段会改变 JSON | 内部 ADT，边界 `toWire()`；快照测试 |
| 迁移面过大 | `ok` 信封遍布 tools/panel/host-route | 按阶段切，先模块内部 |
| 旧数据不合法 | 持久化 JSON 可能缺少新必填字段 | zod 解析 + 安全回落 + 迁移脚本 |
| 过度设计 | 把 DI options 也改成联合 | 第 5 节排除清单作为评审门槛 |
| 测试锁实现 | 新增类型测试写成源码扫描 | 遵守 AGENTS.md：断言外部行为，扫描覆盖目录 |

## 附录 A：结果/状态载体全量清单（44 个）

> 位置为当前工作区行号；「建议」列给出目标联合或保留理由。

| # | 载体 | 位置 | 家族 | 建议 |
|---|---|---|---|---|
| 1 | `HostRouteCoordinatorResult` | [host-route.ts:84](src/host-route.ts:84) | A/D | `CoordinatorChange` 联合 |
| 2 | `HostRouteOpenMainResult` | [host-route.ts:75](src/host-route.ts:75) | A | `OpenMainResult` 联合 |
| 3 | `HostRouteRolesResult` | [host-route.ts:101](src/host-route.ts:101) | A | `RolesResult` 联合 |
| 4 | `HostRouteCoordinatorStatus` | [host-route.ts:42](src/host-route.ts:42) | E | `live \| not-live` 显式状态 |
| 5 | `MainSessionCoordinatorResult` | [main-session.ts:148](src/main-session.ts:148) | A/D | `CoordinatorChange` 联合 |
| 6 | `MainSessionOpenResult` | [main-session.ts:134](src/main-session.ts:134) | A/D | `phase` 判别联合 |
| 7 | `MainSessionCreated` | [main-session.ts:74](src/main-session.ts:74) | A | 成功载荷必填 |
| 8 | `CoordinatorNavOutcome` | [main-nav.ts:49](src/main-nav.ts:49) | A | `NavOutcome` 联合 |
| 9 | `MainNavAckResult` | [main-nav.ts:133](src/main-nav.ts:133) | A | `AckResult` 联合 |
| 10 | `RequestNewCoordinatorOutcome` | [main-context/observer.ts:50](src/main-context/observer.ts:50) | A | `RequestOutcome` 联合 |
| 11 | `RemindResult` | [main-context/observer.ts:113](src/main-context/observer.ts:113) | A/D | `RemindOutcome` 联合 |
| 12 | `RepoFacts` | [worktree/service.ts:58](src/worktree/service.ts:58) | A/B | `RepoProbe` 联合（`isRepo` 判别） |
| 13 | `PrepareResult` | [worktree/service.ts:125](src/worktree/service.ts:125) | A | `PrepareResult = ok \| failure` |
| 14 | `RemoveResult` | [worktree/service.ts:76](src/worktree/service.ts:76) | A/B | `RemoveResult = removed \| skipped \| failure` |
| 15 | `CleanupResult` | [worktree/service.ts:136](src/worktree/service.ts:136) | A/B | `CleanupResult = cleaned \| skipped \| failure` |
| 16 | `EnsureExcludedResult` | [worktree/service.ts:90](src/worktree/service.ts:90) | A | `ExcludeResult = added \| present \| failure` |
| 17 | `InstallStatus` | [pack/install.ts:155](src/pack/install.ts:155) | B | 6 成员状态联合 |
| 18 | `InstallOutcome` | [pack/install.ts:178](src/pack/install.ts:178) | A | `InstallOutcome = installed \| reused \| failure` |
| 19 | `InstallPlanCard` | [pack/install.ts:103](src/pack/install.ts:103) | A | 已是 `ok: true`，保留 |
| 20 | `InstallRecord` | [pack/install.ts:129](src/pack/install.ts:129) | 持久化 | 保留行；读取时解析 |
| 21 | `PackEntry` | [pack/service.ts:85](src/pack/service.ts:85) | B/C | `builtin \| factory` 联合 |
| 22 | `CliStatusView` | [pack/service.ts:101](src/pack/service.ts:101) | B | 复用 `InstallStatus` |
| 23 | `PackFailure` | [pack/service.ts:149](src/pack/service.ts:149) | A | 与成功成员合并 |
| 24 | `PackDryRunResult` | [pack/service.ts:181](src/pack/service.ts:181) | A | 并入 `PackWriteResult` |
| 25 | `PackWriteResult` | [pack/service.ts:190](src/pack/service.ts:190) | A | `write = dry-run \| written \| failure` |
| 26 | `PackDeleteResult` | [pack/service.ts:208](src/pack/service.ts:208) | A | `delete = deleted \| deferred` |
| 27 | `PackOpenResult` | [pack/service.ts:240](src/pack/service.ts:240) | A | 成功载荷必填 |
| 28 | `RemovePackResult` | [pack/store.ts:53](src/pack/store.ts:53) | A | `removed \| deferred \| failure` |
| 29 | `RestoreResult` | [pack/store.ts:73](src/pack/store.ts:73) | A | `restored \| missing` |
| 30 | `RunClipResult` | [pack/wenyan.ts:74](src/pack/wenyan.ts:74) | A/D | `ran \| timeout \| failure` |
| 31 | `WenyanRunResult` | [pack/wenyan.ts:61](src/pack/wenyan.ts:61) | A | 同上，统一 |
| 32 | `HealthCheck` | [pack/health.ts:16](src/pack/health.ts:16) | A/B | `ok \| soft-missing \| hard-missing` |
| 33 | `SettlementReportResult` | [settlement.ts:154](src/settlement.ts:154) | C | 按 `action` 分成员 |
| 34 | `MemoryWriteResult` | [memory/store.ts:33](src/memory/store.ts:33) | C/D | 按 `outcome` 分成员 |
| 35 | `ForgetMemoryResult` | [memory/maintenance.ts:44](src/memory/maintenance.ts:44) | A/D | `forgotten \| missing \| refused` |
| 36 | `AutoResumeOutcome` | [auto-resume.ts:108](src/auto-resume.ts:108) | A/C | `resumed \| waiting \| unhandled` |
| 37 | `ReconcileAutoResumeOutcome` | [reconcile.ts:64](src/reconcile.ts:64) | C | 复用 `AutoResumeOutcome` |
| 38 | `ReconcileOrphansResult` | [reconcile.ts:93](src/reconcile.ts:93) | B/C | `skipped \| ran` |
| 39 | `ReconcileFlushResult` | [reconcile.ts:261](src/reconcile.ts:261) | E | `delivered \| not-delivered` |
| 40 | `WorktreeIntent` | [tools/task-create.ts:35](src/tools/task-create.ts:35) | C | 按 `action` 分成员 |
| 41 | `WorktreeDecision` | [tools/task-create.ts:50](src/tools/task-create.ts:50) | C | 按 `action` 分成员 |
| 42 | `PlanModeApplyResult` | [dispatch/plan-mode.ts:14](src/dispatch/plan-mode.ts:14) | A/C | `applied \| skipped \| failed` |
| 43 | `PlanApproveGateResult` | [plan-mode.ts:129](src/plan-mode.ts:129) | A/D | `approved \| already \| rejected` |
| 44 | `TransitionPatch` | [ledger/tasks.ts:521](src/ledger/tasks.ts:521) | F | 按目标状态参数化 |

## 附录 B：已在使用的正面样例

这些类型已经证明 ADT 在本仓库可行，后续设计应沿用同一风格：

- `TaskStatus` + `STATUS_CAPS` + `TRANSITIONS`（[src/status-facts.ts:35](src/status-facts.ts:35)）：
  状态集合封闭、能力表 `satisfies` 完整、转移表编译期穷尽。
- `WorktreeState` / `PlanState`（[src/ledger/tasks.ts](src/ledger/tasks.ts)）：
  台账字段使用封闭联合，读路径先收窄。
- `SpawnPlan`（[src/check-command.ts:45](src/check-command.ts:45)）：
  `kind: 'spawn' | 'missing' | 'unsafe'`，成员各自携带字段。
- `GitFailure`（[src/worktree/service.ts](src/worktree/service.ts)）：
  `ok: false` + `code` + 可选 `message`，是家族 A 可以直接复用的错误载荷。
- `GrantResult` / `WriteGuardVerdict`（[src/dispatch/write-grant.ts:51](src/dispatch/write-grant.ts:51)、
  [src/write/guard.ts:111](src/write/guard.ts:111)）：授权决定用判别联合表达。

## 附录 C：复核命令

```bash
# 含可选字段的类型声明（输出「可选字段数<TAB>文件:行<TAB>类型名」）
node --input-type=module - <<'NODE'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const files = []
const walk = dir => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (path.endsWith('.ts')) files.push(path)
  }
}
walk('src')
const declaration = /(?:export\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)(\s*<[^>]*>)?\s*(=\s*)?\{/g
for (const file of files) {
  const text = readFileSync(file, 'utf8')
  let match
  while ((match = declaration.exec(text)) !== null) {
    const start = match.index + match[0].length
    let depth = 1
    let index = start
    while (index < text.length && depth > 0) {
      if (text[index] === '{') depth += 1
      else if (text[index] === '}') depth -= 1
      index += 1
    }
    const block = text.slice(start, index - 1)
    const optional = [...new Set([...block.matchAll(/^\s*(?:readonly\s+)?([A-Za-z0-9_$]+)\??\s*:/gm)]
      .filter(field => block.includes(`${field[1]}?:`))
      .map(field => field[1]))]
    if (optional.length === 0) continue
    const line = text.slice(0, match.index).split('\n').length
    console.log(`${optional.length}\t${file}:${line}\t${match[1]}`)
  }
}
NODE

# 字面量判别比较
grep -rnE "status === '|mode === '|kind === '|action === '|outcome === '|reason === '" src --include="*.ts" | wc -l

# 布尔标志 / 可选字段判定
grep -rnE "\.(failure|error|reason|code|hint|tail|unavailable)\s*(!==|===)\s*undefined" src --include="*.ts"
```

> 这些命令只用于复核数量与位置，不作为测试断言（遵守 AGENTS.md：
> 源码扫描必须覆盖目录，不得锁定单个文件名）。

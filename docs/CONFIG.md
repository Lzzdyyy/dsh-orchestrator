# 配置参考

改法：编辑当前 profile 的 `cordis.patch.yml` 里 `id: orchestrator` 那一行。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `protectDefaultBranch` | `true` | 编排开启时禁止 `orch-executor` 直接在 `main` / `master` 上写文件，提示先用 worktree 工具隔离（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`）。`start` 与 `cancel` 会把它同步到状态里的 `requireWorktreeOnParallel`，所以设为 `false` 即关闭该保护 |
| `idleWatchdog` | `true` | 编排子代理 running 但长时间无活动时，向父会话投递一条提醒；只提醒，不取消、不改任务状态 |
| `idleWatchdogMinutes` | `15` | 判定空闲的阈值（分钟） |
| `idleWatchdogIntervalMinutes` | `5` | 巡检间隔（分钟） |

字段规格的唯一真源是 `src/index.ts` 的 `kernelConfigSchema`。给未知键不会报错，zod 会忽略；值的类型不对时回落默认值并写一条 `warn`。

## 保存与生效

| 要点 | 说明 |
|---|---|
| 保存位置 | 当前 profile 的 `cordis.patch.yml`，不是插件目录 |
| 生效方式 | 重载插件或**彻底退出 DSH 再启动**；保存不会热重载运行中的实例 |
| 作用范围 | 只影响本插件的 guard；不改变官方预设的工具面或宿主沙箱 |

示例：

```yaml
- id: orchestrator
  name: '@wjj865-code/dsh-orchestrator'
  config:
    protectDefaultBranch: false
```

## 状态文件

| 路径 | 内容 |
|---|---|
| `<仓库根>/.dsh-orch/state.json` | `active` / `phase` / `requireWorktreeOnParallel` / `writeScopes` / `evidence` / `lastWriteAt` / `lastSubagentEndAt` / `updatedAt` |
| `<仓库根>/.dsh-orch/evidence.jsonl` | `verify` 与 `stale` 审计事件 |

- 状态根固定在主仓根；worktree 的 `.git` 指针会解析回来，子代理与协调者共享一份。
- 原子写（`.tmp` + rename）；损坏文件改名为 `state.json.corrupt-<时间戳>` 后回落默认值。
- 建议把 `.dsh-orch/` 写进项目 `.gitignore`。插件不会自动修改仓库文件。
- 旧版 `$DSH_HOME/state/orchestrator` 不被读取，也不会被删除。

## 已删除的配置

`0.55.x` 的配置面（协调者名单、worker 预设、队列与 SQLite 看门狗、记忆注入、能力包、日报、上下文压力提醒等）全部随重型运行时退役；轻量看门狗改用上面的 `idleWatchdog*` 三个键。旧 YAML 里留着这些键不会阻止加载，zod 会忽略它们；需要旧行为请继续使用 `0.55.x`。

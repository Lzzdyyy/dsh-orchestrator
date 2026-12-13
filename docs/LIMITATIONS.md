# 已知限制

本文件只记录 v1 当前实现的真实边界，不是待办清单。改实现前先读对应章节。

## 单仓同根

- 编排状态落在**一个** `<仓库根>/.dsh-orch/`。协调者、worktree 执行者、验收者共享同一份；跨仓库协作不在支持范围内，多个仓库各自独立编排。
- 状态根从会话 cwd 向上找 `.git`，再解析 worktree 指针回主仓。子目录会话能找到根；不在任何 git 仓库内的目录会退回起始目录，状态就落在那里。
- 非 git 目录没有主分支概念：执行者不会被主分支保护拦截，worktree 也无法创建。
- 裸仓库（`.git` 是目录但没有 `HEAD` 或是 bare 布局）只做到不抛错，不保证 worktree/分支判定可用。

## 护栏不是沙箱

- 主分支保护、写域、验收者 Shell 禁用都是**字符串/路径判定**，不是内核级隔离。执行者仍拥有完整文件与 Shell 工具；绕过正则的写法（变量拼接、脚本内写文件、间接调用）不会被拦。
- 写域路径按字面路径比较，不解析符号链接、bind mount、Windows junction；指向同一实体的两个路径会被当成不同目标。
- `apply_patch` 只从补丁头的 `*** … File:` 行提取目标；没有该头的补丁拿不到路径，主分支保护与写域都不生效。
- guard 只看当前入参；一次工具调用里批量改多个文件时，每个目标都应出现在入参中，否则判定不完整。
- 只读角色不挂写工具、`preset-tools` 遮掉已知名字，都是**预设层事实**，不是权限锁。第三方插件在根作用域注册了名单外的新工具名，或用户自行改 profile 加工具，它仍会出现在只读角色面前；`tools.guard` 不再兜底拦名字。

## 证据门禁

- 只认可白名单里的验证命令（`pnpm test|typecheck|build|lint`、`pnpm check:*`、`npm/yarn test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`）。自定义脚本名不在名单里，即使它跑了完整测试也不会产生证据。
- 证据依据工具名与命令文本判定，不解析输出；退出码为 0 即记录。命令内部吞掉失败（`|| true`）仍会被当成通过。
- 只观察 `bash` / `pwsh` 且调用方是 `orch-executor` / `orch-verifier`；协调者或其他预设跑同样的命令不记证据。
- 任何成功写入都会让旧证据失效，包括无意义写入（改注释、格式化）。门禁只保证「写入之后重新验证过」，不保证验证覆盖了改动。
- 证据最多保留 50 条；`lastWriteAt` 之后的证据才算新鲜。`subagent/end` 只更新 `lastSubagentEndAt` 供排查，不参与门禁。

## 编排边界

- 状态只有 `active`、`phase`、写域与证据，没有任务队列、自动派发、重试、通知或看板。任务图归官方 Team 板，进度靠协调者自己读板与子代理结果。
- `phase` 是提示与状态卡字段，不产生额外拦截；忘记切换阶段不会阻止工具调用。
- `start` 会清空旧证据与 `lastWriteAt`；`cancel` 重置全部状态。没有历史状态或审计回放。
- 同时只有一个编排状态，没有按任务隔离；两支执行者并行时共享写域与证据。
- 没有自动合并：worktree 里的改动不在用户工作树，是否合并、何时合并由人和协调者决定。官方 worktree 插件不提供合并工具。

## 官方插件依赖

- 子代理、任务板、worktree、技能、文件与 Shell 工具全部来自官方插件。某个官方插件被裁掉或版本不兼容时，对应能力直接消失；本插件没有替代实现。
- `team_task_*` 需要官方 `dsh-agent-team`。Team 未启用时协调者没有任务板，只能靠 `subagent` 直接派活。
- worktree 工具只在执行者预设挂载（0.3.0+ 为 `enter_worktree` / `exit_worktree`，0.2.x 为 `create_worktree`），目录固定为 `<repo>/.agents/worktrees`。Git 缺失、权限不足或路径冲突时由官方插件报错，本插件不降级。
- 技能目录指向 npm 包内 `skills/`。插件被 `link:` 安装、包被移动或文件缺失时技能目录为空，编排仍可用。

## 助理与会话入口

- 完成回报完全依赖模型遵守首条任务里的固定要求：协调者必须调用 `session_send_message`。漏调时助理会话不会自动收到结论；服务端没有完成监听、看门狗或重试桥。助理会话已归档时宿主直接拒收。
- 完整权限只在**新建**协调者会话时设置，复用已有会话沿用其当前权限；手动新建的协调者会话也是默认权限，需要在会话权限里自行切到 `danger-full-access`。
- 完整权限对协调者自身没有直接作用（它没有 Shell 与写工具），实际影响的是它派出的子代理：子代理拿到 `danger-full-access` 沙箱与 `approval: never`，不再弹审批。执行者仍受 `tools.guard` 的主分支保护与写域限制约束。
- 助理只判断「哪个工作区、复用还是新建、要不要问用户」，不做任务拆解；任务图仍归协调者与官方 Team 板。
- 左栏「主会话」只在浏览器 `localStorage` 记一个会话 id。换浏览器、清缓存或另一端打开时，会查找「指挥舱」工作区并重建助理会话；记录失效但对应会话仍在时，旧会话不会被识别。
- 「指挥舱」是全局固定目录（`~/.dsh/state/orchestrator/workspace`），所有主会话共用；服务端启动时登记，登记失败只 `warn`，此时左栏显示重试提示，不会回落到当前会话 cwd。
- 投递走宿主远程门面 `prompt(request, AbortSignal)`，来源显示为 `user`，不是 agent relay；候选更重的 `resolveAgent` + `agent.steer` 需要自行构造消息，本版不采用。
- 客户端产物 `dist/client.js` 依赖宿主的 `window.__ModuleLoader__` 与 `react` / `react/jsx-runtime` 平台模块表；宿主不提供这些入口时侧栏入口不会渲染。

## 协调者能力面

- 协调者没有 `read` / `glob` / `grep`，也没有写工具、Shell 与终端类工具。要看代码必须派 `orch-explorer`；要独立复核才派 `orch-verifier`，执行者自证充分的验证证据可直接采信。
- `working_directory` 被 `preset-tools` 遮掉，避免会话 cwd 漂移；协调者无法切换自己的目录。
- 助理、探索者、计划者、执行者、验收者的工具面由静态预设决定；`preset-tools` 挂在四个只读角色与助理行上，改预设需要改 `cordis.patch.yml` 并重启。

## 平台与 Windows

- worktree 路径是 `<repo>/.agents/worktrees/<name>`。Windows 长路径、杀毒软件句柄与文件锁可能导致建树或清理失败；失败由官方 worktree 插件报错。并发 `git` 写操作会争 `.git` 锁；多个 worktree 各自提交时可能偶发锁冲突，需要重试或串行。
- `bash` 与 `pwsh` 按平台二选一挂载（Windows 只有 `pwsh`）。验收者的危险命令正则同时覆盖两种语法，但只按文本匹配。
- `workspace-write` 的 Windows ACL 受限令牌会拒绝命名管道和管道 stdio：tsgo 的 `\\.\pipe\tsgo-sync-*` 报 `Access is denied`，`child_process.spawn(..., { stdio: 'pipe' })` 报 `EPERM`。这类失败是环境限制，不是代码回归；切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access`）或在本地终端重跑，再复验。
- 状态文件与证据日志写在仓库内，会被某些工具链的 watcher 观察到；建议加入 `.gitignore`。

## 数据与迁移

- 旧 `$DSH_HOME/state/orchestrator`（SQLite、日志、交接 JSONL、能力包）不读取、不迁移、不删除。继续用 `0.55.x` 才能访问旧数据。
- 旧工具名（`task_create`、`task_query`、`task_message`、`task_report`、`plan_save`、`artifact_save` 等）不存在，调用会得到未知工具错误。
- `.dsh-orch/` 没有备份与快照；损坏文件会被改名为 `.corrupt-<ts>` 后回落默认值，原内容可人工查看但不会自动恢复。
- 状态文件里可能含写域路径与验证命令；不要在里面写凭据或敏感数据。

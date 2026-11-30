---
name: film-generate
description: 用 MiniMax 出关键帧与原生音画视频段（H3 reference-to-video），含成本与限流经验
---

# film-generate — 出关键帧与原生音画视频

## 0. 环境自检
- 先读 `references/pitfalls.md`（真机踩过的坑索引），再开始花钱
- **先看现成登录**：`mmx auth status --output json` 出现 `authenticated: true` 就直接用（`~/.mmx/config.json` 已登录）；别为了"隔离"先设 `MMX_CONFIG_DIR`，那会绕开已有登录
- 未登录（`false`）时按序回退三级，每级都接同一条 `mmx auth login --api-key <key> --region cn --non-interactive`（`--region` 跟 key 归属一致：cn 或 global；要按包隔离就先设 `MMX_CONFIG_DIR`）：① `$env:MINIMAX_API_KEY` 有值 → 直接用；② env 为空 → 读平台用户环境（**仅 Windows**：`(Get-ItemProperty 'HKCU:\Environment' -Name MINIMAX_API_KEY -ErrorAction SilentlyContinue).MINIMAX_API_KEY`；**仅 macOS**：`launchctl getenv MINIMAX_API_KEY`；其它平台跳过这一步）；③ 仍为空 → 向用户要一次 Key
- 包声明里的 env 不保证注入包会话：DSH 宿主进程的环境快照是启动时固定的，面板 `setx`（Windows）/ `launchctl setenv`（macOS）写入的值在**已运行宿主**里读不到（要彻底退出并重启 DSH 才继承）。子会话读 `$env:MINIMAX_API_KEY` 为空时按上一行②回退（Windows HKCU / macOS launchctl，其它平台无此项），不必要求用户注销重登。**真正跨平台稳的做法是登录一次把 key 落到 `~/.mmx/config.json`（`mmx auth login --api-key`），env 只当便利入口**——env 取不到时不要卡住，直接走 auth login。`auth login` 后 `auth status` 复核 `authenticated: true`；认证失败回 HTTP 200 + 错误体（code 3 = 认证），别按 HTTP 状态判断
- `mmx quota show --output json` 记基线；发真单前先 `--dry-run` 核对 payload（零成本，缺参/互斥也在 dry-run 返回 code 2）
- **mmx 对未知 flag 静默忽略**（实测 `--bogus-flag 1` exit 0），参数拼写别靠退出码判断，只能看 `--dry-run` 打出的请求体
- mmx 来源优先级：① 包内 CLI（`capability-packs/tools/style-film-forge` 下）② 用户已装的全局 mmx ③ 按 `pack.json` 的 `cli.mmx` 用能力包安装器装（包内，不写全局、不改 PATH）
- ffmpeg 获取顺序：① `where ffmpeg` 看用户是否已有 ② `npm i ffmpeg-static ffprobe-static --prefix <任务目录>/tools`，用 `tools/node_modules/ffmpeg-static/ffmpeg.exe` ③ 从 https://github.com/eugeneware/ffmpeg-static/releases 取对应平台二进制

## 1. 关键帧
```
mmx image generate --prompt "<画风前缀> <本镜画面>" --aspect-ratio 16:9 --out-dir frames --quiet
```
- 要同时锁人物+道具的关键帧用 `MiniMax-H3-Image` + 两条 `--image`（见 film-consistency §1）
- 出图先裁黑边：Pillow 扫纯黑行列 → 满幅 16:9 → scale 回 1280×720（保留 raw 存档）；`cropdetect` 对单帧静图无效
- 每张过 film-consistency 的风格审核闸门

## 2. 视频段：优先原生音画一次成
```
mmx video generate --model MiniMax-H3 --prompt "<本段画面 + 声音描述>" --duration 15 --resolution 768P --ratio 16:9 --reference-image frames/char_ref.png --reference-image frames/prop_ref.png --download clips/act01.mp4
```
- `--prompt` 必填；非交互环境下缺参不弹提示，直接 code 2
- H3 一次调用即出 h264 + AAC 双流，不需分开生成再合成；单次 4–15s 整数秒，长片按分镜切 8–10 段
- `--resolution` 只有 `768P` / `2K` 两档且**默认 2K**：不显式写 768P 会又慢又贵；没有 720P/1080P
- H3 768P 实际输出 **1344×768**（不是 1280×720）；`--duration` 是名义值：10s 实出 10.125s、15s 实出 15.084s，拼接按 ffprobe 实测值算
- `--reference-image` 可重复：同时锁人物与道具；参考图前 5 张免费，超出 $0.04/张
- **H3 原生音轨只是与画面同源的环境声/拟音**：不含台词、不含配乐 → 旁白走 §5，BGM 走 §6，不要把它当台词轨
- prompt 写清负例（正例压不住漂移）：帽型 `NOT a flat cap, NOT a felt hat, NOT a hood without a brim`；人群 `NOT faceless silhouettes, NOT flat black shapes`；道具 `NOT a metal can, NOT a round lantern with a handle`
- 首帧驱动：H3 用 `--image <关键帧>`（i2v，会失去参考图锁形；是否保留原生音轨未实测，先 dry-run/样片确认）；`--first-frame` 是 Hailuo-2.3 的未文档化别名，统一写 `--image`
- `--first-frame` 与 `--reference-image` 互斥，混用报 error code 2

## 3. 并行与重试
- 可并行提交（`--async` 拿 taskId 再轮询），4 段并行是正常节奏
- 单段 10s/768P 实测 **210–226s**，15s 更长；全局 `--timeout` 默认 300s，长段显式 `--timeout 900`，或用 `--async` 轮询（「90–110s/段」是旧结论，别按它设超时）
- 查状态必须带 task-id 与 model：

```
mmx video task get --task-id <taskId> --model MiniMax-H3 --output json
```

  H3 任务不带 `--model MiniMax-H3` 会按 legacy V1 查、查不到。
- failed 就换 Fast 或改 prompt；同段重试 ≤2 次，用完停下来报缺口
- 1026 审核拦截：降人群/挤压强度，改远景剪影或特写（来源为更早轮次，本批报告未复现，别当成它们的结论）

## 4. 成本与档位
- 2068 = 账号档位/余额，不是 weekly；充值或升级后恢复
- 升级后 H3 按秒计 weekly：约 1.7 pp/s（15s 一镜 ≈ 25 pp）；20% weekly ≈ 11–12s 768P
- 出图 ≈1.2 pp/张（8 镜 30s 实测 26 次出图 ≈33 pp，超 20% 余量）；`vision describe` 不占 weekly 但吃 30min interval；升级前视频读数 0 pp，别套旧结论
- 单次 speech 基本不占 weekly；单价只能实测——`quota show` 只给整数百分比，用前后差值算
- 先跑 1 个 10s 样片验风格+音画，再批量；超预算立即停并报缺口

## 5. 旁白
```
mmx speech synthesize --text "..." --voice "Chinese (Mandarin)_Warm_Girl" --language zh --speed 0.95 --out audio/vo_01_s0p95.mp3
```
- 逐句独立合成，按情绪调 `--speed` / `--pitch -2..+2` / `--volume 0.9–1.3`。help 不给范围，别把范围写成 CLI 约束
- 语速口径：常态 **0.88–1.05**；>1.1 只用于中段强调并记录；**末段 ≤1.05**。塞不进窗口就放宽窗口或缩文案，禁止静默升速
- 缓存按语速分文件（`vo_12_s0p90.mp3`），**命中后用 ffprobe 核实际时长**（±0.03s 或 ±2%），超限就重合成；合成后打印「时长 vs 窗口」warning。缓存键带语速、文件名不带，正是「结尾突然变快」事故的根因（1.45× 混进了按 0.90× 记账的时间表）

## 6. BGM
mmx 1.0.29 无 music 子命令，音乐接口已对新客户下线 → 用本地合成（numpy 写旋律 + ffmpeg 合成）或免版权素材，不要依赖 API。

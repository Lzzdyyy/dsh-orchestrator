# 实测坑（真机踩过）

## MiniMax API
- 2068：档位/余额问题，不是 weekly；充值或升级后恢复。升级后 H3 按秒计 weekly（≈1.7 pp/s）
- 1026：内容审核，降低人群/挤压强度，改远景剪影或特写（来源为更早轮次，本批报告未复现）
- `video generate` 缺 `--prompt`、`video task get` 缺 `--task-id`、`vision describe` 缺 `--image` 都直接 code 2
- `video task get` 查 H3 任务必须带 `--model MiniMax-H3`，否则按 legacy V1 查、查不到
- `--dry-run` 零成本拿到请求体与互斥错误；mmx 对未知 flag 静默忽略（`--bogus-flag 1` exit 0），参数拼写不能靠退出码判断
- 全局 `--timeout` 默认 300s；10s/768P 实测 210–226s，长段显式加大或用 `--async`
- H3 768P 实出 1344×768；`--duration` 是名义值（10s→10.125s、15s→15.084s），拼接按 ffprobe 实测
- H3 `--resolution` 只有 768P / 2K，且默认 2K
- error code 2：H3 的 --first-frame 与 --reference-image 互斥
- image-01 的 --subject-ref 只能锁一张图，人物+道具无法同锁，道具必漂；改用 MiniMax-H3-Image 双 --image
- image-01 关键帧自带上下黑边 → 用 Pillow 扫纯黑行列裁切（`cropdetect` 对单帧静图不打印 crop）
- 参考图前 5 张免费，超出 $0.04/张
- mmx quota show 只给整数百分比；测单价用前后差值 + 保守上界
- mmx 1.0.29 无 music 子命令；音乐接口对新客户已下线（CN 410/2153）——BGM 不要依赖它，用本地合成或免版权素材
- `MINIMAX_API_KEY` 环境变量不是 mmx 的认证来源（1.0.29 实测），但可作为 `auth login --api-key` 的 key 来源；只有 env 时 `quota show` exit 3 `No credentials found`——要可用就登录落盘（env 需在宿主进程里，填完重启 DSH），或每条命令显式 `--api-key`
- `$env:MINIMAX_API_KEY` 可能为空而平台用户环境里有值（宿主环境快照启动时固定）：**仅 Windows** 回退读 `(Get-ItemProperty 'HKCU:\Environment' -Name MINIMAX_API_KEY -ErrorAction SilentlyContinue).MINIMAX_API_KEY`；**仅 macOS** 用 `launchctl getenv MINIMAX_API_KEY`（`launchctl setenv` 写入的值对同用户其它进程也可读，比 HKCU 更暴露）；其它平台无此项。别急着让用户注销重登——env 取不到就直接 `mmx auth login --api-key` 落 `~/.mmx/config.json`（这才是跨平台稳的路径，env 只当便利入口）
- 不带 `--region` 时 mmx 先做 global/cn 双区域探测，探测不通过 exit 1 且一个字节都不写；只给 `--api-key` 不给 `--region` 同样 exit 1 `Could not determine the API key region`——`auth login` 与逐次传 key 都要写 `--region=global|cn`

## 音频
- H3 原生音轨 mean 常在 −44…−52dB（各段差 20dB+），归一到 −28dB 等于抬 20–24dB，抬完听感偏薄
- 旁白缓存键与文件名都必须带语速（`vo_12_s0p90.mp3`）；命中后还要用 ffprobe 核实际时长（±2%）
- 字幕塞不进窗口时放宽窗口或缩文案；常态 0.88–1.05、末段 ≤1.05，不要 >1.1×

## 字幕
- 字体要拷到工程 `fonts/` 并用 `ass=...:fontsdir=fonts`、ffmpeg cwd=工程根；在 filtergraph 里写盘符绝对路径会 `Could not create a libass track`

## 质检
- blackdetect 报 0–0.125s 纯黑多是淡入首帧；淡入 ≥0.45s、淡出 1.0s

## 环境
- PowerShell 不展开 ~，一律用绝对路径
- pwsh 手敲含双引号的 node -e 会假失败，写成 .mjs 文件再跑
- ffmpeg 不要声明为包内 CLI：capability_pack 安装强制 --ignore-scripts，会让带 postinstall 下载二进制的包装成空壳；在任务目录 `npm i ffmpeg-static ffprobe-static --prefix tools` 更可靠

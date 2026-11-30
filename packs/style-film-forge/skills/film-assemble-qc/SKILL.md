---
name: film-assemble-qc
description: 拼接、跨段音频淡化、电平归一、字幕与自检（交付前必跑）
---

# film-assemble-qc — 拼接与质检

## 1. 拼接
- 视频 xfade 0.3s 叠化；音频 acrossfade 等功率交叉淡化；每段先 trim 再叠化
- **段起点 = Σ(已拼接段实测时长) − i×xfade**；等长段 = i×(实测段长−xfade)。`--duration` 只是名义值（H3 15s→15.084s、10s→10.125s），段长以 ffprobe 为准。例：7×4.0s + 4.3s 共 8 段、xfade 0.25 → 总长 30.55s，起点 0/3.75/7.50…
- 输入不是 1280×720：H3 768P 实出 1344×768，用 `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720` 归一
- 补拍/插段按实测时长插入后，后续每段起点、`vo_timing.json`、字幕**整体平移**（实测插段后全量 +9.825s）

## 2. 音频
- H3 各段原生音轨电平差异可达 20dB+ → 逐段归一（volume=<gain>dB 到目标 mean，如 −28dB）再拼
- **绝对电平很低**：H3 原生音轨 mean 常在 −44…−52dB，归一到 −28dB 等于抬 20–24dB（实测一段 −51.4dB → +23.4dB）；抬完听感偏薄，旁白必须 sidechain 让位，报告里写明听感
- 安静段加向上压缩抬地板，否则 silencedetect 过不了、接缝一跳一跳
- 旁白混音用 sidechaincompress 在旁白时压低音乐 6–10dB
- 禁止对原生音轨变速（atempo/asetrate/rubberband）；淡出只用 afade

## 3. 字幕
- 字体拷到工程 `fonts/`，filtergraph 用相对路径 + `fontsdir`，ffmpeg 的 cwd 设成工程根：`ass=subs.ass:fontsdir=fonts`。不要在 filtergraph 里写 `C:/Windows/Fonts/msyh.ttc`（盘符冒号要转义，直接用会 `Could not create a libass track`）
- 样式：叙事句 40px + 半透明底衬，主题句 44px 暖金色，`MarginV 54`；字幕与旁白同一份 `vo_timing.json`
- 烧录后抽帧做 VLM 转录回读，逐字一致才算过（实测 8/8）

## 4. 交付前自检
- 按 `references/qa-checklist.md` 逐项打勾
- ffprobe 时长、整片解码 exit 0、volumedetect mean −30..−10dB、silencedetect 无异常静音、blackdetect none、freezedetect none
- blackdetect 报 `black_start:0 black_end:0.125` 时先看是不是淡入首帧：淡入 ≥0.45s、淡出 1.0s 后误报消失（0.7s 淡入的头 0.125s 纯黑会触发）；否则裁掉起幅并在报告注明
- 抽帧核：每镜中部 1 帧 + 每接缝前后各 1 帧，拼 contact sheet，逐帧问「这镜讲什么、因果接不接」
- 音画同步抽检：1s 窗口音频 RMS 突变点 vs 画面动作点是否对齐
- 已知不足也要写进报告，不许静默带病交付

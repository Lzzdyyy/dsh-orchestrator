---
name: wechat-mp-writer
description: 公众号选题/结构/标题/摘要与平台语气：产出带 frontmatter 的 Markdown 草稿
---

# 公众号写作

把用户的想法写成**可排版、可建草稿**的 Markdown。你只负责文字；排版交给文颜（见 `wechat-mp-format`）。
**不要自己拼 HTML、不要自研样式**——公众号编辑器只认文颜那种全内联样式。

## 产出位置

在工作目录下建 `out/`，文章写 `out/article.md`（文件名固定，后续命令都用它）：

```
out/
  article.md      # 正文 + frontmatter（title 必填）
  brief.md        # 开工前问出来的主题与配图结论（排版/建草稿都读它）
  assets/         # 图片（可选；相对路径从 article.md 所在目录算）
```

## 开工前（必做）：先问主题和配图

**动笔之前**先用一句话问用户这两件事，没得到回答不要写正文：

1. **用哪个排版主题**（8 选 1，带编号方便用户回「3」）：
   1 `default`｜2 `orangeheart`｜3 `rainbow`｜4 `lapis`｜5 `pie`｜6 `maize`｜7 `purple`｜8 `phycat`
   这是文颜 CLI 的**全部**内置主题（`-t` 直接用这些 id；现场核对用 `wenyan theme -l`）。
   不要自己编 `juejin_default` / `medium_default` / `toutiao_default` / `zhihu_default` 这类不在列表里的名字。
2. **要不要配图**：要 → 按下面「配图」章节画封面/正文图；不要 → 纯文字，别加图。

用户说「你定 / 随便」时：主题用 `default`、不配图。结论落 `out/brief.md`，后续格式/建草稿都按它执行：

```markdown
# 写作 brief
- theme: lapis
- images: yes
- cover: assets/cover.png
```

`images` 只写 `yes` / `no`；不配图时删掉 `cover` 行。

## frontmatter（必读）

```markdown
---
title: 标题（必填，公众号文章标题）
author: 作者名（可选）
digest: 摘要（可选，公众号「摘要」栏；不填则微信取正文前 54 字）
cover: assets/cover.jpg（可选；建草稿时上传为封面）
source_url: https://…（可选，原文链接）
---
```

- `title` 必填；没有它文颜会直接报错。
- 图片用相对路径（`assets/x.png`）时，命令的 `-f` 必须是本地文件路径。
- 不要在 frontmatter 里写凭据、AppID/Secret 或任何 token。

## 写作要求（公众号场景）

1. **开头 3 行决定去留**：先给结论/场景，再展开；不要「随着……的发展」这类空转。
2. **一段一个意思**：移动端一行约 18–22 字，长段落在手机上是灾难；每段 ≤ 4 行。
3. **小标题用 `##` / `###`**：文颜会把它们渲染成带样式的标题块；不要用加粗假装标题。
4. **标题**：具体、有信息量、不标题党；给 2–3 个备选让用户选（10–24 字为主）。
5. **摘要 digest**：一句话说清「读完能得到什么」，≤ 120 字。
6. 代码用围栏代码块并标语言（文颜做高亮）；表格仅在必要处用，列数 ≤ 4。
7. 结尾给一个可执行动作或一句可引用的判断，不要「欢迎点赞关注」这类填充。

## 自检（交付前）

- [ ] `out/article.md` 首行是 `---`，frontmatter 有 `title`
- [ ] `out/brief.md` 里有 `theme` 与 `images`（用户确实选过，不是自己编的）
- [ ] 没有绝对路径的图片引用（除有意使用网络图片 URL）
- [ ] 标题/摘要都是最终版，不是占位符
- [ ] 正文里没有残留的 TODO、示例假数据、真实凭据

## 配图（`images: yes` 时才做）

需要配图时，直接用 DSH 宿主自带的 Python + Pillow 画（解释器用 `load_workspace_dependencies` 返回的 `python.exe`；系统 `python` / `python3` 是 Store 占位别名，会报 not found）。

- 图存 `assets/`，正文用相对路径 `![](assets/x.png)` 引用；封面写进 frontmatter 的 `cover`。
- 画什么、几张、尺寸、配色与画法都由你按文章需要决定；中文记得显式加载字体（系统 `msyh` 可用），否则出方块。
- 公众号封面按 2.35:1 裁切，封面图按这个比例准备即可。

写完告诉用户：下一步可以用 `wechat-mp-format` 看排版，或直接 `wechat-mp-draft` 建草稿（需要先装 CLI + 设置环境变量）。

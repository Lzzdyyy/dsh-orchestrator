---
name: film-consistency
description: 锁人物、锁道具、锁画风：三视图定妆 + 双参考图 + 风格审核闸门
---

# film-consistency — 一致性三件套

## 1. 人物定妆三视图
用 `MiniMax-H3-Image` 出 **1 张 1536×1024 横图**：正面/侧面/背面三联（竖图塞三联会挤压；人物与道具同尺寸），标出锚点（发型+发饰、围巾、包、鞋、每件衣服的颜色材质）。用户给了角色图就用用户的；没给就原创，不复刻受版权保护角色的正脸与标志性服装。加 `no hat, no headwear`。
要同时锁人物+道具的关键帧，两条 `--image` 一起给（picture 1 人物 / picture 2 道具）：

```
mmx image generate --model MiniMax-H3-Image --prompt "Picture 1 = 人物三视图，Picture 2 = 道具三视图；<本镜画面>" --image frames/char_ref.png --image frames/prop_ref.png --aspect-ratio 16:9 --out-dir frames
```

## 2. 道具定妆三视图
核心道具单独出 1 张（同样 1536×1024 横图）：正面/侧面/3/4 视、材质、颜色、尺寸参照（「掌心大小」比「一盏灯」有效）。描述逐字复用：形状 + 骨架方向 + 提梁有无 + 光色。

## 3. 画风锁定
锚定前缀逐字固定（按 `references/anchors-template.md` 的占位模板填，示例部分勿照搬）。用户指定某镜最对，就把它写进 anchors.md 作为基准帧。

## 4. 关键帧与审核闸门
- **先裁黑边**：image-01 出的关键帧常自带上下黑边，进审核/进视频前必须满幅 16:9。`cropdetect` 对单帧静图不打印 `crop=`，用 Pillow 扫纯黑行/列裁切，再 scale 回 1280×720（保留 raw 存档）。
- 每张关键帧先跑：

```
mmx vision describe --image frames/shotXX.jpg --prompt "<下面三问>"
```

  缺 `--image` 直接 code 2，别指望默认读当前目录。问题固定：
  1) STYLE: flat 2D cel animation with hand-drawn outlines and flat gouache colours, OR photorealistic/3D/oil-paint/film photo?
  2) CHARACTER: hair, headwear (hat?), scarf, bag, clothes?
  3) PROP: exact shape (upright oval/round/squat), ribs (vertical?), top handle, who holds it?
- 出现 photorealistic/3D/oil-paint → 重出。**硬伤重出按「镜」计 ≤5 次**（实测单镜用到 5 次）；「最多 2 次」只适用于纯审美追加。人物三件套或道具形状对不上 → 重出或改 prompt，不许凑合。全过才进视频。

## 5. 已知坑
- image-01 的 `--subject-ref` 只能锁一张图，人物+道具不可能同锁 → 改 `MiniMax-H3-Image` 双 `--image`（image-01 跑 10 次道具被画成矮圆柱铁皮灯、2 帧带乱码签名水印；换双参考 16 次后 8/8 过审）。出现铁皮灯/乱码签名水印直接重出，不占「审美重试」预算。
- 帽饰/发饰/背包颜色漂移靠逐字重复锚点压住。
- 远景只判形状/箍/光色，提梁只在近景判；审核加问「ribs vertical? any top handle?」——竹骨被判成 horizontal ribs、远景深色顶箍被判成小提梁属已知误读。其余重复出现的坑见 `references/pitfalls.md`。

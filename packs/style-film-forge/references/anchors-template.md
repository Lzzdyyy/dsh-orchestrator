# 画面稳定锚定 prompt 模板

> **通用模板**：把 `<...>` 占位符换成用户这次给的元素，画风前缀定下来后逐字复用。各节末尾的「片例」是某一部片子的实际填法，**勿照搬**——照抄会把所有片子固定成同一题材。

## 画风前缀（逐字固定）
`<风格类型>`，`<媒介/画法>`，`<颜色体系>`，`<线条/笔触>`，`<阴影处理>`，`<年代/参考流派>`，no photorealistic, no 3D render, no volumetric light, no oil-paint texture

片例：Japanese anime film still, hand-drawn 2D cel animation, flat matte gouache colors, clean hand-drawn outlines, hard-edged shadows, 1990s anime background art, no photorealistic 3D, no volumetric light, no oil-paint texture, no 3D render

## 主角锚点（逐字复用于每条 prompt）
`<年龄/身份>`，`<发型>`+`<发饰>`，`<围巾/领口>`，`<包/配饰>`，`<上衣>`，`<下装>`，`<鞋袜>`；`<禁止项>`。

片例：约十岁女孩，齐耳深褐短发+两枚小发夹，红褐色粗针围巾绕两圈，土黄旧帆布斜挎包，米白衬衫，脏蓝背带裙，白色短袜，棕色系带短靴；no hat, no headwear。

## 道具锚点
`<形状>`，`<骨架/结构方向>`，`<箍/边>`，`<提梁有无>`，`<尺寸参照（如「掌心大小」）>`，`<光色>`。

片例：竖椭圆纸笼，纵向竹骨，上下深色箍，无提梁，掌心大小，琥珀暖光。

## 镜头运动词汇
`<缓推 slow push-in>` / `<微漂 slight drift>` / `<横移跟拍 lateral tracking>` / `<静机广角 static wide>` / `<极慢推近 very slow dolly-in>`

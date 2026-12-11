// 工具层共享的纯常量与小工具（零业务、无运行期状态、不碰台账/宿主能力）。
//
// 为什么单列：状态集合与文案小工具被多个工具文件共用，各写一份会漂移（RESUME_STATUS 曾多写一个死状态）。
// 纪律：这里只放「不依赖注入 / 不读全局」的东西；一切运行期能力（db / log / config / dispatcher / …）
// 只从 `deps` 取，不在工具文件里 import 宿主服务。

import { statusLabel } from '../../../kernel/src/state.ts'
import { statusSet } from '../../../kernel/src/status-facts.ts'
// 摘要工具的唯一实现在 `src/deps.js`（那边默认上限 100）；这里保留工具层口径 40，
// 所以必须显式转发 max——直接 re-export 会把 `task_list` 的截断从 40 字放宽到 100 字。
import { short as shortText } from '../../../runtime/src/deps.ts'

// 状态集合一律从 status-facts 派生（唯一事实源）。这里的名字只是「本文件怎么问」，
// 内容不再各写一份——0.19.x 的 `RESUME_STATUS` 就多写了一个永远进不去的 'failed'（死分支）。
export const ACTIVE_STATUS = statusSet('active')
export const WAITING_STATUS = statusSet('waiting')
// 可续派（追问）的状态：必须有活着的子会话可投递。delivered 是「已交付待确认」的追问窗口。
// 注意 `resumable` ≠ `followup`：running 上续派不改状态（否则会撞 `running → running`）。
export const RESUME_STATUS = statusSet('resumable')
export const TERMINAL_STATUS = statusSet('terminal')

export const labelOf = statusLabel
export const short = (value: unknown, max = 40): string => shortText(value, max)

// 预设内的工具收窄：两种形态，都只靠 `ctx.tools.restrict({ deny })`（不用 allow）。
//
// 平台契约（docs/probes/preset-scope-restrict.mjs，真机 ToolsService 实验可复现）：
// - 预设 scope 里 `tools.restrict({ allow })` 会把**同一 scope 注册的工具**（如
//   `ask_user_question`）一起遮掉：agent 视图沿 scope 链取交集，预设自己的工具也在链上。
// - 同一 scope 里 `restrict` 又不允许 allow 出现非全局工具名（抛 `unknown global tool`）。
// 所以「allow 名单」在预设层只能用补集表达：deny 掉所有**已注册的全局工具**中不在 allow 名单里的项；
// 预设自己挂的工具不受影响。
//
// 两种形态（config 里二选一）：
//   1. `allow`（保留式）：deny 掉不在名单里的已注册全局工具。allow 必须显式非空。
//      0.26.0 起**本插件的两个预设都不再用它**（协调者改为遮挡式，见下）；保留形态只为兼容旧 profile
//      与 docs/probes 的语义实验，别再往新配置里用。
//   2. `deny`（遮挡式，五个角色预设同形）：只 deny 点名的全局工具，其余原样继承。
//      - 只读角色（协调者 / 探索者 / 计划者 / 验收者）共用一份名单：写与 Shell 工具、终端类、
//        wait_agent、working_directory、plugin_manager；验收者去掉自身挂载的 bash / pwsh。
//        名单本身在 cordis.patch.yml 里只写一次（YAML 锚点 &readOnlyDeny），不在这里再抄。
//      - 只读靠**挂载面**（`tool-fs` 不注册 write/edit/apply_patch、不挂 Shell）+ 这份名单；
//        运行期 `tools.guard` 不再重复这些名字。
//      - 助理：同名单再加 orch_mode 与 team_task_*。
//      都不用 allow 补集：那需要把平台所有全局工具名抄全，漏一个 = 悄悄少一个工具。
//
// `keep`（仅遮挡式）：正向声明「这些全局工具必须对该会话**出生即可用**」
//   （协调者声明 7 个全局工具；子会话声明只读的 `context`、`task_query`、`task_report` 与可写的 `memory_note`）。
//   - keep 永不被 deny（与 deny 名单重叠是配置错误，直接抛）；
//   - 挂载后随 `tools/change` 校验一次可见性：确认到就写一条 `preset.keep` 审计 + logger.info；
//     还没注册就先静默（全局工具可能比预设挂得晚），缺了不抛——可见性由平台真值决定，本模块只声明并留痕。
//   - **keep-only 合法**（deny 为空、只给 keep）：语义是「不遮任何工具，只做正向可见性声明」。
//     子会话预设就走这个形态——没有该遮的全局工具，又需要声明「出生即可用」。
//   - allow 模式不需要 keep（allow 名单本身就是保留声明），给了就是配置错误。
//
// 时序：预设是 profile 加载时 eager 挂载的，我们的 `task_*` 可能还没注册。
// - DSH 0.2.x：`view()` 列出当前已知全局工具，但 `restrict` 拒绝未知名字，所以在
//   `tools/change` 上增量补 deny（只 deny 新出现的命中项），不硬抛、不削成空表。
// - DSH 0.3.0 起：`view()` 移除，`restrict` 接受尚未注册的 deny 名字，一次挂上即可覆盖
//   后续注册；allow 仍要求名字已经继承（自己的工具不能列进来）。
//
// 审计：平台 `ctx.logger.info` 在隔离 profile 里不一定落盘，所以同时写插件自己的
// `$DSH_HOME/state/orchestrator/logs/orchestrator-*.jsonl`，真机可查。
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-orchestrator-preset-tools'
export const inject: string[] = ['tools']

/** PTC 模式的保留传输工具，平台禁止出现在 restrict 里。 */
const RUN_CODE = 'run_code'

/** 插件日志目录与 index.ts 保持一致。 */
const stateDir = (): string => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'state', 'orchestrator')

/** 预设 scope 的 `tools` 服务面（`view` 只存在于 DSH 0.2.x；`restrict` 返回撤销函数）。 */
export interface PresetToolsService {
  view?: () => { restrictableNames: ReadonlySet<string> }
  restrict: (options: { allow?: string[]; deny?: string[] }) => () => void
}

/** 预设 scope 的 `ctx` 面（logger 只用来留痕，缺失时审计仍走文件日志）。 */
export interface PresetToolsContext {
  tools: PresetToolsService
  logger?: { info?: (message: string) => unknown }
  on: (event: string, handler: () => void) => () => void
  effect: (register: () => () => void) => unknown
}

/** 预设行配置（`stateDir` 可注入：测试传临时目录，别改 process.env）。 */
export interface PresetToolsConfig {
  allow?: unknown
  deny?: unknown
  keep?: unknown
  stateDir?: string | (() => string)
}

/** 名单归一：只留非空字符串并按首次出现去重。 */
const nameList = (value: unknown): string[] => {
  const out: string[] = []
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '' || out.includes(text)) continue
    out.push(text)
  }
  return out
}

/**
 * 收窄当前 scope 的全局工具。
 * @param ctx - 预设 scope 的上下文（`ctx.tools` 已注入）
 * @param config - `{ allow: string[] }`（保留式）或 `{ deny: string[], keep?: string[] }`（遮挡式）
 */
export function apply(ctx: PresetToolsContext, config: PresetToolsConfig = {}): void {
  const allow = new Set(nameList(config.allow))
  const deny = new Set(nameList(config.deny))
  const keep = new Set(nameList(config.keep))
  if (allow.size > 0 && deny.size > 0) {
    throw new Error('preset-tools: allow（保留式）与 deny（遮挡式）只能二选一，不要同时给')
  }
  if (allow.size === 0 && deny.size === 0 && keep.size === 0) {
    throw new Error('preset-tools: 必须给 allow（保留式）或 deny / keep（遮挡式）名单（空名单会让工具表要么全空要么全开）')
  }
  // keep-only 也算遮挡式：不遮任何工具，只做「出生即可用」的正向声明（子会话预设就是这一形态）。
  const mode: 'allow' | 'deny' = allow.size > 0 ? 'allow' : 'deny'
  if (mode === 'allow' && keep.size > 0) {
    throw new Error('preset-tools: keep 只用于遮挡式（deny）；保留式（allow）的名单本身就是保留声明')
  }
  const conflict = [...keep].filter(item => deny.has(item))
  if (conflict.length > 0) {
    throw new Error(`preset-tools: deny 与 keep 冲突（同一个工具不能既遮掉又要求可见）：${conflict.join('、')}`)
  }
  const denied = new Set<string>()
  const kept = new Set<string>()
  const lifts: Array<() => void> = []
  const legacyView = typeof ctx.tools.view === 'function' ? ctx.tools.view : undefined
  const scopedLifted = { allow: false, deny: false, keep: false }
  const resolveLogDir = (): string => typeof config.stateDir === 'function' ? config.stateDir() : (config.stateDir ?? stateDir())
  const audit = (event: string, fresh: unknown): void => {
    // 审计日志失败不能打断预设挂载。
    try {
      const dir = join(resolveLogDir(), 'logs')
      mkdirSync(dir, { recursive: true })
      const at = new Date().toISOString()
      appendFileSync(join(dir, `orchestrator-${at.slice(0, 10)}.jsonl`), `${JSON.stringify({ at, event, detail: { tools: fresh } })}\n`)
    } catch { /* 忽略 */ }
  }
  /** DSH 0.3.0+：没有名字视图，deny 一次点名即可（平台允许未知名字），allow 直接交给 restrict。 */
  const syncScoped = (): void => {
    if (mode === 'allow') {
      if (scopedLifted.allow) return
      // 先置位再 restrict：平台在 restrict 内同步发 `tools/change`，置位晚一步就会重入成死循环。
      scopedLifted.allow = true
      const allowNames = [...allow].filter(item => item !== RUN_CODE)
      lifts.push(ctx.tools.restrict({ allow: allowNames }))
      ctx.logger?.info?.(`preset-tools: allow ${allowNames.join(', ')}`)
      audit('preset.allow', allowNames)
      return
    }
    if (!scopedLifted.deny) {
      scopedLifted.deny = true
      const denyNames = [...deny].filter(item => item !== RUN_CODE)
      if (denyNames.length > 0) {
        lifts.push(ctx.tools.restrict({ deny: denyNames }))
        ctx.logger?.info?.(`preset-tools: deny ${denyNames.join(', ')}`)
        audit('preset.deny', denyNames)
      }
    }
    // 0.3.0 不再暴露当前 scope 的名字视图，keep 只留「声明 + 审计」，可见性由平台真值决定。
    if (keep.size > 0 && !scopedLifted.keep) {
      scopedLifted.keep = true
      const keptNames = [...keep]
      ctx.logger?.info?.(`preset-tools: keep ${keptNames.join(', ')}`)
      audit('preset.keep', keptNames)
    }
  }
  const sync = (): void => {
    if (legacyView === undefined) {
      syncScoped()
      return
    }
    const known = legacyView().restrictableNames
    // 保留式：deny 补集；遮挡式：只 deny 点名的（都只对「当前已注册的全局工具」生效）。
    const fresh = mode === 'allow'
      ? [...known].filter(item => !allow.has(item) && !denied.has(item) && item !== RUN_CODE)
      : [...known].filter(item => deny.has(item) && !denied.has(item))
    if (fresh.length > 0) {
      for (const item of fresh) denied.add(item)
      lifts.push(ctx.tools.restrict({ deny: fresh }))
      // 审计：记下实际被 deny 的工具；后续 tools/change 补的批次也逐条记录。
      ctx.logger?.info?.(`preset-tools: deny ${fresh.join(', ')}`)
      audit('preset.deny', fresh)
    }
    if (mode !== 'deny' || keep.size === 0) return
    // keep 声明：只报「新确认可见」的，未注册的先等 tools/change（全局工具注册晚于预设是常态）。
    const confirmed = [...keep].filter(item => known.has(item) && !denied.has(item) && !kept.has(item))
    if (confirmed.length === 0) return
    for (const item of confirmed) kept.add(item)
    ctx.logger?.info?.(`preset-tools: keep ${confirmed.join(', ')}`)
    audit('preset.keep', confirmed)
  }
  const off = ctx.on('tools/change', sync)
  ctx.effect(() => () => {
    off()
    for (const lift of lifts.splice(0)) lift()
  })
  sync()
}

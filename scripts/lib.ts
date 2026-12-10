// scripts/ 共享底座：仓库根、package.json 读取、「被 node 直接跑」判定、`--flag` 解析。
//
// 为什么抽出来：scripts/ 下每个脚本都各抄了一份「算仓库根 / 读 package.json / 判断是不是自己被 node
// 直接跑 / 扫一遍 argv」——ROOT 六种写法、main 守卫两种写法、package.json 读了四遍。口径要改
// （比如 Windows 下的路径）就得改六遍，抄错一处就是发版时才炸。这里只收**行为已经稳定、且与原写法
// 逐字等价**的那几行：各脚本的默认值、报错文案、退出码与导出名一律留在调用方，diff 只删重复。
//
// 不收业务逻辑：`workspace-index.ts` 没有可复用片段（运行时被 src/task/create-receipt.ts 调），
// 保持原样不动。
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 仓库根（= scripts/ 的上一级）。与各脚本原来的 `fileURLToPath(new URL('..', import.meta.url))` 逐字等价。 */
export const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** package.json 的读取面：仓库自有文件，按脚本真实用到的字段收窄，其余键原样保留。 */
export interface PackageManifest {
  name?: string
  version?: string
  files?: string[]
  repository?: { url?: string }
  [key: string]: unknown
}

/** 同步读 + 解析 package.json（check-docs / release-assets 用；root 可注入，夹具目录也能读）。 */
export function readPackageJsonSync(root: string = ROOT): PackageManifest {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest
}

/** 异步读 + 解析 package.json（check-version / mirror-sync 用）。 */
export async function readPackageJson(root: string = ROOT): Promise<PackageManifest> {
  return JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as PackageManifest
}

/**
 * 「这个脚本是被 node 直接跑的」——按脚本文件名后缀判定。
 * 被单测 import 时 argv[1] 是测试文件，不会命中，所以脚本的 main() 不会在 import 时跑。
 */
export function isMainScript(fileName: string): boolean {
  return typeof process.argv[1] === 'string' && process.argv[1].endsWith(fileName)
}

/** 「这个模块是被 node 直接跑的」——按模块 URL 精确判定（调用方传自己的 `import.meta.url`）。 */
export function isMainModule(moduleUrl: string): boolean {
  return process.argv[1] !== undefined && moduleUrl === pathToFileURL(process.argv[1]).href
}

/** 一个 `--flag` 的规格。 */
export interface FlagEntry {
  key: string
  value?: unknown
  then?: () => void
}

/**
 * 扫一遍 `--flag` / `--key <值>`，把结果填进 defaults 的副本。spec 把参数名映射成：
 *   - `{ key, value }`（value 不是函数）= 固定值开关（`true` 开 / `false` 关）；
 *   - `{ key, value: 转换函数 }` = 带值参数，值取下一个 argv 并过一遍转换函数（如 `Number`）；
 *   - `{ key }`（无 value）= 带值参数，值原样取下一个 argv（缺值时就是 undefined，与原写法一致）；
 *   - `then`（可选）= 命中后立刻执行的副作用（`--help` 打印用法并退出就靠它）。
 * 未知参数交给 `onUnknown(arg)`：抛错还是打印后退出由调用方决定——报错文案不统一收在这里。
 */
export function parseFlags<T extends Record<string, unknown>>(
  argv: string[],
  spec: Record<string, FlagEntry>,
  defaults: T,
  onUnknown: (arg: string) => void,
): T {
  const options: Record<string, unknown> = { ...defaults }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    // hasOwn 而不是 spec[arg]：否则 `--toString` 这类参数会命中原型链上的东西，被当成已知开关。
    const entry = Object.hasOwn(spec, arg) ? spec[arg] : undefined
    if (entry === undefined) {
      onUnknown(arg)
      continue
    }
    if (typeof entry.value === 'function') {
      options[entry.key] = (entry.value as (raw: string | undefined) => unknown)(argv[++index])
    } else if (entry.value === undefined) {
      options[entry.key] = argv[++index]
    } else {
      options[entry.key] = entry.value
    }
    if (entry.then !== undefined) entry.then()
  }
  // defaults 的键集合就是调用方声明的参数面；值由 spec 的开关/转换函数决定。
  return options as T
}

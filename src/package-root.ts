// 包根解析：源码与发布产物共用同一份包内资源（skills/、packs/、scripts/）。
//
// 源码在 `src/**`、`pnpm run build:server` 的产物在 `lib/src/**`——两者到包内资源的相对层级不同，
// 直接写 `new URL('../skills/', import.meta.url)` 在产物里会落到 `lib/skills/`（不存在）。
// 按「最近的含 package.json 的祖先」定位包根，本地 `.ts` 运行与 npm 包的 `lib/` 产物都指向同一处，
// 因此 `files` 不需要为产物再复制一份资源目录。
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * 包根目录 URL（从 `from` 向上找到最近的 `package.json`）。
 * @param from - 起点（默认本模块的 `import.meta.url`）
 */
export function packageRootUrl(from: string | URL = import.meta.url): URL {
  let dir = dirname(fileURLToPath(from))
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return new URL('.', pathToFileURL(join(dir, 'package.json')))
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`找不到包根（package.json）：${String(from)}`)
    dir = parent
  }
}

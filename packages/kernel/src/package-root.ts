// 包根解析：源码与发布产物共用同一份包内资源（skills/、packs/、scripts/）。
//
// 源码在 `src/**`、`pnpm run build:server` 的产物在 `lib/src/**`——两者到包内资源的相对层级不同，
// 直接写 `new URL('../skills/', import.meta.url)` 在产物里会落到 `lib/skills/`（不存在）。
//
// P1 起优先向上找根标记 `.dsh-package-root`：workspace 子包（`packages/kernel`）也有自己的
// `package.json`，只按「最近 package.json」会把包根解析到子包，导致 `skills/`、`packs/`、`scripts/`
// 全部错位。标记随 `files` 发布；找不到标记时回退到最近的 `package.json`，保持旧安装形态可用。
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT_MARKER = '.dsh-package-root'

/**
 * 包根目录 URL（从 `from` 向上找 `.dsh-package-root`，找不到再回退最近的 `package.json`）。
 * @param from - 起点（默认本模块的 `import.meta.url`）
 */
export function packageRootUrl(from: string | URL = import.meta.url): URL {
  let dir = dirname(fileURLToPath(from))
  let fallback: string | undefined
  for (;;) {
    if (existsSync(join(dir, ROOT_MARKER))) return new URL('./', pathToFileURL(join(dir, ROOT_MARKER)))
    if (fallback === undefined && existsSync(join(dir, 'package.json'))) fallback = dir
    const parent = dirname(dir)
    if (parent === dir) {
      if (fallback !== undefined) return new URL('./', pathToFileURL(join(fallback, 'package.json')))
      throw new Error(`找不到包根（.dsh-package-root 或 package.json）：${String(from)}`)
    }
    dir = parent
  }
}

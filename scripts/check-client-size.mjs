// 只报告 dist/client.js 的原始字节数，不含 sourcemap。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ROOT, isMainScript } from './lib.mjs'

async function main() {
  let bytes
  try {
    bytes = (await readFile(join(ROOT, 'dist', 'client.js'))).byteLength
  } catch (error) {
    console.error(`dist/client.js 读取失败（${error.code ?? error.message}）：先跑 \`pnpm run build\``)
    process.exitCode = 1
    return
  }
  if (bytes === 0) {
    console.error('dist/client.js 为空：先跑 `pnpm run build`')
    process.exitCode = 1
    return
  }
  console.log(`dist/client.js：${bytes} 字节`)
}

if (isMainScript('check-client-size.mjs')) await main()

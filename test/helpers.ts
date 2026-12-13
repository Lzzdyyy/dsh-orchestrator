// 测试共享夹具：v1 收敛后只剩临时目录。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 建一个隔离临时目录并返回路径。 */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

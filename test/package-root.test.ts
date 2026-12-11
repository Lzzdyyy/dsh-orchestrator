import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packageRootUrl } from '../packages/kernel/src/package-root.ts'
import { ROOT } from '../scripts/lib.ts'

const rootOf = (from: URL): string => resolve(fileURLToPath(packageRootUrl(from)))

test('从 workspace 子包源码与仓库根入口都解析到仓库根标记', () => {
  assert.equal(rootOf(pathToFileURL(join(ROOT, 'packages/kernel/src/probe.ts'))), resolve(ROOT))
  assert.equal(rootOf(pathToFileURL(join(ROOT, 'index.ts'))), resolve(ROOT))
})

test('没有根标记时回退最近的 package.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-package-root-'))
  try {
    writeFileSync(join(dir, 'package.json'), '{"name":"fallback-fixture"}\n')
    assert.equal(rootOf(pathToFileURL(join(dir, 'src/deep/probe.ts'))), resolve(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

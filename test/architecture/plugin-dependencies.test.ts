// 安装期自动补齐的前提：dsh-auto-memory 必须是正式 dependencies。
// `dsh plugin add` 底层透传 `pnpm add`（不加 --no-deps/--ignore-scripts/--prod），
// 声明成 peerDependencies 不会随插件装进 profile，声明成 dependencies 才会。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../../scripts/lib.ts'

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

test('package.json 把 dsh-auto-memory 声明为安装期依赖', () => {
  const range = pkg.dependencies?.['dsh-auto-memory']
  assert.ok(range !== undefined, 'dependencies 缺少 dsh-auto-memory（不会随插件安装进 profile）')
  assert.match(range, /^\^?1\./, `依赖版本范围应覆盖 1.x，实际 ${range}`)
  assert.equal(pkg.peerDependencies?.['dsh-auto-memory'], undefined, '不要用 peerDependencies 声明：它不会随插件安装')
})

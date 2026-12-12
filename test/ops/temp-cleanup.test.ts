import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { canSpawnWithPipes, PIPE_SPAWN_SKIP_REASON, waitUntil } from '../helpers.ts'

const helpersUrl = new URL('../helpers.ts', import.meta.url).href
const ledgerUrl = new URL('../../packages/runtime-core/src/ledger.ts', import.meta.url).href

test('测试造的临时目录在进程退出后不留垃圾（含仍被台账句柄占用的）', async t => {
  if (!canSpawnWithPipes()) return t.skip(PIPE_SPAWN_SKIP_REASON)
  // 子进程里造一个临时目录并开着台账不关：退出那一刻文件仍被句柄占着，Windows 上本进程删不掉。
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    [
      `import { tempDir } from ${JSON.stringify(helpersUrl)}`,
      `import { openLedger } from ${JSON.stringify(ledgerUrl)}`,
      `const dir = tempDir('orch-cleanup-probe-')`,
      'openLedger(dir)',
      'console.log(dir)',
    ].join(';'),
  ], { stdio: 'pipe', encoding: 'utf8', timeout: 30_000 })
  assert.equal(child.status, 0, `子进程没跑完：${child.stderr}`)
  const dir = child.stdout.trim()
  try {
    await waitUntil(() => !existsSync(dir), { timeoutMs: 15_000, label: '临时目录清理' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

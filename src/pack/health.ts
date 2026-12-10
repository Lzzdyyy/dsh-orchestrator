// 能力包健康检查（计划 §7.2）：三组 soft/硬检查，结果写 `.state/health.json` 并给面板/工具。
//
// - files：技能与 references 真在磁盘上（硬检查；缺了就是包坏了）；
// - env：只查存在性（soft：未设置不判包失败，包会话仍可写文章）；
// - command：CLI 是否 installed（soft：未装不下判包失败，只显示 cli: unavailable）。
//
// 不执行任何 CLI（`--version` 在安装校验时已跑过）：面板轮询要便宜、可预期，
// 也不该在「只打开面板」时起子进程。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { envPresence } from './env.ts'
import { defaultHealth, type PackManifest } from './manifest.ts'

/** 单条健康检查结果（`outcome` 是唯一判别：通过 / 缺项 / CLI 状态）。 */
export type HealthCheck =
  | { id: string; kind: string; soft: boolean; ok: boolean; outcome: 'pass' }
  | { id: string; kind: string; soft: boolean; ok: boolean; outcome: 'missing'; missing: string[] }
  | { id: string; kind: string; soft: boolean; ok: boolean; outcome: 'command'; status: string }

/** 一次健康检查的汇总快照（内部真源）。 */
export interface PackHealth {
  id: string
  at: number
  ok: boolean
  checks: HealthCheck[]
}

/** 面板 / health.json 的检查行：线格式仍是扁平的 `id/kind/soft/ok/missing?/status?`。 */
export interface HealthCheckView {
  id: string
  kind: string
  soft: boolean
  ok: boolean
  missing?: string[]
  status?: string
}

/** 面板 / health.json 的健康汇总（`healthView()` 的产物）。 */
export interface PackHealthView {
  id: string
  at: number
  ok: boolean
  checks: HealthCheckView[]
}

/** 摘掉内部判别字段 `outcome`：落盘与下发的键、顺序、值逐字不变。 */
export function healthView(health: PackHealth): PackHealthView {
  return {
    id: health.id,
    at: health.at,
    ok: health.ok,
    checks: health.checks.map(check => {
      if (check.outcome === 'missing') return { id: check.id, kind: check.kind, soft: check.soft, ok: check.ok, missing: check.missing }
      if (check.outcome === 'command') return { id: check.id, kind: check.kind, soft: check.soft, ok: check.ok, status: check.status }
      return { id: check.id, kind: check.kind, soft: check.soft, ok: check.ok }
    }),
  }
}

/** 安装器只暴露 statusOf 给健康检查（避免与 install.ts 循环依赖）。 */
export interface HealthInstaller {
  statusOf: (manifest: PackManifest, cliId: string) => { status?: string }
}

export function checkPackHealth({
  manifest,
  packRoot,
  id,
  installer,
  env = process.env,
  persistedEnv,
  exists = existsSync,
  now = Date.now,
}: {
  manifest: PackManifest
  packRoot: string
  id: string
  installer?: HealthInstaller
  env?: Record<string, string | undefined>
  persistedEnv?: (ref: string) => boolean
  exists?: (path: string) => boolean
  now?: () => number
}): PackHealth {
  const declared = Array.isArray(manifest.health) && manifest.health.length > 0 ? manifest.health : defaultHealth(manifest)
  const checks: HealthCheck[] = []
  for (const item of declared) {
    const spec: Record<string, unknown> = item.spec ?? {}
    if (item.kind === 'files') {
      const paths = Array.isArray(spec.paths) ? spec.paths : []
      const missing = paths.filter(path => !exists(join(packRoot, String(path))))
      checks.push(missing.length === 0
        ? { id: item.id, kind: item.kind, soft: item.soft === true, ok: true, outcome: 'pass' }
        : { id: item.id, kind: item.kind, soft: item.soft === true, ok: false, outcome: 'missing', missing: missing.map(String) })
    } else if (item.kind === 'env') {
      const refs = Array.isArray(spec.refs) ? spec.refs : []
      const missing = refs.filter(ref => !envPresence(ref, env, { persistedEnv }).set)
      checks.push(missing.length === 0
        ? { id: item.id, kind: item.kind, soft: item.soft !== false, ok: true, outcome: 'pass' }
        : { id: item.id, kind: item.kind, soft: item.soft !== false, ok: false, outcome: 'missing', missing: missing.map(String) })
    } else if (item.kind === 'command') {
      const cli = manifest.cli[0] as PackManifest['cli'][number] | undefined
      const status = cli === undefined || installer === undefined
        ? (cli === undefined ? 'installed' : 'unknown')
        : (installer.statusOf(manifest, cli.id).status ?? 'unknown')
      checks.push({ id: item.id, kind: item.kind, soft: item.soft !== false, ok: status === 'installed', outcome: 'command', status })
    }
  }
  return {
    id,
    at: now(),
    ok: checks.every(check => check.ok === true || check.soft === true),
    checks,
  }
}

/** 健康结果压成一行（工具/面板文案共用）。 */
export function healthLine(health: PackHealth | undefined | null): string {
  if (health === undefined || health === null) return '健康：未检查'
  const bad = health.checks.filter(check => check.ok !== true && check.soft !== true)
  const warn = health.checks.filter(check => check.ok !== true && check.soft === true)
  const parts: string[] = []
  if (bad.length > 0) parts.push(`失败 ${bad.map(check => check.id).join('、')}`)
  if (warn.length > 0) parts.push(`待处理 ${warn.map(check => `${check.id}${check.outcome === 'missing' ? `（缺 ${check.missing.join('/')}）` : ''}`).join('、')}`)
  if (parts.length === 0) return '健康：全部通过'
  return `健康：${parts.join('；')}`
}

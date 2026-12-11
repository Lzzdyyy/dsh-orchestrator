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

/** 单条健康检查结果（落盘 / 面板的线格式：`missing` 与 `status` 按 kind 出现）。 */
export interface HealthCheck { id: string; kind: string; soft: boolean; ok: boolean; missing?: string[]; status?: string }

/** 一次健康检查的汇总快照（`health.json` 与面板共用同一形状）。 */
export interface PackHealth { id: string; at: number; ok: boolean; checks: HealthCheck[] }

/** 安装器只暴露 statusOf 给健康检查（避免与 install.ts 循环依赖）。 */
export interface HealthInstaller { statusOf: (manifest: PackManifest, cliId: string) => { status?: string } }

/** `checkPackHealth` 的可注入依赖（exists/env/now 供测试覆盖）。 */
interface CheckPackHealthOptions {
  manifest: PackManifest; packRoot: string; id: string; installer?: HealthInstaller
  env?: Record<string, string | undefined>; persistedEnv?: (ref: string) => boolean
  exists?: (path: string) => boolean; now?: () => number
}

export function checkPackHealth({ manifest, packRoot, id, installer, env = process.env, persistedEnv, exists = existsSync, now = Date.now }: CheckPackHealthOptions): PackHealth {
  const declared = Array.isArray(manifest.health) && manifest.health.length > 0 ? manifest.health : defaultHealth(manifest)
  const checks: HealthCheck[] = []
  for (const item of declared) {
    const spec: Record<string, unknown> = item.spec ?? {}
    if (item.kind === 'files') {
      const paths = Array.isArray(spec.paths) ? spec.paths : []
      const missing = paths.filter(path => !exists(join(packRoot, String(path))))
      checks.push({ id: item.id, kind: item.kind, soft: item.soft === true, ok: missing.length === 0, ...(missing.length === 0 ? {} : { missing: missing.map(String) }) })
    } else if (item.kind === 'env') {
      const refs = Array.isArray(spec.refs) ? spec.refs : []
      const missing = refs.filter(ref => !envPresence(ref, env, { persistedEnv }).set)
      checks.push({ id: item.id, kind: item.kind, soft: item.soft !== false, ok: missing.length === 0, ...(missing.length === 0 ? {} : { missing: missing.map(String) }) })
    } else if (item.kind === 'command') {
      const cli = manifest.cli[0] as PackManifest['cli'][number] | undefined
      const status = cli === undefined || installer === undefined
        ? (cli === undefined ? 'installed' : 'unknown')
        : (installer.statusOf(manifest, cli.id).status ?? 'unknown')
      checks.push({ id: item.id, kind: item.kind, soft: item.soft !== false, ok: status === 'installed', status })
    }
  }
  return { id, at: now(), ok: checks.every(check => check.ok === true || check.soft === true), checks }
}

/** 健康结果压成一行（工具/面板文案共用）。 */
export function healthLine(health: PackHealth | undefined | null): string {
  if (health === undefined || health === null) return '健康：未检查'
  const bad = health.checks.filter(check => check.ok !== true && check.soft !== true)
  const warn = health.checks.filter(check => check.ok !== true && check.soft === true)
  const parts: string[] = []
  if (bad.length > 0) parts.push(`失败 ${bad.map(check => check.id).join('、')}`)
  if (warn.length > 0) parts.push(`待处理 ${warn.map(check => `${check.id}${check.missing ? `（缺 ${check.missing.join('/')}）` : ''}`).join('、')}`)
  if (parts.length === 0) return '健康：全部通过'
  return `健康：${parts.join('；')}`
}

/**
 * 能力包面板（0.32.0 / P4）。
 *
 * 为什么是独立面板 key 而不是塞进工作台：能力包是「另一类东西」——它不是任务台账的一部分，
 * 也不该出现在任务筛选/排期里；独立 main panel（侧栏「能力包」）让边界一眼可见。
 *
 * 数据：`pack-snapshot`（只读投影，15s 轮询；不写盘、不 spawn）。写动作只有四个窄口：
 * 开包会话 / 装卸载 CLI / 环境变量 / 删除用户包 —— 每个都由宿主侧再判 confirm（按钮不是授权）。
 *
 * 安全：环境变量的值只在本组件的 input state 里存在，提交后立刻清空；面板从不显示值、
 * 不显示长度、不写日志；「复制设置命令」复制的是带 `<你的值>` 占位符的命令。
 *
 * React 直接从宿主平台模块表 import（构建里 react 是 external，见 vite.client.config.mjs）；
 * 组件本身就是函数，不需要再包一层工厂。
 */
import { errorMessageOf } from './error-text.ts'
import type { PackCli, PackEnvRow, PackHealth, PackPlan, PackRowView, PackSkillRow, PackSnapshotBody } from './api.ts'
import { useEffect, useRef, useState } from 'react'
import {
  copyPackEnvCommand, deletePack, installPackCli, openPackSession, readPackSnapshot, setPackEnv, uninstallPackCli,
} from './api.ts'
import { PACK_POLL_MS } from './constants.ts'
import { openSessionWhenReady } from './open-session.ts'
import { Badge, Banner, Chip, EmptyState, Icon, SkeletonList } from './ui.tsx'

const STATUS_LABEL: Readonly<Record<string, string>> = {
  installed: '已安装',
  'not-installed': '未安装',
  outdated: '可升级',
  failed: '安装失败',
  broken: '入口缺失',
  uninstalled: '已卸载',
  unknown: '未知',
}

// 健康状态按「硬失败 / 软待处理 / 全通过」三档收口，和 src/pack/health.js 的 healthLine 同口径。
// 面板只展示结论；完整检查文案仍放在 title 里，避免长句把卡头撑成一条横幅。
const healthOfPack = (health: PackHealth | null | undefined) => {
  if (health === undefined || health === null || Array.isArray(health.checks) !== true) {
    return { tone: 'muted', label: '未检查' }
  }
  if (health.checks.some(check => check.ok !== true && check.soft !== true)) return { tone: 'bad', label: '异常' }
  if (health.checks.some(check => check.ok !== true && check.soft === true)) return { tone: 'warn', label: '待处理' }
  return { tone: 'good', label: '正常' }
}

const CLI_TONE: Readonly<Record<string, string>> = { installed: 'good', outdated: 'warn', failed: 'bad', broken: 'bad' }

const fmtMiB = (size: unknown) => (size === undefined || size === null ? '' : `${size} MiB`)
const secondsText = (seconds: unknown) => {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return ''
  return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒` : `${seconds} 秒`
}

const errorText = (failure: unknown) => errorMessageOf(failure)

const copyText = async (text: unknown) => {
  try {
    await navigator.clipboard.writeText(typeof text === 'string' ? text : String(text))
    return true
  } catch {
    return false
  }
}

/** 安装确认卡：默认焦点在「取消」；确认后带 planHash 执行。 */
interface Msg { tone: string; text: string }

function InstallCard({ pack, cli, onCancel, onDone }: {
  pack: PackRowView
  cli: PackCli & { plan: PackPlan }
  onCancel: () => void
  onDone: () => void
}) {
  const plan = cli.plan
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Msg | null>(null)
  const run = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const body = await installPackCli(pack.id, cli.id, plan.planHash)
      setMessage({ tone: 'good', text: body.reused === true ? '已安装同版本，直接复用。' : `已安装 ${plan.package}@${plan.version}。` })
      onDone()
    } catch (failure) {
      setMessage({ tone: 'bad', text: `安装失败：${errorText(failure)}` })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="orch-pack-panel orch-pack-confirm" role="group" aria-label="安装确认">
      <div className="orch-pack-confirm-title">{`安装 ${plan.package}@${plan.version}`}</div>
      <div className="orch-pack-kv"><span>管理器</span><b>{`${plan.manager}（${plan.scope}）`}</b></div>
      <div className="orch-pack-kv"><span>registry</span><b>{plan.registry}</b></div>
      <div className="orch-pack-kv"><span>integrity</span><b className="orch-pack-mono">{plan.integrity}</b></div>
      <div className="orch-pack-kv"><span>license</span><b>{plan.license}</b></div>
      <div className="orch-pack-kv"><span>argv</span><b className="orch-pack-mono">{plan.argv === undefined ? plan.manualCommand : plan.argv.join(' ')}</b></div>
      <div className="orch-pack-kv"><span>体积</span><b>{`≈ ${fmtMiB(plan.size.unpackedMiB)}（${plan.size.packages} 个包；store ≈ ${fmtMiB(plan.size.storeMiB)} 可共享）`}</b></div>
      <div className="orch-pack-kv"><span>耗时</span><b>{`冷装 ≈ ${secondsText(plan.size.coldSeconds)}，热装 ≈ ${secondsText(plan.size.warmSeconds)}`}</b></div>
      <ul className="orch-pack-notes">
        {plan.impact.map(item => <li key={item}>{item}</li>)}
        <li>{`卸载：${plan.uninstall}`}</li>
        <li>{`失败：${plan.failure}`}</li>
      </ul>
      {message === null ? null : <div className={message.tone === 'good' ? 'orch-pack-ok' : 'orch-pack-err'}>{message.text}</div>}
      <div className="orch-card-actions">
        <button type="button" className="orch-btn orch-btn--sm" onClick={onCancel} disabled={busy}>取消（推荐先取消）</button>
        <button type="button" className="orch-btn orch-btn--primary orch-btn--sm" onClick={run} disabled={busy || plan.runnable !== true}>
          {busy ? '安装中…' : '确认安装'}
        </button>
      </div>
      {plan.runnable === true ? null : <div className="orch-pack-err">{`当前环境找不到 node/pnpm：可复制手动命令 ${plan.manualCommand}`}</div>}
    </div>
  )
}

/** 环境变量段：只显示存在性；复制命令 / 由插件设置（二次确认）。 */
function EnvSection({ pack, onRefresh }: { pack: PackRowView; onRefresh: () => unknown }) {
  const [copied, setCopied] = useState<{ ref?: string; ok?: boolean } | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Msg | null>(null)
  const env: PackEnvRow[] = Array.isArray(pack.env) ? pack.env : []
  const copy = async (ref: string) => {
    try {
      const body = await copyPackEnvCommand(pack.id, ref)
      const ok = await copyText(body.command)
      setCopied({ ref, ok })
    } catch (failure) {
      setMessage({ tone: 'bad', text: errorText(failure) })
    }
  }
  const submit = async (ref: string) => {
    setBusy(true)
    setMessage(null)
    try {
      await setPackEnv(pack.id, ref, value)
      setValue('')
      setEditing(null)
      setMessage({ tone: 'good', text: '已写入（用户环境变量）。必须彻底退出 DSH 再启动才生效。' })
      onRefresh()
    } catch (failure) {
      setMessage({ tone: 'bad', text: `设置失败：${errorText(failure)}` })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="orch-pack-panel orch-pack-env">
      <div className="orch-pack-sectionhead">
        <span className="orch-pack-sectiontitle">{'环境变量'}</span>
        <span className="orch-pack-muted">{'只显示是否设置，永不显示值'}</span>
      </div>
      {env.length === 0 ? <div className="orch-pack-muted">{'本包没有声明环境变量。'}</div> : null}
      {env.map(item => (
        <div key={item.ref} className="orch-pack-env-row">
          <div className="orch-pack-env-head">
            <b className="orch-pack-mono">{item.ref}</b>
            <Chip tone={item.set ? 'good' : 'warn'}>{item.set ? '已设置' : '未设置'}</Chip>
            <span className="orch-pack-muted">{`${item.kind}${item.required ? '｜必填' : ''}｜${item.purpose}`}</span>
          </div>
          <div className="orch-card-actions">
            <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => copy(item.ref)}>{copied?.ref === item.ref && copied.ok ? '已复制' : '复制设置命令'}</button>
            {item.set ? null : (
              <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => { setEditing(item.ref); setValue('') }}>
                {'由插件设置'}
              </button>
            )}
          </div>
          {editing !== item.ref ? null : (
            <div className="orch-pack-env-edit">
              <div className="orch-pack-err">{'确认后会把值写进系统用户环境变量（Windows: HKCU\\Environment；macOS: launchctl）；值会短暂出现在进程命令行，不落盘、不记日志。'}</div>
              <input
                className="orch-input orch-pack-mono" type="password" autoComplete="off" value={value}
                placeholder="粘贴值（不会显示、不会回传）" onChange={event => setValue(event.target.value)}
              />
              <div className="orch-card-actions">
                <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => { setEditing(null); setValue('') }} disabled={busy}>取消</button>
                <button type="button" className="orch-btn orch-btn--primary orch-btn--sm" onClick={() => submit(item.ref)} disabled={busy || value === ''}>
                  {busy ? '写入中…' : '确认写入'}
                </button>
              </div>
            </div>
          )}
        </div>
      ))}
      {message === null ? null : <div className={message.tone === 'good' ? 'orch-pack-ok' : 'orch-pack-err'}>{message.text}</div>}
      <div className="orch-pack-muted">{'设置后需彻底退出 DSH 再启动。'}</div>
    </div>
  )
}

function PackCard({ pack, onChanged, openSession }: {
  pack: PackRowView
  onChanged: () => unknown
  openSession: (sessionId: string) => unknown
}) {
  const [confirming, setConfirming] = useState<PackPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Msg | null>(null)
  const [envOpen, setEnvOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const cli: PackCli | null = pack.cli && pack.cli.length > 0 ? (pack.cli[0] ?? null) : null
  const open = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const body = await openPackSession(pack.id)
      // 会话已建好；「切过去」还要等客户端会话目录收到新行（见 open-session.js）。
      const outcome = await openSessionWhenReady(openSession, body?.sessionId)
      if (!outcome.ok) {
        setMessage({
          tone: 'bad',
          text: `已建好（${body?.sessionId}），但打不开：${outcome.reason}。请从左侧列表打开。`,
        })
      }
    } catch (failure) {
      setMessage({ tone: 'bad', text: `开包会话失败：${errorText(failure)}` })
    } finally {
      setBusy(false)
    }
  }
  const uninstall = async () => {
    if (cli === null) return
    setBusy(true)
    setMessage(null)
    try {
      await uninstallPackCli(pack.id, cli.id)
      setMessage({ tone: 'good', text: '已卸载 CLI（包与技能保留）。' })
      onChanged()
    } catch (failure) {
      setMessage({ tone: 'bad', text: `卸载失败：${errorText(failure)}` })
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    setBusy(true)
    setMessage(null)
    try {
      await deletePack(pack.id)
      setMessage({ tone: 'good', text: '已删除：预设已撤销，包目录进 .trash 保留 24h。' })
      setDeleteOpen(false)
      onChanged()
    } catch (failure) {
      setMessage({ tone: 'bad', text: `删除失败：${errorText(failure)}` })
    } finally {
      setBusy(false)
    }
  }
  const health = healthOfPack(pack.health)
  const skills: PackSkillRow[] = Array.isArray(pack.skills) ? pack.skills : []
  const env: PackEnvRow[] = Array.isArray(pack.env) ? pack.env : []
  const readyText = pack.presetRegistered !== true
    ? '预设未注册，暂不能开包会话'
    : health.tone === 'good'
      ? '已就绪，可直接开新会话'
      : health.tone === 'warn'
        ? '有检查待处理，相关能力可能不可用'
        : health.tone === 'bad'
          ? '检查未通过，建议先修复再开包会话'
          : '尚未检查，建议先刷新'
  return (
    <section className="orch-card orch-pack" aria-label={pack.name}>
      <header className="orch-pack-head">
        <span className="orch-pack-mark" aria-hidden="true"><Icon name="sparkle" size={15} /></span>
        <div className="orch-pack-ident">
          <div className="orch-pack-titleline">
            <span className="orch-pack-name">{pack.name}</span>
            <Badge tone={pack.kind === 'builtin' ? 'info' : 'muted'}>{pack.kind === 'builtin' ? '内置' : '用户包'}</Badge>
            <span className="orch-pack-version">{`v${pack.version}`}</span>
          </div>
          {typeof pack.description === 'string' && pack.description !== ''
            ? <p className="orch-pack-desc">{pack.description}</p>
            : null}
          <div className="orch-pack-meta">
            <span>{pack.publisher}</span>
            <span className="orch-pack-sep" aria-hidden="true">{'·'}</span>
            <span>{`${skills.length} 个技能`}</span>
            <span className="orch-pack-sep" aria-hidden="true">{'·'}</span>
            <span data-ready={pack.presetRegistered === true}>{pack.presetRegistered ? '预设已注册' : '预设未注册'}</span>
          </div>
        </div>
        <span className="orch-pack-health">
          <Badge tone={health.tone} title={pack.healthLine}>
            <span className="orch-pack-health-dot" aria-hidden="true" />
            {health.label}
          </Badge>
        </span>
      </header>
      <div className="orch-pack-spec">
        <div className="orch-pack-kv">
          <span>CLI</span>
          {cli === null
            ? <b className="orch-pack-none">{'本包不依赖 CLI'}</b>
            : (
                <b className="orch-pack-cli">
                  <span className="orch-pack-mono">{`${cli.package}@${cli.version}`}</span>
                  <Badge tone={CLI_TONE[cli.status ?? ''] ?? 'muted'}>{STATUS_LABEL[cli.status ?? ''] ?? cli.status}</Badge>
                </b>
              )}
        </div>
        <div className="orch-pack-kv">
          <span>技能</span>
          <b className="orch-pack-chips">
            {skills.length === 0
              ? <span className="orch-pack-none">{'无'}</span>
              : skills.map(skill => (
                  <Chip key={skill.name} title={skill.description}>{skill.name}</Chip>
                ))}
          </b>
        </div>
        <div className="orch-pack-kv">
          <span>目录</span>
          <b className="orch-pack-mono orch-pack-path" title={pack.dir}>{pack.dir}</b>
        </div>
        <div className="orch-pack-kv">
          <span>环境变量</span>
          <b className="orch-pack-chips">
            {env.length === 0
              ? <span className="orch-pack-none">{'无'}</span>
              : env.map(item => (
                  <Chip
                    key={item.ref}
                    tone={item.set ? 'good' : (item.required ? 'warn' : undefined)}
                    title={`${item.kind}${item.required ? '｜必填' : ''}｜${item.purpose}`}
                  >{`${item.ref} ${item.set ? '已设置' : '未设置'}`}</Chip>
                ))}
          </b>
        </div>
      </div>
      <footer className="orch-pack-foot">
        <span className="orch-pack-footnote" data-tone={health.tone}>{readyText}</span>
        <div className="orch-card-actions orch-pack-actions">
          {pack.deletable ? (
            <button type="button" className="orch-btn orch-btn--danger orch-btn--quiet" onClick={() => setDeleteOpen(true)} disabled={busy}>{'删除'}</button>
          ) : null}
          {cli === null ? null : (cli.status === 'installed' || cli.status === 'outdated'
            ? (
                <button type="button" className="orch-btn orch-btn--ghost" onClick={uninstall} disabled={busy}>{'卸载 CLI'}</button>
              )
            : (
                <button type="button" className="orch-btn orch-btn--ghost" onClick={() => setConfirming(cli?.plan ?? null)} disabled={busy || cli.plan === undefined}>
                  {cli.status === 'failed' ? '重试安装 CLI' : '安装 CLI'}
                </button>
              ))}
          <button type="button" className="orch-btn orch-btn--ghost" onClick={() => setEnvOpen(value => !value)}>{envOpen ? '收起环境变量' : '环境变量'}</button>
          <button
            type="button" className="orch-btn orch-btn--primary"
            onClick={open}
            disabled={busy || pack.presetRegistered !== true}
            title="用这个能力包开一个新会话"
          >
            <Icon name="plus" size={12} />
            <span>{'开新会话'}</span>
          </button>
        </div>
      </footer>
      {message === null ? null : <div className={message.tone === 'good' ? 'orch-pack-ok' : 'orch-pack-err'}>{message.text}</div>}
      {deleteOpen ? (
        <div className="orch-pack-panel orch-pack-confirm">
          <div className="orch-pack-confirm-title">{`删除「${pack.name}」？`}</div>
          <ul className="orch-pack-notes">
            <li>{'撤销预设（已开着的会话按平台语义保旧 revision，结束后失效）'}</li>
            <li>{'包目录移进 .trash 保留 24h；可手工从 .trash 恢复'}</li>
            <li>{`删除 tools/${pack.id}（CLI 需重装）`}</li>
          </ul>
          <div className="orch-card-actions">
            <button type="button" className="orch-btn orch-btn--sm" onClick={() => setDeleteOpen(false)} disabled={busy}>{'取消'}</button>
            <button type="button" className="orch-btn orch-btn--danger orch-btn--sm" onClick={remove} disabled={busy}>{busy ? '删除中…' : '确认删除'}</button>
          </div>
        </div>
      ) : null}
      {envOpen ? <EnvSection pack={pack} onRefresh={onChanged} /> : null}
      {confirming === null || cli === null ? null : (
        <InstallCard pack={pack} cli={{ ...cli, plan: confirming }} onCancel={() => setConfirming(null)} onDone={() => { setConfirming(null); onChanged() }} />
      )}
    </section>
  )
}

export function CapabilityPacksPanel({ openSession }: { openSession: (sessionId: string) => unknown }) {
  const [state, setState] = useState<{ loading: boolean; error: string | null; data: PackSnapshotBody | null }>({ loading: true, error: null, data: null })
  const tick = useRef(false)
  const load = async () => {
    if (tick.current) return
    tick.current = true
    try {
      const data = await readPackSnapshot()
      setState({ loading: false, error: null, data })
    } catch (failure) {
      setState(previous => ({ loading: false, error: errorText(failure), data: previous.data }))
    } finally {
      tick.current = false
    }
  }
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      if (cancelled) return
      await load()
      if (!cancelled) timer = setTimeout(run, PACK_POLL_MS)
    }
    run()
    return () => {
      cancelled = true
      try { clearTimeout(timer) } catch { /* 卸载期清理失败不阻断 */ }
    }
  }, [])
  const data = state.data
  const packs = data?.packs ?? []
  return (
    <div className="orch-body orch-body--packs">
      <main className="orch-main orch-packs-shell">
        <header className="orch-packs-head">
          <span className="orch-packs-mark" aria-hidden="true"><Icon name="navPacks" size={16} /></span>
          <div className="orch-packs-headtext">
            <div className="orch-packs-title">{'能力包'}</div>
            <div className="orch-packs-subtitle">{'随会话加载的技能包；健康、CLI 与环境变量在这里管理。'}</div>
          </div>
          <button type="button" className="orch-btn orch-btn--ghost orch-btn--sm orch-packs-refresh" onClick={load} title="重新拉取能力包列表">
            <Icon name="refresh" size={12} />
            <span>{'刷新'}</span>
          </button>
        </header>
        {state.error === null ? null : <Banner tone="error">{state.error}</Banner>}
        {data !== null && data.usable !== true ? (
          <Banner tone="info">{data.error ?? '能力包当前不可用（Desktop-only 或被配置停用）。'}</Banner>
        ) : null}
        {state.loading && data === null ? <SkeletonList rows={3} /> : null}
        {state.loading === false && data !== null && packs.length === 0 ? (
          <EmptyState icon="sparkle" title="还没有能力包" hint="内置「公众号文章」应随插件提供；用户包由协调者用 capability_pack 创建。" />
        ) : null}
        {packs.map(pack => (pack.error !== undefined
          ? <section key={pack.id} className="orch-card orch-pack"><div className="orch-card-title">{pack.id}</div><div className="orch-pack-err">{`包损坏：${pack.error}`}</div></section>
          : (
            <PackCard
              key={`${pack.id}:${pack.version}`}
              pack={pack}
              onChanged={load}
              openSession={openSession}
            />
          )))}
      </main>
    </div>
  )
}

// 侧栏入口图标：与「主会话」入口同一规格（见 views/launcher.js 的 LauncherIcon 注释）——
// 宿主把这格当行的直接图标子元素，边长由 `size` 传入（展开 16 / 收起 18），
// 所以画成 size × size 的 SVG，而不是落成行盒基线上的字符 `◫`。
export const CapabilityPacksIcon = ({ size = 16 }: { size?: number }) => (
  <Icon name="navPacks" size={size} className="orch-nav-glyph" />
)

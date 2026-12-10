/**
 * 侧栏「专家角色」面板的**角色编辑器**（列表 + 新增/编辑表单 + 删除/恢复默认）。
 *
 * 数据通路（不新增第二份存储）：
 *   读 `roles-snapshot`：服务端读投影 = 生效表（内置六角色 + 自定义）+ 本会话可派路由 + 每行「是否可派发」；
 *   写 `roles-save`：服务端整表校验（形状/重复/宿主目录）→ `src/roles.js#saveRoles`
 *     → 宿主 `configEditor.edit`。页面**不直写配置**，也不自己判定授权。
 *
 * 页面外壳 / 页头 / 卡片一律复用能力包那套 class（`.orch-body--packs` › `.orch-packs-shell` ›
 * `.orch-packs-head` / `.orch-card.orch-pack`），角色只在卡片里多一段「默认路由」；表单是卡内的
 * `.orch-pack-panel`，和能力包的行内确认面板同一个位置感。
 *
 * 模型与 effort 下拉来自服务端 `roles-catalog`（宿主 llm 注册表的运行时投影，与保存期校验同一注册表），
 * **再按本会话可派路由（快照下发的 `allowedRoutes`）过滤**：下拉里只出现真能派出去的 provider/model，
 * 角色已钉但本会话不可派的路由仍保留在选项里（标「本会话不可派」），不让编辑时把旧值悄悄吞掉。
 * 取不到目录时降级成手填，保存时仍由服务端按宿主目录校验。
 *
 * 读写口（read / save / loadModels / openPlugins）由外层面板按 props 传进来（组件嵌套注入）；
 * React 直接从宿主平台模块表 import（构建里 react 是 external，见 vite.client.config.mjs）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { tableWithRole, tableWithoutRole, type EditableRoleRow } from './role-payload.ts'

/** 角色默认路由（快照 / 表单共用）。 */
export interface RoleWorker { provider?: string | null; model?: string | null; reasoningEffort?: string | null }

/** 快照里的一行角色（可编辑六键 + 只读投影）。 */
export interface RoleRowView extends EditableRoleRow {
  builtin?: boolean
  overridden?: boolean
  dispatchable?: boolean
  note?: string
  reason?: string
  worker?: RoleWorker | null
}

/** 本会话可派路由。 */
export interface AllowedRoute { provider?: string; model?: string }

/** 服务端保存/读取的问题行（按行 + 字段内联）。 */
export interface RoleProblem { index?: number; field?: string; message?: string; efforts?: string[] }

/** roles-snapshot / roles-save 的响应形状。 */
export interface RoleSnapshotView {
  roles?: RoleRowView[]
  allowedRoutes?: AllowedRoute[]
  policy?: { kind?: string } | null
  revision?: string
  writable?: boolean
  reloadRequired?: boolean
  count?: number
  applied?: string | boolean
  note?: string
}

/** roles-catalog：宿主 llm 注册表的运行时投影。 */
export interface CatalogModel { id: string; name?: string; reasoning?: { efforts?: { id: string; name?: string }[] } }
export interface CatalogGroup { id: string; name?: string; models: CatalogModel[] }
export interface CatalogPayload { groups?: CatalogGroup[] }

interface RoleForm {
  index: number
  id: string
  name: string
  responsibility: string
  provider: string
  model: string
  effort: string
}

interface RoleOption { value: string; label: string }

interface ErrorLike { message?: string; code?: string; problems?: RoleProblem[] }

/** 安全读错误对象（宿主/网络错误形状不定，读不到就当空）。 */
const asErrorLike = (error: unknown): ErrorLike => (error !== null && typeof error === 'object' ? error as ErrorLike : {})
import { Badge, Banner, EmptyState, Icon, SkeletonList } from './ui.tsx'

/** 表单字段 → 控件 DOM id（内联错误关联 aria-describedby 与保存失败聚焦共用）。 */
const idOf = (field: string): string => `role-editor-${field === 'responsibility' ? 'resp' : field}`

/** 控件类名：同一个字符串写九遍会吃满体积预算，样式仍在 styles.css 的 `.orch-cfg-input`。 */
const INPUT_CLASS = 'orch-cfg-input'
/** 已钉但本会话不可派的路由：保留在选项里并标注（不让编辑时把旧值悄悄吞掉）。 */
const NOT_DISPATCHABLE = '（本会话不可派）'

/**
 * 角色编辑器的 props（普通对象解构；将来换 TSX 时直接对得上接口）。
 * @typedef {object} RolesEditorProps
 * @property {() => Promise<{roles?: object[], allowedRoutes?: object[], revision?: string}>} read 读角色投影（roles-snapshot）
 * @property {(roles: object[], revision: string) => Promise<object>} save 整表保存（roles-save；带快照 revision 做乐观并发）
 * @property {() => Promise<{groups?: object[]}|undefined>} loadModels 读服务端 roles-catalog（取不到 → undefined）
 */

/** 路由摘要：没指定路由时说清「默认继承 worker」，而不是留空让人猜。 */
const routeTextOf = (worker: RoleWorker | null | undefined): string => (worker === null || worker === undefined
  ? '默认继承 worker'
  : `${worker.provider}/${worker.model}${worker.reasoningEffort === undefined ? '' : ` · ${worker.reasoningEffort}`}`)

/** 一个字段：可见 label + 控件 + 说明 + 内联错误（错误在控件正下方，不只弹 toast）。 */
const Field = ({ id, label, hint, error, children }: { id: string; label: ReactNode; hint?: ReactNode; error?: string; children?: ReactNode }) => (
  <div className="orch-role-field">
    <label className="orch-role-label" htmlFor={id}>{label}</label>
    {children}
    {hint === undefined ? null : <div className="orch-cfg-hint">{hint}</div>}
    {/* 内联错误不挂 role=alert：顶部 banner 是唯一告警区（一次失败只播报一遍），
        控件上的 aria-describedby + 失败后聚焦首错，读屏到字段时照样读这条错误。 */}
    {error === undefined ? null : <div className="orch-role-error" id={`${id}-error`}>{error}</div>}
  </div>
)

/** @param {RolesEditorProps} props */
export interface RolesEditorProps {
  read: () => Promise<RoleSnapshotView>
  save: (roles: EditableRoleRow[], revision: string) => Promise<RoleSnapshotView>
  loadModels: () => Promise<CatalogPayload | undefined>
  openPlugins?: () => unknown
}

export function RolesEditor({ read, save, loadModels, openPlugins }: RolesEditorProps) {
  const [phase, setPhase] = useState('loading') // loading | ready | failed
  const [failure, setFailure] = useState('')
  const [rows, setRows] = useState<RoleRowView[]>([])
  const [allowed, setAllowed] = useState<AllowedRoute[]>([])
  // 本会话授权策略读数（present / none / invalid / unreadable）：决定下拉能列什么、提示怎么说。
  const [policyKind, setPolicyKind] = useState('')
  // 可写 / 待重载都来自快照（服务端判定）：只读 profile 不给控件；reload-required 之后不再接受写入。
  const [writable, setWritable] = useState(true)
  const [reloadRequired, setReloadRequired] = useState(false)
  // 整表版本：保存时原样回传，服务端与当前表不一致就 409（不静默覆盖别的页面）。
  const revision = useRef('')
  const [form, setForm] = useState<RoleForm | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState('')
  const [lineProblems, setLineProblems] = useState<RoleProblem[]>([])
  const [saving, setSaving] = useState(false)
  const [receipt, setReceipt] = useState('')
  const [confirming, setConfirming] = useState('')
  const [catalog, setCatalog] = useState<{ state: string; groups: CatalogGroup[] }>({ state: 'idle', groups: [] })
  // 模型目录只读一次：用 ref 记住「已发起」，避免 state 变化触发 effect 重跑后把结果丢掉。
  const catalogRequested = useRef(false)
  // 保存失败后要聚焦的控件 id（等错误渲染出来再移焦，键盘用户不必自己找）。
  const pendingFocus = useRef('')

  // 首帧读一次（保存成功后用回执里的表刷新，不轮询：角色只在保存时变）；「刷新」按钮走同一个 load。
  const load = useCallback(async () => {
    setPhase('loading')
    try {
      applySnapshot(await read())
      setPhase('ready')
    } catch (error) {
      setFailure(asErrorLike(error).message ?? String(error))
      setPhase('failed')
    }
  }, [read])

  useEffect(() => { void load() }, [load])

  // 保存失败：等错误渲染出来再把焦点移到首个出错的控件（键盘用户不必自己找）。
  useEffect(() => {
    if (pendingFocus.current === '' || typeof document === 'undefined') return
    const element = document.getElementById(pendingFocus.current)
    pendingFocus.current = ''
    if (element !== null) element.focus()
  }, [errors])

  // 第一次打开表单时才读模型目录（一次就够；取不到就降级手填）。
  useEffect(() => {
    if (form === null || catalogRequested.current) return
    catalogRequested.current = true
    setCatalog({ state: 'loading', groups: [] })
    loadModels().then(value => {
      setCatalog(value === undefined
        ? { state: 'unavailable', groups: [] }
        : { state: 'ready', groups: Array.isArray(value.groups) ? value.groups : [] })
    }, () => setCatalog({ state: 'unavailable', groups: [] }))
  }, [form, loadModels])

  const openForm = (index: number): void => {
    const role = index === -1 ? undefined : rows[index]
    setForm({
      index,
      id: role?.id ?? '',
      name: role?.name ?? '',
      responsibility: role?.responsibility ?? '',
      provider: role?.worker?.provider ?? '',
      model: role?.worker?.model ?? '',
      effort: role?.worker?.reasoningEffort ?? '',
    })
    setErrors({})
    setLineProblems([])
    setFormError('')
    setReceipt('')
    setConfirming('')
  }

  /** 手动重读（别的页面 / `role_manage` 可能刚改过表）：收掉表单与提示，避免基于旧表继续编辑。 */
  const refresh = () => {
    setForm(null)
    setErrors({})
    setLineProblems([])
    setFormError('')
    setReceipt('')
    setConfirming('')
    void load()
  }

  const change = (field: 'id' | 'name' | 'responsibility' | 'provider' | 'model' | 'effort', value: string) => setForm(current => {
    if (current === null) return current
    if (field === 'provider') return { ...current, provider: value, model: '', effort: '' }
    if (field === 'model') return { ...current, model: value, effort: '' }
    return { ...current, [field]: value }
  })

  /** 快照落到 state（首次读、409 冲突后的重读、保存回执共用）。 */
  const applySnapshot = (result: RoleSnapshotView | null | undefined): void => {
    // 两个端点都必带 roles/allowedRoutes 数组与 revision 字符串：缺了按空处理，形状判断不在这里重复。
    setRows(result?.roles ?? [])
    setAllowed(result?.allowedRoutes ?? [])
    setPolicyKind(typeof result?.policy?.kind === 'string' ? result.policy.kind : '')
    revision.current = result?.revision ?? ''
    setWritable(result?.writable !== false)
    setReloadRequired(result?.reloadRequired === true)
  }

  /**
   * 整表保存（新增/编辑/删除共用）：失败时把服务端 `problems` 按行/字段内联，
   * 其余行的问题列在表单里（服务端按行给 `index` + `field`）。
   */
  const persist = async (nextRows: EditableRoleRow[], formIndex: number | undefined, verb: string): Promise<void> => {
    setSaving(true)
    setFormError('')
    setReceipt('')
    setLineProblems([])
    try {
      const result = await save(nextRows, revision.current)
      // reload-required：**不重读**（本进程读回的还是旧表，重读会把刚保存的结果显示回旧值）。
      // 服务端此时把已写入的生效表留在快照里并挡住后续写入，页面照回执显示 + 控件禁用即可。
      applySnapshot(result)
      setReceipt(`${verb} ${result.count} 个角色；applied: ${result.applied}（${result.note}）`)
      setForm(null)
      setErrors({})
      setConfirming('')
      setPhase('ready')
    } catch (error) {
      const failureInfo = asErrorLike(error)
      const problems = Array.isArray(failureInfo.problems) ? failureInfo.problems : []
      const inline: Record<string, string> = {}
      const rest: RoleProblem[] = []
      for (const problem of problems) {
        // 服务端字段名 reasoningEffort 在表单里叫 effort；worker 整体问题挂到 provider 下。
        const field = problem.field === 'reasoningEffort' ? 'effort' : (problem.field === 'worker' ? 'provider' : problem.field)
        const message = Array.isArray(problem.efforts) && problem.efforts.length > 0
          ? `${problem.message}（可用：${problem.efforts.join('、')}）`
          : problem.message
        if (problem.index === formIndex && message !== undefined) inline[String(field)] = message
        else rest.push(problem)
      }
      setErrors(inline)
      setLineProblems(rest)
      const firstFieldKey = Object.keys(inline)[0]
      if (firstFieldKey !== undefined) pendingFocus.current = idOf(firstFieldKey)
      // 409：另一个页面先保存过。重读最新列表并收掉表单（旧输入基于旧表，继续保存会覆盖别人的改动）。
      if (failureInfo.code === 'ROLES_CONFLICT') {
        try {
          applySnapshot(await read())
          setForm(null)
        } catch { /* 重读失败：只留提示，页面刷新后恢复 */ }
      }
      // 待重载闸门：服务端已挡住后续写入，页面同步禁用控件（不重读、不覆盖刚保存的表）。
      if (failureInfo.code === 'ROLES_RELOAD_REQUIRED') setReloadRequired(true)
      setFormError(failureInfo.message ?? String(error))
    } finally {
      setSaving(false)
    }
  }

  const submit = async () => {
    if (form === null) return
    const nextErrors: Record<string, string> = {}
    const id = form.id.trim()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) nextErrors.id = 'id 只能用小写字母/数字/连字符，且不能以连字符开头'
    else if (rows.some((row, index) => index !== form.index && row.id === id)) nextErrors.id = 'id 已存在，请换一个'
    if (form.responsibility.trim() === '') nextErrors.responsibility = '职责不能为空'
    const provider = form.provider.trim()
    const model = form.model.trim()
    if ((provider === '') !== (model === '')) {
      nextErrors[provider === '' ? 'provider' : 'model'] = 'provider 与 model 要么都填，要么都留空（默认继承 worker）'
    }
    setErrors(nextErrors)
    setFormError('')
    if (Object.keys(nextErrors).length > 0) {
      const firstKey = Object.keys(nextErrors)[0]
      if (firstKey !== undefined) pendingFocus.current = idOf(firstKey)
      return
    }
    const role: EditableRoleRow = { id, name: form.name.trim(), responsibility: form.responsibility.trim() }
    if (provider !== '') {
      role.worker = {
        provider,
        model,
        ...(form.effort.trim() === '' ? {} : { reasoningEffort: form.effort.trim() }),
      }
    }
    // 整表回传前统一映射成可编辑四键（快照行带 dispatchable/note/reason、worker 可能是 null）。
    const nextRows = tableWithRole(rows, form.index, role)
    // 新增的角色排在整表末尾：内联错误要按它在提交表里的位置对齐（服务端 problems 带 index）。
    await persist(nextRows, form.index === -1 ? rows.length : form.index, '已保存')
  }

  const remove = async (id: string): Promise<void> => {
    setConfirming('')
    const row = rows.find(item => item.id === id)
    await persist(tableWithoutRole(rows, id), undefined, row?.builtin === true ? '已恢复默认，当前' : '已删除，剩余')
  }

  /** 目录里没有当前值时补一条（保留已保存但本会话不可派 / 目录里暂时没有的路由，不让下拉把旧值吞掉）。 */
  const withCurrent = (options: RoleOption[], value: string, label: string): RoleOption[] => (value === '' || options.some(option => option.value === value)
    ? options
    : [...options, { value, label }])
  /** 本会话可派判定：快照下发的 allowedRoutes（策略白名单 / 只父路由 / 读不到时空）。 */
  const dispatchable = (provider: string, model: string): boolean => allowed.some(route => route?.provider === provider && route?.model === model)
  // 下拉数据源 = 目录 ∩ 本会话可派；一个可派模型都没有的 provider 整组不出现。
  const groups = catalog.state === 'ready'
    ? catalog.groups
      .map(group => ({ id: group.id, name: group.name, models: group.models.filter(model => dispatchable(group.id, model.id)) }))
      .filter(group => group.models.length > 0)
    : []
  const providerOptions = withCurrent(
    groups.map(group => ({ value: group.id, label: group.name ?? group.id })),
    form?.provider ?? '',
    `${form?.provider}${NOT_DISPATCHABLE}`,
  )
  const group = form === null ? undefined : groups.find(item => item.id === form.provider)
  const modelOptions = withCurrent(
    group === undefined ? [] : group.models.map(model => ({ value: model.id, label: model.name ?? model.id })),
    form?.model ?? '',
    `${form?.model}${NOT_DISPATCHABLE}`,
  )
  // effort 档位按**目录原样**取：已钉但本会话不可派的路由也要能改档位，不能因为被过滤就退化成手填。
  const catalogGroup = form === null ? undefined : catalog.groups.find(item => item.id === form.provider)
  const selectedModel = catalogGroup === undefined ? undefined : catalogGroup.models.find(model => model.id === form?.model)
  const effortOptions = withCurrent(
    selectedModel === undefined || !Array.isArray(selectedModel.reasoning?.efforts)
      ? []
      : selectedModel.reasoning.efforts.map(item => ({ value: item.id, label: item.name ?? item.id })),
    form?.effort ?? '',
    `${form?.effort}（未在目录里列出）`,
  )
  const useSelect = catalog.state === 'ready' && providerOptions.length > 0
  /** 派发受子智能体插件配置限制的显眼提示：下拉只列可派路由，去哪增删授权。 */
  const policyOk = policyKind === 'present' && allowed.length > 0
  const policyNote = policyOk
    ? `下拉只列本会话可派发的 ${allowed.length} 条路由；增删：插件 → 子智能体 → 模型选择（新会话生效）。`
    : policyKind === 'present' || policyKind === 'none'
      ? '子智能体模型选择未开启：只有协调者当前模型可派。开启：插件 → 子智能体 → 模型选择 →「允许 Agent 为子智能体选择模型」（新会话生效）。'
      : '读不到模型授权策略：派发期会拒派。检查：插件 → 子智能体 → 模型选择，或重开会话。'
  /** 可编辑 = 配置卡可写 且 没有待重载的写入（服务端已挡住后续写入）。 */
  const editable = writable && !reloadRequired
  /** 内联错误 → 控件的 aria-invalid / aria-describedby（错误节点 id 由 Field 按下发 id 生成）。 */
  const ariaOf = (field: string): Record<string, string | boolean> => (errors[field] === undefined
    ? {}
    : { 'aria-invalid': true, 'aria-describedby': `${idOf(field)}-error` })
  /** 路由三字段共用的控件：有候选就下拉，没有就手填（目录读不到 / 上一级还没选时）。 */
  const Choice = ({ field, empty, options }: { field: 'provider' | 'model' | 'effort'; empty: string; options: RoleOption[] }) => {
    const common = {
      id: idOf(field),
      className: INPUT_CLASS,
      value: form?.[field] ?? '',
      disabled: saving,
      ...ariaOf(field),
      onChange: (event: { target: { value: string } }) => change(field, event.target.value),
    }
    return options.length === 0
      ? <input {...common} autoComplete="off" />
      : (
        <select {...common}>
          <option value="">{empty}</option>
          {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      )
  }

  /** 表单（卡内行内面板）：新增挂在列表顶上的那张卡里，编辑挂在被编辑的那张卡里。 */
  const formPanel = form === null ? null : (
    <form className="orch-pack-panel orch-role-form" onSubmit={event => { event.preventDefault(); void submit() }}>
      <div className="orch-pack-sectionhead">
        <span className="orch-pack-sectiontitle">{form.index === -1 ? '新增角色' : `编辑角色 · ${rows[form.index]?.id ?? form.id}`}</span>
      </div>
      <Field id="role-editor-id" label="角色 id" hint="小写字母/数字/连字符，例如 review；保存后 task_create 用它引用" error={errors.id}>
        <input
          id="role-editor-id" className={INPUT_CLASS} value={form.id} autoComplete="off"
          readOnly={form.index !== -1} disabled={saving} autoFocus
          {...ariaOf('id')}
          onChange={event => change('id', event.target.value)}
        />
      </Field>
      <Field id="role-editor-name" label="显示名" hint="可留空；留空 = id" error={errors.name}>
        <input
          id="role-editor-name" className={INPUT_CLASS} value={form.name} autoComplete="off" disabled={saving}
          {...ariaOf('name')}
          onChange={event => change('name', event.target.value)}
        />
      </Field>
      <Field id="role-editor-resp" label="职责" error={errors.responsibility}>
        <textarea
          id="role-editor-resp" className={`${INPUT_CLASS} orch-role-textarea`} rows={2} value={form.responsibility} disabled={saving}
          {...ariaOf('responsibility')}
          onChange={event => change('responsibility', event.target.value)}
        />
      </Field>

      <fieldset className="orch-role-pin">
        <legend className="orch-role-label">默认路由（可选）</legend>
        <p className="orch-cfg-hint">留空 = 默认继承 worker（跟随协调者当前 provider/model）。下拉只列本会话可派发的路由；已指定但本会话不可派的会保留并标注。</p>
        {catalog.state === 'unavailable'
          ? <p className="orch-cfg-hint orch-cfg-hint--warn">读不到宿主模型目录：请手填 provider/model/effort，保存时仍按宿主目录校验。</p>
          : null}
        <Field id="role-editor-provider" label="provider" error={errors.provider}>
          <Choice field="provider" empty="（默认继承 worker）" options={useSelect ? providerOptions : []} />
        </Field>
        <Field id="role-editor-model" label="model" error={errors.model}>
          <Choice field="model" empty="（未选）" options={useSelect && form.provider !== '' ? modelOptions : []} />
        </Field>
        <Field id="role-editor-effort" label="reasoningEffort" hint="不填 = 用模型默认档位" error={errors.effort}>
          <Choice field="effort" empty="（模型默认）" options={effortOptions} />
        </Field>
      </fieldset>

      {lineProblems.length === 0 ? null : (
        <div className="orch-role-problems">
          {lineProblems.map((problem, index) => (
            <div key={index} className="orch-role-error">{`第 ${(problem.index ?? 0) + 1} 个角色${problem.field === undefined ? '' : `（${problem.field}）`}：${problem.message}`}</div>
          ))}
        </div>
      )}

      <div className="orch-card-actions">
        <button type="button" className="orch-btn" disabled={saving} onClick={() => setForm(null)}>取消</button>
        <button type="submit" className="orch-btn orch-btn--primary" disabled={saving}>{saving ? '保存中…' : '保存角色'}</button>
      </div>
    </form>
  )

  return (
    <div className="orch-body orch-body--packs">
      <main className="orch-main orch-packs-shell" data-orchestrator-roles="true">
        <header className="orch-packs-head">
          <span className="orch-packs-mark" aria-hidden="true"><Icon name="navRoles" size={16} /></span>
          <div className="orch-packs-headtext">
            <div className="orch-packs-title">专家角色</div>
            <div className="orch-packs-subtitle">一份职责 + 可选默认路由；协调者用 task_create 的 role 引用它。</div>
          </div>
          <button
            type="button" className="orch-btn orch-btn--ghost orch-btn--sm orch-packs-refresh"
            onClick={refresh} disabled={phase === 'loading'} title="重新读取角色列表"
          >
            <Icon name="refresh" size={12} />
            <span>刷新</span>
          </button>
          {editable && form === null
            ? (
              <button type="button" className="orch-btn orch-btn--primary orch-btn--sm" onClick={() => openForm(-1)}>
                <Icon name="plus" size={12} />
                <span>新增角色</span>
              </button>
            )
            : null}
        </header>

        {writable ? null : <Banner tone="info">{'只读：本 profile 的配置卡片不允许写入，角色编辑不可用。'}</Banner>}
        <Banner
          tone={policyOk ? 'info' : 'notice'}
          action={openPlugins === undefined ? undefined : (
            <button type="button" className="orch-btn orch-btn--sm" onClick={openPlugins}>打开插件页</button>
          )}
        >{policyNote}</Banner>
        {reloadRequired ? <Banner tone="notice">{'已写入配置但本进程未生效：重载插件后才能继续修改。'}</Banner> : null}
        {receipt === '' ? null : <div className="orch-banner orch-banner--info" role="status">{receipt}</div>}
        {formError === '' ? null : <div className="orch-banner orch-banner--error" role="alert">{formError}</div>}
        {phase === 'failed' ? <div className="orch-banner orch-banner--error" role="alert">{`读取角色失败：${failure}`}</div> : null}
        {phase === 'loading' && rows.length === 0 ? <SkeletonList rows={3} /> : null}
        {phase === 'ready' && rows.length === 0 && form === null
          ? (
            <EmptyState
              icon="inbox"
              title="还没有角色"
              hint={'新增一个角色后，协调者可以用 task_create({ role: "<id>" }) 引用它；不填路由则默认继承 worker。'}
            />
          )
          : null}

        {form !== null && form.index === -1 ? <section className="orch-card orch-pack">{formPanel}</section> : null}

        {rows.map((role, index) => (
          <section className="orch-card orch-pack" key={role.id} aria-label={role.name}>
            <header className="orch-pack-head">
              <span className="orch-pack-mark" aria-hidden="true"><Icon name="navRoles" size={15} /></span>
              <div className="orch-pack-ident">
                <div className="orch-pack-titleline">
                  <span className="orch-pack-name">{role.name}</span>
                  {role.builtin === true
                    ? <Badge tone="info" title="内置角色：可覆盖，删除 = 恢复默认">{role.overridden === true ? '内置 · 已覆盖' : '内置'}</Badge>
                    : <Badge tone="muted">自定义</Badge>}
                  <span className="orch-pack-version">{role.id}</span>
                </div>
                <p className="orch-pack-desc">{role.responsibility}</p>
              </div>
              <span className="orch-pack-health">
                <Badge tone={role.dispatchable === false ? 'warn' : 'good'} title={role.reason ?? role.note ?? ''}>
                  <span className="orch-pack-health-dot" aria-hidden="true" />
                  {role.dispatchable === false ? '不可派发' : '可派发'}
                </Badge>
              </span>
            </header>
            <div className="orch-pack-spec">
              <div className="orch-pack-kv">
                <span>默认路由</span>
                <b className={role.worker === null || role.worker === undefined ? 'orch-pack-none' : 'orch-pack-mono'}>
                  {routeTextOf(role.worker)}
                </b>
              </div>
            </div>
            <footer className={role.reason ? 'orch-pack-foot' : 'orch-pack-foot orch-pack-foot--bare'}>
              {role.reason
                ? <span className="orch-pack-footnote" data-tone={role.dispatchable === false ? 'warn' : undefined}>{role.reason}</span>
                : null}
              {editable ? (
                <div className="orch-card-actions orch-pack-actions">
                  {confirming === role.id
                    ? [
                      <button key="confirm" type="button" className="orch-btn orch-btn--danger orch-btn--sm" disabled={saving} onClick={() => void remove(role.id)}>
                        {saving ? '处理中…' : (role.builtin === true ? '确认恢复默认' : '确认删除')}
                      </button>,
                      <button key="cancel" type="button" className="orch-btn orch-btn--sm" onClick={() => setConfirming('')}>取消</button>,
                    ]
                    : [
                      <button key="edit" type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => openForm(index)}>编辑</button>,
                      <button key="delete" type="button" className="orch-btn orch-btn--ghost orch-btn--sm" onClick={() => { setConfirming(role.id); setFormError(''); setReceipt('') }}>
                        {role.builtin === true ? '恢复默认' : '删除'}
                      </button>,
                    ]}
                </div>
              ) : null}
            </footer>
            {form !== null && form.index === index ? formPanel : null}
          </section>
        ))}
      </main>
    </div>
  )
}

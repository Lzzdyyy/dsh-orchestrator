/**
 * 插件页配置卡里的**专家角色编辑器**（列表 + 新增/编辑表单 + 删除）。
 *
 * 数据通路（不新增第二份存储）：
 *   读 `roles-snapshot`：服务端读投影 = 当前 `roles` 配置 + 本会话可派路由 + 每行「是否可派发」；
 *   写 `roles-save`：服务端整表校验（形状/重复/白名单/effort）→ `src/roles.js#saveRoles`
 *     → 宿主 `configEditor.edit`。页面**不直写配置**，也不自己判定授权。
 *
 * 模型与 effort 下拉来自客户端 `modelCatalog`（宿主 llm 注册表的运行时投影，与派发期同一注册表）。
 * 取不到目录时降级成手填 + 保存时校验（服务端仍按白名单/目录判，越界回可派路由与可用档位）。
 */
import { tableWithRole, tableWithoutRole } from './role-payload.js'

/** 表单字段 → 控件 DOM id（内联错误关联 aria-describedby 与保存失败聚焦共用）。 */
const idOf = field => `role-editor-${field === 'responsibility' ? 'resp' : field}`

/** 控件类名：同一个字符串写九遍会吃满体积预算，样式仍在 styles.css 的 `.orch-cfg-input`。 */
const INPUT_CLASS = 'orch-cfg-input'

/**
 * 角色编辑器的 props（普通对象解构；将来换 TSX 时直接对得上接口）。
 * @typedef {object} RolesEditorProps
 * @property {boolean} writable 配置卡是否可写（只读 profile 下整段只提示、不给控件）
 * @property {() => Promise<{roles?: object[], allowedRoutes?: object[], revision?: string}>} read 读角色投影（roles-snapshot）
 * @property {(roles: object[], revision: string) => Promise<object>} save 整表保存（roles-save；带快照 revision 做乐观并发）
 * @property {() => Promise<{groups?: object[]}|undefined>} loadModels 读客户端 modelCatalog（取不到 → undefined）
 */
export function createRolesEditor({ React, h, EmptyState }) {
  /** 路由摘要：没钉路由时说清「用协调者默认 worker」，而不是留空让人猜。 */
  const routeTextOf = worker => (worker === null || worker === undefined
    ? '不钉路由（用协调者默认 worker）'
    : `${worker.provider}/${worker.model}${worker.reasoningEffort === undefined ? '' : ` · ${worker.reasoningEffort}`}`)

  /** 职责摘要：列表里只给一行，全文留在 title 与编辑表单里。 */
  const summaryOf = text => {
    const value = typeof text === 'string' ? text.trim() : ''
    return value.length <= 40 ? value : `${value.slice(0, 40)}…`
  }

  const routeListText = routes => routes.map(route => `${route.provider}/${route.model}`).join('、')

  /** 一个字段：可见 label + 控件 + 说明 + 内联错误（错误在控件正下方，不只弹 toast）。 */
  const Field = ({ id, label, hint, error, children }) => (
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
  return function RolesEditor({ writable, read, save, loadModels }) {
    const [phase, setPhase] = React.useState('loading') // loading | ready | failed
    const [failure, setFailure] = React.useState('')
    const [rows, setRows] = React.useState([])
    const [allowed, setAllowed] = React.useState([])
    // 整表版本：保存时原样回传，服务端与当前表不一致就 409（不静默覆盖别的页面）。
    const revision = React.useRef('')
    const [form, setForm] = React.useState(null)
    const [errors, setErrors] = React.useState({})
    const [formError, setFormError] = React.useState('')
    const [lineProblems, setLineProblems] = React.useState([])
    const [saving, setSaving] = React.useState(false)
    const [receipt, setReceipt] = React.useState('')
    const [confirming, setConfirming] = React.useState('')
    const [catalog, setCatalog] = React.useState({ state: 'idle', groups: [] })
    // 模型目录只读一次：用 ref 记住「已发起」，避免 state 变化触发 effect 重跑后把结果丢掉。
    const catalogRequested = React.useRef(false)
    // 保存失败后要聚焦的控件 id（等错误渲染出来再移焦，键盘用户不必自己找）。
    const pendingFocus = React.useRef('')

    // 首次挂载读一次（保存成功后用回执里的表刷新，不轮询：角色只在保存时变）。
    React.useEffect(() => {
      let alive = true
      setPhase('loading')
      read().then(result => {
        if (!alive) return
        applySnapshot(result)
        setPhase('ready')
      }, error => {
        if (!alive) return
        setFailure(String(error?.message ?? error))
        setPhase('failed')
      })
      return () => { alive = false }
    }, [read])

    // 保存失败：等错误渲染出来再把焦点移到首个出错的控件（键盘用户不必自己找）。
    React.useEffect(() => {
      if (pendingFocus.current === '' || typeof document === 'undefined') return
      const element = document.getElementById(pendingFocus.current)
      pendingFocus.current = ''
      if (element !== null) element.focus()
    }, [errors])

    // 第一次打开表单时才读模型目录（一次就够；取不到就降级手填）。
    React.useEffect(() => {
      if (form === null || catalogRequested.current) return
      catalogRequested.current = true
      setCatalog({ state: 'loading', groups: [] })
      loadModels().then(value => {
        setCatalog(value === undefined
          ? { state: 'unavailable', groups: [] }
          : { state: 'ready', groups: Array.isArray(value.groups) ? value.groups : [] })
      }, () => setCatalog({ state: 'unavailable', groups: [] }))
    }, [form, loadModels])

    const openForm = index => {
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

    const change = (field, value) => setForm(current => {
      if (current === null) return current
      if (field === 'provider') return { ...current, provider: value, model: '', effort: '' }
      if (field === 'model') return { ...current, model: value, effort: '' }
      return { ...current, [field]: value }
    })

    /** 快照落到 state（首次读、409 冲突后的重读、保存回执共用）。 */
    const applySnapshot = result => {
      // 两个端点都必带 roles/allowedRoutes 数组与 revision 字符串：缺了按空处理，形状判断不在这里重复。
      setRows(result?.roles ?? [])
      setAllowed(result?.allowedRoutes ?? [])
      revision.current = result?.revision ?? ''
    }

    /**
     * 整表保存（新增/编辑/删除共用）：失败时把服务端 `problems` 按行/字段内联，
     * 其余行的问题列在表单里，并把服务端给的 `allowedRoutes` 一起展示。
     */
    const persist = async (nextRows, formIndex, verb) => {
      setSaving(true)
      setFormError('')
      setReceipt('')
      setLineProblems([])
      try {
        const result = await save(nextRows, revision.current)
        // reload-required：本进程读回的还是旧表，回执里的列表与服务端不一致（刷新会“变回旧表”）：
        // 主动重读一次快照对齐显示，同时把 revision 换成本进程真正认的那份，下一次保存才不会 409。
        // 重读失败不影响「已保存」这件事：退回保存回执（回执文案另说需重载）。
        applySnapshot(result.applied === 'reload-required' ? await read().catch(() => result) : result)
        setReceipt(`${verb} ${result.count} 个角色；applied: ${result.applied}（${result.note}）`)
        setForm(null)
        setErrors({})
        setConfirming('')
        setPhase('ready')
      } catch (error) {
        const problems = Array.isArray(error?.problems) ? error.problems : []
        const inline = {}
        const rest = []
        for (const problem of problems) {
          // 服务端字段名 reasoningEffort 在表单里叫 effort；worker 整体问题挂到 provider 下。
          const field = problem.field === 'reasoningEffort' ? 'effort' : (problem.field === 'worker' ? 'provider' : problem.field)
          const message = Array.isArray(problem.efforts) && problem.efforts.length > 0
            ? `${problem.message}（可用：${problem.efforts.join('、')}）`
            : problem.message
          if (problem.index === formIndex) inline[field] = message
          else rest.push(problem)
        }
        setErrors(inline)
        setLineProblems(rest)
        const firstFieldKey = Object.keys(inline)[0]
        if (firstFieldKey !== undefined) pendingFocus.current = idOf(firstFieldKey)
        // 服务端带回的可派路由比页面上保存的那份更新：失败时也用它刷新「可改用下面之一」。
        if (Array.isArray(error?.allowedRoutes) && error.allowedRoutes.length > 0) setAllowed(error.allowedRoutes)
        // 409：另一个页面先保存过。重读最新列表并收掉表单（旧输入基于旧表，继续保存会覆盖别人的改动）。
        if (error?.code === 'ROLES_CONFLICT') {
          try {
            applySnapshot(await read())
            setForm(null)
          } catch { /* 重读失败：只留提示，页面刷新后恢复 */ }
        }
        setFormError(String(error?.message ?? error))
      } finally {
        setSaving(false)
      }
    }

    const submit = async () => {
      if (form === null) return
      const nextErrors = {}
      const id = form.id.trim()
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) nextErrors.id = 'id 只能用小写字母/数字/连字符，且不能以连字符开头'
      else if (rows.some((row, index) => index !== form.index && row.id === id)) nextErrors.id = 'id 已存在，请换一个'
      if (form.responsibility.trim() === '') nextErrors.responsibility = '职责不能为空'
      const provider = form.provider.trim()
      const model = form.model.trim()
      if ((provider === '') !== (model === '')) {
        nextErrors[provider === '' ? 'provider' : 'model'] = 'provider 与 model 要么都填（钉路由），要么都留空（不钉路由）'
      }
      setErrors(nextErrors)
      setFormError('')
      if (Object.keys(nextErrors).length > 0) {
        pendingFocus.current = idOf(Object.keys(nextErrors)[0])
        return
      }
      const role = { id, name: form.name.trim(), responsibility: form.responsibility.trim() }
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

    const remove = async id => {
      setConfirming('')
      await persist(tableWithoutRole(rows, id), undefined, '已删除，剩余')
    }

    const providerOptions = catalog.state === 'ready'
      ? catalog.groups.map(group => ({ value: group.id, label: group.name ?? group.id }))
      : []
    if (form !== null && form.provider !== '' && !providerOptions.some(option => option.value === form.provider)) {
      providerOptions.push({ value: form.provider, label: `${form.provider}（不在当前目录）` })
    }
    const group = form === null ? undefined : catalog.groups.find(item => item.id === form.provider)
    const modelOptions = group === undefined ? [] : group.models.map(model => ({ value: model.id, label: model.name ?? model.id }))
    if (form !== null && form.model !== '' && !modelOptions.some(option => option.value === form.model)) {
      modelOptions.push({ value: form.model, label: `${form.model}（不在当前目录）` })
    }
    const selectedModel = group === undefined ? undefined : group.models.find(model => model.id === form?.model)
    const effortOptions = selectedModel === undefined || !Array.isArray(selectedModel.reasoning?.efforts)
      ? []
      : selectedModel.reasoning.efforts.map(item => ({ value: item.id, label: item.name ?? item.id }))
    if (form !== null && form.effort !== '' && !effortOptions.some(option => option.value === form.effort)) {
      effortOptions.push({ value: form.effort, label: `${form.effort}（未在目录里列出）` })
    }
    const useSelect = catalog.state === 'ready' && providerOptions.length > 0
    const routeHint = allowed.length === 0 ? '' : `可派路由：${routeListText(allowed)}`
    /** 内联错误 → 控件的 aria-invalid / aria-describedby（错误节点 id 由 Field 按下发 id 生成）。 */
    const ariaOf = field => (errors[field] === undefined
      ? {}
      : { 'aria-invalid': true, 'aria-describedby': `${idOf(field)}-error` })

    return (
      <div className="orch-roles" data-orchestrator-roles="true">
        <div className="orch-roles-head">
          <div className="orch-roles-headtext">
            <div className="orch-cfg-title">专家角色</div>
            <p className="orch-cfg-hint">角色 = 一份职责 + 可选默认路由；`task_create` 传 role 引用它。保存由服务端校验本会话白名单与 effort 档位。</p>
          </div>
          {writable && form === null
            ? <button type="button" className="orch-btn orch-btn--ghost" onClick={() => openForm(-1)}>新增角色</button>
            : null}
        </div>

        {writable ? null : <p className="orch-cfg-hint">只读：本 profile 的配置卡片不允许写入，角色编辑不可用。</p>}
        {receipt === '' ? null : <div className="orch-banner orch-banner--info" role="status">{receipt}</div>}
        {formError === '' ? null : <div className="orch-banner orch-banner--error" role="alert">{formError}</div>}

        {phase === 'loading' ? <p className="orch-cfg-hint">正在读取角色…</p> : null}
        {phase === 'failed' ? <div className="orch-banner orch-banner--error" role="alert">{`读取角色失败：${failure}`}</div> : null}
        {phase === 'ready' && rows.length === 0 && form === null
          ? h(EmptyState, {
            icon: 'inbox',
            title: '还没有角色',
            hint: '新增一个角色后，协调者可以用 task_create({ role: "<id>" }) 引用它；不钉路由则用协调者默认 worker。',
          })
          : null}

        <div className="orch-roles-list">
          {rows.map((role, index) => (
            <div className="orch-role-row" key={role.id}>
              <div className="orch-role-ident">
                <span className="orch-role-name">{role.name}</span>
                <span className="orch-role-id">{role.id}</span>
              </div>
              <div className="orch-role-resp" title={role.responsibility}>{summaryOf(role.responsibility)}</div>
              <div className="orch-role-route" title={routeTextOf(role.worker)}>{routeTextOf(role.worker)}</div>
              <div className="orch-role-actions">
                <span
                  className={role.dispatchable === false ? 'orch-role-flag orch-role-flag--bad' : 'orch-role-flag'}
                  title={role.reason ?? role.note ?? ''}
                >
                  {role.dispatchable === false ? '不可派发' : '可派发'}
                </span>
                {writable ? (confirming === role.id
                  ? [
                    <button key="confirm" type="button" className="orch-btn orch-btn--danger" disabled={saving} onClick={() => void remove(role.id)}>
                      {saving ? '删除中…' : '确认删除'}
                    </button>,
                    <button key="cancel" type="button" className="orch-btn" onClick={() => setConfirming('')}>取消</button>,
                  ]
                  : [
                    <button key="edit" type="button" className="orch-btn" onClick={() => openForm(index)}>编辑</button>,
                    <button key="delete" type="button" className="orch-btn orch-btn--quiet" onClick={() => { setConfirming(role.id); setFormError(''); setReceipt('') }}>删除</button>,
                  ])
                  : null}
              </div>
            </div>
          ))}
        </div>

        {form === null ? null : (
          <form className="orch-role-form" onSubmit={event => { event.preventDefault(); void submit() }}>
            <div className="orch-role-formtitle">{form.index === -1 ? '新增角色' : `编辑角色 · ${rows[form.index]?.id ?? form.id}`}</div>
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
              <p className="orch-cfg-hint">不填 = 不钉路由，派发用协调者默认 worker。填了 provider 与 model 必填，且须在本会话白名单内（保存时校验）。</p>
              {catalog.state === 'unavailable'
                ? <p className="orch-cfg-hint orch-cfg-hint--warn">读不到宿主模型目录：请手填 provider/model/effort，保存时仍按白名单与目录校验。</p>
                : null}
              <Field id="role-editor-provider" label="provider" error={errors.provider}>
                {useSelect
                  ? (
                    <select id="role-editor-provider" className={INPUT_CLASS} value={form.provider} disabled={saving}
                      {...ariaOf('provider')}
                      onChange={event => change('provider', event.target.value)}>
                      <option value="">（不钉路由）</option>
                      {providerOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  )
                  : (
                    <input id="role-editor-provider" className={INPUT_CLASS} value={form.provider} autoComplete="off" disabled={saving}
                      {...ariaOf('provider')}
                      onChange={event => change('provider', event.target.value)} />
                  )}
              </Field>
              {errors.provider === undefined || routeHint === '' ? null : <div className="orch-role-routes">{routeHint}</div>}
              <Field id="role-editor-model" label="model" error={errors.model}>
                {useSelect && form.provider !== ''
                  ? (
                    <select id="role-editor-model" className={INPUT_CLASS} value={form.model} disabled={saving}
                      {...ariaOf('model')}
                      onChange={event => change('model', event.target.value)}>
                      <option value="">（未选）</option>
                      {modelOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  )
                  : (
                    <input id="role-editor-model" className={INPUT_CLASS} value={form.model} autoComplete="off" disabled={saving}
                      {...ariaOf('model')}
                      onChange={event => change('model', event.target.value)} />
                  )}
              </Field>
              <Field id="role-editor-effort" label="reasoningEffort" hint="不填 = 用模型默认档位" error={errors.effort}>
                {effortOptions.length === 0
                  ? (
                    <input id="role-editor-effort" className={INPUT_CLASS} value={form.effort} autoComplete="off" disabled={saving}
                      {...ariaOf('effort')}
                      onChange={event => change('effort', event.target.value)} />
                  )
                  : (
                    <select id="role-editor-effort" className={INPUT_CLASS} value={form.effort} disabled={saving}
                      {...ariaOf('effort')}
                      onChange={event => change('effort', event.target.value)}>
                      <option value="">（模型默认）</option>
                      {effortOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  )}
              </Field>
            </fieldset>

            {lineProblems.length === 0 ? null : (
              <div className="orch-role-problems">
                {lineProblems.map((problem, index) => (
                  <div key={index} className="orch-role-error">{`第 ${(problem.index ?? 0) + 1} 个角色${problem.field === undefined ? '' : `（${problem.field}）`}：${problem.message}`}</div>
                ))}
                {routeHint === '' ? null : <div className="orch-role-routes">{routeHint}</div>}
              </div>
            )}

            <div className="orch-cfg-actions">
              <button type="submit" className="orch-btn orch-btn--primary" disabled={saving}>{saving ? '保存中…' : '保存角色'}</button>
              <button type="button" className="orch-btn" disabled={saving} onClick={() => setForm(null)}>取消</button>
            </div>
          </form>
        )}
      </div>
    )
  }
}

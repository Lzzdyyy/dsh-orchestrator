/**
 * 角色编辑器的**保存载荷**（纯函数，不进 React）：
 * `roles-snapshot` 的每一行是「可编辑六键 + 只读投影」（`dispatchable` / `note` / `reason` /
 * `builtin` / `overridden` / `effortPreference`，未钉路由时 `worker: null`）；
 * `roles-save` 只认 id/name/responsibility/worker/sandbox/gate 六个键。
 * 所以整表回传前必须过这一层：投影字段丢掉、`worker: null` 直接省略（形状校验只认对象）。
 * 回归会用 test/roles/roles-ui.test.js 的载荷断言变红。
 * @param {object} row 快照里的角色行
 * @returns {{id: string, name: string, responsibility: string, worker?: object, sandbox?: string, gate?: string}} 保存用角色
 */
/** 快照里的角色行（可编辑六键 + 只读投影）。 */
export interface EditableRoleRow {
  id: string
  name: string
  responsibility: string
  worker?: object | null
  sandbox?: string
  gate?: string
  [key: string]: unknown
}

/** 整表保存用的角色（只留可编辑六键）。 */
export interface EditableRole {
  id: string
  name: string
  responsibility: string
  worker?: object
  sandbox?: string
  gate?: string
}

export const editableRoleOf = (row: EditableRoleRow): EditableRoleRow => ({
  id: row.id,
  name: row.name,
  responsibility: row.responsibility,
  ...(row.worker === null || row.worker === undefined ? {} : { worker: row.worker }),
  ...(row.sandbox === undefined ? {} : { sandbox: row.sandbox }),
  ...(row.gate === undefined ? {} : { gate: row.gate }),
})

/**
 * 新增/编辑后的整表：新增追加到末尾，编辑替换该下标；其余行一律过 `editableRoleOf`。
 * 编辑时把原行的 sandbox / gate 带过来：表单还没有这两个下拉（阶段 4 才加），
 * 不带就会在只改名字时把角色默认静默丢掉。
 * @param {object[]} rows 当前快照行
 * @param {number} index 编辑下标（-1 = 新增）
 * @param {object} role 表单算出的角色
 */
export const tableWithRole = (rows: EditableRoleRow[], index: number, role: EditableRoleRow): EditableRoleRow[] => (index === -1
  ? [...rows, role]
  : rows.map((row, at) => (at === index
    ? { sandbox: row.sandbox, gate: row.gate, ...role }
    : row))).map(editableRoleOf)

/** 删除后的整表：按 id 过滤，其余行同样只留可编辑六键。 */
export const tableWithoutRole = (rows: EditableRoleRow[], id: string): EditableRoleRow[] => rows.filter(row => row.id !== id).map(editableRoleOf)

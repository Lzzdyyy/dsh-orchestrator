/**
 * 角色编辑器的**保存载荷**（纯函数，不进 React）：
 * `roles-snapshot` 的每一行是「可编辑四键 + 只读投影」（`dispatchable` / `note` / `reason` /
 * `builtin` / `overridden` / `effortPreference` / `taskMode`，未钉路由时 `worker: null`）；
 * `roles-save` 只认 id/name/responsibility/worker 四个键。
 * 所以整表回传前必须过这一层：投影字段丢掉、`worker: null` 直接省略（形状校验只认对象）。
 * 回归会用 test/roles/roles-ui.test.js 的载荷断言变红。
 * @param {object} row 快照里的角色行
 * @returns {{id: string, name: string, responsibility: string, worker?: object}} 保存用角色
 */
export const editableRoleOf = row => ({
  id: row.id,
  name: row.name,
  responsibility: row.responsibility,
  ...(row.worker === null || row.worker === undefined ? {} : { worker: row.worker }),
})

/**
 * 新增/编辑后的整表：新增追加到末尾，编辑替换该下标；其余行一律过 `editableRoleOf`。
 * @param {object[]} rows 当前快照行
 * @param {number} index 编辑下标（-1 = 新增）
 * @param {object} role 表单算出的角色
 */
export const tableWithRole = (rows, index, role) => (index === -1
  ? [...rows, role]
  : rows.map((row, at) => (at === index ? role : row))).map(editableRoleOf)

/** 删除后的整表：按 id 过滤，其余行同样只留可编辑四键。 */
export const tableWithoutRole = (rows, id) => rows.filter(row => row.id !== id).map(editableRoleOf)

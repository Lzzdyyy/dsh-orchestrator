// 侧栏运行态的唯一来源：宿主 dsh-client-ui-workspace 的私有 runningChildCount。
// 来源：DSH app.asar 源码行 845889-893（对应压缩副本 837437 行）；宿主没有导出这个 helper，
// 不能 import，所以这里按「同一数据源 + 同一谓词」逐字镜像，不自创别的聚合信号。
// 数据源固定为 projectionsBySession[parentId].values.subagentCatalog
// （SubagentCatalogEntry[]，entry.id 是子会话 id），谓词为
// (statuses.get(id)?.running ?? byId[id]?.running) === true。

export interface CatalogEntryLike {
  readonly id?: string
}

export interface RunningChildListLike {
  readonly byId?: Readonly<Record<string, { readonly running?: boolean } | undefined>>
  readonly projectionsBySession?: Readonly<Record<string, {
    readonly values?: { readonly subagentCatalog?: readonly CatalogEntryLike[] }
  } | undefined>>
}

export interface ChildStatusLike {
  readonly running?: boolean
  readonly completionFailed?: boolean
}

type ChildStatuses = ReadonlyMap<string, ChildStatusLike> | undefined

const childIdsOf = (list: RunningChildListLike, parentId: string): readonly string[] => {
  const catalog = list.projectionsBySession?.[parentId]?.values?.subagentCatalog
  if (!Array.isArray(catalog)) return []
  return catalog
    .map(child => child.id)
    .filter((id): id is string => typeof id === 'string' && id !== '')
}

/** 运行中子会话数：与宿主侧栏 runningChildCount 同一数据源 + 同一谓词。 */
export function runningChildCount(list: RunningChildListLike, parentId: string, statuses: ChildStatuses): number {
  return childIdsOf(list, parentId).reduce(
    (count, childId) => count + ((statuses?.get(childId)?.running ?? list.byId?.[childId]?.running) === true ? 1 : 0),
    0,
  )
}

/** 失败子会话数：只用于单独标注，不冒泡成整体失败。 */
export function failedChildCount(list: RunningChildListLike, parentId: string, statuses: ChildStatuses): number {
  return childIdsOf(list, parentId).reduce(
    (count, childId) => count + (statuses?.get(childId)?.completionFailed === true ? 1 : 0),
    0,
  )
}

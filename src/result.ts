// 结果联合的公共工具：只放后端消费端用的穷尽性收口。

/** 穷尽性收口：联合新增成员时，未处理的 switch 分支在编译期报错。 */
export function assertNever(value: never): never {
  throw new Error(`未处理的分支：${JSON.stringify(value)}`)
}

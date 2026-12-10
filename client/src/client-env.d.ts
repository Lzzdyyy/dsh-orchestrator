/**
 * 客户端的环境声明（vite 特有的模块形态）。
 *
 * 样式表以 `?inline` 导入（平台只 serve 一个 JS，`.css` 路由 404），构建期内联成字符串；
 * 运行时就是默认导出的 `string`。
 */
declare module '*.css?inline' {
  const text: string
  export default text
}

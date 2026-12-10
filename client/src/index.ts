/**
 * dsh-orchestrator 客户端入口（P7 / T7.2：UI 源码已全部迁入 client/src/**）。
 *
 * 构建链：`client/src/**`（ESM 源码）--vite--> `dist/client.js`（classic script）。
 * 平台 `clientExportOf()` 把 package.json `exports["./client"]` 指向的文件**原样** serve 成
 * `/plugins/<id>/client.js` 给 <script> 加载，所以：
 * - 产物里不能有顶层 import/export（源码的 ESM 在构建期被摊平）；本条由 test/client/client-build.test.js 守；
 * - 样式表用 `./styles.css?inline` 内联回 JS（.css 路由平台不 serve）；
 * - 模块 id 必须等于 package.json 的 name（平台按包名索引，不一致会半静默丢弃）；
 * - `react` / `react/jsx-runtime` 是 external：产物里的 `require("react")` 落在 factory 闭包里，
 *   由宿主的平台模块表提供（与 dsh-context 同款），所以源码直接 `import { useState } from 'react'`。
 *
 * `window.__ModuleLoader__.load({ id, factory })` 这层壳由构建的 banner / intro / footer 生成
 * （见 vite.client.config.mjs）；这里只导出插件模块本体——factory 的返回值就是这些导出。
 */
export { apply, inject, __test } from './client.tsx'

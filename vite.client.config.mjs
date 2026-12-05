import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

// 宿主外壳初始化一张冻结的平台模块表（PLATFORM_MODULES），并把 `require` 交给每个
// `__ModuleLoader__.load({ factory })`。这些 specifier 必须留给那张表：打进产物就等于第二份 React，
// hooks 全废。dsh-context / 官方 UI 包用的就是同一套（react 作为 optional peerDependency）。
const PLATFORM_MODULES = ['react', 'react/jsx-runtime', 'react-dom']

// 客户端构建：`client/src/**`（ESM 源码）→ `dist/client.js`（平台要求的 classic script）。
//
// 平台契约（0.2.2-rc.3，证据见 reports/t0.1-probes.md §3.8 / 设计文档「关键约束」）：
// - `clientExportOf()` 读 package.json 的 `exports["./client"]`，把那个文件**原样 serve** 成
//   `/plugins/<id>/client.js` → 平台不打包，那个文件自己必须是 classic script；
// - 只 serve 一个 JS（+ 同名 `.map`），CSS 路由白名单不含 `.css` → 样式只能 `?inline` 进 JS；
// - 平台按 `exports["./client"]` 的**文件内容**算 rev，所以产物文件名固定、不带 hash。
//
// 因此：lib mode + cjs + `entryFileNames: 'client.js'`，顶层不许出现 import/export；产物整段被
// banner / intro / footer 包进 `window.__ModuleLoader__.load({ id, factory: (require) => { … } })`，
// 于是源码里的 `import { useState } from 'react'` 自然变成 factory 内的 `require("react")`，
// 由宿主平台模块表回答（与 dsh-context 的 tsdown 配置同款）。
//
// P2-5（S9′）：体积是交付预算（`dist/client.js` ≤ 172 KiB，闸门 scripts/check-client-size.mjs），
// 默认开 esbuild minify；sourcemap 保留，线上排查按 map 还原。
// 需要读可读产物时：`CLIENT_MINIFY=0 pnpm run build`（只影响本次构建，不入库）。
export default defineConfig({
  // S0（JSX 迁移）：源码继续用 `.js` 后缀，靠 esbuild 的 loader 覆盖把 `.js` 按 JSX 解析。
  // - vite 默认 esbuild 插件 include 只含 jsx/tsx，且 exclude 默认排除 `.js`，两个都要显式改；
  // - 自动运行时 + `jsxImportSource: 'react'`：JSX 编译成对 `react/jsx-runtime` 的调用（同样是平台
  //   模块表里的条目），组件文件不需要再 import `h`，`<>` 片段也直接可用。
  // - include 覆盖 `client/src/**`（含 views/ 与 workbench/ 子目录）：组件按模块拆文件后，
  //   子目录里的 `.js` 同样含 JSX，必须一起走 esbuild 的 jsx loader。
  esbuild: {
    include: /[\\/]client[\\/]src[\\/].+\.js$/,
    exclude: [],
    loader: 'jsx',
    jsx: 'automatic',
    jsxImportSource: 'react',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: process.env.CLIENT_MINIFY === '0' ? false : 'esbuild',
    // 平台是 Chromium（Electron / Web GUI），按 ES2022 输出即可；不降到更老语法，避免产物变形。
    target: 'es2022',
    lib: {
      entry: 'client/src/index.js',
      formats: ['cjs'],
      fileName: () => 'client.js',
    },
    rollupOptions: {
      external: PLATFORM_MODULES,
      // 平台按固定名字取文件；`dist/client.js` 与 `dist/client.js.map` 成对入库。
      output: {
        entryFileNames: 'client.js',
        // `require("react")` 直接就是宿主那份 React 对象：默认导入 / 具名导入都按「模块表条目即
        // 该对象」处理，不套一层 interop 包装（zustand 的 React 入口用的就是默认导入）。
        interop: 'default',
        // 平台模块 id 必须等于包名（DSH client-modules 按包名索引），scoped 包也一样。
        banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory: (require) => {`,
        intro: 'var module = { exports: {} }; var exports = module.exports;',
        footer: 'return module.exports; } });',
      },
    },
  },
})

import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }

// 宿主平台模块表：React / JSX runtime 必须 external，由 __ModuleLoader__ 的 require 提供。
const PLATFORM_MODULES = ['react', 'react/jsx-runtime', 'react-dom']

// 平台只 serve exports["./client"] 指向的单个 classic script；这里输出 CJS，
// 再用 banner/intro/footer 包进 window.__ModuleLoader__.load({ id, factory })。
export default defineConfig({
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'react',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: 'esbuild',
    target: 'es2022',
    lib: {
      entry: 'client/src/index.tsx',
      formats: ['cjs'],
      fileName: () => 'client.js',
    },
    rollupOptions: {
      external: PLATFORM_MODULES,
      output: {
        entryFileNames: 'client.js',
        interop: 'default',
        banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory: (require) => {`,
        intro: 'var module = { exports: {} }; var exports = module.exports;',
        footer: 'return module.exports; } });',
      },
    },
  },
})

import esbuild from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const entryFile = path.join(rootDir, 'src', 'client', 'index.jsx')
const outFile = path.join(rootDir, 'client.js')
const isWatch = process.argv.includes('--watch')

/**
 * 将 `import React ... from 'react'` 映射到 DSH 宿主工厂传入的 `require('react')`
 * 确保输出单文件零外部打包体积，100% 符合 dsh-plugin-guide.md 规范
 */
const dshReactExternalPlugin = {
  name: 'dsh-react-external',
  setup(build) {
    build.onResolve({ filter: /^react$/ }, () => ({
      path: 'react',
      namespace: 'dsh-react',
    }))
    build.onLoad({ filter: /.*/, namespace: 'dsh-react' }, () => ({
      contents: 'module.exports = __dsh_require("react");',
      loader: 'js',
    }))
  },
}

const banner = `/**
 * DeepSeek Harness - 四川大学教务系统 (URP) Web UI 客户端
 * 由 src/client 模块化源码经 esbuild 构建生成
 */
function __scu_urp_client_factory__(__dsh_require) {
`

const footer = `
  return __scu_client_entry__.default || __scu_client_entry__;
}

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
    id: '@local/scu-urp',
    factory: __scu_urp_client_factory__,
  });
  window.__ModuleLoader__.load({
    id: 'dsh-plugin-scu-urp',
    factory: __scu_urp_client_factory__,
  });
}
`

const buildOptions = {
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  format: 'iife',
  globalName: '__scu_client_entry__',
  platform: 'browser',
  target: ['es2020'],
  jsx: 'transform',
  minify: !isWatch,
  sourcemap: false,
  legalComments: 'none',
  banner: { js: banner },
  footer: { js: footer },
  plugins: [dshReactExternalPlugin],
}

if (isWatch) {
  const ctx = await esbuild.context(buildOptions)
  await ctx.watch()
  console.log('[SCU-URP] 正在监听 src/client 变更...')
} else {
  const start = Date.now()
  const tmpOutFile = `${outFile}.${process.pid}.tmp`
  try {
    await esbuild.build({ ...buildOptions, outfile: tmpOutFile })
    fs.renameSync(tmpOutFile, outFile)
  } catch (err) {
    try {
      if (fs.existsSync(tmpOutFile)) fs.unlinkSync(tmpOutFile)
    } catch (_) {}
    throw err
  }
  const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1)
  console.log(`[SCU-URP] client.js 构建完成 (${sizeKb} KB, ${Date.now() - start}ms)`)
}

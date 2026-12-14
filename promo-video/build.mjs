import esbuild from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.join(__dirname, 'dist')
fs.mkdirSync(distDir, { recursive: true })

const start = Date.now()
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'main.jsx')],
  outfile: path.join(distDir, 'bundle.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  jsx: 'automatic',
  minify: false,
  sourcemap: false,
  nodePaths: [path.join(__dirname, 'node_modules')],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
})

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=1920, initial-scale=1.0" />
  <title>川大教务 DSH 插件宣传演示</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body, #root {
      width: 1920px;
      height: 1080px;
      overflow: hidden;
      background: #0b1020;
      font-family: "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
      user-select: none;
    }
    /* 隐藏演示窗口内部滚动条让画面更纯净 */
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: rgba(127, 127, 127, 0.25); border-radius: 99px; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script src="./bundle.js"></script>
</body>
</html>`

fs.writeFileSync(path.join(distDir, 'index.html'), html, 'utf-8')
const sizeKb = (fs.statSync(path.join(distDir, 'bundle.js')).size / 1024).toFixed(1)
console.log(`[PromoStudio] 构建完成 (${sizeKb} KB, ${Date.now() - start}ms)`)

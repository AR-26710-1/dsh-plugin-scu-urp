import esbuild from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const entryFile = path.join(rootDir, 'src', 'client', 'standalone.jsx')
const outDir = path.join(rootDir, 'dist-web')
const outJsFile = path.join(outDir, 'app.js')
const isWatch = process.argv.includes('--watch')

function buildBaseCssContent() {
  return `html,
body,
#root {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
}
#root {
  display: flex;
  flex-direction: column;
}
@media (prefers-color-scheme: dark) {
  html,
  body {
    background: #121316;
    color: #eceef2;
    color-scheme: dark;
  }
}
`
}

function buildHtmlContent() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>川大教务助手</title>
    <link rel="icon" type="image/png" href="./icon.png" />
    <link rel="icon" type="image/svg+xml" href="./icon.svg" />
    <link rel="stylesheet" href="./base.css" />
  </head>
  <body>
    <div id="root"></div>
    <script src="./app.js"></script>
  </body>
</html>
`
}

function prepareStaticAssets() {
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'base.css'), buildBaseCssContent(), 'utf-8')
  fs.writeFileSync(path.join(outDir, 'index.html'), buildHtmlContent(), 'utf-8')
  const tauriIconPath = path.join(rootDir, 'src-tauri', 'icons', 'icon.png')
  const rootIconPngPath = path.join(rootDir, 'icon.png')
  if (fs.existsSync(tauriIconPath)) {
    fs.copyFileSync(tauriIconPath, path.join(outDir, 'icon.png'))
  } else if (fs.existsSync(rootIconPngPath)) {
    fs.copyFileSync(rootIconPngPath, path.join(outDir, 'icon.png'))
  }
  const svgPath = path.join(rootDir, 'icon.svg')
  if (fs.existsSync(svgPath)) {
    fs.copyFileSync(svgPath, path.join(outDir, 'icon.svg'))
  }
}

const buildOptions = {
  entryPoints: [entryFile],
  outfile: outJsFile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  jsx: 'transform',
  minify: !isWatch,
  sourcemap: false,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': isWatch ? '"development"' : '"production"',
  },
}

prepareStaticAssets()

if (isWatch) {
  const ctx = await esbuild.context(buildOptions)
  await ctx.watch()
  console.log('[SCU-URP] 正在监听 src/client 独立 Web 构建变更...')
} else {
  const start = Date.now()
  const tmpOutJsFile = `${outJsFile}.${process.pid}.tmp`
  try {
    await esbuild.build({ ...buildOptions, outfile: tmpOutJsFile })
    fs.renameSync(tmpOutJsFile, outJsFile)
  } catch (err) {
    try {
      if (fs.existsSync(tmpOutJsFile)) fs.unlinkSync(tmpOutJsFile)
    } catch (_) {}
    throw err
  }
  const sizeKb = (fs.statSync(outJsFile).size / 1024).toFixed(1)
  console.log(`[SCU-URP] dist-web 构建完成 (app.js ${sizeKb} KB, ${Date.now() - start}ms)`)
}

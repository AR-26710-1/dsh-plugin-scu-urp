/**
 * 前端核心模块自动化单测运行器（零外部测试框架依赖：node --test + 现有 esbuild）
 * 1. 使用 esbuild 将 src/client/utils.js、api.js、UiPrimitives.jsx 轻量构建为 ESM 临时模块（置于系统临时目录，不污染工作区）
 * 2. 拉起 `node --test tests/client/*.test.mjs` 执行全量前端核心单测
 * 3. 测试完成后自动清理临时目录并透传退出码
 */
import esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')
const cacheParent = path.join(repoRoot, 'node_modules', '.cache')
fs.mkdirSync(cacheParent, { recursive: true })
const tmpDir = fs.mkdtempSync(path.join(cacheParent, 'scu-urp-client-tests-'))

try {
  const common = {
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node18'],
    jsx: 'transform',
    sourcemap: false,
    packages: 'external',
  }

  await Promise.all([
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'utils.js')],
      outfile: path.join(tmpDir, 'utils.mjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'api.js')],
      outfile: path.join(tmpDir, 'api.mjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'components', 'UiPrimitives.jsx')],
      outfile: path.join(tmpDir, 'UiPrimitives.mjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'views', 'SettingsView.jsx')],
      outfile: path.join(tmpDir, 'SettingsView.mjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'grabGroups.js')],
      outfile: path.join(tmpDir, 'grabGroups.mjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'grabPhases.js')],
      outfile: path.join(tmpDir, 'grabPhases.mjs'),
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(repoRoot, 'src', 'client', 'grabFilters.js')],
      outfile: path.join(tmpDir, 'grabFilters.mjs'),
    }),
  ])

  const testFiles = fs
    .readdirSync(__dirname)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join(__dirname, name))

  const res = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: repoRoot,
    env: {
      ...process.env,
      SCU_CLIENT_TEST_BUNDLE_DIR: tmpDir,
    },
    stdio: 'inherit',
  })

  process.exitCode = typeof res.status === 'number' ? res.status : 1
} finally {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch (_) {}
}

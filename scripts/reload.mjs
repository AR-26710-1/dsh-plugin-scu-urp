import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const forceStart = process.argv.includes('--start')

const steps = [
  { label: '构建 DSH 前端 (client.js)', script: 'scripts/build-client.mjs', args: [] },
  { label: '构建独立 Web / Tauri 前端 (dist-web/)', script: 'scripts/build-web.mjs', args: [] },
  { label: '同步 Tauri 后端副本 (src-tauri/resources/server/)', script: 'scripts/sync-server-resources.mjs', args: [] },
  {
    label: forceStart ? '平滑重启或拉起本地后端' : '平滑重启运行中的本地后端',
    script: 'scripts/restart-server.mjs',
    args: forceStart ? [] : ['--if-running'],
  },
]

for (const step of steps) {
  console.log(`\n[SCU-URP reload] ▶ ${step.label}`)
  const res = spawnSync(process.execPath, [path.join(repoRoot, step.script), ...step.args], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
  if (res.status !== 0) {
    console.error(`\n[SCU-URP reload] ✗ 步骤失败: ${step.label} (exit=${res.status ?? 'unknown'})`)
    process.exit(res.status || 1)
  }
}

console.log('\n[SCU-URP reload] ✓ 全部构建、同步与后端重载完成！')
console.log('  • 若改动了前端 UI (src/client/**)：在 DSH 窗口按 Ctrl+R 刷新页面即可生效；')
console.log('  • 若改动了后端 (server/*.py)：运行中的后端已自动平滑替换为最新代码；')
console.log('  • 仅当修改了宿主入口 index.js 时，才需要重启 DSH（后端会跟随自动回收）。')

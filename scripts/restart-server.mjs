import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const serverDir = path.join(repoRoot, 'server')
const SERVICE_NAME = 'scu-urp-bridge'
const DEFAULT_SERVICE_URL = 'http://127.0.0.1:48080'
const POLLUTED_PY_ENV_KEYS = ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'VIRTUAL_ENV']

const args = process.argv.slice(2)
const ifRunningOnly = args.includes('--if-running')

function resolveDataRoot() {
  const envDataDir = (process.env.SCU_DATA_DIR || '').trim()
  if (envDataDir) return path.resolve(envDataDir)
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'scu-urp')
  }
  return serverDir
}

function isLoopbackHttpUrl(u) {
  try {
    const parsed = new URL(u)
    if (parsed.protocol !== 'http:') return false
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  } catch {
    return false
  }
}

function getTargetServiceUrl(dataRoot) {
  const runtimePath = path.join(dataRoot, 'runtime.json')
  try {
    const data = JSON.parse(fs.readFileSync(runtimePath, 'utf-8'))
    if (
      data &&
      data.service === SERVICE_NAME &&
      typeof data.serviceUrl === 'string' &&
      isLoopbackHttpUrl(data.serviceUrl.trim())
    ) {
      return data.serviceUrl.trim().replace(/\/+$/, '')
    }
  } catch {}
  return DEFAULT_SERVICE_URL
}

function readAuthToken(dataRoot) {
  const candidates = [
    path.join(dataRoot, '.auth_secret'),
    path.join(serverDir, '.auth_secret'),
    path.join(repoRoot, '.auth_secret'),
  ]
  for (const p of candidates) {
    try {
      const t = fs.readFileSync(p, 'utf-8').trim()
      if (t) return t
    } catch {}
  }
  return ''
}

function computeTokenFingerprint(token) {
  if (!token) return ''
  return crypto.createHash('sha256').update(`scu-fp:${token.trim()}`).digest('hex').slice(0, 12)
}

function computeServerCodeFingerprint(targetDir) {
  const files = []
  for (const sub of ['', 'routers']) {
    const dir = sub ? path.join(targetDir, sub) : targetDir
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!entry.name.endsWith('.py') || entry.name.startsWith('test_')) continue
      files.push({
        rel: sub ? `${sub}/${entry.name}` : entry.name,
        fullPath: path.join(dir, entry.name),
      })
    }
  }
  if (files.length === 0) return ''
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const hasher = crypto.createHash('sha256')
  for (const item of files) {
    try {
      const data = fs.readFileSync(item.fullPath)
      hasher.update(Buffer.from(`${item.rel}\0`, 'utf-8'))
      hasher.update(data)
    } catch {}
  }
  return hasher.digest('hex').slice(0, 12)
}

function sanitizePythonEnv(baseEnv, extra = {}) {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (POLLUTED_PY_ENV_KEYS.includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  return {
    ...env,
    PYTHONNOUSERSITE: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    ...extra,
  }
}

function hasUvicornPackage(pythonExePath) {
  try {
    const exeDir = path.dirname(pythonExePath)
    return [
      path.join(exeDir, 'Lib', 'site-packages', 'uvicorn', '__init__.py'),
      path.join(exeDir, '..', 'Lib', 'site-packages', 'uvicorn', '__init__.py'),
    ].some((p) => fs.existsSync(p))
  } catch {
    return false
  }
}

function resolvePythonRuntime() {
  const customBin = (process.env.SCU_PYTHON_BIN || '').trim()
  if (customBin && fs.existsSync(customBin)) {
    return { bin: customBin, prefixArgs: [] }
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '')
    const orderedBases = [
      path.join(repoRoot, 'src-tauri', 'resources', 'python-runtime'),
      path.join(serverDir, '.venv', 'Scripts'),
      path.join(repoRoot, '.venv', 'Scripts'),
      localAppData && path.join(localAppData, 'Programs', 'Python', 'Python312'),
      localAppData && path.join(localAppData, 'Programs', 'Python', 'Python313'),
      localAppData && path.join(localAppData, 'Programs', 'Python', 'Python311'),
    ].filter(Boolean)

    for (const base of orderedBases) {
      for (const name of ['pythonw.exe', 'python.exe']) {
        const cand = path.join(base, name)
        if (fs.existsSync(cand) && hasUvicornPackage(cand)) {
          return { bin: cand, prefixArgs: [] }
        }
      }
    }
    for (const base of orderedBases) {
      for (const name of ['pythonw.exe', 'python.exe']) {
        const cand = path.join(base, name)
        if (fs.existsSync(cand)) {
          return { bin: cand, prefixArgs: [] }
        }
      }
    }
    const winDir = process.env.WINDIR || 'C:\\Windows'
    const pyw = path.join(winDir, 'pyw.exe')
    if (fs.existsSync(pyw)) {
      return { bin: pyw, prefixArgs: ['-3.12'] }
    }
    return { bin: 'py', prefixArgs: ['-3.12'] }
  }
  const unixVenv = path.join(serverDir, '.venv', 'bin', 'python')
  if (fs.existsSync(unixVenv)) {
    return { bin: unixVenv, prefixArgs: [] }
  }
  return { bin: 'python3', prefixArgs: [] }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function isProcessPythonByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 2000,
      })
      const lower = String(out || '').toLowerCase()
      return lower.includes('python.exe') || lower.includes('pythonw.exe')
    } catch {
      return false
    }
  }
  return true
}

function readRuntimeParentPid(dataRoot) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataRoot, 'runtime.json'), 'utf-8'))
    const p = Number(data?.parentPid)
    return Number.isInteger(p) && p > 0 ? p : null
  } catch {
    return null
  }
}

async function probeHealth(serviceUrl) {
  try {
    const res = await fetch(`${serviceUrl}/api/health`, {
      headers: { Connection: 'close' },
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (!data || typeof data !== 'object') return null
    if (data.service && data.service !== SERVICE_NAME) return { __conflict: true, ...data }
    if (!data.service && data.status !== 'ok') return null
    return data
  } catch {
    return null
  }
}

async function stopExistingBackend(serviceUrl, token, health) {
  const headers = {}
  if (token) {
    headers['X-Auth-Token'] = token
    headers['Authorization'] = `Bearer ${token}`
  }

  try {
    await fetch(`${serviceUrl}/api/system/shutdown`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(1500),
    }).catch(() => null)
  } catch {}

  // 最长等待 5s 确认端口释放（新版百毫秒内退出，旧版约 3.15s）
  const deadline = Date.now() + 5000
  let step = 0
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, step < 10 ? 100 : 200))
    step += 1
    if (!(await probeHealth(serviceUrl))) {
      return true
    }
  }

  const pid = Number(health?.pid)
  if (pid && isProcessPythonByPid(pid)) {
    console.log(`[SCU-URP] 优雅关闭超时，正在核验并强制终止旧后端 PID ${pid}...`)
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 150))
      if (!(await probeHealth(serviceUrl))) return true
    }
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 3000,
        })
      } catch {}
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 150))
        if (!(await probeHealth(serviceUrl))) return true
      }
    }
  }
  return !(await probeHealth(serviceUrl))
}

function launchDaemon(serviceUrl, dataRoot, token, hostMode, parentPid) {
  const dataSubDir = path.join(dataRoot, 'data')
  fs.mkdirSync(dataSubDir, { recursive: true })
  const logFile = path.join(dataSubDir, 'daemon.log')
  const serverScript = path.join(serverDir, 'app.py')
  const spawnDaemonScript = path.join(serverDir, 'spawn_daemon.py')
  const { bin, prefixArgs } = resolvePythonRuntime()

  let host = '127.0.0.1'
  let port = '48080'
  try {
    const u = new URL(serviceUrl)
    host = u.hostname || host
    port = String(u.port || 48080)
  } catch {}

  const extraEnv = {
    SCU_DATA_DIR: dataRoot,
    SCU_HOST_MODE: hostMode || 'standalone',
    SCU_PORT: port,
  }
  if (token) extraEnv.SCU_AUTH_TOKEN = token
  if (parentPid) extraEnv.SCU_PARENT_PID = String(parentPid)
  const childEnv = sanitizePythonEnv(process.env, extraEnv)
  const expectFp = computeTokenFingerprint(token)

  if (process.platform === 'win32' && fs.existsSync(spawnDaemonScript)) {
    const launcherArgs = [
      ...prefixArgs,
      spawnDaemonScript,
      '--app', serverScript,
      '--log', logFile,
      '--host', host,
      '--port', port,
    ]
    if (expectFp) {
      launcherArgs.push('--expect-fingerprint', expectFp)
    }
    const out = execFileSync(bin, launcherArgs, {
      cwd: serverDir,
      encoding: 'utf-8',
      windowsHide: true,
      timeout: 12000,
      env: childEnv,
    }).trim()
    try {
      return JSON.parse(out)
    } catch {
      return { pid: null }
    }
  }

  const outFd = fs.openSync(logFile, 'a')
  try {
    const child = spawn(bin, [...prefixArgs, serverScript], {
      cwd: serverDir,
      detached: true,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
      env: childEnv,
    })
    child.unref()
    return { pid: child.pid || null }
  } finally {
    try { fs.closeSync(outFd) } catch {}
  }
}

async function waitReady(serviceUrl, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  let step = 0
  while (Date.now() < deadline) {
    const info = await probeHealth(serviceUrl)
    if (info && !info.__conflict) return info
    await new Promise((r) => setTimeout(r, step < 6 ? 80 : step < 14 ? 150 : 250))
    step += 1
  }
  return null
}

async function main() {
  const dataRoot = resolveDataRoot()
  let serviceUrl = getTargetServiceUrl(dataRoot)
  let health = await probeHealth(serviceUrl)

  if (!health && serviceUrl !== DEFAULT_SERVICE_URL) {
    const fallbackHealth = await probeHealth(DEFAULT_SERVICE_URL)
    if (fallbackHealth) {
      serviceUrl = DEFAULT_SERVICE_URL
      health = fallbackHealth
    }
  }

  if (health?.__conflict) {
    console.error(`[SCU-URP] 错误: ${serviceUrl} 已被非 ${SERVICE_NAME} 服务占用，终止重启`)
    process.exit(1)
  }

  if (health?.hostMode === 'tauri') {
    console.log(`[SCU-URP] 检测到 ${serviceUrl} (PID ${health.pid || '--'}) 由 Tauri 桌面端托管，已跳过外部强杀；请在桌面端「设置 → 本地服务引擎」点击「重启后端」。`)
    process.exit(0)
  }

  if (!health && ifRunningOnly) {
    console.log('[SCU-URP] 当前未检测到运行中的本地后端服务，跳过重启（如需强制拉起请运行 npm run restart:server）。')
    process.exit(0)
  }

  const token = readAuthToken(dataRoot)
  const previousPid = health?.pid || null
  const previousHostMode = health?.hostMode || 'standalone'
  const rawParentPid = Number(health?.parentPid) || readRuntimeParentPid(dataRoot)
  const preservedParentPid = rawParentPid && isPidAlive(rawParentPid) ? rawParentPid : null
  const nextHostMode = previousHostMode === 'dsh' && preservedParentPid ? 'dsh' : (health ? previousHostMode : 'standalone')

  if (health) {
    console.log(`[SCU-URP] 正在停止旧后端 (PID ${previousPid || '--'}, mode=${previousHostMode}, ${serviceUrl})...`)
    const stopped = await stopExistingBackend(serviceUrl, token, health)
    if (!stopped) {
      console.error(`[SCU-URP] 错误: 旧后端 PID ${previousPid || '--'} 未能退出释放端口 ${serviceUrl}`)
      process.exit(1)
    }
  }

  console.log(`[SCU-URP] 正在拉起最新后端 (${serviceUrl}, mode=${nextHostMode}${preservedParentPid ? `, parentPid=${preservedParentPid}` : ''})...`)
  try {
    launchDaemon(serviceUrl, dataRoot, token, nextHostMode, preservedParentPid)
  } catch (err) {
    console.error(`[SCU-URP] 拉起后端失败: ${err?.message || err}`)
    process.exit(1)
  }

  const freshHealth = await waitReady(serviceUrl, 12000)
  if (!freshHealth) {
    console.error(`[SCU-URP] 错误: 新后端未能在 12s 内就绪，请检查 ${path.join(dataRoot, 'data', 'daemon.log')}`)
    process.exit(1)
  }

  const expectedCodeFp = computeServerCodeFingerprint(serverDir)
  const actualCodeFp = freshHealth.codeFingerprint || ''
  if (freshHealth.codeStale === true || (expectedCodeFp && actualCodeFp && actualCodeFp !== expectedCodeFp)) {
    console.error(`[SCU-URP] 警告: 新后端代码指纹不一致 (期望 ${expectedCodeFp}, 实际 ${actualCodeFp || '空'})`)
    process.exit(1)
  }

  console.log(
    `[SCU-URP] 后端已就绪: ${previousPid ? `PID ${previousPid} -> ` : ''}PID ${freshHealth.pid || '--'} | ` +
    `${serviceUrl} | mode=${freshHealth.hostMode || nextHostMode}` +
    `${freshHealth.parentPid ? ` | parentPid=${freshHealth.parentPid}` : ''} | ` +
    `codeFingerprint=${actualCodeFp || '--'} | codeStale=${Boolean(freshHealth.codeStale)}`,
  )
}

main().catch((err) => {
  console.error(`[SCU-URP] restart-server 异常: ${err?.message || err}`)
  process.exit(1)
})

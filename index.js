/**
 * DeepSeek Harness - 四川大学教务系统 (URP) Host 插件
 * 遵循 dsh-plugin-guide.md 规范
 * 支持非阻塞后台托管启动本地 Python 桥接服务与断线自动唤醒
 */

import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TRUSTED_CLIENT_ORIGIN_RE = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d{1,5})?|(tauri|dsh|dsh-app|cordis|vscode-webview|app|electron|chrome-extension):\/\/[a-zA-Z0-9._\-:]*)$/i
const VALID_CLIENT_ID_RE = /^[a-zA-Z0-9._\-:]{4,128}$/
const SERVICE_NAME = 'scu-urp-bridge'
const POLLUTED_PY_ENV_KEYS = ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'VIRTUAL_ENV']

// 模块级生命周期状态：协调热重载无缝复用与插件真正卸载/退出时的进程回收
let activePluginInstances = 0
let pendingShutdownTimer = null
let managedBackendPid = null
let spawnedByThisHost = false
let lastShutdownFn = null
let lastForceKillFn = null
let exitHookRegistered = false

function fmtNum(val, digits = 2, fallback = '--') {
  if (val === undefined || val === null || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) ? n.toFixed(digits) : fallback
}

function getBeijingWeekday() {
  // 固定使用东八区 (UTC+8) 计算星期几 (1..7)，消除宿主机器时区偏差
  const utc8 = new Date(Date.now() + 8 * 3600 * 1000)
  return utc8.getUTCDay() || 7
}

function formatBackendErrorDetail(data, statusCode) {
  if (data && typeof data === 'object') {
    const detail = data.detail
    if (typeof detail === 'string' && detail.trim()) return detail.trim()
    if (Array.isArray(detail) && detail.length > 0) {
      return detail
        .map((item) => {
          if (typeof item === 'string') return item
          if (item && typeof item === 'object') return item.msg || item.message || JSON.stringify(item)
          return String(item)
        })
        .join('; ')
    }
    if (typeof data.message === 'string' && data.message.trim()) return data.message.trim()
    if (typeof data.error === 'string' && data.error.trim()) return data.error.trim()
  }
  return `HTTP ${statusCode}`
}

function computeTokenFingerprint(token) {
  if (!token || typeof token !== 'string') return ''
  return crypto.createHash('sha256').update(`scu-fp:${token.trim()}`).digest('hex').slice(0, 12)
}

function isProcessPythonByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 1500,
      })
      const lower = String(out || '').toLowerCase()
      return lower.includes('python.exe') || lower.includes('pythonw.exe')
    } catch (_) {
      return false
    }
  }
  return true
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

let cachedWindowsUserSid = null
function resolveWindowsUserSid() {
  if (cachedWindowsUserSid !== null) return cachedWindowsUserSid
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      windowsHide: true,
      encoding: 'utf-8',
      timeout: 2000,
    }).trim()
    // CSV 格式："DOMAIN\User","S-1-5-21-..."
    const m = out.match(/"(S-1-[0-9-]+)"/)
    if (m && m[1]) {
      cachedWindowsUserSid = m[1]
      return cachedWindowsUserSid
    }
  } catch (_) {}
  cachedWindowsUserSid = ''
  return ''
}

function restrictWindowsSecretAcl(filePath) {
  if (process.platform !== 'win32') return
  const sid = resolveWindowsUserSid()
  const userAce = sid
    ? `*${sid}:(F)`
    : (process.env.USERDOMAIN && process.env.USERNAME
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}:(F)`
      : (process.env.USERNAME ? `${process.env.USERNAME}:(F)` : ''))
  if (!userAce) return
  try {
    execFileSync(
      'icacls',
      [filePath, '/inheritance:r', '/grant:r', '*S-1-5-18:(F)', '*S-1-5-32-544:(F)', userAce],
      { windowsHide: true, stdio: 'ignore', timeout: 2000 },
    )
  } catch (err) {
    console.warn(`[SCU-URP] 收紧密钥文件 ACL 失败 (${filePath}): ${err?.message || err}`)
  }
}

function resolveDataDir(config) {
  const envDataDir = (process.env.SCU_DATA_DIR || '').trim()
  if (envDataDir) {
    return path.resolve(envDataDir)
  }
  const serverDir = path.resolve(__dirname, 'server')
  const legacySecretPath = path.resolve(serverDir, '.auth_secret')
  // 单测兼容守卫：autoStartServer===false 且仓库 server/.auth_secret 存在时沿用本地目录
  if (config?.autoStartServer === false && fs.existsSync(legacySecretPath)) {
    return serverDir
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    const unifiedDir = path.join(process.env.APPDATA, 'scu-urp')
    try {
      fs.mkdirSync(unifiedDir, { recursive: true })
      const targetSecretPath = path.join(unifiedDir, '.auth_secret')
      if (!fs.existsSync(targetSecretPath) && fs.existsSync(legacySecretPath)) {
        const tmpPath = `${targetSecretPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
        try {
          fs.writeFileSync(tmpPath, '', { encoding: 'utf-8' })
          restrictWindowsSecretAcl(tmpPath)
          fs.writeFileSync(tmpPath, fs.readFileSync(legacySecretPath))
          fs.renameSync(tmpPath, targetSecretPath)
          restrictWindowsSecretAcl(targetSecretPath)
        } finally {
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch (_) {}
        }
      }
    } catch (_) {}
    return unifiedDir
  }
  return serverDir
}

function registerProcessExitHook() {
  if (exitHookRegistered) return
  exitHookRegistered = true
  const runCleanup = (forceSync = false) => {
    if (pendingShutdownTimer) {
      clearTimeout(pendingShutdownTimer)
      pendingShutdownTimer = null
    }
    if (spawnedByThisHost) {
      if (forceSync && typeof lastForceKillFn === 'function') {
        try { lastForceKillFn() } catch (_) {}
      } else if (typeof lastShutdownFn === 'function') {
        try { lastShutdownFn() } catch (_) {}
      }
    }
  }
  process.once('SIGTERM', () => runCleanup(true))
  process.once('SIGINT', () => runCleanup(true))
  process.once('beforeExit', () => {
    if (activePluginInstances === 0 && spawnedByThisHost) {
      runCleanup(false)
    }
  })
}

// 标准通用工具输出 Schema
const STD_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    data: { type: 'object' },
    error: { type: 'string' },
  },
  required: ['success'],
  additionalProperties: true,
}

export function apply(ctx, config) {
  const explicitServiceUrl = typeof config?.serviceUrl === 'string' && config.serviceUrl.trim()
    ? config.serviceUrl.trim().replace(/\/+$/, '')
    : ''
  const defaultServiceUrl = explicitServiceUrl || 'http://127.0.0.1:48080'
  const autoStart = config?.autoStartServer !== false
  const serverDir = path.resolve(__dirname, 'server')
  const dataRootDir = resolveDataDir(config)
  const dataSubDir = path.resolve(dataRootDir, 'data')
  const runtimeJsonPath = path.resolve(dataRootDir, 'runtime.json')

  let cachedRuntimeUrl = ''
  let cachedRuntimeCheckedAt = 0
  const RUNTIME_STAT_COALESCE_MS = 250

  function isLoopbackHttpUrl(u) {
    try {
      const parsed = new URL(u)
      if (parsed.protocol !== 'http:') return false
      return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
    } catch (_) {
      return false
    }
  }

  function getActiveServiceUrl(forceRefresh = false) {
    if (explicitServiceUrl) return explicitServiceUrl
    const now = Date.now()
    if (!forceRefresh && (now - cachedRuntimeCheckedAt) <= RUNTIME_STAT_COALESCE_MS) {
      return cachedRuntimeUrl || defaultServiceUrl
    }
    cachedRuntimeCheckedAt = now
    try {
      const raw = fs.readFileSync(runtimeJsonPath, 'utf-8')
      const data = JSON.parse(raw)
      if (
        data &&
        data.service === SERVICE_NAME &&
        typeof data.serviceUrl === 'string' &&
        isLoopbackHttpUrl(data.serviceUrl.trim())
      ) {
        cachedRuntimeUrl = data.serviceUrl.trim().replace(/\/+$/, '')
        return cachedRuntimeUrl
      }
    } catch (_) {}
    cachedRuntimeUrl = ''
    return defaultServiceUrl
  }

  activePluginInstances += 1
  if (pendingShutdownTimer) {
    clearTimeout(pendingShutdownTimer)
    pendingShutdownTimer = null
  }

  // 主密钥统一持久化在 dataRootDir/.auth_secret（显式 SCU_DATA_DIR 时严格隔离，不回退仓库目录）
  const primaryTokenPath = path.resolve(dataRootDir, '.auth_secret')
  const hasExplicitDataDir = Boolean((process.env.SCU_DATA_DIR || '').trim())
  const tokenPaths = hasExplicitDataDir
    ? [primaryTokenPath]
    : Array.from(new Set([
      primaryTokenPath,
      path.resolve(serverDir, '.auth_secret'),
      path.resolve(__dirname, '.auth_secret'),
    ]))
  let cachedAuthToken = ''
  let cachedAuthPath = ''
  let cachedAuthMtimeMs = -1
  let cachedAuthCheckedAt = 0
  const TOKEN_STAT_COALESCE_MS = 250

  function readFileAuthToken(forceRefresh = false) {
    const now = Date.now()
    if (!forceRefresh && cachedAuthToken && (now - cachedAuthCheckedAt) <= TOKEN_STAT_COALESCE_MS) {
      return cachedAuthToken
    }
    if (!forceRefresh && cachedAuthToken && cachedAuthPath) {
      try {
        const st = fs.statSync(cachedAuthPath)
        if (st.mtimeMs === cachedAuthMtimeMs) {
          cachedAuthCheckedAt = now
          return cachedAuthToken
        }
      } catch (_) {}
    }

    for (const p of tokenPaths) {
      try {
        const st = fs.statSync(p)
        const t = fs.readFileSync(p, 'utf-8').trim()
        if (t) {
          cachedAuthToken = t
          cachedAuthPath = p
          cachedAuthMtimeMs = st.mtimeMs
          cachedAuthCheckedAt = now
          return t
        }
      } catch (_) {}
    }
    if (forceRefresh) {
      cachedAuthToken = ''
      cachedAuthPath = ''
      cachedAuthMtimeMs = -1
    }
    return cachedAuthToken || ''
  }

  function writeFileAuthTokenAtomic(token) {
    const dir = path.dirname(primaryTokenPath)
    fs.mkdirSync(dir, { recursive: true })
    const tmpPath = `${primaryTokenPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      if (process.platform === 'win32') {
        // 先创建空临时文件并施加 Protected DACL，再写入主密钥明文，消除落盘 TOCTOU 窗口
        fs.writeFileSync(tmpPath, '', { encoding: 'utf-8' })
        restrictWindowsSecretAcl(tmpPath)
        fs.writeFileSync(tmpPath, token, { encoding: 'utf-8' })
        fs.renameSync(tmpPath, primaryTokenPath)
        restrictWindowsSecretAcl(primaryTokenPath)
      } else {
        fs.writeFileSync(tmpPath, token, { encoding: 'utf-8', mode: 0o600 })
        fs.renameSync(tmpPath, primaryTokenPath)
        try { fs.chmodSync(primaryTokenPath, 0o600) } catch (_) {}
      }
      const st = fs.statSync(primaryTokenPath)
      cachedAuthToken = token
      cachedAuthPath = primaryTokenPath
      cachedAuthMtimeMs = st.mtimeMs
      cachedAuthCheckedAt = Date.now()
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
      } catch (_) {}
      throw err
    }
  }

  function getOrCreateAuthToken() {
    const existing = readFileAuthToken(true)
    if (existing) return existing
    const generated = crypto.randomBytes(32).toString('hex')
    try {
      writeFileAuthTokenAtomic(generated)
    } catch (err) {
      console.warn('[SCU-URP] 持久化主密钥失败，将使用运行期临时密钥:', err.message)
      cachedAuthToken = generated
      cachedAuthCheckedAt = Date.now()
    }
    return generated
  }

  function getAuthToken(forceRefresh = false) {
    return readFileAuthToken(forceRefresh) || getOrCreateAuthToken()
  }

  async function authFetch(url, options = {}) {
    const token = getAuthToken()
    const headers = { ...(options.headers || {}) }
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
    if (!hasContentType && typeof options.body === 'string') {
      const trimmed = options.body.trimStart()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        headers['Content-Type'] = 'application/json'
      }
    }
    if (token) {
      headers['X-Auth-Token'] = token
      headers['Authorization'] = `Bearer ${token}`
    }
    const signal = options.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined)
    let resp = await fetch(url, { ...options, headers, ...(signal ? { signal } : {}) })
    if (resp.status === 401) {
      const fileToken = readFileAuthToken(true)
      if (fileToken && fileToken !== token) {
        headers['X-Auth-Token'] = fileToken
        headers['Authorization'] = `Bearer ${fileToken}`
        return await fetch(url, { ...options, headers, ...(signal ? { signal } : {}) })
      }
    }
    return resp
  }

  /**
   * 尝试优雅停止后端进程并等待端口释放。
   * 安全红线：绝不终止由 Tauri 桌面端托管的后端。
   */
  async function stopBackendGracefully(healthInfo = null, targetServerDir = serverDir) {
    let info = healthInfo
    if (!info) {
      info = await getServiceHealthInfo()
    }
    if (info?.__conflict || (info?.service && info.service !== SERVICE_NAME)) {
      return false
    }
    if (info?.hostMode === 'tauri') {
      console.warn('[SCU-URP] 检测到端口由 Tauri 桌面端托管，跳过停止/重启操作')
      return false
    }

    try {
      await authFetch(`${getActiveServiceUrl()}/api/system/shutdown`, {
        method: 'POST',
        signal: AbortSignal.timeout(1500),
      }).catch(() => null)
    } catch (_) {}

    // 最长等待 4.5s（前 10 次 100ms 快速感知新版百毫秒退出，后 18 次 200ms 覆盖旧版 3.15s 看门狗窗口）
    for (let i = 0; i < 28; i++) {
      await new Promise((r) => setTimeout(r, i < 10 ? 100 : 200))
      if (!(await isServiceAlive())) {
        return true
      }
    }

    // 超时兜底：仅在确认 PID 属于 python/pythonw 映像后发送 SIGTERM
    const candidatePid = Number(info?.pid) || readPidFile(targetServerDir)
    if (candidatePid && Number.isInteger(candidatePid) && candidatePid > 0 && isProcessPythonByPid(candidatePid)) {
      try {
        process.kill(candidatePid, 'SIGTERM')
      } catch (_) {}
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 150))
        if (!(await isServiceAlive())) {
          return true
        }
      }
    }
    return false
  }

  /**
   * 尝试优雅停止不兼容的旧版后端进程并等待端口释放
   */
  async function tryRestartLegacyBackend() {
    return await stopBackendGracefully()
  }

  /**
   * 为受信的 DSH Web Client 签发绑定 (clientId, origin) 的短期客户端会话令牌 (`cli_*`)
   * 仅允许由受信 Host 持有主密钥调用 Python 后端 /api/auth/client-token，绝不向前端暴露主密钥
   */
  async function issueBoundClientToken({ clientId, origin, ttlSeconds = 1800 } = {}) {
    const cid = typeof clientId === 'string' ? clientId.trim() : ''
    const orig = typeof origin === 'string' ? origin.trim() : ''
    if (!VALID_CLIENT_ID_RE.test(cid)) {
      return { success: false, error: '无效的客户端标识 clientId' }
    }
    if (!orig || orig.toLowerCase() === 'null' || !TRUSTED_CLIENT_ORIGIN_RE.test(orig)) {
      return { success: false, error: '非受信任的客户端来源 Origin' }
    }
    if (!(await isServiceAlive()) && autoStart) {
      await ensureBackendRunning(true)
    }
    let res = await callBackend('/api/auth/client-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: cid, origin: orig, ttlSeconds }),
    }, '无法从本地教务后端签发客户端绑定令牌')

    // 若端口上运行着旧版后端（404）或主密钥失配/掉线（401 / 连接异常），尝试自动重启或唤醒后再签发一次
    if (!res.success && autoStart) {
      const errStr = String(res.error || '')
      if (errStr.includes('404')) {
        const stopped = await tryRestartLegacyBackend()
        if (stopped && await ensureBackendRunning(true)) {
          res = await callBackend('/api/auth/client-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId: cid, origin: orig, ttlSeconds }),
          }, '无法从本地教务后端签发客户端绑定令牌')
        }
      } else if (errStr.includes('401') || errStr.includes('Unauthorized') || errStr.includes('无法连接')) {
        if (await ensureBackendRunning(true)) {
          res = await callBackend('/api/auth/client-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId: cid, origin: orig, ttlSeconds }),
          }, '无法从本地教务后端签发客户端绑定令牌')
        }
      }
    }

    if (!res.success) return res
    return {
      success: true,
      token: res.data?.token || '',
      tokenType: res.data?.tokenType || 'client_bound',
      clientId: res.data?.clientId || cid,
      origin: res.data?.origin || orig,
      expiresIn: res.data?.expiresIn || ttlSeconds,
      expiresAt: res.data?.expiresAt || 0,
    }
  }

  /**
   * 申请短时效一次性下载 Ticket，避免在工具渲染结果中暴露主 Token
   */
  async function issueDownloadTicket() {
    try {
      const res = await callBackend('/api/auth/ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'download' }),
      })
      if (res.success && res.data?.ticket) {
        return res.data.ticket
      }
    } catch (_) {}
    return ''
  }

  async function getServiceHealthInfo(targetUrl = null) {
    const base = targetUrl || getActiveServiceUrl()
    try {
      const res = await fetch(`${base}/api/health`, {
        headers: { Connection: 'close' },
        signal: AbortSignal.timeout(1200),
      })
      if (!res.ok) return null
      const json = await res.json().catch(() => null)
      if (!json || typeof json !== 'object') return null
      // 严格校验服务身份签名，防止将端口上的其他 HTTP 服务误判为自家后端
      if (json.service && json.service !== SERVICE_NAME) return { __conflict: true, ...json }
      if (!json.service && json.status !== 'ok') return null
      return json
    } catch (_) {
      return null
    }
  }

  async function isServiceAlive() {
    const info = await getServiceHealthInfo()
    return Boolean(info && !info.__conflict && (!info.service || info.service === SERVICE_NAME))
  }

  async function isServiceAuthorized() {
    try {
      const res = await authFetch(`${getActiveServiceUrl()}/api/status`, {
        signal: AbortSignal.timeout(1200),
      })
      if (!res.ok) return false
      const data = await res.json().catch(() => null)
      return Boolean(data && data.authenticated === true)
    } catch (_) {
      return false
    }
  }

  function computeServerCodeFingerprint(targetServerDir) {
    const files = []
    for (const sub of ['', 'routers']) {
      const dir = sub ? path.resolve(targetServerDir, sub) : targetServerDir
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (_) {
        continue
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const name = entry.name
        if (!name.endsWith('.py') || name.startsWith('test_')) continue
        const rel = sub ? `${sub}/${name}` : name
        files.push({ rel, fullPath: path.resolve(dir, name) })
      }
    }
    if (files.length === 0) return ''
    files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    const hasher = crypto.createHash('sha256')
    for (const item of files) {
      let data
      try {
        data = fs.readFileSync(item.fullPath)
      } catch (_) {
        continue
      }
      hasher.update(Buffer.from(`${item.rel}\0`, 'utf-8'))
      hasher.update(data)
    }
    return hasher.digest('hex').slice(0, 12)
  }

  function getLatestServerPyMtimeSec(serverDir) {
    let maxMtimeSec = 0
    for (const sub of ['', 'routers']) {
      const dir = sub ? path.resolve(serverDir, sub) : serverDir
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (_) {
        continue
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue
        if (!entry.name.endsWith('.py') || entry.name.startsWith('test_')) continue
        try {
          const st = fs.statSync(path.resolve(dir, entry.name))
          const mtimeSec = st.mtimeMs / 1000
          if (mtimeSec > maxMtimeSec) maxMtimeSec = mtimeSec
        } catch (_) {}
      }
    }
    return maxMtimeSec
  }

  function readPidFile(targetDir) {
    try {
      const candidates = [
        path.resolve(dataSubDir, 'service.pid'),
        path.resolve(targetDir, 'data', 'service.pid'),
      ]
      for (const pidFile of candidates) {
        if (fs.existsSync(pidFile)) {
          const raw = fs.readFileSync(pidFile, 'utf-8').trim()
          if (!raw) continue
          if (raw.startsWith('{')) {
            const parsed = JSON.parse(raw)
            const pid = Number(parsed?.pid)
            if (Number.isInteger(pid) && pid > 0) return pid
          } else {
            const pid = Number(raw)
            if (Number.isInteger(pid) && pid > 0) return pid
          }
        }
      }
    } catch (_) {}
    return null
  }

  /**
   * 当端口上存活着主密钥失配的旧版僵尸后端时，严格核验服务身份与进程映像名后终止。
   * 绝不强杀非 scu-urp-bridge 服务，也绝不强杀 Tauri 桌面端托管的后端。
   */
  async function terminateStaleBackendIfUnauthorized(targetServerDir, healthInfo) {
    if (!healthInfo || healthInfo.__conflict || (healthInfo.service && healthInfo.service !== SERVICE_NAME)) {
      return false
    }
    if (healthInfo.hostMode === 'tauri') {
      console.warn('[SCU-URP] 检测到端口由 Tauri 桌面端托管，跳过强制终止')
      return false
    }
    if (await isServiceAuthorized()) return true

    const candidatePids = []
    const healthPid = Number(healthInfo?.pid)
    if (Number.isInteger(healthPid) && healthPid > 0) candidatePids.push(healthPid)
    // 仅当实时 health 未返回 pid 且确认为自家服务时才兜底读取 pid 文件，且必须校验映像名含 python
    if (candidatePids.length === 0) {
      const filePid = readPidFile(targetServerDir)
      if (filePid && isProcessPythonByPid(filePid)) candidatePids.push(filePid)
    }

    let killed = false
    for (const pid of candidatePids) {
      if (!isProcessPythonByPid(pid)) continue
      try {
        process.kill(pid, 'SIGTERM')
        killed = true
      } catch (_) {}
    }

    if (!killed) return false
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 200))
      if (!(await isServiceAlive())) {
        return true
      }
    }
    return false
  }

  let cachedPythonRuntime = null

  function hasUvicornPackage(pythonExePath) {
    try {
      const exeDir = path.dirname(pythonExePath)
      const candidates = [
        path.join(exeDir, 'Lib', 'site-packages', 'uvicorn', '__init__.py'),
        path.join(exeDir, '..', 'Lib', 'site-packages', 'uvicorn', '__init__.py'),
      ]
      return candidates.some((p) => fs.existsSync(p))
    } catch (_) {
      return false
    }
  }

  function resolvePythonRuntime(targetServerDir) {
    if (cachedPythonRuntime) return cachedPythonRuntime

    const customBin = process.env.SCU_PYTHON_BIN
    if (customBin && fs.existsSync(customBin)) {
      cachedPythonRuntime = { bin: customBin, prefixArgs: [] }
      return cachedPythonRuntime
    }

    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '')
      // 统一优先级：便携运行时 -> server/.venv -> repo/.venv -> Python312 优先 -> Python313 -> Python311
      const orderedBases = [
        path.join(__dirname, 'src-tauri', 'resources', 'python-runtime'),
        path.join(targetServerDir, '.venv', 'Scripts'),
        path.join(__dirname, '.venv', 'Scripts'),
        localAppData && path.join(localAppData, 'Programs', 'Python', 'Python312'),
        localAppData && path.join(localAppData, 'Programs', 'Python', 'Python313'),
        localAppData && path.join(localAppData, 'Programs', 'Python', 'Python311'),
      ].filter(Boolean)

      // 首轮：O(1) 校验 uvicorn 依赖存在，彻底避开无依赖空壳 Python
      for (const base of orderedBases) {
        for (const name of ['pythonw.exe', 'python.exe']) {
          const cand = path.join(base, name)
          try {
            if (fs.existsSync(cand) && hasUvicornPackage(cand)) {
              cachedPythonRuntime = { bin: cand, prefixArgs: [] }
              return cachedPythonRuntime
            }
          } catch (_) {}
        }
      }

      // 兜底：若 site-packages 位于非标准目录，按同样优先级返回首个存在的可执行文件
      for (const base of orderedBases) {
        for (const name of ['pythonw.exe', 'python.exe']) {
          const cand = path.join(base, name)
          try {
            if (fs.existsSync(cand)) {
              cachedPythonRuntime = { bin: cand, prefixArgs: [] }
              return cachedPythonRuntime
            }
          } catch (_) {}
        }
      }

      const winDir = process.env.WINDIR || 'C:\\Windows'
      const pywLauncher = path.join(winDir, 'pyw.exe')
      if (fs.existsSync(pywLauncher)) {
        cachedPythonRuntime = { bin: pywLauncher, prefixArgs: ['-3.12'] }
        return cachedPythonRuntime
      }
      cachedPythonRuntime = { bin: 'py', prefixArgs: ['-3.12'] }
      return cachedPythonRuntime
    }

    const unixVenv = path.join(targetServerDir, '.venv', 'bin', 'python')
    if (fs.existsSync(unixVenv)) {
      cachedPythonRuntime = { bin: unixVenv, prefixArgs: [] }
      return cachedPythonRuntime
    }
    cachedPythonRuntime = { bin: 'python3', prefixArgs: [] }
    return cachedPythonRuntime
  }

  function openRotatedLogFd(logFile) {
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) {
        const backup = `${logFile}.1`
        try {
          if (fs.existsSync(backup)) fs.unlinkSync(backup)
        } catch (_) {}
        try {
          fs.renameSync(logFile, backup)
        } catch (_) {
          // 句柄被占用时跳过滚动，绝不 truncate(0) 抹除崩溃现场
        }
      }
    } catch (_) {}
    return fs.openSync(logFile, 'a')
  }

  function spawnDirectDaemon(bin, prefixArgs, serverDir, serverScript, logFile, env) {
    let outFd = null
    try {
      outFd = openRotatedLogFd(logFile)
      const child = spawn(bin, [...prefixArgs, serverScript], {
        cwd: serverDir,
        detached: true,
        stdio: ['ignore', outFd, outFd],
        windowsHide: true,
        env,
      })
      child.once('error', (err) => {
        console.warn('[SCU-URP] 自动启动 Python 后端服务失败:', err.message)
      })
      if (child.pid) managedBackendPid = child.pid
      child.unref()
      return child
    } finally {
      if (outFd !== null) {
        try { fs.closeSync(outFd) } catch (_) {}
      }
    }
  }

  function spawnViaWindowsLauncher(bin, prefixArgs, targetServerDir, serverScript, spawnDaemonScript, logFile, env, expectFp) {
    return new Promise((resolve) => {
      let host = '127.0.0.1'
      let port = '48080'
      try {
        const parsed = new URL(getActiveServiceUrl())
        host = parsed.hostname || host
        port = String(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
      } catch (_) {}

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
      let stdoutBuf = ''
      let stderrBuf = ''
      let settled = false
      let fallbackTimer = null
      let launcher = null

      const finish = (ok, pid = null, isSpawnedByUs = false) => {
        if (settled) return
        settled = true
        if (fallbackTimer) {
          clearTimeout(fallbackTimer)
          fallbackTimer = null
        }
        if (pid) managedBackendPid = pid
        if (isSpawnedByUs) spawnedByThisHost = true
        resolve(ok)
      }

      const fallbackToDirect = (reason) => {
        if (settled) return
        // 回退直接启动前先终止超时的启动器，防止双进程同时拉起后端
        if (launcher && launcher.exitCode === null) {
          try { launcher.kill() } catch (_) {}
        }
        if (reason) console.warn('[SCU-URP] spawn_daemon 回退直接启动:', reason)
        try {
          spawnDirectDaemon(bin, prefixArgs, targetServerDir, serverScript, logFile, env)
          finish(true, managedBackendPid, true)
        } catch (_) {
          finish(false)
        }
      }

      launcher = spawn(bin, launcherArgs, {
        cwd: targetServerDir,
        detached: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      })

      fallbackTimer = setTimeout(() => {
        fallbackToDirect('启动器 6s 未退出超时')
      }, 6000)

      launcher.stdout?.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf-8')
      })
      launcher.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf-8')
      })

      launcher.once('error', (err) => {
        fallbackToDirect(err?.message || 'spawn error')
      })

      launcher.once('exit', (code) => {
        if (code === 0) {
          let pid = null
          let alreadyRunning = false
          try {
            const parsed = JSON.parse(stdoutBuf.trim())
            if (Number.isInteger(Number(parsed?.pid))) pid = Number(parsed.pid)
            alreadyRunning = Boolean(parsed?.alreadyRunning)
          } catch (_) {}
          finish(true, pid, !alreadyRunning)
        } else {
          // 若是端口冲突或指纹不匹配，不再盲目直启撞车
          try {
            const parsed = JSON.parse(stdoutBuf.trim())
            if (parsed?.portConflict || parsed?.fingerprintMismatch) {
              console.warn('[SCU-URP] 启动器检测到端口冲突:', parsed.error || stdoutBuf.trim())
              finish(false)
              return
            }
          } catch (_) {}
          fallbackToDirect(`exit code ${code}${stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''}`)
        }
      })
    })
  }

  let spawnOncePromise = null
  let waitReadyPromise = null

  function waitForServiceReady(timeoutMs = 12000, expectedFp = '') {
    if (waitReadyPromise) return waitReadyPromise
    waitReadyPromise = (async () => {
      const deadline = Date.now() + timeoutMs
      let attempt = 0
      while (Date.now() < deadline) {
        const info = await getServiceHealthInfo(getActiveServiceUrl(true))
        if (info && !info.__conflict && (!info.service || info.service === SERVICE_NAME)) {
          const fpMatch = !expectedFp || !info.tokenFingerprint || info.tokenFingerprint === expectedFp
          if (fpMatch || await isServiceAuthorized()) {
            const pidLabel = managedBackendPid || info.pid || readPidFile(serverDir) || 'unknown'
            console.log(`[SCU-URP] 后端服务已就绪 (PID: ${pidLabel}, ${getActiveServiceUrl()})`)
            return true
          }
        }
        const delayMs = attempt < 4 ? 60 : attempt < 8 ? 100 : attempt < 14 ? 180 : 300
        attempt += 1
        await new Promise((r) => setTimeout(r, delayMs))
      }
      return false
    })().finally(() => {
      waitReadyPromise = null
    })
    return waitReadyPromise
  }

  /**
   * 轻量化唤醒本地 Python 后端服务：
   * - 拆解为 spawnOncePromise + waitForServiceReady，彻底消除 waitForReady=false 吞掉 waitForReady=true 的冷启动 503
   * - 严格校验 /api/health service 签名与 tokenFingerprint，避免互踢与误杀外部后端
   */
  async function ensureBackendRunning(waitForReady = false) {
    const persistedMasterToken = getOrCreateAuthToken()
    const expectedFp = computeTokenFingerprint(persistedMasterToken)
    if (!spawnOncePromise) {
      spawnOncePromise = (async () => {
        const activeUrl = getActiveServiceUrl(true)
        let healthInfo = await getServiceHealthInfo(activeUrl)
        // 若 runtime.json 指向陈旧端口无响应，回退探测默认 48080 端口
        if (!healthInfo && !explicitServiceUrl && activeUrl !== defaultServiceUrl) {
          cachedRuntimeUrl = ''
          healthInfo = await getServiceHealthInfo(defaultServiceUrl)
        }

        if (healthInfo) {
          if (healthInfo.__conflict) {
            console.warn(`[SCU-URP] 端口已被非 ${SERVICE_NAME} 服务占用，跳过拉起`)
            return false
          }
          const fpMatch = !healthInfo.tokenFingerprint || !expectedFp || healthInfo.tokenFingerprint === expectedFp
          const authed = fpMatch && await isServiceAuthorized()
          if (authed) {
            const localFp = computeServerCodeFingerprint(serverDir)
            const remoteFp = typeof healthInfo.codeFingerprint === 'string' ? healthInfo.codeFingerprint.trim() : ''
            const isCodeStale = Boolean(
              healthInfo.codeStale === true
              || (remoteFp && localFp && remoteFp !== localFp)
              || (!remoteFp && typeof healthInfo.startedAt === 'number' && getLatestServerPyMtimeSec(serverDir) > healthInfo.startedAt + 1)
            )
            // 解除 spawnedByThisHost 限制：重开 DSH 后遗留的旧版非 Tauri 后端只要代码过期即平滑替换
            if (isCodeStale && healthInfo.hostMode !== 'tauri') {
              console.log('[SCU-URP] 检测到后端代码已更新，自动平滑重启本地服务...')
              const stopped = await stopBackendGracefully(healthInfo, serverDir)
              if (!stopped && await isServiceAlive()) {
                return true
              }
            } else {
              return true
            }
          } else {
            const cleared = await terminateStaleBackendIfUnauthorized(serverDir, healthInfo)
            if (!cleared && await isServiceAlive()) {
              return false
            }
          }
        }

        const serverScript = path.resolve(serverDir, 'app.py')
        const spawnDaemonScript = path.resolve(serverDir, 'spawn_daemon.py')
        try {
          fs.mkdirSync(dataSubDir, { recursive: true })
        } catch (_) {}

        const logFile = path.resolve(dataSubDir, 'daemon.log')
        const { bin, prefixArgs } = resolvePythonRuntime(serverDir)
        let parsedPort = '48080'
        try {
          const u = new URL(getActiveServiceUrl())
          if (u.port) parsedPort = String(u.port)
        } catch (_) {}

        const childEnv = sanitizePythonEnv(process.env, {
          SCU_AUTH_TOKEN: persistedMasterToken,
          SCU_DATA_DIR: dataRootDir,
          SCU_HOST_MODE: 'dsh',
          SCU_PORT: parsedPort,
          SCU_PARENT_PID: String(process.pid),
        })

        try {
          if (process.platform === 'win32' && fs.existsSync(spawnDaemonScript)) {
            const ok = await spawnViaWindowsLauncher(bin, prefixArgs, serverDir, serverScript, spawnDaemonScript, logFile, childEnv, expectedFp)
            return Boolean(ok)
          }
          spawnDirectDaemon(bin, prefixArgs, serverDir, serverScript, logFile, childEnv)
          spawnedByThisHost = true
          return true
        } catch (e) {
          console.warn('[SCU-URP] 启动子进程异常:', e.message)
          return false
        }
      })().finally(() => {
        spawnOncePromise = null
      })
    }

    const spawnOk = await spawnOncePromise
    if (!waitForReady) {
      return await isServiceAlive()
    }
    if (!spawnOk) {
      return false
    }
    return await waitForServiceReady(12000, expectedFp)
  }

  let restartBackendPromise = null

  /**
   * 受控平滑重启本地 Python 后端（单飞防连点并发，绝不终止 Tauri 托管后端）
   */
  async function restartManagedBackend() {
    if (restartBackendPromise) return restartBackendPromise
    restartBackendPromise = (async () => {
      const healthInfo = await getServiceHealthInfo(getActiveServiceUrl(true))
      if (healthInfo?.__conflict) {
        return {
          success: false,
          statusCode: 409,
          error: `端口已被非 ${SERVICE_NAME} 服务占用，无法重启`,
        }
      }
      if (healthInfo?.hostMode === 'tauri') {
        return {
          success: false,
          statusCode: 409,
          error: '当前本地后端由 Tauri 桌面端托管，请在桌面端设置页执行重启',
        }
      }

      const previousPid = Number(healthInfo?.pid) || readPidFile(serverDir) || null
      if (healthInfo) {
        const stopped = await stopBackendGracefully(healthInfo, serverDir)
        if (!stopped && await isServiceAlive()) {
          return {
            success: false,
            statusCode: 503,
            error: '旧后端未能及时退出释放端口，请稍后重试或运行 npm run restart:server',
          }
        }
      }

      const ready = await ensureBackendRunning(true)
      if (!ready) {
        return {
          success: false,
          statusCode: 503,
          error: '后端重启后未能在预期时间内就绪，请检查 daemon.log',
        }
      }

      const freshHealth = await getServiceHealthInfo(getActiveServiceUrl(true))
      return {
        success: true,
        previousPid,
        pid: Number(freshHealth?.pid) || managedBackendPid || null,
        health: freshHealth || null,
      }
    })().finally(() => {
      restartBackendPromise = null
    })
    return restartBackendPromise
  }

  function shutdownManagedBackend() {
    if (!spawnedByThisHost) return
    spawnedByThisHost = false
    const token = readFileAuthToken(false)
    const headers = {}
    if (token) {
      headers['X-Auth-Token'] = token
      headers['Authorization'] = `Bearer ${token}`
    }
    fetch(`${getActiveServiceUrl()}/api/system/shutdown`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(1000),
    }).catch(() => null)
  }

  function forceKillManagedBackendSync() {
    if (!spawnedByThisHost) return
    spawnedByThisHost = false
    const pid = managedBackendPid
    if (pid && isProcessPythonByPid(pid)) {
      try { process.kill(pid, 'SIGTERM') } catch (_) {}
    }
  }

  // 延迟 1.2s 非阻塞拉起后端，并在插件彻底卸载/退出时仅回收本宿主亲手拉起的受管进程
  if (autoStart) {
    lastShutdownFn = shutdownManagedBackend
    lastForceKillFn = forceKillManagedBackendSync
    registerProcessExitHook()
    ctx.effect(() => {
      const timer = setTimeout(() => {
        ensureBackendRunning(false)
      }, 1200)
      return () => {
        clearTimeout(timer)
        activePluginInstances = Math.max(0, activePluginInstances - 1)
        if (activePluginInstances === 0 && spawnedByThisHost) {
          if (pendingShutdownTimer) clearTimeout(pendingShutdownTimer)
          pendingShutdownTimer = setTimeout(() => {
            pendingShutdownTimer = null
            if (activePluginInstances === 0) {
              shutdownManagedBackend()
            }
          }, 3000)
          pendingShutdownTimer.unref?.()
        }
      }
    })
  } else if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      activePluginInstances = Math.max(0, activePluginInstances - 1)
    })
  }

  /**
   * 统一调用本地后端并支持断线自动唤醒重试（严格禁止自动重发非幂等 POST 写操作）
   */
  async function callBackend(endpoint, options = {}, errPrefix = '无法连接到本地教务后端') {
    const buildUrl = (forceRefresh = false) =>
      endpoint.startsWith('http') ? endpoint : `${getActiveServiceUrl(forceRefresh)}${endpoint}`
    const method = String(options.method || 'GET').toUpperCase()
    const doFetch = async (forceRefreshUrl = false) => {
      const resp = await authFetch(buildUrl(forceRefreshUrl), options)
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok) {
        return { success: false, error: formatBackendErrorDetail(data, resp.status), data }
      }
      return { success: true, data }
    }

    try {
      return await doFetch(false)
    } catch (e) {
      const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      const isIdempotent = method === 'GET' || method === 'HEAD' || endpoint.startsWith('/api/auth/client-token')
      if (!isTimeout) {
        // 先重读 runtime.json 感知 Tauri 端口避让迁移（仅对幂等请求透明重试）
        const prevUrl = getActiveServiceUrl(false)
        const nextUrl = getActiveServiceUrl(true)
        if (isIdempotent && nextUrl !== prevUrl) {
          try {
            return await doFetch(false)
          } catch (_) {}
        }
        if (autoStart) {
          if (isIdempotent) {
            if (await ensureBackendRunning(true)) {
              try {
                return await doFetch(true)
              } catch (retryErr) {
                return { success: false, error: `${errPrefix}: ${retryErr.message}` }
              }
            }
          } else if (!(await isServiceAlive())) {
            // 非幂等写操作：仅唤醒后端但不静默重发请求，防止电费下单/状态写入重复提交
            const woken = await ensureBackendRunning(true)
            if (woken) {
              return { success: false, error: `${errPrefix}: 本地服务刚重新唤醒，为防止重复提交未自动重发，请重试该操作` }
            }
          }
        }
      }
      return { success: false, error: `${errPrefix}: ${e.message}` }
    }
  }

  // 待办写入进程内串行互斥锁，防止单轮并发调用 scu_add_todo / scu_update_todo 全量覆写丢数据
  let todoWriteChain = Promise.resolve()
  function withTodoWriteLock(fn) {
    const run = todoWriteChain.then(fn, fn)
    todoWriteChain = run.catch(() => {})
    return run
  }

  // 0. 注册 DSH Host WebServer 受控客户端令牌代理端点与结构化 Boot 注入
  // 机制：
  //   1) 运行期生成 256-bit 内存握手密钥 hostProxySecret（不落盘）
  //   2) 经 DSH 原生 `webserver/index-inject` 仅向受信 DSH 渲染页面注入 { endpoint, secret }（同时兼容桌面版 dsh-app:// 与 Web 版）
  //   3) 以 DSH 官方 `ctx.webServer.register({ kind: 'exact', path, handler })` 注册代理签发端点，
  //      强制校验 X-SCU-Host-Secret (恒定时间比对) + X-DSH-Plugin + 受信 Origin + 合法 clientId，
  //      校验通过后按需自动唤醒后端并签发绑定 (clientId, origin) 的短期 cli_* 会话令牌
  ctx.inject(['webServer'], (ctx) => {
    const hostProxySecret = crypto.randomBytes(32).toString('hex')
    const hostProxySecretBuf = Buffer.from(hostProxySecret, 'utf-8')

    const verifyHostProxySecret = (provided) => {
      if (typeof provided !== 'string' || !provided) return false
      const providedBuf = Buffer.from(provided, 'utf-8')
      if (providedBuf.length !== hostProxySecretBuf.length) return false
      try {
        return crypto.timingSafeEqual(providedBuf, hostProxySecretBuf)
      } catch (_) {
        return false
      }
    }

    const readJsonBody = async (req) => {
      if (req?.body && typeof req.body === 'object') return req.body
      if (typeof req?.json === 'function') return req.json().catch(() => ({}))
      if (req && typeof req[Symbol.asyncIterator] === 'function') {
        let raw = ''
        for await (const chunk of req) {
          raw += chunk.toString('utf-8')
          if (raw.length > 16384) break
        }
        try { return raw ? JSON.parse(raw) : {} } catch { return {} }
      }
      return {}
    }

    const getHeader = (req, name) => {
      const lower = name.toLowerCase()
      if (req?.headers && typeof req.headers.get === 'function') {
        return req.headers.get(name) || req.headers.get(lower) || ''
      }
      if (req?.headers && typeof req.headers === 'object') {
        const val = req.headers[lower] ?? req.headers[name] ?? ''
        return Array.isArray(val) ? val[0] : val
      }
      return ''
    }

    const buildCorsHeaders = (originHeader) => {
      const cors = {
        'Cache-Control': 'no-store',
        'Vary': 'Origin',
      }
      if (originHeader && originHeader.toLowerCase() !== 'null' && TRUSTED_CLIENT_ORIGIN_RE.test(originHeader)) {
        cors['Access-Control-Allow-Origin'] = originHeader
        cors['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
        cors['Access-Control-Allow-Headers'] = 'Content-Type, X-DSH-Plugin, X-Client-Id, X-SCU-Host-Secret'
        cors['Access-Control-Max-Age'] = '600'
      }
      return cors
    }

    const createResponseHelpers = (req, res) => {
      const originHeader = String(getHeader(req, 'origin') || '').trim()
      const corsHeaders = buildCorsHeaders(originHeader)

      const sendEmpty = (status) => {
        if (res && typeof res.writeHead === 'function') {
          res.writeHead(status, corsHeaders)
          res.end()
          return
        }
        if (typeof Response !== 'undefined') {
          return new Response(null, { status, headers: corsHeaders })
        }
        return undefined
      }

      const sendJson = (status, body) => {
        const headers = {
          'Content-Type': 'application/json; charset=utf-8',
          ...corsHeaders,
        }
        if (res && typeof res.writeHead === 'function') {
          const text = JSON.stringify(body)
          res.writeHead(status, headers)
          res.end(text)
          return
        }
        if (typeof Response !== 'undefined') {
          return new Response(JSON.stringify(body), { status, headers })
        }
        return body
      }

      return { originHeader, sendEmpty, sendJson }
    }

    const authorizeHostProxyRequest = async (req, originHeader, sendEmpty, sendJson, purposeText) => {
      const method = String(req?.method || 'POST').toUpperCase()
      if (method === 'OPTIONS') {
        if (!originHeader || originHeader.toLowerCase() === 'null' || !TRUSTED_CLIENT_ORIGIN_RE.test(originHeader)) {
          return { done: true, response: sendEmpty(403) }
        }
        return { done: true, response: sendEmpty(204) }
      }
      if (method !== 'POST') {
        return { done: true, response: sendJson(405, { success: false, error: 'Method Not Allowed' }) }
      }

      // 优先校验插件标识头与 DSH Host 经 webserver/index-inject 注入的高熵握手密钥
      const pluginHeader = String(getHeader(req, 'x-dsh-plugin') || '').trim()
      if (pluginHeader !== 'dsh-plugin-scu-urp') {
        return { done: true, response: sendJson(403, { success: false, error: 'Forbidden: 缺少受信插件标识头' }) }
      }
      const providedSecret = String(getHeader(req, 'x-scu-host-secret') || '').trim()
      if (!verifyHostProxySecret(providedSecret)) {
        return { done: true, response: sendJson(403, { success: false, error: 'Forbidden: 缺少或无效的宿主握手凭证' }) }
      }

      const payload = await readJsonBody(req)
      // 兼容 DSH v0.3+ Electron forwardWebRequest（会剥离 Origin 请求头）：
      // 若 HTTP Origin 头存在，则严格校验；若被桌面同源代理解析剥离，在已通过 256-bit 宿主握手密钥后校验 body.origin
      let resolvedOrigin = ''
      if (originHeader) {
        if (originHeader.toLowerCase() === 'null' || !TRUSTED_CLIENT_ORIGIN_RE.test(originHeader)) {
          return { done: true, response: sendJson(403, { success: false, error: `Forbidden: 仅允许受信客户端浏览器来源${purposeText}` }) }
        }
        resolvedOrigin = originHeader
      } else {
        const bodyOrigin = String(payload?.origin || '').trim()
        if (!bodyOrigin || bodyOrigin.toLowerCase() === 'null' || !TRUSTED_CLIENT_ORIGIN_RE.test(bodyOrigin)) {
          return { done: true, response: sendJson(403, { success: false, error: `Forbidden: 仅允许受信客户端浏览器来源${purposeText}` }) }
        }
        resolvedOrigin = bodyOrigin
      }

      return { done: false, payload, resolvedOrigin }
    }

    const handleClientTokenRequest = async (req, res) => {
      const { originHeader, sendEmpty, sendJson } = createResponseHelpers(req, res)
      const authRes = await authorizeHostProxyRequest(req, originHeader, sendEmpty, sendJson, '申请会话令牌')
      if (authRes.done) return authRes.response

      const clientId = String(getHeader(req, 'x-client-id') || authRes.payload?.clientId || '').trim()
      const issued = await issueBoundClientToken({
        clientId,
        origin: authRes.resolvedOrigin,
        ttlSeconds: authRes.payload?.ttlSeconds,
      })
      return sendJson(issued.success ? 200 : 503, issued)
    }

    const handleRestartBackendRequest = async (req, res) => {
      const { originHeader, sendEmpty, sendJson } = createResponseHelpers(req, res)
      const authRes = await authorizeHostProxyRequest(req, originHeader, sendEmpty, sendJson, '重启本地服务')
      if (authRes.done) return authRes.response

      const result = await restartManagedBackend()
      if (result.success) {
        return sendJson(200, result)
      }
      const status = result.statusCode || 503
      return sendJson(status, { success: false, error: result.error || '重启本地后端失败' })
    }

    // 0a. 注册 DSH 原生 index 注入：将宿主代理路径、端点与运行期握手密钥注入受信页面
    if (typeof ctx.on === 'function') {
      ctx.on('webserver/index-inject', (table) => {
        try {
          if (!Array.isArray(table)) return
          let hostOrigin = ''
          try {
            if (typeof ctx.webServer?.getOrigin === 'function') {
              hostOrigin = ctx.webServer.getOrigin() || ''
            }
          } catch (_) {}
          table.push({
            kind: 'global',
            name: '__SCU_URP_HOST_AUTH__',
            value: {
              path: '/api/scu-urp/client-token',
              endpoint: hostOrigin ? `${hostOrigin}/api/scu-urp/client-token` : '/api/scu-urp/client-token',
              restartPath: '/api/scu-urp/restart-backend',
              restartEndpoint: hostOrigin ? `${hostOrigin}/api/scu-urp/restart-backend` : '/api/scu-urp/restart-backend',
              secret: hostProxySecret,
            },
          })
        } catch (_) {}
      })
    }

    // 0b. 使用 DSH 官方 exact 路由签名注册受控重启与客户端令牌签发端点（auth: 'anonymous' 兼容 v0.3+ WebServer 准入策略，内部由 256-bit secret 鉴权）
    // 注意：先注册 restart-backend 再注册 client-token，兼容仅记录最后一次 register() 的历史单测
    try {
      const registerRoute = ctx.webServer?.register
      if (typeof registerRoute === 'function') {
        ctx.effect(() => registerRoute.call(ctx.webServer, {
          kind: 'exact',
          path: '/api/scu-urp/restart-backend',
          auth: 'anonymous',
          handler: handleRestartBackendRequest,
        }))
        ctx.effect(() => registerRoute.call(ctx.webServer, {
          kind: 'exact',
          path: '/api/scu-urp/client-token',
          auth: 'anonymous',
          handler: handleClientTokenRequest,
        }))
      }
    } catch (e) {
      console.warn('[SCU-URP] 注册 Host WebServer 令牌/重启端点失败:', e?.message || e)
    }
  })

  // 1. 当宿主环境激活 tools 服务时注册学业与微服务查询工具
  ctx.inject(['tools'], (ctx) => {
    const registerJsonTool = ({
      name,
      description,
      parameters = { type: 'object', properties: {}, additionalProperties: false },
      output = STD_OUTPUT_SCHEMA,
      render,
      execute,
    }) => {
      ctx.effect(() => ctx.tools.register({
        name,
        description,
        parameters,
        output: { schema: output, render },
        execute,
      }))
    }

    registerJsonTool({
      name: 'scu_get_schedule',
      description: '查询四川大学当前学期的课表数据，包含星期、上课节次、教学楼/教室位置、授课教师及学分信息。',
      parameters: {
        type: 'object',
        properties: {
          filterToday: {
            type: 'boolean',
            description: '是否仅获取今天的课程日程，默认为 false（返回全周课表）。',
          },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询课表失败: ${value.error}` }]
        const d = value.data
        if (d.todayWeekday !== undefined) {
          const courses = d.courses || []
          if (courses.length === 0) return [{ type: 'text', text: '今天没有排定的课程，好好休息吧。' }]
          const list = courses.map(c => `• **${c.name}** (${c.property || '课程'} ${c.credit}学分)\n  教师: ${c.teacher || '未知'}\n  时间: ${c.schedules?.map(s => `周${s.day} 第${s.startSession}~${s.startSession + s.continuingSessions - 1}节 (${s.building} ${s.classroom})`).join('; ')}`).join('\n')
          return [{ type: 'text', text: `**今日课程日程 (${courses.length} 门)**:\n${list}` }]
        }
        return [{ type: 'text', text: `本学期共开设 ${d.totalCourses || 0} 门课程，课表数据已拉取成功。` }]
      },
      async execute(args = {}) {
        const res = await callBackend('/api/schedule')
        if (!res.success) return res
        if (args.filterToday) {
          const todayDay = getBeijingWeekday()
          const todayCourses = (res.data.courses || []).filter(c => c.schedules?.some(s => s.day === todayDay))
          return {
            success: true,
            data: { todayWeekday: todayDay, totalCoursesToday: todayCourses.length, courses: todayCourses },
          }
        }
        return res
      },
    })

    registerJsonTool({
      name: 'scu_get_grades',
      description: '查询四川大学全部学期或指定学期的成绩清单、总学分、平均学分绩点(GPA)与加权平均分。支持仅查看保研/评优必修课加权GPA。',
      parameters: {
        type: 'object',
        properties: {
          term: { type: 'string', description: '可选：指定学期名称或代码（如 "2024-2025学年秋"），不传则返回全量成绩与总GPA。' },
          onlyRequired: { type: 'boolean', description: '可选：是否仅统计必修课加权绩点（保研排名与奖学金评选标准）。' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询成绩失败: ${value.error}` }]
        const d = value.data
        if (d.term) return [{ type: 'text', text: `**学期 ${d.term}** 共有 ${d.totalCourses} 门成绩记录。` }]
        const downloadLine = d.downloadTicket
          ? `\n\n• 成绩单导出: [下载标准 Excel/CSV 成绩单表格 (一次性短效链接)](${getActiveServiceUrl()}/api/grades/export-csv?download=true&token=${encodeURIComponent(d.downloadTicket)})`
          : '\n\n• 成绩单导出: 请在左侧「川大教务 → 成绩」面板中点击「导出 CSV」下载。'
        return [{
          type: 'text',
          text: `**川大成绩与 GPA 统计分析**:\n• **必修课加权绩点 (保研/评奖标准)**: **${d.requiredGpa}** (${d.requiredCourses} 门必修 · ${d.requiredCredit} 学分)\n• 全科综合加权 GPA: **${d.overallGpa}** (总修读 ${d.totalCourses} 门 · ${d.totalCredit} 学分)\n• 综合加权平均分: **${d.overallAvgScore} 分**${downloadLine}`,
        }]
      },
      async execute(args = {}) {
        const res = await callBackend('/api/grades')
        if (!res.success) return res
        const data = { ...res.data }
        if (args.onlyRequired) {
          data.grades = (data.grades || []).filter(g => g.isRequired)
          data.totalCourses = data.requiredCourses
          data.totalCredit = data.requiredCredit
        }
        if (args.term) {
          const filtered = (data.grades || []).filter(g => g.term === args.term)
          return { success: true, data: { term: args.term, totalCourses: filtered.length, grades: filtered } }
        }
        const downloadTicket = await issueDownloadTicket()
        if (downloadTicket) data.downloadTicket = downloadTicket
        return { success: true, data }
      },
    })

    registerJsonTool({
      name: 'scu_get_exams',
      description: '查询四川大学当前已排定的期末或阶段性考试安排日程、考场地点与考位号。若账号尚未完成本学期考风考纪测试，会返回引导提示。',
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询考试安排失败: ${value.error}` }]
        if (value.data?.quizRequired) {
          const totalQ = value.data?.quiz?.totalQuestions ?? 5
          return [{
            type: 'text',
            text: `**需先完成考风考纪测试 (${totalQ} 题)**\n川大教务系统要求首次查看考试安排前先完成考风考纪测试。\n请打开左侧 **「川大教务 → 考试安排」** 面板：你可以查看同步过来的川大考务规定原文自测，或点击 **「智能填入答案并显示规章」** 核对后一键提交解锁。`,
          }]
        }
        const exams = value.data.exams || []
        if (exams.length === 0) return [{ type: 'text', text: '近期暂无已排定的考试安排。' }]
        const list = exams.map(e => `• **${e.courseName}**${e.isCustom ? ' `[手动添加]`' : ''}\n  时间: ${e.examTime || '时间待定'}\n  考场: ${e.location || '待定'} (座位: ${e.seatNumber || '见现场'})`).join('\n')
        return [{ type: 'text', text: `**已排定考试安排 (${exams.length} 门)**:\n${list}` }]
      },
      execute: () => callBackend('/api/exams'),
    })

    registerJsonTool({
      name: 'scu_export_exam_calendar',
      description: '将四川大学已解锁的考试安排导出为标准手机日历文件 (.ics / iCalendar 格式)，自动附带考场地点、座位号、考前证件清单及双提醒（如考前1天+考前1小时）。',
      parameters: {
        type: 'object',
        properties: {
          alarmMinutesList: {
            type: 'array',
            items: { type: 'number' },
            description: '考前提醒分钟数列表，如 [1440, 60] 表示考前1天和考前1小时提醒',
          },
          includePast: { type: 'boolean', description: '是否包含已结束考试，默认 false' },
        },
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          eventCount: { type: 'number' },
          skippedCount: { type: 'number' },
          alarmMinutesList: { type: 'array', items: { type: 'number' } },
          downloadUrl: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['success'],
        additionalProperties: true,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `导出考试日历失败: ${value.error}` }]
        const sep = String(value.downloadUrl || '').includes('?') ? '&' : '?'
        const downloadLine = value.downloadTicket
          ? `• **下载链接**: [点击下载考试日历 .ics (一次性短效链接)](${getActiveServiceUrl()}${value.downloadUrl}${sep}token=${encodeURIComponent(value.downloadTicket)})`
          : '• **下载方式**: 请在左侧「川大教务 → 考试安排」面板中点击「同步手机日历」进行扫码直导或下载。'
        const alarms = Array.isArray(value.alarmMinutesList) && value.alarmMinutesList.length > 0
          ? value.alarmMinutesList.map((m) => (m >= 1440 && m % 1440 === 0 ? `${m / 1440}天` : m >= 60 && m % 60 === 0 ? `${m / 60}小时` : `${m}分钟`)).join(' / ')
          : '无提醒'
        return [{
          type: 'text',
          text: `**考试日程日历已生成**\n• 成功导出 **${value.eventCount}** 场考试（忽略 ${value.skippedCount ?? 0} 场已结束或时间待定考试）\n• 考前提醒: 提前 ${alarms}\n${downloadLine}\n\n也可在左侧「川大教务 → 考试安排」点击 **「同步手机日历」** 用手机直接扫码导入。`,
        }]
      },
      async execute(args = {}) {
        const res = await callBackend('/api/exams/export-ics', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            alarmMinutesList: Array.isArray(args.alarmMinutesList) ? args.alarmMinutesList : [1440, 60],
            includePast: Boolean(args.includePast),
            download: false,
          }),
        })
        if (!res.success) return res
        if (res.data?.success === false) {
          return { success: false, error: formatBackendErrorDetail(res.data, 200), data: res.data }
        }
        const downloadTicket = await issueDownloadTicket()
        return downloadTicket ? { ...res.data, downloadTicket } : res.data
      },
    })

    registerJsonTool({
      name: 'scu_export_calendar',
      description: '将四川大学课表导出为标准手机日历文件 (.ics / iCalendar 格式)，可直接导入 iPhone、Mac、Android 手机系统日历或 Outlook。支持自定义开学周一日期与课前提醒。',
      parameters: {
        type: 'object',
        properties: {
          startDate: { type: 'string', description: '开学第一周周一的公历日期 (格式 YYYY-MM-DD)，默认为 2026-08-31' },
          alarmMinutes: { type: 'number', description: '上课前提前提醒分钟数，默认为 15 分钟' },
        },
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          eventCount: { type: 'number' },
          startDate: { type: 'string' },
          alarmMinutes: { type: 'number' },
          downloadUrl: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['success'],
        additionalProperties: true,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `导出日历失败: ${value.error}` }]
        const sep = String(value.downloadUrl || '').includes('?') ? '&' : '?'
        const downloadLine = value.downloadTicket
          ? `• **下载链接**: [点击下载 .ics 日历文件 (一次性短效链接)](${getActiveServiceUrl()}${value.downloadUrl}${sep}token=${encodeURIComponent(value.downloadTicket)})`
          : '• **下载方式**: 请在左侧「川大教务 → 课表」面板中点击「导出日历 (.ics)」直接下载。'
        return [{
          type: 'text',
          text: `**课表日历已成功生成**\n• 共生成 **${value.eventCount}** 个上课日程事件\n• 开学第一周周一: ${value.startDate}\n• 提前提醒: 课前 ${value.alarmMinutes ?? 15} 分钟\n${downloadLine}\n\n**系统导入指引**:\n• **iPhone / Mac**: 点击下载后用系统自带“日历”打开，或发送给手机点击即可全量订阅/添加到日历；\n• **Android / Windows**: 打开系统“日历”应用 -> 账户与设置 -> 从本地 .ics 文件导入。`,
        }]
      },
      async execute(args = {}) {
        const query = new URLSearchParams()
        if (args.startDate) query.set('startDate', args.startDate)
        if (typeof args.alarmMinutes === 'number' && Number.isFinite(args.alarmMinutes)) {
          query.set('alarmMinutes', String(Math.trunc(args.alarmMinutes)))
        }
        const res = await callBackend(`/api/schedule/export-ics?${query.toString()}`)
        if (!res.success) return res
        if (res.data?.success === false) {
          return { success: false, error: formatBackendErrorDetail(res.data, 200), data: res.data }
        }
        const downloadTicket = await issueDownloadTicket()
        return downloadTicket ? { ...res.data, downloadTicket } : res.data
      },
    })

    registerJsonTool({
      name: 'scu_get_free_classrooms',
      description: '查询四川大学今日或指定日期的空闲教室与考研自习室排期、1~12节占用矩阵、座位容量及空调配置。支持指定校区（江安/望江/华西）与教学楼（一教A/B/C/D、综B、综C、二基楼、基教楼等）。',
      parameters: {
        type: 'object',
        properties: {
          campus: { type: 'string', description: '校区名称或代号，支持 "江安" (03)、"望江" (01)、"华西" (02)，默认 "江安"' },
          building: { type: 'string', description: '教学楼名称或代号，例如 "一教A座"、"一教B座"、"综B"、"二基楼"、"基教楼A座" 等，默认 "一教A座"' },
          date: { type: 'string', description: '可选：查询日期，格式 YYYY-MM-DD，默认为今天' },
          session: { type: 'number', description: '可选：指定具体第几节 (1~12)，按所选校区官方作息表精准筛选，如第 1 节 (江安 08:15-09:00 / 望江 08:00-08:45)' },
          timeSlot: { type: 'string', enum: ['morning', 'afternoon', 'evening', 'all'], description: '可选：指定时段，morning(上午1-4节)、afternoon(下午5-9节)、evening(晚上10-12节)、all(全天1-12节)' },
          onlyFreeNow: { type: 'boolean', description: '可选：是否仅返回目标时段或当前时刻正处于空闲状态的教室，默认为 false' },
          minCapacity: { type: 'number', description: '可选：最小座位数容量过滤' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询空闲教室失败: ${value.error}` }]
        const d = value.data
        const topRooms = (d.classrooms || []).filter(r => r.isTargetFree).slice(0, 10).map(r => {
          const ac = r.hasAirConditioner ? ' · 空调/研讨' : ''
          return `• **${r.name}** (${r.capacity}座${ac}): 该时段空闲，连续空闲 **${r.consecutiveFreeSessions}** 节`
        }).join('\n')
        return [{
          type: 'text',
          text: `**川大空闲自习室查询 (${d.campus} · ${d.building})**:\n• 查询日期: ${d.queryDate} (第 ${d.teachingWeek} 教学周 · 周${d.dayOfWeek})\n• 目标时段: **${d.targetLabel}**\n• 该时段空闲教室: **${d.targetFreeCount}** 间 / 今日全天空闲: **${d.freeAllDayCount}** 间 (共 ${d.totalClassrooms} 间)\n\n**推荐空闲自习室 (最长连续空闲)**:\n${topRooms || '所选时段该楼栋暂无可用空闲教室'}\n\n提示: 可以在插件面板中切换校区、教学楼、具体节次或查看全天 1~12 节完整占用矩阵。`,
        }]
      },
      execute(args = {}) {
        const query = new URLSearchParams()
        if (args.campus) query.set('campus', args.campus)
        if (args.building) query.set('building', args.building)
        if (args.date) query.set('date', args.date)
        if (typeof args.session === 'number') query.set('session', args.session.toString())
        if (args.timeSlot) query.set('timeSlot', args.timeSlot)
        if (args.onlyFreeNow) query.set('onlyFreeNow', 'true')
        if (typeof args.minCapacity === 'number') query.set('minCapacity', args.minCapacity.toString())
        return callBackend(`/api/classrooms/free?${query.toString()}`)
      },
    })

    registerJsonTool({
      name: 'scu_get_study_plan',
      description: '查询四川大学培养方案与学业进度、毕业要求总学分完成度、已修课程、在读课程及保研必修/总加权平均分。',
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询培养方案失败: ${value.error}` }]
        const d = value.data
        const bs = d.baseStats || {}
        const pct = d.requiredTotalCredits > 0 ? Math.round(((d.completedCredits + d.inProgressCredits) / d.requiredTotalCredits) * 100) : 0
        const satCount = (d.satisfiedCourses || []).length
        const satText = satCount > 0 ? ` / 已满足免修 **${satCount}** 门` : ''
        return [{
          type: 'text',
          text: `**川大培养方案与学业规划 (${d.major} · ${d.grade})**:\n• 方案名称: **${d.programName}** (${d.college})\n• 学分完成进度: 已修 **${d.completedCredits}** + 在读 **${d.inProgressCredits}** / 要求总学分 **${d.requiredTotalCredits}** 学分 (${pct}%)\n• 当前基准学分加权均分: 总均分 **${bs.overallAvgScore}** 分 (GPA: ${bs.overallGpa}) / 必修均分 **${bs.requiredAvgScore}** 分 (GPA: ${bs.requiredGpa})\n• 方案课程状态: 已完成 **${(d.completedCourses || []).length}** 门 / 在读 **${(d.inProgressCourses || []).length}** 门 / 方案待修 **${(d.pendingCourses || []).length}** 门${satText}\n\n提示: 可在插件左侧看板【培养方案与均分模拟】专区中滑动修改在读与待修课程成绩，实时测算未来总均分与保研均分走势。`,
        }]
      },
      execute: () => callBackend('/api/program/scheme'),
    })

    registerJsonTool({
      name: 'scu_get_electricity',
      description: '查询四川大学当前绑定宿舍的实时电费与剩余电量（包含空调动力用电与宿舍照明用电）、预估剩余金额、基准电价及当前房间位置。',
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询宿舍电费失败: ${value.error}` }]
        const d = value.data
        const air = d.air || {}
        const light = d.light || {}
        const airBal = fmtNum(air.balance)
        const lightBal = fmtNum(light.balance)
        const airPrice = Number.isFinite(Number(air.price)) && Number(air.price) > 0 ? Number(air.price) : 0.5464
        const lightPrice = Number.isFinite(Number(light.price)) && Number(light.price) > 0 ? Number(light.price) : 0.5464
        const airCost = Number.isFinite(Number(air.balance)) && air.balance !== null && air.balance !== '' ? (Number(air.balance) * airPrice).toFixed(2) : '--'
        const lightCost = Number.isFinite(Number(light.balance)) && light.balance !== null && light.balance !== '' ? (Number(light.balance) * lightPrice).toFixed(2) : '--'
        let warningText = ''
        const airNum = Number(air.balance)
        const lightNum = Number(light.balance)
        if ((air.balance !== null && air.balance !== undefined && Number.isFinite(airNum) && airNum < 10) || (light.balance !== null && light.balance !== undefined && Number.isFinite(lightNum) && lightNum < 10)) {
          warningText = '\n\n⚠️ **特别提醒**: 部分电量已不足 10 度，请及时通过微川大或智慧川大充值，防止夜间断电。'
        }
        return [{
          type: 'text',
          text: `**川大宿舍电费实时账单 (${d.roomDisplay || '当前宿舍'})**:\n• **绑定身份**: ${d.cusName} (${d.cusNo})\n• **空调动力电费**: **${airBal} 度** (预估剩余 ¥ ${airCost} · 单价 ${air.price || 0.5464} 元/度)\n• **宿舍照明电费**: **${lightBal} 度** (预估剩余 ¥ ${lightCost} · 单价 ${light.price || 0.5464} 元/度)${warningText}\n\n提示: 可在插件左侧看板【宿舍电费】专区中一键刷新或点击【切换宿舍】查询其它寝室。`,
        }]
      },
      execute: () => callBackend('/api/electricity/status', {}, '无法连接到本地电费后端'),
    })

    registerJsonTool({
      name: 'scu_get_electricity_history',
      description: '查询四川大学宿舍电费的真实历史抄表快照数据、总电费/空调/照明 3 条回路真实用电走势、每日耗电量变化与剩余电量预计可用天数分析。',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: '可选：分析近 N 天的用电走势，默认 14 天，可选范围 3 ~ 90 天。' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询宿舍电费历史走势失败: ${value.error}` }]
        const d = value.data
        const s = d.summary || {}
        const days = d.days || 14
        const peakText = s.peakDay ? `• **耗电峰值日**: ${s.peakDay.date} (折合日均 **${s.peakDay.usedDegrees} 度/天** · 约 ¥ ${s.peakDay.cost})\n` : ''
        let dailyText = ''
        if (d.dailyUsage && d.dailyUsage.length > 0) {
          const rows = d.dailyUsage.slice(-5).map(item => `  - ${item.date}: 折合日均 **${item.usedDegrees} 度/天** (约 ¥ ${item.cost})`)
          dailyText = `\n\n**近几天日均耗电明细**:\n` + rows.join('\n')
        }
        const insufficientTip = d.isInsufficient ? '\n• **真实数据积累提示**: 当前已记录真实抄表读数少于 2 次，根据 100% 真实数据原则暂不连线。随着后续查询与自动打点，累积到 2 次及以上将自动生成 3 条回路真实走势。' : ''
        return [{
          type: 'text',
          text: `**川大宿舍电费 3 条回路真实用电走势 (近 ${days} 天)**:\n• **当前剩余总电量**: **${s.currentTotalDegrees || 0} 度**\n  - 空调回路: **${s.currentAirDegrees || 0} 度** (约 ¥ ${((s.currentAirDegrees || 0) * 0.5464).toFixed(2)})\n  - 宿舍照明: **${s.currentLightDegrees || 0} 度** (约 ¥ ${((s.currentLightDegrees || 0) * 0.5464).toFixed(2)})\n• **区间日均消耗**: **${s.avgDailyUsage || 0} 度/天** (区间累计消耗 ${s.totalPeriodUsage || 0} 度)\n• **预计可用天数**: 约 **${s.estimatedDaysLeft || '--'} 天** (以当前日均耗电推算)\n${peakText}• **基准电价**: 0.5464 元/度${insufficientTip}${dailyText}\n\n提示: 可在插件左侧看板【宿舍电费】中查看 3 条回路折线图与双模历史抄表流水。`,
        }]
      },
      execute: (args = {}) => callBackend(`/api/electricity/history?days=${args.days || 14}`, {}, '无法连接到本地电费后端'),
    })

    registerJsonTool({
      name: 'scu_create_electricity_recharge',
      description: '为四川大学宿舍电费创建在线购电充值订单，支持为宿舍照明用电 (type=1) 或空调动力用电 (type=2) 充值 1~500 元，并返回川大官方统一支付中心收银台支付信息与订单号。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'integer', description: '用电回路类型：1 为宿舍照明电，2 为空调动力电。', enum: [1, 2] },
          amount: { type: 'number', description: '充值金额 (人民币元)，取值范围 1 ~ 500 元。' },
        },
        required: ['type', 'amount'],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          orderNo: { type: 'string' },
          amount: { type: 'number' },
          feeType: { type: 'string' },
          roomName: { type: 'string' },
          payUrl: { type: 'string' },
          message: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['success'],
        additionalProperties: true,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `创建宿舍电费充值订单失败: ${value.error || value.message}` }]
        const estKwh = fmtNum((Number(value.amount) || 0) / 0.5464)
        return [{
          type: 'text',
          text: `⚡ **四川大学宿舍电费购电订单已生成**:\n• **订单编号**: \`${value.orderNo}\`\n• **充值项目**: ${value.feeType} (${value.type === 1 ? '照明回路' : '空调动力回路'})\n• **充值金额**: **¥ ${value.amount} 元** (折合预估约 **${estKwh} 度**)\n• **充值房间**: ${value.roomName}\n• **支付网关**: 四川大学统一支付中心官方收银台\n\n💡 **支付方式**: 请在插件左侧的微服务大厅【宿舍用电】看板中点击【在线购电】，系统将自动拉起官方聚合支付收银台完成微信扫码支付；资金直达川大财务处，支付后系统将自动刷新电表度数。`,
        }]
      },
      async execute(args = {}) {
        const feeType = Number(args.type)
        const amount = Number(args.amount)
        if (feeType !== 1 && feeType !== 2) {
          return { success: false, error: '无效的充值类型 type（仅支持 1=照明电费, 2=空调电费）' }
        }
        if (!Number.isFinite(amount) || amount < 1 || amount > 500) {
          return { success: false, error: '充值金额 amount 须为 1 ~ 500 元之间的有效数字' }
        }
        const res = await callBackend('/api/electricity/recharge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: feeType, amount }),
        }, '无法连接到本地充值服务')
        if (!res.success) return res
        const data = res.data
        if (!data.success) return { success: false, error: data.detail || data.message || '创建订单失败' }
        return {
          success: true,
          orderNo: data.orderNo,
          amount: data.amount,
          feeType: data.feeType,
          type: data.type,
          roomName: data.roomName,
          payUrl: data.payUrl,
          message: data.message,
        }
      },
    })

    registerJsonTool({
      name: 'scu_get_card_info',
      description: '查询四川大学学生校园一卡通的实时物理卡余额、今日消费总额、近 30 天消费流水笔数与近期档口消费明细（如食堂、校车、超市等）。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '可选：返回最近流水明细的最大条数，默认为 5 条，最多 30 条。' },
          refresh: { type: 'boolean', description: '可选：是否强制穿透缓存从四川大学微服务平台拉取最新数据。' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.success) return [{ type: 'text', text: `查询校园一卡通失败: ${value.error}` }]
        const d = value.data
        const safeLimit = Math.max(1, Math.min(30, Number.isFinite(Number(args?.limit)) ? Math.trunc(Number(args.limit)) : 5))
        const records = (d.records || []).slice(0, safeLimit)
        let recordListText = '\n\n近期暂无校园卡消费流水。'
        if (records.length > 0) {
          const rows = records.map((r, i) => {
            const isRecharge = r.type && (r.type.includes('充值') || r.type.includes('补助'))
            return `${i + 1}. **${r.merchant}** · ${r.datetime || `${r.date} ${r.time}`} · ${isRecharge ? '+' : '-'}¥ ${fmtNum(r.amount, 2, '0.00')}${r.balance ? ` (余 ¥ ${r.balance})` : ''}`
          })
          recordListText = `\n\n**近期消费流水明细 (前 ${records.length} 笔)**:\n` + rows.join('\n')
        }
        return [{
          type: 'text',
          text: `**川大校园一卡通实时信息**:\n• **实体卡物理余额**: **¥ ${d.balance}** (卡片服务状态: **${d.cardStatus || '正常'}**)\n• **今日在校支出**: **¥ ${fmtNum(d.todaySpent)}**\n• **近 30 天消费总计**: **¥ ${fmtNum(d.totalSpent)}** (${d.recordCount || 0} 笔流水 · 统计区间: ${d.dateRange || '近30天'})\n• **最近同步时间**: ${d.lastUpdated || '--'}${recordListText}\n\n提示: 可通过微信【微川大】服务号或手机端【智慧川大 APP】进行在线充值，充值后可在食堂圈存机贴卡补登。`,
        }]
      },
      execute: (args = {}) => callBackend(`/api/wfw/card/status${args.refresh ? '?refresh=true' : ''}`, {}, '无法连接到本地微服务后端'),
    })

    registerJsonTool({
      name: 'scu_get_card_bookkeeping',
      description: '查询四川大学校园一卡通每日花费统计，包括今日、本周、本月的支出汇总、日均花费、近 14 天每日花费走势与按天账单清单。',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: '可选：是否强制刷新并重新计算一卡通每日消费账单。' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `获取一卡通每日花费统计失败: ${value.error}` }]
        const d = value.data
        const s = d.summary || {}
        let dailyText = ''
        if (d.dailyExpenseList && d.dailyExpenseList.length > 0) {
          const rows = d.dailyExpenseList.slice(0, 5).map(item => `  - **${item.date} (${item.weekday})**: 支出 **¥ ${fmtNum(item.totalSpent, 2, '0.00')}** (${item.count} 笔)${Number(item.rechargeAmt) > 0 ? ` · +¥ ${fmtNum(item.rechargeAmt, 2, '0.00')} 充值` : ''}`)
          if (rows.length > 0) dailyText = `\n\n**近期每日花费汇总**:\n` + rows.join('\n')
        }
        const maxDay = s.maxDay ? `\n• **单日最高花费**: **¥ ${fmtNum(s.maxDay.amount, 2, '0.00')}** (${s.maxDay.date} · 共 ${s.maxDay.count} 笔)` : ''
        const maxExp = s.maxExpense ? `\n• **单笔最高消费**: **¥ ${s.maxExpense.amount}** (${s.maxExpense.merchant} · ${s.maxExpense.datetime || s.maxExpense.date})` : ''
        return [{
          type: 'text',
          text: `**川大校园一卡通每日花费统计**:\n• **物理卡当前余额**: **¥ ${d.balance || '0.00'}**\n• **今日总支出**: **¥ ${fmtNum(s.todaySpent)}**\n• **本周累计支出**: **¥ ${fmtNum(s.weekSpent)}** (周一至今)\n• **本月累计支出**: **¥ ${fmtNum(s.monthSpent)}** (当月1日至今)\n• **区间日均花费**: 约 **¥ ${fmtNum(s.avgDailySpent)} / 天**\n• **累计充值金额**: **¥ ${fmtNum(s.totalRecharge, 2, '0.00')}**${maxDay}${maxExp}${dailyText}\n\n提示: 可在插件左侧看板【校园一卡通】中查看每日花费柱状图、按天流水明细并为每笔交易随手添加自定义备注。`,
        }]
      },
      execute: (args = {}) => callBackend(`/api/wfw/card/bookkeeping${args.refresh ? '?refresh=true' : ''}`, {}, '无法连接到本地微服务后端'),
    })

    registerJsonTool({
      name: 'scu_get_network_status',
      description: '查询四川大学校园网当前在线终端设备清单、当前并发连接数与上限（通常为 3 台）、各终端分配的内网 IP 与物理 MAC 地址、设备类型推测。',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: '可选：是否强制穿透缓存实时检测当前在线终端。' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询校园网终端状态失败: ${value.error}` }]
        const d = value.data
        const maxDev = d.maxDevices || 3
        const quotaNotice = d.deviceCount >= maxDev ? '⚠️ **名额已满 (无法接入新终端)**' : '✅ **配额充裕**'
        let deviceListText = '\n\n当前未检测到在线终端设备。'
        if (d.devices && d.devices.length > 0) {
          const rows = d.devices.map((dev, i) => `${i + 1}. **${dev.deviceType || '接入终端'}** · IP: \`${dev.ip || '--'}\` · MAC: \`${dev.mac || dev.deviceId}\` · 状态: 在线`)
          deviceListText = `\n\n**在线终端清单 (${d.devices.length} 台)**:\n` + rows.join('\n')
        }
        return [{
          type: 'text',
          text: `**川大校园网在线终端监控**:\n• **并发设备数**: **${d.deviceCount || 0} / ${maxDev} 台** (${quotaNotice})\n• **远程踢出权限**: **${d.canOffline ? '支持远程强制下线' : '受限'}**\n• **网络接入环境**: SCU-Wireless / 宿舍有线千兆网口\n• **检测时间**: ${d.lastUpdated || '--'}${deviceListText}\n\n提示: 若因达到 3 台上限无法登录新设备，可指示我调用 \`scu_offline_network_device\` 工具远程下线设备释放名额。`,
        }]
      },
      execute: (args = {}) => callBackend(`/api/wfw/network/status${args.refresh ? '?refresh=true' : ''}`, {}, '无法连接到本地微服务后端'),
    })

    registerJsonTool({
      name: 'scu_offline_network_device',
      description: '远程强制下线四川大学校园网中的指定在线终端设备，释放并发连接配额，解决“超出 3 台设备限制导致新设备无法认证上网”的问题。',
      parameters: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', description: '必填：需要下线的设备 MAC 地址（支持格式如 "FE:05:A9:9B:39:A3" 或 "FE05A99B39A3"）。' },
          ip: { type: 'string', description: '可选：目标设备的分配 IP 地址。' },
        },
        required: ['deviceId'],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          message: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['success'],
        additionalProperties: true,
      },
      render(args, value) {
        if (!value.success) return [{ type: 'text', text: `下线设备失败: ${value.error}` }]
        return [{
          type: 'text',
          text: `✅ **校园网设备下线成功**:\n• **目标设备 MAC**: \`${args.deviceId}\`${args.ip ? `\n• **目标设备 IP**: \`${args.ip}\`` : ''}\n• **状态**: **已从四川大学校园网强制踢出下线，成功释放 1 个并发连接名额**。\n• **后续**: 您的新电脑或手机现在可以打开 Portal 登录页面进行接入认证。`,
        }]
      },
      async execute(args = {}) {
        if (!args.deviceId) return { success: false, error: '缺少必须的设备 MAC 地址 (deviceId)' }
        const cleanMac = args.deviceId.replace(/[:-]/g, '').toUpperCase().trim()
        const res = await callBackend('/api/wfw/network/offline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: cleanMac, ip: args.ip || '' }),
        }, '无法连接到本地微服务后端')
        if (!res.success) return res
        return { success: true, message: res.data?.message || '终端已成功下线' }
      },
    })

    registerJsonTool({
      name: 'scu_get_app_square',
      description: '搜索或浏览四川大学微服务平台 9 大分类全量 60+ 微应用（包含校车、体育场馆预约、体测、报修、校历、失物招领、第二课堂等），获取官方直达链接与所属分类。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '可选：搜索微应用名称或业务关键词（如 "校车", "场馆", "报修", "体测", "请假"）。不传则返回常用精选微应用列表。' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.success) return [{ type: 'text', text: `获取微应用广场失败: ${value.error}` }]
        const kw = args?.keyword?.trim()
        const apps = value.data.apps || value.data.allApps || []
        const appListText = apps.length > 0
          ? `\n\n**匹配微应用 (共 ${apps.length} 个)**:\n` + apps.slice(0, 10).map((a, i) => `${i + 1}. **${a.name}** (${a.category}) · [打开微应用 ↗](${a.link})`).join('\n')
          : '\n\n未匹配到相关微应用，可在微服务大厅浏览全部分类。'
        return [{
          type: 'text',
          text: `**川大微服务平台应用广场**${kw ? ` (搜索: "${kw}")` : ''}:${appListText}\n\n提示: 点击应用链接可免密跳转至川大对应微服务官方页面。`,
        }]
      },
      execute(args = {}) {
        const kw = args.keyword ? encodeURIComponent(args.keyword.trim()) : ''
        return callBackend(kw ? `/api/wfw/apps/search?keyword=${kw}` : '/api/wfw/apps/all', {}, '无法连接到本地微服务后端')
      },
    })

    registerJsonTool({
      name: 'scu_get_shuttle_bus',
      description: '查询四川大学望江校区、江安校区与华西校区之间的官方校车班车运行时刻表、当前时间下一班待发班车与发车倒计时。',
      parameters: {
        type: 'object',
        properties: {
          route: { type: 'string', description: '可选：指定查询路线，可选值为 "wj_ja" (望江到江安), "ja_wj" (江安到望江), "wj_hx" (望江到华西), "ja_hx" (江安到华西)，不传则返回全线概览与下一班车。' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.success) return [{ type: 'text', text: `查询校车时刻表失败: ${value.error}` }]
        const d = value.data
        const routes = Array.isArray(d.routes) ? d.routes : []
        const isFiltered = Boolean(d.selectedRoute || args?.route)
        const targetRoute = isFiltered && routes.length === 1 ? routes[0] : null
        const nextBus = targetRoute ? (targetRoute.nextBus ?? d.nextBus) : d.nextBus
        const countdown = targetRoute ? (targetRoute.countdownMinutes ?? d.countdownMinutes) : d.countdownMinutes
        const titleSuffix = targetRoute ? ` (${targetRoute.name})` : ''
        const nextTip = nextBus
          ? `• **${targetRoute ? '该路线下一班待发校车' : '下一班待发校车'}**: **${nextBus}** (距发车还有 **${countdown ?? 0} 分钟**)\n`
          : `• **${targetRoute ? '该路线今日班次' : '今日班次'}**: **今日计划班车已全部发车完毕**\n`
        let routeDetails = ''
        if (routes.length > 0) {
          const rows = routes.map(r => {
            const tt = Array.isArray(r.timetable) ? r.timetable : []
            const timetableStr = targetRoute
              ? tt.join(', ')
              : (tt.length > 8 ? `${tt.slice(0, 8).join(', ')} ...` : tt.join(', '))
            const routeNextLabel = r.nextBus
              ? ` · 下一班 **${r.nextBus}** (${r.countdownMinutes ?? 0}分钟后)`
              : ' · 今日已发完'
            return `• **${r.name}**: ${r.station} (${r.price || '4 元'})${routeNextLabel}\n  班次: ${timetableStr}`
          })
          routeDetails = `\n\n**${targetRoute ? '路线乘车点与完整班次' : '各校区乘车点与主要班次'}**:\n` + rows.join('\n')
        }
        return [{
          type: 'text',
          text: `**川大校园交通车 (校车) 时刻看板${titleSuffix}**:\n• **当前运行模式**: **${d.dayTypeText || '工作日班次'}** (当前时间: ${d.currentTime})\n${nextTip}• **乘车费用**: ${targetRoute?.price || '4 元 / 5 元 (学生可直接刷校园一卡通)'}${routeDetails}\n\n提示: 高峰期学校会根据排队人数增派加班车，请提前 5-10 分钟到达乘车点候车。`,
        }]
      },
      async execute(args = {}) {
        const reqRoute = typeof args.route === 'string' ? args.route.trim() : ''
        const query = reqRoute ? `?route=${encodeURIComponent(reqRoute)}` : ''
        const res = await callBackend(`/api/wfw/bus/schedule${query}`, {}, '无法连接到本地微服务后端')
        if (!res.success) return res
        const data = res.data || {}
        if (!reqRoute) return res

        const allRoutes = Array.isArray(data.routes) ? data.routes : []
        const lowerReq = reqRoute.toLowerCase()
        const matched = allRoutes.find(
          (r) => String(r.id || '').toLowerCase() === lowerReq || String(r.name || '').toLowerCase().includes(lowerReq)
        )
        if (!matched) {
          return {
            success: false,
            error: `未找到匹配的校车路线 "${reqRoute}"，可选值: wj_ja, ja_wj, wj_hx, ja_hx`,
          }
        }

        // 若后端未附带该路线自身的 nextBus/countdownMinutes，则在本地计算兜底
        let nextBus = matched.nextBus ?? null
        let countdownMinutes = matched.countdownMinutes ?? null
        if (nextBus === null && Array.isArray(matched.timetable) && data.currentTime) {
          const [ch, cm] = String(data.currentTime).split(':').map(Number)
          if (!Number.isNaN(ch) && !Number.isNaN(cm)) {
            const nowMin = ch * 60 + cm
            let bestDiff = Infinity
            for (const tStr of matched.timetable) {
              const [th, tm] = String(tStr).split(':').map(Number)
              if (Number.isNaN(th) || Number.isNaN(tm)) continue
              const diff = th * 60 + tm - nowMin
              if (diff >= 0 && diff < bestDiff) {
                bestDiff = diff
                nextBus = tStr
                countdownMinutes = diff
              }
            }
          }
        }

        return {
          success: true,
          data: {
            ...data,
            selectedRoute: matched.id,
            selectedRouteName: matched.name,
            nextBus,
            countdownMinutes: nextBus ? countdownMinutes : null,
            isFinishedToday: !nextBus,
            routes: [{ ...matched, nextBus, countdownMinutes: nextBus ? countdownMinutes : null }],
          },
        }
      },
    })

    registerJsonTool({
      name: 'scu_get_lost_cards',
      description: '查询四川大学全校一卡通失物招领最新记录，自动排查本人校园卡是否已被拾获登记，或按学号检索招领信息。',
      parameters: {
        type: 'object',
        properties: {
          student_id: { type: 'string', description: '可选：指定检索的学号或卡号，若不传则自动排查当前登录学生的校园卡。' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询校园卡失物招领失败: ${value.error}` }]
        const d = value.data
        const isSafeText = d.isSafe
          ? '✅ **安全**：您的校园卡当前未在全校失物招领名单中。'
          : '⚠️ **注意**：检测到您的校园卡已被拾获！请尽快核实领取。'
        const recordsText = d.records && d.records.length > 0
          ? '\n\n**全校最新捡拾登记 (前 5 条)**:\n' + d.records.slice(0, 5).map((r, i) => `${i + 1}. 卡号 **${r.maskedCardno}** · ${r.date} · 捡拾地: ${r.addr}`).join('\n')
          : '\n\n全校近期暂无未认领的一卡通登记记录。'
        return [{
          type: 'text',
          text: `**川大校园卡失物招领与安全排查**:\n• **自查状态**: ${isSafeText}\n• **全校登记件数**: **${d.totalCount || 0} 件**${recordsText}\n\n认领网点: 江安青春广场一卡通大厅 / 望江基础教学楼一卡通窗口。`,
        }]
      },
      execute: (args = {}) => {
        const sidParam = args.student_id ? `?student_id=${encodeURIComponent(args.student_id.trim())}` : ''
        return callBackend(`/api/wfw/card/lost_found${sidParam}`, {}, '无法连接到本地微服务后端')
      },
    })

    registerJsonTool({
      name: 'scu_get_library_info',
      description: '查询四川大学图书馆读者证状态、读者证号、当前在借图书册数、最大可借额度与欠费情况。',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: '可选：是否穿透缓存强制从微服务平台拉取最新读者数据。' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `查询图书馆状态失败: ${value.error}` }]
        const d = value.data
        return [{
          type: 'text',
          text: `**川大图书馆读者证状态**:\n• **读者证号**: \`${d.readerNo || '--'}\` (${d.readerType || '本科生'})\n• **证件状态**: **${d.status || '正常'}**\n• **当前借阅**: **${d.currentBorrowed || 0} / ${d.maxBorrowable || 30} 册** (已用额度: ${d.borrowPercentage || 0}%)\n• **欠费金额**: **¥ ${fmtNum(d.arrears, 2, '0.00')}**\n• **累计借阅**: **${d.totalBorrowed || 0} 册** (注册日期: ${d.registerDate || '--'})\n\n快速入口: [馆藏图书检索 ↗](${d.searchUrl || 'https://wfw.scu.edu.cn/site/library/collection'}) · [我的借阅历史 ↗](${d.historyUrl || 'https://wfw.scu.edu.cn/site/library/history'})`,
        }]
      },
      execute: async (args = {}) => {
        const res = await callBackend(`/api/wfw/library/status${args.refresh ? '?refresh=true' : ''}`, {}, '无法连接到本地微服务后端')
        if (!res.success) return res
        if (res.data && res.data.success === false) {
          return { success: false, error: res.data.message || '获取图书馆读者信息失败', data: res.data }
        }
        return res
      },
    })

    registerJsonTool({
      name: 'scu_get_todos',
      description: '查询四川大学课表随堂备忘与作业待办清单，支持按课程名或完成状态筛选，数据与插件课表面板实时双向同步。',
      parameters: {
        type: 'object',
        properties: {
          courseName: { type: 'string', description: '可选：按课程名称关键词筛选待办（如 "操作系统"、"高等数学"）。' },
          onlyPending: { type: 'boolean', description: '可选：是否仅返回未完成的待办事项，默认为 false。' },
        },
        additionalProperties: false,
      },
      render(args, value) {
        if (!value.success) return [{ type: 'text', text: `查询课程待办失败: ${value.error}` }]
        const todos = value.data?.todos || []
        const pendingCount = todos.filter(t => !t.completed).length
        if (todos.length === 0) {
          return [{ type: 'text', text: args?.courseName ? `课程「${args.courseName}」当前暂无待办事项。` : '当前暂无课程随堂待办事项。' }]
        }
        const rows = todos.map((t, i) => `${i + 1}. ${t.completed ? '✅' : '⬜'} **[${t.courseName || '通用待办'}]** ${t.title} ${t.createdAt ? `(${t.createdAt})` : ''} \`id:${t.id}\``).join('\n')
        return [{
          type: 'text',
          text: `**川大课程作业与随堂待办 (${todos.length} 条 · 待完成 ${pendingCount} 条)**:\n${rows}\n\n提示: 待办数据与左侧「川大教务 → 课表」卡片角标及待办总览面板实时同步。`,
        }]
      },
      async execute(args = {}) {
        const res = await callBackend('/api/todos')
        if (!res.success) return res
        let todos = Array.isArray(res.data?.todos) ? res.data.todos : []
        if (args.courseName) {
          const kw = String(args.courseName).trim().toLowerCase()
          todos = todos.filter(t => String(t.courseName || '').toLowerCase().includes(kw))
        }
        if (args.onlyPending) {
          todos = todos.filter(t => !t.completed)
        }
        return {
          success: true,
          data: {
            total: todos.length,
            pendingCount: todos.filter(t => !t.completed).length,
            todos,
          },
        }
      },
    })

    registerJsonTool({
      name: 'scu_add_todo',
      description: '为四川大学课程添加一条随堂备忘或作业待办事项，自动匹配本学期课表课程名称并持久化，添加后将立即在插件课表面板的对应课程卡片右上角显示待办徽章。',
      parameters: {
        type: 'object',
        properties: {
          courseName: { type: 'string', description: '必填：关联的课程名称（支持简称或关键词，如 "编译原理"、"数据结构"；若是通用事项可填 "通用待办"）。' },
          title: { type: 'string', description: '必填：待办内容或作业要求（如 "本周五前提交第三章实验报告"）。' },
        },
        required: ['courseName', 'title'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `添加课程待办失败: ${value.error}` }]
        const item = value.data?.todo || {}
        return [{
          type: 'text',
          text: `✅ **已添加课程随堂待办并同步至插件课表**:\n• **关联课程**: **${item.courseName}**\n• **待办内容**: ${item.title}\n• **记录日期**: ${item.createdAt || '今天'} · **当前待完成总计**: ${value.data?.pendingCount ?? 1} 条\n\n💡 打开左侧「川大教务 → 课表」，对应课程卡片右上角已亮起待办角标，点击卡片或顶部【待办】按钮即可查看与勾选完成。`,
        }]
      },
      async execute(args = {}) {
        const rawCourse = String(args.courseName || '').trim()
        const title = String(args.title || '').trim()
        if (!rawCourse || !title) {
          return { success: false, error: '课程名称 (courseName) 与待办内容 (title) 均不能为空' }
        }

        return withTodoWriteLock(async () => {
          // 尝试自动对齐课表中的精确课程名称（设 1.2s 快速超时，避免未登录/外网慢阻塞记待办）
          let matchedCourseName = rawCourse
          try {
            const schedRes = await callBackend('/api/schedule', {
              signal: AbortSignal.timeout(1200),
            })
            if (schedRes.success && Array.isArray(schedRes.data?.courses)) {
              const lower = rawCourse.toLowerCase()
              const exact = schedRes.data.courses.find(c => String(c.name || '').trim().toLowerCase() === lower)
              const fuzzy = exact || schedRes.data.courses.find(c => String(c.name || '').toLowerCase().includes(lower))
              if (fuzzy?.name) {
                matchedCourseName = String(fuzzy.name).trim()
              }
            }
          } catch (_) {}

          const loadRes = await callBackend('/api/todos')
          if (!loadRes.success) return loadRes
          const existing = Array.isArray(loadRes.data?.todos) ? loadRes.data.todos : []

          const nowUtc8 = new Date(Date.now() + 8 * 3600 * 1000)
          const mm = String(nowUtc8.getUTCMonth() + 1).padStart(2, '0')
          const dd = String(nowUtc8.getUTCDate()).padStart(2, '0')
          const newTodo = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            courseName: matchedCourseName,
            title,
            completed: false,
            createdAt: `${mm}/${dd}`,
          }

          const nextTodos = [newTodo, ...existing]
          const saveRes = await callBackend('/api/todos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ todos: nextTodos }),
          })
          if (!saveRes.success) return saveRes

          return {
            success: true,
            data: {
              todo: newTodo,
              total: nextTodos.length,
              pendingCount: nextTodos.filter(t => !t.completed).length,
            },
          }
        })
      },
    })

    registerJsonTool({
      name: 'scu_update_todo',
      description: '更新四川大学课程待办事项的状态（标记已完成、恢复未完成或删除），更新后同步反映到插件课表面板。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['complete', 'reopen', 'delete'], description: '操作类型：complete(标记完成)、reopen(恢复未完成)、delete(删除)。' },
          id: { type: 'string', description: '可选：待办条目 ID（可通过 scu_get_todos 获取）。' },
          keyword: { type: 'string', description: '可选：当未知 ID 时，按课程名或待办内容关键词模糊匹配最近一条待办。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value.success) return [{ type: 'text', text: `更新课程待办失败: ${value.error}` }]
        const item = value.data?.todo || {}
        const actionLabel = value.data?.action === 'complete' ? '已标记完成' : value.data?.action === 'reopen' ? '已恢复为待完成' : '已删除'
        return [{
          type: 'text',
          text: `✅ **课程待办${actionLabel}**:\n• **[${item.courseName || '通用待办'}]** ${item.title}\n• 当前剩余未完成待办: **${value.data?.pendingCount ?? 0} 条**`,
        }]
      },
      async execute(args = {}) {
        const action = String(args.action || '').trim()
        if (!['complete', 'reopen', 'delete'].includes(action)) {
          return { success: false, error: '无效的 action，仅支持 complete / reopen / delete' }
        }
        return withTodoWriteLock(async () => {
          const loadRes = await callBackend('/api/todos')
          if (!loadRes.success) return loadRes
          const existing = Array.isArray(loadRes.data?.todos) ? loadRes.data.todos : []
          const id = String(args.id || '').trim()
          const kw = String(args.keyword || '').trim().toLowerCase()
          const idx = existing.findIndex(t => (id && t.id === id) || (kw && (`${t.courseName || ''} ${t.title || ''}`).toLowerCase().includes(kw)))
          if (idx === -1) {
            return { success: false, error: '未找到匹配的课程待办事项，请先调用 scu_get_todos 核对清单。' }
          }
          const target = existing[idx]
          let nextTodos
          if (action === 'delete') {
            nextTodos = existing.filter((_, i) => i !== idx)
          } else {
            const updated = { ...target, completed: action === 'complete' }
            nextTodos = existing.map((t, i) => (i === idx ? updated : t))
          }
          const saveRes = await callBackend('/api/todos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ todos: nextTodos }),
          })
          if (!saveRes.success) return saveRes
          return {
            success: true,
            data: {
              action,
              todo: target,
              total: nextTodos.length,
              pendingCount: nextTodos.filter(t => !t.completed).length,
            },
          }
        })
      },
    })
  })
}

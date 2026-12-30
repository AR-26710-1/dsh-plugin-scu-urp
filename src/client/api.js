export let SERVICE_URL = 'http://127.0.0.1:48080'

const CLIENT_ID_STORAGE_KEY = 'scu_urp_trusted_client_id'
let dshClientCtx = null
let cachedHostAuth = null
let cachedBootstrapGrant = ''
let cachedClientId = ''
let cachedToken = ''
let cachedTokenExpiresAt = 0
let tokenPromise = null
let forcedTokenPromise = null
let backendConfigInitialized = false
let backendConfigPromise = null
let cachedBackendConfig = null
const inflightGetMap = new Map()

/**
 * 检测是否运行在 Tauri 2 桌面端 WebView 中
 */
export function isTauriRuntime() {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke)
  )
}

/**
 * 零依赖调用 Tauri 2 IPC 命令
 */
export async function invokeTauri(cmd, args = {}) {
  if (typeof window === 'undefined') {
    throw new Error('当前环境不支持 Tauri IPC 调用')
  }
  const invokeFn = window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke
  if (typeof invokeFn !== 'function') {
    throw new Error('未检测到 Tauri 运行时 IPC 接口')
  }
  return invokeFn(cmd, args)
}

export function getServiceUrl() {
  return SERVICE_URL
}

/**
 * 初始化后端服务地址配置（Tauri 桌面端经由 IPC 获取动态端口与模式，非 Tauri 保持默认）
 */
export async function initBackendConfig(forceRefresh = false) {
  if (!isTauriRuntime()) {
    return {
      serviceUrl: SERVICE_URL,
      mode: hasHostAuthChannel() ? 'dsh' : 'web',
    }
  }
  if (backendConfigInitialized && cachedBackendConfig && !forceRefresh) {
    return cachedBackendConfig
  }
  if (backendConfigPromise && !forceRefresh) {
    return backendConfigPromise
  }

  const p = (async () => {
    try {
      const cfg = await invokeTauri('get_backend_config')
      if (cfg && typeof cfg.serviceUrl === 'string' && cfg.serviceUrl.trim()) {
        SERVICE_URL = cfg.serviceUrl.trim().replace(/\/+$/, '')
      }
      cachedBackendConfig = {
        serviceUrl: SERVICE_URL,
        mode: cfg?.mode || 'tauri',
      }
      backendConfigInitialized = true
      return cachedBackendConfig
    } catch (e) {
      console.warn('[SCU-URP] 获取 Tauri 后端配置失败:', e?.message || e)
      return {
        serviceUrl: SERVICE_URL,
        mode: 'tauri',
      }
    }
  })()
  backendConfigPromise = p
  p.finally(() => {
    if (backendConfigPromise === p) {
      backendConfigPromise = null
    }
  })

  return p
}

/**
 * 获取 Tauri 桌面端自动探测的 MCP 接入配置
 */
export async function getMcpConfig() {
  if (!isTauriRuntime()) {
    return null
  }
  return invokeTauri('get_mcp_config')
}

export const DEFAULT_GITHUB_REPO_URL = 'https://github.com/AR-26710-1/dsh-plugin-scu-urp'

function isValidHttpsUrl(raw) {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed.startsWith('https://')) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

/**
 * 解析 Tauri 桌面端直接下载新版安装包的最佳链接：
 * 1. GitHub Release 资产中精确提取的 x64 安装包直链（updateInfo.installerUrl）
 * 2. Tauri updater 清单中的 .exe / .msi 直链（排除 .zip / .sig）
 * 3. 对应版本的 GitHub Release 页面（releaseUrl 包含 /releases/）
 * 4. 根据 latestVersion 拼装对应版本 Tag Release 页（source === 'package' 回退 latest）
 * 5. 兜底仓库最新 Releases 页
 */
export function resolveDesktopDownloadUrl(updateInfo, desktopUpdater = null) {
  if (isValidHttpsUrl(updateInfo?.installerUrl)) {
    return updateInfo.installerUrl.trim()
  }
  const updaterUrl = typeof desktopUpdater?.downloadUrl === 'string' ? desktopUpdater.downloadUrl.trim() : ''
  if (isValidHttpsUrl(updaterUrl)) {
    const pathname = new URL(updaterUrl).pathname.toLowerCase()
    if (pathname.endsWith('.exe') || pathname.endsWith('.msi')) {
      return updaterUrl
    }
  }
  if (isValidHttpsUrl(updateInfo?.releaseUrl) && updateInfo.releaseUrl.includes('/releases/')) {
    return updateInfo.releaseUrl.trim()
  }
  const baseRepo = isValidHttpsUrl(updateInfo?.repoUrl)
    ? updateInfo.repoUrl.trim().replace(/\/+$/, '')
    : DEFAULT_GITHUB_REPO_URL
  const cleanVer = String(updateInfo?.latestVersion || '').trim().replace(/^[vV]+/, '')
  if (cleanVer && updateInfo?.source !== 'package') {
    return `${baseRepo}/releases/tag/v${cleanVer}`
  }
  return `${baseRepo}/releases/latest`
}

/**
 * 探测 Tauri 2 桌面端签名自动更新是否可用（未启用签名 / 清单缺失 / 异常时零报错降级）
 */
export async function checkDesktopUpdate({ timeoutMs = 10000 } = {}) {
  if (!isTauriRuntime()) {
    return { supported: false, available: false, reason: 'not_tauri' }
  }
  try {
    const res = await invokeTauri('check_desktop_update', { timeoutMs })
    if (res && typeof res === 'object') {
      return res
    }
    return { supported: false, available: false, reason: 'invalid_response' }
  } catch (err) {
    return {
      supported: false,
      available: false,
      reason: 'ipc_error',
      error: err?.message || String(err || '检查桌面端自动更新失败'),
    }
  }
}

/**
 * 查询 Tauri 2 桌面端自动更新下载与安装进度
 */
export async function getDesktopUpdateProgress() {
  const idle = { phase: 'idle', downloadedBytes: 0, totalBytes: null, percent: null, error: null }
  if (!isTauriRuntime()) {
    return idle
  }
  try {
    const res = await invokeTauri('get_desktop_update_progress')
    if (res && typeof res === 'object' && typeof res.phase === 'string') {
      return res
    }
    return idle
  } catch {
    return idle
  }
}

/**
 * 触发 Tauri 2 桌面端下载、minisign 验签并重启安装更新
 */
export async function installDesktopUpdate() {
  if (!isTauriRuntime()) {
    throw new Error('当前环境不支持桌面端应用内自动更新')
  }
  return invokeTauri('install_desktop_update')
}

/**
 * 安全打开外部 HTTPS 链接（Tauri 下优先走系统浏览器 IPC，非 Tauri 或失败时回退 window.open）
 */
export async function openExternalUrl(url) {
  if (!isValidHttpsUrl(url)) {
    throw new Error('仅允许打开合法的 HTTPS 安全链接')
  }
  const safeUrl = url.trim()
  if (isTauriRuntime()) {
    try {
      await invokeTauri('open_external_url', { url: safeUrl })
      return true
    } catch {
      // 优雅降级至 window.open
    }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(safeUrl, '_blank', 'noopener,noreferrer')
    return true
  }
  return false
}

/**
 * 消费并隐藏 DSH Host 经 webserver/index-inject 注入的一次性握手配置
 * 读取后立即从全局对象移除，转存模块私有闭包，防其他页面脚本窥探
 */
function consumeHostAuthConfig() {
  if (cachedHostAuth) return cachedHostAuth
  try {
    const raw = typeof globalThis !== 'undefined' ? globalThis.__SCU_URP_HOST_AUTH__ : null
    const pathVal = raw && typeof raw.path === 'string' ? raw.path.trim() : ''
    const endpointVal = raw && typeof raw.endpoint === 'string' ? raw.endpoint.trim() : ''
    const secretVal = raw && typeof raw.secret === 'string' ? raw.secret.trim() : ''
    if (secretVal && (pathVal || endpointVal)) {
      const rawRestartPath = raw && typeof raw.restartPath === 'string' ? raw.restartPath.trim() : ''
      const rawRestartEndpoint = raw && typeof raw.restartEndpoint === 'string' ? raw.restartEndpoint.trim() : ''
      const derivedRestartEndpoint = endpointVal.includes('/client-token')
        ? endpointVal.replace('/client-token', '/restart-backend')
        : ''
      cachedHostAuth = {
        path: pathVal || '/api/scu-urp/client-token',
        endpoint: endpointVal || pathVal,
        restartPath: rawRestartPath || '/api/scu-urp/restart-backend',
        restartEndpoint: rawRestartEndpoint || derivedRestartEndpoint || (rawRestartPath || '/api/scu-urp/restart-backend'),
        secret: secretVal,
      }
      try {
        delete globalThis.__SCU_URP_HOST_AUTH__
      } catch {}
      return cachedHostAuth
    }
  } catch {}
  return null
}

/**
 * 当前运行环境是否支持从 UI 直接重启本地后端（Tauri 桌面端 IPC 或 DSH Host 受控代理）
 */
export function canRestartBackend() {
  return isTauriRuntime() || Boolean(consumeHostAuthConfig())
}

/**
 * 经由受信任宿主渠道（Tauri IPC 或 DSH Host 代理）平滑重启本地 Python 后端
 */
export async function restartBackend() {
  if (isTauriRuntime()) {
    try {
      const res = await invokeTauri('restart_backend')
      clearAuthTokenCache()
      await initBackendConfig(true).catch(() => null)
      return { success: true, ...(res && typeof res === 'object' ? res : {}) }
    } catch (e) {
      return { success: false, error: e?.message || String(e || '重启本地服务失败') }
    }
  }

  const hostAuth = consumeHostAuthConfig()
  if (!hostAuth) {
    return {
      success: false,
      error: '当前运行模式不支持页面内重启，请在终端运行 npm run restart:server',
    }
  }

  const clientId = getClientId()
  const origin = getCurrentOrigin()
  const targets = []
  if (hostAuth.restartPath && hostAuth.restartPath.startsWith('/') && origin) {
    targets.push({ url: hostAuth.restartPath, sameOrigin: true })
  }
  if (hostAuth.restartEndpoint && !targets.some((t) => t.url === hostAuth.restartEndpoint)) {
    targets.push({ url: hostAuth.restartEndpoint, sameOrigin: false })
  }

  let lastError = '重启本地服务失败'
  for (const target of targets) {
    const { signal, cleanup } = createTimeoutController(20000, null)
    try {
      const fetchInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DSH-Plugin': 'dsh-plugin-scu-urp',
          'X-Client-Id': clientId,
          'X-SCU-Host-Secret': hostAuth.secret,
        },
        body: JSON.stringify({ clientId, origin }),
        signal,
      }
      if (target.sameOrigin) {
        fetchInit.credentials = 'same-origin'
      }
      const res = await window.fetch(target.url, fetchInit)
      const data = await safeReadJson(res, {})
      if (res.ok && data?.success !== false) {
        clearAuthTokenCache()
        return { success: true, ...data }
      }
      lastError = data?.error || data?.detail || `重启失败 (HTTP ${res.status})`
      // 明确的业务拒绝（如 403/409）直接返回，不盲目回退
      if (res.status === 403 || res.status === 409) {
        return { success: false, status: res.status, error: lastError }
      }
    } catch (e) {
      lastError = e?.message || String(e || '重启请求失败')
    } finally {
      cleanup()
    }
  }
  return { success: false, error: lastError }
}

function consumeBootstrapGrant() {
  if (cachedBootstrapGrant) return cachedBootstrapGrant
  try {
    const raw = typeof window !== 'undefined' ? String(window.__SCU_URP_BOOTSTRAP_GRANT__ || '').trim() : ''
    if (raw) {
      cachedBootstrapGrant = raw
      try {
        delete window.__SCU_URP_BOOTSTRAP_GRANT__
      } catch {}
      return cachedBootstrapGrant
    }
  } catch {}
  return ''
}

function clearBootstrapGrant() {
  cachedBootstrapGrant = ''
}

/**
 * 绑定 DSH 客户端上下文（同时尽早回收宿主注入的握手配置与一次性引导码）
 */
export function bindDshClientContext(ctx) {
  dshClientCtx = ctx || null
  consumeHostAuthConfig()
  consumeBootstrapGrant()
}

export function hasHostAuthChannel() {
  return Boolean(consumeHostAuthConfig() || consumeBootstrapGrant())
}

/**
 * 获取或生成当前受信前端实例唯一标识 (clientId)
 */
export function getClientId() {
  if (cachedClientId) return cachedClientId
  try {
    const existing = window.sessionStorage?.getItem(CLIENT_ID_STORAGE_KEY)
    if (existing && /^[a-zA-Z0-9._\-:]{4,128}$/.test(existing)) {
      cachedClientId = existing
      return cachedClientId
    }
  } catch {}

  let rand = ''
  try {
    if (window.crypto?.getRandomValues) {
      const buf = new Uint8Array(12)
      window.crypto.getRandomValues(buf)
      rand = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
    }
  } catch {}
  if (!rand) {
    rand = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
  }
  cachedClientId = `dsh_cli_${rand}`
  try {
    window.sessionStorage?.setItem(CLIENT_ID_STORAGE_KEY, cachedClientId)
  } catch {}
  return cachedClientId
}

export function clearAuthTokenCache() {
  cachedToken = ''
  cachedTokenExpiresAt = 0
}

function getCurrentOrigin() {
  try {
    const orig = window?.location?.origin
    if (orig && orig !== 'null') return orig
  } catch {}
  return ''
}

function storeClientToken(token, expiresInSec = 1800, expiresAtSec = 0) {
  if (!token) return ''
  cachedToken = token
  const nowMs = Date.now()
  if (expiresAtSec > 0) {
    cachedTokenExpiresAt = expiresAtSec * 1000
  } else {
    cachedTokenExpiresAt = nowMs + Math.max(60, Number(expiresInSec) || 1800) * 1000
  }
  return cachedToken
}

async function requestTokenViaHostAuth(clientId, origin) {
  const hostAuth = consumeHostAuthConfig()
  if (!hostAuth) return ''

  const targets = []
  const currentOrigin = getCurrentOrigin()
  if (hostAuth.path && hostAuth.path.startsWith('/') && currentOrigin) {
    targets.push({ url: hostAuth.path, sameOrigin: true })
  }
  if (hostAuth.endpoint && !targets.some((t) => t.url === hostAuth.endpoint)) {
    targets.push({ url: hostAuth.endpoint, sameOrigin: false })
  }

  for (const target of targets) {
    const { signal, cleanup } = createTimeoutController(10000, null)
    try {
      const fetchInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DSH-Plugin': 'dsh-plugin-scu-urp',
          'X-Client-Id': clientId,
          'X-SCU-Host-Secret': hostAuth.secret,
        },
        body: JSON.stringify({ clientId, origin }),
        signal,
      }
      if (target.sameOrigin) {
        fetchInit.credentials = 'same-origin'
      }
      const res = await window.fetch(target.url, fetchInit)
      if (res.ok) {
        const d = await safeReadJson(res, null)
        if (d?.success && d?.token) {
          return storeClientToken(d.token, d.expiresIn, d.expiresAt)
        }
      }
    } catch (e) {
      console.warn(`[SCU-URP] 经 DSH Host 受信代理 (${target.url}) 申请客户端绑定令牌失败:`, e?.message || e)
    } finally {
      cleanup()
    }
  }
  return ''
}

async function requestTokenViaTauriIpc(clientId, origin) {
  let timer = null
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('Tauri IPC 申请绑定令牌超时')
        err.name = 'TimeoutError'
        reject(err)
      }, 15000)
    })
    const d = await Promise.race([
      invokeTauri('issue_client_token', { clientId, origin }),
      timeoutPromise,
    ])
    if (d?.token) {
      return storeClientToken(d.token, d.expiresIn, d.expiresAt)
    }
  } catch (e) {
    console.warn('[SCU-URP] 经 Tauri IPC 申请客户端绑定令牌失败:', e?.message || e)
  } finally {
    if (timer) clearTimeout(timer)
  }
  return ''
}

function resolveDefaultTimeoutMs(url, method = 'GET') {
  const lower = String(url || '').toLowerCase()
  if (
    lower.includes('/api/health') ||
    lower.includes('/api/auth/qrcode/status') ||
    lower.includes('/api/grab/status')
  ) {
    return 5000
  }
  if (
    lower.includes('/api/calendar/adb/install') ||
    lower.includes('/api/calendar/adb/sync') ||
    lower.includes('/api/calendar/adb/connect') ||
    lower.includes('/api/calendar/adb/cleanup')
  ) {
    return 90000
  }
  if (
    lower.includes('/api/auth/login') ||
    lower.includes('/api/program/scheme') ||
    lower.includes('/api/exams/discipline-quiz/submit')
  ) {
    return 40000
  }
  return method === 'GET' || method === 'HEAD' ? 22000 : 25000
}

/**
 * 兼容旧版 WebView 的超时信号包装器（无 AbortSignal.timeout 时自动降级 AbortController + setTimeout）
 */
function createTimeoutController(timeoutMs, externalSignal) {
  if (externalSignal) {
    return { signal: externalSignal, cleanup: () => {} }
  }
  const ms = Number(timeoutMs)
  if (!Number.isFinite(ms) || ms <= 0) {
    return { signal: undefined, cleanup: () => {} }
  }
  if (typeof AbortController !== 'undefined') {
    const ctrl = new AbortController()
    const timer = setTimeout(() => {
      try {
        const err = new Error(`请求超时 (${Math.round(ms / 1000)}s)`)
        err.name = 'TimeoutError'
        ctrl.abort(err)
      } catch {
        ctrl.abort()
      }
    }, ms)
    return {
      signal: ctrl.signal,
      cleanup: () => clearTimeout(timer),
    }
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), cleanup: () => {} }
  }
  return { signal: undefined, cleanup: () => {} }
}

/**
 * 安全读取 JSON 响应体，避免 502/504 HTML 或空包引发裸 SyntaxError
 */
export async function safeReadJson(resp, fallback = {}) {
  if (!resp) return fallback
  try {
    if (typeof resp.text === 'function') {
      const text = await resp.text()
      if (!text || !text.trim()) return fallback
      return JSON.parse(text)
    }
    if (typeof resp.json === 'function') {
      return await resp.json()
    }
  } catch {
    const status = resp?.status
    if (status && status >= 400) {
      return {
        ...fallback,
        detail: `服务响应格式异常 (HTTP ${status})`,
      }
    }
  }
  return fallback
}

/**
 * 判定是否为本地桥接鉴权令牌失效（而非上游教务/微服会话过期）
 */
export function isLocalAuthTokenError(respOrStatus, data = null) {
  const status = typeof respOrStatus === 'number' ? respOrStatus : respOrStatus?.status
  if (status !== 401) return false
  const msg = String(data?.detail || data?.message || '')
  return /Missing or invalid|X-Auth-Token|Bearer token|Unauthorized:\s*缺少有效|Token|客户端绑定令牌/i.test(msg)
}

/**
 * 判定是否为仅登录了教务旧密码（legacy_urp）访问微服/电费接口触发的 401
 */
export function isSsoRequiredForWfwError(data = null) {
  const msg = String(data?.detail || data?.message || '')
  return /统一身份认证/.test(msg) && /无法查询|无法访问|请先|需先|尚未完成|需要/.test(msg)
}

async function requestTokenViaBootstrapGrant(clientId) {
  const grant = consumeBootstrapGrant()
  if (!grant) return ''
  const { signal, cleanup } = createTimeoutController(5000, null)
  try {
    const res = await window.fetch(`${getServiceUrl()}/api/auth/token/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': clientId,
      },
      body: JSON.stringify({ grant, clientId }),
      signal,
    })
    if (res.ok) {
      const d = await safeReadJson(res, null)
      if (d?.success && d?.token) {
        clearBootstrapGrant()
        return storeClientToken(d.token, d.expiresIn, d.expiresAt)
      }
    } else if (res.status === 403 || res.status === 400) {
      // 仅当后端明确判定引导码无效/过期时才销毁，连接失败或 5xx 保留供退避重试
      clearBootstrapGrant()
    }
  } catch (_) {}
  finally {
    cleanup()
  }
  return ''
}

async function runTokenAcquisition(forceRefresh) {
  const clientId = getClientId()
  const origin = getCurrentOrigin()
  if (!origin) {
    console.warn('[SCU-URP] 当前页面缺少受信任 Origin，拒绝申请绑定客户端令牌')
    return ''
  }

  if (isTauriRuntime()) {
    await initBackendConfig(forceRefresh)
    for (let attempt = 0; attempt < 2; attempt++) {
      const viaTauri = await requestTokenViaTauriIpc(clientId, origin)
      if (viaTauri) {
        // issue_client_token 内部可能触发后端自动避让端口，完成后同步刷新 SERVICE_URL
        await initBackendConfig(true)
        return viaTauri
      }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 300))
    }
    return ''
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    // 信道 1：DSH Host WebServer 受信代理端点（同时兼容桌面版 dsh-app:// 与 Web 版，且自动唤醒后端）
    const viaHostAuth = await requestTokenViaHostAuth(clientId, origin)
    if (viaHostAuth) return viaHostAuth

    // 信道 2：宿主预注入的一次性引导码兑换（网络失败保留，兑换成功/403 无效时销毁）
    const viaGrant = await requestTokenViaBootstrapGrant(clientId)
    if (viaGrant) return viaGrant

    if (attempt === 0) await new Promise((r) => setTimeout(r, 300))
  }
  return ''
}

/**
 * 仅通过受信宿主信道获取绑定到当前 (clientId, origin) 的短期客户端会话令牌 (`cli_*`)
 * 彻底移除无鉴权拉取本地通用主密钥的逻辑，防止其他本机进程窃取凭据；
 * 强制刷新与普通刷新均共享单飞锁，杜绝并发 401 惊群重复签发令牌。
 */
export async function getAuthToken(forceRefresh = false) {
  const now = Date.now()
  // 距离过期 > 60 秒时直接复用内存绑定令牌
  if (cachedToken && !forceRefresh && (cachedTokenExpiresAt === 0 || now < cachedTokenExpiresAt - 60000)) {
    return cachedToken
  }
  if (forceRefresh) {
    if (forcedTokenPromise) return forcedTokenPromise
    clearAuthTokenCache()
    forcedTokenPromise = runTokenAcquisition(true).finally(() => {
      forcedTokenPromise = null
    })
    return forcedTokenPromise
  }

  if (forcedTokenPromise) return forcedTokenPromise
  if (tokenPromise) return tokenPromise

  tokenPromise = runTokenAcquisition(false).finally(() => {
    tokenPromise = null
  })

  return tokenPromise
}

function isPlainJsonBody(body) {
  if (body == null || typeof body !== 'object') return false
  if (typeof FormData !== 'undefined' && body instanceof FormData) return false
  if (typeof Blob !== 'undefined' && body instanceof Blob) return false
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return false
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return false
  return true
}

export function formatApiError(data, fallback = '请求失败') {
  const detail = data?.detail
  if (typeof detail === 'string' && detail.trim()) return detail
  if (Array.isArray(detail) && detail.length > 0) {
    const msgs = detail
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          const loc = Array.isArray(item.loc) ? item.loc.slice(1).join('.') : ''
          const msg = item.msg || item.message || JSON.stringify(item)
          return loc ? `${loc}: ${msg}` : msg
        }
        return String(item)
      })
      .filter(Boolean)
    if (msgs.length > 0) return msgs.join('；')
  }
  if (detail && typeof detail === 'object') {
    return detail.message || detail.msg || JSON.stringify(detail)
  }
  if (typeof data?.message === 'string' && data.message.trim()) return data.message
  return fallback
}

export async function apiFetch(path, options = {}) {
  if (!path.startsWith('http') && isTauriRuntime() && !backendConfigInitialized) {
    await initBackendConfig().catch(() => null)
  }
  const resolveUrl = () => (path.startsWith('http') ? path : `${getServiceUrl()}${path}`)
  const url = resolveUrl()
  const method = (options.method || 'GET').toUpperCase()
  const isPublicEndpoint = url.includes('/api/health') || url.includes('/api/auth/token/exchange')

  // 对无自定义 AbortSignal 的幂等 GET 请求做并发去重，防止多视图/组件同时打重复 HTTP 请求
  const canDedupe = method === 'GET' && !options.signal && !options._noDedupe && !isPublicEndpoint
  if (canDedupe && inflightGetMap.has(url)) {
    const sharedResp = await inflightGetMap.get(url)
    return sharedResp.clone()
  }

  const doRequest = async () => {
    const { timeoutMs, _noDedupe, _retried, ...fetchOpts } = options
    const headers = new Headers(fetchOpts.headers || {})
    if (isPlainJsonBody(fetchOpts.body)) {
      fetchOpts.body = JSON.stringify(fetchOpts.body)
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json')
      }
    } else if (typeof fetchOpts.body === 'string' && !headers.has('Content-Type')) {
      const trimmed = fetchOpts.body.trim()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        headers.set('Content-Type', 'application/json')
      }
    }
    if (!isPublicEndpoint) {
      const clientId = getClientId()
      headers.set('X-Client-Id', clientId)
      const token = await getAuthToken()
      if (token) {
        headers.set('X-Auth-Token', token)
        headers.set('Authorization', `Bearer ${token}`)
      }
    }

    const effectiveTimeoutMs =
      timeoutMs !== undefined ? timeoutMs : resolveDefaultTimeoutMs(resolveUrl(), method)
    const isIdempotentMethod = method === 'GET' || method === 'HEAD'

    // timeoutMs 仅在实际向后端发起网络请求时开始计时，避免在 getAuthToken() 唤醒冷启动后端期间提前超时
    const execFetch = async () => {
      const { signal, cleanup } = createTimeoutController(effectiveTimeoutMs, fetchOpts.signal)
      try {
        return await window.fetch(resolveUrl(), { ...fetchOpts, headers, signal })
      } finally {
        cleanup()
      }
    }

    let resp
    try {
      resp = await execFetch()
    } catch (fetchErr) {
      const externallyAborted = Boolean(fetchOpts.signal?.aborted)
      const isTimeoutErr = fetchErr?.name === 'TimeoutError'
      // 仅对幂等 GET/HEAD 且确属连接级故障（非 TimeoutError）自动唤醒重签令牌重试一次，严禁重发非幂等 POST
      const isReconnectable =
        isIdempotentMethod &&
        !isPublicEndpoint &&
        !_retried &&
        !externallyAborted &&
        !isTimeoutErr &&
        (fetchErr?.name === 'TypeError' ||
          /fetch|network|refused|reset|failed/i.test(String(fetchErr?.message || '')))

      if (!isReconnectable) throw fetchErr

      // 本地后端掉线或重启中：清空本地令牌缓存，经由受信宿主信道自动唤醒后端并重签令牌后重试一次
      const freshToken = await getAuthToken(true)
      if (!freshToken) throw fetchErr
      headers.set('X-Client-Id', getClientId())
      headers.set('X-Auth-Token', freshToken)
      headers.set('Authorization', `Bearer ${freshToken}`)
      resp = await execFetch()
    }

    // 仅当后端明确判定本地客户端令牌失效/服务重启时自动重签并重试一次（绝不误重试上游业务 401，且尊重外部 abort）
    if (resp.status === 401 && !isPublicEndpoint && !_retried && !fetchOpts.signal?.aborted) {
      const bodyClone = await safeReadJson(resp.clone(), null)
      if (isLocalAuthTokenError(resp, bodyClone)) {
        const freshToken = await getAuthToken(true)
        if (freshToken) {
          headers.set('X-Client-Id', getClientId())
          headers.set('X-Auth-Token', freshToken)
          headers.set('Authorization', `Bearer ${freshToken}`)
          resp = await execFetch()
        }
      }
    }

    return resp
  }

  if (!canDedupe) {
    return doRequest()
  }

  const promise = doRequest().finally(() => {
    inflightGetMap.delete(url)
  })
  inflightGetMap.set(url, promise)
  const resp = await promise
  return resp.clone()
}

/**
 * 申请短时效一次性作用域票据（供 SSE / 支付收银台 / 下载等 URL 参数场景使用）
 * 安全加固：严禁在失败时回退返回长期会话令牌，避免令牌进入 URL
 */
export async function getAuthTicket(scope = 'download') {
  try {
    const resp = await apiFetch('/api/auth/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    })
    if (resp.ok) {
      const data = await safeReadJson(resp, null)
      const ticket = data?.ticket
      if (ticket) return ticket
    }
  } catch {}
  return ''
}

export async function apiJson(path, options = {}) {
  const resp = await apiFetch(path, options)
  const data = await safeReadJson(resp, {})
  if (!resp.ok) {
    const err = new Error(formatApiError(data, `HTTP ${resp.status}`))
    err.status = resp.status
    err.data = data
    throw err
  }
  return data
}

function parseFilenameFromDisposition(disposition, fallbackFilename) {
  if (!disposition) return fallbackFilename
  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''))
    } catch {}
  }
  const plainMatch = disposition.match(/filename\s*=\s*"?([^";]+)"?/i)
  if (plainMatch?.[1]) {
    return plainMatch[1].trim()
  }
  return fallbackFilename
}

/**
 * 通过带鉴权的 fetch 下载文件 Blob（支持 GET 与 POST JSON body）
 * 不向 document.body 追加节点，严格符合 DSH 客户端规范
 */
export async function downloadWithAuth(path, fallbackFilename, fetchOptions = {}) {
  const options = { ...fetchOptions }
  const headers = new Headers(options.headers || {})

  if (isPlainJsonBody(options.body)) {
    options.body = JSON.stringify(options.body)
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }
  } else if (typeof options.body === 'string' && !headers.has('Content-Type')) {
    const trimmed = options.body.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      headers.set('Content-Type', 'application/json')
    }
  }

  options.headers = headers

  const resp = await apiFetch(path, options)
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}))
    throw new Error(formatApiError(data, `导出失败 (${resp.status})`))
  }
  const blob = await resp.blob()
  const disposition = resp.headers.get('Content-Disposition') || ''
  const filename = parseFilenameFromDisposition(disposition, fallbackFilename)
  const blobUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = blobUrl
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000)
}

/**
 * 本地 SWR 缓存管理（L1 内存 Map + L2 localStorage 双级缓存，消除重复 JSON.parse）
 */
const _MEM_CACHE = new Map()
let _cacheEpoch = 0
const ACTIVE_USER_KEY = 'scu_active_user_v1'
const TODO_STORAGE_KEY = 'scu_course_todos'
const STUDY_PLAN_DISMISSED_KEY = 'scu_study_plan_dismissed_v1'
const _pendingCacheWrites = new Map()
let _idleFlushScheduled = false

function evictOldestCacheEntries(count = 2) {
  try {
    const entries = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith('scu_cache_')) continue
      let ts = 0
      try {
        const parsed = JSON.parse(localStorage.getItem(k) || '{}')
        ts = Number(parsed?.timestamp) || 0
      } catch {}
      entries.push({ key: k, ts })
    }
    entries.sort((a, b) => a.ts - b.ts)
    entries.slice(0, count).forEach((item) => {
      try {
        localStorage.removeItem(item.key)
      } catch {}
      const shortKey = item.key.slice('scu_cache_'.length)
      _MEM_CACHE.delete(shortKey)
      _pendingCacheWrites.delete(shortKey)
    })
  } catch {}
}

function flushPendingCacheWrites() {
  _idleFlushScheduled = false
  if (_pendingCacheWrites.size === 0) return
  const batch = Array.from(_pendingCacheWrites.entries())
  _pendingCacheWrites.clear()
  for (const [key, entry] of batch) {
    const storageKey = `scu_cache_${key}`
    let serialized = ''
    try {
      serialized = JSON.stringify(entry)
    } catch {
      continue
    }
    try {
      localStorage.setItem(storageKey, serialized)
    } catch (err) {
      if (err?.name === 'QuotaExceededError' || /quota/i.test(String(err?.message || ''))) {
        evictOldestCacheEntries(3)
        try {
          localStorage.setItem(storageKey, serialized)
        } catch {}
      }
    }
  }
}

function scheduleCacheWrite(key, entry) {
  _pendingCacheWrites.set(key, entry)
  if (_idleFlushScheduled) return
  _idleFlushScheduled = true
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => flushPendingCacheWrites(), { timeout: 600 })
  } else {
    setTimeout(flushPendingCacheWrites, 0)
  }
}

export const SCU_CACHE = {
  getEpoch() {
    return _cacheEpoch
  },
  get(key) {
    if (_MEM_CACHE.has(key)) {
      return _MEM_CACHE.get(key)
    }
    const storageKey = `scu_cache_${key}`
    try {
      const raw = localStorage.getItem(storageKey)
      if (!raw) return null
      const parsed = JSON.parse(raw)
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        parsed.data === undefined ||
        typeof parsed.timestamp !== 'number' ||
        !Number.isFinite(parsed.timestamp)
      ) {
        try {
          localStorage.removeItem(storageKey)
        } catch {}
        return null
      }
      _MEM_CACHE.set(key, parsed)
      return parsed
    } catch {
      try {
        localStorage.removeItem(storageKey)
      } catch {}
      return null
    }
  },
  set(key, data, expectedEpoch = null) {
    if (expectedEpoch !== null && expectedEpoch !== _cacheEpoch) {
      return null
    }
    const entry = {
      data,
      timestamp: Date.now(),
      updatedAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    }
    _MEM_CACHE.set(key, entry)
    scheduleCacheWrite(key, entry)
    return entry
  },
  remove(key) {
    _MEM_CACHE.delete(key)
    _pendingCacheWrites.delete(key)
    try {
      localStorage.removeItem(`scu_cache_${key}`)
    } catch {}
  },
  clearAll() {
    _cacheEpoch += 1
    _MEM_CACHE.clear()
    _pendingCacheWrites.clear()
    try {
      const keysToRemove = []
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && k.startsWith('scu_cache_')) keysToRemove.push(k)
      }
      keysToRemove.forEach((k) => localStorage.removeItem(k))
    } catch {}
  },
  isFresh(cached, ttlMs) {
    return Boolean(cached?.data && cached?.timestamp && Date.now() - cached.timestamp < ttlMs)
  },
}

/**
 * 随堂待办持久化存储（Array 严格守卫 + localStorage 配额异常解耦，不阻断服务端同步）
 */
export const SCU_TODO_STORE = {
  async load() {
    try {
      const resp = await apiFetch('/api/todos')
      if (resp.ok) {
        const d = await safeReadJson(resp, {})
        const todos = Array.isArray(d?.todos) ? d.todos : []
        try {
          localStorage.setItem(TODO_STORAGE_KEY, JSON.stringify(todos))
        } catch {}
        return todos
      }
    } catch {}
    try {
      const local = localStorage.getItem(TODO_STORAGE_KEY)
      const parsed = local ? JSON.parse(local) : []
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  },
  async save(todos) {
    const safeList = Array.isArray(todos) ? todos : []
    try {
      localStorage.setItem(TODO_STORAGE_KEY, JSON.stringify(safeList))
    } catch {}
    const resp = await apiFetch('/api/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ todos: safeList }),
    })
    if (!resp.ok) {
      const d = await safeReadJson(resp, {})
      throw new Error(formatApiError(d, '保存随堂待办失败'))
    }
    return true
  },
}

/**
 * 自定义课表/排课覆盖存储（L1 内存缓存 + 不可变浅拷贝返回，彻底避免 React 跳过重渲染）
 */
let _customScheduleMem = null

function cloneCustomSchedule(src) {
  const safeOverrides =
    src && src.overrides && typeof src.overrides === 'object' && !Array.isArray(src.overrides)
      ? { ...src.overrides }
      : {}
  const safeCustomCourses = Array.isArray(src?.customCourses)
    ? [...src.customCourses]
    : []
  return { overrides: safeOverrides, customCourses: safeCustomCourses }
}

export const SCU_CUSTOM_SCHEDULE_STORE = {
  KEY: 'scu_custom_schedule_v2',
  load() {
    if (_customScheduleMem) return cloneCustomSchedule(_customScheduleMem)
    try {
      const raw = localStorage.getItem(this.KEY)
      if (!raw) {
        _customScheduleMem = { overrides: {}, customCourses: [] }
        return cloneCustomSchedule(_customScheduleMem)
      }
      const parsed = JSON.parse(raw)
      _customScheduleMem = cloneCustomSchedule(parsed)
      return cloneCustomSchedule(_customScheduleMem)
    } catch {
      _customScheduleMem = { overrides: {}, customCourses: [] }
      return cloneCustomSchedule(_customScheduleMem)
    }
  },
  save(data) {
    const next = cloneCustomSchedule(data)
    _customScheduleMem = next
    const serialized = JSON.stringify(next)
    try {
      localStorage.setItem(this.KEY, serialized)
    } catch (err) {
      if (err?.name === 'QuotaExceededError' || /quota/i.test(String(err?.message || ''))) {
        evictOldestCacheEntries(5)
        try {
          localStorage.setItem(this.KEY, serialized)
        } catch {}
      }
    }
    return cloneCustomSchedule(next)
  },
  clear() {
    _customScheduleMem = { overrides: {}, customCourses: [] }
    try {
      localStorage.removeItem(this.KEY)
    } catch {}
  },
}

export function getActiveStoredUser() {
  try {
    return String(localStorage.getItem(ACTIVE_USER_KEY) || '').trim()
  } catch {
    return ''
  }
}

export function setActiveStoredUser(username) {
  const clean = String(username || '').trim()
  try {
    if (clean) localStorage.setItem(ACTIVE_USER_KEY, clean)
    else localStorage.removeItem(ACTIVE_USER_KEY)
  } catch {}
}

/**
 * 退出登录或切换学号时全量清扫本地隐私、在途 GET 去重表与缓存，防止跨账号数据串号
 */
export function clearAllUserLocalState() {
  inflightGetMap.clear()
  SCU_CACHE.clearAll()
  SCU_CUSTOM_SCHEDULE_STORE.clear()
  setActiveStoredUser('')
  try {
    localStorage.removeItem(TODO_STORAGE_KEY)
    localStorage.removeItem(STUDY_PLAN_DISMISSED_KEY)
  } catch {}
}

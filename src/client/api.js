export const SERVICE_URL = 'http://127.0.0.1:48080'

let cachedToken = ''
let tokenPromise = null
const inflightGetMap = new Map()

export async function getAuthToken(forceRefresh = false) {
  if (cachedToken && !forceRefresh) return cachedToken
  if (tokenPromise && !forceRefresh) return tokenPromise

  tokenPromise = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await window.fetch(`${SERVICE_URL}/api/auth/token`)
        if (res.ok) {
          const d = await res.json()
          if (d?.token) {
            cachedToken = d.token
            return cachedToken
          }
        } else if (res.status === 403) {
          console.warn('[SCU-URP] 获取鉴权令牌被拒绝 (403)，Origin:', window?.location?.origin)
          break
        }
      } catch (_) {}
      if (attempt === 0) await new Promise((r) => setTimeout(r, 250))
    }
    return ''
  })().finally(() => {
    tokenPromise = null
  })

  return tokenPromise
}

export async function apiFetch(path, options = {}) {
  const url = path.startsWith('http') ? path : `${SERVICE_URL}${path}`
  const method = (options.method || 'GET').toUpperCase()
  const isTokenEndpoint = url.includes('/api/auth/token') || url.includes('/api/health')

  // 对无自定义 AbortSignal 的幂等 GET 请求做并发去重，防止多视图/组件同时打重复 HTTP 请求
  const canDedupe = method === 'GET' && !options.signal && !options._noDedupe && !isTokenEndpoint
  if (canDedupe && inflightGetMap.has(url)) {
    const sharedResp = await inflightGetMap.get(url)
    return sharedResp.clone()
  }

  const doRequest = async () => {
    const headers = new Headers(options.headers || {})
    if (!isTokenEndpoint) {
      const token = await getAuthToken()
      if (token) {
        headers.set('X-Auth-Token', token)
        headers.set('Authorization', `Bearer ${token}`)
      }
    }

    let resp = await window.fetch(url, { ...options, headers })

    // 如果本地服务重启导致密钥轮换，自动重新拉取一次 token 并重试
    if (resp.status === 401 && !isTokenEndpoint && !options._retried) {
      const bodyClone = await resp.clone().json().catch(() => null)
      if (bodyClone?.detail?.includes('Token') || bodyClone?.detail?.includes('Unauthorized')) {
        const freshToken = await getAuthToken(true)
        if (freshToken) {
          headers.set('X-Auth-Token', freshToken)
          headers.set('Authorization', `Bearer ${freshToken}`)
          resp = await window.fetch(url, { ...options, headers, _retried: true })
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
 * 申请短时效作用域票据（供 SSE / 支付收银台 / 下载等 URL 参数场景使用）
 * 若后端尚未启用票据接口或请求失败，自动安全回退到主 Token
 */
export async function getAuthTicket(scope = 'download') {
  try {
    const resp = await apiFetch('/api/auth/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    })
    if (resp.ok) {
      const data = await resp.json().catch(() => null)
      const ticket = data?.ticket || data?.token
      if (ticket) return ticket
    }
  } catch {}
  return getAuthToken()
}

export async function apiJson(path, options = {}) {
  const resp = await apiFetch(path, options)
  const data = await resp.json().catch(() => ({}))
  if (!resp.ok) {
    const err = new Error(data?.detail || data?.message || `HTTP ${resp.status}`)
    err.status = resp.status
    err.data = data
    throw err
  }
  return data
}

function isPlainJsonBody(body) {
  if (body == null || typeof body !== 'object') return false
  if (typeof FormData !== 'undefined' && body instanceof FormData) return false
  if (typeof Blob !== 'undefined' && body instanceof Blob) return false
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return false
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return false
  return true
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
    throw new Error(data?.detail || data?.message || `导出失败 (${resp.status})`)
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

export const SCU_CACHE = {
  get(key) {
    if (_MEM_CACHE.has(key)) {
      return _MEM_CACHE.get(key)
    }
    try {
      const raw = localStorage.getItem(`scu_cache_${key}`)
      const parsed = raw ? JSON.parse(raw) : null
      _MEM_CACHE.set(key, parsed)
      return parsed
    } catch {
      return null
    }
  },
  set(key, data) {
    const entry = {
      data,
      timestamp: Date.now(),
      updatedAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    }
    _MEM_CACHE.set(key, entry)
    try {
      localStorage.setItem(`scu_cache_${key}`, JSON.stringify(entry))
    } catch {}
    return entry
  },
  clearAll() {
    _MEM_CACHE.clear()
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
 * 随堂待办持久化存储
 */
export const SCU_TODO_STORE = {
  async load() {
    try {
      const resp = await apiFetch('/api/todos')
      if (resp.ok) {
        const d = await resp.json()
        const todos = d.todos || []
        localStorage.setItem('scu_course_todos', JSON.stringify(todos))
        return todos
      }
    } catch {}
    try {
      const local = localStorage.getItem('scu_course_todos')
      return local ? JSON.parse(local) : []
    } catch {
      return []
    }
  },
  async save(todos) {
    try {
      localStorage.setItem('scu_course_todos', JSON.stringify(todos))
      await apiFetch('/api/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ todos }),
      })
    } catch {}
  },
}

/**
 * 自定义课表/排课覆盖存储（带 L1 内存缓存，零重复 JSON.parse）
 */
let _customScheduleMem = null

export const SCU_CUSTOM_SCHEDULE_STORE = {
  KEY: 'scu_custom_schedule_v2',
  load() {
    if (_customScheduleMem) return _customScheduleMem
    try {
      const raw = localStorage.getItem(this.KEY)
      if (!raw) {
        _customScheduleMem = { overrides: {}, customCourses: [] }
        return _customScheduleMem
      }
      const parsed = JSON.parse(raw)
      _customScheduleMem = {
        overrides: parsed.overrides || {},
        customCourses: Array.isArray(parsed.customCourses) ? parsed.customCourses : [],
      }
      return _customScheduleMem
    } catch {
      return { overrides: {}, customCourses: [] }
    }
  },
  save(data) {
    _customScheduleMem = data
    try {
      localStorage.setItem(this.KEY, JSON.stringify(data))
    } catch {}
  },
}

export const SERVICE_URL = 'http://127.0.0.1:48080'

let cachedToken = ''
let tokenPromise = null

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
  const isTokenEndpoint = url.includes('/api/auth/token') || url.includes('/api/health')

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

/**
 * 通过带鉴权的 fetch 下载文件 Blob，避免 window.open 直接打开受保护链接触发 401
 */
export async function downloadWithAuth(path, fallbackFilename) {
  const resp = await apiFetch(path)
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}))
    throw new Error(data?.detail || `导出失败 (${resp.status})`)
  }
  const blob = await resp.blob()
  const disposition = resp.headers.get('Content-Disposition') || ''
  const match = disposition.match(/filename="?([^"]+)"?/)
  const filename = match ? match[1] : fallbackFilename
  const blobUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = blobUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000)
}

/**
 * 本地 SWR 缓存管理
 */
export const SCU_CACHE = {
  get(key) {
    try {
      const raw = localStorage.getItem(`scu_cache_${key}`)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  },
  set(key, data) {
    try {
      localStorage.setItem(
        `scu_cache_${key}`,
        JSON.stringify({
          data,
          timestamp: Date.now(),
          updatedAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
        })
      )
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
 * 自定义课表/排课覆盖存储
 */
export const SCU_CUSTOM_SCHEDULE_STORE = {
  KEY: 'scu_custom_schedule_v2',
  load() {
    try {
      const raw = localStorage.getItem(this.KEY)
      if (!raw) return { overrides: {}, customCourses: [] }
      const parsed = JSON.parse(raw)
      return {
        overrides: parsed.overrides || {},
        customCourses: Array.isArray(parsed.customCourses) ? parsed.customCourses : [],
      }
    } catch {
      return { overrides: {}, customCourses: [] }
    }
  },
  save(data) {
    try {
      localStorage.setItem(this.KEY, JSON.stringify(data))
    } catch {}
  },
}

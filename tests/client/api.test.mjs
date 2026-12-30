import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
assert.ok(bundleDir, '请通过 `npm run test:client` 运行前端自动化测试')

function createMemoryStorage() {
  const map = new Map()
  return {
    get length() {
      return map.size
    },
    key(idx) {
      return Array.from(map.keys())[idx] ?? null
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      map.set(String(k), String(v))
    },
    removeItem(k) {
      map.delete(String(k))
    },
    clear() {
      map.clear()
    },
  }
}

let testCounter = 0
async function loadFreshApiModule({ fetchImpl, hostAuth = null, bootstrapGrant = '' } = {}) {
  testCounter += 1
  const localStorage = createMemoryStorage()
  const sessionStorage = createMemoryStorage()
  const win = {
    location: { origin: 'http://127.0.0.1:5173' },
    fetch: fetchImpl || (async () => new Response('{}', { status: 200 })),
    localStorage,
    sessionStorage,
    crypto: globalThis.crypto,
  }
  if (bootstrapGrant) {
    win.__SCU_URP_BOOTSTRAP_GRANT__ = bootstrapGrant
  }
  globalThis.window = win
  globalThis.localStorage = localStorage
  globalThis.sessionStorage = sessionStorage
  if (hostAuth) {
    globalThis.__SCU_URP_HOST_AUTH__ = { ...hostAuth }
  } else {
    delete globalThis.__SCU_URP_HOST_AUTH__
  }

  const modUrl = `${pathToFileURL(path.join(bundleDir, 'api.mjs')).href}?v=${testCounter}`
  const api = await import(modUrl)
  return { api, win, localStorage, sessionStorage }
}

test('getAuthToken 单飞刷新锁：并发强制刷新合并为 1 次且不清空刚写入的缓存', async () => {
  let hostCalls = 0
  const { api } = await loadFreshApiModule({
    hostAuth: { path: '/api/scu-urp/client-token', secret: 'host_sec_123' },
    fetchImpl: async (url) => {
      if (String(url).includes('/api/scu-urp/client-token')) {
        hostCalls += 1
        await new Promise((r) => setTimeout(r, 35))
        return new Response(
          JSON.stringify({ success: true, token: `cli_token_${hostCalls}`, expiresIn: 1800 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 200 })
    },
  })

  // 并发 5 次普通申请应合并为 1 次
  const normalTokens = await Promise.all(Array.from({ length: 5 }, () => api.getAuthToken(false)))
  assert.equal(hostCalls, 1)
  assert.ok(normalTokens.every((t) => t === 'cli_token_1'))

  // 并发 5 次强制刷新也应合并为 1 次，且不清空新写入的内存缓存
  const forcedTokens = await Promise.all(Array.from({ length: 5 }, () => api.getAuthToken(true)))
  assert.equal(hostCalls, 2)
  assert.ok(forcedTokens.every((t) => t === 'cli_token_2'))

  // 紧接着的普通读取应命中缓存（不再发请求）
  const cachedAfter = await api.getAuthToken(false)
  assert.equal(cachedAfter, 'cli_token_2')
  assert.equal(hostCalls, 2)
})

test('getAuthToken 单飞刷新锁在异常/失败时可靠释放，后续调用可正常恢复', async () => {
  let attempt = 0
  const { api } = await loadFreshApiModule({
    hostAuth: { path: '/api/scu-urp/client-token', secret: 'host_sec_recover' },
    fetchImpl: async () => {
      attempt += 1
      // 前 2 次（首轮内建 2 次尝试）抛网络异常，第 3 次成功
      if (attempt <= 2) {
        throw new TypeError('network down')
      }
      return new Response(
        JSON.stringify({ success: true, token: 'cli_recovered_ok', expiresIn: 1800 }),
        { status: 200 }
      )
    },
  })

  const first = await api.getAuthToken(true)
  assert.equal(first, '')

  // 单飞锁必须已释放，第二次调用可正常恢复拿到新令牌
  const second = await api.getAuthToken(true)
  assert.equal(second, 'cli_recovered_ok')
})

test('apiFetch 严格禁止非幂等 POST 网络故障重发，而幂等 GET 允许断线唤醒重试一次', async () => {
  let postCount = 0
  let getCount = 0
  let tokenIssueCount = 0

  const { api } = await loadFreshApiModule({
    hostAuth: { path: '/api/scu-urp/client-token', secret: 'host_sec_post' },
    fetchImpl: async (url, init) => {
      const u = String(url)
      if (u.includes('/api/scu-urp/client-token')) {
        tokenIssueCount += 1
        return new Response(
          JSON.stringify({ success: true, token: `cli_tok_${tokenIssueCount}`, expiresIn: 1800 }),
          { status: 200 }
        )
      }
      if (u.includes('/api/electricity/recharge')) {
        postCount += 1
        throw new TypeError('Failed to fetch: connection reset')
      }
      if (u.includes('/api/schedule')) {
        getCount += 1
        if (getCount === 1) {
          throw new TypeError('Failed to fetch: connection refused')
        }
        return new Response(JSON.stringify({ courses: [{ name: '量子力学' }] }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    },
  })

  // 非幂等 POST 遭遇网络断连必须立刻抛错，严禁重试（postCount === 1）
  await assert.rejects(
    () => api.apiFetch('/api/electricity/recharge', { method: 'POST', body: { type: 1, amount: 20 } }),
    /Failed to fetch/
  )
  assert.equal(postCount, 1)

  // 幂等 GET 遭遇连接错误自动重签令牌并重试一次成功
  const resp = await api.apiFetch('/api/schedule')
  assert.equal(resp.status, 200)
  const data = await api.safeReadJson(resp, {})
  assert.equal(data.courses[0].name, '量子力学')
  assert.equal(getCount, 2)
  assert.ok(tokenIssueCount >= 2)
})

test('apiFetch 分级超时（TimeoutError）不触发重发，且能正确中止慢请求', async () => {
  let calls = 0
  const { api } = await loadFreshApiModule({
    hostAuth: { path: '/api/scu-urp/client-token', secret: 'host_sec_to' },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/api/scu-urp/client-token')) {
        return new Response(JSON.stringify({ success: true, token: 'cli_to_1', expiresIn: 1800 }), { status: 200 })
      }
      calls += 1
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal.reason || Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
        })
      })
    },
  })

  await assert.rejects(
    () => api.apiFetch('/api/schedule', { timeoutMs: 40 }),
    (err) => err?.name === 'TimeoutError' || /超时/.test(String(err?.message || ''))
  )
  assert.equal(calls, 1, '超时请求绝不应再次盲目重发')
})

test('apiFetch 仅对本地令牌 401 自动重签重试，绝不误重试上游业务 401', async () => {
  let localCalls = 0
  let bizCalls = 0
  let tokenSeq = 0

  const { api } = await loadFreshApiModule({
    hostAuth: { path: '/api/scu-urp/client-token', secret: 'host_sec_401' },
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.includes('/api/scu-urp/client-token')) {
        tokenSeq += 1
        return new Response(JSON.stringify({ success: true, token: `cli_401_${tokenSeq}`, expiresIn: 1800 }), {
          status: 200,
        })
      }
      if (u.includes('/api/grades')) {
        localCalls += 1
        if (localCalls === 1) {
          return new Response(JSON.stringify({ detail: 'Missing or invalid X-Auth-Token' }), { status: 401 })
        }
        return new Response(JSON.stringify({ grades: [] }), { status: 200 })
      }
      if (u.includes('/api/exams')) {
        bizCalls += 1
        return new Response(JSON.stringify({ detail: '尚未配置账号凭据，请先完成统一认证' }), { status: 401 })
      }
      return new Response('{}', { status: 200 })
    },
  })

  const r1 = await api.apiFetch('/api/grades')
  assert.equal(r1.status, 200)
  assert.equal(localCalls, 2)

  const r2 = await api.apiFetch('/api/exams')
  assert.equal(r2.status, 401)
  assert.equal(bizCalls, 1, '上游业务 401 不应触发本地重签重试')
})

test('safeReadJson 容错处理 HTML 502/空响应/非法 JSON 及冷启动 authenticated:false 重握手路径', async () => {
  const { api } = await loadFreshApiModule({
    bootstrapGrant: 'gnt_cold_start_grant_123456',
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.includes('/api/auth/token/exchange')) {
        return new Response(JSON.stringify({ success: true, token: 'cli_from_grant', expiresIn: 1800 }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({ authenticated: true }), { status: 200 })
    },
  })

  assert.deepEqual(await api.safeReadJson(null, { ok: false }), { ok: false })
  assert.deepEqual(await api.safeReadJson(new Response('', { status: 200 }), { empty: true }), { empty: true })

  const html502 = new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 })
  const parsed502 = await api.safeReadJson(html502, { fallback: 1 })
  assert.equal(parsed502.fallback, 1)
  assert.match(parsed502.detail, /HTTP 502/)

  // 验证一次性 bootstrap grant 被安全隐藏（从 window 删除）并可在冷启动退避重握手中兑换为绑定令牌
  assert.equal(api.hasHostAuthChannel(), true)
  const tok = await api.getAuthToken(false)
  assert.equal(tok, 'cli_from_grant')
  assert.equal(globalThis.window.__SCU_URP_BOOTSTRAP_GRANT__, undefined)
})

test('canRestartBackend / restartBackend 支持 DSH Host 代理信道与 Tauri IPC 并清空旧令牌缓存', async () => {
  // 1. DSH Host 代理信道
  const captured = []
  const { api: dshApi } = await loadFreshApiModule({
    hostAuth: {
      path: '/api/scu-urp/client-token',
      endpoint: 'http://127.0.0.1:3080/api/scu-urp/client-token',
      restartPath: '/api/scu-urp/restart-backend',
      restartEndpoint: 'http://127.0.0.1:3080/api/scu-urp/restart-backend',
      secret: 'host_sec_restart_123',
    },
    fetchImpl: async (url, init) => {
      captured.push({ url: String(url), headers: init?.headers || {}, body: init?.body || '' })
      if (String(url).includes('/api/scu-urp/client-token')) {
        return new Response(JSON.stringify({ success: true, token: `cli_tok_${captured.length}`, expiresIn: 1800 }), {
          status: 200,
        })
      }
      if (String(url).includes('/api/scu-urp/restart-backend')) {
        return new Response(JSON.stringify({ success: true, previousPid: 111, pid: 222 }), {
          status: 200,
        })
      }
      return new Response('{}', { status: 200 })
    },
  })

  assert.equal(dshApi.canRestartBackend(), true)
  const tokBefore = await dshApi.getAuthToken(false)
  assert.equal(tokBefore, 'cli_tok_1')

  const resDsh = await dshApi.restartBackend()
  assert.equal(resDsh.success, true)
  assert.equal(resDsh.pid, 222)
  const restartReq = captured.find((c) => c.url.includes('/api/scu-urp/restart-backend'))
  assert.ok(restartReq)
  assert.equal(restartReq.headers['X-SCU-Host-Secret'], 'host_sec_restart_123')
  assert.equal(restartReq.headers['X-DSH-Plugin'], 'dsh-plugin-scu-urp')

  // 重启后旧 cli_* 缓存应被清空，重新申请会再次命中 client-token 接口
  const tokAfter = await dshApi.getAuthToken(false)
  assert.equal(tokAfter, 'cli_tok_3')

  // 2. Tauri IPC 模式
  const { api: tauriApi, win: tauriWin } = await loadFreshApiModule({})
  const tauriCalls = []
  tauriWin.__TAURI_INTERNALS__ = {
    async invoke(cmd) {
      tauriCalls.push(cmd)
      if (cmd === 'restart_backend') {
        return { success: true, serviceUrl: 'http://127.0.0.1:48081', pid: 333, codeStale: false }
      }
      if (cmd === 'get_backend_config') {
        return { serviceUrl: 'http://127.0.0.1:48081', mode: 'tauri' }
      }
      return null
    },
  }
  assert.equal(tauriApi.canRestartBackend(), true)
  const resTauri = await tauriApi.restartBackend()
  assert.equal(resTauri.success, true)
  assert.equal(resTauri.pid, 333)
  assert.deepEqual(tauriCalls, ['restart_backend', 'get_backend_config'])
})

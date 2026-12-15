"""
DeepSeek Harness v0.3.0-rc.2 兼容性仿真回归测试：
1. 验证 index.js 注册 ctx.webServer exact 路由时声明 auth='anonymous'
2. 验证 webserver/index-inject 注入 __SCU_URP_HOST_AUTH__.path 与 endpoint
3. 仿真 v0.3.0 Electron forwardWebRequest（剥离 Origin 头、走同源相对路径 /api/scu-urp/client-token）
4. 仿真 v0.3.0 Web 同源请求与跨源/伪造 Secret 拦截（403）
5. 验证前端 src/client/api.js 在 DSH 桌面端优先请求相对路径并在失败时回退绝对 endpoint
"""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestDshV03Compat(unittest.TestCase):
    def test_host_token_proxy_v03_desktop_and_web_simulation(self):
        with tempfile.TemporaryDirectory(prefix="scu_dsh_v03_") as td:
            tmp = Path(td)
            server_dir = tmp / "server"
            server_dir.mkdir(parents=True, exist_ok=True)
            (server_dir / ".auth_secret").write_text("test_master_secret_for_dsh_v03", encoding="utf-8")
            shutil.copy2(REPO_ROOT / "index.js", tmp / "index.js")

            probe_js = r"""
import assert from 'node:assert/strict';
import http from 'node:http';
import { apply } from './index.js';

const backendRequests = [];
const mockBackend = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    backendRequests.push({
      url: req.url,
      masterToken: req.headers['x-auth-token'],
      body: body ? JSON.parse(body) : null,
    });
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'scu-urp-bridge', version: '2.2.0' }));
      return;
    }
    if (req.url === '/api/auth/client-token') {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        token: `cli_for_${parsed.clientId}`,
        expiresIn: 1800,
        expiresAt: 1899999999,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise((resolve) => mockBackend.listen(0, '127.0.0.1', resolve));
const port = mockBackend.address().port;

let registeredRoute = null;
const injectListeners = [];
const ctx = {
  effect(fn) {
    const cleanup = fn();
    return typeof cleanup === 'function' ? cleanup : () => {};
  },
  inject(_deps, cb) { cb(ctx); },
  on(eventName, fn) {
    if (eventName === 'webserver/index-inject') injectListeners.push(fn);
    return () => {};
  },
  webServer: {
    getOrigin() { return 'http://127.0.0.1:3080'; },
    register(route) {
      registeredRoute = route;
      return () => {};
    },
  },
  tools: { register() { return () => {}; } },
};

apply(ctx, { autoStartServer: false, serviceUrl: `http://127.0.0.1:${port}` });

// 1. 断言注册路由满足 DSH v0.3.0 webServer 契约
assert.ok(registeredRoute, 'webServer.register 必须被调用');
assert.equal(registeredRoute.kind, 'exact');
assert.equal(registeredRoute.path, '/api/scu-urp/client-token');
assert.equal(registeredRoute.auth, 'anonymous');

// 2. 断言 webserver/index-inject 注入 path + endpoint + secret
const injectTable = [];
for (const fn of injectListeners) fn(injectTable);
const authGlobal = injectTable.find((row) => row.name === '__SCU_URP_HOST_AUTH__');
assert.ok(authGlobal, '应注入 __SCU_URP_HOST_AUTH__');
assert.equal(authGlobal.value.path, '/api/scu-urp/client-token');
assert.equal(authGlobal.value.endpoint, 'http://127.0.0.1:3080/api/scu-urp/client-token');
assert.ok(authGlobal.value.secret && authGlobal.value.secret.length === 64);

const invokeRoute = async (method, headers, bodyObj) => {
  let statusCode = 0;
  let respHeaders = {};
  let respBody = '';
  const req = {
    method,
    headers,
    body: bodyObj,
  };
  const res = {
    writeHead(s, h) { statusCode = s; respHeaders = h || {}; },
    end(txt) { respBody = txt || ''; },
  };
  await registeredRoute.handler(req, res);
  return {
    status: statusCode,
    headers: respHeaders,
    json: respBody ? JSON.parse(respBody) : null,
  };
};

// 3. 仿真 v0.3.0 Electron forwardWebRequest（Origin 被剥离，仅 body.origin 携带 dsh-app://app）
const v03DesktopOk = await invokeRoute(
  'POST',
  {
    'content-type': 'application/json',
    'x-dsh-plugin': 'dsh-plugin-scu-urp',
    'x-client-id': 'dsh_cli_v03_desktop',
    'x-scu-host-secret': authGlobal.value.secret,
  },
  { clientId: 'dsh_cli_v03_desktop', origin: 'dsh-app://app' },
);
assert.equal(v03DesktopOk.status, 200);
assert.equal(v03DesktopOk.json.token, 'cli_for_dsh_cli_v03_desktop');

// 4. 伪造非法 body.origin（即使没有 Origin 头）必须 403
const v03BadBodyOrigin = await invokeRoute(
  'POST',
  {
    'content-type': 'application/json',
    'x-dsh-plugin': 'dsh-plugin-scu-urp',
    'x-client-id': 'dsh_cli_evil',
    'x-scu-host-secret': authGlobal.value.secret,
  },
  { clientId: 'dsh_cli_evil', origin: 'https://evil.example' },
);
assert.equal(v03BadBodyOrigin.status, 403);

// 5. 错误/缺失 X-SCU-Host-Secret 必须 403
const badSecret = await invokeRoute(
  'POST',
  {
    'content-type': 'application/json',
    'x-dsh-plugin': 'dsh-plugin-scu-urp',
    'x-client-id': 'dsh_cli_v03_desktop',
    'x-scu-host-secret': 'wrong_secret',
  },
  { clientId: 'dsh_cli_v03_desktop', origin: 'dsh-app://app' },
);
assert.equal(badSecret.status, 403);

// 6. Web 同源 OPTIONS 预检与 POST
const webOpt = await invokeRoute('OPTIONS', { origin: 'http://127.0.0.1:3080' });
assert.equal(webOpt.status, 204);
assert.equal(webOpt.headers['Access-Control-Allow-Origin'], 'http://127.0.0.1:3080');

const webPost = await invokeRoute(
  'POST',
  {
    origin: 'http://127.0.0.1:3080',
    'content-type': 'application/json',
    'x-dsh-plugin': 'dsh-plugin-scu-urp',
    'x-client-id': 'dsh_cli_v03_web',
    'x-scu-host-secret': authGlobal.value.secret,
  },
  { clientId: 'dsh_cli_v03_web', origin: 'http://127.0.0.1:3080' },
);
assert.equal(webPost.status, 200);
assert.equal(webPost.json.token, 'cli_for_dsh_cli_v03_web');

// 7. 跨站恶意 Origin 拦截
const evilOpt = await invokeRoute('OPTIONS', { origin: 'https://evil.example' });
assert.equal(evilOpt.status, 403);
const evilPost = await invokeRoute(
  'POST',
  {
    origin: 'https://evil.example',
    'x-dsh-plugin': 'dsh-plugin-scu-urp',
    'x-scu-host-secret': authGlobal.value.secret,
  },
  { clientId: 'dsh_cli_evil', origin: 'https://evil.example' },
);
assert.equal(evilPost.status, 403);

mockBackend.close();
console.log(JSON.stringify({ ok: true, backendCallCount: backendRequests.length }));
"""
            run = subprocess.run(
                ["node", "--input-type=module", "-e", probe_js],
                cwd=str(tmp),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(run.returncode, 0, msg=f"stdout={run.stdout}\nstderr={run.stderr}")
            res = json.loads(run.stdout.strip())
            self.assertTrue(res["ok"])

    def test_client_api_prefers_relative_path_and_falls_back_to_endpoint(self):
        """验证 src/client/api.js 在 DSH 桌面端优先请求同源相对路径，失败时兼容回退绝对 endpoint"""
        api_uri = (REPO_ROOT / "src" / "client" / "api.js").as_uri()
        probe_js = f"""
import assert from 'node:assert/strict';

const calledUrls = [];
globalThis.window = {{
  location: {{ origin: 'dsh-app://app' }},
  sessionStorage: {{
    _m: new Map(),
    getItem(k) {{ return this._m.get(k) || null; }},
    setItem(k, v) {{ this._m.set(k, v); }},
  }},
  async fetch(url, opts) {{
    calledUrls.push({{ url, credentials: opts?.credentials }});
    if (url === '/api/scu-urp/client-token' && calledUrls.length === 1) {{
      return {{
        ok: true,
        async json() {{
          return {{ success: true, token: 'cli_same_origin_ok', expiresIn: 1800, expiresAt: 1899999999 }};
        }},
      }};
    }}
    if (url === '/api/scu-urp/client-token') {{
      return {{ ok: false, status: 404, async json() {{ return {{}}; }} }};
    }}
    return {{
      ok: true,
      async json() {{
        return {{ success: true, token: 'cli_fallback_endpoint_ok', expiresIn: 1800, expiresAt: 1899999999 }};
      }},
    }};
  }},
}};

globalThis.__SCU_URP_HOST_AUTH__ = {{
  path: '/api/scu-urp/client-token',
  endpoint: 'http://127.0.0.1:3080/api/scu-urp/client-token',
  secret: 'sec_123456',
}};

const mod = await import({json.dumps(api_uri)});
const tok1 = await mod.getAuthToken(true);
assert.equal(tok1, 'cli_same_origin_ok');
assert.equal(calledUrls[0].url, '/api/scu-urp/client-token');
assert.equal(calledUrls[0].credentials, 'same-origin');

// 验证同源路径不可用时自动回退到绝对 endpoint
mod.clearAuthTokenCache();
const tok2 = await mod.getAuthToken(true);
assert.equal(tok2, 'cli_fallback_endpoint_ok');
assert.equal(calledUrls[1].url, '/api/scu-urp/client-token');
assert.equal(calledUrls[2].url, 'http://127.0.0.1:3080/api/scu-urp/client-token');

console.log('CLIENT_API_V03_OK');
"""
        run = subprocess.run(
            ["node", "--input-type=module", "-e", probe_js],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(run.returncode, 0, msg=f"stdout={run.stdout}\nstderr={run.stderr}")
        self.assertIn("CLIENT_API_V03_OK", run.stdout)


if __name__ == "__main__":
    unittest.main()

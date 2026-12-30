"""
前后端优雅重启与生命周期自愈专项回归测试 (test_lifecycle_reload.py)

覆盖范围（全离线、绝不调用真实 os._exit 杀掉测试进程）：
1. code_fingerprint：12 位确定性指纹、修改 .py 后 codeStale 变 True、忽略 test_*.py
2. /api/health 返回 codeFingerprint / diskCodeFingerprint / codeStale / parentPid
3. state.request_graceful_shutdown() 正确置位 shutdown_event 并设置 uvicorn server should_exit = True
4. _start_parent_watchdog：假父进程退出后 1.5s 内触发 request_graceful_shutdown("parent_exited")
5. DSH index.js 仿真（Node 子进程）：
   - webserver/index-inject 注入 restartPath / restartEndpoint 且保留原有 path / endpoint / secret
   - /api/scu-urp/restart-backend 缺少 secret 返回 403
   - 命中 hostMode === 'tauri' 返回 409
   - 合法请求停旧拉新并返回 200
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

SERVER_DIR = Path(__file__).resolve().parent
REPO_ROOT = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import app as app_module
import code_fingerprint
import state


class TestLifecycleReload(unittest.TestCase):
    def tearDown(self):
        state.register_uvicorn_server(None)
        state.shutdown_event.clear()
        code_fingerprint.reset_fingerprint_cache_for_test()

    def test_01_code_fingerprint_deterministic_stale_and_ignores_tests(self):
        with tempfile.TemporaryDirectory(prefix="scu_fp_") as td:
            root = Path(td)
            (root / "routers").mkdir(parents=True, exist_ok=True)
            (root / "main.py").write_text("VALUE = 1\n", encoding="utf-8")
            (root / "routers" / "r1.py").write_text("ROUTE = 'a'\n", encoding="utf-8")
            (root / "test_ignore.py").write_text("TEST = 1\n", encoding="utf-8")

            code_fingerprint.reset_fingerprint_cache_for_test()
            fp1 = code_fingerprint.compute_server_code_fingerprint(server_dir=root, use_cache=False)
            self.assertEqual(len(fp1), 12)
            self.assertRegex(fp1, r"^[0-9a-f]{12}$")

            # 修改 test_*.py 不应改变指纹
            (root / "test_ignore.py").write_text("TEST = 9999\n", encoding="utf-8")
            fp_after_test_edit = code_fingerprint.compute_server_code_fingerprint(server_dir=root, use_cache=False)
            self.assertEqual(fp1, fp_after_test_edit)

            # 初始状态 codeStale 应为 False
            status_clean = code_fingerprint.get_code_fingerprint_status(
                ttl_sec=0,
                startup_fp=fp1,
                server_dir=root,
            )
            self.assertFalse(status_clean["codeStale"])
            self.assertEqual(status_clean["codeFingerprint"], fp1)
            self.assertEqual(status_clean["diskCodeFingerprint"], fp1)

            # 修改业务 .py 文件后 codeStale 应变为 True
            (root / "main.py").write_text("VALUE = 22222\n", encoding="utf-8")
            status_stale = code_fingerprint.get_code_fingerprint_status(
                ttl_sec=0,
                startup_fp=fp1,
                server_dir=root,
            )
            self.assertTrue(status_stale["codeStale"])
            self.assertNotEqual(status_stale["diskCodeFingerprint"], fp1)

    def test_02_health_endpoint_exposes_code_fingerprint_and_parent_pid(self):
        client = TestClient(app_module.app)
        with mock.patch.dict(os.environ, {"SCU_PARENT_PID": "99999999"}):
            resp = client.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data.get("service"), "scu-urp-bridge")
        self.assertIn("codeFingerprint", data)
        self.assertIn("diskCodeFingerprint", data)
        self.assertIn("codeStale", data)
        self.assertIn("parentPid", data)
        self.assertEqual(len(data["codeFingerprint"]), 12)
        self.assertEqual(data["parentPid"], 99999999)

    def test_03_request_graceful_shutdown_sets_event_and_uvicorn_should_exit(self):
        class DummyServer:
            def __init__(self):
                self.should_exit = False

        dummy = DummyServer()
        state.shutdown_event.clear()
        state.register_uvicorn_server(dummy)

        ok = state.request_graceful_shutdown("unit_test")
        self.assertTrue(ok)
        self.assertTrue(state.shutdown_event.is_set())
        self.assertTrue(dummy.should_exit)

    def test_04_parent_watchdog_detects_parent_exit_without_os_exit(self):
        triggered = threading.Event()
        reasons = []

        def fake_graceful(reason=""):
            reasons.append(reason)
            triggered.set()
            return True

        fake_parent = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.25)"])
        try:
            with mock.patch.object(state, "request_graceful_shutdown", side_effect=fake_graceful), \
                 mock.patch.object(app_module, "_schedule_exit_watchdog"):
                t = app_module._start_parent_watchdog(fake_parent.pid)
                self.assertTrue(triggered.wait(timeout=2.5), "父进程退出后看门狗应在 2.5s 内触发优雅关闭")
                t.join(timeout=1.0)
            self.assertEqual(reasons, ["parent_exited"])
        finally:
            if fake_parent.poll() is None:
                fake_parent.kill()
                fake_parent.wait(timeout=2.0)

    def test_05_dsh_index_restart_route_and_index_inject_simulation(self):
        with tempfile.TemporaryDirectory(prefix="scu_dsh_restart_") as td:
            tmp = Path(td)
            server_dir = tmp / "server"
            server_dir.mkdir(parents=True, exist_ok=True)
            (server_dir / ".auth_secret").write_text("test_master_secret_for_restart", encoding="utf-8")
            (server_dir / "app.py").write_text("# dummy\n", encoding="utf-8")
            shutil.copy2(REPO_ROOT / "index.js", tmp / "index.js")

            probe_js = r"""
import assert from 'node:assert/strict';
import http from 'node:http';
import { apply } from './index.js';

let currentHostMode = 'tauri';
let shutdownCalls = 0;

const mockBackend = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'scu-urp-bridge',
      version: '2.0.5',
      pid: 12345,
      hostMode: currentHostMode,
      codeFingerprint: 'abcdef123456',
      codeStale: false,
    }));
    return;
  }
  if (req.url === '/api/system/shutdown' && req.method === 'POST') {
    shutdownCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }
  if (req.url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ authenticated: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => mockBackend.listen(0, '127.0.0.1', resolve));
const port = mockBackend.address().port;

const routes = new Map();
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
      routes.set(route.path, route);
      return () => {};
    },
  },
  tools: { register() { return () => {}; } },
};

apply(ctx, { autoStartServer: false, serviceUrl: `http://127.0.0.1:${port}` });

const tokenRoute = routes.get('/api/scu-urp/client-token');
const restartRoute = routes.get('/api/scu-urp/restart-backend');
assert.ok(tokenRoute, '应注册 client-token 路由');
assert.ok(restartRoute, '应注册 restart-backend 路由');
assert.equal(restartRoute.auth, 'anonymous');

const injectTable = [];
for (const fn of injectListeners) fn(injectTable);
const authGlobal = injectTable.find((row) => row.name === '__SCU_URP_HOST_AUTH__');
assert.ok(authGlobal);
assert.equal(authGlobal.value.path, '/api/scu-urp/client-token');
assert.equal(authGlobal.value.endpoint, 'http://127.0.0.1:3080/api/scu-urp/client-token');
assert.equal(authGlobal.value.restartPath, '/api/scu-urp/restart-backend');
assert.equal(authGlobal.value.restartEndpoint, 'http://127.0.0.1:3080/api/scu-urp/restart-backend');
const secret = authGlobal.value.secret;
assert.equal(secret.length, 64);

const invokeRoute = async (route, headers, bodyObj) => {
  let statusCode = 0;
  let respBody = '';
  await route.handler(
    { method: 'POST', headers, body: bodyObj },
    {
      writeHead(s) { statusCode = s; },
      end(txt) { respBody = txt || ''; },
    },
  );
  return { statusCode, data: respBody ? JSON.parse(respBody) : null };
};

// 1. 缺少 secret 返回 403
const r403 = await invokeRoute(restartRoute, {
  'x-dsh-plugin': 'dsh-plugin-scu-urp',
  'origin': 'http://127.0.0.1:3080',
}, { clientId: 'test_cli_1', origin: 'http://127.0.0.1:3080' });
assert.equal(r403.statusCode, 403);

// 2. 命中 hostMode === 'tauri' 返回 409 且不调用 shutdown
const r409 = await invokeRoute(restartRoute, {
  'x-dsh-plugin': 'dsh-plugin-scu-urp',
  'x-scu-host-secret': secret,
  'origin': 'http://127.0.0.1:3080',
}, { clientId: 'test_cli_1', origin: 'http://127.0.0.1:3080' });
assert.equal(r409.statusCode, 409);
assert.equal(r409.data.success, false);
assert.equal(shutdownCalls, 0);

// 3. 合法请求在非 Tauri 且模拟旧后端重启时返回 200（前两次探活模拟旧后端退出，第三次恢复就绪，避免真实拉起子进程）
import crypto from 'node:crypto';
import fs from 'node:fs';
const dummyFp = crypto.createHash('sha256').update('app.py\0').update(fs.readFileSync('./server/app.py')).digest('hex').slice(0, 12);
mockBackend.close();
let healthProbeSeq = 0;
const mockBackend3 = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    healthProbeSeq += 1;
    // 第 1 次：restartManagedBackend 初始探测（在线）
    // 第 2 次：stopBackendGracefully 探测（已下线，触发返回 true）
    // 第 3+ 次：ensureBackendRunning 探测（已恢复就绪且指纹一致，避免真实 spawn）
    if (healthProbeSeq === 2) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'scu-urp-bridge',
      version: '2.0.5',
      pid: 67890,
      hostMode: 'dsh',
      codeFingerprint: dummyFp,
      codeStale: false,
    }));
    return;
  }
  if (req.url === '/api/system/shutdown' && req.method === 'POST') {
    shutdownCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }
  if (req.url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ authenticated: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => mockBackend3.listen(0, '127.0.0.1', resolve));
const port3 = mockBackend3.address().port;
const routes3 = new Map();
const injects3 = [];
const ctx3 = {
  effect(fn) { const c = fn(); return typeof c === 'function' ? c : () => {}; },
  inject(_d, cb) { cb(ctx3); },
  on(ev, fn) { if (ev === 'webserver/index-inject') injects3.push(fn); return () => {}; },
  webServer: {
    getOrigin() { return 'http://127.0.0.1:3080'; },
    register(r) { routes3.set(r.path, r); return () => {}; },
  },
  tools: { register() { return () => {}; } },
};
apply(ctx3, { autoStartServer: false, serviceUrl: `http://127.0.0.1:${port3}` });
const t3 = [];
for (const fn of injects3) fn(t3);
const sec3 = t3.find((row) => row.name === '__SCU_URP_HOST_AUTH__').value.secret;
const r200 = await invokeRoute(routes3.get('/api/scu-urp/restart-backend'), {
  'x-dsh-plugin': 'dsh-plugin-scu-urp',
  'x-scu-host-secret': sec3,
  'origin': 'http://127.0.0.1:3080',
}, { clientId: 'test_cli_2', origin: 'http://127.0.0.1:3080' });
assert.equal(r200.statusCode, 200);
assert.equal(r200.data.success, true);
assert.equal(r200.data.pid, 67890);
assert.equal(shutdownCalls, 1);
mockBackend3.close();
console.log('OK');
"""
            probe_path = tmp / "probe.mjs"
            probe_path.write_text(probe_js, encoding="utf-8")
            proc = subprocess.run(
                ["node", str(probe_path)],
                cwd=str(tmp),
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"Node 仿真测试失败:\nSTDOUT: {proc.stdout}\nSTDERR: {proc.stderr}",
            )
            self.assertIn("OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()

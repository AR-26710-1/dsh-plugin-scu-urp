"""
全栈可靠性 100 倍提升专项回归测试套件 (test_reliability_100x.py)

覆盖范围（全离线、零真实外网请求、临时目录完全隔离）：
1. 凭据指纹错误熔断器：错密下并发多次 ensure_authenticated / ensure_electricity_authenticated 仅调用 1 次底层登录即熔断
2. URP GET/POST 锁号检测与 _locked_until_mono 冷却熔断 + 纯 Python SM3 标准向量校验 ("abc")
   + _auth_epoch Single-Flight + SSO 透明续期回调锁外调用无死锁
3. ApiCache.get_or_fetch 上游异常时并发 Follower 共享同一异常，绝不接力重试
4. serialize_cookiejar 跨子域同名 JSESSIONID 无 CookieConflictError，且 clone_session_with_cookies 独立隔离
5. course_grabber 定时待命期 cancel_scheduled() 零 TypeError、快速 stop -> start 世代隔离、
   _safe_put_sse 满队列滑窗不抛 QueueFull、SEATS_FULL 重置 consecutive_failures、_load_tasks 单条脏数据隔离
6. storage_utils.write_bytes_atomic 模拟瞬时 PermissionError 微退避重试成功；
   crypto_store 模拟 .cred_master.secret 瞬时 PermissionError 绝不覆写原密钥
7. android_calendar_sync._run_adb 模拟子进程超时且孙进程持有管道句柄时硬超时脱困不死锁 + 批量预查重脚本精确边界
8. sse 票据 TTL 内同路径幂等重连而 download/pay 保持首次即焚；动态 SCU_PORT 下 electricity/recharge 返回真实端口 gatewayUrl；
   index.js scu_export_exam_calendar 正确携带 Content-Type: application/json 返回 200
"""
import asyncio
import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import requests
from fastapi.testclient import TestClient

SERVER_DIR = Path(__file__).resolve().parent
REPO_ROOT = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import android_calendar_sync as acs
import app as app_module
import auth_hub as auth_hub_mod
import auth_security
import course_grabber as cg_mod
import state
import storage_utils
from crypto_store import CredentialStore
from urp_client import SCUUrpClient


class _DummyResp:
    def __init__(self, json_data=None, text="", content=b"", status_code=200, url="http://zhjw.scu.edu.cn/ok", headers=None):
        self._json = json_data
        self.text = text or (json.dumps(json_data, ensure_ascii=False) if json_data is not None else "")
        self.content = content or self.text.encode("utf-8")
        self.status_code = status_code
        self.url = url
        self.headers = headers or {"Content-Type": "text/html; charset=utf-8"}

    def json(self):
        if self._json is None:
            return json.loads(self.text)
        return self._json

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class TestReliability100x(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="scu_rel100x_")
        self.tmp_path = Path(self._tmpdir.name)
        self._orig_cred_store = state.cred_store
        self.cred_store = CredentialStore(
            file_path=self.tmp_path / ".credentials.json",
            master_key_path=self.tmp_path / ".cred_master.secret",
        )
        state.set_cred_store(self.cred_store)
        state.reset_credential_breaker()
        state.client.is_logged_in = False
        state.ele_client.is_logged_in = False
        state.api_cache.invalidate()

    def tearDown(self):
        state.reset_credential_breaker()
        state.set_cred_store(self._orig_cred_store)
        state.api_cache.invalidate()
        self._tmpdir.cleanup()

    # ---------- 1. 凭据指纹错误熔断器 ----------
    def test_01_credential_breaker_stops_concurrent_lockout_storm(self):
        self.cred_store.save_credentials(
            username="2024141400099",
            password="WrongPassword!123",
            remember=True,
            auth_type="unified_sso",
        )
        login_calls = 0
        lock = threading.Lock()

        def fake_login(u, p):
            nonlocal login_calls
            time.sleep(0.05)
            with lock:
                login_calls += 1
            raise auth_hub_mod.AuthInvalidCredentialsError(
                "学号或统一身份认证密码错误 (1/5)",
                failed_count=1,
                max_attempts=5,
            )

        with mock.patch.object(state.auth_hub, "login_by_password", side_effect=fake_login):
            def hit_urp():
                try:
                    state.ensure_authenticated(force_refresh=True)
                except Exception as exc:
                    return getattr(exc, "status_code", 0)
                return 200

            def hit_ele():
                try:
                    state.ensure_electricity_authenticated(force_refresh=True)
                except Exception as exc:
                    return getattr(exc, "status_code", 0)
                return 200

            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                futs = [pool.submit(hit_urp) for _ in range(3)] + [pool.submit(hit_ele) for _ in range(3)]
                codes = [f.result() for f in futs]

        self.assertEqual(login_calls, 1, f"凭据熔断器失效：错误密码被连续提交了 {login_calls} 次")
        self.assertTrue(all(c == 401 for c in codes), f"期望全部快速 401，实际: {codes}")

    # ---------- 2. URP 锁号冷却熔断 + 纯 Python SM3 标准向量 + _auth_epoch + SSO 锁外回调 ----------
    def test_02_urp_lock_detection_sm3_vector_singleflight_and_sso_callback(self):
        # 2a. 纯 Python SM3 标准测试向量 ("abc")
        import urp_client as urp_mod
        expected_sm3 = "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0"
        self.assertEqual(urp_mod._sm3_pure_python(b"abc"), expected_sm3)
        self.assertEqual(SCUUrpClient._sm3_hex("abc"), expected_sm3)

        # 2b. GET /login 命中账号已被锁定与 remainingTime 后进入冷却熔断，二次 login() 零网络请求
        urp = SCUUrpClient(username="2024141400088", password="dummy_password")
        locked_html = (
            '<html><body>'
            '<div class="alert alert-danger"><button class="close">×</button>账号已被锁定！</div>'
            '<input type="hidden" id="remainingTime" value="120" />'
            '</body></html>'
        )
        get_count = {"n": 0}

        def fake_get(url, **kwargs):
            get_count["n"] += 1
            return _DummyResp(text=locked_html, url="http://zhjw.scu.edu.cn/login")

        def fail_post(*args, **kwargs):
            raise AssertionError("GET /login 检测到锁号后严禁继续 POST 登录")

        with mock.patch.object(urp.session, "get", side_effect=fake_get), \
             mock.patch.object(urp.session, "post", side_effect=fail_post):
            ok1, msg1 = urp.login(max_retries=5)
            ok2, msg2 = urp.login(max_retries=5)

        self.assertFalse(ok1)
        self.assertFalse(ok2)
        self.assertIn("锁定", msg1)
        self.assertIn("锁定", msg2)
        self.assertEqual(get_count["n"], 1, "锁号冷却期内的二次 login() 不应发起任何网络请求")

        # 2c. _auth_epoch Single-Flight：并发掉线仅执行一次 _login_unlocked
        urp_sf = SCUUrpClient(username="202400001", password="pwd")
        urp_sf.is_logged_in = True
        relogin_calls = {"n": 0}
        rl_lock = threading.Lock()
        first_hit = {"n": 0}

        def fake_req(method, url, **kwargs):
            with rl_lock:
                first_hit["n"] += 1
                is_old = first_hit["n"] <= 4
            if is_old:
                return _DummyResp(status_code=302, url="http://zhjw.scu.edu.cn/login", text="redirect")
            return _DummyResp(status_code=200, url=url, json_data={"ok": True}, headers={"Content-Type": "application/json"})

        def fake_login_unlocked(max_retries=5):
            time.sleep(0.08)
            with rl_lock:
                relogin_calls["n"] += 1
            urp_sf.is_logged_in = True
            urp_sf._auth_epoch += 1
            return True, "登录成功"

        with mock.patch.object(urp_sf.session, "request", side_effect=fake_req), \
             mock.patch.object(urp_sf, "_login_unlocked", side_effect=fake_login_unlocked):
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                resps = [f.result() for f in [pool.submit(urp_sf.request, "GET", "/student/test") for _ in range(4)]]

        self.assertEqual(len(resps), 4)
        self.assertEqual(relogin_calls["n"], 1, f"_auth_epoch Single-Flight 失效，重登了 {relogin_calls['n']} 次")

        # 2d. SSO 透明续期回调必须在未持有 _session_lock 时调用（防 AB-BA 死锁）
        urp_sso = SCUUrpClient()
        urp_sso.update_session(requests.Session(), username="202400002", student_name="SSO测试")
        self.assertEqual(urp_sso.password, "")
        cb_state = {"called": False, "lock_free": False}
        req_count = {"n": 0}

        def fake_sso_cb():
            cb_state["called"] = True
            # 若调用线程已持有 RLock，其它线程将无法 acquire(blocking=False)
            probe_done = threading.Event()
            acquired = {"ok": False}

            def probe():
                got = urp_sso._session_lock.acquire(blocking=False)
                acquired["ok"] = got
                if got:
                    urp_sso._session_lock.release()
                probe_done.set()

            t = threading.Thread(target=probe)
            t.start()
            probe_done.wait(timeout=2.0)
            cb_state["lock_free"] = acquired["ok"]
            urp_sso.is_logged_in = True
            return True

        def fake_sso_req(method, url, **kwargs):
            req_count["n"] += 1
            if req_count["n"] == 1:
                return _DummyResp(status_code=302, url="http://zhjw.scu.edu.cn/login", text="redirect")
            return _DummyResp(status_code=200, url=url, json_data={"ok": True}, headers={"Content-Type": "application/json"})

        urp_sso.sso_reauth_callback = fake_sso_cb
        with mock.patch.object(urp_sso.session, "request", side_effect=fake_sso_req):
            r_ok = urp_sso.request("GET", "/student/profile")
        self.assertEqual(r_ok.status_code, 200)
        self.assertTrue(cb_state["called"])
        self.assertTrue(cb_state["lock_free"], "sso_reauth_callback 被持锁调用，存在 AB-BA 死锁风险！")

    # ---------- 3. ApiCache.get_or_fetch 异常共享不接力重试 ----------
    def test_03_api_cache_singleflight_shares_error_without_retry_storm(self):
        cache = state.ApiCache()
        call_count = {"n": 0}
        lock = threading.Lock()

        def failing_fetcher():
            time.sleep(0.08)
            with lock:
                call_count["n"] += 1
            raise RuntimeError("upstream_timeout_boom")

        def run_one():
            try:
                cache.get_or_fetch("slow_key", 60.0, failing_fetcher)
            except RuntimeError as e:
                return str(e)
            return "NO_ERROR"

        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            errors = [f.result() for f in [pool.submit(run_one) for _ in range(5)]]

        self.assertEqual(call_count["n"], 1, f"ApiCache Single-Flight 异常接力雪崩，调用了 {call_count['n']} 次")
        self.assertTrue(all(e == "upstream_timeout_boom" for e in errors))

    # ---------- 4. serialize_cookiejar 跨子域同名冲突 & clone_session_with_cookies ----------
    def test_04_cookiejar_conflict_safe_and_session_clone_isolated(self):
        src = requests.Session()
        src.cookies.set("JSESSIONID", "id_val_1", domain="id.scu.edu.cn", path="/")
        src.cookies.set("JSESSIONID", "pay_val_2", domain="payapp.scu.edu.cn", path="/")
        src.headers["Origin"] = "https://id.scu.edu.cn"

        # 跨子域同名 Cookie 绝不抛 CookieConflictError，且升级为保留元数据的 list
        serialized = auth_hub_mod.serialize_cookiejar(src.cookies)
        self.assertIsInstance(serialized, list)
        self.assertEqual(len(serialized), 2)

        # 反序列化完整还原双域同名 Cookie
        restored = requests.Session()
        auth_hub_mod.deserialize_cookiejar(restored.cookies, serialized)
        vals = {(c.domain, c.value) for c in restored.cookies if c.name == "JSESSIONID"}
        self.assertEqual(vals, {("id.scu.edu.cn", "id_val_1"), ("payapp.scu.edu.cn", "pay_val_2")})

        # 无冲突 Cookie 保持向后兼容 dict 格式
        simple = requests.Session()
        simple.cookies.set("ELE_SID", "abc", domain="payapp.scu.edu.cn", path="/")
        self.assertEqual(auth_hub_mod.serialize_cookiejar(simple.cookies), {"ELE_SID": "abc"})

        # clone_session_with_cookies 完全隔离 Session、Cookie 与 Headers
        c1 = auth_hub_mod.clone_session_with_cookies(src, headers={"Referer": "https://payapp.scu.edu.cn/"})
        c2 = auth_hub_mod.clone_session_with_cookies(src, headers={"Referer": "https://wfw.scu.edu.cn/"})
        self.assertIsNot(c1, c2)
        self.assertIsNot(c1.cookies, c2.cookies)
        self.assertNotIn("Origin", c1.headers)
        c1.cookies.clear()
        self.assertEqual(len(list(c2.cookies)), 2)
        c1.close()
        c2.close()
        src.close()

    # ---------- 5. course_grabber 定时取消 / 世代隔离 / SSE 滑窗 / SEATS_FULL 清零 / 脏任务隔离 ----------
    def test_05_course_grabber_resilience(self):
        # 5a. _load_tasks 单条损坏隔离（保留合法任务）
        tasks_file = self.tmp_path / "grab_tasks.json"
        tasks_file.write_text(json.dumps([
            {
                "course": {
                    "course_id": "202052030",
                    "seq_no": "01",
                    "name": "量子力学",
                    "seats_free": 3,
                    "capacity": 60,
                },
                "status": "WAITING",
            },
            {
                "course": None,
                "status": "INVALID_BROKEN_ENUM",
            },
            "not_even_a_dict",
        ], ensure_ascii=False), encoding="utf-8")
        gm = cg_mod.CourseGrabberManager(str(self.tmp_path))
        self.assertEqual(len(gm.tasks), 1)
        self.assertEqual(gm.tasks[0].course.course_id, "202052030")

        # 5b. _safe_put_sse 满队列滑窗丢最旧保留最新，绝不抛 QueueFull
        async def run_sse_overflow():
            q = asyncio.Queue(maxsize=3)
            for i in range(6):
                cg_mod._safe_put_sse(q, {"id": i, "message": f"m{i}"})
            items = []
            while not q.empty():
                items.append(q.get_nowait()["id"])
            return items

        self.assertEqual(asyncio.run(run_sse_overflow()), [3, 4, 5])

        # 5c. 定时待命期点击 cancel_scheduled() 零 TypeError 且干净退出
        class _FakeClient:
            def __init__(self):
                self.session = requests.Session()
                self.username = "202400001"
                self.is_logged_in = True

            def verify_session_alive(self):
                return True

            def keep_alive(self):
                return True

        fake_client = _FakeClient()
        try:
            future_dt = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(time.time() + 120))
            ok_sch, msg_sch, _ = gm.set_scheduled_time(future_dt, fake_client)
            self.assertTrue(ok_sch, msg_sch)
            time.sleep(0.08)
            ok_c, _ = gm.cancel_scheduled()
            self.assertTrue(ok_c)
            if gm._worker_thread:
                gm._worker_thread.join(timeout=2.0)
                self.assertFalse(gm._worker_thread.is_alive())
            self.assertFalse(gm.is_running)
            self.assertFalse(gm.is_scheduled_waiting)
            error_logs = [l for l in gm.get_logs() if l["level"] == "ERROR"]
            self.assertEqual(error_logs, [], f"cancel_scheduled 触发了异常日志: {error_logs}")

            # 5d. 快速 stop -> start 世代隔离：旧线程 stop_event 始终保持置位
            gm.config.sleep_time = 0.05
            gm.config.sleep_jitter = 0.0
            with mock.patch.object(gm, "search_courses", return_value=[]):
                ok1, _ = gm.start_engine(fake_client)
                self.assertTrue(ok1)
                old_stop_ev = gm._active_stop_event
                old_gen = gm._run_gen
                gm.stop_engine()
                ok2, _ = gm.start_engine(fake_client)
                self.assertTrue(ok2)
                new_stop_ev = gm._active_stop_event
                new_gen = gm._run_gen
                self.assertGreater(new_gen, old_gen)
                self.assertIsNot(old_stop_ev, new_stop_ev)
                self.assertTrue(old_stop_ev.is_set(), "旧运行代次的 stop_event 必须保持置位！")
                self.assertFalse(new_stop_ev.is_set())
                gm.stop_engine()
                if gm._worker_thread:
                    gm._worker_thread.join(timeout=2.0)

            # 5e. SEATS_FULL 会清零 consecutive_failures，避免长时蹲守误熔断
            gm2 = cg_mod.CourseGrabberManager(str(self.tmp_path / "g2"))
            gm2.config.sleep_time = 0.01
            gm2.config.sleep_jitter = 0.0
            gm2.config.max_failures = 2
            c_item = cg_mod.CourseItem(
                course_id="301001010", seq_no="01", name="热力学", seats_free=1, capacity=30,
                plan_id="2026-2027-1-1",
            )
            gm2.add_task(c_item)
            outcomes = iter([
                cg_mod.GrabAttemptResult(False, "验证码错误", cg_mod.GrabOutcomeKind.RETRYABLE, "CAPTCHA_OR_TOKEN"),
                cg_mod.GrabAttemptResult(False, "课余量不足", cg_mod.GrabOutcomeKind.SEATS_FULL, "SEATS_FULL"),
                cg_mod.GrabAttemptResult(False, "验证码错误", cg_mod.GrabOutcomeKind.RETRYABLE, "CAPTCHA_OR_TOKEN"),
                cg_mod.GrabAttemptResult(False, "课余量不足", cg_mod.GrabOutcomeKind.SEATS_FULL, "SEATS_FULL"),
            ])

            def fake_attempt(**kw):
                try:
                    return next(outcomes)
                except StopIteration:
                    gm2._active_stop_event.set()
                    return cg_mod.GrabAttemptResult(False, "课余量不足", cg_mod.GrabOutcomeKind.SEATS_FULL, "SEATS_FULL")

            with mock.patch.object(gm2, "search_courses", return_value=[c_item]), \
                 mock.patch.object(gm2, "extract_select_context", return_value={"token": "a" * 32, "fajhh": "1", "sj": "1_0", "referer": ""}), \
                 mock.patch.object(gm2, "attempt_single_grab", side_effect=fake_attempt), \
                 mock.patch("course_grabber.time.sleep", return_value=None):
                gm2.start_engine(fake_client)
                gm2._worker_thread.join(timeout=3.0)

            self.assertNotEqual(gm2.get_task(c_item.kc_id).status, cg_mod.GrabStatus.FAILED)
        finally:
            fake_client.session.close()

    # ---------- 6. storage_utils 微退避 + crypto_store 主密钥防覆写保护 ----------
    def test_06_windows_replace_backoff_and_master_key_preservation(self):
        target = self.tmp_path / "atomic_test.json"
        replace_calls = {"n": 0}
        real_replace = os.replace

        def flaky_replace(src, dst):
            replace_calls["n"] += 1
            if replace_calls["n"] <= 2:
                err = PermissionError(5, "Access is denied")
                raise err
            return real_replace(src, dst)

        with mock.patch("storage_utils.os.replace", side_effect=flaky_replace), \
             mock.patch("storage_utils.time.sleep", return_value=None):
            ok = storage_utils.write_bytes_atomic(target, b'{"ok":true}')

        self.assertTrue(ok)
        self.assertEqual(replace_calls["n"], 3)
        self.assertEqual(target.read_bytes(), b'{"ok":true}')

        # 主密钥文件已存在但瞬时 PermissionError 拒绝读取 -> 严禁生成新密钥覆写破坏！
        cred_file = self.tmp_path / "preserve.credentials.json"
        master_file = self.tmp_path / "preserve.cred_master.secret"
        store1 = CredentialStore(file_path=cred_file, master_key_path=master_file)
        self.assertTrue(store1.save_credentials("20240001", "KeepSecret!", True))
        original_master_bytes = master_file.read_bytes()

        store2 = CredentialStore(file_path=cred_file, master_key_path=master_file)
        real_read_bytes = Path.read_bytes

        def deny_master_read(self_path):
            if Path(self_path) == master_file:
                raise PermissionError(5, "Sharing violation")
            return real_read_bytes(self_path)

        with mock.patch.object(Path, "read_bytes", deny_master_read), \
             mock.patch("storage_utils.time.sleep", return_value=None):
            with self.assertRaises(RuntimeError) as ctx:
                _ = store2.fernet
            self.assertIn("已保护原密钥不被覆写", str(ctx.exception))

        self.assertEqual(master_file.read_bytes(), original_master_bytes, "瞬时读取锁失败时严禁覆写销毁原主密钥！")

    # ---------- 7. _run_adb 硬超时脱困 + 批量预查重脚本精确边界 ----------
    def test_07_adb_timeout_escape_and_batch_dedup_script(self):
        # 模拟孙进程持有 stdout 管道句柄导致 communicate 第二阶段也超时，验证 _run_adb 快速脱困不死锁
        py_exe = sys.executable
        child_script = (
            "import subprocess, sys, time; "
            "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(6)'], "
            "stdout=sys.stdout, stderr=sys.stderr, close_fds=False); "
            "time.sleep(6)"
        )
        t0 = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            acs._run_adb(py_exe, ["-c", child_script], timeout=0.4)
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 4.0, f"_run_adb 超时后未迅速脱困，实际耗时 {elapsed:.2f}s")

        # 批量预查重脚本：顶部单次 content query + 精确边界匹配
        script = acs.build_direct_sync_shell_script(
            events=[
                {
                    "title": "体育",
                    "location": "操场",
                    "description": "上课",
                    "startMs": 1799397000000,
                    "endMs": 1799404200000,
                    "alarms": [15],
                    "category": "schedule",
                },
                {
                    "title": "体育舞蹈鉴赏",
                    "location": "体育馆",
                    "description": "上课",
                    "startMs": 1799397000000,
                    "endMs": 1799404200000,
                    "alarms": [15],
                    "category": "schedule",
                },
            ],
            calendar_id=1,
        )
        self.assertEqual(script.count("EXISTING_EVENTS="), 1)
        self.assertEqual(script.count("EXISTING_EVENTS_TAGGED="), 1)
        self.assertIn("dtstart=1799397000000, title=体育<<__SCU_EOL__>>'", script)
        self.assertIn("dtstart=1799397000000, title=体育舞蹈鉴赏<<__SCU_EOL__>>'", script)
        self.assertNotIn('grep -q ", title=', script)

    # ---------- 8. SSE 票据幂等 / 动态 SCU_PORT 支付链接 / index.js Content-Type 200 ----------
    def test_08_sse_ticket_dynamic_port_and_dsh_export_exam_content_type(self):
        # 8a. sse 票据 TTL 内同路径幂等重连；download 与 pay 保持首次即焚
        sse_tkt = auth_security.issue_ticket(scope="sse", ttl_seconds=60)["ticket"]
        self.assertTrue(auth_security.verify_and_consume_ticket(sse_tkt, "/api/grab/logs/stream"))
        self.assertTrue(auth_security.verify_and_consume_ticket(sse_tkt, "/api/grab/logs/stream"))
        self.assertFalse(auth_security.verify_and_consume_ticket(sse_tkt, "/api/grades/export-csv"))

        dl_tkt = auth_security.issue_ticket(scope="download", ttl_seconds=60)["ticket"]
        self.assertTrue(auth_security.verify_and_consume_ticket(dl_tkt, "/api/grades/export-csv"))
        self.assertFalse(auth_security.verify_and_consume_ticket(dl_tkt, "/api/grades/export-csv"))

        pay_tkt = auth_security.issue_ticket(scope="pay", ttl_seconds=60)["ticket"]
        self.assertTrue(auth_security.verify_and_consume_ticket(pay_tkt, "/api/electricity/pay_gateway"))
        self.assertFalse(auth_security.verify_and_consume_ticket(pay_tkt, "/api/electricity/pay_gateway"))

        # 8b. 动态 SCU_PORT 下 /api/electricity/recharge 返回真实端口 gatewayUrl
        state.ele_client.is_logged_in = True
        state.ele_client.cus_no = "202400001"
        api = TestClient(app_module.app)
        hdrs = {"X-Auth-Token": auth_security.get_secret_token()}
        fake_order = {
            "success": True,
            "orderNo": "ORD_DYN_49123",
            "amount": 20.0,
            "feeType": "宿舍照明电",
            "type": 1,
            "roomName": "江安测试宿舍",
            "payUrl": "https://pay.scu.edu.cn/paycenter/gateway_web",
            "postData": {"json": "{}", "signature": "sig"},
            "message": "ok",
        }
        with mock.patch.dict(os.environ, {"SCU_PORT": "49123"}, clear=False), \
             mock.patch.object(state.ele_client, "create_recharge_order", return_value=fake_order):
            r_rech = api.post("/api/electricity/recharge", json={"type": 1, "amount": 20}, headers=hdrs)
        self.assertEqual(r_rech.status_code, 200)
        self.assertIn("http://127.0.0.1:49123/api/electricity/pay_gateway", r_rech.json()["gatewayUrl"])

        # 8c. index.js scu_export_exam_calendar 必须携带 Content-Type: application/json
        probe_js = r"""
import assert from 'node:assert/strict';
import { apply } from './index.js';

const captured = [];
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('/api/exams/export-ics')) {
    captured.push({ url, headers: opts?.headers || {}, body: opts?.body });
    return {
      ok: true,
      status: 200,
      async json() {
        return { success: true, eventCount: 2, skippedCount: 0, alarmMinutesList: [1440, 60], downloadUrl: '/api/exams/export-ics?download=true' };
      },
    };
  }
  if (String(url).includes('/api/auth/ticket')) {
    return { ok: true, status: 200, async json() { return { ticket: 'tkt_mock_123' }; } };
  }
  return { ok: true, status: 200, async json() { return { success: true }; } };
};

const tools = new Map();
const ctx = {
  effect(fn) { return fn(); },
  inject(_deps, cb) { cb(ctx); },
  tools: { register(t) { tools.set(t.name, t); return () => {}; } },
};
apply(ctx, { autoStartServer: false, serviceUrl: 'http://127.0.0.1:48080' });
const res = await tools.get('scu_export_exam_calendar').execute({ alarmMinutesList: [1440, 60], includePast: false });
assert.equal(res.eventCount, 2);
assert.equal(captured.length, 1);
const ct = captured[0].headers['Content-Type'] || captured[0].headers['content-type'] || '';
assert.match(ct, /application\/json/i);
console.log('DSH_EXPORT_CT_OK');
"""
        env_clean = {k: v for k, v in os.environ.items() if k != "SCU_DATA_DIR"}
        run = subprocess.run(
            ["node", "--input-type=module", "-e", probe_js],
            cwd=str(REPO_ROOT),
            env=env_clean,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(run.returncode, 0, f"stdout={run.stdout}\nstderr={run.stderr}")
        self.assertIn("DSH_EXPORT_CT_OK", run.stdout)

    # ---------- 9. TODO-SEC-1/4 安全加固：ADB 脚本零双引号展开 + Windows NTFS DACL 收紧 ----------
    def test_09_security_hardening_adb_shell_and_windows_dacl(self):
        # 9a. 含命令替换、反引号、正则元字符、单双引号及伪造哨兵的恶意标题
        evil_events = [
            {
                "title": "$(id) `uname -a` $PATH 高等数学[A]*(1)^$ O'Reilly's \"Book\" <<__SCU_EOL__>>",
                "location": "江安$(whoami)",
                "description": "备注`id`\n测试",
                "startMs": 1799397000000,
                "endMs": 1799404200000,
                "alarms": [15],
                "category": "schedule",
            }
        ]
        script = acs.build_direct_sync_shell_script(evil_events, calendar_id=1)
        # 绝不允许存在双引号正则查重或双引号裸插课程标题
        self.assertNotIn('grep -q ", title=', script)
        self.assertIn("grep -F -q -- ", script)
        self.assertIn("EXISTING_EVENTS_TAGGED=", script)
        # 恶意标题里的伪造哨兵已被清洗剥离
        self.assertNotIn("<<__SCU_EOL__>> <<__SCU_EOL__>>", script)
        self.assertNotIn("Book\" <<__SCU_EOL__>>", script)
        # $(id) 与 `uname -a` 必须被单引号安全包裹（不可出现在任何未闭合双引号行中）
        for line in script.splitlines():
            if "$(id)" in line or "`uname -a`" in line or "$(whoami)" in line or "`id`" in line:
                self.assertIn("'", line, f"危险字符未使用单引号转义: {line}")
                self.assertNotIn('grep -q "', line, f"危险字符落入双引号 grep: {line}")
                self.assertNotIn('title:s:"', line, f"危险字符落入双引号 title bind: {line}")
                self.assertNotIn('eventLocation:s:"', line, f"危险字符落入双引号 location bind: {line}")
                self.assertNotIn('description:s:"', line, f"危险字符落入双引号 description bind: {line}")

        # 9b. Windows NTFS DACL 收紧校验
        if os.name == "nt":
            secret_file = self.tmp_path / ".auth_secret"
            self.assertTrue(storage_utils.write_bytes_atomic(secret_file, b"a" * 64, chmod_mode=0o600))
            self.assertTrue(storage_utils.restrict_sensitive_file_permissions(secret_file))

            # CredentialStore 新建 .cred_master.secret 与 .credentials.json
            cred_file = self.tmp_path / "dacl.credentials.json"
            master_file = self.tmp_path / "dacl.cred_master.secret"
            store = CredentialStore(file_path=cred_file, master_key_path=master_file)
            self.assertTrue(store.save_credentials("20240009", "AclSecret!1", True))

            for target in (secret_file, master_file, cred_file):
                res = subprocess.run(
                    ["icacls", str(target)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, f"icacls 失败: {res.stderr}")
                out_text = res.stdout or ""
                self.assertNotIn("(I)", out_text, f"{target.name} 仍存在继承 ACL 项: {out_text}")
                self.assertNotIn("Everyone", out_text, f"{target.name} 仍允许 Everyone: {out_text}")
                self.assertNotIn("BUILTIN\\Users", out_text, f"{target.name} 仍允许 BUILTIN\\Users: {out_text}")

            # 再次原子覆盖写同一敏感文件，验证受限 DACL 保持且内容可读
            self.assertTrue(storage_utils.write_bytes_atomic(secret_file, b"b" * 64, chmod_mode=0o600))
            self.assertEqual(secret_file.read_bytes(), b"b" * 64)
            res_after = subprocess.run(
                ["icacls", str(secret_file)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_after.returncode, 0)
            self.assertNotIn("(I)", res_after.stdout or "")
            self.assertNotIn("Everyone", res_after.stdout or "")

    # ---------- 10. v2.0.3 白盒终审缺陷回归（P0-1 死锁 / P0-2 WFW 熔断 / P1-1 脱敏 / P1-4 扫码 / P1-5 缓存串号） ----------
    def test_10_v203_audit_regressions(self):
        # 10a. [P0-1] get_exams 抽题网络请求严禁在 _exam_quiz_lock 内执行（防与 logout AB-BA 死锁）
        urp = SCUUrpClient()
        lock_held_during_request = []

        class _FakeResp:
            def __init__(self, text="", json_obj=None):
                self.text = text
                self._json_obj = json_obj
                self.status_code = 200
                self.url = "http://zhjw.scu.edu.cn/student/examinationManagement/examPlan/index"

            def json(self):
                return self._json_obj

            def raise_for_status(self):
                return None

        def _fake_request(method, path, **kwargs):
            if "getRandomQuestions" in path:
                # 跨线程探测 _exam_quiz_lock 是否被主线程持有
                probe_acquired = []

                def _probe():
                    got = urp._exam_quiz_lock.acquire(blocking=False)
                    probe_acquired.append(got)
                    if got:
                        urp._exam_quiz_lock.release()

                t = threading.Thread(target=_probe)
                t.start()
                t.join(timeout=2.0)
                lock_held_during_request.append(not probe_acquired[0])
                return _FakeResp(json_obj={"st": [["题干", "1", "提示", "q1"]], "xx": [["q1", "A", "选项A"]]})
            return _FakeResp(text='<html>考风考纪测试 getRandomQuestions <input id="tokenValue" value="tok_exam_1"/></html>')

        with mock.patch.object(urp, "request", side_effect=_fake_request):
            res_exams = urp.get_exams(force_new_quiz=True)
        self.assertTrue(res_exams["quizRequired"])
        self.assertEqual(lock_held_during_request, [False], "get_exams 在持有 _exam_quiz_lock 时发起了网络请求！")

        # 10b. [P0-2] wfw_client 不得用 legacy_urp 凭据撞竹云 IDaaS，且 unified_sso 必须走熔断器
        from auth_hub import auth_hub
        from wfw_client import wfw_client as _wfw_singleton

        store = CredentialStore(
            file_path=self.tmp_path / "wfw_audit.credentials.json",
            master_key_path=self.tmp_path / "wfw_audit.master.secret",
        )
        store.save_credentials("20249999", "LegacyOnlyPwd!", True, auth_type="legacy_urp")
        wfw_test = type(_wfw_singleton)()
        wfw_test.bind_shared_dependencies(cred_store=store, auth_lock=threading.RLock())
        with mock.patch.object(auth_hub, "login_by_password") as m_idscu_login:
            wfw_test._ensure_session(force_recheck=True)
            m_idscu_login.assert_not_called()

        # unified_sso 模式下通过绑定回调走熔断器，不绕过熔断器直调 auth_hub.login_by_password
        store.save_credentials("20249999", "WrongUnifiedPwd!", True, auth_type="unified_sso")
        cb_called = []
        wfw_test.bind_shared_dependencies(
            cred_store=store,
            auth_lock=threading.RLock(),
            reauth_callback=lambda: (cb_called.append(True), False)[1],
        )
        with mock.patch.object(auth_hub, "login_by_password") as m_idscu_login2:
            wfw_test._ensure_session(force_recheck=True)
            self.assertEqual(len(cb_called), 1)
            m_idscu_login2.assert_not_called()

        # 10c. [P1-1] sanitize_sensitive_text 深度脱敏（驼峰/URL编码/带空格JSON/Basic/Cookie/Set-Cookie）
        samples = [
            ("accessToken=CAMELTOK999&sp_code=SP456&tokenValue=TV_789", ("CAMELTOK999", "SP456", "TV_789")),
            ("redirect_uri=https%3A%2F%2Fa.b%3Faccess_token%3DURLENCTOK777%26x%3D1", ("URLENCTOK777",)),
            ('{"password": "my secret phrase", "token": "tok val 123"}', ("my secret phrase", "phrase", "tok val 123")),
            ("Authorization: Basic dXNlcjpwYXNzMTIz\nCookie: JSESSIONID=SENSITIVE_SID_123; route=abc\nSet-Cookie: CASTGC=TGT-99999-SECRET; HttpOnly", ("dXNlcjpwYXNzMTIz", "SENSITIVE_SID_123", "TGT-99999-SECRET")),
        ]
        for raw, secrets_list in samples:
            cleaned = app_module.sanitize_sensitive_text(raw)
            for secret_val in secrets_list:
                self.assertNotIn(secret_val, cleaned, f"敏感片段 {secret_val!r} 未脱敏: {cleaned}")

        # 10d. [P1-4] 微信扫码在 240s 边界进入 SUCCESS / ACTIVATING 时不被 _cleanup_qr_sessions_locked 误杀
        now = time.time()
        with auth_hub._sso_lock:
            auth_hub._sso_sessions["qr_border_ok"] = {
                "created_at": now - 245.0,
                "success_at": now - 2.0,
                "status": "SUCCESS",
                "message": "微信扫码认证成功！",
                "access_token": "tok_ok",
                "completed_at": None,
                "activation_phase": "ACTIVATING",
                "activating_at": now - 1.0,
                "stop_event": threading.Event(),
            }
            auth_hub._cleanup_qr_sessions_locked()
            self.assertIn("qr_border_ok", auth_hub._sso_sessions)
            auth_hub._sso_sessions.pop("qr_border_ok", None)

        # 10e. [P1-5] ApiCache 在途拉取遇全量 invalidate() 后禁止将旧账号结果回写缓存
        cache = state.ApiCache()
        started = threading.Event()
        release = threading.Event()

        def _slow_fetch():
            started.set()
            release.wait(timeout=3.0)
            return {"student": "user_A"}

        result_box = []
        t_fetch = threading.Thread(
            target=lambda: result_box.append(cache.get_or_fetch("grades", 60.0, _slow_fetch))
        )
        t_fetch.start()
        self.assertTrue(started.wait(timeout=2.0))
        cache.invalidate()
        release.set()
        t_fetch.join(timeout=3.0)
        self.assertIsNone(cache.get("grades", 60.0), "旧账号在途请求在 invalidate 后污染了缓存！")

        # 10f. [P2-5] ADB 同步脚本使用 tr -d '\r'（避免 Toybox sed 误删末尾字母 r）且循环剥离嵌套哨兵
        nested_title = "Compiler<<__SCU_<<__SCU_EOL__>>EOL__>>\x00"
        cleaned_title = acs.sanitize_content_binding_text(nested_title)
        self.assertNotIn(acs._SCU_EOL_SENTINEL, cleaned_title)
        self.assertTrue(cleaned_title.startswith("Compiler"))
        script_r = acs.build_direct_sync_shell_script(
            [{"title": "Compiler", "location": "江安", "description": "desc", "startMs": 1000, "endMs": 2000, "alarms": [15], "category": "schedule"}],
            calendar_id=1,
        )
        self.assertIn("tr -d '\\r' | sed 's/$/<<__SCU_EOL__>>/'", script_r)
        self.assertNotIn("sed 's/\\r$//", script_r)


if __name__ == "__main__":
    unittest.main()

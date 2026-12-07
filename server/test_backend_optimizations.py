"""
后端核心改造与安全加固全量自动化测试套件
覆盖范围：
1. 收紧 CORS 与 /api/auth/token 来源隔离（含 Origin: null 与前缀绕过拦截）
2. 短时效一次性 Ticket (POST /api/auth/ticket)、作用域绑定、一次性消费、过期失效与 recharge gatewayUrl 集成
3. 支付中转页防护：15 分钟 TTL、pay_url 域名白名单校验、XSS/属性 HTML 转义
4. Windows DPAPI 主密钥加密与旧版 _get_machine_key() 凭据平滑迁移 + update_credentials 增量保密码
5. logout() 全量状态清理（wfw_client session/缓存/时间戳、RECHARGE_ORDERS、票据池、api_cache、凭据）
6. calendar_exporter 动态提醒分钟数、RFC 5545 规范转义、自定义排课合并导出 (POST /api/schedule/export-ics) 与缓存复用
7. WFW 隐私硬编码清除、契约规范化（departures/url/deviceName）、失败不伪造数据、120s 活性探测缓存
8. URP 与 Grabber 契约对齐（川大 4.0 GPA、occupiedSessions、无隐私学院硬编码、duration/isScheduled 别名）
9. 并发 Single-Flight 认证锁防雪崩
10. 原子 JSON 持久化并发稳健性（todos / card_notes / electricity_history）
11. 版本号统一与 index.js 语法/回路映射/校车路线过滤验证
"""
import concurrent.futures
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

SERVER_DIR = Path(__file__).resolve().parent
REPO_ROOT = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from cryptography.fernet import Fernet, InvalidToken
from fastapi.testclient import TestClient

import app as app_module
import card_bookkeeping
import ele_history
import state
from auth_security import (
    clear_all_tickets,
    get_active_client_token_count,
    get_active_ticket_count,
    get_secret_token,
    is_trusted_origin,
    issue_ticket,
)
from calendar_exporter import generate_ics, merge_schedule_with_customizations
from course_grabber import CourseGrabberManager
from crypto_store import CredentialStore, _get_machine_key
from urp_client import SCUUrpClient
from wfw_client import SCUMicroServiceClient


class _DummyResponse:
    def __init__(self, payload, status_code=200, url="https://wfw.scu.edu.cn/ok", text=""):
        self._payload = payload
        self.status_code = status_code
        self.url = url
        self.text = text or (json.dumps(payload, ensure_ascii=False) if isinstance(payload, (dict, list)) else str(payload))

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class TestBackendOptimizations(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="scu_opt_test_")
        cls._tmp_path = Path(cls._tmpdir.name)
        cls._orig_cred_store = state.cred_store
        cls._orig_todos_file = state.TODOS_FILE
        cls._orig_notes_file = card_bookkeeping.NOTES_FILE
        cls._orig_history_file = ele_history.HISTORY_FILE

        cls.test_cred_store = CredentialStore(
            file_path=cls._tmp_path / ".credentials.json",
            master_key_path=cls._tmp_path / ".cred_master.secret",
        )
        state.set_cred_store(cls.test_cred_store)
        state.TODOS_FILE = str(cls._tmp_path / "todos.json")
        card_bookkeeping.NOTES_FILE = str(cls._tmp_path / "card_notes.json")
        ele_history.HISTORY_FILE = str(cls._tmp_path / "electricity_history.json")

        cls.client = TestClient(app_module.app)
        cls.master_token = get_secret_token()
        cls.auth_headers = {"X-Auth-Token": cls.master_token}

    @classmethod
    def tearDownClass(cls):
        state.set_cred_store(cls._orig_cred_store)
        state.TODOS_FILE = cls._orig_todos_file
        card_bookkeeping.NOTES_FILE = cls._orig_notes_file
        ele_history.HISTORY_FILE = cls._orig_history_file
        cls._tmpdir.cleanup()

    def setUp(self):
        state.logout_all_sessions()

    # ================== 1. 版本号与模块化向后兼容 ==================
    def test_01_version_and_compat_exports(self):
        self.assertEqual(app_module.app.version, state.APP_VERSION)
        self.assertEqual(app_module.APP_VERSION, "2.2.0")
        self.assertIs(app_module.cred_store, state.cred_store)

        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json().get("version"), "2.2.0")

    # ================== 2. CORS、通用令牌端点下线与受信客户端绑定令牌交付 ==================
    def test_02_cors_and_trusted_origins(self):
        trusted_origins = [
            "http://localhost",
            "http://localhost:3000",
            "https://127.0.0.1:48080",
            "http://[::1]:5173",
            "https://tauri.localhost",
            "tauri://localhost",
            "dsh://app",
            "dsh-app://main",
            "cordis://host",
            "vscode-webview://abc123",
            "app://local",
            "electron://renderer",
            "chrome-extension://abcdefghijklmnop",
        ]
        # 1. GET /api/auth/token 必须对所有无鉴权请求（含无 Origin 本机进程与任意可信/不可信 Origin）一律返回 403，绝不泄露主令牌
        for orig in [None, "", "null", "https://evil.com", "http://localhost:3000", "dsh://app"]:
            hdrs = {"Origin": orig} if orig is not None else {}
            r_legacy = self.client.get("/api/auth/token", headers=hdrs)
            self.assertEqual(r_legacy.status_code, 403, f"通用令牌接口必须拒绝直接领取 (origin={orig!r})")
            self.assertNotIn(self.master_token, r_legacy.text)

        # 2. 受信任来源可由受信宿主 (持 Master Token) 签发绑定 (clientId, origin) 的短期 cli_* 令牌
        for idx, orig in enumerate(trusted_origins):
            self.assertTrue(is_trusted_origin(orig), f"应允许受信任来源: {orig}")
            r_cli = self.client.post(
                "/api/auth/client-token",
                json={"clientId": f"dsh_cli_test_{idx}", "origin": orig},
                headers=self.auth_headers,
            )
            self.assertEqual(r_cli.status_code, 200, f"宿主为受信任来源 {orig} 签发绑定令牌失败")
            cli_data = r_cli.json()
            self.assertTrue(cli_data["token"].startswith("cli_"))
            self.assertNotEqual(cli_data["token"], self.master_token)

        # 3. 非受信任来源即便由宿主请求签发也必须被 403 拦截
        untrusted_origins = [
            "null",
            "NULL",
            "https://evil.com",
            "http://localhost.evil.com",
            "http://127.0.0.1.attacker.cn",
            "file://",
            "javascript://alert(1)",
        ]
        for orig in untrusted_origins:
            self.assertFalse(is_trusted_origin(orig), f"不应允许非可信来源: {orig}")
            r_bad = self.client.post(
                "/api/auth/client-token",
                json={"clientId": "dsh_cli_bad_orig", "origin": orig},
                headers=self.auth_headers,
            )
            self.assertEqual(r_bad.status_code, 403, f"非可信来源 {orig} 签发客户端令牌必须返回 403")

        # 4. 验证绑定客户端令牌的严格四重边界（Origin / X-Client-Id / 不可用于 Host-Only / 不可经 Query 传递）
        r_bound = self.client.post(
            "/api/auth/client-token",
            json={"clientId": "dsh_cli_bound_01", "origin": "dsh://app", "ttlSeconds": 600},
            headers=self.auth_headers,
        )
        self.assertEqual(r_bound.status_code, 200)
        cli_tok = r_bound.json()["token"]

        # 合法绑定客户端可访问普通业务接口与签发 Ticket
        valid_cli_hdrs = {"X-Auth-Token": cli_tok, "X-Client-Id": "dsh_cli_bound_01", "Origin": "dsh://app"}
        self.assertEqual(self.client.get("/api/todos", headers=valid_cli_hdrs).status_code, 200)
        self.assertEqual(self.client.post("/api/auth/ticket", json={"scope": "sse"}, headers=valid_cli_hdrs).status_code, 200)

        # 模拟其他本机进程（无 Origin）盗用 cli_* -> 必须 401
        self.assertEqual(
            self.client.get("/api/todos", headers={"X-Auth-Token": cli_tok, "X-Client-Id": "dsh_cli_bound_01"}).status_code,
            401,
        )
        # 模拟其他本地网页（不同 Origin）盗用 cli_* -> 必须 401
        self.assertEqual(
            self.client.get("/api/todos", headers={"X-Auth-Token": cli_tok, "X-Client-Id": "dsh_cli_bound_01", "Origin": "http://localhost:9999"}).status_code,
            401,
        )
        # 错误或缺失 X-Client-Id -> 必须 401
        self.assertEqual(
            self.client.get("/api/todos", headers={"X-Auth-Token": cli_tok, "X-Client-Id": "other_client", "Origin": "dsh://app"}).status_code,
            401,
        )
        # 通过 URL query 传 cli_* -> 必须 401
        self.assertEqual(self.client.get(f"/api/todos?token={cli_tok}", headers={"Origin": "dsh://app"}).status_code, 401)
        # 越权访问 Host-Only 接口 -> 必须 403
        self.assertEqual(
            self.client.post(
                "/api/auth/client-token",
                json={"clientId": "dsh_cli_evil", "origin": "dsh://app"},
                headers=valid_cli_hdrs,
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/api/auth/client-grant",
                json={"clientId": "dsh_cli_evil", "origin": "dsh://app"},
                headers=valid_cli_hdrs,
            ).status_code,
            403,
        )

        # 5. 验证一次性引导码 (POST /api/auth/client-grant -> POST /api/auth/token/exchange)
        r_grant = self.client.post(
            "/api/auth/client-grant",
            json={"clientId": "dsh_cli_grant_01", "origin": "http://localhost:5173"},
            headers=self.auth_headers,
        )
        self.assertEqual(r_grant.status_code, 200)
        grant_code = r_grant.json()["grant"]
        self.assertTrue(grant_code.startswith("gnt_"))

        # 无 Origin 或错误 Origin 兑换失败且不泄露令牌
        self.assertEqual(
            self.client.post("/api/auth/token/exchange", json={"grant": grant_code, "clientId": "dsh_cli_grant_01"}).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/api/auth/token/exchange",
                json={"grant": grant_code, "clientId": "dsh_cli_grant_01"},
                headers={"Origin": "http://localhost:9999", "X-Client-Id": "dsh_cli_grant_01"},
            ).status_code,
            403,
        )
        # 匹配 (grant, clientId, Origin) 首次成功，重放被拒
        r_ex = self.client.post(
            "/api/auth/token/exchange",
            json={"grant": grant_code, "clientId": "dsh_cli_grant_01"},
            headers={"Origin": "http://localhost:5173", "X-Client-Id": "dsh_cli_grant_01"},
        )
        self.assertEqual(r_ex.status_code, 200)
        self.assertTrue(r_ex.json()["token"].startswith("cli_"))
        r_ex_replay = self.client.post(
            "/api/auth/token/exchange",
            json={"grant": grant_code, "clientId": "dsh_cli_grant_01"},
            headers={"Origin": "http://localhost:5173", "X-Client-Id": "dsh_cli_grant_01"},
        )
        self.assertEqual(r_ex_replay.status_code, 403)

        r_pre = self.client.options(
            "/api/todos",
            headers={
                "Origin": "dsh://app",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "x-auth-token, x-client-id",
            },
        )
        self.assertEqual(r_pre.status_code, 200)
        self.assertEqual(r_pre.headers.get("access-control-allow-origin"), "dsh://app")
        self.assertIsNone(r_pre.headers.get("access-control-allow-credentials"))

    # ================== 3. 短时效一次性 Ticket ==================
    def test_03_short_lived_tickets_and_scope_enforcement(self):
        # 未鉴权无法签发
        r_unauth = self.client.post("/api/auth/ticket", json={"scope": "download"})
        self.assertEqual(r_unauth.status_code, 401)

        # 非法 scope 返回 400
        r_bad_scope = self.client.post("/api/auth/ticket", json={"scope": "admin"}, headers=self.auth_headers)
        self.assertEqual(r_bad_scope.status_code, 400)

        # 合法签发 download (60s) 与 sse (120s)
        r_dl = self.client.post("/api/auth/ticket", json={"scope": "download"}, headers=self.auth_headers)
        self.assertEqual(r_dl.status_code, 200)
        dl_data = r_dl.json()
        self.assertTrue(dl_data["ticket"].startswith("tkt_"))
        self.assertEqual(dl_data["expiresIn"], 60)

        r_sse = self.client.post("/api/auth/ticket", json={"scope": "sse"}, headers=self.auth_headers)
        self.assertEqual(r_sse.status_code, 200)
        self.assertEqual(r_sse.json()["expiresIn"], 120)

        # download Ticket 不可越权访问 /api/auth/saved-credentials 或续签 /api/auth/ticket
        r_cross = self.client.get(f"/api/auth/saved-credentials?token={dl_data['ticket']}")
        self.assertEqual(r_cross.status_code, 401)

        r_renew = self.client.post(f"/api/auth/ticket?token={dl_data['ticket']}", json={"scope": "pay"})
        self.assertEqual(r_renew.status_code, 401)

        # 准备成绩缓存，验证 download Ticket 首次有效，第二次重放立返 401
        state.client.is_logged_in = True
        state.api_cache.set("grades", {"grades": [{"name": "高等数学", "credit": 5, "score": 95, "isRequired": True, "gpa": 4.0}]})
        r_ok = self.client.get(f"/api/grades/export-csv?download=true&token={dl_data['ticket']}")
        self.assertEqual(r_ok.status_code, 200)
        self.assertIn("高等数学", r_ok.content.decode("utf-8-sig"))

        r_replay = self.client.get(f"/api/grades/export-csv?download=true&token={dl_data['ticket']}")
        self.assertEqual(r_replay.status_code, 401)

        # 向后兼容：query 传原主 Token 依然可用
        r_legacy = self.client.get(f"/api/grades/export-csv?token={self.master_token}")
        self.assertEqual(r_legacy.status_code, 200)

        # 过期票据立即失效
        exp_tkt = issue_ticket(scope="download", ttl_seconds=1)["ticket"]
        time.sleep(1.1)
        r_exp = self.client.get(f"/api/grades/export-csv?token={exp_tkt}")
        self.assertEqual(r_exp.status_code, 401)

    # ================== 4. 支付中转页安全、TTL 与短时效 pay Ticket ==================
    def test_04_pay_gateway_security_ttl_and_ticket(self):
        state.ele_client.is_logged_in = True
        state.ele_client.cus_no = "202400001"

        mock_order = {
            "success": True,
            "orderNo": 'ORD_<script>alert(1)</script>"123',
            "amount": 50.0,
            "feeType": '宿舍照明电"<b>bold</b>',
            "type": 1,
            "roomName": '江安西园<img src=x onerror=alert(1)>',
            "payUrl": "https://pay.scu.edu.cn/paycenter/gateway_web",
            "postData": {"json": '{"a":"<b>"}', "signature": "sig'\"<>"},
            "message": "充值订单创建成功",
        }
        with mock.patch.object(state.ele_client, "create_recharge_order", return_value=dict(mock_order)):
            r_rech = self.client.post(
                "/api/electricity/recharge",
                json={"type": 1, "amount": 50},
                headers=self.auth_headers,
            )
        self.assertEqual(r_rech.status_code, 200)
        gw_url = r_rech.json()["gatewayUrl"]
        self.assertIn("token=tkt_", gw_url)
        self.assertNotIn(self.master_token, gw_url)

        # 取出路径 + query，携带短时效 pay ticket 访问 pay_gateway
        path_and_query = gw_url.split("http://127.0.0.1:48080", 1)[1]
        r_gw = self.client.get(path_and_query)
        self.assertEqual(r_gw.status_code, 200)
        body = r_gw.text
        self.assertNotIn("<script>alert(1)</script>", body)
        self.assertNotIn("<img src=x onerror=alert(1)>", body)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", body)
        self.assertIn('action="https://pay.scu.edu.cn/paycenter/gateway_web"', body)

        # 同一 pay ticket 重放被拒绝
        r_gw_replay = self.client.get(path_and_query)
        self.assertEqual(r_gw_replay.status_code, 401)

        # 非法 payUrl 域名白名单拦截测试
        for evil_url in (
            "https://evil.com/pay",
            "https://pay.scu.edu.cn.evil.com/pay",
            "http://pay.scu.edu.cn/paycenter/gateway_web",
            "https://user@pay.scu.edu.cn/paycenter/gateway_web",
            "javascript:alert(1)",
        ):
            state.save_recharge_order("ORD_EVIL", {
                "orderNo": "ORD_EVIL",
                "amount": 10.0,
                "feeType": "宿舍照明电",
                "roomName": "测试宿舍",
                "payUrl": evil_url,
                "postData": {"json": "{}", "signature": "sig"},
            })
            r_evil = self.client.get("/api/electricity/pay_gateway?orderNo=ORD_EVIL", headers=self.auth_headers)
            self.assertEqual(r_evil.status_code, 400, f"恶意 payUrl 未被拦截: {evil_url}")

        # 15 分钟 TTL 过期清理验证
        state.save_recharge_order("ORD_EXPIRED", {
            "orderNo": "ORD_EXPIRED",
            "amount": 10.0,
            "feeType": "宿舍照明电",
            "roomName": "测试宿舍",
            "payUrl": "https://pay.scu.edu.cn/paycenter/gateway_web",
            "postData": {"json": "{}", "signature": "sig"},
        })
        state.RECHARGE_ORDERS["ORD_EXPIRED"]["_createdAt"] = time.time() - 905
        r_expired = self.client.get("/api/electricity/pay_gateway?orderNo=ORD_EXPIRED", headers=self.auth_headers)
        self.assertEqual(r_expired.status_code, 404)
        self.assertNotIn("ORD_EXPIRED", state.RECHARGE_ORDERS)

    # ================== 5. DPAPI 主密钥与旧密钥平滑迁移 + 凭据保密码更新 ==================
    def test_05_dpapi_master_key_migration_and_credential_update(self):
        with tempfile.TemporaryDirectory(prefix="scu_dpapi_test_") as td:
            td_path = Path(td)
            cred_file = td_path / ".credentials.json"
            master_file = td_path / ".cred_master.secret"

            # 先用旧版 _get_machine_key() 写入历史凭据密文
            legacy_fernet = Fernet(_get_machine_key())
            legacy_payload = {
                "username": "202499990001",
                "password": "LegacyPassword#2026",
                "remember": True,
                "authType": "unified_sso",
                "studentName": "迁移测试",
            }
            cred_file.write_bytes(legacy_fernet.encrypt(json.dumps(legacy_payload).encode("utf-8")))

            # 初始化新版 CredentialStore 并加载 -> 应自动平滑迁移
            store = CredentialStore(file_path=cred_file, master_key_path=master_file)
            loaded = store.load_credentials()
            self.assertTrue(master_file.exists())
            if os.name == "nt":
                self.assertEqual(store.protection_mode, "dpapi")
                self.assertTrue(master_file.read_bytes().startswith(b"DPAPI1:"))
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded["username"], "202499990001")
            self.assertEqual(loaded["password"], "LegacyPassword#2026")

            # 迁移后，旧机器密钥不再能解密新密文，而重新实例化 CredentialStore 仍可正常解密
            migrated_bytes = cred_file.read_bytes()
            with self.assertRaises(InvalidToken):
                legacy_fernet.decrypt(migrated_bytes)

            store2 = CredentialStore(file_path=cred_file, master_key_path=master_file)
            loaded2 = store2.load_credentials()
            self.assertEqual(loaded2["password"], "LegacyPassword#2026")

            # 验证增量更新电费字段不覆盖/丢失已有密码
            ok = store2.update_credentials(eleCookies={"JSESSIONID": "abc"}, cusNo="202499990001", cusName="迁移测试")
            self.assertTrue(ok)
            after_patch = store2.load_credentials()
            self.assertEqual(after_patch["password"], "LegacyPassword#2026")
            self.assertEqual(after_patch["eleCookies"], {"JSESSIONID": "abc"})
            self.assertEqual(after_patch["cusNo"], "202499990001")

        # 集成验证 ensure_electricity_authenticated 不会因传 dict 崩 TypeError 且保留密码
        self.test_cred_store.save_credentials(
            username="202488880001",
            password="KeepMeSafePassword!",
            remember=True,
            auth_type="unified_sso",
            student_name="张三",
        )
        fake_sess = requests.Session()
        fake_sess.cookies.set("ELE_SID", "ele_cookie_123")
        with mock.patch.object(state.auth_hub, "login_by_password", return_value="fake_tok"), mock.patch.object(
            state.auth_hub,
            "activate_electricity_session",
            return_value=(True, "ok", {"session": fake_sess, "cusNo": "202488880001", "cusName": "张三"}),
        ):
            state.ensure_electricity_authenticated(force_refresh=True)

        persisted = self.test_cred_store.load_credentials()
        self.assertEqual(persisted["password"], "KeepMeSafePassword!")
        self.assertEqual(persisted["eleCookies"].get("ELE_SID"), "ele_cookie_123")
        self.assertEqual(persisted["cusNo"], "202488880001")

    # ================== 6. logout() 全量清理 ==================
    def test_06_logout_clears_all_subsystems(self):
        self.test_cred_store.save_credentials("20240001", "pwd", True)
        state.api_cache.set("schedule", {"courses": []})
        state.client.is_logged_in = True
        state.client.username = "20240001"
        state.ele_client.is_logged_in = True
        state.ele_client.cus_no = "20240001"

        s = requests.Session()
        s.cookies.set("WFW", "xyz")
        state.wfw_client.update_session(s)
        state.wfw_client.last_card_cache = {"balance": "99.00"}
        state.wfw_client.last_card_time = time.time()
        state.wfw_client.last_network_cache = {"devices": []}
        state.wfw_client.last_network_time = time.time()

        state.save_recharge_order("ORD_LOGOUT", {"orderNo": "ORD_LOGOUT"})
        issue_ticket(scope="pay")
        r_cli = self.client.post(
            "/api/auth/client-token",
            json={"clientId": "dsh_cli_logout", "origin": "dsh://app"},
            headers=self.auth_headers,
        )
        self.assertEqual(r_cli.status_code, 200)
        self.assertGreater(get_active_ticket_count(), 0)
        self.assertGreater(get_active_client_token_count(), 0)

        r = self.client.post("/api/logout", headers=self.auth_headers)
        self.assertEqual(r.status_code, 200)

        self.assertIsNone(self.test_cred_store.load_credentials())
        self.assertIsNone(state.api_cache.get("schedule", 600))
        self.assertFalse(state.client.is_logged_in)
        self.assertFalse(state.ele_client.is_logged_in)
        self.assertIsNone(state.wfw_client.session)
        self.assertIsNone(state.wfw_client.last_card_cache)
        self.assertEqual(state.wfw_client.last_card_time, 0.0)
        self.assertIsNone(state.wfw_client.last_network_cache)
        self.assertEqual(state.wfw_client.last_network_time, 0.0)
        self.assertEqual(state.wfw_client._last_verified_at, 0.0)
        self.assertEqual(len(state.RECHARGE_ORDERS), 0)
        self.assertEqual(get_active_ticket_count(), 0)
        self.assertEqual(get_active_client_token_count(), 0)

    # ================== 7. 日历动态提醒、RFC 5545 转义与自定义排课合并导出 ==================
    def test_07_calendar_exporter_and_post_custom_export(self):
        sample_schedule = {
            "semesterId": "2026-2027-1",
            "firstMondayDate": "2026-08-31",
            "courses": [
                {
                    "name": "算法,结构;A\\B",
                    "teacher": "张,三;教授",
                    "property": "必修",
                    "credit": 3.0,
                    "courseNumber": "CS101",
                    "unitNumber": "01",
                    "schedules": [
                        {
                            "day": 1,
                            "startSession": 1,
                            "continuingSessions": 2,
                            "campus": "江安",
                            "building": "一教A座",
                            "classroom": "A101,南区;室",
                            "weeks": [1, 2],
                            "weekDescription": "1-2周",
                        }
                    ],
                }
            ],
        }

        ics_text, count = generate_ics(sample_schedule, start_monday_str="2026-08-31", alarm_minutes=30)
        self.assertEqual(count, 2)
        self.assertIn("TRIGGER:-PT30M", ics_text)
        self.assertIn("30分钟后开始", ics_text)
        self.assertNotIn("15分钟后开始", ics_text)
        # RFC 5545 转义校验（逗号、分号、反斜杠均被转义，且保留 \n 换行）
        self.assertIn("SUMMARY:算法\\,结构\\;A\\\\B", ics_text)
        self.assertIn("课程名称: 算法\\,结构\\;A\\\\B\\n授课教师: 张\\,三\\;教授\\n", ics_text)
        self.assertIn("A101\\,南区\\;室", ics_text)

        # alarm_minutes=0 不输出 VALARM
        ics_no_alarm, _ = generate_ics(sample_schedule, alarm_minutes=0)
        self.assertNotIn("BEGIN:VALARM", ics_no_alarm)

        # 测试 POST /api/schedule/export-ics 复用 api_cache 并合并 overrides + customCourses
        state.client.is_logged_in = True
        state.client.student_name = "测试同学"
        state.api_cache.set("schedule", sample_schedule)

        overrides = {
            "CS101_01": {
                "userNote": "记得带实验报告",
                "schedules": [
                    {
                        "day": 2,
                        "startSession": 3,
                        "continuingSessions": 2,
                        "campus": "望江",
                        "building": "基教楼",
                        "classroom": "C202",
                        "weeks": [1],
                        "weekDescription": "1周",
                    }
                ],
            }
        }
        custom_courses = [
            {
                "id": "custom_lab_1",
                "name": "课题组例会",
                "teacher": "导师",
                "property": "自定义日程",
                "credit": 0,
                "schedules": [
                    {
                        "day": 5,
                        "startSession": 5,
                        "continuingSessions": 2,
                        "campus": "江安",
                        "classroom": "学院会议室",
                        "weekDescription": "1-3周单周",
                    }
                ],
            }
        ]

        with mock.patch.object(state.client, "get_schedule", side_effect=AssertionError("命中 api_cache 时不应重新爬网")):
            r_post = self.client.post(
                "/api/schedule/export-ics",
                json={
                    "startDate": "2026-08-31",
                    "alarmMinutes": 10,
                    "download": False,
                    "overrides": overrides,
                    "customCourses": custom_courses,
                },
                headers=self.auth_headers,
            )

        self.assertEqual(r_post.status_code, 200)
        res_json = r_post.json()
        # 覆盖课程 1 周 + 自定义单周 (1,3周 -> 2 次) = 3 个事件
        self.assertEqual(res_json["eventCount"], 3)
        ics_out = res_json["icsContent"]
        self.assertIn("10分钟后开始", ics_out)
        self.assertIn("C202", ics_out)
        self.assertIn("记得带实验报告", ics_out)
        self.assertIn("SUMMARY:课题组例会", ics_out)
        # 确认原始缓存未被原地污染
        self.assertEqual(len(state.api_cache.get("schedule", 180)["courses"]), 1)

        # 验证 download=True 直接返回 text/calendar 字节流
        with mock.patch.object(state.client, "get_schedule", side_effect=AssertionError("命中 api_cache 时不应重新爬网")):
            r_dl = self.client.post(
                "/api/schedule/export-ics",
                json={"startDate": "2026-08-31", "alarmMinutes": 20, "download": True, "customCourses": custom_courses},
                headers=self.auth_headers,
            )
        self.assertEqual(r_dl.status_code, 200)
        self.assertIn("text/calendar", r_dl.headers.get("content-type", ""))
        self.assertIn("课题组例会", r_dl.text)

    # ================== 8. WFW 隐私清除、契约规范化、失败降级与 120s 活性缓存 ==================
    def test_08_wfw_contracts_privacy_and_session_cache(self):
        wfw = SCUMicroServiceClient(cred_store=self.test_cred_store)

        # 校验 get_card_lost_found 默认参数无硬编码真实学号
        import inspect

        sig = inspect.signature(wfw.get_card_lost_found)
        self.assertEqual(sig.parameters["my_student_id"].default, "")

        # 构造 mock session 验证 120s 活性探测缓存与接口契约
        fake_session = mock.MagicMock(spec=requests.Session)
        fake_session.headers = {}
        fake_session.cookies = requests.cookies.RequestsCookieJar()

        def _fake_request(method, url, **kwargs):
            if "/netclient/wap/default/get-index" in url:
                return _DummyResponse({
                    "e": 0,
                    "d": {
                        "offline": True,
                        "list": [{"device_id": "AABBCCDDEEFF", "ip": "10.10.1.2", "device_name": "ThinkPad-X1"}],
                    },
                })
            if "/mashupapp/wap/real/home" in url:
                return _DummyResponse({
                    "e": 0,
                    "d": {
                        "category": [
                            {"name": "校园生活", "apps": [{"id": "557", "name": "校车时刻表", "link": "https://wfw.scu.edu.cn/wap/material?id=557"}]}
                        ]
                    },
                })
            if "/library/wap/default/info" in url:
                return _DummyResponse({"e": 10001, "m": "认证失败"})
            return _DummyResponse({"e": 0, "d": {}})

        fake_session.request.side_effect = _fake_request
        fake_session.get.return_value = _DummyResponse({"e": 0, "d": {}})
        wfw.update_session(fake_session)

        # 120s 活性缓存：连续调用 _ensure_session 不应触发 get-info 探针
        wfw._ensure_session()
        wfw._ensure_session()
        self.assertEqual(fake_session.get.call_count, 0)

        # 校园网设备契约：同时包含 deviceType 与 deviceName
        net = wfw.get_network_status(force_refresh=True)
        self.assertTrue(net["success"])
        dev = net["devices"][0]
        self.assertEqual(dev["deviceType"], "ThinkPad-X1")
        self.assertEqual(dev["deviceName"], "ThinkPad-X1")

        # 微应用广场契约：同时包含 link 与 url
        sq = wfw.get_app_square()
        self.assertTrue(sq["success"])
        self.assertEqual(sq["allApps"][0]["link"], "https://wfw.scu.edu.cn/wap/material?id=557")
        self.assertEqual(sq["allApps"][0]["url"], "https://wfw.scu.edu.cn/wap/material?id=557")

        # 图书馆失败绝不伪造 success: True 或硬编码 U22081933 / 2024-08-19
        lib = wfw.get_library_status(force_refresh=True)
        self.assertFalse(lib["success"])
        self.assertNotIn("U22081933", json.dumps(lib, ensure_ascii=False))
        self.assertNotIn("2024-08-19", json.dumps(lib, ensure_ascii=False))

        # 校车时刻表契约：保留 timetable 字符串数组，同时提供 departures/origin/destination/nextBus/countdownMinutes
        bus = wfw.get_shuttle_bus_schedule()
        self.assertTrue(bus["success"])
        self.assertEqual(len(bus["routes"]), 4)
        for route in bus["routes"]:
            self.assertIsInstance(route["timetable"], list)
            self.assertTrue(all(isinstance(x, str) for x in route["timetable"]))
            self.assertIn("origin", route)
            self.assertIn("destination", route)
            self.assertIn("nextBus", route)
            self.assertIn("countdownMinutes", route)
            self.assertIsInstance(route["departures"], list)
            self.assertEqual(len(route["departures"]), len(route["timetable"]))
            first_dep = route["departures"][0]
            for key in ("time", "origin", "destination", "isNext", "isPassed", "note"):
                self.assertIn(key, first_dep)

        # 按 route 过滤
        bus_filtered = wfw.get_shuttle_bus_schedule(route="wj_hx")
        self.assertEqual(len(bus_filtered["routes"]), 1)
        self.assertEqual(bus_filtered["routes"][0]["id"], "wj_hx")

    # ================== 9. URP GPA 对齐、空闲教室 occupiedSessions、隐私清理与 Grabber 别名 ==================
    def test_09_urp_and_grabber_contracts(self):
        # 川大标准 4.0 制 GPA 严格对齐
        expected_gpa = [
            (95, 4.0), (90, 4.0), (85, 3.7), (82, 3.3), (78, 3.0),
            (75, 2.7), (72, 2.3), (68, 2.0), (64, 1.5), (60, 1.0), (59, 0.0),
        ]
        for score, gpa in expected_gpa:
            self.assertEqual(SCUUrpClient.score_to_gpa(score), gpa)
            self.assertEqual(SCUUrpClient.calculate_gpa(str(score)), gpa)

        # 培养方案兜底不含硬编码真实学院/专业
        urp = SCUUrpClient(username="202500001")
        with mock.patch.object(urp, "get_grades", return_value={"grades": []}), mock.patch.object(
            urp, "get_schedule", return_value={"courses": []}
        ), mock.patch.object(urp, "request", side_effect=RuntimeError("offline")):
            plan = urp.get_study_plan()
        self.assertNotIn("物理学院", json.dumps(plan, ensure_ascii=False))
        self.assertNotIn("强基计划", json.dumps(plan, ensure_ascii=False))

        # 空闲教室返回同时含 12 元布尔 sessions 与 1-based occupiedSessions
        fake_jas_resp = {
            "classrooms": [
                {
                    "id": {"classroomNumber": "301101"},
                    "classroomName": "一教A101",
                    "placeNum": 80,
                    "remark": "多媒体空调教室",
                }
            ],
            "classroomTime": [
                {"id": {"classroomNumber": "301101", "sessionstart": 1}, "continuingsession": 2},
                {"id": {"classroomNumber": "301101", "sessionstart": 5}, "continuingsession": 1},
            ],
            "jxzc": 1,
            "week": 1,
            "date": "2026-09-07",
        }
        with mock.patch.object(urp, "request", return_value=_DummyResponse(fake_jas_resp)):
            free_res = urp.get_free_classrooms(campus="03", building="301", query_date="2026-09-07")
        self.assertEqual(len(free_res["classrooms"]), 1)
        room0 = free_res["classrooms"][0]
        self.assertEqual(len(room0["sessions"]), 12)
        self.assertEqual(room0["occupiedSessions"], [1, 2, 5])
        self.assertFalse(room0["sessions"][0])
        self.assertFalse(room0["sessions"][1])
        self.assertTrue(room0["sessions"][2])
        self.assertFalse(room0["sessions"][4])

        # Grabber 状态与定时接口兼容别名 duration / isScheduled
        with tempfile.TemporaryDirectory(prefix="scu_grab_test_") as td:
            gm = CourseGrabberManager(td)
            st = gm.get_status_overview()
            sch = gm.get_scheduled_status()
            self.assertIn("duration", st)
            self.assertEqual(st["duration"], st["elapsedFormatted"])
            self.assertIn("isScheduled", st)
            self.assertEqual(st["isScheduled"], st["hasScheduled"])
            self.assertIn("isScheduled", sch)
            self.assertEqual(sch["isScheduled"], sch["hasScheduled"])

    # ================== 10. Single-Flight 并发认证锁防雪崩 ==================
    def test_10_single_flight_auth_lock_prevents_login_storm(self):
        self.test_cred_store.save_credentials(
            username="202477770001",
            password="SafePassword123",
            remember=True,
            auth_type="unified_sso",
            student_name="并发测试",
        )
        state.client.is_logged_in = False
        login_calls = 0
        call_lock = threading.Lock()

        def _slow_login(username, password):
            nonlocal login_calls
            time.sleep(0.15)
            with call_lock:
                login_calls += 1
            return "single_flight_token"

        fake_sess = requests.Session()
        with mock.patch.object(state.auth_hub, "login_by_password", side_effect=_slow_login), mock.patch.object(
            state.auth_hub,
            "activate_urp_session",
            return_value=(True, "ok", {"session": fake_sess, "username": "202477770001", "studentName": "并发测试"}),
        ), mock.patch.object(
            state.auth_hub,
            "activate_electricity_session",
            return_value=(True, "ok", {"session": fake_sess, "cusNo": "202477770001", "cusName": "并发测试"}),
        ):
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                futs = [pool.submit(state.ensure_authenticated) for _ in range(8)]
                for f in futs:
                    f.result()

        self.assertEqual(login_calls, 1, f"Single-Flight 失效：并发 8 线程触发了 {login_calls} 次登录！")

    # ================== 11. 原子 JSON 持久化并发测试 ==================
    def test_11_atomic_json_persistence_under_concurrency(self):
        # 1) card_notes.json 并发写入不丢数据不损坏
        def _write_note(i):
            ok = card_bookkeeping.save_card_note(f"rec_{i}", f"备注_{i}", f"tag_{i % 3}")
            self.assertTrue(ok)

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(_write_note, range(25)))

        notes = card_bookkeeping.load_card_notes()
        self.assertEqual(len(notes), 25)
        self.assertEqual(notes["rec_12"]["note"], "备注_12")

        # 2) todos.json 原子写入与读取
        ok_todo = state.save_todos([{"id": "t1", "title": "提交作业", "completed": False}])
        self.assertTrue(ok_todo)
        self.assertEqual(state.load_todos()[0]["title"], "提交作业")

        # 3) electricity_history.json 原子写入
        snap = ele_history.record_snapshot("江安西园 101", 22.5, 18.0, 0.5464)
        self.assertTrue(snap["recorded"])
        recs = ele_history.load_history_records()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["total"], 40.5)

        # 确认临时目录下无残余 .tmp 临时文件
        leftover_tmp = list(self._tmp_path.glob("*.tmp"))
        self.assertEqual(leftover_tmp, [], f"发现未清理的原子写入临时文件: {leftover_tmp}")

    # ================== 12. index.js 语法、回路映射与校车路线过滤校验 ==================
    def test_12_index_js_syntax_and_tool_contracts(self):
        # 1) node --check index.js 必须通过
        chk = subprocess.run(
            ["node", "--check", str(REPO_ROOT / "index.js")],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(chk.returncode, 0, f"node --check index.js 失败: {chk.stderr}")

        # 2) 动态加载 index.js 验证电费回路映射与校车 route 过滤行为
        probe_js = r"""
import { apply } from './index.js';
const tools = new Map();
const ctx = {
  effect(fn) { return fn(); },
  inject(_deps, cb) { cb(ctx); },
  tools: { register(t) { tools.set(t.name, t); return () => {}; } },
};

// Mock fetch 返回校车时刻表
globalThis.fetch = async (url) => {
  if (String(url).includes('/api/wfw/bus/schedule')) {
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          success: true,
          dayType: 'weekday',
          dayTypeText: '工作日班次',
          currentTime: '10:00',
          nextBus: '10:00',
          countdownMinutes: 0,
          routes: [
            { id: 'wj_ja', name: '望江 ➔ 江安', station: '望江北门', price: '4元', timetable: ['08:00', '11:00'], nextBus: '11:00', countdownMinutes: 60 },
            { id: 'wj_hx', name: '望江 ⇄ 华西', station: '望江基础教学楼', price: '免费', timetable: ['07:40', '11:40'], nextBus: '11:40', countdownMinutes: 100 },
          ],
        };
      },
    };
  }
  return { ok: true, status: 200, async json() { return { success: true }; } };
};

apply(ctx, { autoStartServer: false, serviceUrl: 'http://127.0.0.1:48080' });

const rech = tools.get('scu_create_electricity_recharge');
const rechRendered1 = rech.output.render({}, { success: true, orderNo: 'O1', amount: 20, feeType: '宿舍照明电', type: 1, roomName: 'R1' })[0].text;
const rechRendered2 = rech.output.render({}, { success: true, orderNo: 'O2', amount: 20, feeType: '空调动力电', type: 2, roomName: 'R1' })[0].text;

const bus = tools.get('scu_get_shuttle_bus');
const busFiltered = await bus.execute({ route: 'wj_hx' });
const busRendered = bus.output.render({ route: 'wj_hx' }, busFiltered)[0].text;
const busInvalid = await bus.execute({ route: 'nonexistent_route' });

console.log(JSON.stringify({
  rechDesc: rech.description,
  rechTypeDesc: rech.parameters.properties.type.description,
  rechRendered1,
  rechRendered2,
  busFiltered,
  busRendered,
  busInvalid,
}));
"""
        run = subprocess.run(
            ["node", "--input-type=module", "-e", probe_js],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(run.returncode, 0, f"index.js 行为验证脚本执行失败: {run.stderr}")
        out = json.loads(run.stdout.strip())

        # 电费回路映射校验：1=宿舍照明电, 2=空调动力电
        self.assertIn("宿舍照明用电 (type=1)", out["rechDesc"])
        self.assertIn("空调动力用电 (type=2)", out["rechDesc"])
        self.assertIn("1 为宿舍照明电", out["rechTypeDesc"])
        self.assertIn("2 为空调动力电", out["rechTypeDesc"])
        self.assertIn("照明回路", out["rechRendered1"])
        self.assertIn("空调动力回路", out["rechRendered2"])

        # 校车路线过滤与该路线下一班倒计时校验
        self.assertTrue(out["busFiltered"]["success"])
        self.assertEqual(len(out["busFiltered"]["data"]["routes"]), 1)
        self.assertEqual(out["busFiltered"]["data"]["routes"][0]["id"], "wj_hx")
        self.assertEqual(out["busFiltered"]["data"]["nextBus"], "11:40")
        self.assertEqual(out["busFiltered"]["data"]["countdownMinutes"], 100)
        self.assertIn("11:40", out["busRendered"])
        self.assertIn("100 分钟", out["busRendered"])
        self.assertFalse(out["busInvalid"]["success"])


if __name__ == "__main__":
    unittest.main()

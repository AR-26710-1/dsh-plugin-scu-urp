"""
Issue #606 安全整改专项自动化回归测试脚本（已全面隔离凭据路径，绝不触碰真实 server/.credentials.json）
验证项目：
1. /api/auth/saved-credentials 严禁泄露明文 password 字段 (只允许 hasSaved, username, studentName, authType)
2. 本地 API 安全鉴权中间件拦截效果 (未携带/错误 Token 均返回 401)
3. 免鉴权白名单验证 (/api/status, /api/health 正常放行；/docs, /redoc, /openapi.json 默认鉴权拦截 401，仅 SCU_ENABLE_DOCS=1 免鉴权开放)
4. X-Auth-Token 与 Authorization: Bearer <token> 合法鉴权放行
5. /api/auth/token 本地防跨站来源隔离测试 (第三方恶意 Origin 及 Origin: null 均阻断 403)
6. /api/login 与 /api/auth/login 的 use_saved 后台委托登录参数支持
7. CORS 预检严格收紧（仅放行受信任本地/Webview 来源，且 allow_credentials=False）
8. 全局异常敏感片段脱敏（token=/password=/secret=/ticket=/Bearer/cli_/tkt_ 及主密钥明文）
9. Tauri 桌面端 CSP 与静态样式外链回归校验（防 style-src nonce 覆盖 'unsafe-inline' 导致全站样式失效）
"""
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import requests

# 添加 server 目录到 sys.path
SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from fastapi.testclient import TestClient

import app as app_module
import state
from app import app, cred_store as _exported_cred_store  # 验证向后兼容导出
from auth_security import get_secret_token
from crypto_store import CredentialStore


class TestSecurityRemediations(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # 使用独立临时目录彻底隔离测试用凭据与主密钥，严禁读写或清空真实 server/.credentials.json
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="scu_sec_test_")
        cls._orig_cred_store = state.cred_store
        tmp_root = Path(cls._tmpdir.name)
        cls.test_cred_store = CredentialStore(
            file_path=tmp_root / ".credentials.json",
            master_key_path=tmp_root / ".cred_master.secret",
        )
        state.set_cred_store(cls.test_cred_store)

        cls.client = TestClient(app)
        cls.valid_token = get_secret_token()
        cls.headers_x_token = {"X-Auth-Token": cls.valid_token}
        cls.headers_bearer = {"Authorization": f"Bearer {cls.valid_token}"}
        cls.headers_invalid = {"X-Auth-Token": "invalid_fake_token_123456"}

    @classmethod
    def tearDownClass(cls):
        state.set_cred_store(cls._orig_cred_store)
        cls._tmpdir.cleanup()

    def setUp(self):
        self.test_cred_store.clear_credentials()

    def test_01_exempt_endpoints_without_token(self):
        """测试 1: 免鉴权白名单端点在无 Token 情况下必须正常响应 (非 401)"""
        self.assertIsNotNone(_exported_cred_store)

        r_status = self.client.get("/api/status")
        self.assertEqual(r_status.status_code, 200)
        status_anon = r_status.json()
        self.assertEqual(status_anon.get("status"), "online")
        self.assertFalse(status_anon.get("authenticated"))
        self.assertNotIn("username", status_anon)
        self.assertNotIn("studentName", status_anon)

        # 携带有效主令牌时 /api/status 返回完整状态
        r_status_auth = self.client.get("/api/status", headers=self.headers_x_token)
        self.assertEqual(r_status_auth.status_code, 200)
        self.assertTrue(r_status_auth.json().get("authenticated"))

        r_health = self.client.get("/api/health")
        self.assertEqual(r_health.status_code, 200)
        self.assertEqual(r_health.json().get("status"), "ok")

        # 默认关闭 OpenAPI/Swagger 免鉴权公开访问；携带有效 Token 正常返回 200；SCU_ENABLE_DOCS=1 时免鉴权放行
        for doc_path in ("/openapi.json", "/docs", "/redoc"):
            r_doc_anon = self.client.get(doc_path)
            self.assertEqual(
                r_doc_anon.status_code,
                401,
                f"默认模式下 {doc_path} 未携带 Token 应返回 401，实际: {r_doc_anon.status_code}",
            )

        r_docs_auth = self.client.get("/openapi.json", headers=self.headers_x_token)
        self.assertEqual(r_docs_auth.status_code, 200)

        with mock.patch.dict(os.environ, {"SCU_ENABLE_DOCS": "1"}, clear=False):
            r_docs_public = self.client.get("/openapi.json")
            self.assertEqual(r_docs_public.status_code, 200)

    def test_02_sensitive_endpoints_blocked_without_token(self):
        """测试 2: 敏感端点在无 Token 或错误 Token 时必须返回 401 Unauthorized"""
        sensitive_urls = [
            "/api/auth/saved-credentials",
            "/api/schedule",
            "/api/grades",
            "/api/exams",
            "/api/electricity/status",
            "/api/wfw/card/status",
            "/api/todos",
            "/api/grab/phases",
        ]

        for url in sensitive_urls:
            r_no_token = self.client.get(url)
            self.assertEqual(
                r_no_token.status_code,
                401,
                f"敏感端点 {url} 在未携带 Token 时未返回 401! 状态码: {r_no_token.status_code}",
            )
            self.assertIn("Unauthorized", r_no_token.json().get("detail", ""))

            r_bad_token = self.client.get(url, headers=self.headers_invalid)
            self.assertEqual(
                r_bad_token.status_code,
                401,
                f"敏感端点 {url} 在携带错误 Token 时未返回 401! 状态码: {r_bad_token.status_code}",
            )

    def test_03_saved_credentials_zero_plaintext_password(self):
        """测试 3: /api/auth/saved-credentials 绝对禁止回传明文 password 字段"""
        self.test_cred_store.save_credentials(
            username="2021141440001",
            password="SuperSecretPassword!@#$%",
            remember=True,
            auth_type="unified_sso",
            student_name="测试学生",
        )

        r = self.client.get("/api/auth/saved-credentials", headers=self.headers_x_token)
        self.assertEqual(r.status_code, 200)
        data = r.json()

        self.assertNotIn("password", data, "严重安全漏洞：响应结果中仍包含 password 字段！")
        self.assertTrue(data.get("hasSaved"))
        self.assertEqual(data.get("username"), "2021141440001")
        self.assertEqual(data.get("studentName"), "测试学生")
        self.assertEqual(data.get("authType"), "unified_sso")

        r_bearer = self.client.get("/api/auth/saved-credentials", headers=self.headers_bearer)
        self.assertEqual(r_bearer.status_code, 200)
        self.assertNotIn("password", r_bearer.json())

    def test_04_saved_credentials_when_empty(self):
        """测试 4: 本地无凭据时，/api/auth/saved-credentials 返回脱敏安全空状态"""
        self.test_cred_store.clear_credentials()
        r = self.client.get("/api/auth/saved-credentials", headers=self.headers_x_token)
        self.assertEqual(r.status_code, 200)
        data = r.json()

        self.assertNotIn("password", data)
        self.assertFalse(data.get("hasSaved"))
        self.assertEqual(data.get("username"), "")
        self.assertEqual(data.get("studentName"), "")

    def test_05_login_with_use_saved_credentials(self):
        """测试 5: 登录接口支持 use_saved: true 委托登录，前端不接触明文密码"""
        self.test_cred_store.clear_credentials()
        r_fail = self.client.post(
            "/api/auth/login",
            json={"use_saved": True},
            headers=self.headers_x_token,
        )
        self.assertEqual(r_fail.status_code, 400)
        self.assertIn("未找到本地已保存的登录凭据", r_fail.json().get("detail", ""))

        r_empty = self.client.post(
            "/api/auth/login",
            json={"username": "", "password": "", "use_saved": False},
            headers=self.headers_x_token,
        )
        self.assertEqual(r_empty.status_code, 400)
        self.assertIn("学号或密码不能为空", r_empty.json().get("detail", ""))

    def test_06_auth_token_origin_isolation(self):
        """测试 6: 通用令牌接口停用 + 受信客户端绑定令牌交付（彻底阻断其他本机进程获取通用凭据）"""
        # 1. 无论外部恶意网站、Origin: null、本地网站还是无 Origin 的其他本机进程，均无法通过 GET /api/auth/token 获取通用凭据
        for hdrs in (
            {"Origin": "https://malicious-attacker-site.com"},
            {"Origin": "null"},
            {"Origin": "http://localhost.evil.com"},
            {"Origin": "http://localhost:3000"},
            {},
        ):
            r = self.client.get("/api/auth/token", headers=hdrs)
            self.assertEqual(r.status_code, 403, f"GET /api/auth/token 必须拦截未绑定请求: {hdrs}")
            self.assertNotIn(self.valid_token, r.text)

        # 2. 其他本机进程直接调用 POST /api/auth/client-token（无主密钥）必须被 401 拦截
        r_unauth_issue = self.client.post(
            "/api/auth/client-token",
            json={"clientId": "rogue_process_01", "origin": "http://localhost:3000"},
        )
        self.assertEqual(r_unauth_issue.status_code, 401)

        # 3. 受信宿主持主密钥为受信客户端签发绑定 (clientId, origin) 的短期 cli_* 令牌
        r_issue = self.client.post(
            "/api/auth/client-token",
            json={"clientId": "dsh_trusted_ui_01", "origin": "http://localhost:3000"},
            headers=self.headers_x_token,
        )
        self.assertEqual(r_issue.status_code, 200)
        cli_tok = r_issue.json().get("token", "")
        self.assertTrue(cli_tok.startswith("cli_"))
        self.assertNotEqual(cli_tok, self.valid_token)

        # 4. 绑定客户端在匹配 Origin + X-Client-Id 下正常访问业务接口
        r_ok = self.client.get(
            "/api/auth/saved-credentials",
            headers={
                "X-Auth-Token": cli_tok,
                "X-Client-Id": "dsh_trusted_ui_01",
                "Origin": "http://localhost:3000",
            },
        )
        self.assertEqual(r_ok.status_code, 200)

        # 5. 其他本机进程（无 Origin）或不同 Origin 即使拿到 cli_* 令牌也无法复用
        r_stolen_no_origin = self.client.get(
            "/api/auth/saved-credentials",
            headers={"X-Auth-Token": cli_tok, "X-Client-Id": "dsh_trusted_ui_01"},
        )
        self.assertEqual(r_stolen_no_origin.status_code, 401)

        r_stolen_diff_origin = self.client.get(
            "/api/auth/saved-credentials",
            headers={
                "X-Auth-Token": cli_tok,
                "X-Client-Id": "dsh_trusted_ui_01",
                "Origin": "http://localhost:8888",
            },
        )
        self.assertEqual(r_stolen_diff_origin.status_code, 401)

    def test_07_cors_options_preflight(self):
        """测试 7: CORS OPTIONS 预检仅放行可信源且不返回 allow_credentials=true"""
        r_options = self.client.options(
            "/api/auth/saved-credentials",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "x-auth-token",
            },
        )
        self.assertEqual(r_options.status_code, 200)
        self.assertEqual(r_options.headers.get("access-control-allow-origin"), "http://localhost:3000")
        self.assertNotEqual(r_options.headers.get("access-control-allow-credentials", "").lower(), "true")

        # 恶意外源与 null 源不得被 CORS 放行
        for bad_origin in ("https://malicious-attacker-site.com", "null"):
            r_bad = self.client.options(
                "/api/auth/saved-credentials",
                headers={
                    "Origin": bad_origin,
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "x-auth-token",
                },
            )
            self.assertNotIn("access-control-allow-origin", r_bad.headers)

    def test_08_global_exception_sensitive_redaction(self):
        """测试 8: 全局 500/503/504 异常返回文本严禁泄露敏感令牌、密码或票据"""
        sample = (
            "https://example.edu/login?token=abc987&auth_token=xyz654&password=MySecretPass123"
            "&secret=secVal&ticket=tkt_1234567890abcdef1234 "
            'payload={"password":"JsonPass!1","token":"JsonTok!2"} '
            "Authorization: Bearer bearer_raw_token_999 "
            "ref=cli_1234567890abcdef1234 "
            f"master={self.valid_token}"
        )
        redacted = app_module.sanitize_sensitive_text(sample)
        for leaked in (
            "abc987",
            "xyz654",
            "MySecretPass123",
            "secVal",
            "tkt_1234567890abcdef1234",
            "JsonPass!1",
            "JsonTok!2",
            "bearer_raw_token_999",
            "cli_1234567890abcdef1234",
            self.valid_token,
        ):
            self.assertNotIn(leaked, redacted, f"脱敏结果仍泄露敏感片段: {leaked}")
        self.assertIn("token=***", redacted)
        self.assertIn("password=***", redacted)
        self.assertIn("ticket=***", redacted)
        self.assertIn("Bearer ***", redacted)
        self.assertEqual(
            app_module.sanitize_sensitive_text("普通中文业务错误: 学号格式不正确"),
            "普通中文业务错误: 学号格式不正确",
        )

        # 通过 raise_server_exceptions=False 端到端校验 500 / 503 全局异常处理器脱敏
        safe_client = TestClient(app, raise_server_exceptions=False)
        err_msg = (
            "boom password=MySecretPass123&token=abc987"
            "&ticket=tkt_1234567890abcdef1234"
        )
        with mock.patch.object(
            state.cred_store,
            "load_credentials",
            side_effect=RuntimeError(err_msg),
        ):
            r_500 = safe_client.get("/api/auth/saved-credentials", headers=self.headers_x_token)
        self.assertEqual(r_500.status_code, 500)
        detail_500 = r_500.json().get("detail", "")
        self.assertIn("password=***", detail_500)
        self.assertIn("token=***", detail_500)
        self.assertIn("ticket=***", detail_500)
        self.assertNotIn("MySecretPass123", detail_500)
        self.assertNotIn("abc987", detail_500)
        self.assertNotIn("tkt_1234567890abcdef1234", detail_500)

        with mock.patch.object(
            state.cred_store,
            "load_credentials",
            side_effect=requests.exceptions.ConnectionError(err_msg),
        ):
            r_503 = safe_client.get("/api/auth/saved-credentials", headers=self.headers_x_token)
        self.assertEqual(r_503.status_code, 503)
        detail_503 = r_503.json().get("detail", "")
        self.assertIn("password=***", detail_503)
        self.assertIn("token=***", detail_503)
        self.assertIn("ticket=***", detail_503)
        self.assertNotIn("MySecretPass123", detail_503)
        self.assertNotIn("abc987", detail_503)
        self.assertNotIn("tkt_1234567890abcdef1234", detail_503)

    def test_09_tauri_csp_and_dist_web_external_base_css(self):
        """测试 9: Tauri CSP 配置防 style-src 自动 nonce 破坏全站样式，且 dist-web/index.html 零内联 <style>"""
        repo_root = SERVER_DIR.parent
        tauri_conf_path = repo_root / "src-tauri" / "tauri.conf.json"
        self.assertTrue(tauri_conf_path.is_file(), f"缺少 Tauri 配置文件: {tauri_conf_path}")

        tauri_conf = json.loads(tauri_conf_path.read_text(encoding="utf-8"))
        security = tauri_conf.get("app", {}).get("security", {})
        csp = security.get("csp", "")
        self.assertIsInstance(csp, str)

        # 按指令拆分 CSP，避免不同指令之间误匹配
        directives = {}
        for part in csp.split(";"):
            part = part.strip()
            if not part:
                continue
            tokens = part.split()
            directives[tokens[0].lower()] = tokens[1:]

        # a) 校验 script-src 严格保持 'self'（不含 'unsafe-inline' / 'unsafe-eval'），style-src 含 'self' 'unsafe-inline'
        self.assertIn("script-src", directives, "CSP 必须显式配置 script-src")
        script_src = directives["script-src"]
        self.assertIn("'self'", script_src)
        self.assertNotIn("'unsafe-inline'", script_src)
        self.assertNotIn("'unsafe-eval'", script_src)
        self.assertIn("script-src 'self'", csp)

        self.assertIn("style-src", directives, "CSP 必须显式配置 style-src")
        style_src = directives["style-src"]
        self.assertIn("'self'", style_src)
        self.assertIn("'unsafe-inline'", style_src)
        self.assertIn("style-src 'self' 'unsafe-inline'", csp)

        # b) 校验 dangerousDisableAssetCspModification 仅豁免 style-src，绝不豁免 script-src
        disabled_csp_mod = security.get("dangerousDisableAssetCspModification")
        self.assertIsInstance(
            disabled_csp_mod,
            list,
            "app.security.dangerousDisableAssetCspModification 必须为列表",
        )
        self.assertIn("style-src", disabled_csp_mod)
        self.assertNotIn("script-src", disabled_csp_mod)

        # c) 校验 dist-web/index.html 不含内联 <style 标签，正确外链 ./base.css 与 ./app.js，且 base.css 非空
        dist_web_dir = repo_root / "dist-web"
        index_html_path = dist_web_dir / "index.html"
        base_css_path = dist_web_dir / "base.css"

        self.assertTrue(index_html_path.is_file(), f"缺少构建产物: {index_html_path}")
        index_html = index_html_path.read_text(encoding="utf-8")
        self.assertIsNone(
            re.search(r"<style\b", index_html, re.IGNORECASE),
            "dist-web/index.html 不得包含内联 <style> 标签（会触发 Tauri style-src nonce 注入）",
        )
        self.assertIn("./base.css", index_html)
        self.assertIn("./app.js", index_html)

        self.assertTrue(base_css_path.is_file(), f"缺少外链基础样式文件: {base_css_path}")
        base_css = base_css_path.read_text(encoding="utf-8").strip()
        self.assertTrue(len(base_css) > 0, "dist-web/base.css 必须非空")


if __name__ == "__main__":
    unittest.main()

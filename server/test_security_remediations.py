"""
Issue #606 安全整改专项自动化回归测试脚本
验证项目：
1. /api/auth/saved-credentials 严禁泄露明文 password 字段 (只允许 hasSaved, username, studentName, authType)
2. 本地 API 安全鉴权中间件拦截效果 (未携带/错误 Token 均返回 401)
3. 免鉴权白名单验证 (/api/status, /api/health, /docs, /openapi.json 正常放行)
4. X-Auth-Token 与 Authorization: Bearer <token> 合法鉴权放行
5. /api/auth/token 本地防跨站来源隔离测试 (第三方恶意 Origin 阻断 403)
6. /api/login 与 /api/auth/login 的 use_saved 后台委托登录参数支持
"""
import sys
import os
import unittest
from pathlib import Path

# 添加 server 目录到 sys.path
SERVER_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SERVER_DIR))

from fastapi.testclient import TestClient
from app import app, cred_store
from auth_security import get_secret_token, verify_token


class TestSecurityRemediations(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app)
        cls.valid_token = get_secret_token()
        cls.headers_x_token = {"X-Auth-Token": cls.valid_token}
        cls.headers_bearer = {"Authorization": f"Bearer {cls.valid_token}"}
        cls.headers_invalid = {"X-Auth-Token": "invalid_fake_token_123456"}

    def test_01_exempt_endpoints_without_token(self):
        """测试 1: 免鉴权白名单端点在无 Token 情况下必须正常响应 (非 401)"""
        # /api/status
        r_status = self.client.get("/api/status")
        self.assertEqual(r_status.status_code, 200)
        self.assertEqual(r_status.json().get("status"), "online")

        # /api/health
        r_health = self.client.get("/api/health")
        self.assertEqual(r_health.status_code, 200)
        self.assertEqual(r_health.json().get("status"), "ok")

        # /openapi.json
        r_docs = self.client.get("/openapi.json")
        self.assertEqual(r_docs.status_code, 200)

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
            # 无 Token
            r_no_token = self.client.get(url)
            self.assertEqual(
                r_no_token.status_code,
                401,
                f"敏感端点 {url} 在未携带 Token 时未返回 401! 状态码: {r_no_token.status_code}",
            )
            self.assertIn("Unauthorized", r_no_token.json().get("detail", ""))

            # 错误 Token
            r_bad_token = self.client.get(url, headers=self.headers_invalid)
            self.assertEqual(
                r_bad_token.status_code,
                401,
                f"敏感端点 {url} 在携带错误 Token 时未返回 401! 状态码: {r_bad_token.status_code}",
            )

    def test_03_saved_credentials_zero_plaintext_password(self):
        """测试 3: /api/auth/saved-credentials 绝对禁止回传明文 password 字段"""
        # 保存一份测试凭据 (包含明文密码)
        cred_store.save_credentials(
            username="2021141440001",
            password="SuperSecretPassword!@#$%",
            remember=True,
            auth_type="unified_sso",
            student_name="测试学生",
        )

        try:
            # 携带有效 X-Auth-Token 请求
            r = self.client.get("/api/auth/saved-credentials", headers=self.headers_x_token)
            self.assertEqual(r.status_code, 200)
            data = r.json()

            # 核心断言：绝对不能含有 password 字段！
            self.assertNotIn("password", data, "严重安全漏洞：响应结果中仍包含 password 字段！")

            # 校验允许的安全元数据
            self.assertTrue(data.get("hasSaved"))
            self.assertEqual(data.get("username"), "2021141440001")
            self.assertEqual(data.get("studentName"), "测试学生")
            self.assertEqual(data.get("authType"), "unified_sso")

            # 同样测试 Authorization: Bearer <token> 鉴权方式
            r_bearer = self.client.get("/api/auth/saved-credentials", headers=self.headers_bearer)
            self.assertEqual(r_bearer.status_code, 200)
            self.assertNotIn("password", r_bearer.json())

        finally:
            # 清除测试凭据
            cred_store.clear_credentials()

    def test_04_saved_credentials_when_empty(self):
        """测试 4: 本地无凭据时，/api/auth/saved-credentials 返回脱敏安全空状态"""
        cred_store.clear_credentials()
        r = self.client.get("/api/auth/saved-credentials", headers=self.headers_x_token)
        self.assertEqual(r.status_code, 200)
        data = r.json()

        self.assertNotIn("password", data)
        self.assertFalse(data.get("hasSaved"))
        self.assertEqual(data.get("username"), "")
        self.assertEqual(data.get("studentName"), "")

    def test_05_login_with_use_saved_credentials(self):
        """测试 5: 登录接口支持 use_saved: true 委托登录，前端不接触明文密码"""
        # 1. 模拟未保存凭据时调用 use_saved: true
        cred_store.clear_credentials()
        r_fail = self.client.post(
            "/api/auth/login",
            json={"use_saved": True},
            headers=self.headers_x_token,
        )
        self.assertEqual(r_fail.status_code, 400)
        self.assertIn("未找到本地已保存的登录凭据", r_fail.json().get("detail", ""))

        # 2. 模拟常规登录缺少账号密码
        r_empty = self.client.post(
            "/api/auth/login",
            json={"username": "", "password": "", "use_saved": False},
            headers=self.headers_x_token,
        )
        self.assertEqual(r_empty.status_code, 400)
        self.assertIn("学号或密码不能为空", r_empty.json().get("detail", ""))

    def test_06_auth_token_origin_isolation(self):
        """测试 6: /api/auth/token 接口来源防护 (严禁外部 Origin 跨站窃取 Token)"""
        # 来自未知外部恶意网页的跨域请求 (带恶意外源 Origin)
        r_evil = self.client.get("/api/auth/token", headers={"Origin": "https://malicious-attacker-site.com"})
        self.assertEqual(r_evil.status_code, 403, "严重安全漏洞：外部恶意网站竟能读取本地 Secret Token！")

        # 本地可信 Webview / 本地回环请求
        r_local = self.client.get("/api/auth/token", headers={"Origin": "http://localhost:3000"})
        self.assertEqual(r_local.status_code, 200)
        self.assertEqual(r_local.json().get("token"), self.valid_token)

        # 无 Origin 的本地客户端 (如 Node.js / CLI 脚本)
        r_no_origin = self.client.get("/api/auth/token")
        self.assertEqual(r_no_origin.status_code, 200)
        self.assertEqual(r_no_origin.json().get("token"), self.valid_token)

    def test_07_cors_options_preflight(self):
        """测试 7: CORS OPTIONS 预检请求不受鉴权拦截，正常返回 200 及放行 Header"""
        r_options = self.client.options(
            "/api/auth/saved-credentials",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "x-auth-token",
            },
        )
        self.assertEqual(r_options.status_code, 200)


if __name__ == "__main__":
    unittest.main()

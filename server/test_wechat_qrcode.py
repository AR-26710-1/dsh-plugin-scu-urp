"""
川大统一身份认证微信扫码登录 (scdxwechat + 微信开放平台 OAuth2) 单元测试
"""
import os
import sys
import time
import unittest
from unittest.mock import MagicMock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from auth_hub import SCUUnifiedAuthHub


class _FakeResponse:
    def __init__(self, status_code=200, text="", content=b"", json_data=None, headers=None, url=""):
        self.status_code = status_code
        self.text = text
        self.content = content if content else text.encode("utf-8")
        self._json = json_data
        self.headers = headers or {}
        self.url = url

    def json(self):
        return self._json

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class TestWechatQrCodeAuth(unittest.TestCase):
    def tearDown(self):
        pass

    def test_01_start_and_poll_full_lifecycle_login_access(self):
        """验证 408(等待) -> 404(已扫码，透传 last=404) -> 405(确认) -> 302 loginAccess?access_token 完整链路"""
        hub = SCUUnifiedAuthHub()
        fake_id_session = MagicMock()
        fake_wx_session = MagicMock()

        def id_get(url, **kwargs):
            if "authenticate/wechat/login_scdxwechat" in url:
                return _FakeResponse(json_data={
                    "success": True,
                    "code": "200",
                    "data": {
                        "appId": "wxbaa7a2e5a2b2c1c1",
                        "redirectUrl": "https://id.scu.edu.cn/api/public/bff/v1.2/authenticate/wechat/callback",
                        "enterpriseAuthId": "scdxwechat",
                        "state": "state_abc_123",
                    },
                })
            if "/frontend/login" in url:
                return _FakeResponse(text='window.idaas = { client_id: "test_client_id_001" }')
            if "authenticate/wechat/callback" in url:
                self.assertIn("enterpriseAuthId=scdxwechat__test_client_id_001", url)
                self.assertIn("code=wx_code_999", url)
                self.assertIn("state=state_abc_123", url)
                return _FakeResponse(
                    status_code=302,
                    headers={"Location": "https://id.scu.edu.cn/frontend/login#/loginAccess?access_token=idaas_tok_xyz"},
                    url=url,
                )
            raise AssertionError(f"Unexpected id_session URL: {url}")

        lp_calls = []

        def wx_get(url, **kwargs):
            if "open.weixin.qq.com/connect/qrconnect" in url:
                self.assertIn("appid=wxbaa7a2e5a2b2c1c1", url)
                self.assertIn("scope=snsapi_login", url)
                return _FakeResponse(text='<script>window.usenewdomain=true;</script><img src="/connect/qrcode/021mockuuid999"/>')
            if "open.weixin.qq.com/connect/qrcode/021mockuuid999" in url:
                return _FakeResponse(content=b"\xff\xd8\xff\xe0FAKEJPEG", headers={"Content-Type": "image/jpeg"})
            if "lp.open.weixin.qq.com/connect/l/qrconnect" in url:
                lp_calls.append(url)
                idx = len(lp_calls)
                if idx == 1:
                    return _FakeResponse(text="window.wx_errcode=408;window.wx_code='';")
                if idx == 2:
                    return _FakeResponse(text="window.wx_errcode=404;window.wx_code='';")
                self.assertIn("last=404", url)
                return _FakeResponse(text="window.wx_errcode=405;window.wx_code='wx_code_999';")
            raise AssertionError(f"Unexpected wx_session URL: {url}")

        fake_id_session.get.side_effect = id_get
        fake_wx_session.get.side_effect = wx_get
        hub._create_session = lambda: fake_id_session
        hub._create_wx_session = lambda: fake_wx_session

        try:
            qr = hub.start_qrcode_session()
            self.assertEqual(qr["code"], "021mockuuid999")
            self.assertEqual(qr["provider"], "wechat")
            self.assertTrue(qr["qrcode"].startswith("data:image/jpeg;base64,"))

            # 等待后台状态机流转到 SUCCESS
            seen_states = set()
            final = None
            deadline = time.time() + 5.0
            while time.time() < deadline:
                st, msg, tok = hub.check_qrcode_status("021mockuuid999")
                seen_states.add(st)
                if st == "SUCCESS":
                    final = (st, msg, tok)
                    break
                time.sleep(0.05)

            self.assertIsNotNone(final, f"未能进入 SUCCESS，已见状态: {seen_states}")
            self.assertEqual(final[2], "idaas_tok_xyz")
            # 消费后该 code 应已被移除
            st2, _, tok2 = hub.check_qrcode_status("021mockuuid999")
            self.assertEqual(st2, "EXPIRED")
            self.assertIsNone(tok2)
        finally:
            hub.stop_all_qrcode_sessions()

    def test_02_exchange_callback_variants(self):
        """验证 wechatCallback、未绑定微信、以及错误 HTML 回调解析"""
        hub = SCUUnifiedAuthHub()

        # 1) wechatCallback?authSuccess=true&accessToken=...
        s1 = MagicMock()
        s1.get.return_value = _FakeResponse(
            status_code=302,
            headers={
                "Location": "https://id.scu.edu.cn/frontend/login#/wechatCallback?authSuccess=true&needBind=false&accessToken=tok_cb_456"
            },
        )
        ok, _, tok = hub._exchange_wechat_callback(
            s1, "https://id.scu.edu.cn/api/public/bff/v1.2/authenticate/wechat/callback",
            "scdxwechat", "cid", "wxcode", "st",
        )
        self.assertTrue(ok)
        self.assertEqual(tok, "tok_cb_456")

        # 2) needBind=true 未绑定微信
        s2 = MagicMock()
        s2.get.return_value = _FakeResponse(
            status_code=302,
            headers={
                "Location": "https://id.scu.edu.cn/frontend/login#/wechatCallback?authSuccess=true&needBind=true"
            },
        )
        ok2, msg2, tok2 = hub._exchange_wechat_callback(
            s2, "https://id.scu.edu.cn/api/public/bff/v1.2/authenticate/wechat/callback",
            "scdxwechat", "cid", "wxcode", "st",
        )
        self.assertFalse(ok2)
        self.assertIsNone(tok2)
        self.assertIn("尚未绑定", msg2)

        # 3) HTML 报错页面提取
        s3 = MagicMock()
        s3.get.return_value = _FakeResponse(
            status_code=200,
            text="<div>微信扫码登录错误信息: 获取微信响应失败, 获取'access_token' 失败</div>",
        )
        ok3, msg3, tok3 = hub._exchange_wechat_callback(
            s3, "https://id.scu.edu.cn/api/public/bff/v1.2/authenticate/wechat/callback",
            "scdxwechat", "cid", "badcode", "st",
        )
        self.assertFalse(ok3)
        self.assertIsNone(tok3)
        self.assertIn("获取微信响应失败", msg3)

    def test_03_cancel_and_expire_status(self):
        """验证微信端 403 取消与 402 过期状态"""
        for wx_code_num, expected_status in [(403, "CANCELLED"), (402, "EXPIRED")]:
            hub = SCUUnifiedAuthHub()
            fake_id = MagicMock()
            fake_wx = MagicMock()
            fake_id.get.side_effect = [
                _FakeResponse(json_data={
                    "data": {
                        "appId": "wxbaa7a2e5a2b2c1c1",
                        "redirectUrl": "https://id.scu.edu.cn/api/public/bff/v1.2/authenticate/wechat/callback",
                        "enterpriseAuthId": "scdxwechat",
                        "state": "st1",
                    }
                }),
                _FakeResponse(text='client_id: "cid1"'),
            ]
            fake_wx.get.side_effect = [
                _FakeResponse(text='<img src="/connect/qrcode/021canceltest"/>'),
                _FakeResponse(content=b"\xff\xd8\xff\xe0JPG", headers={"Content-Type": "image/jpeg"}),
                _FakeResponse(text=f"window.wx_errcode={wx_code_num};window.wx_code='';"),
            ]
            hub._create_session = lambda: fake_id
            hub._create_wx_session = lambda: fake_wx
            try:
                hub.start_qrcode_session()
                deadline = time.time() + 3.0
                got = None
                while time.time() < deadline:
                    st, _, _ = hub.check_qrcode_status("021canceltest")
                    if st == expected_status:
                        got = st
                        break
                    time.sleep(0.05)
                self.assertEqual(got, expected_status)
            finally:
                hub.stop_all_qrcode_sessions()


if __name__ == "__main__":
    unittest.main()

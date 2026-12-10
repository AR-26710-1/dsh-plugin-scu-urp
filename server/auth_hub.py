"""
四川大学竹云 IDaaS 统一身份认证中枢 (Auth Hub)
统一调度四川大学综合教务系统 (URP) 与宿舍电费系统 (SCU Electricity) 的统一身份认证。

核心能力：
1. 统一身份认证密码登录 (国密 SM2 非对称加密 + 本地 ddddocr 自动秒级识别验证码)
2. 统一身份认证微信扫码登录 (川大竹云 IDaaS `scdxwechat` + 微信开放平台 OAuth2 `qrconnect` 扫码授权)
3. 统一凭据派发 (Ticket Dispatching)：
   - 教务处会话激活 (application_key=scdxplugin_jwt23)
   - 电费系统会话激活 (application_key=scdxplugin_cas_apereo17)
4. 零二次登录：一次认证，教务与电费双系统同时就绪
"""
import os
import sys
import io
import time
import json
import re
import base64
import threading
import urllib.parse
from typing import Dict, Any, Optional, Tuple, List

import requests
from requests.adapters import HTTPAdapter
from gmssl import sm2

from ocr_service import get_ocr

_RE_NON_ALNUM = re.compile(r"[^a-zA-Z0-9]")
_RE_GO_URL = re.compile(r'var goUrl = "(.*?)";')
_RE_SP_CODE = re.compile(r'sp_code=([^&"\']+)')
_RE_APP_KEY = re.compile(r'application_key=([a-zA-Z0-9_-]+)')
_RE_USER_NAME = re.compile(r'class="userName"[^>]*>([^<]+)<')
_RE_STUDENT_ID = re.compile(r'(\d{13})')
_RE_CUS_NO_JS = re.compile(r"var cusNo\s*=\s*'([^']*)'")
_RE_CUS_NO_HTML = re.compile(r'id="cusNo"[^>]*value="([^"]*)"')
_RE_CUS_NAME_JS = re.compile(r"var cusName\s*=\s*'([^']*)'")
_RE_CUS_NAME_HTML = re.compile(r'id="cusName"[^>]*value="([^"]*)"')
_RE_IDAAS_CLIENT_ID = re.compile(r'client_id\s*:\s*["\']([a-zA-Z0-9_-]+)["\']')
_RE_WX_QR_UUID = re.compile(r'/connect/qrcode/([a-zA-Z0-9_-]+)')
_RE_WX_ERRCODE = re.compile(r'wx_errcode\s*=\s*(\d+)')
_RE_WX_CODE = re.compile(r"wx_code\s*=\s*['\"]([^'\"]*)['\"]")
_RE_WX_USENEWDOMAIN = re.compile(r'usenewdomain\s*=\s*(true|false|1|0)', re.I)
_RE_TOKEN_INLINE = re.compile(r'(?:access_token|accessToken)=([a-zA-Z0-9._~+/=-]+)')
_RE_WX_ERR_TEXT = re.compile(r'微信扫码登录错误信息\s*[:：]\s*([^<\r\n]+)')
_RE_HTML_TAGS = re.compile(r'<[^>]+>')


class SCUUnifiedAuthHub:
    BASE_IDSCU = "https://id.scu.edu.cn"
    BASE_PAYAPP = "https://payapp.scu.edu.cn"
    BASE_URP = "http://zhjw.scu.edu.cn"
    
    CLIENT_ID = "1371cbeda563697537f28d99b4744a973uDKtgYqL5B"
    ENTERPRISE_ID = "scdx"
    WECHAT_AUTH_ID = "scdxwechat"
    QR_EXPIRE_SECONDS = 240
    MAX_QR_SESSIONS = 5
    
    URP_APP_KEY = "scdxplugin_jwt23"
    ELE_APP_KEY = "scdxplugin_cas_apereo17"

    UA = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )

    def __init__(self):
        self._ocr_instance = None
        self._sso_sessions: Dict[str, Dict[str, Any]] = {}
        self._sso_lock = threading.Lock()
        self._cached_client_id: Optional[str] = None
        self._client_id_fetched_at: float = 0.0

    @property
    def ocr(self):
        """共享全局懒加载 OCR 引擎"""
        return get_ocr()

    def _create_session(self) -> requests.Session:
        s = requests.Session()
        s.trust_env = False  # 防止被全局代理劫持
        adapter = HTTPAdapter(pool_connections=16, pool_maxsize=32)
        s.mount("https://", adapter)
        s.mount("http://", adapter)
        s.headers.update({
            "User-Agent": self.UA,
            "Referer": f"{self.BASE_IDSCU}/frontend/login",
            "Origin": self.BASE_IDSCU
        })
        return s

    def sm2_encrypt_password(self, public_key_b64: str, password: str) -> str:
        """
        竹云 IDaaS 国密 SM2 标准加密算法
        C1C2C3 模式 (mode=0)，拼接 04 非压缩前缀并转 Base64 字符串
        """
        pub_bytes = base64.b64decode(public_key_b64)
        pub_hex = pub_bytes.hex()

        crypt = sm2.CryptSM2(public_key=pub_hex, private_key=None, mode=0)
        enc = crypt.encrypt(password.encode("utf-8"))

        if not enc.startswith(b"\x04"):
            enc = b"\x04" + enc

        return base64.b64encode(enc).decode("ascii")

    def login_by_password(self, username: str, password: str, max_retries: int = 4) -> str:
        """
        统一认证：账号密码登录 (国密 SM2 加密 + 本地 ddddocr 自动验证码识别)
        成功后返回竹云 IDaaS 的 access_token
        """
        s = self._create_session()
        
        # 1. 获取动态 SM2 公钥
        sm2_url = f"{self.BASE_IDSCU}/api/public/bff/v1.2/sm2_key"
        headers = {
            "Referer": f"{self.BASE_IDSCU}/frontend/login",
            "Origin": self.BASE_IDSCU,
            "Content-Type": "application/json"
        }
        r_key = s.post(sm2_url, headers=headers, json={}, timeout=10)
        key_data = r_key.json()
        if not key_data.get("success"):
            raise RuntimeError(f"获取统一认证 SM2 密钥失败: {key_data.get('message', '未知错误')}")

        pub_key = key_data["data"]["publicKey"]
        sm2_code = key_data["data"]["code"]
        encrypted_pwd = self.sm2_encrypt_password(pub_key, password)

        # 2. 带重试的自动识别验证码与登录提交
        for attempt in range(max_retries):
            # 获取图形验证码
            cap_url = f"{self.BASE_IDSCU}/api/public/bff/v1.2/one_time_login/captcha?enterpriseId={self.ENTERPRISE_ID}"
            r_cap = s.get(cap_url, headers=headers, timeout=10)
            cap_json = r_cap.json()
            cap_code = cap_json.get("data", {}).get("code", "")
            cap_b64 = cap_json.get("data", {}).get("captcha", "")

            cap_text = ""
            if self.ocr:
                try:
                    raw_text = self.ocr.classification(base64.b64decode(cap_b64))
                    cap_text = _RE_NON_ALNUM.sub("", raw_text)
                except Exception as e:
                    print(f"[AuthHub] 验证码自动识别异常: {e}")
            
            if not cap_text:
                cap_text = "0000"

            # 提交认证
            login_payload = {
                "client_id": self.CLIENT_ID,
                "grant_type": "password",
                "scope": "read",
                "username": username.strip(),
                "password": encrypted_pwd,
                "_enterprise_id": self.ENTERPRISE_ID,
                "sm2_code": sm2_code,
                "cap_code": cap_code,
                "cap_text": cap_text,
                "deviceId": ""
            }

            login_url = f"{self.BASE_IDSCU}/api/public/bff/v1.2/rest_token"
            r_login = s.post(login_url, headers=headers, json=login_payload, timeout=12)
            login_res = r_login.json()
            code = str(login_res.get("code", ""))

            if code == "200":
                access_token = login_res.get("data", {}).get("access_token")
                if not access_token:
                    raise RuntimeError("统一认证登录成功但未下发 access_token")
                return access_token

            # 处理失败分支
            msg = login_res.get("message", "")
            err_desc = login_res.get("data", {}).get("error_description", "")
            if "invalid_captcha" in msg or "invalid_captcha" in err_desc:
                # 验证码识别有偏差，自动重试
                time.sleep(0.3)
                continue
            elif "invalid_password" in err_desc or "Bad credentials" in msg:
                raise RuntimeError("学号或统一身份认证密码错误，请核对！")
            elif "login_failed_will_lock_" in err_desc:
                lock_parts = err_desc.replace("login_failed_will_lock_", "").split("_")
                progress = f"{lock_parts[0]}/{lock_parts[1]}" if len(lock_parts) == 2 else ""
                raise RuntimeError(
                    f"学号或统一身份认证密码错误（错误计数 {progress}，连续错满 5 次将临时锁定；若修改过密码请重新输入，或切换「微信扫码」免密登录）"
                )
            elif "locked" in err_desc.lower() or "lock" in msg.lower():
                raise RuntimeError("统一身份认证账号当前已被临时锁定，请稍后再试或使用「微信扫码」登录")
            else:
                err_detail = err_desc or msg or "未知认证错误"
                raise RuntimeError(f"统一身份认证失败: {err_detail} (错误码: {code})")

        raise RuntimeError("验证码连续识别未通过，请稍后重试。")

    def _create_wx_session(self, use_env_proxy: bool = False) -> requests.Session:
        """创建请求微信开放平台专用的 HTTP 会话"""
        s = requests.Session()
        s.trust_env = bool(use_env_proxy)
        adapter = HTTPAdapter(pool_connections=8, pool_maxsize=16)
        s.mount("https://", adapter)
        s.mount("http://", adapter)
        s.headers.update({
            "User-Agent": self.UA,
            "Referer": "https://open.weixin.qq.com/",
        })
        return s

    def _get_idaas_client_id(self, session: requests.Session) -> str:
        """动态获取川大统一身份认证前端的 client_id（缓存 1 小时，失败回退默认值）"""
        now = time.monotonic()
        if self._cached_client_id and (now - self._client_id_fetched_at) < 3600:
            return self._cached_client_id
        try:
            r = session.get(f"{self.BASE_IDSCU}/frontend/login", timeout=8)
            m = _RE_IDAAS_CLIENT_ID.search(r.text)
            if m:
                self._cached_client_id = m.group(1)
                self._client_id_fetched_at = now
                return self._cached_client_id
        except Exception:
            pass
        return self.CLIENT_ID

    def _cleanup_qr_sessions_locked(self) -> None:
        """清理过期或超出上限的微信扫码会话（调用方需持有 _sso_lock）"""
        now = time.time()
        expired_codes = [
            k for k, v in self._sso_sessions.items()
            if (now - v.get("created_at", 0)) > self.QR_EXPIRE_SECONDS
        ]
        for k in expired_codes:
            rec = self._sso_sessions.pop(k, None)
            if rec:
                rec["stop_event"].set()
                try:
                    rec["wx_session"].close()
                except Exception:
                    pass

        # 防止并发刷新导致后台长轮询线程堆积
        while len(self._sso_sessions) >= self.MAX_QR_SESSIONS:
            oldest_key = min(
                self._sso_sessions.keys(),
                key=lambda k: self._sso_sessions[k].get("created_at", 0),
            )
            rec = self._sso_sessions.pop(oldest_key, None)
            if rec:
                rec["stop_event"].set()
                try:
                    rec["wx_session"].close()
                except Exception:
                    pass

    def stop_all_qrcode_sessions(self) -> None:
        """停止并清理所有活跃的扫码会话与后台轮询线程"""
        with self._sso_lock:
            records = list(self._sso_sessions.values())
            self._sso_sessions.clear()
        for rec in records:
            rec["stop_event"].set()
            try:
                rec["wx_session"].close()
            except Exception:
                pass

    @staticmethod
    def _extract_callback_params(url_str: str) -> Dict[str, str]:
        """从回调跳转 URL 的 query 与 hash fragment query 中统一提取参数"""
        params: Dict[str, str] = {}
        if not url_str:
            return params
        parsed = urllib.parse.urlparse(url_str)
        for k, vals in urllib.parse.parse_qs(parsed.query, keep_blank_values=True).items():
            if vals:
                params[k] = vals[0]
        if parsed.fragment and "?" in parsed.fragment:
            frag_query = parsed.fragment.split("?", 1)[1]
            for k, vals in urllib.parse.parse_qs(frag_query, keep_blank_values=True).items():
                if vals:
                    params[k] = vals[0]
        return params

    def _exchange_wechat_callback(
        self,
        id_session: requests.Session,
        redirect_url: str,
        enterprise_auth_id: str,
        client_id: str,
        wx_code: str,
        state_token: str,
    ) -> Tuple[bool, str, Optional[str]]:
        """
        使用微信扫码确认获得的 wx_code 请求川大统一身份认证回调接口，兑换 IDaaS access_token。
        兼容 /loginAccess?access_token=... 与 /wechatCallback?authSuccess=true&accessToken=... 两种跳转格式。
        """
        sep = "&" if "?" in redirect_url else "?"
        cb_url = (
            f"{redirect_url}{sep}enterpriseAuthId={urllib.parse.quote(enterprise_auth_id)}__{urllib.parse.quote(client_id)}"
            f"&code={urllib.parse.quote(wx_code)}&state={urllib.parse.quote(state_token)}"
        )

        cur_url = cb_url
        last_html = ""
        for _ in range(5):
            r = id_session.get(
                cur_url,
                allow_redirects=False,
                timeout=15,
                headers={"Referer": "https://open.weixin.qq.com/"},
            )
            loc = r.headers.get("Location", "")
            check_urls = [loc, r.url] if loc else [r.url]
            for u in check_urls:
                params = self._extract_callback_params(u)
                need_bind = str(params.get("needBind", "")).lower() == "true"
                if need_bind or "/adapterBind" in u or "/wechatBind" in u:
                    return (
                        False,
                        "该微信号尚未绑定四川大学统一身份认证账号，请先在川大统一认证官网绑定微信，或切换「统一认证」使用学号密码登录。",
                        None,
                    )
                token = params.get("access_token") or params.get("accessToken")
                if token:
                    return True, "微信扫码认证成功！", token
                err_msg = params.get("errorMessage") or params.get("message")
                if err_msg and str(params.get("authSuccess", "")).lower() == "false":
                    return False, f"微信扫码认证失败：{err_msg}", None

            if r.status_code in (301, 302, 303, 307, 308) and loc:
                cur_url = urllib.parse.urljoin(cur_url, loc)
                continue

            last_html = r.text or ""
            break

        # 兜底：检查 200 HTML 页面中是否含内联跳转 token 或错误提示
        if last_html:
            m_tok = _RE_TOKEN_INLINE.search(last_html)
            if m_tok:
                return True, "微信扫码认证成功！", urllib.parse.unquote(m_tok.group(1))
            if "needBind=true" in last_html or "adapterBind" in last_html:
                return (
                    False,
                    "该微信号尚未绑定四川大学统一身份认证账号，请先在川大统一认证官网绑定微信，或切换「统一认证」使用学号密码登录。",
                    None,
                )
            m_err = _RE_WX_ERR_TEXT.search(last_html)
            if m_err:
                clean_err = _RE_HTML_TAGS.sub("", m_err.group(1)).strip()
                return False, f"微信扫码认证失败：{clean_err}", None

        return False, "微信已确认授权，但川大统一认证未返回有效登录令牌，请刷新重试或改用学号密码登录。", None

    def _wx_qrcode_poll_worker(self, code: str) -> None:
        """
        后台守护线程：严格按微信开放平台 qrconnect 长轮询协议监听扫码状态
        - 408: 等待扫码
        - 404: 已扫码，等待手机端确认（携带 last=404 继续长轮询）
        - 405: 已确认授权，携带 wx_code 向川大回调换取 access_token
        - 403: 用户在手机微信端取消登录
        - 402 / 500: 二维码过期或失效
        """
        with self._sso_lock:
            rec = self._sso_sessions.get(code)
            if not rec:
                return
            stop_event: threading.Event = rec["stop_event"]
            wx_session: requests.Session = rec["wx_session"]
            id_session: requests.Session = rec["id_session"]
            lp_host: str = rec["lp_host"]
            redirect_url: str = rec["redirect_url"]
            enterprise_auth_id: str = rec["enterprise_auth_id"]
            client_id: str = rec["client_id"]
            state_token: str = rec["state"]
            created_at: float = rec["created_at"]

        last_code = ""
        consecutive_errors = 0

        while not stop_event.is_set():
            if time.time() - created_at > self.QR_EXPIRE_SECONDS:
                with self._sso_lock:
                    cur = self._sso_sessions.get(code)
                    if cur and cur["status"] not in ("SUCCESS", "ERROR"):
                        cur["status"] = "EXPIRED"
                        cur["message"] = "二维码已超时，请点击刷新"
                break

            lp_url = f"{lp_host}/connect/l/qrconnect?uuid={urllib.parse.quote(code)}"
            if last_code:
                lp_url += f"&last={last_code}"
            lp_url += f"&_={int(time.time() * 1000)}"

            try:
                r = wx_session.get(lp_url, timeout=30)
                consecutive_errors = 0
            except requests.exceptions.Timeout:
                continue
            except Exception as e:
                if stop_event.is_set():
                    break
                consecutive_errors += 1
                if consecutive_errors >= 5:
                    with self._sso_lock:
                        cur = self._sso_sessions.get(code)
                        if cur and cur["status"] not in ("SUCCESS", "ERROR"):
                            cur["status"] = "ERROR"
                            cur["message"] = f"微信扫码状态监听异常：{str(e)}"
                    break
                stop_event.wait(1.5)
                continue

            body = r.text or ""
            m_err = _RE_WX_ERRCODE.search(body)
            if not m_err:
                stop_event.wait(1.5)
                continue

            errcode = int(m_err.group(1))
            if errcode == 408:
                # 仍在等待扫码
                stop_event.wait(0.8)
            elif errcode == 404:
                # 已扫码，等待微信端点击确认
                last_code = "404"
                with self._sso_lock:
                    cur = self._sso_sessions.get(code)
                    if cur and cur["status"] not in ("SUCCESS", "ERROR"):
                        cur["status"] = "SCANNED"
                        cur["message"] = "已扫码，请在手机微信中点击「确认登录」..."
                stop_event.wait(0.1)
            elif errcode == 405:
                m_code = _RE_WX_CODE.search(body)
                wx_code = m_code.group(1) if m_code else ""
                if not wx_code:
                    with self._sso_lock:
                        cur = self._sso_sessions.get(code)
                        if cur:
                            cur["status"] = "ERROR"
                            cur["message"] = "微信授权成功但未返回有效授权码，请刷新重试"
                    break

                with self._sso_lock:
                    cur = self._sso_sessions.get(code)
                    if cur:
                        cur["status"] = "SCANNED"
                        cur["message"] = "微信已确认，正在换取四川大学统一身份认证会话..."

                try:
                    ok, msg, access_token = self._exchange_wechat_callback(
                        id_session=id_session,
                        redirect_url=redirect_url,
                        enterprise_auth_id=enterprise_auth_id,
                        client_id=client_id,
                        wx_code=wx_code,
                        state_token=state_token,
                    )
                    with self._sso_lock:
                        cur = self._sso_sessions.get(code)
                        if cur:
                            if ok and access_token:
                                cur["status"] = "SUCCESS"
                                cur["message"] = msg
                                cur["access_token"] = access_token
                            else:
                                cur["status"] = "ERROR"
                                cur["message"] = msg
                except Exception as e:
                    with self._sso_lock:
                        cur = self._sso_sessions.get(code)
                        if cur:
                            cur["status"] = "ERROR"
                            cur["message"] = f"兑换统一身份认证令牌失败：{str(e)}"
                break
            elif errcode == 403:
                with self._sso_lock:
                    cur = self._sso_sessions.get(code)
                    if cur and cur["status"] not in ("SUCCESS", "ERROR"):
                        cur["status"] = "CANCELLED"
                        cur["message"] = "您已在微信端取消登录，请点击刷新二维码重试"
                break
            elif errcode in (402, 500):
                with self._sso_lock:
                    cur = self._sso_sessions.get(code)
                    if cur and cur["status"] not in ("SUCCESS", "ERROR"):
                        cur["status"] = "EXPIRED"
                        cur["message"] = "二维码已过期，请点击刷新"
                break
            else:
                stop_event.wait(1.5)

        try:
            wx_session.close()
        except Exception:
            pass

    def start_qrcode_session(self) -> Dict[str, Any]:
        """
        初始化川大统一身份认证微信扫码登录会话 (竹云 IDaaS `scdxwechat` + 微信开放平台 OAuth2)
        生成真实可供手机微信「扫一扫」使用的登录二维码，并启动后台长轮询监听。
        """
        id_session = self._create_session()
        wx_session = self._create_wx_session()

        try:
            # 1. 获取川大微信开放平台配置与一次性 state
            r_init = id_session.get(
                f"{self.BASE_IDSCU}/api/public/bff/v1.2/authenticate/wechat/login_{self.WECHAT_AUTH_ID}",
                timeout=10,
            )
            r_init.raise_for_status()
            d_init = r_init.json()
            data = d_init.get("data") or {}
            app_id = data.get("appId")
            redirect_url = data.get("redirectUrl")
            state_token = data.get("state")
            enterprise_auth_id = data.get("enterpriseAuthId") or self.WECHAT_AUTH_ID
            if not app_id or not redirect_url or not state_token:
                detail = d_init.get("message") or "返回配置缺失"
                raise RuntimeError(f"获取四川大学微信扫码登录配置失败: {detail}")

            # 2. 动态读取 client_id 并请求微信开放平台 qrconnect 获取真实二维码 uuid
            client_id = self._get_idaas_client_id(id_session)
            full_redirect = f"{redirect_url}?enterpriseAuthId={enterprise_auth_id}__{client_id}"
            wx_qrconnect_url = (
                "https://open.weixin.qq.com/connect/qrconnect"
                f"?appid={urllib.parse.quote(str(app_id))}"
                "&scope=snsapi_login"
                f"&redirect_uri={urllib.parse.quote(full_redirect, safe='')}"
                f"&state={urllib.parse.quote(str(state_token))}"
                "&login_type=jssdk&self_redirect=default"
            )
            try:
                r_wx = wx_session.get(
                    wx_qrconnect_url,
                    timeout=15,
                    headers={"Referer": f"{self.BASE_IDSCU}/"},
                )
            except requests.RequestException:
                # 若直连公网微信开放平台失败，自动尝试跟随系统代理重连一次
                try:
                    wx_session.close()
                except Exception:
                    pass
                try:
                    wx_session = self._create_wx_session(use_env_proxy=True)
                except TypeError:
                    # 兼容单元测试直接替换了零参 lambda 的场景
                    wx_session = self._create_wx_session()
                r_wx = wx_session.get(
                    wx_qrconnect_url,
                    timeout=15,
                    headers={"Referer": f"{self.BASE_IDSCU}/"},
                )
            r_wx.raise_for_status()
            m_uuid = _RE_WX_QR_UUID.search(r_wx.text)
            if not m_uuid:
                raise RuntimeError("解析微信开放平台登录二维码标识失败")
            uuid = m_uuid.group(1)

            # 解析微信开放平台推荐的长轮询域名
            lp_host = "https://lp.open.weixin.qq.com"
            m_new = _RE_WX_USENEWDOMAIN.search(r_wx.text)
            if m_new and m_new.group(1).lower() in ("false", "0"):
                lp_host = "https://long.open.weixin.qq.com"

            # 3. 拉取真实微信登录二维码图片
            r_img = wx_session.get(f"https://open.weixin.qq.com/connect/qrcode/{uuid}", timeout=10)
            r_img.raise_for_status()
            content_type = (r_img.headers.get("Content-Type") or "image/jpeg").split(";")[0].strip()
            if not content_type.startswith("image/"):
                content_type = "image/jpeg"
            qr_b64 = base64.b64encode(r_img.content).decode("ascii")

            stop_event = threading.Event()
            with self._sso_lock:
                self._cleanup_qr_sessions_locked()
                self._sso_sessions[uuid] = {
                    "id_session": id_session,
                    "wx_session": wx_session,
                    "stop_event": stop_event,
                    "created_at": time.time(),
                    "lp_host": lp_host,
                    "redirect_url": redirect_url,
                    "enterprise_auth_id": enterprise_auth_id,
                    "client_id": client_id,
                    "state": state_token,
                    "status": "WAITING",
                    "message": "请使用手机微信「扫一扫」登录四川大学统一身份认证",
                    "access_token": None,
                }

            worker = threading.Thread(
                target=self._wx_qrcode_poll_worker,
                args=(uuid,),
                name=f"scu-wx-qr-{uuid[:8]}",
                daemon=True,
            )
            worker.start()

            return {
                "code": uuid,
                "qrcode": f"data:{content_type};base64,{qr_b64}",
                "expiresIn": self.QR_EXPIRE_SECONDS,
                "provider": "wechat",
            }
        except Exception:
            try:
                wx_session.close()
            except Exception:
                pass
            raise

    def check_qrcode_status(self, code: str) -> Tuple[str, str, Optional[str]]:
        """
        非阻塞查询微信扫码确认状态（0ms 纯内存读取，由后台守护线程维护微信长轮询）
        返回: (status: WAITING/SCANNED/SUCCESS/EXPIRED/CANCELLED/ERROR, message, access_token)
        """
        with self._sso_lock:
            record = self._sso_sessions.get(code)
            if not record:
                return "EXPIRED", "二维码已失效，请重新生成", None

            if time.time() - record["created_at"] > self.QR_EXPIRE_SECONDS and record["status"] not in ("SUCCESS", "ERROR"):
                record["stop_event"].set()
                self._sso_sessions.pop(code, None)
                return "EXPIRED", "二维码已超时，请点击刷新", None

            status = record["status"]
            msg = record["message"]
            access_token = record.get("access_token")

            if status in ("SUCCESS", "EXPIRED", "CANCELLED", "ERROR"):
                record["stop_event"].set()
                self._sso_sessions.pop(code, None)

            return status, msg, access_token

    def activate_urp_session(self, access_token: str) -> Tuple[bool, str, Dict[str, Any]]:
        """
        通过统一认证 access_token 激活教务处 (URP) 会话
        返回: (success, message, {"session": requests.Session, "studentName": ..., "username": ...})
        """
        s = self._create_session()
        
        # 1. 触发教务处 SSO 入口解析 sp_code
        urp_sso_entry = (
            f"{self.BASE_IDSCU}/enduser/sp/sso/{self.URP_APP_KEY}"
            f"?enterpriseId={self.ENTERPRISE_ID}&target_url=index"
        )
        r_entry = s.get(urp_sso_entry, allow_redirects=True, timeout=12)
        sp_code = ""
        m_go = _RE_GO_URL.search(r_entry.text)
        if m_go:
            go_url = m_go.group(1)
            if "sp_code=" in go_url:
                m_sp = _RE_SP_CODE.search(go_url)
                if m_sp:
                    sp_code = m_sp.group(1)

        if not sp_code:
            return False, "无法从统一认证入口提取教务处 sp_code", {}

        # 2. 调用 sp_logged 重定向兑换教务处登录 Cookie
        sp_url = (
            f"{self.BASE_IDSCU}/api/bff/v1.2/commons/sp_logged"
            f"?sp_code={urllib.parse.quote(sp_code)}"
            f"&application_key={self.URP_APP_KEY}"
            f"&access_token={access_token}"
        )
        s.get(sp_url, allow_redirects=True, timeout=15)

        # 3. 访问教务处首页获取真实姓名与学号
        r_home = s.get(f"{self.BASE_URP}/student/index", headers={"User-Agent": self.UA}, timeout=12)
        html = r_home.text

        # 校验是否已进入教务系统
        name_match = _RE_USER_NAME.search(html)
        student_name = name_match.group(1).strip() if name_match else ""

        user_match = _RE_STUDENT_ID.search(html)
        username = user_match.group(1) if user_match else ""

        if not student_name and not username and "四川大学教务系统" not in html:
            # 尝试访问个人学期课表页测试会话有效性
            r_test = s.get(f"{self.BASE_URP}/student/personalSenate/giveLessonInfo/thisSemesterSchedule/weekLySchedule", timeout=12)
            if r_test.status_code != 200 or "login" in r_test.url:
                return False, "教务处会话激活未通过，请检查账号权限", {}

        return True, "教务系统会话激活成功", {
            "session": s,
            "cookies": requests.utils.dict_from_cookiejar(s.cookies),
            "studentName": student_name,
            "username": username
        }

    def activate_electricity_session(self, access_token: str) -> Tuple[bool, str, Dict[str, Any]]:
        """
        通过统一认证 access_token 激活电费系统会话并获取绑定的 cusNo 与 cusName
        返回: (success, message, {"session": ..., "cusNo": ..., "cusName": ..., "cookies": ...})
        """
        s = self._create_session()

        # 1. 连接电费统一认证入口
        r_entry = s.get(f"{self.BASE_PAYAPP}/eleFees/oauth/airWarrant", allow_redirects=True, timeout=12)
        sp_code = ""
        app_key = self.ELE_APP_KEY

        m_go = _RE_GO_URL.search(r_entry.text)
        if m_go:
            go_url = m_go.group(1)
            if "sp_code=" in go_url:
                m_sp = _RE_SP_CODE.search(go_url)
                if m_sp:
                    sp_code = m_sp.group(1)

        m_app = _RE_APP_KEY.search(r_entry.text)
        if m_app:
            app_key = m_app.group(1)

        if not sp_code:
            return False, "无法从电费系统入口提取 sp_code", {}

        # 2. 访问 sp_logged 完成 CAS 单点登录回跳
        sp_url = (
            f"{self.BASE_IDSCU}/api/bff/v1.2/commons/sp_logged"
            f"?sp_code={urllib.parse.quote(sp_code)}"
            f"&application_key={app_key}"
            f"&access_token={access_token}"
        )
        r_sp = s.get(sp_url, allow_redirects=True, timeout=15)
        
        # 3. 提取绑定的用户信息
        html = r_sp.text
        m_no = _RE_CUS_NO_JS.search(html) or _RE_CUS_NO_HTML.search(html)
        m_name = _RE_CUS_NAME_JS.search(html) or _RE_CUS_NAME_HTML.search(html)

        cus_no = m_no.group(1) if m_no else ""
        cus_name = m_name.group(1) if m_name else ""

        # 若未直接提取到，二次刷新 airWarrant 触发重载
        if not cus_no:
            r_w = s.get(f"{self.BASE_PAYAPP}/eleFees/oauth/airWarrant", allow_redirects=True, timeout=15)
            m_no = _RE_CUS_NO_JS.search(r_w.text) or _RE_CUS_NO_HTML.search(r_w.text)
            m_name = _RE_CUS_NAME_JS.search(r_w.text) or _RE_CUS_NAME_HTML.search(r_w.text)
            if m_no:
                cus_no = m_no.group(1)
            if m_name:
                cus_name = m_name.group(1)

        return True, "电费系统会话激活成功", {
            "session": s,
            "cookies": requests.utils.dict_from_cookiejar(s.cookies),
            "cusNo": cus_no,
            "cusName": cus_name
        }


# 全局单例
auth_hub = SCUUnifiedAuthHub()

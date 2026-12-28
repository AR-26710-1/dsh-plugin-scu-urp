"""
四川大学宿舍电费系统 (SCU Electricity) API 客户端
基于 ELECTRICITY_SPEC.md 规范与竹云 IDaaS 统一身份认证：
- 查询当前宿舍【空调电费】与【照明电费】
- 跨校区/楼栋/单元/房间层级字典查询与一键切换绑定房间
- 支持由统一认证中枢 (Auth Hub) 注入已认证会话，实现零二次登录
- 线程安全会话锁保护，避免并发读写/清空 requests.Session
"""
import concurrent.futures
import json
import re
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

BASE_PAYAPP = "https://payapp.scu.edu.cn"

_RE_CUS_NO_JS = re.compile(r"var cusNo\s*=\s*'([^']*)'")
_RE_CUS_NO_HTML = re.compile(r'id="cusNo"[^>]*value="([^"]*)"')
_RE_CUS_NAME_JS = re.compile(r"var cusName\s*=\s*'([^']*)'")
_RE_CUS_NAME_HTML = re.compile(r'id="cusName"[^>]*value="([^"]*)"')
_RE_QR_SRC = re.compile(r'src=["\'](data:image/[^"\']+|https?://[^"\']+qr[^"\']+)["\']', re.I)
_RE_QR_ID = re.compile(r'id="qrCode"[^>]*src=["\']([^"\']+)["\']')
_RE_WX_URL = re.compile(r'(weixin://wxpay/bizpayurl\?[^"\'\s<>]+)')
_RE_CODE_URL = re.compile(r'var codeUrl\s*=\s*["\']([^"\']+)["\']')


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _as_dict(val: Any) -> Dict[str, Any]:
    return val if isinstance(val, dict) else {}


def _as_list(val: Any) -> List[Any]:
    return val if isinstance(val, list) else []


def _normalize_timeout(timeout: Any) -> Tuple[float, float]:
    if isinstance(timeout, tuple) and len(timeout) == 2:
        return (float(timeout[0]), float(timeout[1]))
    try:
        read_t = max(1.0, float(timeout))
    except (TypeError, ValueError):
        read_t = 10.0
    return (3.05, read_t)


def _configure_pool(session: requests.Session) -> None:
    retry = Retry(
        total=1,
        connect=1,
        read=0,
        status=0,
        allowed_methods=frozenset(["GET", "HEAD", "OPTIONS"]),
    )
    adapter = HTTPAdapter(pool_connections=16, pool_maxsize=32, max_retries=retry)
    session.mount("https://", adapter)
    session.mount("http://", adapter)


class SCUElectricityClient:
    DICT_CACHE_TTL = 1800.0  # 校区/楼栋/单元字典 30 分钟缓存

    def __init__(self, session: Optional[requests.Session] = None):
        self._session_lock = threading.RLock()
        self.session = session or requests.Session()
        self.session.trust_env = False
        _configure_pool(self.session)
        self.session.headers.update({
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            ),
            "Content-Type": "application/json",
            "Referer": f"{BASE_PAYAPP}/eleFees/air/home"
        })
        self.cus_no: str = ""
        self.cus_name: str = ""
        self.is_logged_in: bool = False
        self._init_lock = threading.Lock()
        self._dict_cache: Dict[str, Tuple[float, Any]] = {}

    def update_session(self, session: requests.Session, cus_no: str = "", cus_name: str = ""):
        """从统一认证中枢注入已认证的会话"""
        with self._session_lock:
            self.session = session
            self.session.trust_env = False
            _configure_pool(self.session)
            if cus_no:
                self.cus_no = cus_no
            if cus_name:
                self.cus_name = cus_name
            self.is_logged_in = True

    def set_credentials(self, cus_no: str, cus_name: str, cookies: Optional[dict] = None):
        """恢复缓存凭据"""
        with self._session_lock:
            self.cus_no = cus_no
            self.cus_name = cus_name
            if cookies:
                self.session.cookies.update(cookies)
            self.is_logged_in = bool(cus_no and cookies)

    def clear_state(self):
        """线程安全清空电费会话与用户状态"""
        with self._session_lock:
            self.cus_no = ""
            self.cus_name = ""
            self.is_logged_in = False
            self._dict_cache.clear()
            if self.session is not None:
                self.session.cookies.clear()

    def _check_ele_session_expired(self, resp: Any) -> bool:
        """检测电费系统响应是否掉线（跳转竹云登录页 / 302 / 401 / 403 / 非 JSON HTML）"""
        if resp is None:
            return False
        status = getattr(resp, "status_code", 200)
        url = str(getattr(resp, "url", "") or "")
        if status in (302, 401, 403) or "id.scu.edu.cn" in url or "/oauth/" in url and "login" in url.lower():
            with self._session_lock:
                self.is_logged_in = False
            return True
        ct = str((getattr(resp, "headers", None) or {}).get("Content-Type") or "").lower()
        if "text/html" in ct:
            snippet = (getattr(resp, "text", "") or "")[:600].lower()
            if "login" in snippet or "登录" in snippet or "id.scu.edu.cn" in snippet:
                with self._session_lock:
                    self.is_logged_in = False
                return True
        return False

    def _ensure_user_info(self):
        """锁外 Single-Flight 提取 cus_no 与 cus_name，杜绝持 _session_lock 阻塞 12s"""
        with self._session_lock:
            if self.cus_no:
                return
            session = self.session
        with self._init_lock:
            with self._session_lock:
                if self.cus_no:
                    return
                session = self.session
            r_w = session.get(
                f"{BASE_PAYAPP}/eleFees/oauth/airWarrant",
                allow_redirects=True,
                timeout=_normalize_timeout(12),
            )
            if self._check_ele_session_expired(r_w):
                return
            html = r_w.text or ""
            m_no = _RE_CUS_NO_JS.search(html) or _RE_CUS_NO_HTML.search(html)
            m_name = _RE_CUS_NAME_JS.search(html) or _RE_CUS_NAME_HTML.search(html)
            with self._session_lock:
                if m_no:
                    self.cus_no = m_no.group(1)
                if m_name:
                    self.cus_name = m_name.group(1)

    def _post_room_info(self, session: requests.Session, cus_no: str, cus_name: str, fee_type: int) -> Optional[Dict[str, Any]]:
        url = f"{BASE_PAYAPP}/eleFees/electric/queryRoomInfo"
        payload = {
            "cusNo": cus_no,
            "type": fee_type,
            "cusName": cus_name,
        }
        try:
            r = session.post(url, json=payload, timeout=_normalize_timeout(10))
            if self._check_ele_session_expired(r):
                return None
            res = r.json()
            if isinstance(res, dict) and res.get("respCode") == "00":
                data = res.get("data")
                return data if isinstance(data, dict) else None
            return None
        except Exception as e:
            print(f"[EleClient] 查询电费失败 (type={fee_type}): {e}")
            return None

    def query_room_info(self, fee_type: int = 1) -> Optional[Dict[str, Any]]:
        """
        查询指定类型的电费详情
        fee_type: 1 为宿舍照明电(日常用电), 2 为空调动力电
        """
        self._ensure_user_info()
        with self._session_lock:
            if not self.cus_no:
                return None
            session = self.session
            cus_no = self.cus_no
            cus_name = self.cus_name
        return self._post_room_info(session, cus_no, cus_name, fee_type)

    def query_electricity(self) -> Dict[str, Any]:
        """
        并行聚合查询当前宿舍的【宿舍照明电】与【空调动力电】（双回路并发，RTT 减半）
        修正：川大官方接口中 type=1 为照明电，type=2 为空调动力电
        """
        self._ensure_user_info()
        with self._session_lock:
            if not self.cus_no:
                return {
                    "success": False,
                    "message": "电费身份未绑定或会话已过期，请重新登录统一认证",
                    "cusNo": "",
                    "cusName": "",
                    "air": None,
                    "light": None
                }
            session = self.session
            cus_no = self.cus_no
            cus_name = self.cus_name

        # 并行拉取照明电 (type=1) 与空调电 (type=2)，减少 50% 等待延迟
        with concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="ele_dual") as pool:
            f_light = pool.submit(self._post_room_info, session, cus_no, cus_name, 1)
            f_air = pool.submit(self._post_room_info, session, cus_no, cus_name, 2)
            light_data = f_light.result()
            air_data = f_air.result()

        if not air_data and not light_data:
            return {
                "success": False,
                "message": "未能拉取到宿舍电费数据，可能电费系统正在结算或会话需刷新",
                "cusNo": cus_no,
                "cusName": cus_name,
                "air": None,
                "light": None
            }

        # 提取公共房间展示信息
        sample = air_data or light_data or {}
        room_display = f"{sample.get('schoolName', '')} {sample.get('regName', '')} {sample.get('unitName') or ''} {sample.get('roomNo', '')}".strip()

        air_balance = _safe_float(air_data.get("balance"), None) if air_data else None
        light_balance = _safe_float(light_data.get("balance"), None) if light_data else None
        return {
            "success": True,
            "cusNo": cus_no,
            "cusName": cus_name,
            "roomDisplay": room_display,
            "schoolName": sample.get("schoolName", ""),
            "regName": sample.get("regName", ""),
            "unitName": sample.get("unitName", ""),
            "roomNo": sample.get("roomNo", ""),
            "air": {
                "balance": air_balance if air_balance is not None else 0.0,
                "price": _safe_float(air_data.get("price"), 0.5464),
                "raw": air_data
            } if air_data else None,
            "light": {
                "balance": light_balance if light_balance is not None else 0.0,
                "price": _safe_float(light_data.get("price"), 0.5464),
                "raw": light_data
            } if light_data else None
        }

    def get_campuses(self) -> List[Dict[str, Any]]:
        """获取校区列表 (望江、华西、江安)，带 30 分钟内存缓存（网络 I/O 锁外执行）"""
        cache_key = "campuses"
        now = time.monotonic()
        with self._session_lock:
            cached = self._dict_cache.get(cache_key)
            if cached and (now - cached[0]) <= self.DICT_CACHE_TTL:
                return cached[1]
            session = self.session
        url = f"{BASE_PAYAPP}/eleFees/electric/getCampus"
        try:
            r = session.post(url, json={}, timeout=_normalize_timeout(10))
            if self._check_ele_session_expired(r):
                return []
            res = r.json()
            if isinstance(res, dict) and res.get("respCode") == "00":
                data = _as_list(_as_dict(res.get("data")).get("datas"))
                if data:
                    with self._session_lock:
                        self._dict_cache[cache_key] = (time.monotonic(), data)
                return data
            return []
        except Exception:
            return []

    def get_buildings(self, school_code: str) -> List[Dict[str, Any]]:
        """根据校区代码获取楼栋列表，带 30 分钟内存缓存（网络 I/O 锁外执行）"""
        sc = str(school_code)
        cache_key = f"buildings:{sc}"
        now = time.monotonic()
        with self._session_lock:
            cached = self._dict_cache.get(cache_key)
            if cached and (now - cached[0]) <= self.DICT_CACHE_TTL:
                return cached[1]
            session = self.session
        url = f"{BASE_PAYAPP}/eleFees/electric/getArchitecture"
        try:
            r = session.post(url, json={"schoolCode": sc}, timeout=_normalize_timeout(10))
            if self._check_ele_session_expired(r):
                return []
            res = r.json()
            if isinstance(res, dict) and res.get("respCode") == "00":
                data = _as_list(_as_dict(res.get("data")).get("datas"))
                if data:
                    with self._session_lock:
                        self._dict_cache[cache_key] = (time.monotonic(), data)
                return data
            return []
        except Exception:
            return []

    def get_units(self, school_code: str, reg_code: str) -> List[Dict[str, Any]]:
        """根据校区与楼栋代码获取单元列表，带 30 分钟内存缓存（网络 I/O 锁外执行）"""
        sc, rc = str(school_code), str(reg_code)
        cache_key = f"units:{sc}:{rc}"
        now = time.monotonic()
        with self._session_lock:
            cached = self._dict_cache.get(cache_key)
            if cached and (now - cached[0]) <= self.DICT_CACHE_TTL:
                return cached[1]
            session = self.session
        url = f"{BASE_PAYAPP}/eleFees/electric/getUnit"
        try:
            r = session.post(url, json={"schoolCode": sc, "regCode": rc}, timeout=_normalize_timeout(10))
            if self._check_ele_session_expired(r):
                return []
            res = r.json()
            if isinstance(res, dict) and res.get("respCode") == "00":
                data = _as_list(_as_dict(res.get("data")).get("datas"))
                with self._session_lock:
                    self._dict_cache[cache_key] = (time.monotonic(), data)
                return data
            return []
        except Exception:
            return []

    def verify_room(self, school_code: str, reg_code: str, unit_code: str, room_no: str) -> Tuple[bool, str]:
        """校验并切换绑定到新房间（网络 I/O 锁外执行）"""
        self._ensure_user_info()
        with self._session_lock:
            if not self.cus_no:
                return False, "用户未登录电费系统"
            session = self.session
            cus_no = self.cus_no
            cus_name = self.cus_name

        url = f"{BASE_PAYAPP}/eleFees/electric/verificationRoom"
        payload = {
            "cusNo": cus_no,
            "type": 1,
            "cusName": cus_name,
            "schoolCode": str(school_code),
            "regCode": str(reg_code),
            "unitCode": str(unit_code) if unit_code else "",
            "roomNo": str(room_no).strip()
        }
        try:
            r = session.post(url, json=payload, timeout=_normalize_timeout(10))
            if self._check_ele_session_expired(r):
                return False, "电费会话已过期，请刷新重试"
            res = r.json()
            if isinstance(res, dict) and res.get("respCode") == "00" and _as_dict(res.get("data")).get("status", False):
                return True, "切换宿舍房间成功"
            return False, (res.get("respDesc") if isinstance(res, dict) else None) or "校验宿舍房间失败，请核对房间号"
        except Exception as e:
            return False, f"房间校验请求异常: {str(e)}"

    def create_recharge_order(self, fee_type: int = 1, amount: float = 10.0) -> Dict[str, Any]:
        """
        创建宿舍电费充值订单并请求四川大学统一支付网关（全部网络 I/O 移出 _session_lock）
        fee_type: 1 为宿舍照明用电, 2 为空调动力用电
        amount: 充值金额 (1 ~ 500 元)
        """
        self._ensure_user_info()
        with self._session_lock:
            if not self.cus_no:
                return {"success": False, "message": "电费身份未绑定或会话已过期，请重新登录统一认证"}
            session = self.session
            cus_no = self.cus_no
            cus_name = self.cus_name

        amt = round(_safe_float(amount, 0.0), 2)
        if amt < 1 or amt > 500:
            return {"success": False, "message": "充值金额须在 1 ~ 500 元之间"}

        url = f"{BASE_PAYAPP}/eleFees/electric/toPay"
        payload = {
            "cusNo": cus_no,
            "rechargeAmt": amt,
            "type": fee_type
        }
        try:
            r = session.post(url, json=payload, timeout=_normalize_timeout(12))
            if self._check_ele_session_expired(r):
                return {"success": False, "message": "电费会话已过期，请重新登录统一认证"}
            res = r.json()
            if not isinstance(res, dict) or res.get("respCode") != "00":
                return {"success": False, "message": (res.get("respDesc") if isinstance(res, dict) else None) or "创建充值订单失败"}

            data = _as_dict(res.get("data"))
            pay_url = data.get("payUrl") or "https://pay.scu.edu.cn/paycenter/gateway_web"
            order_json_str = str(data.get("json") or "")
            signature = str(data.get("signature") or "")

            order_info: Dict[str, Any] = {}
            try:
                parsed_order = json.loads(order_json_str)
                if isinstance(parsed_order, dict):
                    order_info = parsed_order
            except Exception:
                pass

            # 进一步向川大统一支付网关发起表单提交，解析收银台页面与支付渠道
            gw_resp = session.post(
                pay_url,
                data={"json": order_json_str, "signature": signature},
                timeout=_normalize_timeout(15),
            )
            gw_html = gw_resp.text or ""

            # 提取网关收银台关键特征
            qr_match = _RE_QR_SRC.search(gw_html) or _RE_QR_ID.search(gw_html)
            qr_code_url = qr_match.group(1) if qr_match else ""

            # 提取直接扫码支付的 code_url 或者微信/银联支付链接
            code_url_match = _RE_WX_URL.search(gw_html) or _RE_CODE_URL.search(gw_html)
            pay_code_url = code_url_match.group(1) if code_url_match else ""

            return {
                "success": True,
                "orderNo": order_info.get("orderno", ""),
                "amount": amt,
                "feeType": "宿舍照明电" if fee_type == 1 else "空调动力电",
                "type": fee_type,
                "roomName": order_info.get("feename", ""),
                "userName": order_info.get("name", cus_name),
                "payUrl": pay_url,
                "postData": {
                    "json": order_json_str,
                    "signature": signature
                },
                "qrCode": qr_code_url,
                "codeUrl": pay_code_url,
                "gatewayHtmlSnippet": gw_html[:5000],
                "message": "充值订单创建成功"
            }
        except Exception as e:
            return {"success": False, "message": f"创建电费充值订单异常: {str(e)}"}


# 全局单例
ele_client = SCUElectricityClient()

"""
四川大学微服务平台客户端 (WFW Micro-Service Client)
对接四川大学微服务综合平台 (https://wfw.scu.edu.cn) 核心业务：
1. 校园一卡通服务 (Campus Card)：实时余额、消费明细流水、消费统计、卡片状态
2. 校园网在线终端管理 (Network Clients)：在线设备列表查看、多终端状态监控、远程设备一键踢下线
3. 用户全量画像 (User Profile)：学生身份、学院、学号、联系方式等
4. 扩展微服务：微应用广场、校园班车时刻表、一卡通失物招领、我的图书馆

会话与并发机制：
- 与宿舍电费/缴费中心 (payapp.scu.edu.cn) 共享 CAS 统一身份认证 Ticket (scdxplugin_cas_apereo17)。
- 内置 120 秒会话活性探测缓存与线程安全会话锁 + Single-Flight 认证锁，避免每次业务请求额外打一次 get-info RTT，
  并防止并发重连雪崩触发竹云 IDaaS 风控。
"""
import datetime
import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from auth_hub import auth_hub
from crypto_store import CredentialStore
from storage_utils import read_json_file_cached, update_json_atomic

try:
    from path_utils import get_data_dir
    DATA_DIR = get_data_dir()
except Exception:
    DATA_DIR = os.path.join(os.path.dirname(__file__), "data")

DEVICE_NAMES_FILE = os.path.join(DATA_DIR, "network_device_names.json")


def normalize_mac_key(mac_or_id: str) -> str:
    """将 MAC 地址或 deviceId 规范化为无分隔符大写字符串"""
    if not mac_or_id or not isinstance(mac_or_id, str):
        return ""
    return mac_or_id.replace(":", "").replace("-", "").replace(" ", "").upper().strip()


def format_mac_address(clean_mac: str) -> str:
    """将 12 位十六进制 MAC 格式化为 XX:XX:XX:XX:XX:XX"""
    norm = normalize_mac_key(clean_mac)
    if len(norm) == 12:
        return ":".join(norm[i:i + 2] for i in range(0, 12, 2))
    return norm


def load_network_device_names() -> Dict[str, str]:
    """线程安全加载按 MAC 映射的自定义终端名称（命中 stat 缓存时零磁盘 I/O）"""
    data = read_json_file_cached(DEVICE_NAMES_FILE, default={})
    if not isinstance(data, dict):
        return {}
    return {str(k): str(v) for k, v in data.items() if k and v}


def save_network_device_name(mac_or_id: str, name: str) -> Dict[str, Any]:
    """线程安全原子保存或删除指定 MAC 地址的自定义设备名称"""
    clean_mac = normalize_mac_key(mac_or_id)
    if not clean_mac:
        raise ValueError("设备 MAC 地址不能为空")
    clean_name = (name or "").strip()[:40]

    def _updater(aliases: Any) -> Dict[str, str]:
        if not isinstance(aliases, dict):
            aliases = {}
        if not clean_name:
            aliases.pop(clean_mac, None)
        else:
            aliases[clean_mac] = clean_name
        return aliases

    ok, _ = update_json_atomic(DEVICE_NAMES_FILE, dict, _updater)
    return {
        "success": ok,
        "deviceId": clean_mac,
        "mac": format_mac_address(clean_mac),
        "name": clean_name,
    }


def _preparse_bus_times(times: Tuple[str, ...]) -> Tuple[Tuple[str, int], ...]:
    out = []
    for t_str in times:
        h, m = t_str.split(":")
        out.append((t_str, int(h) * 60 + int(m)))
    return tuple(out)


_BUS_WJ_JA_WEEKDAY_RAW = (
    "07:10", "07:30", "08:00", "08:30", "09:00", "10:00", "11:00", "12:00",
    "12:40", "13:10", "14:00", "15:00", "16:00", "17:00", "17:30", "18:00",
    "19:00", "20:00", "21:00", "21:40", "22:30",
)
_BUS_WJ_JA_WEEKEND_RAW = (
    "08:00", "09:00", "10:00", "11:00", "12:30", "14:00", "15:00", "16:00",
    "17:00", "18:00", "19:00", "20:00", "21:30", "22:30",
)
_BUS_WJ_HX_RAW = ("07:40", "09:40", "11:40", "13:40", "15:40", "17:10", "18:00")
_BUS_JA_HX_RAW = ("07:10", "12:40", "17:30")

_BUS_WJ_JA_WEEKDAY = _preparse_bus_times(_BUS_WJ_JA_WEEKDAY_RAW)
_BUS_WJ_JA_WEEKEND = _preparse_bus_times(_BUS_WJ_JA_WEEKEND_RAW)
_BUS_WJ_HX = _preparse_bus_times(_BUS_WJ_HX_RAW)
_BUS_JA_HX = _preparse_bus_times(_BUS_JA_HX_RAW)

_BUS_ROUTES_WEEKDAY = (
    ("wj_ja", "望江 ➔ 江安", "望江校区", "江安校区", "东区基础教学楼北门车站 / 望江北门", "4 元 (学生刷一卡通优惠)", list(_BUS_WJ_JA_WEEKDAY_RAW), _BUS_WJ_JA_WEEKDAY),
    ("ja_wj", "江安 ➔ 望江", "江安校区", "望江校区", "青春广场校车站 / 西园一食堂门前", "4 元 (学生刷一卡通优惠)", list(_BUS_WJ_JA_WEEKDAY_RAW), _BUS_WJ_JA_WEEKDAY),
    ("wj_hx", "望江 ⇄ 华西", "望江 / 华西", "华西 / 望江", "望江基础教学楼 ⇄ 华西校区钟楼后", "免费 / 刷卡", list(_BUS_WJ_HX_RAW), _BUS_WJ_HX),
    ("ja_hx", "江安 ⇄ 华西", "江安 / 华西", "华西 / 江安", "江安青春广场 ⇄ 华西钟楼", "4 元", list(_BUS_JA_HX_RAW), _BUS_JA_HX),
)
_BUS_ROUTES_WEEKEND = (
    ("wj_ja", "望江 ➔ 江安", "望江校区", "江安校区", "东区基础教学楼北门车站 / 望江北门", "4 元 (学生刷一卡通优惠)", list(_BUS_WJ_JA_WEEKEND_RAW), _BUS_WJ_JA_WEEKEND),
    ("ja_wj", "江安 ➔ 望江", "江安校区", "望江校区", "青春广场校车站 / 西园一食堂门前", "4 元 (学生刷一卡通优惠)", list(_BUS_WJ_JA_WEEKEND_RAW), _BUS_WJ_JA_WEEKEND),
    ("wj_hx", "望江 ⇄ 华西", "望江 / 华西", "华西 / 望江", "望江基础教学楼 ⇄ 华西校区钟楼后", "免费 / 刷卡", list(_BUS_WJ_HX_RAW), _BUS_WJ_HX),
    ("ja_hx", "江安 ⇄ 华西", "江安 / 华西", "华西 / 江安", "江安青春广场 ⇄ 华西钟楼", "4 元", list(_BUS_JA_HX_RAW), _BUS_JA_HX),
)


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None or val == "":
        return default
    try:
        return int(float(str(val).strip()))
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


def _mount_wfw_pool(session: requests.Session) -> None:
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


class SCUMicroServiceClient:
    BASE_URL = "https://wfw.scu.edu.cn"
    SESSION_VERIFY_TTL = 120.0
    UA = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )

    def __init__(
        self,
        cred_store: Optional[CredentialStore] = None,
        auth_lock: Optional[threading.RLock] = None,
    ):
        self._session_lock = threading.RLock()
        self._auth_lock = auth_lock or threading.RLock()
        self.session: Optional[requests.Session] = None
        self.cred_store = cred_store or CredentialStore()
        self._last_verified_at: float = 0.0
        self.last_card_cache: Optional[Dict[str, Any]] = None
        self.last_card_time: float = 0.0
        self.last_network_cache: Optional[Dict[str, Any]] = None
        self.last_network_time: float = 0.0
        # 补齐微应用广场 (10分钟)、图书馆 (3分钟)、失物招领原始列表 (2分钟) 的内存 TTL 缓存
        self.last_apps_cache: Optional[Dict[str, Any]] = None
        self.last_apps_time: float = 0.0
        self._apps_search_index: List[Tuple[str, Dict[str, Any]]] = []
        self.last_library_cache: Optional[Dict[str, Any]] = None
        self.last_library_time: float = 0.0
        self.last_lost_found_items: Optional[List[Dict[str, Any]]] = None
        self.last_lost_found_by_cardno: Dict[str, Dict[str, Any]] = {}
        self.last_lost_found_time: float = 0.0
        # 校车时刻表按分钟级别缓存（同一分钟内直接 O(1) 返回）
        self._bus_cache_key: Optional[Tuple[int, int, int, Optional[str]]] = None
        self._bus_cache_val: Optional[Dict[str, Any]] = None
        self._reauth_callback: Optional[Any] = None

    def bind_shared_dependencies(
        self,
        cred_store: Optional[CredentialStore] = None,
        auth_lock: Optional[threading.RLock] = None,
        reauth_callback: Optional[Any] = None,
    ) -> None:
        """绑定全局共享凭据库、Single-Flight 认证锁与带熔断器的统一认证续期回调"""
        if cred_store is not None:
            self.cred_store = cred_store
        if auth_lock is not None:
            self._auth_lock = auth_lock
        if reauth_callback is not None:
            self._reauth_callback = reauth_callback

    def update_session(self, session: requests.Session) -> None:
        """外部注入已认证的 requests.Session，并刷新活性探测时间戳"""
        with self._session_lock:
            self.session = session
            self.session.trust_env = False
            _mount_wfw_pool(self.session)
            self.session.headers.update({
                "User-Agent": self.UA,
                "X-Requested-With": "XMLHttpRequest",
                "Referer": f"{self.BASE_URL}/site/polymerization/index",
            })
            self._last_verified_at = time.time()

    def invalidate_session(self) -> None:
        """使当前会话活性缓存失效，下次调用将重新探测或静默重连"""
        with self._session_lock:
            self._last_verified_at = 0.0

    def clear_state(self) -> None:
        """退出登录时彻底清空微服务会话、活性时间戳与全部业务缓存"""
        with self._session_lock:
            if self.session is not None:
                try:
                    self.session.cookies.clear()
                except Exception:
                    pass
                self.session = None
            self._last_verified_at = 0.0
            self.last_card_cache = None
            self.last_card_time = 0.0
            self.last_network_cache = None
            self.last_network_time = 0.0
            self.last_apps_cache = None
            self.last_apps_time = 0.0
            self._apps_search_index = []
            self.last_library_cache = None
            self.last_library_time = 0.0
            self.last_lost_found_items = None
            self.last_lost_found_by_cardno = {}
            self.last_lost_found_time = 0.0
            self._bus_cache_key = None
            self._bus_cache_val = None

    def _is_session_error_response(self, resp: Optional[requests.Response], payload: Optional[Dict[str, Any]]) -> bool:
        """判断远端响应是否属于登录态失效，需要重置会话并重连"""
        if resp is not None:
            if resp.status_code in (401, 403, 302):
                return True
            if "id.scu.edu.cn" in str(resp.url) or "/uc/wap/login" in str(resp.url):
                return True
        if isinstance(payload, dict) and payload.get("e") != 0:
            msg = str(payload.get("m") or "")
            if any(k in msg for k in ("登录", "会话", "失效", "超时", "未认证", "过期", "login", "auth")):
                return True
        return False

    def _ensure_session(self, force_recheck: bool = False) -> requests.Session:
        """
        确保微服务会话有效：
        1. 若会话存在且在 120 秒活性探测有效期内，直接复用（零额外 RTT）
        2. 否则在 Single-Flight 认证锁保护下执行一次活性探测或使用本地凭据静默重连
        """
        now = time.time()
        with self._session_lock:
            if (
                not force_recheck
                and self.session is not None
                and self._last_verified_at > 0
                and (now - self._last_verified_at) < self.SESSION_VERIFY_TTL
            ):
                return self.session

        with self._auth_lock:
            # Double-Check：其他并发线程可能刚刚完成探测或静默重连
            now_locked = time.time()
            with self._session_lock:
                if (
                    not force_recheck
                    and self.session is not None
                    and self._last_verified_at > 0
                    and (now_locked - self._last_verified_at) < self.SESSION_VERIFY_TTL
                ):
                    return self.session
                current_session = self.session

            if current_session is not None:
                try:
                    # 锁外执行网络探测，避免阻塞其他并发微服务查询
                    r = current_session.get(
                        f"{self.BASE_URL}/uc/wap/user/get-info",
                        timeout=_normalize_timeout(5),
                    )
                    if r.status_code == 200:
                        probe_json = r.json()
                        if isinstance(probe_json, dict) and probe_json.get("e") == 0:
                            with self._session_lock:
                                self._last_verified_at = time.time()
                            return current_session
                except Exception:
                    pass

            # 尝试使用本地凭据静默重新认证（仅允许 unified_sso 模式，且优先走带防锁号熔断器的统一续期回调）
            creds = self.cred_store.load_credentials() if self.cred_store else None
            auth_type = (creds.get("authType") or "unified_sso") if isinstance(creds, dict) else ""
            if creds and auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
                reauth_cb = self._reauth_callback
                if callable(reauth_cb):
                    try:
                        ok_cb = bool(reauth_cb())
                        if ok_cb:
                            with self._session_lock:
                                if self.session is not None:
                                    return self.session
                    except Exception as e:
                        print(f"[WfwClient] 经熔断器静默重连微服务失败: {e}")
                else:
                    try:
                        token = auth_hub.login_by_password(creds["username"], creds["password"])
                        ok_ele, _, e_data = auth_hub.activate_electricity_session(token)
                        if ok_ele and "session" in e_data:
                            self.update_session(e_data["session"])
                            return self.session  # type: ignore
                    except Exception as e:
                        print(f"[WfwClient] 静默重连微服务失败: {e}")

            with self._session_lock:
                if self.session is not None:
                    return self.session
                s = requests.Session()
                s.trust_env = False
                _mount_wfw_pool(s)
                s.headers.update({"User-Agent": self.UA, "X-Requested-With": "XMLHttpRequest"})
                self.session = s
                return self.session

    def _request_json_with_retry(
        self,
        method: str,
        url: str,
        timeout: int = 10,
        headers: Optional[Dict[str, str]] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """带会话失效自动重连重试一次的 JSON 请求辅助方法（网络 I/O 全部在锁外并发执行，不污染全局 headers）"""
        last_exc: Optional[Exception] = None
        req_timeout = _normalize_timeout(timeout)
        for attempt in range(2):
            s = self._ensure_session(force_recheck=(attempt > 0))
            try:
                # 仅传单次请求头，严禁原地 s.headers.update 污染并发共享 Session
                req_kwargs = dict(kwargs)
                if headers:
                    req_kwargs["headers"] = {**dict(getattr(s, "headers", {}) or {}), **headers}
                r = s.request(method, url, timeout=req_timeout, **req_kwargs)
                try:
                    payload = r.json()
                except Exception as parse_err:
                    status_code = getattr(r, "status_code", 200)
                    # 网关 502/503/504 维护 HTML 页面不应误判为登录失效并清空有效会话
                    if status_code >= 500:
                        raise RuntimeError(f"微服务网关暂时异常 (HTTP {status_code})") from parse_err
                    if attempt == 0 and self._is_session_error_response(r, None):
                        self.invalidate_session()
                        continue
                    raise RuntimeError(f"微服务返回非 JSON 响应 (HTTP {status_code})") from parse_err
                if not isinstance(payload, dict):
                    raise RuntimeError("微服务响应 JSON 结构异常")
                if attempt == 0 and self._is_session_error_response(r, payload):
                    self.invalidate_session()
                    continue
                return payload
            except Exception as e:
                last_exc = e
                # 网络超时/连接异常或网关 5xx 不应误判为登录失效并清会话反复重连（防击穿熔断/放大抖动）
                if isinstance(e, requests.exceptions.RequestException):
                    raise
                msg = str(e)
                is_gateway_5xx = "微服务网关暂时异常" in msg
                is_auth_hint = any(k in msg for k in ("登录", "会话", "失效", "未认证", "过期", "401", "403"))
                if attempt == 0 and not is_gateway_5xx and is_auth_hint:
                    self.invalidate_session()
                    continue
                raise
        if last_exc:
            raise last_exc
        raise RuntimeError("微服务请求失败")

    def get_user_profile(self) -> Dict[str, Any]:
        """获取当前学生微服务基础画像"""
        try:
            res = self._request_json_with_retry("GET", f"{self.BASE_URL}/uc/wap/user/get-info", timeout=8)
            if res.get("e") == 0:
                base = _as_dict(_as_dict(res.get("d")).get("base"))
                role = _as_dict(base.get("role"))
                departs_raw = base.get("departs")
                departments = list(departs_raw.values()) if isinstance(departs_raw, dict) else (departs_raw if isinstance(departs_raw, list) else [])
                return {
                    "success": True,
                    "uid": base.get("uid"),
                    "realname": base.get("realname", ""),
                    "sex": base.get("sex", ""),
                    "mobile": base.get("mobile", ""),
                    "email": base.get("email", ""),
                    "roleNumber": role.get("number", ""),
                    "identity": role.get("identity", ""),
                    "departments": departments,
                }
        except Exception as e:
            print(f"[WfwClient] 获取用户画像异常: {e}")
        return {"success": False}

    def _clean_merchant_name(self, raw_toname: str) -> str:
        """清洗一卡通商户档口名称，去除层级冗余斜杠"""
        if not raw_toname:
            return "校园餐饮/商户"
        parts = [p.strip() for p in raw_toname.split("\\") if p.strip()]
        if not parts:
            return raw_toname
        if parts[0] == "饮食中心" and len(parts) > 1:
            parts = parts[1:]
        return " · ".join(parts)

    def get_card_status(self, force_refresh: bool = False) -> Dict[str, Any]:
        """
        获取校园一卡通核心状态：
        - 实时物理卡余额 (balance)
        - 今日总支出 (todaySpent)
        - 近 30 天消费笔数与汇总
        - 交易流水记录列表 (records)
        """
        now = time.time()
        with self._session_lock:
            if not force_refresh and self.last_card_cache and (now - self.last_card_time < 300):
                return self.last_card_cache

        try:
            res = self._request_json_with_retry(
                "GET",
                f"{self.BASE_URL}/cardhis/wap/default/get-index",
                timeout=12,
            )
            if res.get("e") != 0:
                error_msg = res.get("m", "拉取校园卡信息失败")
                return {"success": False, "message": error_msg}

            data = _as_dict(res.get("d"))
            sdate = data.get("sdate", "")
            edate = data.get("edate", "")
            raw_list = _as_dict(data.get("list"))

            today_str = datetime.date.today().strftime("%Y-%m-%d")
            records: List[Dict[str, Any]] = []
            today_spent = 0.0
            total_spent = 0.0
            total_recharge = 0.0
            current_balance = "0.00"
            has_found_balance = False

            if raw_list:
                sorted_dates = sorted(raw_list.keys(), reverse=True)
                for date_key in sorted_dates:
                    day_items = raw_list.get(date_key)
                    if not isinstance(day_items, list):
                        continue
                    for item in day_items:
                        if not isinstance(item, dict):
                            continue
                        xfje = _safe_float(item.get("xfje"), 0.0)
                        syje = str(item.get("syje") if item.get("syje") is not None else "0.00")
                        ttype = str(item.get("type") or "消费")
                        time_str = str(item.get("time") or "")
                        merchant = self._clean_merchant_name(str(item.get("toname") or ""))

                        if not has_found_balance and syje:
                            current_balance = syje
                            has_found_balance = True

                        if date_key == today_str and ("消费" in ttype or xfje > 0):
                            today_spent += xfje

                        if "消费" in ttype or (xfje > 0 and "充值" not in ttype):
                            total_spent += xfje
                        elif "充值" in ttype or "补助" in ttype:
                            total_recharge += xfje

                        full_dt = f"{date_key} {time_str}".strip()
                        records.append({
                            "id": f"{item.get('jdate', '')}_{time_str}_{xfje}",
                            "date": date_key,
                            "time": time_str,
                            "datetime": full_dt,
                            "merchant": merchant,
                            "rawToname": item.get("toname", ""),
                            "amount": xfje,
                            "balance": syje,
                            "type": ttype,
                            "timestamp": item.get("jdate", 0),
                        })

            result = {
                "success": True,
                "balance": current_balance,
                "todaySpent": round(today_spent, 2),
                "totalSpent": round(total_spent, 2),
                "totalRecharge": round(total_recharge, 2),
                "recordCount": len(records),
                "dateRange": f"{sdate} ~ {edate}" if sdate else "",
                "records": records[:50],
                "cardStatus": "正常",
                "lastUpdated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }

            with self._session_lock:
                self.last_card_cache = result
                self.last_card_time = now
            return result

        except Exception as e:
            print(f"[WfwClient] 查询一卡通异常: {e}")
            with self._session_lock:
                if self.last_card_cache:
                    return self.last_card_cache
            return {"success": False, "message": f"连接校园卡微服务超时或异常: {str(e)}"}

    def _parse_device_type(self, item: dict, formatted_mac: str, ip: str = "") -> Dict[str, str]:
        """
        解析在线终端设备信息。
        仅保留服务端真实返回的设备名/系统名；若无此字段，则规范标示为“校园网在线终端”。
        """
        raw_name = str(
            item.get("device_name") or item.get("name") or item.get("os") or item.get("hostname") or ""
        ).strip()
        device_label = raw_name if raw_name else "校园网在线终端"
        return {"label": device_label, "icon": "hard-drive"}

    def _apply_device_custom_names(self, net_result: Dict[str, Any]) -> Dict[str, Any]:
        """将本地持久化的 MAC 自定义命名实时合并到校园网设备列表中"""
        if not isinstance(net_result, dict) or not net_result.get("success"):
            return net_result
        aliases = load_network_device_names()
        devices = net_result.get("devices") or []
        merged_devices: List[Dict[str, Any]] = []
        for dev in devices:
            if not isinstance(dev, dict):
                continue
            mac_key = normalize_mac_key(dev.get("deviceId") or dev.get("mac") or "")
            raw_name = str(dev.get("rawDeviceName") or dev.get("deviceName") or dev.get("deviceType") or "校园网在线终端")
            custom_name = aliases.get(mac_key, "") if mac_key else ""
            effective_name = custom_name or raw_name
            merged_devices.append({
                **dev,
                "rawDeviceName": raw_name,
                "customName": custom_name,
                "hasCustomName": bool(custom_name),
                "deviceType": effective_name,
                "deviceName": effective_name,
            })
        return {
            **net_result,
            "devices": merged_devices,
            "deviceAliases": dict(aliases),
        }

    def set_device_custom_name(self, mac_or_id: str, name: str) -> Dict[str, Any]:
        """设置或清除指定 MAC 地址的校园网终端自定义名称"""
        res = save_network_device_name(mac_or_id, name)
        if res.get("success"):
            res["message"] = f"已将终端 {res['mac']} 命名为「{res['name']}」" if res["name"] else f"已恢复终端 {res['mac']} 默认名称"
        else:
            res["message"] = "保存终端名称失败"
        return res

    def get_network_status(self, force_refresh: bool = False) -> Dict[str, Any]:
        """
        获取校园网在线设备列表与状态：
        - 每个设备保留 deviceType 同时补充 deviceName (兼容前端与工具读取)
        - 实时合并本地 MAC 自定义命名
        """
        now = time.time()
        with self._session_lock:
            cached = self.last_network_cache if (not force_refresh and self.last_network_cache and (now - self.last_network_time < 120)) else None
        if cached is not None:
            return self._apply_device_custom_names(cached)

        try:
            res = self._request_json_with_retry(
                "GET",
                f"{self.BASE_URL}/netclient/wap/default/get-index",
                timeout=10,
            )
            if res.get("e") != 0:
                error_msg = res.get("m", "拉取校园网设备失败")
                return {"success": False, "message": error_msg}

            data = _as_dict(res.get("d"))
            raw_list = _as_list(data.get("list"))
            can_offline = bool(data.get("offline", True))

            devices: List[Dict[str, Any]] = []
            for item in raw_list:
                if not isinstance(item, dict):
                    continue
                dev_id = normalize_mac_key(str(item.get("device_id", "")))
                ip = item.get("ip", "")
                formatted_mac = format_mac_address(dev_id)
                info = self._parse_device_type(item, formatted_mac, ip)

                devices.append({
                    "deviceId": dev_id,
                    "mac": formatted_mac,
                    "ip": ip,
                    "rawDeviceName": info["label"],
                    "deviceType": info["label"],
                    "deviceName": info["label"],
                    "icon": info["icon"],
                    "status": "在线",
                })

            result = {
                "success": True,
                "devices": devices,
                "deviceCount": len(devices),
                "maxDevices": 2,
                "canOffline": can_offline,
                "lastUpdated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }

            with self._session_lock:
                self.last_network_cache = result
                self.last_network_time = now
            return self._apply_device_custom_names(result)

        except Exception as e:
            print(f"[WfwClient] 查询校园网状态异常: {e}")
            with self._session_lock:
                fallback = self.last_network_cache
            if fallback is not None:
                return self._apply_device_custom_names(fallback)
            return {"success": False, "message": f"连接校园网微服务超时: {str(e)}"}

    def offline_device(self, device_id: str, ip: str = "") -> Dict[str, Any]:
        """强制将指定在线终端踢下线"""
        clean_id = device_id.replace(":", "").replace("-", "").upper().strip()
        payload = {"device_id": clean_id, "ip": ip.strip()}
        try:
            res = self._request_json_with_retry(
                "POST",
                f"{self.BASE_URL}/netclient/wap/default/offline",
                timeout=10,
                data=payload,
            )
            if res.get("e") != 0:
                res = self._request_json_with_retry(
                    "POST",
                    f"{self.BASE_URL}/netclient/wap/default/offline",
                    timeout=10,
                    json=payload,
                )

            if res.get("e") == 0:
                with self._session_lock:
                    self.last_network_cache = None
                    self.last_network_time = 0.0
                return {"success": True, "message": "终端设备已成功强制下线！已释放连接名额"}
            return {"success": False, "message": res.get("m", "下线操作失败")}
        except Exception as e:
            print(f"[WfwClient] 终端下线异常: {e}")
            return {"success": False, "message": f"下线请求失败: {str(e)}"}

    # ================= 扩展微服务：全校微应用广场与全局搜索 =================
    def get_app_square(self, force_refresh: bool = False) -> Dict[str, Any]:
        """
        获取四川大学微服务平台 9 大分类全量微应用列表与常用推荐（带 10 分钟内存缓存与预建小写检索索引）
        规范化契约：每个应用均同时提供 link 与 url 字段（100% 兼容）
        """
        now = time.monotonic()
        with self._session_lock:
            if not force_refresh and self.last_apps_cache is not None and (now - self.last_apps_time) < 600.0:
                return self.last_apps_cache

        try:
            res = self._request_json_with_retry(
                "GET",
                f"{self.BASE_URL}/mashupapp/wap/real/home",
                timeout=12,
                headers={"Referer": f"{self.BASE_URL}/site/applicationSquare/index?sid=0"},
            )
            if res.get("e") == 0:
                d = _as_dict(res.get("d"))
                raw_cats = _as_list(d.get("category"))
                categories = []
                total_apps = 0
                flat_apps = []
                search_index = []

                for cat in raw_cats:
                    if not isinstance(cat, dict):
                        continue
                    c_name = str(cat.get("name") or "未分类")
                    apps_in_cat = []
                    for app in _as_list(cat.get("apps")):
                        if not isinstance(app, dict):
                            continue
                        app_name = app.get("name", "")
                        app_link = app.get("link", "") or ""
                        app_pic = app.get("pic", "") or ""
                        if app_pic and not app_pic.startswith("http"):
                            app_pic = f"{self.BASE_URL}/{app_pic.lstrip('/')}"
                        desc = app.get("desc", f"四川大学微服务-{app_name}")

                        item = {
                            "id": str(app.get("id", "")),
                            "name": app_name,
                            "category": c_name,
                            "link": app_link,
                            "url": app_link,
                            "icon": app_pic,
                            "description": desc,
                        }
                        apps_in_cat.append(item)
                        flat_apps.append(item)
                        search_index.append((f"{app_name}\x00{c_name}\x00{desc}".lower(), item))

                    total_apps += len(apps_in_cat)
                    categories.append({
                        "name": c_name,
                        "count": len(apps_in_cat),
                        "apps": apps_in_cat,
                    })

                result = {
                    "success": True,
                    "categories": categories,
                    "allApps": flat_apps,
                    "totalApps": total_apps,
                    "lastUpdated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                }
                with self._session_lock:
                    self.last_apps_cache = result
                    self.last_apps_time = now
                    self._apps_search_index = search_index
                return result
        except Exception as e:
            print(f"[WfwClient] 获取微应用广场异常: {e}")

        # 优雅兜底数据：包含川大最常用的微应用核心集合（每项均含 link 与 url）
        raw_fallback = [
            ("557", "校车时刻表", "校园生活", f"{self.BASE_URL}/wap/material?id=557", "望江/江安/华西三校区班车时刻表"),
            ("c1", "校园一卡通", "校园卡", "https://payapp.scu.edu.cn/rfid/views/index.html", "一卡通充值、交易流水与状态"),
            ("c2", "校园卡失物招领", "校园卡", f"{self.BASE_URL}/site/found/index?tabIdx=1", "全校捡拾一卡通招领与排查"),
            ("n1", "校园网服务与终端", "校园网", f"{self.BASE_URL}/site/network/device", "在线设备管理与一键踢下线"),
            ("e1", "宿舍电费充值", "常用功能", "https://payapp.scu.edu.cn/eleFees/oauth/lightWarrant", "宿舍照明动力电充值与用电明细"),
            ("l1", "我的图书馆", "教学科研", f"{self.BASE_URL}/site/library/mine", "读者证状态、在借图书与馆藏检索"),
            ("v1", "体育场馆预约", "校园生活", "http://cgzx.scu.edu.cn/venue/", "望江/江安体育馆羽毛球、篮球等场地预约"),
            ("j1", "智慧后勤报修平台", "校园生活", "https://zhhq.scu.edu.cn/loginapp", "宿舍水电家具报修与进度查询"),
            ("3d", "云上川大 3D 校园导览", "常用功能", "https://3d.scu.edu.cn/", "三维虚拟全景校园漫游导览"),
        ]
        fallback_apps = [
            {
                "id": app_id,
                "name": name,
                "category": cat,
                "link": link,
                "url": link,
                "icon": "",
                "description": desc,
            }
            for app_id, name, cat, link, desc in raw_fallback
        ]
        return {
            "success": True,
            "categories": [{"name": "核心推荐", "count": len(fallback_apps), "apps": fallback_apps}],
            "allApps": fallback_apps,
            "totalApps": len(fallback_apps),
            "isFallback": True,
            "lastUpdated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        }

    def search_apps(self, keyword: str) -> List[Dict[str, Any]]:
        """按关键词在微应用广场进行全局检索（复用缓存与预建小写索引，微秒级响应）"""
        kw = keyword.strip().lower()
        if not kw:
            return []
        square = self.get_app_square()
        if not square.get("isFallback") and self._apps_search_index:
            return [item for haystack, item in self._apps_search_index if kw in haystack]
        apps = square.get("allApps", [])
        return [
            a
            for a in apps
            if kw in a.get("name", "").lower()
            or kw in a.get("category", "").lower()
            or kw in a.get("description", "").lower()
        ]

    # ================= 扩展微服务：校园卡失物招领中心 =================
    def get_card_lost_found(self, my_student_id: str = "") -> Dict[str, Any]:
        """
        拉取全校最新捡拾到的校园一卡通招领列表，并进行学号匹配自查（带 120s 原始清单缓存 + O(1) 哈希匹配）
        """
        now = time.monotonic()
        flat_items: Optional[List[Dict[str, Any]]] = None
        by_cardno: Dict[str, Dict[str, Any]] = {}
        with self._session_lock:
            if self.last_lost_found_items is not None and (now - self.last_lost_found_time) < 120.0:
                flat_items = self.last_lost_found_items
                by_cardno = self.last_lost_found_by_cardno

        try:
            if flat_items is None:
                res = self._request_json_with_retry(
                    "GET",
                    f"{self.BASE_URL}/cardlost/wap/default/info",
                    timeout=10,
                )
                if res.get("e") != 0:
                    return {
                        "success": False,
                        "message": res.get("m", "拉取失物招领失败"),
                        "isSafe": True,
                        "records": [],
                    }

                raw_list = _as_dict(res.get("d")).get("list")
                flat_items = []
                by_cardno = {}

                if isinstance(raw_list, dict):
                    for date_key, items in raw_list.items():
                        if not isinstance(items, list):
                            continue
                        for it in items:
                            if not isinstance(it, dict):
                                continue
                            cno = str(it.get("cardno") or "").strip()
                            masked = f"{cno[:4]}****{cno[-3:]}" if len(cno) >= 8 else cno
                            entry = {
                                "id": str(it.get("id") or ""),
                                "cardno": cno,
                                "maskedCardno": masked,
                                "addr": it.get("addr") or "未标明地点",
                                "time": it.get("time") or "",
                                "date": date_key,
                                "status": it.get("status", "0"),
                            }
                            flat_items.append(entry)
                            if cno and cno not in by_cardno:
                                by_cardno[cno] = entry
                elif isinstance(raw_list, list):
                    for it in raw_list:
                        if not isinstance(it, dict):
                            continue
                        cno = str(it.get("cardno") or "").strip()
                        masked = f"{cno[:4]}****{cno[-3:]}" if len(cno) >= 8 else cno
                        entry = {
                            "id": str(it.get("id") or ""),
                            "cardno": cno,
                            "maskedCardno": masked,
                            "addr": it.get("addr") or "未标明地点",
                            "time": it.get("time") or "",
                            "date": str(it.get("created") or "")[:10] if it.get("created") else "近期",
                            "status": it.get("status", "0"),
                        }
                        flat_items.append(entry)
                        if cno and cno not in by_cardno:
                            by_cardno[cno] = entry

                with self._session_lock:
                    self.last_lost_found_items = flat_items
                    self.last_lost_found_by_cardno = by_cardno
                    self.last_lost_found_time = now

            my_id_clean = (my_student_id or "").strip()
            matched_record = by_cardno.get(my_id_clean) if my_id_clean else None

            if matched_record:
                card_status_tip = f"⚠️ 警报：在失物招领中检测到您的校园卡！捡拾地点：{matched_record['addr']}"
                is_safe = False
            elif my_id_clean:
                card_status_tip = "✅ 您的校园卡状态安全，当前未在全校失物招领名单中。"
                is_safe = True
            else:
                card_status_tip = "ℹ️ 未指定自查学号，已展示全校最新拾获登记列表。"
                is_safe = True

            return {
                "success": True,
                "isSafe": is_safe,
                "tip": card_status_tip,
                "myStudentId": my_id_clean,
                "matchedRecord": matched_record,
                "totalCount": len(flat_items),
                "records": flat_items[:30],
                "claimLocations": [
                    {"campus": "江安校区", "location": "青春广场一卡通综合服务大厅失物招领处"},
                    {"campus": "望江校区", "location": "基础教学楼一卡通服务大厅失物招领窗口"},
                    {"campus": "华西校区", "location": "华西西区活动中心一卡通服务点"},
                ],
                "lastUpdated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }
        except Exception as e:
            err_msg = str(e)
            print(f"[WfwClient] 拉取失物招领异常: {err_msg}")
            return {
                "success": False,
                "message": f"连接失物招领服务异常: {err_msg}",
                "isSafe": True,
                "records": [],
            }

    # ================= 扩展微服务：校园交通车 / 校车时刻表 =================
    def get_shuttle_bus_schedule(self, route: Optional[str] = None) -> Dict[str, Any]:
        """
        获取四川大学官方校园班车时刻表与下一班车动态倒计时（预解析常量班次 + 分钟级结果缓存）
        """
        now = datetime.datetime.now()
        is_weekend = now.weekday() >= 5
        now_total_min = now.hour * 60 + now.minute
        norm_route = str(route).strip().lower() if (route and str(route).strip()) else None
        cache_key = (now.toordinal(), now_total_min, 1 if is_weekend else 0, norm_route)

        if self._bus_cache_key == cache_key and self._bus_cache_val is not None:
            return self._bus_cache_val

        cur_time_str = f"{now.hour:02d}:{now.minute:02d}"
        day_type = "weekend" if is_weekend else "weekday"
        day_type_text = "双休日 / 节假日班次" if is_weekend else "工作日班次"
        route_defs = _BUS_ROUTES_WEEKEND if is_weekend else _BUS_ROUTES_WEEKDAY

        routes: List[Dict[str, Any]] = []
        selected_route: Optional[Dict[str, Any]] = None

        for r_id, r_name, origin, destination, station, price, tt_list, parsed_times in route_defs:
            if norm_route is not None and r_id != norm_route and norm_route not in r_name.lower():
                continue

            route_next_bus: Optional[str] = None
            route_min_diff: Optional[int] = None
            for t_str, t_min in parsed_times:
                diff = t_min - now_total_min
                if diff >= 0:
                    route_min_diff = diff
                    route_next_bus = t_str
                    break

            departures = []
            for t_str, t_min in parsed_times:
                diff = t_min - now_total_min
                is_passed = diff < 0
                is_next = (t_str == route_next_bus)
                if is_next:
                    note = f"下一班 · {route_min_diff}分钟后" if route_min_diff and route_min_diff > 0 else "即将发车"
                elif is_passed:
                    note = "已发车"
                else:
                    note = "待发车"
                departures.append({
                    "time": t_str,
                    "origin": origin,
                    "destination": destination,
                    "isNext": is_next,
                    "isPassed": is_passed,
                    "note": note,
                })

            built = {
                "id": r_id,
                "name": r_name,
                "fromCampus": origin,
                "toCampus": destination,
                "station": station,
                "price": price,
                "timetable": tt_list,
                "origin": origin,
                "destination": destination,
                "nextBus": route_next_bus,
                "countdownMinutes": route_min_diff,
                "departures": departures,
            }
            routes.append(built)
            if norm_route is not None and selected_route is None:
                selected_route = built
                break

        # 若按 route 参数未命中任何路线，回退展示全部路线
        if not routes and norm_route is not None:
            return self.get_shuttle_bus_schedule(route=None)

        focus_route = selected_route or (routes[1] if len(routes) > 1 else routes[0])
        next_bus = focus_route.get("nextBus")
        min_diff = focus_route.get("countdownMinutes")

        result: Dict[str, Any] = {
            "success": True,
            "dayType": day_type,
            "dayTypeText": day_type_text,
            "currentTime": cur_time_str,
            "nextBus": next_bus,
            "countdownMinutes": min_diff if next_bus else None,
            "isFinishedToday": next_bus is None,
            "routes": routes,
            "officialNotice": {
                "title": "四川大学校园交通车运行时刻表 (后勤保障部)",
                "noticeUrl": f"{self.BASE_URL}/wap/material?id=557",
                "images": [
                    "https://imgwfw.scu.edu.cn/image/29/ef9048ef8a77ad8544b40f7317d4a4ec.png",
                    "https://imgwfw.scu.edu.cn/image/29/cb070bc5a27863277bb3b0ba8f645704.png",
                ],
            },
            "lastUpdated": now.strftime("%Y-%m-%d %H:%M:%S"),
        }
        if selected_route is not None:
            result["selectedRoute"] = selected_route["id"]

        self._bus_cache_key = cache_key
        self._bus_cache_val = result
        return result

    # ================= 扩展微服务：我的图书馆借阅看板 =================
    def get_library_status(self, force_refresh: bool = False) -> Dict[str, Any]:
        """
        获取四川大学图书馆读者证状态、在借册数、借阅上限与欠费情况（带 3 分钟内存缓存）
        严格真实数据原则：拉取失败时如实返回 success=False，绝不伪造硬编码假读者数据。
        """
        now = time.monotonic()
        with self._session_lock:
            if not force_refresh and self.last_library_cache is not None and (now - self.last_library_time) < 180.0:
                return self.last_library_cache

        try:
            res = self._request_json_with_retry(
                "GET",
                f"{self.BASE_URL}/library/wap/default/info",
                timeout=10,
            )
            if res.get("e") != 0:
                return {
                    "success": False,
                    "message": res.get("m") or "获取图书馆读者信息失败，请检查统一身份认证状态",
                }

            data = _as_dict(_as_dict(res.get("d")).get("data"))
            zjh = str(data.get("zjh") or "").strip()
            status = data.get("zjzt") or "未知"
            qfje = _safe_float(data.get("qfje"), 0.0)
            borrowed = _safe_int(data.get("yjcs"), 0)
            max_borrow = _safe_int(data.get("zdkjcs"), 30)
            if max_borrow <= 0:
                max_borrow = 30
            total_borrowed = _safe_int(data.get("ljjycs"), 0)
            reg_date = str(data.get("zcrq") or "")
            reader_type = data.get("dzlx") or "读者"

            result = {
                "success": True,
                "readerNo": zjh,
                "readerType": reader_type,
                "status": status,
                "arrears": qfje,
                "currentBorrowed": borrowed,
                "maxBorrowable": max_borrow,
                "totalBorrowed": total_borrowed,
                "registerDate": reg_date,
                "borrowPercentage": round((borrowed / max_borrow) * 100, 1),
                "searchUrl": "https://wfw.scu.edu.cn/site/library/collection",
                "historyUrl": "https://wfw.scu.edu.cn/site/library/history",
                "lastUpdated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }
            with self._session_lock:
                self.last_library_cache = result
                self.last_library_time = now
            return result
        except Exception as e:
            print(f"[WfwClient] 获取图书馆信息异常: {e}")
            return {
                "success": False,
                "message": f"连接图书馆微服务超时或异常: {str(e)}",
            }


# 全局单例
wfw_client = SCUMicroServiceClient()

"""
后端共享状态、并发 Single-Flight 认证锁、TTL 缓存、订单注册表与原子持久化存储
所有领域路由器 (routers/*.py) 与入口 app.py 共享本模块中的状态对象，确保单例一致与测试可隔离。
"""
import concurrent.futures
import hashlib
import json
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from fastapi import HTTPException

from auth_hub import (
    AuthAccountLockedError,
    AuthInvalidCredentialsError,
    AuthUpstreamError,
    auth_hub,
    clone_session_with_cookies,
    deserialize_cookiejar,
    serialize_cookiejar,
)
from auth_security import clear_all_client_tokens, clear_all_tickets
from course_grabber import grabber_manager
from crypto_store import CredentialStore
from ele_client import ele_client
from storage_utils import read_json_file_cached, write_json_atomic
from urp_client import SCUUrpClient
from wfw_client import wfw_client

APP_VERSION = os.environ.get("SCU_APP_VERSION", "").strip().lstrip("vV") or "2.0.5"
SERVER_START_TIME = time.time()

# 优雅关停协作事件：供 SSE 长连接等监听并在关停时毫秒级退出
shutdown_event = threading.Event()

# 受控 Uvicorn Server 实例引用：支持在无控制台 pythonw.exe 下毫秒级触发优雅退出
_uvicorn_server_lock = threading.Lock()
_uvicorn_server: Any = None


def register_uvicorn_server(server: Any) -> None:
    """注册当前进程运行的 uvicorn.Server 实例，供优雅关停直接置位 should_exit"""
    global _uvicorn_server
    with _uvicorn_server_lock:
        _uvicorn_server = server


def request_graceful_shutdown(reason: str = "") -> bool:
    """
    触发服务协作式优雅关停：
    - 置位 shutdown_event（通知 SSE / 心跳 / 看门狗立即停止）
    - 若已注册 uvicorn.Server，则直接设置 should_exit = True 并返回 True
    """
    shutdown_event.set()
    with _uvicorn_server_lock:
        srv = _uvicorn_server
    if srv is not None:
        if reason:
            print(f"[SCU-URP] 收到优雅关闭请求 (reason={reason})，通知 Uvicorn 退出...")
        srv.should_exit = True
        return True
    return False

# Single-Flight 统一认证与会话状态切换锁（防并发登录雪崩触发竹云 IDaaS 锁定风控）
auth_lock = threading.RLock()

cred_store = CredentialStore()
client = SCUUrpClient()
wfw_client.bind_shared_dependencies(cred_store=cred_store, auth_lock=auth_lock)

_last_ele_auth_at: float = 0.0
_last_urp_auth_at: float = 0.0

# 凭据错误/锁号内存熔断器：(username, sha256(password)) -> {"kind": "invalid"|"locked", "msg": str, "until": float}
_LOCKOUT_BREAKER_LOCK = threading.Lock()
_LOCKOUT_BREAKER: Dict[tuple[str, str], Dict[str, Any]] = {}


def _cred_fingerprint(username: str, password: str) -> tuple[str, str]:
    u = (username or "").strip()
    p_hash = hashlib.sha256((password or "").encode("utf-8")).hexdigest()
    return (u, p_hash)


def reset_credential_breaker(username: Optional[str] = None, password: Optional[str] = None) -> None:
    """当用户主动提交新凭据登录或退出登录时重置熔断器"""
    with _LOCKOUT_BREAKER_LOCK:
        if username is None:
            _LOCKOUT_BREAKER.clear()
        elif password is not None:
            _LOCKOUT_BREAKER.pop(_cred_fingerprint(username, password), None)
        else:
            u = username.strip()
            for k in [k for k in _LOCKOUT_BREAKER if k[0] == u]:
                _LOCKOUT_BREAKER.pop(k, None)


def check_credential_breaker(username: str, password: str) -> Optional[str]:
    """若当前凭据指纹处于永久密码错误或锁号冷却熔断态，返回阻断提示文案（0 网络请求快速失败）"""
    fp = _cred_fingerprint(username, password)
    with _LOCKOUT_BREAKER_LOCK:
        rec = _LOCKOUT_BREAKER.get(fp)
        if not rec:
            return None
        until = rec.get("until")
        if until is not None and time.monotonic() >= until:
            _LOCKOUT_BREAKER.pop(fp, None)
            return None
        return str(rec.get("msg") or "账号凭据校验失败已暂停自动重试，请在设置中更新密码或改用微信扫码登录")


def record_credential_auth_failure(username: str, password: str, exc: BaseException) -> None:
    """记录凭据认证失败：密码错误永久熔断直至改密，账号锁定冷却熔断 15 分钟"""
    fp = _cred_fingerprint(username, password)
    if isinstance(exc, AuthInvalidCredentialsError):
        with _LOCKOUT_BREAKER_LOCK:
            _LOCKOUT_BREAKER[fp] = {
                "kind": "invalid",
                "msg": f"{exc}（已启用防锁号熔断保护，自动静默重登已暂停，请在设置中重新输入密码或切换微信扫码登录）",
                "until": None,
            }
    elif isinstance(exc, AuthAccountLockedError):
        with _LOCKOUT_BREAKER_LOCK:
            _LOCKOUT_BREAKER[fp] = {
                "kind": "locked",
                "msg": f"{exc}（已启用防锁号熔断保护，15 分钟内不再自动尝试密码登录）",
                "until": time.monotonic() + 900.0,
            }


def login_idscu_with_breaker(username: str, password: str, is_manual: bool = False) -> str:
    """
    带防锁号熔断器的竹云 IDaaS 登录入口：
    - 自动静默续期 (is_manual=False) 命中熔断器时 0 网络请求立即抛错
    - 用户手动登录 (is_manual=True) 允许重试并在成功后清除熔断态
    """
    if not is_manual:
        blocked_msg = check_credential_breaker(username, password)
        if blocked_msg:
            raise AuthInvalidCredentialsError(blocked_msg)
    try:
        token = auth_hub.login_by_password(username, password)
        reset_credential_breaker(username)
        return token
    except (AuthInvalidCredentialsError, AuthAccountLockedError) as exc:
        record_credential_auth_failure(username, password, exc)
        raise


def apply_ele_and_wfw_sessions(
    ele_session: Any,
    cus_no: str = "",
    cus_name: str = "",
) -> None:
    """
    严格隔离电费与微服双客户端的 requests.Session 实例，避免跨线程并发读写同一 CookieJar/headers 踩踏！
    """
    global _last_ele_auth_at
    ele_clone = clone_session_with_cookies(
        ele_session,
        headers={
            "User-Agent": auth_hub.UA,
            "Content-Type": "application/json",
            "Referer": "https://payapp.scu.edu.cn/eleFees/air/home",
        },
    )
    wfw_clone = clone_session_with_cookies(
        ele_session,
        headers={
            "User-Agent": auth_hub.UA,
            "X-Requested-With": "XMLHttpRequest",
            "Referer": "https://wfw.scu.edu.cn/site/polymerization/index",
        },
    )
    ele_client.update_session(ele_clone, cus_no, cus_name)
    wfw_client.update_session(wfw_clone)
    _last_ele_auth_at = time.monotonic()


def apply_urp_session(urp_session: Any, username: str = "", student_name: str = "") -> None:
    """应用教务处会话并记录单调时钟水位线时间戳（unified_sso 模式下清空 client.password 防误撞原生登录）"""
    global _last_urp_auth_at
    client.update_session(urp_session, username, student_name)
    _last_urp_auth_at = time.monotonic()


class _InflightCall:
    """Single-Flight 飞行槽：共享当次上游执行结果或异常，防止失败时并发 Follower 接力雪崩"""

    __slots__ = ("event", "has_result", "result", "error")

    def __init__(self):
        self.event = threading.Event()
        self.has_result = False
        self.result: Any = None
        self.error: Optional[BaseException] = None


class ApiCache:
    """
    线程安全的高性能内存 TTL 缓存，支持 Per-Key Single-Flight 并发合并防击穿与异常共享：
    - 使用 time.monotonic() 计时，避免系统时钟跳变影响缓存有效性
    - 并发请求同一未命中 Key 时仅触发一次上游拉取，成功结果与失败异常均由当批请求共享，彻底消除雪崩接力
    """

    def __init__(self):
        self._lock = threading.RLock()
        self._store: Dict[str, tuple[float, Any]] = {}
        self._json_bytes_store: Dict[str, tuple[float, bytes]] = {}
        self._inflight: Dict[str, _InflightCall] = {}
        self._generation: int = 0

    def get(self, key: str, ttl_seconds: float) -> Optional[Any]:
        with self._lock:
            entry = self._store.get(key)
            if not entry:
                return None
            ts, data = entry
            if time.monotonic() - ts <= ttl_seconds:
                return data
            self._store.pop(key, None)
            self._json_bytes_store.pop(key, None)
            return None

    def get_json_bytes(self, key: str, ttl_seconds: float) -> Optional[bytes]:
        """获取预序列化的 UTF-8 JSON 字节缓存，绕过 FastAPI 递归 jsonable_encoder 与重复序列化"""
        now = time.monotonic()
        with self._lock:
            entry = self._store.get(key)
            if not entry:
                return None
            ts, data = entry
            if now - ts > ttl_seconds:
                self._store.pop(key, None)
                self._json_bytes_store.pop(key, None)
                return None
            b_entry = self._json_bytes_store.get(key)
            if b_entry is not None and b_entry[0] == ts:
                return b_entry[1]
            raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self._json_bytes_store[key] = (ts, raw)
            return raw

    def set(self, key: str, data: Any) -> Any:
        now = time.monotonic()
        with self._lock:
            self._store[key] = (now, data)
            self._json_bytes_store.pop(key, None)
        return data

    def get_or_fetch(
        self,
        key: str,
        ttl_seconds: float,
        fetcher: Callable[[], Any],
        force_refresh: bool = False,
        cache_if: Optional[Callable[[Any], bool]] = None,
    ) -> Any:
        """带 Per-Key Single-Flight 与失败共享的缓存读穿，支持 cache_if 条件写入缓存"""
        wait_slot: Optional[_InflightCall] = None
        my_slot: Optional[_InflightCall] = None
        gen_before = 0
        with self._lock:
            gen_before = self._generation
            if not force_refresh:
                entry = self._store.get(key)
                if entry is not None:
                    ts, data = entry
                    if time.monotonic() - ts <= ttl_seconds:
                        return data
                    self._store.pop(key, None)
                    self._json_bytes_store.pop(key, None)
            existing = self._inflight.get(key)
            if existing is not None:
                wait_slot = existing
            else:
                my_slot = _InflightCall()
                self._inflight[key] = my_slot

        if wait_slot is not None:
            finished = wait_slot.event.wait(timeout=25.0)
            if not finished:
                raise TimeoutError(f"等待并发缓存拉取 ({key}) 超时")
            if wait_slot.error is not None:
                raise wait_slot.error
            if wait_slot.has_result:
                return wait_slot.result
            return fetcher()

        assert my_slot is not None
        try:
            data = fetcher()
            should_cache = True if cache_if is None else bool(cache_if(data))
            with self._lock:
                # 若飞行期间发生了全量 invalidate（如退出登录/切换学号），严禁将旧账号数据回写缓存
                if self._generation == gen_before:
                    if should_cache:
                        now = time.monotonic()
                        self._store[key] = (now, data)
                        self._json_bytes_store.pop(key, None)
                    else:
                        self._store.pop(key, None)
                        self._json_bytes_store.pop(key, None)
            my_slot.result = data
            my_slot.has_result = True
            return data
        except BaseException as exc:
            my_slot.error = exc
            raise
        finally:
            with self._lock:
                if self._inflight.get(key) is my_slot:
                    self._inflight.pop(key, None)
            my_slot.event.set()

    def invalidate(self, key: Optional[str] = None) -> None:
        with self._lock:
            if key is None:
                self._generation += 1
                self._store.clear()
                self._json_bytes_store.clear()
                self._inflight.clear()
            else:
                self._store.pop(key, None)
                self._json_bytes_store.pop(key, None)

    def invalidate_prefix(self, prefix: str) -> None:
        with self._lock:
            keys = [k for k in self._store if k.startswith(prefix)]
            for k in keys:
                self._store.pop(k, None)
                self._json_bytes_store.pop(k, None)


def activate_dual_sessions_parallel(access_token: str) -> tuple[tuple[bool, str, Dict[str, Any]], tuple[bool, str, Dict[str, Any]]]:
    """
    并发激活教务处 (URP) 与宿舍电费/微服务双系统会话：
    单侧子系统超时或故障时严格隔离，绝不拖垮另一健康子系统！
    """
    def _safe_urp() -> tuple[bool, str, Dict[str, Any]]:
        try:
            return auth_hub.activate_urp_session(access_token)
        except Exception as exc:
            return False, f"教务系统激活异常: {exc}", {}

    def _safe_ele() -> tuple[bool, str, Dict[str, Any]]:
        try:
            return auth_hub.activate_electricity_session(access_token)
        except Exception as exc:
            return False, f"电费系统激活异常: {exc}", {}

    with concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="scu_sso") as pool:
        f_urp = pool.submit(_safe_urp)
        f_ele = pool.submit(_safe_ele)
        return f_urp.result(), f_ele.result()


api_cache = ApiCache()


# ================== 电费待支付订单缓存注册表 (15 分钟 TTL) ==================
RECHARGE_ORDER_TTL_SECONDS = 15 * 60
_recharge_orders_lock = threading.RLock()
RECHARGE_ORDERS: Dict[str, Dict[str, Any]] = {}


def cleanup_expired_recharge_orders(now: Optional[float] = None) -> int:
    """清理超过 15 分钟 TTL 的待支付订单"""
    cur = now if now is not None else time.time()
    removed = 0
    with _recharge_orders_lock:
        expired_keys = []
        for order_no, order in RECHARGE_ORDERS.items():
            created_at = order.get("_createdAt")
            if isinstance(created_at, (int, float)) and (cur - created_at) > RECHARGE_ORDER_TTL_SECONDS:
                expired_keys.append(order_no)
        for key in expired_keys:
            RECHARGE_ORDERS.pop(key, None)
            removed += 1
    return removed


def save_recharge_order(order_no: str, order_data: Dict[str, Any]) -> None:
    """线程安全保存待支付订单并附带创建时间戳"""
    if not order_no:
        return
    now = time.time()
    with _recharge_orders_lock:
        cleanup_expired_recharge_orders(now)
        stored = dict(order_data)
        stored["_createdAt"] = now
        RECHARGE_ORDERS[order_no] = stored


def get_recharge_order(order_no: str) -> Optional[Dict[str, Any]]:
    """线程安全获取未过期的待支付订单"""
    if not order_no:
        return None
    now = time.time()
    with _recharge_orders_lock:
        cleanup_expired_recharge_orders(now)
        return RECHARGE_ORDERS.get(order_no)


def clear_recharge_orders() -> int:
    """清空所有缓存的待支付订单"""
    with _recharge_orders_lock:
        count = len(RECHARGE_ORDERS)
        RECHARGE_ORDERS.clear()
        return count


# ================== 课程随堂备忘与作业待办原子存储 ==================
try:
    from path_utils import get_data_dir

    TODOS_FILE = os.path.join(get_data_dir(), "todos.json")
    CUSTOM_EXAMS_FILE = os.path.join(get_data_dir(), "custom_exams.json")
except Exception:
    TODOS_FILE = os.path.join(os.path.dirname(__file__), "..", "data", "todos.json")
    CUSTOM_EXAMS_FILE = os.path.join(os.path.dirname(__file__), "..", "data", "custom_exams.json")


def load_todos() -> List[Dict[str, Any]]:
    """线程安全高速读取随堂待办列表（返回浅拷贝防调用方原地修改污染内部缓存）"""
    data = read_json_file_cached(TODOS_FILE, default=[])
    if not isinstance(data, list):
        return []
    return [dict(item) if isinstance(item, dict) else item for item in data]


def save_todos(todos: List[Dict[str, Any]]) -> bool:
    """线程安全原子保存随堂待办列表"""
    return write_json_atomic(TODOS_FILE, todos if isinstance(todos, list) else [])


def load_custom_exams() -> List[Dict[str, Any]]:
    """线程安全高速读取用户手动添加的自主安排考试列表（返回浅拷贝防污染内部缓存）"""
    data = read_json_file_cached(CUSTOM_EXAMS_FILE, default=[])
    if not isinstance(data, list):
        return []
    return [dict(item) if isinstance(item, dict) else item for item in data]


def save_custom_exams(exams: List[Dict[str, Any]]) -> bool:
    """线程安全原子保存用户手动添加的自主安排考试列表"""
    return write_json_atomic(CUSTOM_EXAMS_FILE, exams if isinstance(exams, list) else [])


# ================== 凭据初始化与测试隔离辅助 ==================
def set_cred_store(new_store: CredentialStore) -> CredentialStore:
    """替换全局 CredentialStore（供测试隔离使用，同步绑定 wfw_client 与 app 重导出引用）"""
    import sys

    global cred_store
    with auth_lock:
        cred_store = new_store
        wfw_client.bind_shared_dependencies(
            cred_store=new_store,
            auth_lock=auth_lock,
            reauth_callback=reauthenticate_wfw_sso,
        )
        app_mod = sys.modules.get("app")
        if app_mod is not None and hasattr(app_mod, "cred_store"):
            app_mod.cred_store = new_store
    return cred_store


def _apply_cookies_to_client_memory_only(raw_cookies: Any) -> None:
    if not raw_cookies:
        return
    with client._session_lock:
        client.session.cookies.clear()
        deserialize_cookiejar(client.session.cookies, raw_cookies)


def _apply_cookies_to_ele_and_wfw_memory_only(raw_cookies: Any, cus_no: str, cus_name: str) -> None:
    if not raw_cookies:
        return
    with ele_client._session_lock:
        ele_client.session.cookies.clear()
        deserialize_cookiejar(ele_client.session.cookies, raw_cookies)
        ele_client.cus_no = cus_no
        ele_client.cus_name = cus_name
        ele_client.is_logged_in = bool(cus_no)
        wfw_clone = clone_session_with_cookies(
            ele_client.session,
            headers={
                "User-Agent": auth_hub.UA,
                "X-Requested-With": "XMLHttpRequest",
                "Referer": "https://wfw.scu.edu.cn/site/polymerization/index",
            },
        )
    wfw_client.update_session(wfw_clone)


def restore_credentials_memory_only() -> None:
    """
    冷启动阶段 1（<1ms，零外部网络请求）：
    仅从本地加密存储纯内存恢复学号/姓名与 CookieJar，确保端口在 <100ms 内立即监听就绪。
    """
    with auth_lock:
        initial_creds = cred_store.load_credentials()
        if not initial_creds:
            return

        auth_type = initial_creds.get("authType", "unified_sso")
        username = initial_creds.get("username", "")
        password = initial_creds.get("password", "")
        student_name = initial_creds.get("studentName", "")
        cus_no = initial_creds.get("cusNo", "")
        cus_name = initial_creds.get("cusName", "")

        if auth_type == "unified_sso":
            client.username = username
            client.student_name = student_name
            ele_client.cus_no = cus_no or username
            ele_client.cus_name = cus_name or student_name
            if initial_creds.get("cookies"):
                _apply_cookies_to_client_memory_only(initial_creds["cookies"])
                client.is_logged_in = True
            if initial_creds.get("eleCookies"):
                _apply_cookies_to_ele_and_wfw_memory_only(
                    initial_creds["eleCookies"],
                    cus_no or username,
                    cus_name or student_name,
                )
        elif auth_type == "unified_sso_qrcode":
            if initial_creds.get("cookies"):
                _apply_cookies_to_client_memory_only(initial_creds["cookies"])
                client.username = username
                client.student_name = student_name
                client.is_logged_in = True
            if initial_creds.get("eleCookies"):
                _apply_cookies_to_ele_and_wfw_memory_only(
                    initial_creds["eleCookies"],
                    cus_no,
                    cus_name,
                )
        elif auth_type == "legacy_urp":
            if initial_creds.get("cookies"):
                _apply_cookies_to_client_memory_only(initial_creds["cookies"])
            if username and password:
                client.update_credentials(username, password)
            client.username = username
            client.student_name = student_name


def verify_restored_sessions_background() -> None:
    """冷启动阶段 2（后台线程池异步执行）：轻量验证已恢复的 Cookie 活性，不阻塞端口监听"""
    try:
        with auth_lock:
            creds = cred_store.load_credentials()
            if not creds or not creds.get("cookies"):
                return
            alive = client.verify_session_alive()
            if not alive:
                client.is_logged_in = False
    except Exception:
        pass


def init_credentials_on_startup() -> None:
    """向后兼容别名：保持零阻塞内存恢复语义"""
    restore_credentials_memory_only()


# ================== Single-Flight 认证保活与退出清理 ==================
def reauthenticate_urp_sso(expected_epoch: Optional[int] = None) -> bool:
    """
    供 urp_client.request() 在检测到会话过期时调用的统一认证透明续期回调（锁外调用避免 AB-BA 死锁）。
    返回 True 表示已成功恢复/刷新 URP 会话，False 表示无法自动续期。
    """
    try:
        ensure_authenticated(force_refresh=True, expected_epoch=expected_epoch)
        return bool(client.is_logged_in)
    except HTTPException:
        return False
    except Exception:
        return False


def reauthenticate_wfw_sso() -> bool:
    """
    供 wfw_client._ensure_session() 调用的统一认证续期回调：
    严格经过防锁号熔断器与 unified_sso 校验，并同步刷新 ele_client、wfw_client 与 cred_store。
    """
    try:
        ensure_electricity_authenticated(force_refresh=True)
        return bool(wfw_client.session is not None and wfw_client._last_verified_at > 0)
    except HTTPException:
        return False
    except Exception:
        return False


def ensure_authenticated(force_refresh: bool = False, expected_epoch: Optional[int] = None) -> None:
    """
    教务系统保活检查（Single-Flight 认证锁 + 单调时钟/世代水位线去重 + 锁号熔断保护）：
    - 若未登录或 force_refresh=True 则自动使用存储的凭据或持久化会话静默续期
    - 并发请求同时发现会话过期时仅触发一次竹云 IDaaS 登录
    """
    global _last_urp_auth_at
    req_start = time.monotonic()

    if not force_refresh and client.is_logged_in:
        return

    with auth_lock:
        if not force_refresh and client.is_logged_in:
            return
        if force_refresh and expected_epoch is not None and client._auth_epoch != expected_epoch and client.is_logged_in:
            return
        if force_refresh and _last_urp_auth_at > req_start and client.is_logged_in:
            return

        creds = cred_store.load_credentials()
        if not creds:
            raise HTTPException(status_code=401, detail="尚未配置账号凭据，请先在面板中完成统一认证")

        auth_type = creds.get("authType", "unified_sso")

        # 非强制刷新时，优先载入已保存的 Session Cookies（兼容 list[dict] 与旧 dict）
        if not force_refresh and creds.get("cookies"):
            raw_cookies = creds["cookies"]
            with client._session_lock:
                client.session.cookies.clear()
                deserialize_cookiejar(client.session.cookies, raw_cookies)
            if client.verify_session_alive():
                client.username = creds.get("username", "")
                client.student_name = creds.get("studentName", "")
                _last_urp_auth_at = time.monotonic()
                return

        # 若为统一认证账密凭据，执行带熔断器的自动静默登录与双系统并行激活
        if auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
            try:
                token = login_idscu_with_breaker(creds["username"], creds["password"], is_manual=False)
                (ok_urp, msg_urp, u_data), (ok_ele, _, e_data) = activate_dual_sessions_parallel(token)
                if ok_urp:
                    resolved_user = u_data.get("username") or creds["username"]
                    resolved_name = u_data.get("studentName", "")
                    apply_urp_session(u_data["session"], resolved_user, resolved_name)
                if ok_ele:
                    resolved_cus_no = e_data.get("cusNo") or creds["username"]
                    resolved_cus_name = e_data.get("cusName", "")
                    apply_ele_and_wfw_sessions(e_data["session"], resolved_cus_no, resolved_cus_name)
                if ok_urp:
                    update_fields: Dict[str, Any] = {
                        "cookies": u_data.get("cookies") or serialize_cookiejar(u_data["session"].cookies),
                    }
                    if ok_ele:
                        update_fields.update({
                            "eleCookies": e_data.get("cookies") or serialize_cookiejar(e_data["session"].cookies),
                            "cusNo": e_data.get("cusNo") or creds["username"],
                            "cusName": e_data.get("cusName", ""),
                        })
                    cred_store.update_credentials(**update_fields)
                    return
                raise HTTPException(status_code=503, detail=f"统一认证已通过，但教务会话暂不可用: {msg_urp}")
            except HTTPException:
                raise
            except (AuthInvalidCredentialsError, AuthAccountLockedError) as e:
                raise HTTPException(status_code=401, detail=str(e))
            except AuthUpstreamError as e:
                raise HTTPException(status_code=503, detail=f"统一认证服务暂时不可用: {e}")
            except Exception as e:
                raise HTTPException(status_code=401, detail=f"统一认证静默续期失败: {str(e)}，请重新登录")

        # 严格限制：仅 legacy_urp 模式才允许回退原生教务账密登录（防止拿统一认证密码撞原生接口）
        if auth_type == "legacy_urp" and creds.get("username") and creds.get("password"):
            client.update_credentials(creds.get("username", ""), creds.get("password", ""))
            ok, msg = client.login()
            if ok:
                _last_urp_auth_at = time.monotonic()
                return
            raise HTTPException(status_code=401, detail=f"自动登录教务处失败: {msg}")

        raise HTTPException(status_code=401, detail="当前会话已失效，请重新登录")


def ensure_electricity_authenticated(force_refresh: bool = False) -> None:
    """
    确保电费系统会话已就绪（Single-Flight 认证锁 + 熔断保护）：
    若未就绪或过期自动使用统一凭据静默激活，并通过 serialize_cookiejar + update_credentials 安全增量持久化。
    """
    global _last_ele_auth_at
    req_start = time.monotonic()

    if not force_refresh and ele_client.is_logged_in and ele_client.cus_no:
        return

    with auth_lock:
        if not force_refresh and ele_client.is_logged_in and ele_client.cus_no:
            return
        if force_refresh and _last_ele_auth_at > req_start and ele_client.is_logged_in and ele_client.cus_no:
            return

        creds = cred_store.load_credentials()
        if not creds:
            raise HTTPException(status_code=401, detail="尚未完成统一身份认证，无法查询宿舍电费")

        auth_type = creds.get("authType", "unified_sso")

        # 非强制刷新时，优先尝试恢复已保存的电费 cookies（兼容 list[dict] 与旧 dict）
        if not force_refresh and creds.get("eleCookies") and creds.get("cusNo"):
            _apply_cookies_to_ele_and_wfw_memory_only(
                creds["eleCookies"],
                creds["cusNo"],
                creds.get("cusName", ""),
            )
            if ele_client.is_logged_in:
                return

        # 若为统一认证账密，自动静默激活电费系统（带锁号熔断）
        if auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
            try:
                token = login_idscu_with_breaker(creds["username"], creds["password"], is_manual=False)
                ok_ele, msg_ele, e_data = auth_hub.activate_electricity_session(token)
                if ok_ele:
                    resolved_cus_no = e_data.get("cusNo") or creds["username"]
                    resolved_cus_name = e_data.get("cusName", "")
                    apply_ele_and_wfw_sessions(e_data["session"], resolved_cus_no, resolved_cus_name)
                    # 使用 serialize_cookiejar 彻底避免跨子域同名 JSESSIONID 抛 CookieConflictError
                    cred_store.update_credentials(
                        eleCookies=e_data.get("cookies") or serialize_cookiejar(e_data["session"].cookies),
                        cusNo=resolved_cus_no,
                        cusName=resolved_cus_name,
                    )
                    return
                raise HTTPException(status_code=503, detail=f"激活电费会话失败: {msg_ele}")
            except HTTPException:
                raise
            except (AuthInvalidCredentialsError, AuthAccountLockedError) as e:
                raise HTTPException(status_code=401, detail=str(e))
            except AuthUpstreamError as e:
                raise HTTPException(status_code=503, detail=f"统一认证服务暂时不可用: {e}")
            except Exception as e:
                raise HTTPException(status_code=401, detail=f"统一认证登录电费系统失败: {str(e)}")

        raise HTTPException(status_code=401, detail="电费会话未就绪，请在设置中通过统一身份认证登录")


def run_heartbeat_once() -> None:
    """在工作线程中执行一次受 Single-Flight 锁与熔断器保护的 Session 探针与静默保活"""
    with auth_lock:
        creds = cred_store.load_credentials()
        if not creds:
            return

        auth_type = creds.get("authType", "unified_sso")
        if auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
            if check_credential_breaker(creds["username"], creds["password"]):
                return
            if not client.verify_session_alive():
                try:
                    token = login_idscu_with_breaker(creds["username"], creds["password"], is_manual=False)
                    (ok_urp, _, u_data), (ok_ele, _, e_data) = activate_dual_sessions_parallel(token)
                    if ok_urp:
                        apply_urp_session(
                            u_data["session"],
                            u_data.get("username") or creds["username"],
                            u_data.get("studentName", ""),
                        )
                    if ok_ele:
                        apply_ele_and_wfw_sessions(
                            e_data["session"],
                            e_data.get("cusNo") or creds["username"],
                            e_data.get("cusName", ""),
                        )
                except Exception as exc:
                    print(f"[Heartbeat] 静默续期失败: {exc}")
        else:
            client.keep_alive()


# 绑定 URP 与 WFW 客户端统一认证透明续期回调（含防锁号熔断保护）
if hasattr(client, "sso_reauth_callback"):
    client.sso_reauth_callback = reauthenticate_urp_sso
else:
    setattr(client, "sso_reauth_callback", reauthenticate_urp_sso)
wfw_client.bind_shared_dependencies(
    cred_store=cred_store,
    auth_lock=auth_lock,
    reauth_callback=reauthenticate_wfw_sso,
)


def logout_all_sessions() -> None:
    """
    彻底退出所有系统并清理全部敏感态与缓存：
    - api_cache
    - cred_store
    - client (URP)
    - ele_client
    - wfw_client (session + last_card_cache + last_network_cache + 缓存时间戳)
    - RECHARGE_ORDERS
    - 短时效一次性票据池
    - 凭据错误/锁号熔断器
    """
    global _last_ele_auth_at, _last_urp_auth_at
    with auth_lock:
        api_cache.invalidate()
        cred_store.clear_credentials()
        client.clear_state()
        ele_client.clear_state()
        wfw_client.clear_state()
        clear_recharge_orders()
        clear_all_tickets()
        clear_all_client_tokens()
        reset_credential_breaker()
        auth_hub.stop_all_qrcode_sessions()
        _last_ele_auth_at = 0.0
        _last_urp_auth_at = 0.0

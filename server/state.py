"""
后端共享状态、并发 Single-Flight 认证锁、TTL 缓存、订单注册表与原子持久化存储
所有领域路由器 (routers/*.py) 与入口 app.py 共享本模块中的状态对象，确保单例一致与测试可隔离。
"""
import concurrent.futures
import json
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from fastapi import HTTPException

from auth_hub import auth_hub
from auth_security import clear_all_client_tokens, clear_all_tickets
from course_grabber import grabber_manager
from crypto_store import CredentialStore
from ele_client import ele_client
from storage_utils import read_json_file_cached, write_json_atomic
from urp_client import SCUUrpClient
from wfw_client import wfw_client

APP_VERSION = "2.2.0"
SERVER_START_TIME = time.time()

# Single-Flight 统一认证与会话状态切换锁（防并发登录雪崩触发竹云 IDaaS 锁定风控）
auth_lock = threading.RLock()

cred_store = CredentialStore()
client = SCUUrpClient()
wfw_client.bind_shared_dependencies(cred_store=cred_store, auth_lock=auth_lock)

_last_ele_auth_at: float = 0.0


class ApiCache:
    """
    线程安全的高性能内存 TTL 缓存，支持 Per-Key Single-Flight 并发合并防击穿：
    - 使用 time.monotonic() 计时，避免系统时钟跳变影响缓存有效性
    - 并发请求同一未命中 Key 时仅触发一次上游拉取，其余请求共享结果
    """

    def __init__(self):
        self._lock = threading.RLock()
        self._store: Dict[str, tuple[float, Any]] = {}
        self._json_bytes_store: Dict[str, tuple[float, bytes]] = {}
        self._inflight: Dict[str, threading.Event] = {}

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
    ) -> Any:
        """带 Per-Key Single-Flight 并发去重的缓存读穿，避免缓存击穿打爆教务系统"""
        while True:
            wait_event: Optional[threading.Event] = None
            with self._lock:
                if not force_refresh:
                    entry = self._store.get(key)
                    if entry is not None:
                        ts, data = entry
                        if time.monotonic() - ts <= ttl_seconds:
                            return data
                        self._store.pop(key, None)
                existing = self._inflight.get(key)
                if existing is not None:
                    wait_event = existing
                else:
                    my_event = threading.Event()
                    self._inflight[key] = my_event
                    break

            if wait_event is not None:
                wait_event.wait(timeout=20.0)
                force_refresh = False

        try:
            data = fetcher()
            now = time.monotonic()
            with self._lock:
                self._store[key] = (now, data)
                self._json_bytes_store.pop(key, None)
            return data
        finally:
            with self._lock:
                ev = self._inflight.pop(key, None)
            if ev is not None:
                ev.set()

    def invalidate(self, key: Optional[str] = None) -> None:
        with self._lock:
            if key is None:
                self._store.clear()
                self._json_bytes_store.clear()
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
    """并发激活教务处 (URP) 与宿舍电费/微服务双系统会话，登录握手耗时直接减半"""
    with concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="scu_sso") as pool:
        f_urp = pool.submit(auth_hub.activate_urp_session, access_token)
        f_ele = pool.submit(auth_hub.activate_electricity_session, access_token)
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
    """线程安全高速读取随堂待办列表（命中 stat 缓存时零磁盘 I/O）"""
    data = read_json_file_cached(TODOS_FILE, default=[])
    return data if isinstance(data, list) else []


def save_todos(todos: List[Dict[str, Any]]) -> bool:
    """线程安全原子保存随堂待办列表"""
    return write_json_atomic(TODOS_FILE, todos if isinstance(todos, list) else [])


def load_custom_exams() -> List[Dict[str, Any]]:
    """线程安全高速读取用户手动添加的自主安排考试列表"""
    data = read_json_file_cached(CUSTOM_EXAMS_FILE, default=[])
    return data if isinstance(data, list) else []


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
        wfw_client.bind_shared_dependencies(cred_store=new_store, auth_lock=auth_lock)
        app_mod = sys.modules.get("app")
        if app_mod is not None and hasattr(app_mod, "cred_store"):
            app_mod.cred_store = new_store
    return cred_store


def init_credentials_on_startup() -> None:
    """启动时自动检查是否有持久化的本地凭据或已保存会话并尝试静默恢复"""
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

        if auth_type == "unified_sso" and username and password:
            client.username = username
            client.student_name = student_name
            ele_client.cus_no = cus_no or username
            ele_client.cus_name = cus_name or student_name
        elif auth_type == "unified_sso_qrcode":
            if initial_creds.get("cookies"):
                client.load_session_cookies(initial_creds["cookies"])
                client.username = username
                client.student_name = student_name
            if initial_creds.get("eleCookies"):
                ele_client.set_credentials(cus_no, cus_name, initial_creds.get("eleCookies"))
        elif auth_type == "legacy_urp":
            if initial_creds.get("cookies"):
                client.load_session_cookies(initial_creds["cookies"])
            if username and password:
                client.update_credentials(username, password)
            client.username = username
            client.student_name = student_name


# ================== Single-Flight 认证保活与退出清理 ==================
def ensure_authenticated() -> None:
    """
    教务系统保活检查（Single-Flight 认证锁保护）：
    若未登录则自动使用存储的凭据或持久化会话静默登录，防止并发请求触发多次登录风控。
    """
    if client.is_logged_in:
        return

    with auth_lock:
        if client.is_logged_in:
            return

        creds = cred_store.load_credentials()
        if not creds:
            raise HTTPException(status_code=401, detail="尚未配置账号凭据，请先在面板中完成统一认证")

        auth_type = creds.get("authType", "unified_sso")

        # 优先载入已保存的 Session Cookies
        if creds.get("cookies"):
            if client.load_session_cookies(creds["cookies"]):
                client.username = creds.get("username", "")
                client.student_name = creds.get("studentName", "")
                return

        # 若为统一认证账密凭据，执行自动静默登录与双系统并行激活
        if auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
            try:
                token = auth_hub.login_by_password(creds["username"], creds["password"])
                (ok_urp, _, u_data), (ok_ele, _, e_data) = activate_dual_sessions_parallel(token)
                if ok_urp:
                    client.update_session(
                        u_data["session"],
                        u_data.get("username") or creds["username"],
                        u_data.get("studentName", ""),
                    )
                if ok_ele:
                    ele_client.update_session(
                        e_data["session"],
                        e_data.get("cusNo") or creds["username"],
                        e_data.get("cusName", ""),
                    )
                    wfw_client.update_session(e_data["session"])
                    global _last_ele_auth_at
                    _last_ele_auth_at = time.time()
                return
            except Exception as e:
                raise HTTPException(status_code=401, detail=f"统一认证静默续期失败: {str(e)}，请重新登录")

        # 若为旧教务账密凭据
        if creds.get("username") and creds.get("password"):
            client.update_credentials(creds.get("username", ""), creds.get("password", ""))
            ok, msg = client.login()
            if ok:
                return
            raise HTTPException(status_code=401, detail=f"自动登录教务处失败: {msg}")

        raise HTTPException(status_code=401, detail="当前会话已失效，请重新登录")


def ensure_electricity_authenticated(force_refresh: bool = False) -> None:
    """
    确保电费系统会话已就绪（Single-Flight 认证锁保护）：
    若未就绪或过期自动使用统一凭据静默激活，并通过 update_credentials 安全增量保存电费会话字段。
    """
    global _last_ele_auth_at
    req_start = time.time()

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

        # 非强制刷新时，优先尝试恢复已保存的电费 cookies
        if not force_refresh and creds.get("eleCookies") and creds.get("cusNo"):
            ele_client.set_credentials(creds["cusNo"], creds.get("cusName", ""), creds.get("eleCookies"))
            if ele_client.is_logged_in:
                return

        # 若为统一认证账密，自动静默激活电费系统
        if auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
            try:
                token = auth_hub.login_by_password(creds["username"], creds["password"])
                ok_ele, msg_ele, e_data = auth_hub.activate_electricity_session(token)
                if ok_ele:
                    resolved_cus_no = e_data.get("cusNo") or creds["username"]
                    resolved_cus_name = e_data.get("cusName", "")
                    ele_client.update_session(e_data["session"], resolved_cus_no, resolved_cus_name)
                    wfw_client.update_session(e_data["session"])
                    _last_ele_auth_at = time.time()
                    # 安全增量更新电费会话字段，绝不覆盖/丢失已有密码
                    cred_store.update_credentials(
                        eleCookies=e_data["session"].cookies.get_dict(),
                        cusNo=resolved_cus_no,
                        cusName=resolved_cus_name,
                    )
                    return
                raise HTTPException(status_code=500, detail=f"激活电费会话失败: {msg_ele}")
            except HTTPException:
                raise
            except Exception as e:
                raise HTTPException(status_code=401, detail=f"统一认证登录电费系统失败: {str(e)}")

        raise HTTPException(status_code=401, detail="电费会话未就绪，请在设置中通过统一身份认证登录")


def run_heartbeat_once() -> None:
    """在工作线程中执行一次受 Single-Flight 锁保护的 Session 探针与静默保活"""
    with auth_lock:
        creds = cred_store.load_credentials()
        if not creds:
            return

        auth_type = creds.get("authType", "unified_sso")
        if auth_type == "unified_sso" and creds.get("username") and creds.get("password"):
            if not client.verify_session_alive():
                try:
                    token = auth_hub.login_by_password(creds["username"], creds["password"])
                    (ok_urp, _, u_data), (ok_ele, _, e_data) = activate_dual_sessions_parallel(token)
                    if ok_urp:
                        client.update_session(u_data["session"], u_data["username"], u_data["studentName"])
                    if ok_ele:
                        ele_client.update_session(e_data["session"], e_data["cusNo"], e_data["cusName"])
                        wfw_client.update_session(e_data["session"])
                        global _last_ele_auth_at
                        _last_ele_auth_at = time.time()
                except Exception:
                    pass
        else:
            client.keep_alive()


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
    """
    global _last_ele_auth_at
    with auth_lock:
        api_cache.invalidate()
        cred_store.clear_credentials()
        client.clear_state()
        ele_client.clear_state()
        wfw_client.clear_state()
        clear_recharge_orders()
        clear_all_tickets()
        clear_all_client_tokens()
        auth_hub.stop_all_qrcode_sessions()
        _last_ele_auth_at = 0.0

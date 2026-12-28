"""
本地 API 访问安全鉴权模块 (受信客户端绑定令牌交付 + 纯 ASGI 高性能中间件)
核心安全模型：
1. Master Token（宿主主密钥）：
   - 优先通过父子进程环境变量 SCU_AUTH_TOKEN 注入（不落盘），仅由受信 Host 与后端共享
   - 绝对禁止通过任何未鉴权 HTTP 端点对外发放（彻底阻断其他本机进程窃取通用凭据）
2. Client-Bound Session Token（受信客户端绑定令牌，前缀 `cli_`）：
   - 仅允许持有 Master Token 的受信 Host（或凭 Host 预签发的一次性 `gnt_` 引导码）签发
   - 强绑定 (clientId, origin, expiresAt)，每次请求须同时校验 X-Client-Id 与精确 Origin
   - 仅授予普通业务接口与 Ticket 签发权限，禁止访问 Host 专用管理接口
3. Bootstrap Grant（一次性客户端引导码，前缀 `gnt_`）：
   - 仅由持有 Master Token 的 Host 签发，绑定 (clientId, origin)，默认 60s 有效、用后即焚
4. Short-Lived Action Ticket（短时效一次性 URL 票据，前缀 `tkt_`）：
   - 绑定 scope (download / pay / sse) 与路径白名单，用后即焚，避免 URL 泄露长期令牌
5. 纯 ASGI 零包装中间件，消除 Starlette BaseHTTPMiddleware 开销
"""
import hmac
import os
import re
import secrets
import threading
import time
from typing import Any, Dict, Optional, Tuple
from urllib.parse import parse_qsl

from fastapi import HTTPException, Request, status
from starlette.types import ASGIApp, Receive, Scope, Send

from path_utils import get_auth_secret_path

# 最小化免鉴权白名单（已彻底移除 /api/auth/token 与默认免鉴权的 /docs /redoc /openapi.json）
EXEMPT_PATHS = frozenset({
    "/",
    "/api/status",
    "/api/health",
    "/api/auth/token",           # 路由内部强制返回 403，明确告知通用令牌接口已停用
    "/api/auth/token/exchange",  # 路由内部强制校验一次性 gnt_ 引导码 + clientId + Origin
    "/favicon.ico",
    "/robots.txt",
})


def are_api_docs_public() -> bool:
    """默认关闭 OpenAPI/Swagger 免鉴权公开访问；仅当显式设置 SCU_ENABLE_DOCS=1 时免鉴权开放"""
    return os.environ.get("SCU_ENABLE_DOCS", "").strip().lower() in ("1", "true", "yes", "on")

# 仅允许宿主主密钥 (Master Token) 访问的高危管理端点，禁止 cli_ 客户端令牌越权调用
HOST_ONLY_PATHS = frozenset({
    "/api/auth/client-token",
    "/api/auth/client-grant",
    "/api/system/shutdown",
})

# 精确 CORS 与来源隔离正则：
# 仅放行本地回环地址与受信任的本地桌面宿主/扩展 Webview 协议，绝不放行 "null" 或任意公网域
TRUSTED_ORIGIN_REGEX = (
    r"^("
    r"https?://(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d{1,5})?"
    r"|(tauri|dsh|dsh-app|cordis|vscode-webview|app|electron|chrome-extension)://[a-zA-Z0-9._\-:]*"
    r")$"
)
_TRUSTED_ORIGIN_PATTERN = re.compile(TRUSTED_ORIGIN_REGEX, re.IGNORECASE)
_CLIENT_ID_PATTERN = re.compile(r"^[a-zA-Z0-9._\-:]{4,128}$")

# 短时效 Ticket 作用域默认有效期（秒）与允许访问的路径白名单
TICKET_SCOPE_DEFAULT_TTL: Dict[str, int] = {
    "download": 60,
    "pay": 60,
    "sse": 120,
}

TICKET_SCOPE_ALLOWED_PATHS: Dict[str, Tuple[str, ...]] = {
    "download": (
        "/api/schedule/export-ics",
        "/api/exams/export-ics",
        "/api/grades/export-csv",
    ),
    "pay": (
        "/api/electricity/pay_gateway",
    ),
    "sse": (
        "/api/grab/logs/stream",
    ),
}

CLIENT_TOKEN_DEFAULT_TTL = 1800   # 客户端绑定令牌默认 30 分钟有效
CLIENT_TOKEN_MAX_TTL = 7200       # 最长 2 小时
CLIENT_GRANT_DEFAULT_TTL = 60     # 一次性引导码默认 60 秒有效
CLIENT_GRANT_MAX_TTL = 180

_CACHED_TOKEN: Optional[str] = None
_CACHED_TOKEN_MTIME_NS: Optional[int] = None
_LAST_SECRET_RELOAD_MONO: float = 0.0
_SECRET_RELOAD_THROTTLE_SEC: float = 1.0
MAX_ACTIVE_TICKETS = 256
MAX_ACTIVE_CLIENT_GRANTS = 256

_TICKET_LOCK = threading.RLock()
_TICKETS: Dict[str, Dict[str, Any]] = {}
_NEXT_TICKET_PRUNE_AT: float = 0.0

_CLIENT_AUTH_LOCK = threading.RLock()
_CLIENT_TOKENS: Dict[str, Dict[str, Any]] = {}
_NEXT_CLIENT_TOKEN_PRUNE_AT: float = 0.0
_CLIENT_GRANTS: Dict[str, Dict[str, Any]] = {}
_NEXT_CLIENT_GRANT_PRUNE_AT: float = 0.0

# 预编码 401 / 403 响应体与响应头，热路径零重复 JSON 序列化
_UNAUTHORIZED_BODY = (
    b'{"detail":"Unauthorized: \xe7\xbc\xba\xe5\xb0\x91\xe6\x9c\x89\xe6\x95\x88\xe8\xae\xa4\xe8\xaf\x81'
    b'\xe4\xbb\xa4\xe7\x89\x8c (Missing or invalid X-Auth-Token / Bearer token)"}'
)
_UNAUTHORIZED_HEADERS = [
    (b"content-type", b"application/json"),
    (b"content-length", str(len(_UNAUTHORIZED_BODY)).encode("ascii")),
]
_FORBIDDEN_HOST_ONLY_BODY = (
    b'{"detail":"Forbidden: \xe8\xaf\xa5\xe7\xae\xa1\xe7\x90\x86\xe6\x8e\xa5\xe5\x8f\xa3\xe4\xbb\x85'
    b'\xe5\x85\x81\xe8\xae\xb8\xe5\x8f\x97\xe4\xbf\xa1\xe5\xae\xbf\xe4\xb8\xbb\xe4\xb8\xbb\xe5\xaf\x86\xe9\x92\xa5\xe8\xb0\x83\xe7\x94\xa8"}'
)
_FORBIDDEN_HOST_ONLY_HEADERS = [
    (b"content-type", b"application/json"),
    (b"content-length", str(len(_FORBIDDEN_HOST_ONLY_BODY)).encode("ascii")),
]


def is_trusted_origin(origin: Optional[str]) -> bool:
    """
    严格校验 HTTP Origin 是否为受信任的本地回环或桌面 Webview 来源。
    明确拒绝 'null'（防御 sandbox iframe 跨站窃取）以及 localhost.evil.com 类后缀伪造。
    """
    if not origin or not isinstance(origin, str):
        return False
    cleaned = origin.strip()
    if not cleaned or cleaned.lower() == "null":
        return False
    return bool(_TRUSTED_ORIGIN_PATTERN.match(cleaned))


def normalize_trusted_origin(origin: Optional[str]) -> Optional[str]:
    """校验并规范化受信任来源（去除末尾斜杠并转小写）"""
    if not is_trusted_origin(origin):
        return None
    return str(origin).strip().rstrip("/").lower()


def is_valid_client_id(client_id: Optional[str]) -> bool:
    """校验受信客户端实例标识格式"""
    if not client_id or not isinstance(client_id, str):
        return False
    return bool(_CLIENT_ID_PATTERN.match(client_id.strip()))


def get_or_create_secret_token() -> str:
    """
    加载或初始化本地主 Secret Token：
    1. 优先读取由受信宿主通过进程环境变量注入的 SCU_AUTH_TOKEN（运行期动态密钥，不落盘）
    2. 其次读取 server/.auth_secret 文件内容（兼容独立运行场景）
    3. 若不存在则安全生成 32 字节 (64 位 hex) 高熵随机字符串并写入 0600 权限文件
    """
    global _CACHED_TOKEN, _CACHED_TOKEN_MTIME_NS

    env_token = os.environ.get("SCU_AUTH_TOKEN", "").strip()
    if env_token:
        _CACHED_TOKEN = env_token
        _CACHED_TOKEN_MTIME_NS = None
        return env_token

    secret_file = get_auth_secret_path()
    try:
        st = os.stat(secret_file)
        if _CACHED_TOKEN and _CACHED_TOKEN_MTIME_NS == st.st_mtime_ns:
            return _CACHED_TOKEN
        was_cold_load = _CACHED_TOKEN is None
        token = secret_file.read_text(encoding="utf-8").strip()
        if token:
            if was_cold_load:
                try:
                    from storage_utils import restrict_sensitive_file_permissions

                    restrict_sensitive_file_permissions(secret_file)
                except Exception:
                    pass
            _CACHED_TOKEN = token
            _CACHED_TOKEN_MTIME_NS = st.st_mtime_ns
            return token
    except FileNotFoundError:
        pass
    except Exception as e:
        print(f"[AuthSecurity] 读取 .auth_secret 失败: {e}")

    new_token = secrets.token_hex(32)
    try:
        from storage_utils import write_bytes_atomic

        write_bytes_atomic(secret_file, new_token.encode("utf-8"), chmod_mode=0o600)
        try:
            _CACHED_TOKEN_MTIME_NS = os.stat(secret_file).st_mtime_ns
        except OSError:
            _CACHED_TOKEN_MTIME_NS = None
    except Exception as e:
        print(f"[AuthSecurity] 写入 .auth_secret 失败: {e}")

    _CACHED_TOKEN = new_token
    return new_token


def get_secret_token() -> str:
    """获取当前生效的主 Secret Token (带内存缓存)"""
    global _CACHED_TOKEN
    env_token = os.environ.get("SCU_AUTH_TOKEN", "").strip()
    if env_token:
        _CACHED_TOKEN = env_token
        return env_token
    if not _CACHED_TOKEN:
        _CACHED_TOKEN = get_or_create_secret_token()
    return _CACHED_TOKEN


def verify_token(token: Optional[str]) -> bool:
    """
    恒定时间验证宿主主 Token (Master Token)，抵御时序侧信道反推攻击。
    重读磁盘增加 1.0s 最小节流窗口，避免恶意或过期客户端高并发 401 时阻塞事件循环做 os.stat。
    """
    global _LAST_SECRET_RELOAD_MONO
    if not token or not isinstance(token, str):
        return False

    token_clean = token.strip()
    if not token_clean:
        return False

    expected = get_secret_token()
    if hmac.compare_digest(token_clean, expected):
        return True

    # 若环境变量已注入主密钥，绝不回退读磁盘
    if os.environ.get("SCU_AUTH_TOKEN", "").strip():
        return False

    now_mono = time.monotonic()
    if (now_mono - _LAST_SECRET_RELOAD_MONO) < _SECRET_RELOAD_THROTTLE_SEC:
        return False
    _LAST_SECRET_RELOAD_MONO = now_mono

    reloaded = get_or_create_secret_token()
    if reloaded != expected:
        return hmac.compare_digest(token_clean, reloaded)
    return False


# ================== 受信客户端绑定令牌 (cli_*) 与一次性引导码 (gnt_*) ==================

def _prune_expired_client_tokens_locked(now: Optional[float] = None, force: bool = False) -> None:
    global _NEXT_CLIENT_TOKEN_PRUNE_AT
    if not _CLIENT_TOKENS:
        _NEXT_CLIENT_TOKEN_PRUNE_AT = 0.0
        return
    cur = now if now is not None else time.time()
    if not force and _NEXT_CLIENT_TOKEN_PRUNE_AT > cur:
        return
    expired = []
    earliest = float("inf")
    for k, v in _CLIENT_TOKENS.items():
        exp = v.get("expiresAt", 0)
        if exp <= cur:
            expired.append(k)
        elif exp < earliest:
            earliest = exp
    for k in expired:
        _CLIENT_TOKENS.pop(k, None)
    _NEXT_CLIENT_TOKEN_PRUNE_AT = earliest if earliest != float("inf") else 0.0


def _prune_expired_client_grants_locked(now: Optional[float] = None, force: bool = False) -> None:
    global _NEXT_CLIENT_GRANT_PRUNE_AT
    if not _CLIENT_GRANTS:
        _NEXT_CLIENT_GRANT_PRUNE_AT = 0.0
        return
    cur = now if now is not None else time.time()
    if not force and _NEXT_CLIENT_GRANT_PRUNE_AT > cur:
        return
    expired = []
    earliest = float("inf")
    for k, v in _CLIENT_GRANTS.items():
        exp = v.get("expiresAt", 0)
        if exp <= cur:
            expired.append(k)
        elif exp < earliest:
            earliest = exp
    for k in expired:
        _CLIENT_GRANTS.pop(k, None)
    _NEXT_CLIENT_GRANT_PRUNE_AT = earliest if earliest != float("inf") else 0.0


def issue_client_token(
    client_id: str,
    origin: str,
    ttl_seconds: Optional[int] = None,
) -> Dict[str, Any]:
    """
    签发绑定到特定受信客户端实例与来源的短期会话令牌 (`cli_*`)：
    - 强制校验 client_id 格式合法
    - 强制校验 origin 属于受信任本地/桌面 Webview 白名单（绝不接受空 origin 或 'null'）
    - 每次请求均强制校验 X-Client-Id + Origin 精确一致，其他本机进程或跨源网页无法盗用
    """
    global _NEXT_CLIENT_TOKEN_PRUNE_AT
    if not is_valid_client_id(client_id):
        raise ValueError("无效的客户端标识 clientId（需为 4~128 位字母/数字/._-:）")
    norm_origin = normalize_trusted_origin(origin)
    if not norm_origin:
        raise ValueError(f"非受信任的客户端来源 origin={origin!r}，拒绝签发绑定令牌")

    clean_cid = client_id.strip()
    ttl = CLIENT_TOKEN_DEFAULT_TTL if ttl_seconds is None else max(30, min(CLIENT_TOKEN_MAX_TTL, int(ttl_seconds)))
    now = time.time()
    expires_at = now + ttl
    token = f"cli_{secrets.token_urlsafe(32)}"

    with _CLIENT_AUTH_LOCK:
        _prune_expired_client_tokens_locked(now)
        # 防止同一进程无限制膨胀内存，限制最大活跃客户端令牌数
        if len(_CLIENT_TOKENS) >= 128:
            oldest_key = min(_CLIENT_TOKENS.items(), key=lambda kv: kv[1].get("createdAt", 0))[0]
            _CLIENT_TOKENS.pop(oldest_key, None)
        _CLIENT_TOKENS[token] = {
            "clientId": clean_cid,
            "origin": norm_origin,
            "createdAt": now,
            "expiresAt": expires_at,
        }
        if _NEXT_CLIENT_TOKEN_PRUNE_AT == 0.0 or expires_at < _NEXT_CLIENT_TOKEN_PRUNE_AT:
            _NEXT_CLIENT_TOKEN_PRUNE_AT = expires_at

    return {
        "token": token,
        "tokenType": "client_bound",
        "clientId": clean_cid,
        "origin": norm_origin,
        "expiresIn": ttl,
        "expiresAt": int(expires_at),
    }


def verify_client_token(
    token: Optional[str],
    client_id: Optional[str],
    origin: Optional[str],
) -> bool:
    """
    严格校验受信客户端绑定令牌 (`cli_*`)：
    1. 令牌存在且未过期
    2. 请求头 X-Client-Id 恒定时间精确匹配绑定 clientId
    3. 请求头 Origin 非空且恒定时间精确匹配绑定 origin（阻止无 Origin 的本机其他进程与跨源页面复用）
    """
    if not token or not isinstance(token, str):
        return False
    cleaned = token.strip()
    if not cleaned.startswith("cli_"):
        return False
    if not client_id or not isinstance(client_id, str):
        return False
    norm_origin = normalize_trusted_origin(origin)
    if not norm_origin:
        return False

    clean_cid = client_id.strip()
    now = time.time()
    with _CLIENT_AUTH_LOCK:
        record = _CLIENT_TOKENS.get(cleaned)
        if not record:
            return False
        if record["expiresAt"] <= now:
            _CLIENT_TOKENS.pop(cleaned, None)
            _prune_expired_client_tokens_locked(now)
            return False
        if not hmac.compare_digest(clean_cid, record["clientId"]):
            return False
        if not hmac.compare_digest(norm_origin, record["origin"]):
            return False
        return True


def issue_client_grant(
    client_id: str,
    origin: str,
    ttl_seconds: Optional[int] = None,
) -> Dict[str, Any]:
    """
    签发一次性客户端引导码 (`gnt_*`)：
    供受信宿主转交给指定前端实例，前端凭 (grant, X-Client-Id, Origin) 到 /api/auth/token/exchange 一次性换取 cli_* 令牌。
    """
    global _NEXT_CLIENT_GRANT_PRUNE_AT
    if not is_valid_client_id(client_id):
        raise ValueError("无效的客户端标识 clientId")
    norm_origin = normalize_trusted_origin(origin)
    if not norm_origin:
        raise ValueError(f"非受信任的客户端来源 origin={origin!r}")

    clean_cid = client_id.strip()
    ttl = CLIENT_GRANT_DEFAULT_TTL if ttl_seconds is None else max(5, min(CLIENT_GRANT_MAX_TTL, int(ttl_seconds)))
    now = time.time()
    expires_at = now + ttl
    grant = f"gnt_{secrets.token_urlsafe(32)}"

    with _CLIENT_AUTH_LOCK:
        _prune_expired_client_grants_locked(now)
        if len(_CLIENT_GRANTS) >= MAX_ACTIVE_CLIENT_GRANTS:
            oldest_key = min(_CLIENT_GRANTS.items(), key=lambda kv: kv[1].get("createdAt", 0))[0]
            _CLIENT_GRANTS.pop(oldest_key, None)
        _CLIENT_GRANTS[grant] = {
            "clientId": clean_cid,
            "origin": norm_origin,
            "createdAt": now,
            "expiresAt": expires_at,
        }
        if _NEXT_CLIENT_GRANT_PRUNE_AT == 0.0 or expires_at < _NEXT_CLIENT_GRANT_PRUNE_AT:
            _NEXT_CLIENT_GRANT_PRUNE_AT = expires_at

    return {
        "grant": grant,
        "clientId": clean_cid,
        "origin": norm_origin,
        "expiresIn": ttl,
        "expiresAt": int(expires_at),
        "singleUse": True,
    }


def exchange_client_grant(
    grant: Optional[str],
    client_id: Optional[str],
    origin: Optional[str],
    ttl_seconds: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """
    校验并一次性消费引导码 (`gnt_*`)，换发绑定同一 (clientId, origin) 的客户端会话令牌 (`cli_*`)。
    任何参数不匹配、缺失 Origin 或重放均立即返回 None。
    """
    if not grant or not isinstance(grant, str):
        return None
    cleaned = grant.strip()
    if not cleaned.startswith("gnt_"):
        return None
    if not client_id or not isinstance(client_id, str):
        return None
    norm_origin = normalize_trusted_origin(origin)
    if not norm_origin:
        return None

    clean_cid = client_id.strip()
    now = time.time()
    with _CLIENT_AUTH_LOCK:
        record = _CLIENT_GRANTS.get(cleaned)
        if not record:
            return None
        if record["expiresAt"] <= now:
            _CLIENT_GRANTS.pop(cleaned, None)
            _prune_expired_client_grants_locked(now)
            return None
        if not hmac.compare_digest(clean_cid, record["clientId"]):
            return None
        if not hmac.compare_digest(norm_origin, record["origin"]):
            return None
        # 校验通过立即销毁，严禁重放
        _CLIENT_GRANTS.pop(cleaned, None)

    return issue_client_token(client_id=clean_cid, origin=norm_origin, ttl_seconds=ttl_seconds)


def clear_all_client_tokens() -> int:
    """清空所有活跃的客户端绑定令牌与一次性引导码（退出登录时一并吊销）"""
    global _NEXT_CLIENT_TOKEN_PRUNE_AT, _NEXT_CLIENT_GRANT_PRUNE_AT
    with _CLIENT_AUTH_LOCK:
        count = len(_CLIENT_TOKENS) + len(_CLIENT_GRANTS)
        _CLIENT_TOKENS.clear()
        _CLIENT_GRANTS.clear()
        _NEXT_CLIENT_TOKEN_PRUNE_AT = 0.0
        _NEXT_CLIENT_GRANT_PRUNE_AT = 0.0
        return count


def get_active_client_token_count() -> int:
    """返回当前活跃的客户端绑定令牌数量"""
    with _CLIENT_AUTH_LOCK:
        _prune_expired_client_tokens_locked(force=True)
        return len(_CLIENT_TOKENS)


# ================== 短时效一次性 Action Ticket (tkt_*) ==================

def _prune_expired_tickets_locked(now: Optional[float] = None, force: bool = False) -> None:
    """惰性清理内存中已过期的短时效票据（调用方须已持有 _TICKET_LOCK）"""
    global _NEXT_TICKET_PRUNE_AT
    if not _TICKETS:
        _NEXT_TICKET_PRUNE_AT = 0.0
        return
    cur = now if now is not None else time.time()
    if not force and _NEXT_TICKET_PRUNE_AT > cur:
        return
    expired = []
    earliest_live = float("inf")
    for k, v in _TICKETS.items():
        exp = v.get("expiresAt", 0)
        if exp <= cur:
            expired.append(k)
        elif exp < earliest_live:
            earliest_live = exp
    for k in expired:
        _TICKETS.pop(k, None)
    _NEXT_TICKET_PRUNE_AT = earliest_live if earliest_live != float("inf") else 0.0


def issue_ticket(
    scope: str = "download",
    ttl_seconds: Optional[int] = None,
    single_use: bool = True,
) -> Dict[str, Any]:
    """
    颁发短时效一次性 Ticket：
    - scope: "download" (默认 60s) | "pay" (默认 60s) | "sse" (默认 120s)
    - single_use: 默认一次性消费，用后即焚
    """
    global _NEXT_TICKET_PRUNE_AT
    norm_scope = (scope or "download").strip().lower()
    if norm_scope not in TICKET_SCOPE_DEFAULT_TTL:
        allowed = ", ".join(sorted(TICKET_SCOPE_DEFAULT_TTL.keys()))
        raise ValueError(f"不支持的 Ticket 作用域 '{scope}'，允许值: {allowed}")

    default_ttl = TICKET_SCOPE_DEFAULT_TTL[norm_scope]
    ttl = default_ttl if ttl_seconds is None else max(1, min(300, int(ttl_seconds)))
    now = time.time()
    expires_at = now + ttl
    ticket = f"tkt_{secrets.token_urlsafe(32)}"

    with _TICKET_LOCK:
        _prune_expired_tickets_locked(now)
        if len(_TICKETS) >= MAX_ACTIVE_TICKETS:
            oldest_key = min(_TICKETS.items(), key=lambda kv: kv[1].get("createdAt", 0))[0]
            _TICKETS.pop(oldest_key, None)
        _TICKETS[ticket] = {
            "scope": norm_scope,
            "createdAt": now,
            "expiresAt": expires_at,
            "singleUse": bool(single_use),
        }
        if _NEXT_TICKET_PRUNE_AT == 0.0 or expires_at < _NEXT_TICKET_PRUNE_AT:
            _NEXT_TICKET_PRUNE_AT = expires_at

    return {
        "ticket": ticket,
        "scope": norm_scope,
        "expiresIn": ttl,
        "expiresAt": int(expires_at),
        "singleUse": bool(single_use),
    }


def verify_and_consume_ticket(ticket: Optional[str], path: str = "") -> bool:
    """
    校验并按需消费短时效一次性 Ticket：
    1. 校验存在且未过期
    2. 校验请求路径符合该 Ticket 的 scope 白名单
    3. singleUse=True 时验证成功后立即销毁，防止重放
    """
    if not ticket or not isinstance(ticket, str):
        return False
    cleaned = ticket.strip()
    if not cleaned.startswith("tkt_"):
        return False

    norm_path = (path or "").rstrip("/") or "/"
    now = time.time()

    with _TICKET_LOCK:
        record = _TICKETS.get(cleaned)
        if not record:
            return False

        if record["expiresAt"] <= now:
            _TICKETS.pop(cleaned, None)
            _prune_expired_tickets_locked(now)
            return False

        scope = record["scope"]
        allowed_paths = TICKET_SCOPE_ALLOWED_PATHS.get(scope, ())
        if norm_path and allowed_paths and norm_path not in allowed_paths:
            return False

        # 仅对 SSE 长连接票据允许在 TTL 内同路径幂等重连（防止浏览器 EventSource 断线重连撞 401 死机）
        # 严格保留 download / pay 的 singleUse 首次即焚安全契约
        if scope != "sse" and record.get("singleUse", True):
            _TICKETS.pop(cleaned, None)

        return True


def clear_all_tickets() -> int:
    """清空所有未过期的短时效 Ticket（用于用户退出登录时一并失效）"""
    global _NEXT_TICKET_PRUNE_AT
    with _TICKET_LOCK:
        count = len(_TICKETS)
        _TICKETS.clear()
        _NEXT_TICKET_PRUNE_AT = 0.0
        return count


def get_active_ticket_count() -> int:
    """返回当前活跃票据数量（便于监控与测试）"""
    with _TICKET_LOCK:
        _prune_expired_tickets_locked(force=True)
        return len(_TICKETS)


# ================== 请求提取与校验工具 ==================

def extract_header_token(request: Request) -> Optional[str]:
    """仅从 HTTP 请求头提取认证令牌（X-Auth-Token 或 Authorization: Bearer）"""
    token = request.headers.get("x-auth-token")
    if token:
        return token.strip()

    auth_header = request.headers.get("authorization")
    if auth_header:
        parts = auth_header.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            return parts[1].strip()
        if len(parts) == 1:
            return parts[0].strip()

    return None


def extract_query_token(request: Request) -> Optional[str]:
    """从 URL 查询参数提取令牌或短时效 Ticket (token / auth_token)"""
    token = request.query_params.get("token") or request.query_params.get("auth_token")
    if token:
        return token.strip()
    return None


def extract_token_from_request(request: Request) -> Optional[str]:
    return extract_header_token(request) or extract_query_token(request)


def verify_request_session(request: Request) -> Tuple[bool, str]:
    """
    校验 Request 是否携带有效会话凭据：
    返回 (是否通过, 凭据类型: "master" | "client" | "")
    """
    header_token = extract_header_token(request)
    if header_token:
        if verify_token(header_token):
            return True, "master"
        if header_token.startswith("cli_"):
            client_id = request.headers.get("x-client-id")
            origin = request.headers.get("origin")
            if verify_client_token(header_token, client_id=client_id, origin=origin):
                return True, "client"
    return False, ""


def is_exempt_path(path: str) -> bool:
    """检查请求路径是否处于免鉴权白名单中"""
    normalized = path.rstrip("/") or "/"
    if normalized in EXEMPT_PATHS:
        return True
    if are_api_docs_public() and (
        normalized in ("/docs", "/redoc", "/openapi.json")
        or normalized.startswith(("/docs/", "/redoc/"))
    ):
        return True
    return False


async def require_auth_token(request: Request) -> str:
    """FastAPI 路由依赖项：仅接受有效宿主主 Token"""
    token = extract_header_token(request) or extract_query_token(request)
    if not verify_token(token):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized: 缺少有效主认证令牌 (Missing or invalid Master X-Auth-Token)",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token  # type: ignore


def _extract_scope_auth_headers(headers: list[Tuple[bytes, bytes]]) -> Tuple[Optional[str], Optional[str], str]:
    """直接从原始 ASGI headers 字节对中提取 Token、X-Client-Id 与 Origin，零对象分配"""
    x_token: Optional[str] = None
    auth_val: Optional[str] = None
    client_id: Optional[str] = None
    origin = ""
    for k, v in headers:
        kl = k.lower()
        if kl == b"x-auth-token":
            x_token = v.decode("latin-1").strip()
        elif kl == b"authorization":
            auth_val = v.decode("latin-1").strip()
        elif kl == b"x-client-id":
            client_id = v.decode("latin-1").strip()
        elif kl == b"origin":
            origin = v.decode("latin-1")

    token = x_token
    if not token and auth_val:
        parts = auth_val.split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            token = parts[1].strip()
        elif len(parts) == 1:
            token = parts[0].strip()
    return token, client_id, origin


def _extract_scope_query_token(query_bytes: bytes) -> Optional[str]:
    """仅当 query_string 中含 token 字样时才解析，避免热路径无意义解析查询串"""
    if not query_bytes or b"token" not in query_bytes:
        return None
    try:
        qs = query_bytes.decode("latin-1")
    except Exception:
        return None
    for k, v in parse_qsl(qs, keep_blank_values=False):
        if k == "token" or k == "auth_token":
            cleaned = v.strip()
            if cleaned:
                return cleaned
    return None


class SecurityAuthMiddleware:
    """
    纯 ASGI 全局安全鉴权中间件：
    - Master Token：允许访问全部路由（含 HOST_ONLY_PATHS）
    - Client-Bound Token (`cli_*`)：强制校验 X-Client-Id 与精确 Origin，禁止访问 HOST_ONLY_PATHS
    - Short-Lived Ticket (`tkt_*`)：仅允许通过 Query 参数一次性访问白名单路径
    """

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # 1. 放行 CORS OPTIONS 预检请求
        method = scope.get("method", "")
        if method == "OPTIONS":
            await self.app(scope, receive, send)
            return

        # 2. 检查最小化免鉴权白名单
        path = scope.get("path", "/")
        norm_path = path.rstrip("/") or "/"
        if is_exempt_path(norm_path):
            await self.app(scope, receive, send)
            return

        # 3. 优先校验请求头 Token（区分宿主主密钥 vs 受信客户端绑定令牌）
        header_token, client_id, origin = _extract_scope_auth_headers(scope.get("headers") or [])
        if header_token:
            if verify_token(header_token):
                await self.app(scope, receive, send)
                return
            if header_token.startswith("cli_"):
                if verify_client_token(header_token, client_id=client_id, origin=origin):
                    if norm_path in HOST_ONLY_PATHS:
                        print(f"[AuthSecurity] 403 越权拦截(Host-Only): {method} {path} (clientId={client_id!r})")
                        await send({
                            "type": "http.response.start",
                            "status": 403,
                            "headers": _FORBIDDEN_HOST_ONLY_HEADERS,
                        })
                        await send({
                            "type": "http.response.body",
                            "body": _FORBIDDEN_HOST_ONLY_BODY,
                        })
                        return
                    await self.app(scope, receive, send)
                    return
        else:
            # 4. Query 参数通道：仅允许短时效一次性 Ticket (`tkt_*`) 或宿主主 Token（不允许裸传 cli_*）
            query_token = _extract_scope_query_token(scope.get("query_string") or b"")
            if query_token:
                if verify_token(query_token):
                    await self.app(scope, receive, send)
                    return
                if norm_path not in HOST_ONLY_PATHS and verify_and_consume_ticket(query_token, path=norm_path):
                    await self.app(scope, receive, send)
                    return

        print(f"[AuthSecurity] 401 拦截: {method} {path} (origin={origin!r})")
        await send({
            "type": "http.response.start",
            "status": 401,
            "headers": _UNAUTHORIZED_HEADERS,
        })
        await send({
            "type": "http.response.body",
            "body": _UNAUTHORIZED_BODY,
        })

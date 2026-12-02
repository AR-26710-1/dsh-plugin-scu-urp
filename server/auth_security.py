"""
本地 API 访问安全鉴权模块 (Issue #606 + 深度安全边界加固)
功能：
1. 自动生成与维护本地高熵随机主 Secret Token (.auth_secret)
2. 精确的受信任本地/桌面 Webview Origin 白名单校验（严禁通配符 * 与 sandbox Origin: null）
3. 短时效一次性 Ticket 签发与校验（支持 download / sse / pay 作用域，避免 URL 长期泄露主 Token）
4. FastAPI 权限校验中间件与依赖（Header 仅接受主 Token；Query 同时兼容短时效 Ticket 与主 Token）
5. 严格遵循免鉴权白名单最小化原则（仅放行轻量健康探针、Token 引导端与交互式文档）
"""
import hmac
import os
import re
import secrets
import threading
import time
from typing import Any, Dict, Optional, Tuple

from fastapi import HTTPException, Request, status
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from path_utils import get_auth_secret_path, get_base_dir

# 免鉴权路径集合 (白名单)
EXEMPT_PATHS = {
    "/",
    "/api/status",
    "/api/health",
    "/api/auth/token",
    "/docs",
    "/redoc",
    "/openapi.json",
    "/favicon.ico",
    "/robots.txt",
}

# 精确 CORS 与来源隔离正则：
# 仅放行本地回环地址与受信任的本地桌面宿主/扩展 Webview 协议，绝不放行 "null" 或任意公网域
TRUSTED_ORIGIN_REGEX = (
    r"^("
    r"https?://(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d{1,5})?"
    r"|(tauri|dsh|dsh-app|cordis|vscode-webview|app|electron|chrome-extension)://[a-zA-Z0-9._\-:]*"
    r")$"
)
_TRUSTED_ORIGIN_PATTERN = re.compile(TRUSTED_ORIGIN_REGEX, re.IGNORECASE)

# 短时效 Ticket 作用域默认有效期（秒）与允许访问的路径白名单
TICKET_SCOPE_DEFAULT_TTL: Dict[str, int] = {
    "download": 60,
    "pay": 60,
    "sse": 120,
}

TICKET_SCOPE_ALLOWED_PATHS: Dict[str, Tuple[str, ...]] = {
    "download": (
        "/api/schedule/export-ics",
        "/api/grades/export-csv",
    ),
    "pay": (
        "/api/electricity/pay_gateway",
    ),
    "sse": (
        "/api/grab/logs/stream",
    ),
}

_CACHED_TOKEN: Optional[str] = None
_TICKET_LOCK = threading.RLock()
_TICKETS: Dict[str, Dict[str, Any]] = {}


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


def get_or_create_secret_token() -> str:
    """
    加载或初始化本地主 Secret Token：
    1. 优先读取系统环境变量 SCU_AUTH_TOKEN
    2. 其次读取 server/.auth_secret 文件内容
    3. 若不存在则安全生成 32 字节 (64 位 hex) 高熵随机字符串并保存
    """
    global _CACHED_TOKEN

    env_token = os.environ.get("SCU_AUTH_TOKEN", "").strip()
    if env_token:
        _CACHED_TOKEN = env_token
        return env_token

    secret_file = get_auth_secret_path()
    if secret_file.exists():
        try:
            token = secret_file.read_text(encoding="utf-8").strip()
            if token:
                _CACHED_TOKEN = token
                return token
        except Exception as e:
            print(f"[AuthSecurity] 读取 .auth_secret 失败: {e}")

    new_token = secrets.token_hex(32)
    try:
        secret_file.parent.mkdir(parents=True, exist_ok=True)
        secret_file.write_text(new_token, encoding="utf-8")

        # 兼容性同步：若存在根目录且与 server 目录不同，同步写入根目录供 Node/Host 直接读取
        base_dir = get_base_dir()
        root_dir = base_dir.parent
        root_secret = root_dir / ".auth_secret"
        if root_dir.exists() and root_dir != base_dir:
            try:
                root_secret.write_text(new_token, encoding="utf-8")
            except Exception:
                pass
    except Exception as e:
        print(f"[AuthSecurity] 写入 .auth_secret 失败: {e}")

    _CACHED_TOKEN = new_token
    return new_token


def get_secret_token() -> str:
    """获取当前生效的主 Secret Token (带内存缓存)"""
    global _CACHED_TOKEN
    if not _CACHED_TOKEN:
        _CACHED_TOKEN = get_or_create_secret_token()
    return _CACHED_TOKEN


def verify_token(token: Optional[str]) -> bool:
    """
    恒定时间验证主 Token，抵御时序侧信道反推攻击
    """
    if not token or not isinstance(token, str):
        return False

    token_clean = token.strip()
    expected = get_secret_token()

    if hmac.compare_digest(token_clean, expected):
        return True

    # 若未匹配，重新自磁盘读取一次（应对外部进程更新文件场景）
    reloaded = get_or_create_secret_token()
    return hmac.compare_digest(token_clean, reloaded)


def _prune_expired_tickets_locked(now: Optional[float] = None) -> None:
    """清理内存中已过期的短时效票据（调用方须已持有 _TICKET_LOCK）"""
    cur = now if now is not None else time.time()
    expired = [k for k, v in _TICKETS.items() if v.get("expiresAt", 0) <= cur]
    for k in expired:
        _TICKETS.pop(k, None)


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
        _TICKETS[ticket] = {
            "scope": norm_scope,
            "createdAt": now,
            "expiresAt": expires_at,
            "singleUse": bool(single_use),
        }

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
        _prune_expired_tickets_locked(now)
        record = _TICKETS.get(cleaned)
        if not record:
            return False

        if record["expiresAt"] <= now:
            _TICKETS.pop(cleaned, None)
            return False

        scope = record["scope"]
        allowed_paths = TICKET_SCOPE_ALLOWED_PATHS.get(scope, ())
        if norm_path and allowed_paths and norm_path not in allowed_paths:
            return False

        if record.get("singleUse", True):
            _TICKETS.pop(cleaned, None)

        return True


def clear_all_tickets() -> int:
    """清空所有未过期的短时效 Ticket（用于用户退出登录时一并失效）"""
    with _TICKET_LOCK:
        count = len(_TICKETS)
        _TICKETS.clear()
        return count


def get_active_ticket_count() -> int:
    """返回当前活跃票据数量（便于监控与测试）"""
    with _TICKET_LOCK:
        _prune_expired_tickets_locked()
        return len(_TICKETS)


def extract_header_token(request: Request) -> Optional[str]:
    """仅从 HTTP 请求头提取主认证令牌（X-Auth-Token 或 Authorization: Bearer）"""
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
    """
    从 HTTP 请求中多通道提取认证令牌：
    1. 自定义请求头 X-Auth-Token
    2. 标准请求头 Authorization: Bearer <token>
    3. URL 查询参数 token 或 auth_token (兼容 SSE、支付中转与浏览器原生文件下载)
    """
    return extract_header_token(request) or extract_query_token(request)


def is_exempt_path(path: str) -> bool:
    """检查请求路径是否处于免鉴权白名单中"""
    normalized = path.rstrip("/") or "/"
    if normalized in EXEMPT_PATHS:
        return True
    if any(normalized.startswith(prefix) for prefix in ("/docs", "/redoc", "/openapi.json")):
        return True
    return False


async def require_auth_token(request: Request) -> str:
    """FastAPI 路由依赖项：仅接受有效主 Token"""
    token = extract_header_token(request) or extract_query_token(request)
    if not verify_token(token):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized: 缺少有效认证令牌 (Missing or invalid X-Auth-Token / Bearer token)",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token  # type: ignore


class SecurityAuthMiddleware(BaseHTTPMiddleware):
    """全局安全鉴权中间件"""

    async def dispatch(self, request: Request, call_next):
        # 1. 放行 CORS OPTIONS 预检请求
        if request.method == "OPTIONS":
            return await call_next(request)

        # 2. 检查免鉴权白名单 (健康探针、Token 引导端与交互式文档)
        if is_exempt_path(request.url.path):
            return await call_next(request)

        # 3. 优先校验请求头主 Token
        header_token = extract_header_token(request)
        if header_token:
            if verify_token(header_token):
                return await call_next(request)
        else:
            # 4. Query 参数通道：同时兼容短时效 Ticket 与原有主 Token
            query_token = extract_query_token(request)
            if query_token:
                if verify_token(query_token) or verify_and_consume_ticket(query_token, path=request.url.path):
                    return await call_next(request)

        origin = request.headers.get("origin", "")
        print(f"[AuthSecurity] 401 拦截: {request.method} {request.url.path} (origin={origin!r})", flush=True)
        return JSONResponse(
            status_code=401,
            content={"detail": "Unauthorized: 缺少有效认证令牌 (Missing or invalid X-Auth-Token / Bearer token)"},
        )

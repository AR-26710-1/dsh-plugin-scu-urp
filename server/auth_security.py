"""
本地 API 访问安全鉴权模块 (Issue #606 安全加固)
功能：
1. 自动生成与维护本地高熵随机 Secret Token (.auth_secret)
2. FastAPI 权限校验中间件与依赖 (校验 X-Auth-Token 与 Authorization: Bearer <token>)
3. 严格遵循免鉴权白名单最小化原则 (仅放行轻量健康探针与交互式文档)
"""
import os
import secrets
import hmac
from pathlib import Path
from typing import Optional
from fastapi import Request, HTTPException, status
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

_CACHED_TOKEN: Optional[str] = None


def get_or_create_secret_token() -> str:
    """
    加载或初始化本地 Secret Token：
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

    # 生成 64 位十六进制高熵随机安全密钥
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
    """获取当前生效的 Secret Token (带内存缓存)"""
    global _CACHED_TOKEN
    if not _CACHED_TOKEN:
        _CACHED_TOKEN = get_or_create_secret_token()
    return _CACHED_TOKEN


def verify_token(token: Optional[str]) -> bool:
    """
    恒定时间验证 Token，抵御时序侧信道反推攻击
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


def extract_token_from_request(request: Request) -> Optional[str]:
    """
    从 HTTP 请求中多通道提取认证令牌：
    1. 自定义请求头 X-Auth-Token
    2. 标准请求头 Authorization: Bearer <token>
    3. URL 查询参数 token 或 auth_token (兼容 SSE 长连接与浏览器原生文件下载)
    """
    # 1. X-Auth-Token
    token = request.headers.get("x-auth-token")
    if token:
        return token.strip()

    # 2. Authorization: Bearer <token>
    auth_header = request.headers.get("authorization")
    if auth_header:
        parts = auth_header.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            return parts[1].strip()
        if len(parts) == 1:
            return parts[0].strip()

    # 3. Query 参数 fallback
    token = request.query_params.get("token") or request.query_params.get("auth_token")
    if token:
        return token.strip()

    return None


def is_exempt_path(path: str) -> bool:
    """检查请求路径是否处于免鉴权白名单中"""
    normalized = path.rstrip("/") or "/"
    if normalized in EXEMPT_PATHS:
        return True
    if any(normalized.startswith(prefix) for prefix in ("/docs", "/redoc", "/openapi.json")):
        return True
    return False


async def require_auth_token(request: Request) -> str:
    """FastAPI 路由依赖项：若未通过鉴权则抛出 401 HTTPException"""
    token = extract_token_from_request(request)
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

        # 2. 检查免鉴权白名单 (健康探针与交互式文档)
        if is_exempt_path(request.url.path):
            return await call_next(request)

        # 3. 提取并校验认证令牌
        token = extract_token_from_request(request)
        if not verify_token(token):
            origin = request.headers.get("origin", "")
            print(f"[AuthSecurity] 401 拦截: {request.method} {request.url.path} (origin={origin!r})", flush=True)
            return JSONResponse(
                status_code=401,
                content={"detail": "Unauthorized: 缺少有效认证令牌 (Missing or invalid X-Auth-Token / Bearer token)"},
            )

        return await call_next(request)

"""
DeepSeek Harness - 四川大学教务系统 (URP) 与宿舍电费本地适配器服务入口
运行于本地 127.0.0.1:48080，桥接 DeepSeek Harness 插件与四川大学统一身份认证。

架构说明：
- server/state.py: 共享单例状态、Single-Flight 并发锁、TTL 缓存、待支付订单表与原子持久化
- server/routers/{auth, academic, electricity, wfw, grab}.py: 领域路由模块
- server/auth_security.py: 精确本地/Webview CORS 与来源隔离、短时效一次性 Ticket、主 Token 鉴权中间件
- server/crypto_store.py: Windows DPAPI / 0600 强随机主密钥加密与旧密钥平滑迁移
- 本文件保留 app、cred_store、client、ele_client、wfw_client、api_cache、RECHARGE_ORDERS 等向后兼容导出
"""
import asyncio
import json
import os
import re
import signal
import sys
import threading
import time
from contextlib import asynccontextmanager
from typing import Optional

# 兼容 pythonw.exe 无控制台窗口启动时 stdout/stderr 为 None 的场景，防止 print() 异常
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")

try:
    import requests
    import uvicorn
    from fastapi import FastAPI, HTTPException, Request
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.middleware.gzip import GZipMiddleware
    from fastapi.responses import JSONResponse
except ImportError as exc:
    print(f"[SCU-URP] 缺少后端运行依赖: {exc}。请先运行: pip install -r server/requirements.txt", file=sys.stderr)
    sys.exit(1)

import auth_security
import code_fingerprint
import state
from auth_hub import AuthAccountLockedError, AuthInvalidCredentialsError, AuthUpstreamError
from auth_security import SecurityAuthMiddleware, TRUSTED_ORIGIN_REGEX
from routers import academic, auth, electricity, grab, wfw
from storage_utils import write_bytes_atomic

# 100% 向后兼容重导出（支持外部及测试 `from app import app, cred_store, ...`）
APP_VERSION = state.APP_VERSION
cred_store = state.cred_store
client = state.client
ele_client = state.ele_client
wfw_client = state.wfw_client
api_cache = state.api_cache
RECHARGE_ORDERS = state.RECHARGE_ORDERS
ensure_authenticated = state.ensure_authenticated
ensure_electricity_authenticated = state.ensure_electricity_authenticated
init_credentials_on_startup = state.init_credentials_on_startup

_heartbeat_error_count = 0
_last_heartbeat_log_mono = 0.0

_SENSITIVE_KEY_ALT = (
    r"auth_token|access_token|accessToken|refresh_token|refreshToken|tokenValue|"
    r"x-auth-token|client_secret|j_password|sp_code|wx_code|jsessionid|castgc|"
    r"authorization|password|passwd|pwd|secret|ticket|token|grant"
)
_RE_SENSITIVE_KV = re.compile(
    rf"(?i)(?:(?<![A-Za-z0-9_])|(?<=%[0-9a-fA-F][0-9a-fA-F]))({_SENSITIVE_KEY_ALT})\s*(=|%3[dD])\s*(?:(?!&|%26|[\s'\"<>]).)+"
)
_RE_SENSITIVE_JSON_DQ = re.compile(
    rf'(?i)("(?:{_SENSITIVE_KEY_ALT})"\s*:\s*")([^"]*)(")'
)
_RE_SENSITIVE_JSON_SQ = re.compile(
    rf"(?i)('(?:{_SENSITIVE_KEY_ALT})'\s*:\s*')([^']*)(')"
)
_RE_SENSITIVE_JSON_UNQUOTED = re.compile(
    r"(?i)(?<![A-Za-z0-9_])((?:auth_token|access_token|accessToken|refresh_token|refreshToken|tokenValue|x-auth-token|client_secret|j_password|sp_code|wx_code|jsessionid|castgc|password|passwd|pwd|secret|ticket|token|grant)\s*:\s*)([^\"'\s,}\]]+)"
)
_RE_SENSITIVE_AUTH_HDR = re.compile(
    r"(?i)\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\r\n,;\"']+"
)
_RE_SENSITIVE_BEARER = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}")
_RE_SENSITIVE_COOKIE_HDR = re.compile(r"(?i)\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]+")
_RE_SENSITIVE_PREFIXED_TOK = re.compile(r"\b(cli|gnt|tkt)_[A-Za-z0-9_-]{16,}\b")


def sanitize_sensitive_text(text: object) -> str:
    """脱敏异常文本、URL（含 URL 编码）、请求头与 JSON 中的敏感令牌、密码、Cookie、票据与主密钥片段"""
    if text is None:
        return ""
    s = str(text)
    if not s:
        return s
    s = _RE_SENSITIVE_COOKIE_HDR.sub(r"\1: ***", s)
    s = _RE_SENSITIVE_AUTH_HDR.sub(r"\1***", s)
    s = _RE_SENSITIVE_JSON_DQ.sub(r"\1***\3", s)
    s = _RE_SENSITIVE_JSON_SQ.sub(r"\1***\3", s)
    s = _RE_SENSITIVE_KV.sub(r"\1\2***", s)
    s = _RE_SENSITIVE_JSON_UNQUOTED.sub(r"\1***", s)
    s = _RE_SENSITIVE_BEARER.sub(r"\1 ***", s)
    s = _RE_SENSITIVE_PREFIXED_TOK.sub(r"\1_***", s)
    cached_master = getattr(auth_security, "_CACHED_TOKEN", None)
    if isinstance(cached_master, str) and len(cached_master) >= 16 and cached_master in s:
        s = s.replace(cached_master, "***")
    return s


def _sanitize_detail_payload(detail: object) -> object:
    """递归脱敏 HTTPException.detail（兼容 str / dict / list）"""
    if isinstance(detail, str):
        return sanitize_sensitive_text(detail)
    if isinstance(detail, list):
        return [_sanitize_detail_payload(item) for item in detail]
    if isinstance(detail, dict):
        return {k: _sanitize_detail_payload(v) for k, v in detail.items()}
    return detail


async def _heartbeat_loop():
    """后台轻量心跳探针，每 10 分钟通过线程池非阻塞保活 Session"""
    global _heartbeat_error_count, _last_heartbeat_log_mono
    while not state.shutdown_event.is_set():
        try:
            await asyncio.sleep(600)
            if state.shutdown_event.is_set():
                break
            await asyncio.to_thread(state.run_heartbeat_once)
        except asyncio.CancelledError:
            break
        except Exception as exc:
            _heartbeat_error_count += 1
            now_mono = time.monotonic()
            if (now_mono - _last_heartbeat_log_mono) >= 300.0:
                _last_heartbeat_log_mono = now_mono
                print(f"[Heartbeat] 后台保活异常 (累计 {_heartbeat_error_count} 次): {sanitize_sensitive_text(exc)}")


def get_parent_pid() -> Optional[int]:
    """解析受信任宿主注入的 SCU_PARENT_PID（仅接受不同于自身 PID 的正整数）"""
    raw = os.environ.get("SCU_PARENT_PID", "").strip()
    if not raw:
        return None
    try:
        pid = int(raw)
    except ValueError:
        return None
    if pid <= 0 or pid == os.getpid():
        return None
    return pid


def _schedule_exit_watchdog(delay_sec: float = 3.0) -> None:
    """极端阻塞兜底：若优雅关停超时仍未退出进程，则强制退出释放端口"""
    def _watchdog():
        time.sleep(delay_sec)
        os._exit(0)

    threading.Thread(target=_watchdog, daemon=True, name="scu-exit-watchdog").start()


def _trigger_parent_exit_shutdown(parent_pid: int) -> None:
    print(f"[SCU-URP] 检测到父宿主进程 (PID {parent_pid}) 已退出，开始优雅关闭后端...")
    has_server = state.request_graceful_shutdown("parent_exited")
    if not has_server:
        try:
            signal.raise_signal(signal.SIGINT)
        except Exception:
            pass
    _schedule_exit_watchdog(3.0)


def _start_parent_watchdog(parent_pid: int) -> threading.Thread:
    """
    后台守护线程监听父宿主进程存活态：
    - Windows: 使用内核句柄 OpenProcess(SYNCHRONIZE) + WaitForSingleObject，零轮询开销且免疫 PID 复用
    - POSIX: 每 0.5s 检测 os.kill(parent_pid, 0)
    """
    def _watch_loop():
        if os.name == "nt":
            import ctypes

            SYNCHRONIZE = 0x00100000
            WAIT_OBJECT_0 = 0x00000000
            WAIT_TIMEOUT = 0x00000102
            ERROR_ACCESS_DENIED = 5
            ERROR_INVALID_PARAMETER = 87

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
            kernel32.OpenProcess.restype = ctypes.c_void_p
            kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
            kernel32.WaitForSingleObject.restype = ctypes.c_ulong
            kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
            kernel32.CloseHandle.restype = ctypes.c_int

            handle = kernel32.OpenProcess(SYNCHRONIZE, False, parent_pid)
            if not handle:
                err = ctypes.get_last_error()
                if err == ERROR_INVALID_PARAMETER:
                    if not state.shutdown_event.is_set():
                        _trigger_parent_exit_shutdown(parent_pid)
                elif err == ERROR_ACCESS_DENIED:
                    print(f"[SCU-URP] 无权监听父进程句柄 (PID {parent_pid}, err=5)，跳过看门狗以免误退")
                else:
                    print(f"[SCU-URP] 打开父进程句柄失败 (PID {parent_pid}, err={err})，跳过看门狗")
                return

            try:
                while not state.shutdown_event.is_set():
                    rc = kernel32.WaitForSingleObject(handle, 500)
                    if rc == WAIT_OBJECT_0:
                        if not state.shutdown_event.is_set():
                            _trigger_parent_exit_shutdown(parent_pid)
                        return
                    if rc != WAIT_TIMEOUT:
                        return
            finally:
                kernel32.CloseHandle(handle)
        else:
            while not state.shutdown_event.is_set():
                time.sleep(0.5)
                if state.shutdown_event.is_set():
                    return
                try:
                    os.kill(parent_pid, 0)
                except ProcessLookupError:
                    if not state.shutdown_event.is_set():
                        _trigger_parent_exit_shutdown(parent_pid)
                    return
                except PermissionError:
                    continue

    t = threading.Thread(target=_watch_loop, daemon=True, name="scu-parent-watchdog")
    t.start()
    return t


def _write_runtime_files() -> tuple[Optional[str], Optional[str]]:
    pid_path: Optional[str] = None
    runtime_path: Optional[str] = None
    try:
        from path_utils import get_data_dir, get_data_root

        pid_path = os.path.join(get_data_dir(), "service.pid")
        write_bytes_atomic(pid_path, str(os.getpid()).encode("utf-8"))

        port = get_server_port()
        runtime_payload = {
            "service": "scu-urp-bridge",
            "serviceUrl": f"http://127.0.0.1:{port}",
            "port": port,
            "pid": os.getpid(),
            "hostMode": os.environ.get("SCU_HOST_MODE", "standalone"),
            "parentPid": get_parent_pid(),
            "codeFingerprint": code_fingerprint.STARTUP_CODE_FINGERPRINT,
            "startedAt": state.SERVER_START_TIME,
        }
        runtime_path = str(get_data_root() / "runtime.json")
        write_bytes_atomic(
            runtime_path,
            json.dumps(runtime_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        )
    except Exception as exc:
        print(f"[SCU-URP] 写入 runtime/pid 文件失败: {exc}")
    return pid_path, runtime_path


def _remove_own_file(file_path: Optional[str], expected_pid: int) -> None:
    if not file_path or not os.path.exists(file_path):
        return
    try:
        if file_path.endswith("runtime.json"):
            with open(file_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and data.get("pid") not in (None, expected_pid):
                return
        elif file_path.endswith("service.pid"):
            with open(file_path, "r", encoding="utf-8") as f:
                raw_pid = f.read().strip()
            if raw_pid and raw_pid.isdigit() and int(raw_pid) != expected_pid:
                return
        os.remove(file_path)
    except Exception:
        pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    state.shutdown_event.clear()
    # 先执行 Windows 三端收敛至 %APPDATA%\scu-urp 时的一次性幂等无损迁移（必须在生成新 .auth_secret 之前！）
    try:
        from path_utils import migrate_legacy_repo_data_if_needed

        migrate_legacy_repo_data_if_needed()
    except Exception as exc:
        print(f"[SCU-URP] 旧数据迁移跳过: {exc}")

    # 预热安全主密钥内存缓存，确保首帧 /api/health 与鉴权中间件零磁盘阻塞
    auth_security.get_or_create_secret_token()

    # 阶段 1：纯内存恢复凭据与 CookieJar (<1ms，零外部网络请求)
    state.restore_credentials_memory_only()

    pid_path, runtime_path = _write_runtime_files()
    parent_pid = get_parent_pid()
    if parent_pid is not None:
        _start_parent_watchdog(parent_pid)
    # 阶段 2：后台异步探活恢复的 Cookie 会话，不阻塞端口监听
    warmup_task = asyncio.create_task(asyncio.to_thread(state.verify_restored_sessions_background))
    heartbeat_task = asyncio.create_task(_heartbeat_loop())
    try:
        yield
    finally:
        state.shutdown_event.set()
        warmup_task.cancel()
        heartbeat_task.cancel()
        await asyncio.gather(warmup_task, heartbeat_task, return_exceptions=True)
        try:
            from lan_calendar_share import lan_share_manager

            lan_share_manager.shutdown()
        except Exception:
            pass
        my_pid = os.getpid()
        _remove_own_file(pid_path, my_pid)
        _remove_own_file(runtime_path, my_pid)


app = FastAPI(
    title="SCU URP & Electricity Harness Bridge",
    version=APP_VERSION,
    lifespan=lifespan,
)


# 全局统一异常处理器：确保所有异常均返回结构化 JSON，杜绝裸文本 500 导致前端 resp.json() 二次崩溃
@app.exception_handler(requests.exceptions.Timeout)
async def _handle_requests_timeout(_request: Request, exc: requests.exceptions.Timeout):
    safe_err = sanitize_sensitive_text(exc)
    return JSONResponse(
        status_code=504,
        content={
            "detail": f"连接四川大学上游服务超时，请稍后重试: {safe_err}",
            "code": "UPSTREAM_TIMEOUT",
            "retryable": True,
        },
    )


@app.exception_handler(requests.exceptions.RequestException)
async def _handle_requests_error(_request: Request, exc: requests.exceptions.RequestException):
    safe_err = sanitize_sensitive_text(exc)
    return JSONResponse(
        status_code=503,
        content={
            "detail": f"四川大学上游服务暂时不可达或正在维护: {safe_err}",
            "code": "UPSTREAM_UNAVAILABLE",
            "retryable": True,
        },
    )


@app.exception_handler(AuthInvalidCredentialsError)
@app.exception_handler(AuthAccountLockedError)
async def _handle_auth_cred_error(_request: Request, exc: Exception):
    return JSONResponse(
        status_code=401,
        content={
            "detail": sanitize_sensitive_text(exc),
            "code": "AUTH_INVALID_OR_LOCKED",
            "retryable": False,
        },
    )


@app.exception_handler(AuthUpstreamError)
async def _handle_auth_upstream_error(_request: Request, exc: AuthUpstreamError):
    return JSONResponse(
        status_code=503,
        content={
            "detail": sanitize_sensitive_text(exc),
            "code": "AUTH_UPSTREAM_ERROR",
            "retryable": True,
        },
    )


@app.exception_handler(HTTPException)
async def _handle_http_exception(_request: Request, exc: HTTPException):
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": _sanitize_detail_payload(exc.detail)},
        headers=exc.headers,
    )


@app.exception_handler(Exception)
async def _handle_unexpected_exception(_request: Request, exc: Exception):
    safe_err = sanitize_sensitive_text(exc)
    print(f"[SCU-URP] 未捕获服务端异常: {type(exc).__name__}: {safe_err}")
    return JSONResponse(
        status_code=500,
        content={
            "detail": f"本地服务处理异常 ({type(exc).__name__}): {safe_err}",
            "code": "INTERNAL_ERROR",
            "retryable": False,
        },
    )


class _NonStreamingGZipMiddleware:
    """对普通大响应 (>1KB) 开启 GZip 压缩，自动绕过 SSE 日志流保证零缓冲实时推送"""

    def __init__(self, app, minimum_size: int = 1024, compresslevel: int = 4):
        self.app = app
        self._gzip = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("path", "").rstrip("/").endswith("/stream"):
            await self.app(scope, receive, send)
            return
        await self._gzip(scope, receive, send)


# 中间件洋葱顺序（外 -> 内）：CORS -> SecurityAuth(纯ASGI) -> GZip(跳过SSE) -> 路由
app.add_middleware(_NonStreamingGZipMiddleware, minimum_size=1024, compresslevel=4)
app.add_middleware(SecurityAuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=TRUSTED_ORIGIN_REGEX,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 挂载 5 个领域路由器
app.include_router(auth.router)
app.include_router(academic.router)
app.include_router(electricity.router)
app.include_router(wfw.router)
app.include_router(grab.router)


DEFAULT_SERVER_PORT = 48080


def get_server_port() -> int:
    """读取并校验 SCU_PORT 环境变量，未设置或非法时回退至默认端口 48080"""
    raw = os.environ.get("SCU_PORT", "").strip()
    if not raw:
        return DEFAULT_SERVER_PORT
    try:
        port = int(raw)
    except ValueError:
        return DEFAULT_SERVER_PORT
    if 1 <= port <= 65535:
        return port
    return DEFAULT_SERVER_PORT


if __name__ == "__main__":
    config = uvicorn.Config(app, host="127.0.0.1", port=get_server_port(), log_level="warning")
    server = uvicorn.Server(config)
    state.register_uvicorn_server(server)
    server.run()

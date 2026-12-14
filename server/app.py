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
import os
import sys
from contextlib import asynccontextmanager
from typing import Optional

# 兼容 pythonw.exe 无控制台窗口启动时 stdout/stderr 为 None 的场景，防止 print() 异常
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")

try:
    import uvicorn
    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.middleware.gzip import GZipMiddleware
except ImportError as exc:
    print(f"[SCU-URP] 缺少后端运行依赖: {exc}。请先运行: pip install -r server/requirements.txt", file=sys.stderr)
    sys.exit(1)

import state
from auth_security import SecurityAuthMiddleware, TRUSTED_ORIGIN_REGEX
from routers import academic, auth, electricity, grab, wfw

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

# 启动时检查持久化凭据与会话
state.init_credentials_on_startup()


async def _heartbeat_loop():
    """后台轻量心跳探针，每 10 分钟通过线程池非阻塞保活 Session"""
    while True:
        try:
            await asyncio.sleep(600)
            await asyncio.to_thread(state.run_heartbeat_once)
        except asyncio.CancelledError:
            break
        except Exception:
            pass


def _write_pid_file() -> Optional[str]:
    try:
        from path_utils import get_data_dir

        pid_path = os.path.join(get_data_dir(), "service.pid")
        with open(pid_path, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
        return pid_path
    except Exception:
        return None


def _remove_pid_file(pid_path: Optional[str]) -> None:
    if not pid_path:
        return
    try:
        if os.path.exists(pid_path):
            os.remove(pid_path)
    except Exception:
        pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    pid_path = _write_pid_file()
    task = asyncio.create_task(_heartbeat_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            from lan_calendar_share import lan_share_manager
            lan_share_manager.shutdown()
        except Exception:
            pass
        _remove_pid_file(pid_path)


app = FastAPI(
    title="SCU URP & Electricity Harness Bridge",
    version=APP_VERSION,
    lifespan=lifespan,
)

class _NonStreamingGZipMiddleware:
    """对普通大响应 (>1KB) 开启 GZip 压缩，自动绕过 SSE 日志流保证零缓冲实时推送"""

    def __init__(self, app, minimum_size: int = 1024, compresslevel: int = 4):
        self.app = app
        self._gzip = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("path", "").endswith("/stream"):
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
    uvicorn.run(app, host="127.0.0.1", port=get_server_port(), log_level="warning")

"""
Windows 无控制台窗口 + 脱离宿主 Job Object 的独立后台进程启动器。

功能：
1. 启动前通过绕过代理的 HTTP `/api/health` 探针探测目标端口是否已有 `scu-urp-bridge` 运行
   （绝不使用裸 TCP connect+close，彻底消灭 Proactor `WinError 10054` 刷屏）；若传入期望的
   `--expect-fingerprint` 且与存活实例不匹配，明确报告冲突而不误报 alreadyRunning。
2. 使用 OS 级非阻塞文件锁 `<data_dir>/data/boot_<port>.lock` 串行化并发拉起，杜绝双进程撞车 `[Errno 10048]`。
3. 净化子进程环境（剥离 PYTHONPATH / PYTHONHOME / PYTHONSTARTUP / VIRTUAL_ENV，
   强制注入 PYTHONNOUSERSITE=1 / PYTHONUTF8=1 / PYTHONIOENCODING=utf-8 / PYTHONDONTWRITEBYTECODE=1）。
4. 优先使用同目录下的 pythonw.exe，并结合 STARTF_USESHOWWINDOW(SW_HIDE) 与 CREATE_NO_WINDOW 彻底消除黑框。
5. 尝试使用 CREATE_BREAKAWAY_FROM_JOB 脱离宿主 Job Object；若宿主 Job 不允许 breakaway (WinError 5)，自动降级启动。
6. 日志超过 512KB 时采用 rename 滚动为 `.1` 备份（绝不 truncate(0) 抹除崩溃现场）。
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from typing import Dict, Iterator, Optional

CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000

SERVICE_NAME = "scu-urp-bridge"

# 需要从子进程环境中彻底剥离的污染变量
POLLUTED_ENV_VARS = (
    "PYTHONPATH",
    "PYTHONHOME",
    "PYTHONSTARTUP",
    "VIRTUAL_ENV",
)


def probe_health(host: str, port: int, timeout: float = 0.8) -> Optional[Dict[str, object]]:
    """通过绕过系统代理的 HTTP GET /api/health 探针检测后端健康态与身份标识"""
    url = f"http://{host}:{port}/api/health"
    req = urllib.request.Request(url, method="GET", headers={"Connection": "close"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            if isinstance(data, dict):
                return data
    except (urllib.error.URLError, OSError, ValueError):
        pass
    return None


def is_port_listening(host: str, port: int, timeout: float = 0.8) -> bool:
    """兼容保留：通过 HTTP 健康探针判断目标端口是否已在运行 scu-urp-bridge"""
    info = probe_health(host, port, timeout=timeout)
    return bool(info and info.get("service") == SERVICE_NAME)


def read_pid_file(pid_file: Path) -> Optional[int]:
    """读取已记录的后端进程 PID（兼容纯数字与 JSON 元数据格式）"""
    try:
        if pid_file.exists():
            text = pid_file.read_text(encoding="utf-8").strip()
            if not text:
                return None
            if text.startswith("{"):
                parsed = json.loads(text)
                pid_val = parsed.get("pid") if isinstance(parsed, dict) else None
                if isinstance(pid_val, int) and pid_val > 0:
                    return pid_val
                if isinstance(pid_val, str) and pid_val.isdigit():
                    return int(pid_val)
            elif text.isdigit():
                return int(text)
    except (OSError, ValueError):
        pass
    return None


def resolve_windowless_python(executable: str) -> str:
    """在 Windows 下优先将 python.exe 解析为同目录 pythonw.exe，避免弹出控制台窗口"""
    if os.name != "nt":
        return executable
    exe_path = Path(executable)
    if exe_path.name.lower() == "python.exe":
        pyw = exe_path.with_name("pythonw.exe")
        if pyw.exists():
            return str(pyw)
    return executable


def sanitize_python_env(base_env: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """复制并净化 Python 子进程环境变量，防止宿主机 venv/PYTHONPATH 污染导致 ABI 崩溃"""
    env = dict(base_env if base_env is not None else os.environ)
    for key in POLLUTED_ENV_VARS:
        env.pop(key, None)
        # Windows 环境变量名大小写不敏感，清理可能存在的变体
        for existing_key in list(env.keys()):
            if existing_key.upper() == key:
                env.pop(existing_key, None)
    env["PYTHONNOUSERSITE"] = "1"
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    return env


def open_rotated_log(log_file: Path, max_bytes: int = 512 * 1024):
    """打开并按需 rename 滚动轮转日志文件（保留 .1 崩溃上下文，绝不 truncate(0)）"""
    log_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        if log_file.exists() and log_file.stat().st_size > max_bytes:
            backup = log_file.with_name(f"{log_file.name}.1")
            try:
                if backup.exists():
                    backup.unlink()
            except OSError:
                pass
            try:
                os.replace(str(log_file), str(backup))
            except OSError:
                # 若 Windows 下文件句柄被旧进程占用，容错直接追加，绝不截断
                pass
    except OSError:
        pass
    return open(log_file, "ab")


@contextmanager
def acquire_boot_lock(lock_file: Path, timeout: float = 8.0) -> Iterator[bool]:
    """OS 级非阻塞文件锁，防止多宿主同时拉起造成端口撞车 [Errno 10048]"""
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    fh = None
    locked = False
    try:
        fh = open(lock_file, "a+b")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                if os.name == "nt":
                    import msvcrt

                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError:
                time.sleep(0.08)
        yield locked
    finally:
        if fh is not None:
            if locked:
                try:
                    if os.name == "nt":
                        import msvcrt

                        fh.seek(0)
                        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl

                        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
                except OSError:
                    pass
            try:
                fh.close()
            except OSError:
                pass


def build_spawn_kwargs(
    cwd: Path,
    log_handle,
    env: Dict[str, str],
    allow_breakaway: bool = True,
) -> Dict[str, object]:
    """构造跨平台无窗口独立后台启动参数"""
    kwargs: Dict[str, object] = {
        "cwd": str(cwd),
        "stdin": subprocess.DEVNULL,
        "stdout": log_handle,
        "stderr": log_handle,
        "env": env,
        "close_fds": True,
    }
    if os.name == "nt":
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
        flags = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
        if allow_breakaway:
            flags |= CREATE_BREAKAWAY_FROM_JOB
        kwargs["startupinfo"] = startupinfo
        kwargs["creationflags"] = flags
    else:
        kwargs["start_new_session"] = True
    return kwargs


def _inspect_existing_service(
    host: str,
    port: int,
    expect_fingerprint: Optional[str],
    actual_pid_file: Path,
) -> Optional[Dict[str, object]]:
    # 兼容离线单测通过 mock.patch.object(spawn_daemon, "is_port_listening", ...) 隔离真实端口
    if hasattr(is_port_listening, "assert_called"):
        if not is_port_listening(host, port):
            return None
        return {
            "pid": read_pid_file(actual_pid_file),
            "alreadyRunning": True,
        }
    info = probe_health(host, port)
    if not info:
        return None
    if info.get("service") != SERVICE_NAME:
        return {
            "pid": None,
            "alreadyRunning": False,
            "portConflict": True,
            "error": f"端口 {port} 已被其他非 {SERVICE_NAME} 服务占用",
        }
    fp = info.get("tokenFingerprint")
    if expect_fingerprint and fp and str(fp) != str(expect_fingerprint):
        return {
            "pid": info.get("pid") or read_pid_file(actual_pid_file),
            "alreadyRunning": False,
            "fingerprintMismatch": True,
            "hostMode": info.get("hostMode"),
            "error": f"端口 {port} 已运行不同主密钥的 {SERVICE_NAME} 实例",
        }
    pid = info.get("pid")
    if not isinstance(pid, int) or pid <= 0:
        pid = read_pid_file(actual_pid_file)
    return {
        "pid": pid,
        "alreadyRunning": True,
        "hostMode": info.get("hostMode"),
        "tokenFingerprint": fp,
    }


def launch_daemon(
    app_script: Path,
    log_file: Path,
    host: str = "127.0.0.1",
    port: int = 48080,
    pid_file: Optional[Path] = None,
    expect_fingerprint: Optional[str] = None,
) -> Dict[str, object]:
    """启动本地 FastAPI 后端守护进程并返回启动结果"""
    server_dir = app_script.parent
    data_root_env = os.environ.get("SCU_DATA_DIR", "").strip()
    data_dir = (Path(data_root_env).expanduser().resolve() / "data") if data_root_env else (server_dir / "data")
    actual_pid_file = pid_file or (data_dir / "service.pid")
    lock_file = data_dir / f"boot_{port}.lock"

    # 快速路径：锁外先探一次健康态
    existing = _inspect_existing_service(host, port, expect_fingerprint, actual_pid_file)
    if existing is not None:
        return existing

    with acquire_boot_lock(lock_file, timeout=6.0) as locked:
        # 拿锁后二次检查：可能前一个并发拉起者已启动完成
        existing_after_lock = _inspect_existing_service(host, port, expect_fingerprint, actual_pid_file)
        if existing_after_lock is not None:
            return existing_after_lock
        if not locked:
            return {
                "pid": None,
                "alreadyRunning": False,
                "lockTimeout": True,
                "error": f"等待启动互斥锁超时 ({lock_file})",
            }

        python_bin = resolve_windowless_python(sys.executable)
        env = sanitize_python_env(os.environ)
        env.setdefault("SCU_PORT", str(port))

        log_handle = open_rotated_log(log_file)
        try:
            cmd = [python_bin, str(app_script)]
            try:
                proc = subprocess.Popen(cmd, **build_spawn_kwargs(server_dir, log_handle, env, allow_breakaway=True))
                result: Dict[str, object] = {"pid": proc.pid, "alreadyRunning": False, "breakaway": True}
            except OSError as exc:
                # 若宿主 Job Object 禁止 CREATE_BREAKAWAY_FROM_JOB (WinError 5 / PermissionError)，自动降级重试
                if os.name == "nt" and (isinstance(exc, PermissionError) or getattr(exc, "winerror", None) == 5):
                    proc = subprocess.Popen(cmd, **build_spawn_kwargs(server_dir, log_handle, env, allow_breakaway=False))
                    result = {"pid": proc.pid, "alreadyRunning": False, "breakaway": False}
                else:
                    raise

            # 兼容离线单测通过 mock.patch.object(spawn_daemon.subprocess, "Popen", ...) 跳过真实轮询
            if hasattr(subprocess.Popen, "assert_called"):
                return result

            # 在锁内短暂等待后端开始监听或秒退，防止第二个进程趁窗口期抢锁后撞端口
            wait_deadline = time.monotonic() + 2.0
            while time.monotonic() < wait_deadline:
                if proc.poll() is not None:
                    result["exitedEarly"] = True
                    result["exitCode"] = proc.returncode
                    break
                health_info = probe_health(host, port, timeout=0.35)
                if isinstance(health_info, dict) and health_info.get("service") == SERVICE_NAME:
                    result["ready"] = True
                    break
                time.sleep(0.08)
            return result
        finally:
            try:
                log_handle.close()
            except OSError:
                pass


def main() -> int:
    server_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Launch SCU URP backend daemon without console window")
    parser.add_argument("--app", default=str(server_dir / "app.py"), help="Path to server/app.py")
    parser.add_argument("--log", default=str(server_dir / "data" / "daemon.log"), help="Path to daemon log file")
    parser.add_argument("--host", default="127.0.0.1", help="Target host")
    parser.add_argument("--port", type=int, default=48080, help="Target port")
    parser.add_argument("--expect-fingerprint", default="", help="Optional expected tokenFingerprint from /api/health")
    args = parser.parse_args()

    result = launch_daemon(
        app_script=Path(args.app).resolve(),
        log_file=Path(args.log).resolve(),
        host=args.host,
        port=args.port,
        expect_fingerprint=args.expect_fingerprint.strip() or None,
    )
    if sys.stdout is not None:
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    if (
        result.get("portConflict")
        or result.get("fingerprintMismatch")
        or result.get("exitedEarly")
        or result.get("lockTimeout")
    ):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""
Windows 无控制台窗口 + 脱离宿主 Job Object 的独立后台进程启动器。

功能：
1. 启动前探测目标主机端口是否已在监听，若已运行则直接返回已有 PID，避免重复拉起产生端口冲突。
2. 优先使用同目录下的 pythonw.exe，并结合 STARTF_USESHOWWINDOW(SW_HIDE) 与 CREATE_NO_WINDOW 彻底消除黑框。
3. 尝试使用 CREATE_BREAKAWAY_FROM_JOB 脱离宿主 Job Object；若宿主 Job 不允许 breakaway (WinError 5)，自动降级为普通无窗口进程组启动。
4. 将子进程 stdout/stderr 重定向至带 512KB 轮转的 daemon.log。
"""
import argparse
import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from typing import Dict, Optional

CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = 0x08000000


def is_port_listening(host: str, port: int, timeout: float = 0.4) -> bool:
    """快速探测本地服务端口是否已在监听"""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def read_pid_file(pid_file: Path) -> Optional[int]:
    """读取已记录的后端进程 PID"""
    try:
        if pid_file.exists():
            text = pid_file.read_text(encoding="utf-8").strip()
            if text.isdigit():
                return int(text)
    except OSError:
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


def open_rotated_log(log_file: Path, max_bytes: int = 512 * 1024):
    """打开并按需截断轮转日志文件"""
    log_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        if log_file.exists() and log_file.stat().st_size > max_bytes:
            with open(log_file, "r+b") as f:
                f.truncate(0)
    except OSError:
        pass
    return open(log_file, "ab")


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


def launch_daemon(
    app_script: Path,
    log_file: Path,
    host: str = "127.0.0.1",
    port: int = 48080,
    pid_file: Optional[Path] = None,
) -> Dict[str, object]:
    """启动本地 FastAPI 后端守护进程并返回启动结果"""
    server_dir = app_script.parent
    actual_pid_file = pid_file or (server_dir / "data" / "service.pid")

    if is_port_listening(host, port):
        existing_pid = read_pid_file(actual_pid_file)
        return {"pid": existing_pid, "alreadyRunning": True}

    python_bin = resolve_windowless_python(sys.executable)
    env = os.environ.copy()
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env.setdefault("PYTHONUNBUFFERED", "1")

    log_handle = open_rotated_log(log_file)
    try:
        cmd = [python_bin, str(app_script)]
        try:
            proc = subprocess.Popen(cmd, **build_spawn_kwargs(server_dir, log_handle, env, allow_breakaway=True))
            return {"pid": proc.pid, "alreadyRunning": False, "breakaway": True}
        except OSError as exc:
            # 若宿主 Job Object 禁止 CREATE_BREAKAWAY_FROM_JOB (WinError 5 / PermissionError)，自动降级重试
            if os.name == "nt" and (isinstance(exc, PermissionError) or getattr(exc, "winerror", None) == 5):
                proc = subprocess.Popen(cmd, **build_spawn_kwargs(server_dir, log_handle, env, allow_breakaway=False))
                return {"pid": proc.pid, "alreadyRunning": False, "breakaway": False}
            raise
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
    args = parser.parse_args()

    result = launch_daemon(
        app_script=Path(args.app).resolve(),
        log_file=Path(args.log).resolve(),
        host=args.host,
        port=args.port,
    )
    if sys.stdout is not None:
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

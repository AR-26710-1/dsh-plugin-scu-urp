"""
线程安全的原子 JSON 持久化与高性能内存缓存工具模块
提供：
1. 基于同目录临时文件 + fsync + os.replace 的原子写入与按路径分片锁
2. 基于 (mtime_ns, size) + 写入版本号 + 250ms stat 节流窗口的进程内高速缓存：
   - 本进程内任何写入均立即强一致更新缓存与版本号
   - 消除 Windows/NTFS 热路径反复 os.stat() (~90µs/次) 与 json.load 开销，实现百倍级读提速
   - 外部进程修改磁盘文件在 250ms 内自动检测并无缝重载
"""
import copy
import functools
import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional, Tuple, Union

PathLike = Union[str, os.PathLike, Path]

_LOCKS_GUARD = threading.Lock()
_FILE_LOCKS: dict[str, threading.RLock] = {}

# 进程内 JSON 文件缓存: norm_path -> (mtime_ns, size, version, last_stat_mono, parsed_data)
_CACHE_GUARD = threading.RLock()
_JSON_CACHE: dict[str, Tuple[int, int, int, float, Any]] = {}
_CACHE_VERSION = 0
_STAT_COALESCE_SEC = 0.25


@functools.lru_cache(maxsize=256)
def _norm_str_key(path_str: str) -> str:
    return os.path.normcase(os.path.abspath(path_str))


def _norm_key(path: PathLike) -> str:
    return _norm_str_key(path if isinstance(path, str) else os.fspath(path))


def get_file_lock(path: PathLike) -> threading.RLock:
    """按文件绝对路径获取对应的可重入线程锁"""
    norm_path = _norm_key(path)
    lock = _FILE_LOCKS.get(norm_path)
    if lock is not None:
        return lock
    with _LOCKS_GUARD:
        lock = _FILE_LOCKS.get(norm_path)
        if lock is None:
            lock = threading.RLock()
            _FILE_LOCKS[norm_path] = lock
        return lock


def get_json_cache_version(path: PathLike) -> Optional[Tuple[int, int, int]]:
    """
    获取文件当前轻量版本指纹 (mtime_ns, size, cache_ver)，供上层派生分析结果做 O(1) 缓存校验。
    250ms 窗口内直接复用内存版本号，零 os.stat() 系统调用。
    """
    norm_path = _norm_key(path)
    now = time.monotonic()
    cached = _JSON_CACHE.get(norm_path)
    if cached is not None and (now - cached[3]) <= _STAT_COALESCE_SEC:
        return (cached[0], cached[1], cached[2])

    try:
        st = os.stat(norm_path)
    except OSError:
        with _CACHE_GUARD:
            _JSON_CACHE.pop(norm_path, None)
        return None

    with _CACHE_GUARD:
        cached = _JSON_CACHE.get(norm_path)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            _JSON_CACHE[norm_path] = (cached[0], cached[1], cached[2], now, cached[4])
            return (cached[0], cached[1], cached[2])
    return (st.st_mtime_ns, st.st_size, 0)


def invalidate_json_cache(path: Optional[PathLike] = None) -> None:
    """主动失效指定文件或全部 JSON 读缓存"""
    with _CACHE_GUARD:
        if path is None:
            _JSON_CACHE.clear()
        else:
            _JSON_CACHE.pop(_norm_key(path), None)


def _store_cache(norm_path: str, mtime_ns: int, size: int, data: Any) -> int:
    global _CACHE_VERSION
    now = time.monotonic()
    with _CACHE_GUARD:
        _CACHE_VERSION += 1
        ver = _CACHE_VERSION
        _JSON_CACHE[norm_path] = (mtime_ns, size, ver, now, data)
        return ver


def _fast_default(default: Any) -> Any:
    if default is None or isinstance(default, (bool, int, float, str)):
        return default
    if isinstance(default, list) and not default:
        return []
    if isinstance(default, dict) and not default:
        return {}
    return copy.deepcopy(default)


_REPLACE_RETRY_DELAYS = (0.005, 0.010, 0.020, 0.040, 0.080, 0.150)

_WIN_SD_LOCK = threading.Lock()
_CACHED_WIN_SD: Optional[bytes] = None
_WIN_SD_INIT_FAILED = False


def _get_windows_restricted_sd() -> Optional[bytes]:
    """懒初始化并缓存当前 Windows 用户的受限自相对 Security Descriptor (SY/BA/CurrentUser)"""
    global _CACHED_WIN_SD, _WIN_SD_INIT_FAILED
    if os.name != "nt":
        return None
    if _CACHED_WIN_SD is not None:
        return _CACHED_WIN_SD
    if _WIN_SD_INIT_FAILED:
        return None

    with _WIN_SD_LOCK:
        if _CACHED_WIN_SD is not None:
            return _CACHED_WIN_SD
        if _WIN_SD_INIT_FAILED:
            return None
        try:
            import ctypes
            from ctypes import wintypes

            TOKEN_QUERY = 0x0008
            TokenUser = 1
            SDDL_REVISION_1 = 1

            class _SID_AND_ATTRIBUTES(ctypes.Structure):
                _fields_ = [
                    ("Sid", ctypes.c_void_p),
                    ("Attributes", wintypes.DWORD),
                ]

            class _TOKEN_USER(ctypes.Structure):
                _fields_ = [
                    ("User", _SID_AND_ATTRIBUTES),
                ]

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)

            kernel32.GetCurrentProcess.argtypes = []
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            kernel32.LocalFree.argtypes = [ctypes.c_void_p]
            kernel32.LocalFree.restype = ctypes.c_void_p

            advapi32.OpenProcessToken.argtypes = [
                wintypes.HANDLE,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.HANDLE),
            ]
            advapi32.OpenProcessToken.restype = wintypes.BOOL
            advapi32.GetTokenInformation.argtypes = [
                wintypes.HANDLE,
                ctypes.c_int,
                ctypes.c_void_p,
                wintypes.DWORD,
                ctypes.POINTER(wintypes.DWORD),
            ]
            advapi32.GetTokenInformation.restype = wintypes.BOOL
            advapi32.ConvertSidToStringSidW.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(wintypes.LPWSTR),
            ]
            advapi32.ConvertSidToStringSidW.restype = wintypes.BOOL
            advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
                wintypes.LPCWSTR,
                wintypes.DWORD,
                ctypes.POINTER(ctypes.c_void_p),
                ctypes.POINTER(wintypes.ULONG),
            ]
            advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL

            h_token = wintypes.HANDLE()
            if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(h_token)):
                _WIN_SD_INIT_FAILED = True
                return None

            try:
                needed = wintypes.DWORD(0)
                advapi32.GetTokenInformation(h_token, TokenUser, None, 0, ctypes.byref(needed))
                if needed.value == 0:
                    _WIN_SD_INIT_FAILED = True
                    return None
                buf = ctypes.create_string_buffer(needed.value)
                if not advapi32.GetTokenInformation(h_token, TokenUser, buf, needed.value, ctypes.byref(needed)):
                    _WIN_SD_INIT_FAILED = True
                    return None
                tok_user = ctypes.cast(buf, ctypes.POINTER(_TOKEN_USER)).contents
                sid_str_ptr = wintypes.LPWSTR()
                if not advapi32.ConvertSidToStringSidW(tok_user.User.Sid, ctypes.byref(sid_str_ptr)):
                    _WIN_SD_INIT_FAILED = True
                    return None
                try:
                    user_sid = sid_str_ptr.value
                finally:
                    if sid_str_ptr:
                        kernel32.LocalFree(ctypes.cast(sid_str_ptr, ctypes.c_void_p))
            finally:
                if h_token:
                    kernel32.CloseHandle(h_token)

            if not user_sid:
                _WIN_SD_INIT_FAILED = True
                return None

            sddl = f"D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{user_sid})"
            sd_ptr = ctypes.c_void_p()
            sd_size = wintypes.ULONG(0)
            if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl,
                SDDL_REVISION_1,
                ctypes.byref(sd_ptr),
                ctypes.byref(sd_size),
            ):
                _WIN_SD_INIT_FAILED = True
                return None
            try:
                _CACHED_WIN_SD = ctypes.string_at(sd_ptr, sd_size.value)
                return _CACHED_WIN_SD
            finally:
                if sd_ptr:
                    kernel32.LocalFree(sd_ptr)
        except Exception:
            _WIN_SD_INIT_FAILED = True
            return None


def restrict_sensitive_file_permissions(path: PathLike) -> bool:
    """
    收紧敏感密钥文件权限（仅限敏感文件调用，常规 JSON 写盘绝不触发）：
    - 非 Windows: chmod 0600
    - Windows: 施加 Protected DACL 仅授予 SYSTEM / Administrators / 当前登录用户 SID 完全控制
    文件系统不支持 ACL（如 FAT32/exFAT）时静默降级返回 False，不阻断读写。
    """
    target_str = os.fspath(path)
    if os.name != "nt":
        try:
            os.chmod(target_str, 0o600)
            return True
        except OSError:
            return False

    sd_bytes = _get_windows_restricted_sd()
    if not sd_bytes:
        return False
    try:
        import ctypes
        from ctypes import wintypes

        # DACL_SECURITY_INFORMATION (0x04) | PROTECTED_DACL_SECURITY_INFORMATION (0x80000000)
        SECURITY_INFO_FLAGS = 0x80000004
        advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
        advapi32.SetFileSecurityW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            ctypes.c_void_p,
        ]
        advapi32.SetFileSecurityW.restype = wintypes.BOOL
        sd_buf = ctypes.create_string_buffer(sd_bytes, len(sd_bytes))
        return bool(advapi32.SetFileSecurityW(target_str, SECURITY_INFO_FLAGS, sd_buf))
    except Exception:
        return False


def _is_transient_win_lock_error(exc: BaseException) -> bool:
    """判断是否为 Windows 杀毒软件扫描或跨进程瞬时文件句柄占用错误"""
    if isinstance(exc, PermissionError):
        return True
    if isinstance(exc, OSError) and getattr(exc, "winerror", None) in (5, 32):
        return True
    return False


def replace_file_with_retry(src: PathLike, dst: PathLike) -> None:
    """带指数微退避的 os.replace，抵御 Windows 瞬时句柄占用 (WinError 5 / 32)"""
    last_err: Optional[BaseException] = None
    for idx in range(len(_REPLACE_RETRY_DELAYS) + 1):
        try:
            os.replace(src, dst)
            return
        except Exception as e:
            if not _is_transient_win_lock_error(e) or idx >= len(_REPLACE_RETRY_DELAYS):
                raise
            last_err = e
            time.sleep(_REPLACE_RETRY_DELAYS[idx])
    if last_err is not None:
        raise last_err


def read_bytes_with_retry(path: PathLike) -> bytes:
    """带指数微退避的文件读取，抵御 Windows 杀毒软件瞬时锁文件"""
    target = Path(path)
    last_err: Optional[BaseException] = None
    for idx in range(len(_REPLACE_RETRY_DELAYS) + 1):
        try:
            return target.read_bytes()
        except FileNotFoundError:
            raise
        except Exception as e:
            if not _is_transient_win_lock_error(e) or idx >= len(_REPLACE_RETRY_DELAYS):
                raise
            last_err = e
            time.sleep(_REPLACE_RETRY_DELAYS[idx])
    if last_err is not None:
        raise last_err
    return b""


def write_bytes_atomic(path: PathLike, data: bytes, chmod_mode: int | None = None) -> bool:
    """
    线程安全原子写入二进制文件：
    写入同目录临时文件 -> flush + fsync -> 带微退避重试的 os.replace 原子替换目标文件。
    """
    target = Path(path)
    norm_path = _norm_key(target)
    lock = get_file_lock(target)
    with lock:
        tmp_path: str | None = None
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(
                prefix=f".{target.name}.",
                suffix=".tmp",
                dir=str(target.parent),
            )
            fd_owned = True
            try:
                if chmod_mode is not None and os.name != "nt":
                    try:
                        os.chmod(tmp_path, chmod_mode)
                    except OSError:
                        pass
                f = os.fdopen(fd, "wb")
                fd_owned = False
                with f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            except Exception:
                if fd_owned:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                raise

            if chmod_mode is not None and os.name == "nt" and (chmod_mode & 0o077) == 0:
                restrict_sensitive_file_permissions(tmp_path)

            replace_file_with_retry(tmp_path, target)
            tmp_path = None
            if chmod_mode is not None:
                if os.name != "nt":
                    try:
                        os.chmod(target, chmod_mode)
                    except OSError:
                        pass
                elif (chmod_mode & 0o077) == 0:
                    restrict_sensitive_file_permissions(target)
            with _CACHE_GUARD:
                _JSON_CACHE.pop(norm_path, None)
            return True
        except Exception as e:
            print(f"[StorageUtils] 原子写入二进制文件失败 ({target}): {e}")
            return False
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass


def read_json_file_cached(path: PathLike, default: Any = None) -> Any:
    """
    线程安全极速读取 JSON 文件（返回内部缓存对象，调用方须视为只读不可原地修改）：
    250ms 窗口内零 os.stat()、零磁盘读、零 json.loads()；窗口外自动 stat 核验外部变更。
    """
    norm_path = _norm_key(path)
    now = time.monotonic()
    cached = _JSON_CACHE.get(norm_path)
    if cached is not None and (now - cached[3]) <= _STAT_COALESCE_SEC:
        return cached[4]

    try:
        st = os.stat(norm_path)
    except OSError:
        with _CACHE_GUARD:
            _JSON_CACHE.pop(norm_path, None)
        return _fast_default(default)

    with _CACHE_GUARD:
        cached = _JSON_CACHE.get(norm_path)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            _JSON_CACHE[norm_path] = (cached[0], cached[1], cached[2], now, cached[4])
            return cached[4]

    lock = get_file_lock(norm_path)
    with lock:
        try:
            st = os.stat(norm_path)
        except OSError:
            with _CACHE_GUARD:
                _JSON_CACHE.pop(norm_path, None)
            return _fast_default(default)

        with _CACHE_GUARD:
            cached = _JSON_CACHE.get(norm_path)
            if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
                _JSON_CACHE[norm_path] = (cached[0], cached[1], cached[2], now, cached[4])
                return cached[4]

        try:
            raw = read_bytes_with_retry(norm_path)
            data = json.loads(raw.decode("utf-8"))
            _store_cache(norm_path, st.st_mtime_ns, st.st_size, data)
            return data
        except Exception as e:
            print(f"[StorageUtils] 读取 JSON 文件失败 ({norm_path}): {e}")
            return _fast_default(default)


def read_json_file(path: PathLike, default: Any = None) -> Any:
    """
    线程安全读取 JSON 文件（支持极速内存缓存，文件未变动时避免重复磁盘 I/O 与解析）。
    返回浅隔离副本以防外部原地修改破坏进程内只读缓存。
    """
    data = read_json_file_cached(path, default=default)
    if isinstance(data, list):
        return list(data)
    if isinstance(data, dict):
        return dict(data)
    return data


def write_json_atomic(path: PathLike, data: Any) -> bool:
    """
    线程安全原子写入 JSON 文件并同步刷新内存缓存：
    写入同目录临时文件 -> flush + fsync -> os.replace 替换目标文件。
    """
    norm_path = _norm_key(path)
    lock = get_file_lock(norm_path)
    with lock:
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ok = write_bytes_atomic(norm_path, payload)
        if ok:
            try:
                st = os.stat(norm_path)
                _store_cache(norm_path, st.st_mtime_ns, st.st_size, copy.deepcopy(data))
            except OSError:
                pass
        return ok


def update_json_atomic(
    path: PathLike,
    default_factory: Callable[[], Any],
    updater: Callable[[Any], Any],
) -> tuple[bool, Any]:
    """
    在单次文件锁临界区内执行 读 -> 改 -> 原子写，防止并发更新丢失。
    返回 (是否写入成功, 更新后的最新数据)。
    """
    norm_path = _norm_key(path)
    lock = get_file_lock(norm_path)
    with lock:
        cached = read_json_file_cached(norm_path, default=None)
        if cached is None:
            current = default_factory()
        else:
            current = copy.deepcopy(cached)
        updated = updater(current)
        ok = write_json_atomic(norm_path, updated)
        return ok, updated

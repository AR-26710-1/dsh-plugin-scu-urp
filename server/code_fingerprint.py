"""
后端源码内容指纹模块：
- 计算 `server/` 与 `server/routers/` 下全部非测试 `.py` 文件的确定性 SHA-256 短指纹（前 12 位小写 hex）
- 模块导入时固化 `STARTUP_CODE_FINGERPRINT`（代表当前运行进程加载的代码版本）
- 通过 stat 签名缓存 + TTL 节流避免高频 `/api/health` 轮询阻塞磁盘 I/O
"""
import hashlib
import os
import threading
import time
from pathlib import Path
from typing import Dict, Optional, Tuple

from path_utils import get_base_dir, is_frozen

_CACHE_LOCK = threading.Lock()
_CACHED_STAT_SIG: Optional[Tuple[Tuple[str, int, int], ...]] = None
_CACHED_FINGERPRINT: str = ""
_CACHED_DIR_NORM: str = ""
_LAST_SCAN_MONO: float = 0.0
_LAST_SCAN_FP: str = ""
_LAST_SCAN_DIR_NORM: str = ""


def _collect_py_files(server_dir: Path) -> list[Tuple[str, Path]]:
    """收集 server_dir 及其 routers 子目录下全部非 test_*.py 的源码文件，按相对 POSIX 路径排序"""
    found: list[Tuple[str, Path]] = []
    for sub in ("", "routers"):
        target = server_dir / sub if sub else server_dir
        if not target.is_dir():
            continue
        try:
            with os.scandir(target) as it:
                for entry in it:
                    name = entry.name
                    if not name.endswith(".py") or name.startswith("test_"):
                        continue
                    try:
                        if not entry.is_file(follow_symlinks=True):
                            continue
                    except OSError:
                        continue
                    rel = f"{sub}/{name}" if sub else name
                    found.append((rel, Path(entry.path)))
        except OSError:
            continue
    found.sort(key=lambda item: item[0])
    return found


def compute_server_code_fingerprint(server_dir: Optional[Path] = None, use_cache: bool = True) -> str:
    """
    计算后端源码 SHA-256 前 12 位小写 hex 指纹。
    冻结打包模式 (PyInstaller) 或目录缺失时返回空字符串。
    """
    global _CACHED_STAT_SIG, _CACHED_FINGERPRINT, _CACHED_DIR_NORM

    if server_dir is None and is_frozen():
        return ""

    base = Path(server_dir) if server_dir is not None else get_base_dir()
    if not base.is_dir():
        return ""

    dir_norm = os.path.normcase(str(base.resolve()))
    files = _collect_py_files(base)
    if not files:
        return ""

    stat_items: list[Tuple[str, int, int]] = []
    for rel, fpath in files:
        try:
            st = os.stat(fpath)
            stat_items.append((rel, st.st_size, st.st_mtime_ns))
        except OSError:
            continue
    if not stat_items:
        return ""

    stat_sig = tuple(stat_items)
    if use_cache:
        with _CACHE_LOCK:
            if (
                _CACHED_DIR_NORM == dir_norm
                and _CACHED_STAT_SIG == stat_sig
                and _CACHED_FINGERPRINT
            ):
                return _CACHED_FINGERPRINT

    hasher = hashlib.sha256()
    for rel, fpath in files:
        try:
            data = fpath.read_bytes()
        except OSError:
            continue
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(data)

    digest = hasher.hexdigest()[:12]
    if use_cache:
        with _CACHE_LOCK:
            _CACHED_DIR_NORM = dir_norm
            _CACHED_STAT_SIG = stat_sig
            _CACHED_FINGERPRINT = digest
    return digest


STARTUP_CODE_FINGERPRINT: str = compute_server_code_fingerprint()


def get_current_code_fingerprint(ttl_sec: float = 1.0, server_dir: Optional[Path] = None) -> str:
    """带 TTL 节流缓存的磁盘最新代码指纹，供高频 `/api/health` 调用"""
    global _LAST_SCAN_MONO, _LAST_SCAN_FP, _LAST_SCAN_DIR_NORM

    if server_dir is None and is_frozen():
        return ""

    base = Path(server_dir) if server_dir is not None else get_base_dir()
    if not base.is_dir():
        return ""
    dir_norm = os.path.normcase(str(base.resolve()))
    now_mono = time.monotonic()

    if ttl_sec > 0:
        with _CACHE_LOCK:
            if (
                _LAST_SCAN_DIR_NORM == dir_norm
                and _LAST_SCAN_FP
                and (now_mono - _LAST_SCAN_MONO) < ttl_sec
            ):
                return _LAST_SCAN_FP

    fp = compute_server_code_fingerprint(server_dir=base, use_cache=True)
    with _CACHE_LOCK:
        _LAST_SCAN_DIR_NORM = dir_norm
        _LAST_SCAN_FP = fp
        _LAST_SCAN_MONO = now_mono
    return fp


def get_code_fingerprint_status(
    ttl_sec: float = 1.0,
    startup_fp: Optional[str] = None,
    server_dir: Optional[Path] = None,
) -> Dict[str, object]:
    """返回当前进程启动指纹、磁盘最新指纹与是否过期 (`codeStale`)"""
    boot_fp = STARTUP_CODE_FINGERPRINT if startup_fp is None else startup_fp
    disk_fp = get_current_code_fingerprint(ttl_sec=ttl_sec, server_dir=server_dir)
    is_stale = bool(boot_fp and disk_fp and boot_fp != disk_fp)
    return {
        "codeFingerprint": boot_fp,
        "diskCodeFingerprint": disk_fp,
        "codeStale": is_stale,
    }


def reset_fingerprint_cache_for_test() -> None:
    """仅供单元测试重置进程内指纹缓存"""
    global _CACHED_STAT_SIG, _CACHED_FINGERPRINT, _CACHED_DIR_NORM
    global _LAST_SCAN_MONO, _LAST_SCAN_FP, _LAST_SCAN_DIR_NORM
    with _CACHE_LOCK:
        _CACHED_STAT_SIG = None
        _CACHED_FINGERPRINT = ""
        _CACHED_DIR_NORM = ""
        _LAST_SCAN_MONO = 0.0
        _LAST_SCAN_FP = ""
        _LAST_SCAN_DIR_NORM = ""

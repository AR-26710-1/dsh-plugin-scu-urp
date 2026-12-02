"""
线程安全的原子 JSON 持久化工具模块
提供基于同目录临时文件 + fsync + os.replace 的原子写入与按路径分片锁，
确保 todos.json、card_notes.json、electricity_history.json 等本地数据在并发写入或异常退出时绝不损坏。
"""
import copy
import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Union

PathLike = Union[str, os.PathLike, Path]

_LOCKS_GUARD = threading.Lock()
_FILE_LOCKS: dict[str, threading.RLock] = {}


def get_file_lock(path: PathLike) -> threading.RLock:
    """按文件绝对路径获取对应的可重入线程锁"""
    norm_path = os.path.normcase(os.path.abspath(str(path)))
    with _LOCKS_GUARD:
        lock = _FILE_LOCKS.get(norm_path)
        if lock is None:
            lock = threading.RLock()
            _FILE_LOCKS[norm_path] = lock
        return lock


def write_bytes_atomic(path: PathLike, data: bytes, chmod_mode: int | None = None) -> bool:
    """
    线程安全原子写入二进制文件：
    写入同目录临时文件 -> flush + fsync -> os.replace 原子替换目标文件。
    """
    target = Path(path)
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
            try:
                if chmod_mode is not None and os.name != "nt":
                    try:
                        os.chmod(tmp_path, chmod_mode)
                    except OSError:
                        pass
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            except Exception:
                try:
                    os.close(fd)
                except OSError:
                    pass
                raise

            os.replace(tmp_path, target)
            tmp_path = None
            if chmod_mode is not None and os.name != "nt":
                try:
                    os.chmod(target, chmod_mode)
                except OSError:
                    pass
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


def read_json_file(path: PathLike, default: Any = None) -> Any:
    """线程安全读取 JSON 文件，文件不存在或格式损坏时返回 default 副本"""
    target = Path(path)
    lock = get_file_lock(target)
    with lock:
        if not target.exists():
            return copy.deepcopy(default)
        try:
            with open(target, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            print(f"[StorageUtils] 读取 JSON 文件失败 ({target}): {e}")
            return copy.deepcopy(default)


def write_json_atomic(path: PathLike, data: Any) -> bool:
    """
    线程安全原子写入 JSON 文件：
    写入同目录临时文件 -> flush + fsync -> os.replace 替换目标文件。
    """
    payload = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
    return write_bytes_atomic(path, payload)


def update_json_atomic(
    path: PathLike,
    default_factory: Callable[[], Any],
    updater: Callable[[Any], Any],
) -> tuple[bool, Any]:
    """
    在单次文件锁临界区内执行 读 -> 改 -> 原子写，防止并发更新丢失。
    返回 (是否写入成功, 更新后的最新数据)。
    """
    target = Path(path)
    lock = get_file_lock(target)
    with lock:
        current = read_json_file(target, default_factory())
        if current is None:
            current = default_factory()
        updated = updater(current)
        ok = write_json_atomic(target, updated)
        return ok, updated

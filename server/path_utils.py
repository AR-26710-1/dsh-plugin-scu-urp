"""
四川大学教务系统与微服务插件 - 路径与运行时环境工具模块
支持源码开发模式、PyInstaller 冻结打包独立二进制模式以及 Tauri 独立桌面打包模式
确保用户数据、配置与加密凭据在任何运行模式下均持久化保存在正确目录中
"""
import os
import secrets
import sys
import threading
from pathlib import Path

_WRITABLE_DIR_LOCK = threading.Lock()
_WRITABLE_DIR_CACHE: set[str] = set()


def is_frozen() -> bool:
    """是否处于 PyInstaller / cx_Freeze 等冻结独立二进制模式"""
    return getattr(sys, "frozen", False)


def get_base_dir() -> Path:
    """
    获取服务运行的基础根目录 (优先指向 server/ 目录)
    - 源码运行: 返回 server/ 真实代码目录
    - 打包二进制运行: 若 exe 位于 bin/ 目录下，则返回 bin 同级的 server/ 目录
    """
    if is_frozen():
        exe_path = Path(sys.executable).resolve()
        # 若位于 bin/ 目录下
        if exe_path.parent.name.lower() == "bin":
            server_dir = exe_path.parent.parent / "server"
            server_dir.mkdir(parents=True, exist_ok=True)
            return server_dir
        # 若直接位于根目录或其他目录
        return exe_path.parent
    return Path(__file__).resolve().parent


def _ensure_writable_dir(target: Path) -> bool:
    """探测目录是否可创建且可写（线程唯一探针文件名 + 进程内缓存，避免多线程同探针名 Windows 冲突）"""
    try:
        norm_key = os.path.normcase(str(target.resolve()))
    except OSError:
        norm_key = os.path.normcase(str(target))
    with _WRITABLE_DIR_LOCK:
        if norm_key in _WRITABLE_DIR_CACHE and target.is_dir():
            return True
    try:
        target.mkdir(parents=True, exist_ok=True)
        probe = target / f".write_probe_{os.getpid()}_{threading.get_ident()}_{secrets.token_hex(4)}"
        with open(probe, "wb") as f:
            f.write(b"1")
        try:
            probe.unlink()
        except OSError:
            pass
        with _WRITABLE_DIR_LOCK:
            _WRITABLE_DIR_CACHE.add(norm_key)
        return True
    except (PermissionError, OSError):
        return False


def _get_fallback_data_root() -> Path:
    """当默认目录不可写时回退至当前用户可写本地应用数据目录"""
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
    if base:
        fallback = Path(base).expanduser().resolve() / "scu-urp-assistant"
    else:
        fallback = Path.home() / ".local" / "share" / "scu-urp-assistant"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


def get_data_root() -> Path:
    """
    获取用户数据持久化根目录：
    - 若环境变量 SCU_DATA_DIR 非空，则解析为绝对路径并自动创建目录
    - 否则回退至 get_base_dir()，保持与传统源码/插件模式 100% 向后兼容
    - 若默认目录只读不可写 (PermissionError/OSError)，平滑回退至 %LOCALAPPDATA%\\scu-urp-assistant
    """
    raw = os.environ.get("SCU_DATA_DIR", "").strip()
    if raw:
        data_root = Path(raw).expanduser().resolve()
        if _ensure_writable_dir(data_root):
            return data_root
        return _get_fallback_data_root()
    base = get_base_dir()
    if _ensure_writable_dir(base):
        return base
    return _get_fallback_data_root()


def get_data_dir() -> str:
    """获取持久化数据目录 (<data_root>/data)"""
    data_dir = get_data_root() / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    return str(data_dir)


def get_credentials_path() -> Path:
    """获取加密凭据存储文件绝对路径 (<data_root>/.credentials.json)"""
    return get_data_root() / ".credentials.json"


def get_auth_secret_path() -> Path:
    """获取本地 API 鉴权密钥文件绝对路径 (<data_root>/.auth_secret)"""
    return get_data_root() / ".auth_secret"


_MIGRATE_JSON_FILES = (
    "todos.json",
    "custom_exams.json",
    "electricity_history.json",
    "grab_config.json",
    "grab_tasks.json",
    "card_notes.json",
    "network_device_names.json",
)


def migrate_legacy_repo_data_if_needed() -> bool:
    """
    Windows 三端统一收敛至 %APPDATA%\\scu-urp 时的一次性幂等无损迁移：
    - 仅当 os.name == 'nt'、APPDATA 存在、且当前 data_root 恰好为 %APPDATA%\\scu-urp 时执行
    - 若已存在 .migrated_from_repo 标记文件则立即跳过
    - 保留源目录原文件不动，仅在目标缺失（或目标 json <10 字节且旧文件更大）时安全复制补齐
    """
    if os.name != "nt":
        return False
    appdata = os.environ.get("APPDATA", "").strip()
    if not appdata:
        return False

    try:
        expected_root = (Path(appdata).expanduser().resolve() / "scu-urp")
        current_root = get_data_root().resolve()
        if current_root != expected_root:
            return False

        legacy_root = get_base_dir().resolve()
        if legacy_root == current_root or not legacy_root.is_dir():
            return False

        marker = current_root / ".migrated_from_repo"
        if marker.exists():
            return False

        from storage_utils import write_bytes_atomic

        migrated_items = []
        current_root.mkdir(parents=True, exist_ok=True)

        # 迁移加密凭据与主密钥（同时兼容新版 .cred_master.secret + .credentials.json 成对与旧版仅 .credentials.json）
        old_cred = legacy_root / ".credentials.json"
        old_master = legacy_root / ".cred_master.secret"
        new_cred = current_root / ".credentials.json"
        new_master = current_root / ".cred_master.secret"
        if not new_cred.exists() and old_cred.is_file():
            if not new_master.exists() and old_master.is_file():
                if write_bytes_atomic(new_master, old_master.read_bytes(), chmod_mode=0o600):
                    migrated_items.append(".cred_master.secret")
            if write_bytes_atomic(new_cred, old_cred.read_bytes(), chmod_mode=0o600):
                migrated_items.append(".credentials.json")

        # 迁移 API 鉴权密钥
        old_secret = legacy_root / ".auth_secret"
        new_secret = current_root / ".auth_secret"
        if not new_secret.exists() and old_secret.is_file():
            if write_bytes_atomic(new_secret, old_secret.read_bytes(), chmod_mode=0o600):
                migrated_items.append(".auth_secret")

        # 迁移核心业务 JSON 数据文件
        old_data_dir = legacy_root / "data"
        new_data_dir = current_root / "data"
        new_data_dir.mkdir(parents=True, exist_ok=True)
        if old_data_dir.is_dir():
            for fname in _MIGRATE_JSON_FILES:
                src = old_data_dir / fname
                dst = new_data_dir / fname
                if not src.is_file():
                    continue
                try:
                    src_size = src.stat().st_size
                except OSError:
                    continue
                if src_size <= 0:
                    continue
                should_copy = False
                if not dst.exists():
                    should_copy = True
                else:
                    try:
                        dst_size = dst.stat().st_size
                        if dst_size < 10 and src_size > dst_size:
                            should_copy = True
                    except OSError:
                        pass
                if should_copy:
                    if write_bytes_atomic(dst, src.read_bytes()):
                        migrated_items.append(f"data/{fname}")

        try:
            marker.write_text(
                "\n".join(migrated_items) if migrated_items else "no_legacy_items",
                encoding="utf-8",
            )
        except OSError:
            pass
        if migrated_items:
            print(f"[PathUtils] 已无损迁移旧数据至 {current_root}: {', '.join(migrated_items)}")
        return True
    except Exception as e:
        print(f"[PathUtils] 检查或迁移旧数据失败（忽略不影响启动）: {e}")
        return False

"""
四川大学教务系统与微服务插件 - 路径与运行时环境工具模块
支持源码开发模式、PyInstaller 冻结打包独立二进制模式以及 Tauri 独立桌面打包模式
确保用户数据、配置与加密凭据在任何运行模式下均持久化保存在正确目录中
"""
import os
import sys
from pathlib import Path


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


def get_data_root() -> Path:
    """
    获取用户数据持久化根目录：
    - 若环境变量 SCU_DATA_DIR 非空，则解析为绝对路径并自动创建目录
    - 否则回退至 get_base_dir()，保持与传统源码/插件模式 100% 向后兼容
    """
    raw = os.environ.get("SCU_DATA_DIR", "").strip()
    if raw:
        data_root = Path(raw).expanduser().resolve()
        data_root.mkdir(parents=True, exist_ok=True)
        return data_root
    return get_base_dir()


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

"""
本地加密凭据存储模块
安全加固：
1. 生成高熵随机 Fernet 主密钥并持久化至独立密钥文件 (.cred_master.secret，命中 .gitignore *.secret)
2. Windows 平台优先调用系统 DPAPI (CryptProtectData / CryptUnprotectData) 保护主密钥文件，绑定当前 Windows 用户态凭证
3. 非 Windows 平台对随机主密钥文件施加 0600 严格属主权限
4. 100% 向后兼容：读取旧版基于机器特征 (_get_machine_key) 加密的 .credentials.json 时，自动解密并平滑迁移至新主密钥加密
5. 线程安全 + 原子写入，并提供增量更新方法 update_credentials 防止局部更新覆盖/丢失已有密码
"""
import base64
import ctypes
import hashlib
import json
import os
import platform
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

from cryptography.fernet import Fernet, InvalidToken

from storage_utils import (
    read_bytes_with_retry,
    restrict_sensitive_file_permissions,
    write_bytes_atomic,
)

try:
    from path_utils import get_credentials_path

    CRED_FILE_PATH = get_credentials_path()
except Exception:
    CRED_FILE_PATH = Path(__file__).resolve().parent / ".credentials.json"

_DPAPI_MAGIC = b"DPAPI1:"
_RAW_MAGIC = b"RAW1:"
_CRYPTPROTECT_UI_FORBIDDEN = 0x01


def _get_machine_key() -> bytes:
    """生成旧版基于机器特征的对称加密密钥（仅用于历史凭据兼容解密与平滑迁移）"""
    machine_id = f"{platform.node()}-{platform.machine()}-SCU-DSH-KEY"
    key_hash = hashlib.sha256(machine_id.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(key_hash)


def _is_windows_dpapi_available() -> bool:
    """检测当前运行环境是否可用 Windows DPAPI"""
    if os.name != "nt":
        return False
    try:
        _ = ctypes.windll.crypt32.CryptProtectData
        _ = ctypes.windll.crypt32.CryptUnprotectData
        _ = ctypes.windll.kernel32.LocalFree
        return True
    except Exception:
        return False


def _dpapi_protect(plaintext: bytes) -> bytes:
    """调用 Windows DPAPI CryptProtectData 加密字节串"""
    from ctypes import wintypes

    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_char)),
        ]

    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32

    crypt32.CryptProtectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        wintypes.LPCWSTR,
        ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    crypt32.CryptProtectData.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    buf = ctypes.create_string_buffer(plaintext, len(plaintext))
    in_blob = _DATA_BLOB(len(plaintext), buf)
    out_blob = _DATA_BLOB()

    ok = crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        "SCU-URP-MasterKey",
        None,
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise OSError(f"CryptProtectData 失败 (WinError={ctypes.get_last_error()})")

    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            kernel32.LocalFree(out_blob.pbData)


def _dpapi_unprotect(ciphertext: bytes) -> bytes:
    """调用 Windows DPAPI CryptUnprotectData 解密字节串"""
    from ctypes import wintypes

    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_char)),
        ]

    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32

    crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    crypt32.CryptUnprotectData.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    buf = ctypes.create_string_buffer(ciphertext, len(ciphertext))
    in_blob = _DATA_BLOB(len(ciphertext), buf)
    out_blob = _DATA_BLOB()
    desc_ptr = wintypes.LPWSTR()

    ok = crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        ctypes.byref(desc_ptr),
        None,
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise OSError(f"CryptUnprotectData 失败 (WinError={ctypes.get_last_error()})")

    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if desc_ptr:
            kernel32.LocalFree(desc_ptr)
        if out_blob.pbData:
            kernel32.LocalFree(out_blob.pbData)


class CredentialStore:
    def __init__(
        self,
        file_path: Path = CRED_FILE_PATH,
        master_key_path: Optional[Path] = None,
    ):
        self._lock = threading.RLock()
        self.file_path = Path(file_path)
        self.master_key_path = (
            Path(master_key_path)
            if master_key_path is not None
            else self.file_path.parent / ".cred_master.secret"
        )
        self._legacy_fernet = Fernet(_get_machine_key())
        self.protection_mode: str = "pending"
        self._fernet: Optional[Fernet] = None
        # 基于文件 (mtime_ns, size) + 250ms stat 节流窗口的内存解密缓存
        self._cred_cache: Optional[Dict[str, Any]] = None
        self._cred_stat: Optional[tuple[int, int]] = None
        self._cred_checked_at: float = 0.0

    @property
    def fernet(self) -> Fernet:
        """懒加载强主密钥 Fernet 实例，避免空启动或测试导入时提前在磁盘落盘密钥文件"""
        with self._lock:
            if self._fernet is None:
                self._fernet = Fernet(self._load_or_create_master_key())
            return self._fernet

    def _load_or_create_master_key(self) -> bytes:
        """
        加载或创建随机主密钥：
        - Windows 优先通过 DPAPI 加密封装写入 .cred_master.secret
        - 非 Windows 直接写入随机密钥并施加 0600 文件权限
        - 若主密钥文件已存在但遇瞬时 PermissionError / 句柄占用，退避重试后仍失败则抛异常，
          严禁生成新密钥覆写销毁原密钥导致 .credentials.json 永久无法解密！
        - 仅当文件确实格式损坏或 0 字节时先备份为 .bak 再重建，并校验 write_bytes_atomic 返回值
        """
        with self._lock:
            if self.master_key_path.exists():
                try:
                    raw = read_bytes_with_retry(self.master_key_path)
                except (PermissionError, OSError) as io_err:
                    print(f"[CryptoStore] 主密钥文件被临时占用或无权限读取，拒绝覆写原密钥: {io_err}")
                    raise RuntimeError(f"主密钥文件暂时不可读，已保护原密钥不被覆写: {io_err}") from io_err

                try:
                    if not raw or not raw.strip():
                        raise ValueError("主密钥文件为空 (0 字节)")
                    if raw.startswith(_DPAPI_MAGIC) and _is_windows_dpapi_available():
                        key = _dpapi_unprotect(raw[len(_DPAPI_MAGIC):]).strip()
                        Fernet(key)
                        self.protection_mode = "dpapi"
                        restrict_sensitive_file_permissions(self.master_key_path)
                        if self.file_path.is_file():
                            restrict_sensitive_file_permissions(self.file_path)
                        return key
                    if raw.startswith(_RAW_MAGIC):
                        key = raw[len(_RAW_MAGIC):].strip()
                        Fernet(key)
                        self.protection_mode = "file_0600" if os.name != "nt" else "raw"
                        restrict_sensitive_file_permissions(self.master_key_path)
                        if self.file_path.is_file():
                            restrict_sensitive_file_permissions(self.file_path)
                        return key
                    # 兼容裸 Fernet key 内容
                    key = raw.strip()
                    Fernet(key)
                    self.protection_mode = "file_0600" if os.name != "nt" else "raw"
                    restrict_sensitive_file_permissions(self.master_key_path)
                    if self.file_path.is_file():
                        restrict_sensitive_file_permissions(self.file_path)
                    return key
                except Exception as e:
                    print(f"[CryptoStore] 读取/解密主密钥文件失败，将备份原文件后重新生成: {e}")
                    try:
                        bak_path = self.master_key_path.with_name(f"{self.master_key_path.name}.bak")
                        write_bytes_atomic(bak_path, raw, chmod_mode=0o600)
                    except Exception:
                        pass

            new_key = Fernet.generate_key()
            payload: bytes
            mode = "file_0600"
            if _is_windows_dpapi_available():
                try:
                    protected = _dpapi_protect(new_key)
                    payload = _DPAPI_MAGIC + protected
                    mode = "dpapi"
                except Exception as e:
                    print(f"[CryptoStore] Windows DPAPI 保护主密钥失败，回退至本地密钥文件: {e}")
                    payload = _RAW_MAGIC + new_key
                    mode = "raw"
            else:
                payload = _RAW_MAGIC + new_key
                mode = "file_0600"

            if not write_bytes_atomic(self.master_key_path, payload, chmod_mode=0o600):
                raise RuntimeError(f"无法将新建主密钥持久化至磁盘: {self.master_key_path}")
            self.protection_mode = mode
            return new_key

    @staticmethod
    def _clone_creds(data: Dict[str, Any]) -> Dict[str, Any]:
        """快速浅克隆凭据字典及其内层 cookie 容器（兼容 dict 与 list[dict]），防止外部修改污染缓存"""
        cloned = dict(data)
        for field in ("cookies", "eleCookies"):
            val = cloned.get(field)
            if isinstance(val, dict):
                cloned[field] = dict(val)
            elif isinstance(val, list):
                cloned[field] = [dict(item) if isinstance(item, dict) else item for item in val]
        return cloned

    def _write_encrypted_dict(self, data: Dict[str, Any]) -> bool:
        """将凭据字典使用主密钥加密并原子落盘，同时同步刷新内存解密缓存"""
        try:
            raw_data = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            encrypted = self.fernet.encrypt(raw_data)
            ok = write_bytes_atomic(self.file_path, encrypted, chmod_mode=0o600)
            if ok:
                try:
                    st = os.stat(self.file_path)
                    self._cred_stat = (st.st_mtime_ns, st.st_size)
                    self._cred_checked_at = time.monotonic()
                    self._cred_cache = self._clone_creds(data) if data.get("remember", False) else None
                except OSError:
                    self._cred_stat = None
                    self._cred_checked_at = 0.0
                    self._cred_cache = None
            return ok
        except Exception as e:
            print(f"[CryptoStore] 加密写入凭据失败: {e}")
            return False

    def save_credentials(
        self,
        username: Any,
        password: str = "",
        remember: bool = True,
        auth_type: str = "unified_sso",
        student_name: str = "",
        **extra: Any,
    ) -> bool:
        """
        加密并保存学号与密码 (支持 unified_sso 统一认证或 legacy_urp 原生教务)。
        兼容保护：若调用方误传整个 dict，则按安全合并写入处理，避免 TypeError 静默丢数据。
        """
        with self._lock:
            if isinstance(username, dict):
                return self.update_credentials(**username)

            payload: Dict[str, Any] = {
                "username": str(username or ""),
                "password": str(password or ""),
                "remember": bool(remember),
                "authType": auth_type,
                "studentName": str(student_name or ""),
            }
            for k, v in extra.items():
                if v is not None:
                    payload[k] = v
            return self._write_encrypted_dict(payload)

    def update_credentials(self, **fields: Any) -> bool:
        """
        增量更新已保存的凭据字段（如补充 eleCookies / cusNo / cusName），
        保留原有 username / password / authType / studentName 等字段不被覆盖丢失。
        """
        with self._lock:
            existing = self.load_credentials() or {}
            merged = dict(existing)
            for k, v in fields.items():
                if v is not None:
                    merged[k] = v
            if "remember" not in merged:
                merged["remember"] = True
            return self._write_encrypted_dict(merged)

    def save_session_credentials(
        self,
        cookies: dict,
        username: str = "",
        student_name: str = "",
        auth_type: str = "unified_sso_qrcode",
        cus_no: str = "",
        cus_name: str = "",
        ele_cookies: Optional[dict] = None,
    ) -> bool:
        """加密并保存扫码授权获取的持久化会话凭据与用户信息"""
        with self._lock:
            payload = {
                "username": username,
                "studentName": student_name,
                "cookies": cookies,
                "cusNo": cus_no,
                "cusName": cus_name,
                "eleCookies": ele_cookies or {},
                "authType": auth_type,
                "remember": True,
            }
            return self._write_encrypted_dict(payload)

    def load_credentials(self) -> Optional[Dict[str, Any]]:
        """
        读取并解密本地凭据（带文件 stat 指纹内存缓存，命中时零读盘零 Fernet 解密）：
        1. 优先使用当前强随机主密钥解密；
        2. 若解密失败，自动尝试使用旧版 _get_machine_key() 解密，并在成功后平滑重加密迁移至新主密钥。
        """
        with self._lock:
            now = time.monotonic()
            if self._cred_stat is not None and (now - self._cred_checked_at) <= 0.25:
                return self._clone_creds(self._cred_cache) if self._cred_cache is not None else None

            try:
                st = os.stat(self.file_path)
            except OSError:
                self._cred_cache = None
                self._cred_stat = None
                self._cred_checked_at = 0.0
                return None

            sig = (st.st_mtime_ns, st.st_size)
            if self._cred_stat == sig:
                self._cred_checked_at = now
                return self._clone_creds(self._cred_cache) if self._cred_cache is not None else None

            try:
                encrypted = read_bytes_with_retry(self.file_path)
            except Exception as e:
                print(f"[CryptoStore] 读取凭据文件失败: {e}")
                return None

            decrypted: Optional[bytes] = None
            migrated_from_legacy = False

            try:
                decrypted = self.fernet.decrypt(encrypted)
            except InvalidToken:
                try:
                    decrypted = self._legacy_fernet.decrypt(encrypted)
                    migrated_from_legacy = True
                except Exception as e:
                    print(f"[CryptoStore] 读取凭据失败或已被破坏（已负缓存该文件指纹避免轮询刷屏）: {e}")
                    self._cred_cache = None
                    self._cred_stat = sig
                    self._cred_checked_at = now
                    return None
            except Exception as e:
                print(f"[CryptoStore] 解密凭据异常: {e}")
                self._cred_cache = None
                self._cred_stat = sig
                self._cred_checked_at = now
                return None

            try:
                data = json.loads(decrypted.decode("utf-8"))
                if not isinstance(data, dict):
                    self._cred_cache = None
                    self._cred_stat = sig
                    self._cred_checked_at = now
                    return None
            except Exception as e:
                print(f"[CryptoStore] 解析凭据 JSON 失败: {e}")
                self._cred_cache = None
                self._cred_stat = sig
                self._cred_checked_at = now
                return None

            if migrated_from_legacy:
                if self._write_encrypted_dict(data):
                    print("[CryptoStore] 已将旧版机器派生密钥凭据平滑迁移为强主密钥加密")
                return self._clone_creds(data) if data.get("remember", False) else None

            self._cred_stat = sig
            self._cred_checked_at = now
            if data.get("remember", False):
                self._cred_cache = self._clone_creds(data)
                return self._clone_creds(data)
            self._cred_cache = None
            return None

    def clear_credentials(self) -> bool:
        """清除本地保存的凭据与内存缓存"""
        with self._lock:
            self._cred_cache = None
            self._cred_stat = None
            self._cred_checked_at = 0.0
            try:
                if self.file_path.exists():
                    os.remove(self.file_path)
                return True
            except Exception as e:
                print(f"[CryptoStore] 清除凭据失败: {e}")
                return False

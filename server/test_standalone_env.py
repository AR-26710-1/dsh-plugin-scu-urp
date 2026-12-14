"""
独立打包运行环境配置单元测试：
1. SCU_DATA_DIR 未设置或为空时，path_utils 保持 100% 向后兼容默认路径
2. SCU_DATA_DIR 指向临时目录时，get_data_root/get_data_dir/get_credentials_path/get_auth_secret_path
   及 CredentialStore 均严格落盘在临时目录内，且 get_base_dir() 仍指向 server/（保障 update_checker 等正常）
3. SCU_PORT 环境变量解析与边界校验（有效端口、未设置、空值、越界、非数字）
4. SCU_AUTH_TOKEN 环境变量覆盖 .auth_secret 且不落盘写入
5. crypto_store / auth_security / state 在子进程中导入时自动遵循 SCU_DATA_DIR
"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import app as server_app
import auth_security
from crypto_store import CredentialStore
import path_utils
import update_checker


class TestStandaloneEnv(unittest.TestCase):
    def test_default_paths_when_scu_data_dir_unset(self):
        """SCU_DATA_DIR 未设置或仅空白时，所有路径保持默认 server/ 相对位置"""
        for env_val in (None, "", "   "):
            env_patch = {} if env_val is None else {"SCU_DATA_DIR": env_val}
            with patch.dict(os.environ, env_patch, clear=False):
                if env_val is None:
                    os.environ.pop("SCU_DATA_DIR", None)
                self.assertEqual(path_utils.get_base_dir(), SERVER_DIR)
                self.assertEqual(path_utils.get_data_root(), SERVER_DIR)
                self.assertEqual(Path(path_utils.get_data_dir()), SERVER_DIR / "data")
                self.assertEqual(path_utils.get_credentials_path(), SERVER_DIR / ".credentials.json")
                self.assertEqual(path_utils.get_auth_secret_path(), SERVER_DIR / ".auth_secret")

    def test_scu_data_dir_redirects_user_data_and_preserves_base_dir(self):
        """SCU_DATA_DIR 指向临时目录时，数据与凭据严格隔离在临时目录，而 get_base_dir 仍指向 server/"""
        with tempfile.TemporaryDirectory(prefix="scu_data_env_") as tmpdir:
            target_root = Path(tmpdir) / "nested" / "app_data"
            with patch.dict(os.environ, {"SCU_DATA_DIR": str(target_root)}, clear=False):
                resolved_root = target_root.resolve()
                self.assertEqual(path_utils.get_data_root(), resolved_root)
                self.assertTrue(resolved_root.is_dir())

                data_dir = Path(path_utils.get_data_dir())
                self.assertEqual(data_dir, resolved_root / "data")
                self.assertTrue(data_dir.is_dir())

                cred_path = path_utils.get_credentials_path()
                self.assertEqual(cred_path, resolved_root / ".credentials.json")
                self.assertEqual(path_utils.get_auth_secret_path(), resolved_root / ".auth_secret")

                # 关键：get_base_dir() 与 update_checker 仓库根探测不得受 SCU_DATA_DIR 影响
                self.assertEqual(path_utils.get_base_dir(), SERVER_DIR)
                self.assertEqual(update_checker._get_repo_root(), SERVER_DIR.parent)

                # 使用 get_credentials_path() 初始化独立 CredentialStore，验证全部读写均在临时目录内
                store = CredentialStore(file_path=cred_path)
                ok = store.save_credentials("2023141460001", "secret-pass", remember=True, student_name="测试")
                self.assertTrue(ok)
                self.assertTrue(cred_path.is_file())
                self.assertTrue((resolved_root / ".cred_master.secret").is_file())

                # 使用全新 CredentialStore 实例从磁盘重新加载验证持久化
                store2 = CredentialStore(file_path=cred_path)
                loaded = store2.load_credentials()
                self.assertIsNotNone(loaded)
                self.assertEqual(loaded["username"], "2023141460001")
                self.assertEqual(loaded["password"], "secret-pass")

    def test_modules_automatically_respect_scu_data_dir_on_fresh_import(self):
        """在独立子进程中设置 SCU_DATA_DIR 导入 crypto_store / auth_security / state，验证模块级路径自动隔离"""
        with tempfile.TemporaryDirectory(prefix="scu_subproc_env_") as tmpdir:
            env = os.environ.copy()
            env["SCU_DATA_DIR"] = tmpdir
            code = (
                "import sys; sys.path.insert(0, r'" + str(SERVER_DIR) + "'); "
                "import crypto_store, auth_security, state, path_utils; "
                "from pathlib import Path; "
                "root = Path(r'" + tmpdir + "').resolve(); "
                "assert crypto_store.CRED_FILE_PATH == root / '.credentials.json'; "
                "assert auth_security.get_auth_secret_path() == root / '.auth_secret'; "
                "assert Path(state.TODOS_FILE).parent == root / 'data'; "
                "assert Path(state.CUSTOM_EXAMS_FILE).parent == root / 'data'; "
                "assert state.cred_store.file_path == root / '.credentials.json'; "
                "assert path_utils.get_base_dir() == Path(r'" + str(SERVER_DIR) + "').resolve(); "
                "print('SUBPROC_ENV_OK')"
            )
            proc = subprocess.run(
                [sys.executable, "-c", code],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")
            self.assertIn("SUBPROC_ENV_OK", proc.stdout)

    def test_get_server_port_validation(self):
        """验证 get_server_port() 对合法端口、未设置、空串、越界值和非数字输入的处理"""
        cases = [
            (None, 48080),
            ("", 48080),
            ("   ", 48080),
            ("48080", 48080),
            ("1", 1),
            ("65535", 65535),
            (" 51234 ", 51234),
            ("0", 48080),
            ("-1", 48080),
            ("65536", 48080),
            ("99999", 48080),
            ("abc", 48080),
            ("48080.5", 48080),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                with patch.dict(os.environ, {}, clear=False):
                    if raw is None:
                        os.environ.pop("SCU_PORT", None)
                    else:
                        os.environ["SCU_PORT"] = raw
                    self.assertEqual(server_app.get_server_port(), expected)

    def test_scu_auth_token_overrides_auth_secret_without_disk_write(self):
        """SCU_AUTH_TOKEN 环境变量应直接覆盖 .auth_secret，且不在磁盘生成 .auth_secret 文件"""
        with tempfile.TemporaryDirectory(prefix="scu_auth_env_") as tmpdir:
            secret_path = Path(tmpdir).resolve() / ".auth_secret"
            orig_cached = auth_security._CACHED_TOKEN
            orig_mtime = auth_security._CACHED_TOKEN_MTIME_NS
            try:
                auth_security._CACHED_TOKEN = None
                auth_security._CACHED_TOKEN_MTIME_NS = None
                with patch.dict(
                    os.environ,
                    {
                        "SCU_DATA_DIR": tmpdir,
                        "SCU_AUTH_TOKEN": "host_injected_master_token_abcdef0123456789",
                    },
                    clear=False,
                ):
                    token1 = auth_security.get_or_create_secret_token()
                    token2 = auth_security.get_secret_token()
                    self.assertEqual(token1, "host_injected_master_token_abcdef0123456789")
                    self.assertEqual(token2, "host_injected_master_token_abcdef0123456789")
                    self.assertTrue(auth_security.verify_token("host_injected_master_token_abcdef0123456789"))
                    self.assertFalse(auth_security.verify_token("wrong_token"))
                    self.assertFalse(secret_path.exists(), ".auth_secret 不应落盘写入")
            finally:
                auth_security._CACHED_TOKEN = orig_cached
                auth_security._CACHED_TOKEN_MTIME_NS = orig_mtime

    def test_update_checker_uses_scu_app_version_when_manifest_missing(self):
        """独立安装包缺少 package.json 时，应通过 SCU_APP_VERSION 读取真实版本而不回退 0.0.0"""
        with tempfile.TemporaryDirectory(prefix="scu_ver_env_") as tmpdir:
            with patch.object(update_checker, "_get_repo_root", return_value=Path(tmpdir)):
                with patch.dict(os.environ, {"SCU_APP_VERSION": "v1.3.0"}, clear=False):
                    meta = update_checker.get_local_plugin_meta()
                    self.assertEqual(meta["version"], "1.3.0")
                    self.assertFalse(update_checker.is_newer_version("1.2.1", meta["version"]))


if __name__ == "__main__":
    unittest.main()

"""
Android 有线/无线 ADB 一键直写系统日历引擎
复用 android-calendar-sync 全部避坑经验：
1. 自动探测环境变量 / 插件内置 tools 目录 / PATH / Android SDK 中的 adb，支持按需一键下载官方 Platform-Tools
2. 统一以 UTF-8 无 BOM 纯 LF (.sh) 脚本经 adb push 至 /data/local/tmp/ 执行，彻底消除 PowerShell/Windows 中文编码错乱
3. 写入前将英文冒号 ':' 替换为中文全角 '：'，杜绝 Android content --bind 静默报错
4. 自动探测本地主日历与 OPPO/realme/一加 ColorOS 私有字段 force_reminder，实现真正响铃强提醒
5. 写入前按 dtstart + title 查重，写入后回查 _id 关联提醒，并支持按插件标签一键清理旧日程
6. 若遇机型 SecurityException 禁止 shell 直写日历，自动无缝降级推送 .ics 并拉起系统日历导入确认页
"""
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

from path_utils import get_data_dir

SYNC_TAG_PREFIX = "[SCU-URP同步"
SYNC_TAG_SCHEDULE = "[SCU-URP同步·课表]"
SYNC_TAG_EXAMS = "[SCU-URP同步·考试]"

PLATFORM_TOOLS_URLS = {
    "win32": "https://dl.google.com/android/repository/platform-tools-latest-windows.zip",
    "darwin": "https://dl.google.com/android/repository/platform-tools-latest-darwin.zip",
    "linux": "https://dl.google.com/android/repository/platform-tools-latest-linux.zip",
}

_RE_SERIAL = re.compile(r"^[A-Za-z0-9._:\-]{2,128}$")
_RE_HOST_PORT = re.compile(r"^[A-Za-z0-9.\-]{1,128}:(\d{1,5})$")
_RE_PAIR_CODE = re.compile(r"^\d{4,8}$")
_RE_CAL_ROW = re.compile(
    r"Row:\s*\d+\s+_id=(\d+),\s*account_name=([^,]*),\s*calendar_displayName=([^,]*),\s*ownerAccount=(.*)$"
)
_RE_SUMMARY = re.compile(r"SCU_SYNC_SUMMARY\|inserted=(\d+)\|skipped=(\d+)\|reminders=(\d+)\|errors=(\d+)")
_RE_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def get_bundled_adb_dir() -> Path:
    """插件本地数据目录下的 platform-tools 安装目录"""
    return Path(get_data_dir()) / "tools" / "platform-tools"


def _adb_binary_name() -> str:
    return "adb.exe" if os.name == "nt" else "adb"


def find_adb_executable() -> Tuple[Optional[str], str]:
    """
    按优先级探测可用 adb 可执行文件，返回 (path, source)：
    env -> bundled_data -> path -> android_sdk
    Windows 下额外校验同目录 AdbWinApi.dll 存在，避免半残目录启动触发 0xC0000135
    """
    exe_name = _adb_binary_name()

    def _is_valid_adb_bin(bin_path: Path) -> bool:
        if not bin_path.is_file():
            return False
        if os.name == "nt":
            try:
                with open(bin_path, "rb") as f:
                    magic = f.read(2)
            except OSError:
                return False
            # 仅对真实 Windows PE 可执行文件校验同目录 AdbWinApi.dll，兼容离线单测假二进制
            if magic == b"MZ":
                return (bin_path.parent / "AdbWinApi.dll").is_file()
        return True

    env_bin = (os.environ.get("SCU_ADB_BIN") or "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin, "env"

    bundled = get_bundled_adb_dir() / exe_name
    if _is_valid_adb_bin(bundled):
        return str(bundled), "bundled_data"

    which_adb = shutil.which("adb")
    if which_adb and Path(which_adb).is_file():
        return which_adb, "path"

    sdk_candidates: List[Path] = []
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA") or ""
        user_profile = os.environ.get("USERPROFILE") or ""
        if local_app_data:
            sdk_candidates.append(Path(local_app_data) / "Android" / "Sdk" / "platform-tools" / exe_name)
        if user_profile:
            sdk_candidates.append(Path(user_profile) / "AppData" / "Local" / "Android" / "Sdk" / "platform-tools" / exe_name)
    elif sys.platform == "darwin":
        sdk_candidates.append(Path.home() / "Library" / "Android" / "sdk" / "platform-tools" / exe_name)
    else:
        sdk_candidates.append(Path.home() / "Android" / "Sdk" / "platform-tools" / exe_name)

    for cand in sdk_candidates:
        if _is_valid_adb_bin(cand):
            return str(cand), "android_sdk"

    return None, "missing"


def _run_adb(adb_path: str, args: List[str], timeout: int = 20) -> subprocess.CompletedProcess:
    """
    安全调用 adb 子进程（shell=False，Windows 隐藏控制台窗口）：
    使用 TemporaryFile 完全替代 subprocess.PIPE，彻底根除 Windows 下
    adb fork-server 孙进程继承管道写端句柄导致 ReadFile/close()/communicate() 永久死锁的内核级缺陷！
    """
    stdout_tmp = tempfile.TemporaryFile(mode="w+b")
    stderr_tmp = tempfile.TemporaryFile(mode="w+b")
    popen_kwargs: Dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": stdout_tmp,
        "stderr": stderr_tmp,
        "close_fds": True,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

    proc: Optional[subprocess.Popen] = None
    try:
        proc = subprocess.Popen([adb_path, *args], **popen_kwargs)
        try:
            rc = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
            raise subprocess.TimeoutExpired(cmd=[adb_path, *args], timeout=timeout) from exc

        stdout_tmp.seek(0)
        stderr_tmp.seek(0)
        stdout_text = stdout_tmp.read().decode("utf-8", errors="replace")
        stderr_text = stderr_tmp.read().decode("utf-8", errors="replace")
        return subprocess.CompletedProcess(
            args=[adb_path, *args],
            returncode=rc if rc is not None else -1,
            stdout=stdout_text,
            stderr=stderr_text,
        )
    finally:
        for tmp_f in (stdout_tmp, stderr_tmp):
            try:
                tmp_f.close()
            except OSError:
                pass


def validate_serial(serial: str) -> str:
    clean = (serial or "").strip()
    if not clean or not _RE_SERIAL.match(clean):
        raise ValueError("无效的 Android 设备序列号")
    return clean


def _validate_host_port(host_port: str, label: str = "连接地址") -> str:
    clean = (host_port or "").strip()
    m = _RE_HOST_PORT.match(clean)
    if not m:
        raise ValueError(f"{label}格式无效，请使用 IP:端口（例如 192.168.1.50:39845）")
    port = int(m.group(1))
    if port < 1 or port > 65535:
        raise ValueError(f"{label}端口必须在 1~65535 之间")
    return clean


def parse_adb_devices_output(stdout: str) -> List[Dict[str, Any]]:
    """解析 `adb devices -l` 输出为结构化设备列表"""
    devices: List[Dict[str, Any]] = []
    for raw_line in (stdout or "").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("List of devices") or line.startswith("*"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        serial, dev_state = parts[0], parts[1]
        attrs: Dict[str, str] = {}
        for token in parts[2:]:
            if ":" in token:
                k, v = token.split(":", 1)
                attrs[k] = v

        model = (attrs.get("model") or "").replace("_", " ").strip()
        device_code = attrs.get("device") or ""
        product = attrs.get("product") or ""
        is_wireless = (":" in serial) or serial.startswith("adb-")

        if dev_state == "device":
            status_label = "已就绪"
        elif dev_state == "unauthorized":
            status_label = "请在手机上点击「允许 USB 调试」"
        elif dev_state == "offline":
            status_label = "设备离线，请重插或重连"
        else:
            status_label = dev_state

        display_name = model or device_code or serial
        if is_wireless and model:
            display_name = f"{model} (无线)"

        devices.append({
            "serial": serial,
            "state": dev_state,
            "ready": dev_state == "device",
            "model": model,
            "device": device_code,
            "product": product,
            "isWireless": is_wireless,
            "statusLabel": status_label,
            "displayName": display_name,
        })
    return devices


def get_adb_status() -> Dict[str, Any]:
    """探测本机 ADB 可用性、版本及已连接 Android 设备列表"""
    adb_path, source = find_adb_executable()
    plat = "win32" if os.name == "nt" else ("darwin" if sys.platform == "darwin" else "linux")
    if not adb_path:
        return {
            "available": False,
            "adbPath": "",
            "source": "missing",
            "version": "",
            "devices": [],
            "platform": plat,
        }

    version_str = ""
    try:
        v_proc = _run_adb(adb_path, ["version"], timeout=6)
        first_line = (v_proc.stdout or "").splitlines()[0].strip() if (v_proc.stdout or "").strip() else ""
        version_str = first_line
    except Exception:
        pass

    devices: List[Dict[str, Any]] = []
    try:
        d_proc = _run_adb(adb_path, ["devices", "-l"], timeout=10)
        if d_proc.returncode == 0:
            devices = parse_adb_devices_output(d_proc.stdout)
    except Exception:
        devices = []

    return {
        "available": True,
        "adbPath": adb_path,
        "source": source,
        "version": version_str,
        "devices": devices,
        "platform": plat,
    }


def _safe_extract_platform_tools_zip(zip_path: Path, tools_root: Path) -> None:
    """防 Zip Slip 安全解压官方 Platform-Tools 压缩包"""
    tools_root_resolved = tools_root.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            member = info.filename
            if not member or member.startswith(("/", "\\")) or ":" in member:
                raise ValueError(f"压缩包包含非法路径条目: {member}")
            norm_parts = Path(member).parts
            if ".." in norm_parts:
                raise ValueError(f"压缩包包含路径穿越条目: {member}")
            dest_path = (tools_root / member).resolve()
            if dest_path != tools_root_resolved and tools_root_resolved not in dest_path.parents:
                raise ValueError(f"压缩包路径越界: {member}")

        zf.extractall(tools_root)


def download_platform_tools(timeout: int = 45) -> Dict[str, Any]:
    """从官方源按需下载并原子解压 Android Platform-Tools 到插件本地数据目录"""
    import time as _time

    plat_key = "win32" if os.name == "nt" else ("darwin" if sys.platform == "darwin" else "linux")
    url = PLATFORM_TOOLS_URLS[plat_key]

    tools_root = Path(get_data_dir()) / "tools"
    tools_root.mkdir(parents=True, exist_ok=True)

    resp = None
    last_err: Optional[Exception] = None
    for trust_env in (False, True):
        sess = None
        try:
            sess = requests.Session()
            sess.trust_env = trust_env
            r = sess.get(url, timeout=(5.0, float(timeout)), stream=True)
            r.raise_for_status()
            resp = r
            break
        except Exception as exc:
            last_err = exc
            if sess is not None:
                try:
                    sess.close()
                except Exception:
                    pass

    if resp is None:
        raise RuntimeError(f"下载官方 ADB 工具失败: {last_err}")

    max_bytes = 64 * 1024 * 1024
    max_wall_sec = max(60.0, float(timeout) * 2.0)
    started_mono = _time.monotonic()
    fd, tmp_zip = tempfile.mkstemp(prefix="scu_platform_tools_", suffix=".zip", dir=str(tools_root))
    os.close(fd)
    tmp_zip_path = Path(tmp_zip)
    tmp_extract_dir = tools_root / f"_extract_tmp_{secrets.token_hex(4)}"
    try:
        downloaded = 0
        with open(tmp_zip_path, "wb") as f:
            for chunk in resp.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                downloaded += len(chunk)
                if downloaded > max_bytes:
                    raise RuntimeError("官方 ADB 压缩包体积超出预期上限，已中止下载")
                if (_time.monotonic() - started_mono) > max_wall_sec:
                    raise RuntimeError("下载官方 ADB 工具总耗时超时，请检查网络或代理")
                f.write(chunk)

        if tmp_extract_dir.exists():
            shutil.rmtree(tmp_extract_dir, ignore_errors=True)
        tmp_extract_dir.mkdir(parents=True, exist_ok=True)
        _safe_extract_platform_tools_zip(tmp_zip_path, tmp_extract_dir)

        staged_dir = tmp_extract_dir / "platform-tools"
        staged_adb = staged_dir / _adb_binary_name()
        if not staged_adb.is_file():
            raise RuntimeError("解压后未找到 adb 可执行文件")

        if os.name != "nt":
            try:
                os.chmod(staged_adb, 0o755)
            except OSError:
                pass

        # 原子目录替换：先将旧目录改名备份，再移入新目录，避免中途失败留下半残目录
        target_dir = get_bundled_adb_dir()
        backup_dir = tools_root / f"platform-tools.bak.{secrets.token_hex(4)}"
        moved_old = False
        try:
            if target_dir.exists():
                os.replace(target_dir, backup_dir)
                moved_old = True
            os.replace(staged_dir, target_dir)
            if moved_old and backup_dir.exists():
                shutil.rmtree(backup_dir, ignore_errors=True)
        except Exception:
            if moved_old and backup_dir.exists() and not target_dir.exists():
                try:
                    os.replace(backup_dir, target_dir)
                except OSError:
                    pass
            raise
    finally:
        try:
            resp.close()
        except Exception:
            pass
        try:
            if tmp_zip_path.exists():
                tmp_zip_path.unlink()
        except OSError:
            pass
        if tmp_extract_dir.exists():
            shutil.rmtree(tmp_extract_dir, ignore_errors=True)

    status = get_adb_status()
    return {
        "success": True,
        "message": "官方 ADB 工具安装成功",
        **status,
    }


def adb_pair_and_connect(
    host_port: str,
    pair_host_port: str = "",
    pair_code: str = "",
) -> Dict[str, Any]:
    """执行 Android 11+ 无线调试配对（可选）与连接"""
    adb_path, _ = find_adb_executable()
    if not adb_path:
        raise RuntimeError("尚未检测到 ADB 工具，请先点击「一键获取 ADB 工具」")

    clean_host_port = _validate_host_port(host_port, "无线调试连接地址")
    clean_pair_hp = (pair_host_port or "").strip()
    clean_pair_code = (pair_code or "").strip()

    pair_msg = ""
    if clean_pair_hp or clean_pair_code:
        if not clean_pair_hp or not clean_pair_code:
            raise ValueError("无线配对需同时填写配对 IP:端口 与 6 位配对码")
        clean_pair_hp = _validate_host_port(clean_pair_hp, "无线配对地址")
        if not _RE_PAIR_CODE.match(clean_pair_code):
            raise ValueError("配对码格式无效，应为 4~8 位数字")

        p_proc = _run_adb(adb_path, ["pair", clean_pair_hp, clean_pair_code], timeout=15)
        p_out = f"{p_proc.stdout}\n{p_proc.stderr}".strip()
        if p_proc.returncode != 0 or ("failed" in p_out.lower() and "successfully paired" not in p_out.lower()):
            raise RuntimeError(f"无线配对失败: {p_out or '请确认配对码与端口未过期'}")
        pair_msg = p_out

    c_proc = _run_adb(adb_path, ["connect", clean_host_port], timeout=12)
    c_out = f"{c_proc.stdout}\n{c_proc.stderr}".strip()
    c_lower = c_out.lower()
    if c_proc.returncode != 0 or ("connected to" not in c_lower and "already connected" not in c_lower):
        raise RuntimeError(f"无线连接失败: {c_out or '请确认手机与电脑在同一局域网且无线调试已开启'}")

    status = get_adb_status()
    return {
        "success": True,
        "connectedTo": clean_host_port,
        "pairMessage": pair_msg,
        "connectMessage": c_out,
        "devices": status["devices"],
    }


def _has_permission_error(output: str) -> bool:
    low = (output or "").lower()
    return ("securityexception" in low) or ("permission denial" in low)


def _pick_default_calendar_id(calendars: List[Dict[str, Any]]) -> int:
    for cal in calendars:
        acc = (cal.get("accountName") or "").lower()
        name = (cal.get("displayName") or "").lower()
        if "local" in acc or "phone" in acc or "local" in name or "my calendar" in name or "我的日历" in name:
            return int(cal["id"])
    for cal in calendars:
        if int(cal["id"]) == 1:
            return 1
    return int(calendars[0]["id"]) if calendars else 1


def inspect_device_calendar(serial: str) -> Dict[str, Any]:
    """探测目标 Android 设备日历账户、写入权限与厂商私有响铃字段"""
    adb_path, _ = find_adb_executable()
    if not adb_path:
        raise RuntimeError("尚未检测到 ADB 工具，请先安装或配置 ADB")

    clean_serial = validate_serial(serial)
    cal_proc = _run_adb(
        adb_path,
        [
            "-s",
            clean_serial,
            "shell",
            "content query --uri content://com.android.calendar/calendars --projection _id:account_name:calendar_displayName:ownerAccount",
        ],
        timeout=12,
    )
    combined = f"{cal_proc.stdout}\n{cal_proc.stderr}".strip()
    if _has_permission_error(combined):
        return {
            "success": True,
            "serial": clean_serial,
            "canDirectWrite": False,
            "recommendedMode": "ics_fallback",
            "calendars": [],
            "defaultCalendarId": 1,
            "supportsForceReminder": False,
            "note": "该机型系统限制了 Shell 权限写入日历，将自动切换为推送 .ics 文件并在手机端拉起系统日历导入。",
        }

    calendars: List[Dict[str, Any]] = []
    for line in (cal_proc.stdout or "").splitlines():
        m = _RE_CAL_ROW.search(line.strip())
        if m:
            calendars.append({
                "id": int(m.group(1)),
                "accountName": m.group(2).strip(),
                "displayName": m.group(3).strip(),
                "ownerAccount": m.group(4).strip(),
            })

    if cal_proc.returncode != 0 or not calendars:
        return {
            "success": True,
            "serial": clean_serial,
            "canDirectWrite": False,
            "recommendedMode": "ics_fallback",
            "calendars": [],
            "defaultCalendarId": 1,
            "supportsForceReminder": False,
            "note": f"未能读取到可写日历账户，建议使用兼容模式推送 .ics 导入（{combined[:80]}）",
        }

    default_cal_id = _pick_default_calendar_id(calendars)

    # 探测厂商私有列 force_reminder（OPPO / realme / 一加 ColorOS 响铃提醒关键字段）
    fr_proc = _run_adb(
        adb_path,
        [
            "-s",
            clean_serial,
            "shell",
            "content query --uri content://com.android.calendar/events --projection _id:force_reminder --where \"_id<5\"",
        ],
        timeout=10,
    )
    fr_out = f"{fr_proc.stdout}\n{fr_proc.stderr}".lower()
    supports_force_reminder = (
        fr_proc.returncode == 0
        and not _has_permission_error(fr_out)
        and "invalid column" not in fr_out
        and "no such column" not in fr_out
        and "sqliteexception" not in fr_out
        and "[error]" not in fr_out
    )

    note = (
        "已检测到 ColorOS 强响铃字段 (force_reminder)，支持直接写入并开启闹钟响铃提醒。"
        if supports_force_reminder
        else "已检测到可写本地日历账户，支持免手动点击直接写入日程与提醒。"
    )

    return {
        "success": True,
        "serial": clean_serial,
        "canDirectWrite": True,
        "recommendedMode": "direct",
        "calendars": calendars,
        "defaultCalendarId": default_cal_id,
        "supportsForceReminder": supports_force_reminder,
        "note": note,
    }


_SCU_EOL_SENTINEL = "<<__SCU_EOL__>>"


def sanitize_content_binding_text(text: str) -> str:
    """
    清洗传入 Android `content --bind <col>:s:<val>` 的文本：
    1. 将英文冒号 ':' 替换为中文全角 '：'（防止 content 命令误拆分导致 [ERROR] Binding not well formed）
    2. 换行替换为 ' | '，消除控制字符与回车
    3. 剥离内部行尾哨兵标记，防止恶意标题伪造行尾截断查重锚定
    """
    if text is None:
        return ""
    s = str(text).replace("\r\n", "\n").replace("\r", "\n")
    s = s.replace("\n", " | ")
    s = s.replace(":", "：")
    s = _RE_CONTROL_CHARS.sub("", s)
    while _SCU_EOL_SENTINEL in s:
        s = s.replace(_SCU_EOL_SENTINEL, "")
    return s.strip()


def _sh_single_quote(s: str) -> str:
    return "'" + str(s).replace("'", "'\"'\"'") + "'"


def build_direct_sync_shell_script(
    events: List[Dict[str, Any]],
    calendar_id: int = 1,
    supports_force_reminder: bool = False,
    enable_force_reminder: bool = True,
) -> str:
    """生成纯 LF 无 BOM 的 Android 端批量防重写入日历 Shell 脚本"""
    cal_id = int(calendar_id)
    use_fr = bool(supports_force_reminder and enable_force_reminder)

    lines: List[str] = [
        "#!/system/bin/sh",
        f"CAL_ID={cal_id}",
        "INSERTED=0",
        "SKIPPED=0",
        "REMINDERS=0",
        "ERRORS=0",
        # 顶部单次批量预查重，省去整学期 250~300 次 Android app_process JVM 冷启动！
        'EXISTING_EVENTS=$(content query --uri content://com.android.calendar/events --projection _id:dtstart:title --where "calendar_id=$CAL_ID AND deleted=0" 2>&1)',
        'case "$EXISTING_EVENTS" in',
        '  *SecurityException*|*"Permission Denial"*) echo "SCU_SYNC_SECURITY_BLOCK"; exit 42;;',
        "esac",
        f"EXISTING_EVENTS_TAGGED=$(printf '%s\\n' \"$EXISTING_EVENTS\" | tr -d '\\r' | sed 's/$/{_SCU_EOL_SENTINEL}/')",
    ]

    for idx, ev in enumerate(events, 1):
        title_clean = sanitize_content_binding_text(ev.get("title") or "未命名日程")
        loc_clean = sanitize_content_binding_text(ev.get("location") or "四川大学")
        tag = SYNC_TAG_EXAMS if ev.get("category") == "exams" else SYNC_TAG_SCHEDULE
        raw_desc = str(ev.get("description") or "").strip()
        tagged_desc = f"{raw_desc}\n{tag}" if tag not in raw_desc else raw_desc
        desc_clean = sanitize_content_binding_text(tagged_desc)

        start_ms = int(ev["startMs"])
        end_ms = int(ev["endMs"])
        alarms = [int(m) for m in (ev.get("alarms") or []) if int(m) > 0]
        has_alarm = 1 if alarms else 0

        q_title = _sh_single_quote(title_clean)
        q_loc = _sh_single_quote(loc_clean)
        q_desc = _sh_single_quote(desc_clean)
        q_tail_sentinel = _sh_single_quote(f"dtstart={start_ms}, title={title_clean}{_SCU_EOL_SENTINEL}")

        lines.extend((
            f"# Event {idx}",
            f"if printf '%s\\n' \"$EXISTING_EVENTS_TAGGED\" | grep -F -q -- {q_tail_sentinel} 2>/dev/null; then",
            "  SKIPPED=$((SKIPPED+1))",
            "else",
        ))

        insert_cmd = (
            "  INS_OUT=$(content insert --uri content://com.android.calendar/events "
            f'--bind calendar_id:i:"$CAL_ID" '
            f"--bind title:s:{q_title} "
            f"--bind eventLocation:s:{q_loc} "
            f"--bind description:s:{q_desc} "
            f"--bind dtstart:l:{start_ms} "
            f"--bind dtend:l:{end_ms} "
            "--bind eventTimezone:s:Asia/Shanghai "
            "--bind allDay:i:0 "
            "--bind availability:i:0 "
            f"--bind hasAlarm:i:{has_alarm} "
            "--bind eventStatus:i:1 "
        )
        if use_fr:
            insert_cmd += "--bind force_reminder:i:1 "
        insert_cmd += "2>&1)"

        lines.extend((
            insert_cmd,
            '  case "$INS_OUT" in',
            '    *SecurityException*|*"Permission Denial"*) echo "SCU_SYNC_SECURITY_BLOCK"; exit 42;;',
            '    *"[ERROR]"*|*Exception*) ERRORS=$((ERRORS+1));;',
            "    *)",
            "      INSERTED=$((INSERTED+1))",
        ))

        if alarms:
            lines.extend((
                f'      ID_OUT=$(content query --uri content://com.android.calendar/events --projection _id --where "calendar_id=$CAL_ID AND dtstart={start_ms} AND deleted=0" 2>&1)',
                "      EID=$(printf '%s\\n' \"$ID_OUT\" | sed -n 's/.*_id=\\([0-9][0-9]*\\).*/\\1/p' | sort -n | tail -n 1)",
                '      if [ -n "$EID" ]; then',
            ))
            for m in alarms:
                lines.extend((
                    f'        R_OUT=$(content insert --uri content://com.android.calendar/reminders --bind event_id:i:"$EID" --bind method:i:1 --bind minutes:i:{m} 2>&1)',
                    '        case "$R_OUT" in',
                    '          *"[ERROR]"*|*Exception*) ERRORS=$((ERRORS+1));;',
                    "          *) REMINDERS=$((REMINDERS+1));;",
                    "        esac",
                ))
            lines.append("      fi")

        lines.extend((
            "      ;;",
            "  esac",
            "fi",
        ))

    lines.append('echo "SCU_SYNC_SUMMARY|inserted=$INSERTED|skipped=$SKIPPED|reminders=$REMINDERS|errors=$ERRORS"')
    return "\n".join(lines) + "\n"


def push_ics_fallback(
    adb_path: str,
    serial: str,
    ics_text: str,
    filename: str = "scu_calendar.ics",
    fallback_triggered: bool = False,
) -> Dict[str, Any]:
    """兼容兜底模式：推送 .ics 文件到手机 /sdcard/Download 并尝试拉起系统日历导入确认页"""
    clean_serial = validate_serial(serial)
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", (filename or "scu_calendar.ics").strip())
    if not safe_name.endswith(".ics"):
        safe_name += ".ics"
    remote_path = f"/sdcard/Download/{safe_name}"

    fd, local_path = tempfile.mkstemp(prefix="scu_ics_push_", suffix=".ics")
    os.close(fd)
    local_file = Path(local_path)
    try:
        local_file.write_text(ics_text or "", encoding="utf-8", newline="\r\n")
        push_proc = _run_adb(adb_path, ["-s", clean_serial, "push", str(local_file), remote_path], timeout=25)
        push_out = f"{push_proc.stdout}\n{push_proc.stderr}".strip()
        if push_proc.returncode != 0:
            raise RuntimeError(f"推送日历文件到手机失败: {push_out}")
    finally:
        try:
            if local_file.exists():
                local_file.unlink()
        except OSError:
            pass

    # 广播媒体库更新并尝试唤起日历导入页
    _run_adb(
        adb_path,
        [
            "-s",
            clean_serial,
            "shell",
            f"am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://{remote_path}",
        ],
        timeout=8,
    )
    intent_proc = _run_adb(
        adb_path,
        [
            "-s",
            clean_serial,
            "shell",
            f"am start -a android.intent.action.VIEW -t text/calendar -d file://{remote_path}",
        ],
        timeout=10,
    )
    intent_out = f"{intent_proc.stdout}\n{intent_proc.stderr}".strip()
    opened_intent = (
        intent_proc.returncode == 0
        and "error" not in intent_out.lower()
        and "exception" not in intent_out.lower()
    )

    msg = (
        f"已推送日历文件至手机 {remote_path} 并尝试拉起系统日历，请在手机上点击「导入」。"
        if opened_intent
        else f"已推送日历文件至手机 {remote_path}，请在手机「文件管理 -> Download」中点击 {safe_name} 选择日历导入。"
    )
    return {
        "success": True,
        "mode": "ics_fallback",
        "fallbackTriggered": fallback_triggered,
        "remotePath": remote_path,
        "openedIntent": opened_intent,
        "message": msg,
    }


def sync_events_to_android(
    serial: str,
    events: List[Dict[str, Any]],
    ics_text: str,
    filename: str = "scu_calendar.ics",
    calendar_id: Optional[int] = None,
    force_reminder: bool = True,
    prefer_fallback: bool = False,
) -> Dict[str, Any]:
    """双轨智能同步入口：优先 ADB 直写 Calendar Provider，受限时自动无缝降级 .ics 推送"""
    if not events:
        raise ValueError("当前没有可同步的有效日程事件")

    adb_path, _ = find_adb_executable()
    if not adb_path:
        raise RuntimeError("尚未检测到 ADB 工具，请先一键下载或配置 ADB")

    clean_serial = validate_serial(serial)
    info = inspect_device_calendar(clean_serial)
    if prefer_fallback or not info["canDirectWrite"]:
        res = push_ics_fallback(
            adb_path=adb_path,
            serial=clean_serial,
            ics_text=ics_text,
            filename=filename,
            fallback_triggered=not prefer_fallback,
        )
        res["totalEvents"] = len(events)
        return res

    target_cal_id = int(calendar_id or info["defaultCalendarId"] or 1)
    supports_fr = bool(info["supportsForceReminder"])
    script_text = build_direct_sync_shell_script(
        events=events,
        calendar_id=target_cal_id,
        supports_force_reminder=supports_fr,
        enable_force_reminder=force_reminder,
    )

    remote_sh = f"/data/local/tmp/scu_cal_sync_{secrets.token_hex(6)}.sh"
    fd, local_sh = tempfile.mkstemp(prefix="scu_cal_sync_", suffix=".sh")
    os.close(fd)
    local_sh_path = Path(local_sh)

    try:
        # 严格使用 UTF-8 无 BOM + 纯 LF
        with open(local_sh_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(script_text)

        push_proc = _run_adb(adb_path, ["-s", clean_serial, "push", str(local_sh_path), remote_sh], timeout=20)
        if push_proc.returncode != 0:
            raise RuntimeError(f"上传同步脚本失败: {push_proc.stderr or push_proc.stdout}")

        exec_timeout = max(90, min(300, 30 + len(events)))
        exec_proc = _run_adb(adb_path, ["-s", clean_serial, "shell", f"sh {remote_sh}"], timeout=exec_timeout)
        combined = f"{exec_proc.stdout}\n{exec_proc.stderr}".strip()
    finally:
        try:
            if local_sh_path.exists():
                local_sh_path.unlink()
        except OSError:
            pass
        try:
            _run_adb(adb_path, ["-s", clean_serial, "shell", f"rm -f {remote_sh}"], timeout=6)
        except Exception:
            pass

    if "SCU_SYNC_SECURITY_BLOCK" in combined or _has_permission_error(combined) or exec_proc.returncode == 42:
        res = push_ics_fallback(
            adb_path=adb_path,
            serial=clean_serial,
            ics_text=ics_text,
            filename=filename,
            fallback_triggered=True,
        )
        res["totalEvents"] = len(events)
        return res

    m_sum = _RE_SUMMARY.search(combined)
    if not m_sum:
        raise RuntimeError(f"同步脚本执行异常: {combined[-300:] or '无返回输出'}")

    inserted = int(m_sum.group(1))
    skipped = int(m_sum.group(2))
    reminders = int(m_sum.group(3))
    errors = int(m_sum.group(4))

    used_fr = bool(supports_fr and force_reminder)
    msg = f"直写完成：新增 {inserted} 条日程"
    if skipped > 0:
        msg += f"、跳过重复 {skipped} 条"
    if reminders > 0:
        msg += f"、写入 {reminders} 条{'强响铃' if used_fr else ''}提醒"
    if errors > 0:
        msg += f"（{errors} 条写入异常）"

    return {
        "success": True,
        "mode": "direct",
        "fallbackTriggered": False,
        "calendarId": target_cal_id,
        "totalEvents": len(events),
        "insertedCount": inserted,
        "skippedCount": skipped,
        "remindersCount": reminders,
        "errorCount": errors,
        "usedForceReminder": used_fr,
        "message": msg,
    }


def cleanup_synced_events(serial: str, scope: str = "all") -> Dict[str, Any]:
    """按 [SCU-URP同步] 标签精准清理本插件写入的日程，绝不误删用户个人日程"""
    adb_path, _ = find_adb_executable()
    if not adb_path:
        raise RuntimeError("尚未检测到 ADB 工具")

    clean_serial = validate_serial(serial)
    clean_scope = (scope or "all").strip().lower()
    if clean_scope == "schedule":
        target_tag = SYNC_TAG_SCHEDULE
    elif clean_scope == "exams":
        target_tag = SYNC_TAG_EXAMS
    else:
        clean_scope = "all"
        target_tag = SYNC_TAG_PREFIX

    q_proc = _run_adb(
        adb_path,
        [
            "-s",
            clean_serial,
            "shell",
            'content query --uri content://com.android.calendar/events --projection _id:description --where "deleted=0"',
        ],
        timeout=20,
    )
    out = f"{q_proc.stdout}\n{q_proc.stderr}".strip()
    if _has_permission_error(out):
        raise RuntimeError("该机型限制了 Shell 读取/删除日历，请在手机系统日历中删除对应日程")

    matched_ids: List[int] = []
    # 按 Row: <n> 分段，避免 description 中残留空格/逗号干扰
    rows = re.split(r"(?=Row:\s*\d+\s+)", q_proc.stdout or "")
    for row in rows:
        m_id = re.search(r"\b_id=(\d+)", row)
        if not m_id:
            continue
        if target_tag in row:
            matched_ids.append(int(m_id.group(1)))

    if not matched_ids:
        return {
            "success": True,
            "scope": clean_scope,
            "deletedCount": 0,
            "message": "手机中未找到由本插件同步的对应旧日程",
        }

    del_lines = ["#!/system/bin/sh", "DELETED=0", "ERRORS=0"]
    for eid in matched_ids:
        del_lines.extend((
            f'DEL_OUT=$(content delete --uri content://com.android.calendar/events --where "_id={eid}" 2>&1)',
            'case "$DEL_OUT" in',
            '  *Error*|*Exception*|*Denial*) ERRORS=$((ERRORS+1));;',
            '  *) DELETED=$((DELETED+1));;',
            'esac',
        ))
    del_lines.append('echo "SCU_DEL_SUMMARY|$DELETED|$ERRORS"')

    remote_sh = f"/data/local/tmp/scu_cal_del_{secrets.token_hex(6)}.sh"
    fd, local_sh = tempfile.mkstemp(prefix="scu_cal_del_", suffix=".sh")
    os.close(fd)
    local_sh_path = Path(local_sh)
    try:
        with open(local_sh_path, "w", encoding="utf-8", newline="\n") as f:
            f.write("\n".join(del_lines) + "\n")
        push_proc = _run_adb(adb_path, ["-s", clean_serial, "push", str(local_sh_path), remote_sh], timeout=15)
        if push_proc.returncode != 0:
            raise RuntimeError(f"推送清理脚本到手机失败: {(push_proc.stderr or push_proc.stdout or '').strip()}")
        del_proc = _run_adb(adb_path, ["-s", clean_serial, "shell", f"sh {remote_sh}"], timeout=45)
        del_out = del_proc.stdout or ""
    finally:
        try:
            if local_sh_path.exists():
                local_sh_path.unlink()
        except OSError:
            pass
        try:
            _run_adb(adb_path, ["-s", clean_serial, "shell", f"rm -f {remote_sh}"], timeout=6)
        except Exception:
            pass

    m_del = re.search(r"SCU_DEL_SUMMARY\|(\d+)(?:\|(\d+))?", del_out)
    if not m_del:
        raise RuntimeError(f"手机端清理脚本未返回结果摘要: {(del_proc.stderr or del_out).strip()[:200]}")
    deleted_cnt = int(m_del.group(1))
    error_cnt = int(m_del.group(2) or 0)
    return {
        "success": error_cnt == 0 or deleted_cnt > 0,
        "scope": clean_scope,
        "deletedCount": deleted_cnt,
        "errorCount": error_cnt,
        "message": (
            f"已从手机日历清理 {deleted_cnt} 条本插件同步的旧日程"
            + (f"（{error_cnt} 条删除受限）" if error_cnt > 0 else "")
        ),
    }

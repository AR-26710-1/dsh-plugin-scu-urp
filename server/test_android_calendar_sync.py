"""
Android 有线/无线 ADB 日历一键直写全量单元测试
（全量 mock subprocess.run 与网络下载，绝不向任何真实连接手机写入或删除日程）
"""
import datetime
import io
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import android_calendar_sync as acs
import state
from app import app
from auth_security import get_secret_token
from calendar_exporter import collect_exam_events, collect_schedule_events
from crypto_store import CredentialStore


def _cp(stdout: str = "", stderr: str = "", returncode: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=["adb"], returncode=returncode, stdout=stdout, stderr=stderr)


class TestCalendarEventCollectors(unittest.TestCase):
    def test_collect_schedule_and_exam_events_shanghai_ms(self):
        schedule_data = {
            "courses": [
                {
                    "name": "量子力学",
                    "teacher": "张教授",
                    "property": "必修",
                    "credit": 4.0,
                    "schedules": [
                        {
                            "day": 1,
                            "startSession": 1,
                            "continuingSessions": 2,
                            "campus": "江安",
                            "building": "一教A座",
                            "classroom": "A101",
                            "weeks": [1],
                            "weekDescription": "1周",
                        }
                    ],
                }
            ]
        }
        sched_events = collect_schedule_events(schedule_data, start_monday_str="2026-08-31", alarm_minutes=15)
        self.assertEqual(len(sched_events), 1)
        ev = sched_events[0]
        self.assertEqual(ev["title"], "量子力学")
        self.assertEqual(ev["location"], "江安 一教A座 A101")
        self.assertEqual(ev["alarms"], [15])
        self.assertEqual(ev["category"], "schedule")
        # 2026-08-31 08:15 +08:00
        tz8 = datetime.timezone(datetime.timedelta(hours=8))
        expected_start = int(datetime.datetime(2026, 8, 31, 8, 15, tzinfo=tz8).timestamp() * 1000)
        expected_end = int(datetime.datetime(2026, 8, 31, 9, 55, tzinfo=tz8).timestamp() * 1000)
        self.assertEqual(ev["startMs"], expected_start)
        self.assertEqual(ev["endMs"], expected_end)

        exams = [
            {
                "courseName": "光学（强基班）",
                "examTime": "19周 2027-01-08 星期五 16:30-18:30",
                "location": "江安 一教B座 B105",
                "seatNumber": "17",
            },
            {
                "courseName": "未排时间实验",
                "examTime": "时间待定",
                "location": "",
                "seatNumber": "",
            },
        ]
        exam_events, skipped = collect_exam_events(
            exams,
            alarm_minutes_list=[1440, 60],
            include_past=False,
            now_dt=datetime.datetime(2026, 12, 14, 18, 0),
        )
        self.assertEqual(skipped, 1)
        self.assertEqual(len(exam_events), 1)
        ex_ev = exam_events[0]
        self.assertEqual(ex_ev["title"], "【考试】光学（强基班）（座号 17）")
        self.assertEqual(ex_ev["alarms"], [1440, 60])
        self.assertEqual(ex_ev["category"], "exams")


class TestAndroidCalendarSyncEngine(unittest.TestCase):
    def test_sanitize_text_and_parse_devices(self):
        cleaned = acs.sanitize_content_binding_text("时间: 14:30\n地点: 一教'A101'\r")
        self.assertNotIn(":", cleaned)
        self.assertNotIn("\n", cleaned)
        self.assertNotIn("\r", cleaned)
        self.assertIn("时间： 14：30 | 地点： 一教'A101'", cleaned)

        devices_out = (
            "List of devices attached\n"
            "emulator-5554          device product:sdk model:Pixel_8 device:emu\n"
            "192.168.1.50:39845     device product:RMX model:RMX3800 device:RE5C\n"
            "ABC12345               unauthorized usb:1-2\n"
            "DEF67890               offline\n"
        )
        devs = acs.parse_adb_devices_output(devices_out)
        self.assertEqual(len(devs), 4)
        self.assertTrue(devs[0]["ready"])
        self.assertFalse(devs[0]["isWireless"])
        self.assertTrue(devs[1]["isWireless"])
        self.assertIn("(无线)", devs[1]["displayName"])
        self.assertFalse(devs[2]["ready"])
        self.assertIn("允许 USB 调试", devs[2]["statusLabel"])
        self.assertEqual(devs[3]["state"], "offline")

    def test_inspect_device_calendar_coloros_and_security_exception(self):
        def fake_run(adb_path, args, timeout=20):
            cmd = " ".join(args)
            if "content://com.android.calendar/calendars" in cmd:
                return _cp(
                    "Row: 0 _id=2, account_name=user@gmail.com, calendar_displayName=Gmail, ownerAccount=user@gmail.com\n"
                    "Row: 1 _id=1, account_name=local account, calendar_displayName=My calendar, ownerAccount=local\n"
                )
            if "force_reminder" in cmd:
                return _cp("Row: 0 _id=10, force_reminder=1\n")
            raise AssertionError(f"Unexpected cmd: {cmd}")

        with patch.object(acs, "find_adb_executable", return_value=("adb.exe", "path")), \
             patch.object(acs, "_run_adb", side_effect=fake_run):
            info = acs.inspect_device_calendar("RMX3800_DEV")

        self.assertTrue(info["canDirectWrite"])
        self.assertEqual(info["defaultCalendarId"], 1)
        self.assertTrue(info["supportsForceReminder"])

        # SecurityException 场景
        with patch.object(acs, "find_adb_executable", return_value=("adb.exe", "path")), \
             patch.object(acs, "_run_adb", return_value=_cp("", "java.lang.SecurityException: Permission Denial", 1)):
            blocked = acs.inspect_device_calendar("HUAWEI_DEV")
        self.assertFalse(blocked["canDirectWrite"])
        self.assertEqual(blocked["recommendedMode"], "ics_fallback")

    def test_build_script_and_sync_direct_and_fallback(self):
        events = [
            {
                "title": "时间序列分析: 导论",
                "location": "江安 一教A座 A102",
                "description": "考试时间: 14:30\n请准时到场",
                "startMs": 1799397000000,
                "endMs": 1799404200000,
                "alarms": [1440, 60],
                "category": "exams",
            }
        ]
        script = acs.build_direct_sync_shell_script(
            events,
            calendar_id=1,
            supports_force_reminder=True,
            enable_force_reminder=True,
        )
        self.assertNotIn("\r\n", script)
        self.assertIn("--bind force_reminder:i:1", script)
        self.assertIn("时间序列分析： 导论", script)
        self.assertIn(acs.SYNC_TAG_EXAMS, script)
        self.assertIn("--bind minutes:i:1440", script)
        self.assertIn("--bind minutes:i:60", script)

        # 测试直写模式全流程（捕获写入的本地脚本字节验证无 BOM 与纯 LF）
        captured_script_bytes = []

        def fake_direct_adb(adb_path, args, timeout=20):
            if args[2] == "shell" and "calendars" in args[3]:
                return _cp("Row: 0 _id=1, account_name=local, calendar_displayName=local, ownerAccount=local\n")
            if args[2] == "shell" and "force_reminder" in args[3]:
                return _cp("Row: 0 _id=1, force_reminder=0\n")
            if args[2] == "push":
                captured_script_bytes.append(Path(args[3]).read_bytes())
                return _cp("1 file pushed")
            if args[2] == "shell" and args[3].startswith("sh "):
                return _cp("SCU_SYNC_SUMMARY|inserted=1|skipped=0|reminders=2|errors=0\n")
            if args[2] == "shell" and args[3].startswith("rm -f"):
                return _cp("")
            raise AssertionError(f"Unexpected adb args: {args}")

        with patch.object(acs, "find_adb_executable", return_value=("adb.exe", "path")), \
             patch.object(acs, "_run_adb", side_effect=fake_direct_adb):
            res = acs.sync_events_to_android(
                serial="DEV01",
                events=events,
                ics_text="BEGIN:VCALENDAR\r\nEND:VCALENDAR",
                filename="scu_exams.ics",
                force_reminder=True,
            )

        self.assertTrue(res["success"])
        self.assertEqual(res["mode"], "direct")
        self.assertEqual(res["insertedCount"], 1)
        self.assertEqual(res["remindersCount"], 2)
        self.assertTrue(res["usedForceReminder"])
        self.assertFalse(captured_script_bytes[0].startswith(b"\xef\xbb\xbf"))
        self.assertNotIn(b"\r\n", captured_script_bytes[0])

        # 测试运行期触发 SCU_SYNC_SECURITY_BLOCK 时自动无缝降级为 .ics 推送
        def fake_blocked_adb(adb_path, args, timeout=20):
            if args[2] == "shell" and "calendars" in args[3]:
                return _cp("Row: 0 _id=1, account_name=local, calendar_displayName=local, ownerAccount=local\n")
            if args[2] == "shell" and "force_reminder" in args[3]:
                return _cp("Invalid column force_reminder", "", 1)
            if args[2] == "push" and str(args[4]).endswith(".sh"):
                return _cp("1 file pushed")
            if args[2] == "shell" and args[3].startswith("sh "):
                return _cp("SCU_SYNC_SECURITY_BLOCK\n", "", 42)
            if args[2] == "push" and str(args[4]).startswith("/sdcard/Download/"):
                return _cp("1 file pushed")
            if args[2] == "shell" and ("MEDIA_SCANNER" in args[3] or "am start" in args[3] or args[3].startswith("rm -f")):
                return _cp("Starting: Intent")
            raise AssertionError(f"Unexpected adb args: {args}")

        with patch.object(acs, "find_adb_executable", return_value=("adb.exe", "path")), \
             patch.object(acs, "_run_adb", side_effect=fake_blocked_adb):
            fb_res = acs.sync_events_to_android(
                serial="DEV02",
                events=events,
                ics_text="BEGIN:VCALENDAR\r\nEND:VCALENDAR",
                filename="scu_exams.ics",
            )

        self.assertTrue(fb_res["success"])
        self.assertEqual(fb_res["mode"], "ics_fallback")
        self.assertTrue(fb_res["fallbackTriggered"])
        self.assertEqual(fb_res["remotePath"], "/sdcard/Download/scu_exams.ics")
        self.assertTrue(fb_res["openedIntent"])

    def test_cleanup_only_deletes_tagged_events(self):
        query_out = (
            f"Row: 0 _id=101, description=个人私事安排\n"
            f"Row: 1 _id=102, description=课程名称：量子力学 | {acs.SYNC_TAG_SCHEDULE}\n"
            f"Row: 2 _id=103, description=考试科目：光学 | {acs.SYNC_TAG_EXAMS}\n"
        )
        pushed_del_scripts = []

        def fake_adb(adb_path, args, timeout=20):
            if args[2] == "shell" and "content query" in args[3]:
                return _cp(query_out)
            if args[2] == "push":
                pushed_del_scripts.append(Path(args[3]).read_text(encoding="utf-8"))
                return _cp("1 file pushed")
            if args[2] == "shell" and args[3].startswith("sh "):
                return _cp("SCU_DEL_SUMMARY|1\n")
            if args[2] == "shell" and args[3].startswith("rm -f"):
                return _cp("")
            raise AssertionError(f"Unexpected args: {args}")

        with patch.object(acs, "find_adb_executable", return_value=("adb.exe", "path")), \
             patch.object(acs, "_run_adb", side_effect=fake_adb):
            res = acs.cleanup_synced_events("DEV01", scope="exams")

        self.assertEqual(res["deletedCount"], 1)
        script_body = pushed_del_scripts[0]
        self.assertIn("_id=103", script_body)
        self.assertNotIn("_id=101", script_body)
        self.assertNotIn("_id=102", script_body)

    def test_download_platform_tools_zip_slip_guard_and_install(self):
        with tempfile.TemporaryDirectory(prefix="scu_adb_dl_") as tmp:
            tmp_path = Path(tmp)

            # 1. Zip Slip 防御校验
            bad_zip = tmp_path / "bad.zip"
            with zipfile.ZipFile(bad_zip, "w") as zf:
                zf.writestr("../../evil.txt", "pwned")
            with self.assertRaises(ValueError):
                acs._safe_extract_platform_tools_zip(bad_zip, tmp_path / "tools")

            # 2. 合法压缩包解压与安装校验
            buf = io.BytesIO()
            exe_name = acs._adb_binary_name()
            with zipfile.ZipFile(buf, "w") as zf:
                zf.writestr(f"platform-tools/{exe_name}", "fake-adb-binary")
            zip_bytes = buf.getvalue()

            class _FakeStreamResp:
                def raise_for_status(self):
                    return None

                def iter_content(self, chunk_size=65536):
                    yield zip_bytes

            with patch.object(acs, "get_data_dir", return_value=str(tmp_path)), \
                 patch.dict(os.environ, {"SCU_ADB_BIN": ""}, clear=False), \
                 patch("requests.Session.get", return_value=_FakeStreamResp()), \
                 patch("shutil.which", return_value=None), \
                 patch.object(acs, "_run_adb", side_effect=[
                     _cp("Android Debug Bridge version 1.0.41"),
                     _cp("List of devices attached\n"),
                 ]):
                install_res = acs.download_platform_tools()

            self.assertTrue(install_res["success"])
            self.assertTrue(install_res["available"])
            self.assertEqual(install_res["source"], "bundled_data")
            self.assertTrue((tmp_path / "tools" / "platform-tools" / exe_name).is_file())


class TestAdbCalendarRoutes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="scu_adb_route_test_")
        cls._orig_cred_store = state.cred_store
        cls._orig_custom_exams_file = state.CUSTOM_EXAMS_FILE
        tmp_root = Path(cls._tmpdir.name)
        state.CUSTOM_EXAMS_FILE = str(tmp_root / "custom_exams.json")
        cls.test_cred_store = CredentialStore(
            file_path=tmp_root / ".credentials.json",
            master_key_path=tmp_root / ".cred_master.secret",
        )
        state.set_cred_store(cls.test_cred_store)
        cls.api = TestClient(app)
        cls.headers = {"X-Auth-Token": get_secret_token()}

    @classmethod
    def tearDownClass(cls):
        state.api_cache.invalidate()
        state.CUSTOM_EXAMS_FILE = cls._orig_custom_exams_file
        state.set_cred_store(cls._orig_cred_store)
        cls._tmpdir.cleanup()

    def setUp(self):
        state.api_cache.invalidate()
        state.save_custom_exams([])
        state.client.is_logged_in = True

    def test_adb_routes_integration(self):
        sample_schedule = {
            "semesterId": "2026-2027-1",
            "firstMondayDate": "2026-08-31",
            "courses": [
                {
                    "name": "原子物理",
                    "teacher": "王教授",
                    "property": "必修",
                    "credit": 3.0,
                    "schedules": [
                        {
                            "day": 2,
                            "startSession": 3,
                            "continuingSessions": 2,
                            "campus": "江安",
                            "building": "一教B座",
                            "classroom": "B105",
                            "weeks": [1],
                            "weekDescription": "1周",
                        }
                    ],
                }
            ],
        }

        with patch("routers.academic.get_adb_status", return_value={
            "available": True,
            "adbPath": "adb.exe",
            "source": "android_sdk",
            "version": "1.0.41",
            "devices": [{"serial": "DEV01", "state": "device", "ready": True, "displayName": "Pixel 8"}],
            "platform": "win32",
        }), patch("routers.academic.inspect_device_calendar", return_value={
            "success": True,
            "serial": "DEV01",
            "canDirectWrite": True,
            "recommendedMode": "direct",
            "calendars": [{"id": 1, "accountName": "local", "displayName": "My calendar", "ownerAccount": "local"}],
            "defaultCalendarId": 1,
            "supportsForceReminder": True,
            "note": "ok",
        }), patch("routers.academic.sync_events_to_android", return_value={
            "success": True,
            "mode": "direct",
            "insertedCount": 1,
            "skippedCount": 0,
            "remindersCount": 1,
            "message": "直写完成：新增 1 条日程",
        }) as mock_sync, patch("routers.academic.cleanup_synced_events", return_value={
            "success": True,
            "scope": "schedule",
            "deletedCount": 1,
            "message": "已清理 1 条",
        }), patch.object(state, "ensure_authenticated", return_value=True), \
             patch.object(state.client, "get_schedule", return_value=sample_schedule):

            r_st = self.api.get("/api/calendar/adb/status", headers=self.headers)
            self.assertEqual(r_st.status_code, 200)
            self.assertTrue(r_st.json()["available"])

            r_ins = self.api.get("/api/calendar/adb/inspect?serial=DEV01", headers=self.headers)
            self.assertEqual(r_ins.status_code, 200)
            self.assertTrue(r_ins.json()["supportsForceReminder"])

            r_sync = self.api.post(
                "/api/calendar/adb/sync",
                json={"serial": "DEV01", "kind": "schedule", "startDate": "2026-08-31", "alarmMinutes": 15},
                headers=self.headers,
            )
            self.assertEqual(r_sync.status_code, 200)
            self.assertEqual(r_sync.json()["insertedCount"], 1)
            self.assertEqual(len(mock_sync.call_args.kwargs["events"]), 1)

            r_cln = self.api.post(
                "/api/calendar/adb/cleanup",
                json={"serial": "DEV01", "scope": "schedule"},
                headers=self.headers,
            )
            self.assertEqual(r_cln.status_code, 200)
            self.assertEqual(r_cln.json()["deletedCount"], 1)


if __name__ == "__main__":
    unittest.main()

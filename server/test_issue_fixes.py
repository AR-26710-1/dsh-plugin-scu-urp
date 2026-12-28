"""
GitHub Issue #2 & #3 专项自动化回归测试：
1. Issue #3-1: 挂科重修 / 刷分成绩按课程去重，绝不重复计算总学分与拉低 GPA
2. Issue #3-2: 培养方案待修同步（课程号匹配、体育编号/无编号映射、五史多选一、限选组达标、真实学分解析、主方案优先）
3. Issue #2-1/2/3: spawn_daemon.py 无黑框 + Job Object breakaway 降级 + 端口防重入；index.js 主密钥持久化与热重载一致
4. Issue #2-4: 微信扫码公网代理自动回退恢复
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import requests

SERVER_DIR = Path(__file__).resolve().parent
REPO_ROOT = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import spawn_daemon
from auth_hub import SCUUnifiedAuthHub
from urp_client import SCUUrpClient


class _DummyResp:
    def __init__(self, json_data=None, text="", content=b"", status_code=200, headers=None, url=""):
        self._json = json_data
        self.text = text or (json.dumps(json_data, ensure_ascii=False) if json_data is not None else "")
        self.content = content or self.text.encode("utf-8")
        self.status_code = status_code
        self.headers = headers or {"Content-Type": "application/json"}
        self.url = url

    def json(self):
        return self._json

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class TestIssueFixes(unittest.TestCase):
    # ================== Issue #3-1: 挂科重修 GPA 去重 ==================
    def test_01_grades_dedup_retake_and_failed_course(self):
        urp = SCUUrpClient(username="2024141460001")
        raw_scores_payload = {
            "list": {
                "records": [
                    # 1) 高等数学(I)-1：大一上挂科 (45分 -> 0.0)，大二上重修通过 (85分 -> 3.7)
                    {
                        "KCM": "高等数学(I)-1",
                        "KCH": "201001050",
                        "KXH": "01",
                        "XF": "5.0",
                        "KCCJ": "45",
                        "DJM": "F",
                        "ZXJXJHM": "2024-2025-1-1",
                        "KCSXMC": "必修",
                        "WTGYYSM": "期末不及格",
                    },
                    {
                        "KCM": "高等数学(I)-1",
                        "KCH": "201001050",
                        "KXH": "08",
                        "XF": "5.0",
                        "KCCJ": "85",
                        "DJM": "",
                        "ZXJXJHM": "2025-2026-1-1",
                        "KCSXMC": "必修",
                        "WTGYYSM": "",
                    },
                    # 2) 大学英语：刷分重修 (72分 -> 2.3, 92分 -> 4.0)
                    {
                        "KCM": "大学英语",
                        "KCH": "101001020",
                        "KXH": "01",
                        "XF": "2.0",
                        "KCCJ": "72",
                        "DJM": "",
                        "ZXJXJHM": "2024-2025-1-1",
                        "KCSXMC": "必修",
                    },
                    {
                        "KCM": "大学英语",
                        "KCH": "101001020",
                        "KXH": "02",
                        "XF": "2.0",
                        "KCCJ": "92",
                        "DJM": "",
                        "ZXJXJHM": "2025-2026-1-1",
                        "KCSXMC": "必修",
                    },
                    # 3) 一门尚未重修的挂科选修课 (50分 -> 0.0)
                    {
                        "KCM": "量子计算导论",
                        "KCH": "302009010",
                        "KXH": "01",
                        "XF": "3.0",
                        "KCCJ": "50",
                        "DJM": "",
                        "ZXJXJHM": "2025-2026-1-1",
                        "KCSXMC": "选修",
                    },
                ]
            }
        }

        def fake_req(method, path, **kwargs):
            if "allTermScores/index" in path:
                return _DummyResp(text="/student/integratedQuery/scoreQuery/tok123/allTermScores/data")
            if "/allTermScores/data" in path:
                return _DummyResp(json_data=raw_scores_payload)
            raise AssertionError(f"Unexpected path: {path}")

        with mock.patch.object(urp, "request", side_effect=fake_req):
            res = urp.get_grades()

        # 有效课程 3 门（5.0 + 2.0 + 3.0 = 10.0 学分），而非 5 门 17.0 学分
        self.assertEqual(res["totalCourses"], 3)
        self.assertEqual(res["rawRecordCount"], 5)
        self.assertEqual(res["totalCredit"], 10.0)
        # (3.7*5 + 4.0*2 + 0*3) / 10 = 26.5 / 10 = 2.65
        self.assertEqual(res["overallGpa"], 2.65)
        # 必修仅高数(85, 5学分) + 英语(92, 2学分): (3.7*5 + 4.0*2) / 7 = 3.79
        self.assertEqual(res["requiredCourses"], 2)
        self.assertEqual(res["requiredCredit"], 7.0)
        self.assertEqual(res["requiredGpa"], 3.79)
        self.assertEqual(res["requiredAvgScore"], 87.0)

        # 检查历史明细保留与标记
        grades = res["grades"]
        self.assertEqual(len(grades), 5)
        math_fail = [g for g in grades if g["courseNumber"] == "201001050" and g["rawScore"] == "45"][0]
        math_pass = [g for g in grades if g["courseNumber"] == "201001050" and g["rawScore"] == "85"][0]
        self.assertFalse(math_fail["isEffective"])
        self.assertTrue(math_fail["isRetakeReplaced"])
        self.assertFalse(math_fail["isPassed"])
        self.assertEqual(math_fail["attemptCount"], 2)
        self.assertTrue(math_pass["isEffective"])
        self.assertFalse(math_pass["isRetakeReplaced"])
        self.assertTrue(math_pass["isPassed"])

    # ================== Issue #3-2: 培养方案同步、体育课、五史多选一与真实学分 ==================
    def test_02_study_plan_pe_five_histories_elective_groups_and_credits(self):
        urp = SCUUrpClient(username="2024141460002")
        with urp._cache_lock:
            urp._cached_college = "计算机学院"
            urp._cached_major = "软件工程"

        grades_mock = {
            "grades": [
                # 体育-1（带项目括号），且是重修通过的
                {
                    "name": "体育-1（篮球）",
                    "courseNumber": "107001010",
                    "code": "107001010_01",
                    "term": "2024-2025-1-1",
                    "credit": 1.0,
                    "score": "40",
                    "rawScore": "40",
                    "gradeLevel": "F",
                    "property": "必修",
                    "isRequired": True,
                    "gpa": 0.0,
                    "isPassed": False,
                    "isEffective": False,
                    "isRetakeReplaced": True,
                },
                {
                    "name": "体育-1（篮球）",
                    "courseNumber": "107001010",
                    "code": "107001010_02",
                    "term": "2025-2026-1-1",
                    "credit": 1.0,
                    "score": "88",
                    "rawScore": "88",
                    "gradeLevel": "B+",
                    "property": "必修",
                    "isRequired": True,
                    "gpa": 3.7,
                    "isPassed": True,
                    "isEffective": True,
                    "isRetakeReplaced": False,
                },
                # 体育-2（括号写法不同）
                {
                    "name": "体育（2）",
                    "courseNumber": "107002010",
                    "code": "107002010_03",
                    "term": "2024-2025-2-1",
                    "credit": 1.0,
                    "score": "90",
                    "rawScore": "90",
                    "gradeLevel": "A",
                    "property": "必修",
                    "isRequired": True,
                    "gpa": 4.0,
                    "isPassed": True,
                    "isEffective": True,
                    "isRetakeReplaced": False,
                },
                # 无编号泛体育课（在成绩中显示为 大学体育(游泳)）
                {
                    "name": "大学体育(游泳)",
                    "courseNumber": "107009999",
                    "code": "107009999_01",
                    "term": "2025-2026-1-1",
                    "credit": 1.0,
                    "score": "85",
                    "rawScore": "85",
                    "gradeLevel": "B+",
                    "property": "必修",
                    "isRequired": True,
                    "gpa": 3.7,
                    "isPassed": True,
                    "isEffective": True,
                    "isRetakeReplaced": False,
                },
                # 五史中已修《新中国史》
                {
                    "name": "新中国史",
                    "courseNumber": "108002010",
                    "code": "108002010_01",
                    "term": "2025-2026-1-1",
                    "credit": 1.0,
                    "score": "92",
                    "rawScore": "92",
                    "gradeLevel": "A",
                    "property": "限选",
                    "isRequired": False,
                    "gpa": 4.0,
                    "isPassed": True,
                    "isEffective": True,
                    "isRetakeReplaced": False,
                },
                # 一门仅通过 courseNumber 匹配的课程（名称含拓展方向）
                {
                    "name": "学术英语听说(强化)",
                    "courseNumber": "101008888",
                    "code": "101008888_01",
                    "term": "2024-2025-2-1",
                    "credit": 2.0,
                    "score": "86",
                    "rawScore": "86",
                    "gradeLevel": "B+",
                    "property": "限选",
                    "isRequired": False,
                    "gpa": 3.7,
                    "isPassed": True,
                    "isEffective": True,
                    "isRetakeReplaced": False,
                },
                # 一门尚未重修的挂科必修课（不可把方案待修遮掉，也不算已修学分）
                {
                    "name": "数据结构与算法",
                    "courseNumber": "304001010",
                    "code": "304001010_01",
                    "term": "2025-2026-1-1",
                    "credit": 4.0,
                    "score": "52",
                    "rawScore": "52",
                    "gradeLevel": "F",
                    "property": "必修",
                    "isRequired": True,
                    "gpa": 0.0,
                    "isPassed": False,
                    "isEffective": True,
                    "isRetakeReplaced": False,
                },
            ]
        }

        schedule_mock = {
            "courses": [
                # 当前在读 1 门无编号体育课，与上面 3 门累计共 4 门，应覆盖 体育-1 ~ 体育-4
                {"name": "体育(羽毛球)", "courseNumber": "107008888", "credit": 1.0, "property": "必修"},
            ]
        }

        fake_load_resp = {
            "data": {
                "records": [
                    {"FAJHH": "99001", "FAMC": "2024级软件工程(中外合作办学)培养方案", "ZYM": "软件工程(中外合作办学)", "XSM": "匹兹堡学院"},
                    {"FAJHH": "20240", "FAMC": "2024级软件工程培养方案", "ZYM": "软件工程", "XSM": "计算机学院"},
                ]
            }
        }

        fake_detail_resp = {
            "jhFajhb": {"yqzxf": 160.0},
            "treeList": [
                {"id": 1, "pId": -1, "name": "通识教育课程"},
                {"id": 10, "pId": 1, "name": "公共体育必修课"},
                {"id": 101, "pId": 10, "name": "体育-1 必修 1学分", "urlPath": "/student/.../info2/20240@107001010"},
                {"id": 102, "pId": 10, "name": "体育-2 必修 1学分", "urlPath": "/student/.../info2/20240@107002010"},
                {"id": 103, "pId": 10, "name": "体育-3 必修 1学分", "urlPath": "/student/.../info2/20240@107003010"},
                {"id": 104, "pId": 10, "name": "体育-4 必修 1学分", "urlPath": "/student/.../info2/20240@107004010"},
                {"id": 20, "pId": 1, "name": "“四史”学习教育(任选1门)"},
                {"id": 201, "pId": 20, "name": "中国共产党史 限选 1学分", "urlPath": "/student/.../info2/20240@108001010"},
                {"id": 202, "pId": 20, "name": "新中国史 限选 1学分", "urlPath": "/student/.../info2/20240@108002010"},
                {"id": 203, "pId": 20, "name": "改革开放史 限选 1学分", "urlPath": "/student/.../info2/20240@108003010"},
                {"id": 204, "pId": 20, "name": "社会主义发展史 限选 1学分", "urlPath": "/student/.../info2/20240@108004010"},
                {"id": 205, "pId": 20, "name": "中华民族发展史 限选 1学分", "urlPath": "/student/.../info2/20240@108005010"},
                {"id": 30, "pId": 1, "name": "外语限选模块(最低要求 2 学分)"},
                {"id": 301, "pId": 30, "name": "通用学术英语 限选 2学分", "urlPath": "/student/.../info2/20240@101008888"},
                {"id": 302, "pId": 30, "name": "英美文化赏析 限选 2学分", "urlPath": "/student/.../info2/20240@101009999"},
                {"id": 2, "pId": -1, "name": "学科专业核心课"},
                {"id": 401, "pId": 2, "name": "数据结构与算法 必修 4学分", "urlPath": "/student/.../info2/20240@304001010"},
                {"id": 402, "pId": 2, "name": "操作系统 必修 3.5学分", "urlPath": "/student/.../info2/20240@304002010"},
            ],
        }

        def fake_post(url, data=None, **kwargs):
            if "trainProgram/load" in url:
                return _DummyResp(json_data=fake_load_resp)
            if "trainProgram/detail" in url:
                self.assertEqual(data["fajhh"], "20240")  # 优先匹配主培养方案，不误选合作办学
                return _DummyResp(json_data=fake_detail_resp)
            raise AssertionError(f"Unexpected POST: {url}")

        with mock.patch.object(urp.session, "post", side_effect=fake_post):
            plan = urp.get_study_plan(grades_data=grades_mock, schedule_data=schedule_mock)

        self.assertEqual(plan["programName"], "2024级软件工程培养方案")
        # 已修通过学分：体育1(1)+体育2(1)+游泳(1)+新中国史(1)+英语(2) = 6.0，数据结构挂科不计入已修学分
        self.assertEqual(plan["completedCredits"], 6.0)
        # 基准 GPA 不含重修覆盖前的体育-1 挂科记录：
        # (3.7*1 + 4.0*1 + 3.7*1 + 4.0*1 + 3.7*2 + 0*4) / 10 = 22.8 / 10 = 2.28
        self.assertEqual(plan["baseStats"]["overallGpa"], 2.28)

        pending_names = [c["name"] for c in plan["pendingCourses"]]
        # 体育 1~4 全部已修/在读覆盖
        for pe in ("体育-1", "体育-2", "体育-3", "体育-4"):
            self.assertNotIn(pe, pending_names)
        # 五史已修《新中国史》，其余 4 门全部不再出现在待修
        for hist in ("中国共产党史", "新中国史", "改革开放史", "社会主义发展史", "中华民族发展史"):
            self.assertNotIn(hist, pending_names)
        # 外语限选模块（最低2学分）已凭课程号 101008888 达标，同组另一门不再待修
        self.assertNotIn("通用学术英语", pending_names)
        self.assertNotIn("英美文化赏析", pending_names)
        # 未重修的挂科课程《数据结构与算法》与未修《操作系统》仍留在待修，且保留真实学分 4.0 和 3.5
        self.assertEqual(pending_names, ["数据结构与算法", "操作系统"])
        self.assertEqual(plan["pendingCourses"][0]["credit"], 4.0)
        self.assertEqual(plan["pendingCourses"][1]["credit"], 3.5)

    def test_03_study_plan_five_histories_uncompleted_annotation(self):
        """未修读任何五史时，保留五史候选并附带 '五史任选 1 门' 提示"""
        urp = SCUUrpClient(username="2024141460003")
        with urp._cache_lock:
            urp._cached_major = "物理学"

        tree = [
            {"id": 1, "pId": -1, "name": "思政选修"},
            {"id": 11, "pId": 1, "name": "中国共产党史 限选 1学分", "urlPath": "/info2/1@108001"},
            {"id": 12, "pId": 1, "name": "改革开放史 限选 1学分", "urlPath": "/info2/1@108003"},
        ]

        def fake_post(url, data=None, **kwargs):
            if "trainProgram/load" in url:
                return _DummyResp(json_data={"data": {"records": [{"FAJHH": "1", "FAMC": "物理学培养方案", "ZYM": "物理学"}]}})
            return _DummyResp(json_data={"jhFajhb": {"yqzxf": 160.0}, "treeList": tree})

        with mock.patch.object(urp.session, "post", side_effect=fake_post):
            plan = urp.get_study_plan(grades_data={"grades": []}, schedule_data={"courses": []})

        self.assertEqual(len(plan["pendingCourses"]), 2)
        for item in plan["pendingCourses"]:
            self.assertEqual(item["groupNote"], "五史任选 1 门")
            self.assertEqual(item["credit"], 1.0)

    # ================== Issue #2: Windows 无黑框启动、Job Object 降级、密钥持久化与扫码代理 ==================
    def test_04_spawn_daemon_windowless_and_breakaway_fallback(self):
        with tempfile.TemporaryDirectory(prefix="scu_daemon_test_") as td:
            tmp = Path(td)
            py_exe = tmp / "python.exe"
            pyw_exe = tmp / "pythonw.exe"
            py_exe.write_bytes(b"")
            pyw_exe.write_bytes(b"")

            if os.name == "nt":
                self.assertEqual(spawn_daemon.resolve_windowless_python(str(py_exe)), str(pyw_exe))

            app_py = tmp / "app.py"
            app_py.write_text("# dummy", encoding="utf-8")
            log_file = tmp / "data" / "daemon.log"
            pid_file = tmp / "data" / "service.pid"

            # 1) 端口已被监听时直接返回已有 PID，不重复拉起
            pid_file.parent.mkdir(parents=True, exist_ok=True)
            pid_file.write_text("42424", encoding="utf-8")
            with mock.patch.object(spawn_daemon, "is_port_listening", return_value=True):
                res_running = spawn_daemon.launch_daemon(app_py, log_file, pid_file=pid_file)
            self.assertTrue(res_running["alreadyRunning"])
            self.assertEqual(res_running["pid"], 42424)

            # 2) Breakaway 被宿主 Job Object 拒绝 (PermissionError) 时自动降级重试
            calls = []

            def fake_popen(cmd, **kwargs):
                calls.append(kwargs.get("creationflags"))
                if len(calls) == 1 and os.name == "nt":
                    raise PermissionError(5, "Access is denied")
                m = mock.MagicMock()
                m.pid = 56789
                return m

            with mock.patch.object(spawn_daemon, "is_port_listening", return_value=False), mock.patch.object(
                spawn_daemon.subprocess, "Popen", side_effect=fake_popen
            ):
                res_launched = spawn_daemon.launch_daemon(app_py, log_file, pid_file=pid_file)

            self.assertEqual(res_launched["pid"], 56789)
            self.assertFalse(res_launched["alreadyRunning"])
            if os.name == "nt":
                self.assertEqual(len(calls), 2)
                self.assertTrue(calls[0] & spawn_daemon.CREATE_BREAKAWAY_FROM_JOB)
                self.assertTrue(calls[0] & spawn_daemon.CREATE_NO_WINDOW)
                self.assertFalse(calls[1] & spawn_daemon.CREATE_BREAKAWAY_FROM_JOB)
                self.assertTrue(calls[1] & spawn_daemon.CREATE_NO_WINDOW)

    def test_05_index_js_persists_secret_across_hot_reloads(self):
        """验证 index.js 在重载周期内保持 server/.auth_secret 持久化且不覆盖既有主密钥"""
        with tempfile.TemporaryDirectory(prefix="scu_host_reload_") as td:
            tmp = Path(td)
            server_dir = tmp / "server"
            server_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPO_ROOT / "index.js", tmp / "index.js")

            probe_js = r"""
import fs from 'node:fs';
import path from 'node:path';
import { apply } from './index.js';

const secretPath = path.resolve(process.cwd(), 'server', '.auth_secret');
fs.writeFileSync(secretPath, 'persisted_master_secret_for_reload_test', 'utf-8');

const sentHeaders = [];
globalThis.fetch = async (_url, opts) => {
  sentHeaders.push(opts?.headers?.['X-Auth-Token'] || '');
  return { ok: true, status: 200, async json() { return { success: true }; } };
};

const tools1 = new Map();
const ctx1 = {
  effect(fn) { return fn(); },
  inject(_deps, cb) { cb(ctx1); },
  tools: { register(t) { tools1.set(t.name, t); return () => {}; } },
};
apply(ctx1, { autoStartServer: false, serviceUrl: 'http://127.0.0.1:48080' });
await tools1.get('scu_get_exams').execute({});

// 模拟宿主热重载后的第二个插件实例
const tools2 = new Map();
const ctx2 = {
  effect(fn) { return fn(); },
  inject(_deps, cb) { cb(ctx2); },
  tools: { register(t) { tools2.set(t.name, t); return () => {}; } },
};
apply(ctx2, { autoStartServer: false, serviceUrl: 'http://127.0.0.1:48080' });
await tools2.get('scu_get_exams').execute({});

const diskSecretAfter = fs.readFileSync(secretPath, 'utf-8').trim();
console.log(JSON.stringify({ sentHeaders, diskSecretAfter }));
"""
            run = subprocess.run(
                ["node", "--input-type=module", "-e", probe_js],
                cwd=str(tmp),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(run.returncode, 0, f"Node probe failed: {run.stderr}")
            data = json.loads(run.stdout.strip())
            self.assertEqual(data["diskSecretAfter"], "persisted_master_secret_for_reload_test")
            self.assertEqual(
                data["sentHeaders"],
                ["persisted_master_secret_for_reload_test", "persisted_master_secret_for_reload_test"],
            )

    def test_06_wechat_qrcode_proxy_fallback(self):
        """直连 open.weixin.qq.com 失败时，自动切换系统代理重试并成功获取二维码"""
        hub = SCUUnifiedAuthHub()
        fake_id = mock.MagicMock()
        fake_id.get.side_effect = [
            _DummyResp(json_data={
                "data": {
                    "appId": "wxbaa7a2e5a2b2c1c1",
                    "redirectUrl": "https://id.scu.edu.cn/api/public/bff/v1.2/authenticate/wechat/callback",
                    "enterpriseAuthId": "scdxwechat",
                    "state": "st_proxy",
                }
            }),
            _DummyResp(text='client_id: "cid_proxy"'),
        ]

        fake_wx_direct = mock.MagicMock()
        fake_wx_direct.get.side_effect = requests.ConnectionError("Direct connection blocked")

        fake_wx_proxy = mock.MagicMock()
        fake_wx_proxy.get.side_effect = [
            _DummyResp(text='<img src="/connect/qrcode/021proxyok"/>'),
            _DummyResp(content=b"\xff\xd8\xff\xe0JPG", headers={"Content-Type": "image/jpeg"}),
            _DummyResp(text="window.wx_errcode=408;"),
        ]

        proxy_flags = []

        def make_wx(use_env_proxy=False):
            proxy_flags.append(use_env_proxy)
            return fake_wx_proxy if use_env_proxy else fake_wx_direct

        hub._create_session = lambda: fake_id
        hub._create_wx_session = make_wx

        try:
            qr = hub.start_qrcode_session()
            self.assertEqual(qr["code"], "021proxyok")
            self.assertEqual(proxy_flags, [False, True])
        finally:
            hub.stop_all_qrcode_sessions()

    def test_07_study_plan_preserves_closing_parentheses(self):
        """确保培养方案树课程名解析不会误删末尾右括号（如 中华文化（哲学篇）、通识先导课（5选1））"""
        tree = [
            {"id": 1, "pId": -1, "name": "通识教育课程"},
            {"id": 101, "pId": 1, "name": "选择性思政必修课（N选1） 必修 2学分", "urlPath": "/info2/1@10001"},
            {"id": 102, "pId": 1, "name": "通识先导课（5选1）", "urlPath": "/info2/1@10002"},
            {"id": 103, "pId": 1, "name": "中华文化（哲学篇） 必修", "urlPath": "/info2/1@10003"},
            {"id": 104, "pId": 1, "name": "国际学术交流（英文） 限选", "urlPath": "/info2/1@10004"},
            {"id": 105, "pId": 1, "name": "高等数学(1) (5.0学分) 必修", "urlPath": "/info2/1@10005"},
        ]
        courses, _ = SCUUrpClient._parse_program_tree(tree)
        by_code = {c["courseCode"]: c for c in courses}
        self.assertEqual(by_code["10001"]["name"], "选择性思政必修课（N选1）")
        self.assertEqual(by_code["10001"]["credit"], 2.0)
        self.assertEqual(by_code["10002"]["name"], "通识先导课（5选1）")
        self.assertEqual(by_code["10003"]["name"], "中华文化（哲学篇）")
        self.assertEqual(by_code["10004"]["name"], "国际学术交流（英文）")
        self.assertEqual(by_code["10005"]["name"], "高等数学(1)")
        self.assertEqual(by_code["10005"]["credit"], 5.0)

    def test_08_network_device_custom_naming_by_mac(self):
        """验证校园网在线终端按 MAC 地址自定义命名、缓存即时生效与清空恢复默认"""
        from fastapi.testclient import TestClient
        import app as app_module
        import state
        import wfw_client as wfw_mod
        from auth_security import get_secret_token

        orig_file = wfw_mod.DEVICE_NAMES_FILE
        orig_wfw_client = state.wfw_client
        with tempfile.TemporaryDirectory(prefix="scu_dev_names_") as td:
            wfw_mod.DEVICE_NAMES_FILE = str(Path(td) / "network_device_names.json")
            try:
                fake_wfw = wfw_mod.SCUMicroServiceClient(cred_store=state.cred_store, auth_lock=state.auth_lock)
                fake_session = mock.MagicMock()
                fake_session.request.return_value = _DummyResp(json_data={
                    "e": 0,
                    "d": {
                        "offline": True,
                        "list": [{"device_id": "AABBCCDDEEFF", "ip": "10.10.2.88"}],
                    },
                })
                fake_session.get.return_value = _DummyResp(json_data={"e": 0, "d": {}})
                fake_wfw.update_session(fake_session)
                state.wfw_client = fake_wfw

                client = TestClient(app_module.app)
                headers = {"X-Auth-Token": get_secret_token()}

                # 1) 未鉴权拦截 401，缺 MAC 返回 400
                self.assertEqual(
                    client.post("/api/wfw/network/device-name", json={"mac": "aa:bb:cc:dd:ee:ff", "name": "Mac"}).status_code,
                    401,
                )
                self.assertEqual(
                    client.post("/api/wfw/network/device-name", json={"mac": "", "name": "Mac"}, headers=headers).status_code,
                    400,
                )

                # 2) 先拉取一次触发 120s 内存缓存，再命名并验证缓存命中的情况下也立即生效
                before = client.get("/api/wfw/network/status", headers=headers).json()
                self.assertEqual(before["devices"][0]["deviceName"], "校园网在线终端")
                self.assertFalse(before["devices"][0]["hasCustomName"])

                r_set = client.post(
                    "/api/wfw/network/device-name",
                    json={"mac": "aa:bb:cc:dd:ee:ff", "name": "我的 MacBook Pro"},
                    headers=headers,
                )
                self.assertEqual(r_set.status_code, 200)
                self.assertEqual(r_set.json()["deviceId"], "AABBCCDDEEFF")
                self.assertEqual(r_set.json()["name"], "我的 MacBook Pro")

                after = client.get("/api/wfw/network/status", headers=headers).json()
                dev = after["devices"][0]
                self.assertEqual(dev["deviceName"], "我的 MacBook Pro")
                self.assertEqual(dev["deviceType"], "我的 MacBook Pro")
                self.assertEqual(dev["customName"], "我的 MacBook Pro")
                self.assertEqual(dev["rawDeviceName"], "校园网在线终端")
                self.assertTrue(dev["hasCustomName"])

                # 3) 留空清除命名后自动恢复原始默认名称
                r_clear = client.post(
                    "/api/wfw/network/device-name",
                    json={"deviceId": "AABBCCDDEEFF", "name": "   "},
                    headers=headers,
                )
                self.assertEqual(r_clear.status_code, 200)
                restored = client.get("/api/wfw/network/status", headers=headers).json()["devices"][0]
                self.assertEqual(restored["deviceName"], "校园网在线终端")
                self.assertFalse(restored["hasCustomName"])
            finally:
                wfw_mod.DEVICE_NAMES_FILE = orig_file
                state.wfw_client = orig_wfw_client

    def test_09_start_bat_crlf_and_api_reconnect(self):
        """验证 start.bat 保持 CRLF 换行（防 cmd.exe chcp 65001 闪退）以及前端断连重连逻辑"""
        bat_bytes = (REPO_ROOT / "start.bat").read_bytes()
        self.assertIn(b"\r\n", bat_bytes, "start.bat 必须使用 CRLF 换行符")
        self.assertNotIn(b"\n", bat_bytes.replace(b"\r\n", b""), "start.bat 不得包含孤立 LF 换行符")
        self.assertIn(b"import uvicorn, fastapi", bat_bytes)

        api_js = (REPO_ROOT / "src" / "client" / "api.js").read_text(encoding="utf-8")
        self.assertIn("clearAuthTokenCache()", api_js)
        self.assertIn("getAuthToken(true)", api_js)
        self.assertIn("isReconnectable", api_js)

    def test_10_study_plan_completion_html_n_choose_1_and_groups(self):
        """验证 planCompletion/index HTML 解析：N选1/5选1 必修课组达标自动剔除、在读课组达标与空课组过滤"""
        urp = SCUUrpClient(username="2024141460010")
        urp.is_logged_in = True
        with urp._cache_lock:
            urp._cached_college = "物理学院"
            urp._cached_major = "物理学（强基计划）"

        z_nodes = [
            {
                "id": "0", "pId": "-1", "flagType": "002",
                "name": "<i class='ace-icon fa fa-check-square-o green'></i> 选择性思政必修课（N选1）(最低修读学分:2,通过学分:2.0,已修课程门数:1,已及格课程门数:1,未及格课程门数:0,必修课未修读:4)",
            },
            {"id": "22", "pId": "0", "flagType": "003", "name": "<i class='fa fa-smile-o green'></i> [102620020]改革开放史[2学分,2025-2026学年春](必修,82.0(20250625))"},
            {"id": "23", "pId": "0", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [106812020]新中国史[2学分,2025-2026学年春]"},
            {"id": "24", "pId": "0", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [106844020]中华民族发展史（中华民族的凝聚与演进）[2学分,2025-2026学年春]"},
            {"id": "25", "pId": "0", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [107418020]中共党史[2学分,2025-2026学年春]"},
            {"id": "26", "pId": "0", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [107419020]社会主义发展史[2学分,2025-2026学年春]"},
            {
                "id": "1", "pId": "-1", "flagType": "002",
                "name": "<i class='ace-icon fa fa-check-square-o green'></i> 通识先导课（5选1）(最低修读学分:2,通过学分:2.0,已修课程门数:1,已及格课程门数:1,未及格课程门数:0,必修课未修读:4)",
            },
            {"id": "27", "pId": "1", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [999005020]中华文化（历史篇）[2学分,2026-2027学年秋]"},
            {"id": "28", "pId": "1", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [999006020]中华文化（文学篇）[2学分,2026-2027学年秋]"},
            {"id": "29", "pId": "1", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [999007020]中华文化（艺术篇）[2学分,2026-2027学年秋]"},
            {"id": "30", "pId": "1", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [999009020]中华文化（哲学篇）[2学分,2026-2027学年秋]"},
            {"id": "31", "pId": "1", "flagType": "003", "name": "<i class='fa fa-smile-o green'></i> [999011020]科学进步与技术革命[2学分,2026-2027学年春](必修,94.0(20250625))"},
            {
                "id": "5", "pId": "-1", "flagType": "002",
                "name": "<i class='ace-icon fa fa-book blue'></i> 美育(最低修读学分:2,通过学分:0.0,已修课程门数:0,已及格课程门数:0,未及格课程门数:0,必修课未修读:0)",
            },
            {
                "id": "7", "pId": "-1", "flagType": "002",
                "name": "<i class='ace-icon fa fa-check-square-o green'></i> 跨学科专业教育(最低修读学分:0,通过学分:0.0,已修课程门数:0,已及格课程门数:0,未及格课程门数:0,必修课未修读:0)",
            },
            {
                "id": "8", "pId": "-1", "flagType": "002",
                "name": "<i class='ace-icon fa fa-book blue'></i> 学科基础课(最低修读学分:46,通过学分:27.0,已修课程门数:8,已及格课程门数:8,未及格课程门数:0,必修课未修读:0)",
            },
            {
                "id": "801", "pId": "8", "flagType": "002",
                "name": "<i class='ace-icon fa fa-book blue'></i> 选修(最低修读学分:3,通过学分:0.0,已修课程门数:0,已及格课程门数:0,未及格课程门数:0,必修课未修读:0)",
            },
            {"id": "8011", "pId": "801", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [202563030]人工智能基础[3学分,2026-2027学年秋]"},
            {"id": "8012", "pId": "801", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [907461030]电工电子学[3学分,2026-2027学年秋]"},
            {
                "id": "802", "pId": "8", "flagType": "002",
                "name": "<i class='ace-icon fa fa-book blue'></i> 必修(最低修读学分:43,通过学分:27.0,已修课程门数:8,已及格课程门数:8,未及格课程门数:0,必修课未修读:1)",
            },
            {"id": "8021", "pId": "802", "flagType": "003", "name": "<i class='fa fa-smile-o gray'></i> [202262040]数学物理方法（试验班）[4学分,2026-2027学年秋]"},
        ]
        html_page = f"""
        <html><body>
        <div>培养方案要求总学分：165</div>
        <script>
        var zNodes = {json.dumps(z_nodes, ensure_ascii=False)};
        </script>
        </body></html>
        """

        grades_mock = {
            "grades": [
                {
                    "name": "改革开放史", "courseNumber": "102620020", "term": "2025-2026-2-1",
                    "credit": 2.0, "score": "82", "rawScore": "82", "gradeLevel": "B",
                    "property": "必修", "isRequired": True, "gpa": 3.3, "isPassed": True, "isRetakeReplaced": False,
                },
                {
                    "name": "科学进步与技术革命", "courseNumber": "999011020", "term": "2025-2026-2-1",
                    "credit": 2.0, "score": "94", "rawScore": "94", "gradeLevel": "A",
                    "property": "必修", "isRequired": True, "gpa": 4.0, "isPassed": True, "isRetakeReplaced": False,
                },
            ]
        }
        schedule_mock = {
            "courses": [
                {"name": "人工智能基础", "courseNumber": "202563030", "credit": 3.0, "property": "选修"},
            ]
        }

        def fake_request(method, path, **kwargs):
            if "planCompletion/index" in path:
                return _DummyResp(text=html_page)
            raise AssertionError(f"Unexpected request: {method} {path}")

        with mock.patch.object(urp, "request", side_effect=fake_request):
            plan = urp.get_study_plan(grades_data=grades_mock, schedule_data=schedule_mock)

        self.assertEqual(plan["dataSource"], "planCompletion")
        self.assertEqual(plan["requiredTotalCredits"], 165.0)
        pending_names = [c["name"] for c in plan["pendingCourses"]]
        # 4 门中华文化、4 门未修五史、在读已满足的电工电子学、空课组节点，全部不应出现在待修列表
        self.assertEqual(pending_names, ["数学物理方法（试验班）"])
        self.assertTrue(plan["pendingCourses"][0]["isRequired"])
        self.assertEqual(plan["pendingCourses"][0]["credit"], 4.0)
        self.assertEqual(plan["pendingCourses"][0]["term"], "2026-2027学年秋")
        self.assertEqual(plan["pendingCourses"][0]["groupDisplayName"], "学科基础课 · 必修")

        sat_by_name = {c["name"]: c for c in plan["satisfiedCourses"]}
        self.assertIn("中华文化（历史篇）", sat_by_name)
        self.assertIn("中华文化（哲学篇）", sat_by_name)
        self.assertEqual(sat_by_name["中华文化（哲学篇）"]["satisfiedBy"], "COMPLETED")
        self.assertIn("科学进步与技术革命", sat_by_name["中华文化（哲学篇）"]["satisfiedTriggerCourses"])
        self.assertIn("新中国史", sat_by_name)
        self.assertEqual(sat_by_name["新中国史"]["satisfiedBy"], "COMPLETED")
        self.assertIn("电工电子学", sat_by_name)
        self.assertEqual(sat_by_name["电工电子学"]["satisfiedBy"], "IN_PROGRESS")
        self.assertIn("人工智能基础", sat_by_name["电工电子学"]["satisfiedTriggerCourses"])

        groups_by_name = {g["fullName"]: g for g in plan["courseGroups"]}
        self.assertNotIn("跨学科专业教育", groups_by_name)  # 0学分0课程的空组不喧宾夺主
        self.assertNotIn("学科基础课", groups_by_name)      # 仅有子组的容器父组不重复输出
        self.assertTrue(groups_by_name["通识先导课（5选1）"]["isSatisfied"])
        self.assertEqual(groups_by_name["通识先导课（5选1）"]["omittedCount"], 4)
        self.assertTrue(groups_by_name["学科基础课 · 选修"]["isSatisfied"])
        self.assertEqual(groups_by_name["学科基础课 · 选修"]["satisfiedBy"], "IN_PROGRESS")
        self.assertFalse(groups_by_name["学科基础课 · 必修"]["isSatisfied"])

    def test_11_study_plan_train_program_fallback_filters_info1_and_n_choose_1(self):
        """降级路径 trainProgram/detail 过滤 info1/fa-kz 目录节点，并在必修 N选1/5选1 达标后剔除冗余课"""
        urp = SCUUrpClient(username="2024141460011")
        with urp._cache_lock:
            urp._cached_major = "物理学"

        tree = [
            {
                "id": "1", "pId": "-1",
                "name": '<i class="ace-icon fa fa-kz blue"></i> 通识先导课（5选1）',
                "urlPath": "/student/comprehensiveQuery/search/trainProgram/info1/100@202401",
            },
            {
                "id": "101", "pId": "1",
                "name": '<i class="ace-icon fa fa-jsjkxjs purple"></i> 中华文化（哲学篇） 必修 2学分',
                "urlPath": "/student/comprehensiveQuery/search/trainProgram/info2/100@999009020",
            },
            {
                "id": "102", "pId": "1",
                "name": '<i class="ace-icon fa fa-jsjkxjs purple"></i> 科学进步与技术革命 必修 2学分',
                "urlPath": "/student/comprehensiveQuery/search/trainProgram/info2/100@999011020",
            },
            {
                "id": "5", "pId": "-1",
                "name": '<i class="ace-icon fa fa-kz blue"></i> 美育',
                "urlPath": "/student/comprehensiveQuery/search/trainProgram/info1/100@202405",
            },
            {
                "id": "2", "pId": "-1",
                "name": '<i class="ace-icon fa fa-kz blue"></i> 学科基础课',
                "urlPath": "/student/comprehensiveQuery/search/trainProgram/info1/100@202402",
            },
            {
                "id": "201", "pId": "2",
                "name": '<i class="ace-icon fa fa-jsjkxjs purple"></i> 数学物理方法 必修 4学分',
                "urlPath": "/student/comprehensiveQuery/search/trainProgram/info2/100@202262040",
            },
        ]

        def fake_post(url, data=None, **kwargs):
            if "trainProgram/load" in url:
                return _DummyResp(json_data={"data": {"records": [{"FAJHH": "100", "FAMC": "物理学培养方案", "ZYM": "物理学"}]}})
            return _DummyResp(json_data={"jhFajhb": {"yqzxf": 165.0}, "treeList": tree})

        grades_mock = {
            "grades": [
                {
                    "name": "科学进步与技术革命", "courseNumber": "999011020", "term": "2025-2026-2-1",
                    "credit": 2.0, "score": "94", "rawScore": "94", "gradeLevel": "A",
                    "property": "必修", "isRequired": True, "gpa": 4.0, "isPassed": True, "isRetakeReplaced": False,
                },
            ]
        }

        with mock.patch.object(urp.session, "post", side_effect=fake_post):
            plan = urp.get_study_plan(grades_data=grades_mock, schedule_data={"courses": []})

        pending_names = [c["name"] for c in plan["pendingCourses"]]
        # info1 课组节点（通识先导课（5选1）、美育、学科基础课）及已达标的中华文化（哲学篇）均不得进入 pendingCourses
        self.assertEqual(pending_names, ["数学物理方法"])
        self.assertEqual([c["name"] for c in plan["satisfiedCourses"]], ["中华文化（哲学篇）"])

    def test_12_study_plan_min_credits_colon_format_parsing(self):
        """验证最低修读学分冒号格式与 N选1 / 5选1 / 多选一 等多种组约束文案解析"""
        self.assertEqual(SCUUrpClient._parse_min_credits_from_text("通识先导课（5选1）(最低修读学分:2,通过学分:2.0)"), 2.0)
        self.assertEqual(SCUUrpClient._parse_min_credits_from_text("专业选修课（最低修读学分：3.5）"), 3.5)
        self.assertEqual(SCUUrpClient._parse_min_credits_from_text("外语限选模块(最低要求 2 学分)"), 2.0)
        self.assertEqual(SCUUrpClient._parse_min_count_from_text("选择性思政必修课（N选1）"), 1)
        self.assertEqual(SCUUrpClient._parse_min_count_from_text("通识先导课（5选1）"), 1)
        self.assertEqual(SCUUrpClient._parse_min_count_from_text("核心课（多选一）"), 1)
        self.assertEqual(SCUUrpClient._parse_min_count_from_text("限选课（至少选2门）"), 2)

    def test_13_plugin_update_checker_and_route(self):
        """验证插件自动检查更新引擎（语义化版本、多级降级、6h缓存、优雅离线）及鉴权路由"""
        from fastapi.testclient import TestClient
        import app as app_module
        import update_checker
        from auth_security import get_secret_token

        # 1) 语义化版本解析与比较边界
        self.assertTrue(update_checker.is_newer_version("v1.10.0", "1.2.1"))
        self.assertTrue(update_checker.is_newer_version("1.3.0", "v1.3.0-beta.1"))
        self.assertFalse(update_checker.is_newer_version("v1.3.0", "1.3.0"))
        self.assertFalse(update_checker.is_newer_version("1.2.1", "1.3.0"))
        self.assertIsNotNone(update_checker.get_local_plugin_meta().get("version"))

        update_checker.clear_update_cache()
        fake_meta = {"version": "1.2.1", "repo": "AR-26710-1/dsh-plugin-scu-urp", "repoUrl": "https://github.com/AR-26710-1/dsh-plugin-scu-urp"}

        # 2) Release API 命中 + 缓存命中 + force_refresh
        call_urls = []

        def fake_get_release(url, **kwargs):
            call_urls.append(url)
            return _DummyResp(json_data={
                "tag_name": "v1.3.0",
                "name": "v1.3.0 培养方案与自动更新",
                "body": "支持 N选1 课组自动免修",
                "html_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/tag/v1.3.0",
                "published_at": "2026-12-14T13:45:00Z",
            })

        with mock.patch.object(update_checker, "get_local_plugin_meta", return_value=fake_meta), mock.patch.object(
            update_checker.requests, "get", side_effect=fake_get_release
        ):
            r1 = update_checker.check_plugin_update(force_refresh=False)
            r2 = update_checker.check_plugin_update(force_refresh=False)
            r3 = update_checker.check_plugin_update(force_refresh=True)

        self.assertTrue(r1["checked"])
        self.assertTrue(r1["hasUpdate"])
        self.assertEqual(r1["latestVersion"], "1.3.0")
        self.assertEqual(r1["source"], "release")
        self.assertFalse(r1["cached"])
        self.assertTrue(r2["cached"])
        self.assertFalse(r3["cached"])
        self.assertEqual(len(call_urls), 2)

        # 3) Release 404 时降级到 Tags API 并选出最高语义化版本
        update_checker.clear_update_cache()

        def fake_get_tags(url, **kwargs):
            if "releases/latest" in url:
                return _DummyResp(status_code=404, json_data={"message": "Not Found"})
            if "/tags" in url:
                return _DummyResp(json_data=[{"name": "v1.2.1"}, {"name": "v1.10.0"}, {"name": "v1.3.0"}])
            raise AssertionError(f"Unexpected URL: {url}")

        with mock.patch.object(update_checker, "get_local_plugin_meta", return_value=fake_meta), mock.patch.object(
            update_checker.requests, "get", side_effect=fake_get_tags
        ):
            r_tag = update_checker.check_plugin_update(force_refresh=True)

        self.assertTrue(r_tag["checked"])
        self.assertTrue(r_tag["hasUpdate"])
        self.assertEqual(r_tag["latestVersion"], "1.10.0")
        self.assertEqual(r_tag["source"], "tag")

        # 4) 网络全失败时优雅降级不抛异常
        update_checker.clear_update_cache()
        with mock.patch.object(update_checker, "get_local_plugin_meta", return_value=fake_meta), mock.patch.object(
            update_checker.requests, "get", side_effect=requests.ConnectionError("offline")
        ):
            r_err = update_checker.check_plugin_update(force_refresh=True)

        self.assertTrue(r_err["success"])
        self.assertFalse(r_err["checked"])
        self.assertFalse(r_err["hasUpdate"])
        self.assertEqual(r_err["source"], "error")
        self.assertTrue(bool(r_err["error"]))

        # 5) FastAPI 路由鉴权与响应契约
        client = TestClient(app_module.app)
        self.assertEqual(client.get("/api/system/check-update").status_code, 401)
        headers = {"X-Auth-Token": get_secret_token()}
        with mock.patch.object(
            update_checker,
            "get_local_plugin_meta",
            return_value=fake_meta,
        ), mock.patch.object(
            update_checker.requests,
            "get",
            side_effect=fake_get_release,
        ):
            resp = client.get("/api/system/check-update?refresh=true", headers=headers)
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["hasUpdate"])
        self.assertEqual(body["latestVersion"], "1.3.0")
        update_checker.clear_update_cache()

    def test_14_update_checker_installer_asset_extraction(self):
        """Issue #5: 从 GitHub Release assets 精准提取 Windows x64 安装包直链与更新清单标志"""
        import update_checker

        update_checker.clear_update_cache()
        fake_meta = {
            "version": "2.0.3",
            "repo": "AR-26710-1/dsh-plugin-scu-urp",
            "repoUrl": "https://github.com/AR-26710-1/dsh-plugin-scu-urp",
        }
        release_payload = {
            "tag_name": "v2.0.4",
            "name": "v2.0.4 更新体验升级",
            "body": "区分桌面端与 DSH 插件更新交互",
            "html_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/tag/v2.0.4",
            "published_at": "2026-12-28T04:00:00Z",
            "assets": [
                {
                    "name": "SCU-URP-Assistant_2.0.4_x64-setup.exe.sig",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/SCU-URP-Assistant_2.0.4_x64-setup.exe.sig",
                },
                {
                    "name": "SCU-URP-Assistant_2.0.4_x64-setup.nsis.zip",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/SCU-URP-Assistant_2.0.4_x64-setup.nsis.zip",
                },
                {
                    "name": "scu-mcp.exe",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/scu-mcp.exe",
                },
                {
                    "name": "SCU-URP-Assistant_2.0.4_arm64-setup.exe",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/SCU-URP-Assistant_2.0.4_arm64-setup.exe",
                },
                {
                    "name": "SCU-URP-Assistant_2.0.4_x64_en-US.msi",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/SCU-URP-Assistant_2.0.4_x64_en-US.msi",
                },
                {
                    "name": "SCU-URP-Assistant_2.0.4_x64-setup.exe",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/SCU-URP-Assistant_2.0.4_x64-setup.exe",
                },
                {
                    "name": "latest.json",
                    "browser_download_url": "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/latest.json",
                },
            ],
        }

        with mock.patch.object(update_checker, "get_local_plugin_meta", return_value=fake_meta), mock.patch.object(
            update_checker.requests, "get", return_value=_DummyResp(json_data=release_payload)
        ):
            r = update_checker.check_plugin_update(force_refresh=True)

        self.assertTrue(r["hasUpdate"])
        self.assertEqual(r["installerName"], "SCU-URP-Assistant_2.0.4_x64-setup.exe")
        self.assertTrue(r["installerUrl"].endswith("/SCU-URP-Assistant_2.0.4_x64-setup.exe"))
        self.assertTrue(r["hasUpdaterManifest"])

        # 无 assets 时返回空直链且不报错；纯非 HTTPS 资产应被拒绝
        self.assertEqual(update_checker._extract_windows_installer_asset(None), ("", "", False))
        self.assertEqual(
            update_checker._extract_windows_installer_asset(
                [{"name": "bad-setup.exe", "browser_download_url": "http://evil.example/bad-setup.exe"}]
            ),
            ("", "", False),
        )

        # Tags 降级分支同样包含完整字段
        update_checker.clear_update_cache()

        def fake_tags(url, **kwargs):
            if "releases/latest" in url:
                return _DummyResp(status_code=404, json_data={})
            if "/tags" in url:
                return _DummyResp(json_data=[{"name": "v2.0.5"}])
            raise AssertionError(f"Unexpected URL: {url}")

        with mock.patch.object(update_checker, "get_local_plugin_meta", return_value=fake_meta), mock.patch.object(
            update_checker.requests, "get", side_effect=fake_tags
        ):
            r_tag = update_checker.check_plugin_update(force_refresh=True)

        self.assertEqual(r_tag["installerUrl"], "")
        self.assertEqual(r_tag["installerName"], "")
        self.assertFalse(r_tag["hasUpdaterManifest"])
        update_checker.clear_update_cache()


if __name__ == "__main__":
    unittest.main()

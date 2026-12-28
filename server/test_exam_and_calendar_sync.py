"""
考风考纪同步答题、考试日历导出、纯 Python QR SVG 与局域网扫码直导全量单元测试
（全量 mock 上游 URP 请求，绝不向真实 zhjw.scu.edu.cn 提交 tijiao，绝不修改真实凭据）
"""
import base64
import datetime
import re
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
from fastapi.testclient import TestClient

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import state
from app import app
from auth_security import get_secret_token
from calendar_exporter import (
    append_vevents_to_ics,
    build_exam_vevent_lines,
    generate_exams_ics,
    generate_ics,
    parse_exam_time_range,
)
from crypto_store import CredentialStore
from lan_calendar_share import LanCalendarShareManager, lan_share_manager
from qr_svg import encode_qr_matrix, render_qr_svg, render_qr_svg_data_url
from urp_client import SCUUrpClient


class _FakeResp:
    def __init__(self, *, text: str = "", json_data=None, status_code: int = 200, url: str = "http://zhjw.scu.edu.cn"):
        self.text = text
        self._json_data = json_data
        self.status_code = status_code
        self.url = url

    def json(self):
        if self._json_data is None:
            raise ValueError("No JSON")
        return self._json_data

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


SAMPLE_QUIZ_HTML = """
<html><body>
  <input type="hidden" id="tokenValue" value="tok_init_12345" />
  <h4 class="header">考风考纪测试</h4>
  <script>
    $.ajax({ url: "/student/examinationManagement/examPlan/getRandomQuestions" });
    $.ajax({ url: "/student/examinationManagement/examPlan/tijiao" });
  </script>
</body></html>
"""

SAMPLE_QUIZ_JSON = {
    "tmzs": 3,
    "st": [
        [
            "以下哪种情况的学生不得参加补考？",
            "2",
            "<div>《四川大学本科生考试工作管理办法》第二十七条：因违纪作弊、取消期末考试资格、缺考者不得参加补考。</div>",
            "Q_MULTI_1",
        ],
        [
            "期中、期末、缓补考试期间，考生迟到多少分钟及以上者，不得参加考试。",
            "1",
            "《四川大学考场规则》第四条：考生迟到30分钟及以上者，不得参加考试。",
            "Q_SINGLE_2",
        ],
        [
            "某考生在闭卷考试中夹带小抄，这种情形将被给予什么处分？",
            "1",
            "<div>《处分规定》第十二条：有下列作弊情形之一者，给予留校察看处分：夹带与考试课程有关的内容。</div>",
            "Q_SINGLE_3",
        ],
    ],
    "xx": [
        ["Q_MULTI_1", "A", "取消期末考试资格", 0],
        ["Q_MULTI_1", "B", "违纪作弊", 0],
        ["Q_MULTI_1", "C", "正常缓考", "0"],
        ["Q_MULTI_1", "D", "缺考", 0],
        ["Q_SINGLE_2", "A", "15", "0"],
        ["Q_SINGLE_2", "B", "20", "0"],
        ["Q_SINGLE_2", "C", "30", 0],
        ["Q_SINGLE_2", "D", "45", "0"],
        ["Q_SINGLE_3", "A", "警告", "0"],
        ["Q_SINGLE_3", "B", "记过", "0"],
        ["Q_SINGLE_3", "C", "留校察看", 0],
        ["Q_SINGLE_3", "D", "开除学籍", "0"],
    ],
}

SAMPLE_UNLOCKED_HTML = "<html><body><div>个人考试安排</div></body></html>"
SAMPLE_TIMELINE_UNLOCKED_HTML = """
<html><body>
<div id="timeline-1">
  <div class="timeline-container">
    <div class="timeline-label"><span class="label"><b>2026-2027学年秋</b></span></div>
    <div class="timeline-items">
      <div class="timeline-item clearfix">
        <div class="timeline-info"><font>20270104</font></div>
        <div class="widget-box">
          <div class="widget-header"><h5 class="widget-title smaller">（603196020-14）学术英语写作-1</h5></div>
          <div class="widget-body"><div class="widget-main">
            <div class="watermark-container"><div class="watermark-inner"><div class="watermark-text">20261214181843</div></div></div>
            考试名称:&nbsp;期末考试</br>
            考试时间:&nbsp; 19周&nbsp; 2027-01-04 &nbsp; 星期一 &nbsp;10:30-12:30 </br>
            地点:&nbsp;江安&nbsp;综合楼C座&nbsp;C307</br>
            座位号:&nbsp;126</br>
            准考证号:&nbsp; </br>
            <span style='color: red;'>考试提示信息：&nbsp;无</span>
          </div></div>
        </div>
      </div>
      <div class="timeline-item clearfix">
        <div class="timeline-info"><font>20270108</font></div>
        <div class="widget-box">
          <div class="widget-header"><h5 class="widget-title smaller">（202566030-01）光学（强基班）</h5></div>
          <div class="widget-body"><div class="widget-main">
            考试名称:&nbsp;期末考试</br>
            考试时间:&nbsp; 19周&nbsp; 2027-01-08 &nbsp; 星期五 &nbsp;16:30-18:30 </br>
            地点:&nbsp;江安&nbsp;一教B座&nbsp;B105</br>
            座位号:&nbsp;17</br>
            准考证号:&nbsp;ZK2027001</br>
            <span style='color: red;'>考试提示信息：&nbsp;可携带无编程功能计算器</span>
          </div></div>
        </div>
      </div>
    </div>
  </div>
  <h4 class="header smaller lighter grey">未安排具体考试时间的课程，详见备注</h4>
</div>
<div id="timeline-2" class="hide"></div>
</body></html>
"""
SAMPLE_EXAMS_DETAIL = {
    "list": [
        {
            "kcm": "量子力学",
            "kssj": "2026-12-29 14:30-16:30",
            "ksdd": "望江一教102",
            "zwh": "18",
            "status": "已排考",
        },
        {
            "kcm": "热力学与统计物理",
            "kssj": "2027-01-04 09:00 ~ 11:00",
            "ksdd": "江安综B204",
            "zwh": "07",
            "status": "已排考",
        },
    ]
}


def _rasterize_qr_svg_to_gray(svg_text: str) -> np.ndarray:
    """直接从生成的 SVG XML <svg> viewBox 与 <path d="M...h...v...h-...z"> 光栅化为 OpenCV 灰度图"""
    m_vb = re.search(r'viewBox="0 0 (\d+) (\d+)"', svg_text)
    assert m_vb is not None, "SVG 缺少 viewBox"
    w, h = int(m_vb.group(1)), int(m_vb.group(2))
    img = np.full((h, w), 255, dtype=np.uint8)
    m_path = re.search(r'<path d="([^"]+)"', svg_text)
    assert m_path is not None, "SVG 缺少 path"
    for x, y, rw, rh in re.findall(r"M(\d+) (\d+)h(\d+)v(\d+)h-\d+z", m_path.group(1)):
        xi, yi, wi, hi = int(x), int(y), int(rw), int(rh)
        img[yi:yi + hi, xi:xi + wi] = 0
    return img


class TestExamQuizProtocol(unittest.TestCase):
    def test_quiz_detection_parsing_and_fallback_inference(self):
        client = SCUUrpClient("2024141400001", "dummy")

        def fake_req(method, path, **kwargs):
            if method == "GET" and path.startswith("/student/examinationManagement/examPlan/index"):
                return _FakeResp(text=SAMPLE_QUIZ_HTML)
            if method == "POST" and path == "/student/examinationManagement/examPlan/getRandomQuestions":
                return _FakeResp(json_data=SAMPLE_QUIZ_JSON)
            raise AssertionError(f"Unexpected call: {method} {path}")

        with patch.object(client, "request", side_effect=fake_req):
            res = client.get_exams()

        self.assertTrue(res["quizRequired"])
        self.assertEqual(res["totalExams"], 0)
        quiz = res["quiz"]
        self.assertEqual(quiz["tokenValue"], "tok_init_12345")
        self.assertEqual(quiz["totalQuestions"], 3)

        q0, q1, q2 = quiz["questions"]
        self.assertEqual(q0["type"], "multiple")
        self.assertEqual(q0["recommendedAnswers"], ["A", "B", "D"])
        self.assertNotIn("<div>", q0["tip"])
        self.assertIn("第二十七条", q0["tip"])
        self.assertEqual(q1["type"], "single")
        self.assertEqual(q1["recommendedAnswers"], ["C"])
        self.assertEqual(q2["recommendedAnswers"], ["C"])

        # 验证兜底规则推断（当教务处将 x[3] 全部改为字符串 "0" 时）
        fallback_rec_2 = client._infer_quiz_recommended_answers(
            q1["stem"],
            "single",
            q1["tip"],
            [[q1["id"], "A", "15", "0"], [q1["id"], "C", "30", "0"]],
        )
        self.assertEqual(fallback_rec_2, ["C"])

        fallback_rec_3 = client._infer_quiz_recommended_answers(
            q2["stem"],
            "single",
            q2["tip"],
            [[q2["id"], "B", "记过", "0"], [q2["id"], "C", "留校察看", "0"]],
        )
        self.assertEqual(fallback_rec_3, ["C"])

    def test_quiz_submit_order_failure_expired_and_unlock(self):
        client = SCUUrpClient("2024141400001", "dummy")
        stage = {"unlocked": False, "posted": []}

        def fake_req(method, path, **kwargs):
            if method == "GET" and path.startswith("/student/examinationManagement/examPlan/index"):
                return _FakeResp(text=SAMPLE_UNLOCKED_HTML if stage["unlocked"] else SAMPLE_QUIZ_HTML)
            if method == "POST" and path == "/student/examinationManagement/examPlan/getRandomQuestions":
                return _FakeResp(json_data=SAMPLE_QUIZ_JSON)
            if method == "GET" and path.startswith("/student/examinationManagement/examPlan/detail"):
                return _FakeResp(json_data=SAMPLE_EXAMS_DETAIL)
            if method == "POST" and path == "/student/examinationManagement/examPlan/tijiao":
                data = kwargs.get("data") or {}
                stage["posted"].append(data)
                if data["tokenValue"] == "tok_init_12345":
                    # 第一次故意返回答案错误并刷新 token
                    return _FakeResp(json_data={"data": {"result": "回答错误，请重新作答", "token": "tok_retry_678"}})
                if data["tokenValue"] == "tok_retry_678":
                    # 第二次返回过期
                    return _FakeResp(json_data={"data": {"result": "/logout", "token": ""}})
                # 第三次通过
                stage["unlocked"] = True
                return _FakeResp(json_data={"data": {"result": "ok", "token": "tok_done"}})
            raise AssertionError(f"Unexpected call: {method} {path}")

        with patch.object(client, "request", side_effect=fake_req):
            client.get_exams()

            # 手动传乱序多选答案，验证仍严格按 A,B,D 原始选项顺序拼接 das
            r_fail = client.submit_exam_discipline_quiz(
                answers={"Q_MULTI_1": ["D", "A", "B"], "Q_SINGLE_2": ["C"], "Q_SINGLE_3": ["C"]},
                auto_fill=False,
            )
            self.assertFalse(r_fail["passed"])
            self.assertFalse(r_fail["expired"])
            self.assertEqual(r_fail["tokenValue"], "tok_retry_678")
            self.assertEqual(stage["posted"][0]["das"], "A,B,D,C,C")

            # 过期重抽
            r_exp = client.submit_exam_discipline_quiz(auto_fill=True)
            self.assertFalse(r_exp["passed"])
            self.assertTrue(r_exp["expired"])
            self.assertIsNotNone(r_exp["quiz"])

            # 传入刷新后的 token 提交并解锁
            r_ok = client.submit_exam_discipline_quiz(token_value="tok_fresh_999", auto_fill=True)
            self.assertTrue(r_ok["passed"])
            self.assertFalse(r_ok["quizRequired"])
            self.assertEqual(len(r_ok["exams"]), 2)
            self.assertEqual(r_ok["exams"][0]["courseName"], "量子力学")

    def test_request_merges_custom_headers_without_type_error(self):
        """回归测试：直接走真实 SCUUrpClient.request，确保传 headers=/timeout= 不会触发重复关键字参数错误"""
        client = SCUUrpClient("2024141400001", "dummy")
        captured_headers = []
        stage = {"unlocked": False}

        def fake_session_request(method, url, *, headers=None, timeout=None, **kwargs):
            captured_headers.append((method, url, dict(headers or {}), timeout))
            if "/examPlan/index" in url:
                return _FakeResp(text=SAMPLE_UNLOCKED_HTML if stage["unlocked"] else SAMPLE_QUIZ_HTML)
            if "/examPlan/getRandomQuestions" in url:
                return _FakeResp(json_data=SAMPLE_QUIZ_JSON)
            if "/examPlan/tijiao" in url:
                stage["unlocked"] = True
                return _FakeResp(json_data={"data": {"result": "ok", "token": "tok_ok"}})
            if "/examPlan/detail" in url:
                return _FakeResp(json_data=SAMPLE_EXAMS_DETAIL)
            raise AssertionError(f"Unexpected url: {method} {url}")

        with patch.object(client.session, "request", side_effect=fake_session_request):
            # 1. 验证显式传入 headers 和 timeout 正常合并且不抛 TypeError
            r_custom = client.request(
                "GET",
                "/student/examinationManagement/examPlan/index",
                headers={"X-Custom-Probe": "1"},
                timeout=9,
            )
            self.assertEqual(r_custom.status_code, 200)
            self.assertEqual(captured_headers[-1][2].get("X-Custom-Probe"), "1")
            self.assertEqual(captured_headers[-1][2].get("X-Requested-With"), "XMLHttpRequest")
            self.assertEqual(captured_headers[-1][3], (3.05, 9.0))

            # 2. 完整跑通 get_exams -> submit_exam_discipline_quiz 真实 request() 链路
            quiz_res = client.get_exams()
            self.assertTrue(quiz_res["quizRequired"])
            submit_res = client.submit_exam_discipline_quiz(auto_fill=True)
            self.assertTrue(submit_res["passed"])
            self.assertEqual(len(submit_res["exams"]), 2)

    def test_parse_exams_from_timeline_html_and_prefer_over_detail(self):
        """验证解锁后优先解析 /examPlan/index 的 UTF-8 #timeline-1 时间轴 HTML，绕过 /detail 问号乱码"""
        client = SCUUrpClient("2024141400001", "dummy")

        def fake_session_request(method, url, *, headers=None, timeout=None, **kwargs):
            if "/examPlan/index" in url:
                return _FakeResp(text=SAMPLE_TIMELINE_UNLOCKED_HTML)
            raise AssertionError(f"命中时间轴 HTML 时不应再请求 /detail: {method} {url}")

        with patch.object(client.session, "request", side_effect=fake_session_request):
            res = client.get_exams()

        self.assertFalse(res["quizRequired"])
        self.assertEqual(res["totalExams"], 2)
        ex0, ex1 = res["exams"]
        self.assertEqual(ex0["courseName"], "学术英语写作-1")
        self.assertEqual(ex0["courseCode"], "603196020")
        self.assertEqual(ex0["unitNumber"], "14")
        self.assertEqual(ex0["termName"], "2026-2027学年秋")
        self.assertEqual(ex0["examName"], "期末考试")
        self.assertEqual(ex0["examTime"], "19周 2027-01-04 星期一 10:30-12:30")
        self.assertEqual(ex0["location"], "江安 综合楼C座 C307")
        self.assertEqual(ex0["seatNumber"], "126")
        self.assertEqual(ex0["examTip"], "")

        self.assertEqual(ex1["courseName"], "光学（强基班）")
        self.assertEqual(ex1["seatNumber"], "17")
        self.assertEqual(ex1["admissionNumber"], "ZK2027001")
        self.assertEqual(ex1["examTip"], "可携带无编程功能计算器")

        # 确认生成 ICS 可正确解析时间并带上座位与提示
        ics_text, cnt, skipped = generate_exams_ics(res["exams"], include_past=True)
        self.assertEqual(cnt, 2)
        self.assertEqual(skipped, 0)
        self.assertIn("SUMMARY:【考试】学术英语写作-1（座号 126）", ics_text)
        self.assertIn("可携带无编程功能计算器", ics_text)


class TestExamCalendarExporter(unittest.TestCase):
    def test_parse_exam_time_formats(self):
        r1 = parse_exam_time_range("2026-12-29 14:30-16:30")
        self.assertEqual(r1, (datetime.datetime(2026, 12, 29, 14, 30), datetime.datetime(2026, 12, 29, 16, 30)))

        r2 = parse_exam_time_range("2027年01月04日 09:00 ~ 11:00")
        self.assertEqual(r2, (datetime.datetime(2027, 1, 4, 9, 0), datetime.datetime(2027, 1, 4, 11, 0)))

        r3 = parse_exam_time_range("2027/01/05 19:00 ~ 2027/01/05 21:00")
        self.assertEqual(r3, (datetime.datetime(2027, 1, 5, 19, 0), datetime.datetime(2027, 1, 5, 21, 0)))

        r4 = parse_exam_time_range("2027-01-06 08:30")
        self.assertEqual(r4, (datetime.datetime(2027, 1, 6, 8, 30), datetime.datetime(2027, 1, 6, 10, 30)))

        self.assertIsNone(parse_exam_time_range("时间待定"))

    def test_generate_exams_ics_and_merge_with_schedule(self):
        exams = [
            {
                "courseName": "高等数学(I)",
                "examTime": "2026-12-01 09:00-11:00",
                "location": "江安一教A101",
                "seatNumber": "12",
            },
            {
                "courseName": "量子力学",
                "examTime": "2026-12-29 14:30-16:30",
                "location": "望江一教102",
                "seatNumber": "18",
            },
            {
                "courseName": "体育测试",
                "examTime": "时间待定",
                "location": "操场",
                "seatNumber": "",
            },
        ]
        now_dt = datetime.datetime(2026, 12, 14, 17, 0)
        ics_text, exported_cnt, skipped_cnt = generate_exams_ics(
            exams,
            alarm_minutes_list=[1440, 60],
            include_past=False,
            now_dt=now_dt,
        )
        self.assertEqual(exported_cnt, 1)
        self.assertEqual(skipped_cnt, 2)
        self.assertIn("SUMMARY:【考试】量子力学（座号 18）", ics_text)
        self.assertIn("TRIGGER:-PT1440M", ics_text)
        self.assertIn("TRIGGER:-PT60M", ics_text)
        self.assertIn("DTSTART;TZID=Asia/Shanghai:20261229T143000", ics_text)

        # 课表 + 考试合并导出
        schedule_data = {
            "semesterId": "2026-2027-1",
            "courses": [
                {
                    "name": "大学物理",
                    "teacher": "张教授",
                    "property": "必修",
                    "credit": 3.0,
                    "courseNumber": "202001",
                    "unitNumber": "01",
                    "schedules": [
                        {
                            "day": 1,
                            "startSession": 1,
                            "continuingSessions": 2,
                            "campus": "江安",
                            "building": "一教A座",
                            "classroom": "A201",
                            "weeks": [1, 2],
                            "weekDescription": "1-2周",
                        }
                    ],
                }
            ],
        }
        base_ics, base_cnt = generate_ics(schedule_data, start_monday_str="2026-08-31", alarm_minutes=15)
        exam_lines, exam_cnt, _ = build_exam_vevent_lines(exams, alarm_minutes_list=[120, 30], include_past=True)
        merged_ics = append_vevents_to_ics(base_ics, exam_lines, new_calendar_name="川大课表与考试")
        self.assertEqual(base_cnt, 2)
        self.assertEqual(exam_cnt, 2)
        self.assertIn("X-WR-CALNAME:川大课表与考试", merged_ics)
        self.assertEqual(merged_ics.count("BEGIN:VEVENT"), 4)
        self.assertTrue(merged_ics.endswith("END:VCALENDAR"))


class TestQrSvgAndLanShare(unittest.TestCase):
    def test_qr_svg_roundtrip_with_opencv_decoder(self):
        detector = cv2.QRCodeDetector()
        payloads = [
            "http://192.168.1.23:54321/c/AbCdEf123456",
            "http://10.132.45.67:61234/c/token_xyz_0987/scu_schedule_exams_2026-08-31.ics",
            "http://172.20.10.2:49152/c/long_token_1234567890_abcdefghijklmnopqrstuvwxyz_0123456789_ABCDEFGHIJK",
        ]
        for url in payloads:
            matrix = encode_qr_matrix(url, ec_level="M")
            self.assertEqual(len(matrix), len(matrix[0]))
            svg = render_qr_svg(url, ec_level="M", quiet_zone=4, module_size=6)
            gray = _rasterize_qr_svg_to_gray(svg)
            decoded, points, _ = detector.detectAndDecode(gray)
            self.assertIsNotNone(points)
            self.assertEqual(decoded, url, f"QR 解码结果与原文不一致: {url}")

            data_url = render_qr_svg_data_url(url)
            self.assertTrue(data_url.startswith("data:image/svg+xml;base64,"))
            raw_svg = base64.b64decode(data_url.split(",", 1)[1]).decode("utf-8")
            self.assertEqual(raw_svg, svg)

    def test_lan_calendar_share_http_server_and_lifecycle(self):
        mgr = LanCalendarShareManager(ttl_seconds=120)
        self.addCleanup(mgr.shutdown)

        ics_sample = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nSUMMARY:Test\r\nEND:VCALENDAR"
        share = mgr.create_share(
            ics_text=ics_sample,
            filename="scu_exams.ics",
            event_count=2,
            title="四川大学考试日程同步",
        )
        token = share["token"]
        port = share["port"]
        self.assertGreater(port, 0)
        self.assertTrue(share["qrSvgDataUrl"].startswith("data:image/svg+xml;base64,"))

        # 用 127.0.0.1 直连本地绑定 0.0.0.0 的随机端口验证真实 HTTP 响应
        landing_url = f"http://127.0.0.1:{port}/c/{token}"
        with urllib.request.urlopen(landing_url, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            html_body = resp.read().decode("utf-8")
            self.assertIn("一键导入手机系统日历", html_body)
            self.assertIn("2 条", html_body)

        ics_url = f"http://127.0.0.1:{port}/c/{token}/scu_exams.ics"
        # 验证 Android UA 返回 attachment
        req_android = urllib.request.Request(ics_url, headers={"User-Agent": "Mozilla/5.0 (Linux; Android 14)"})
        with urllib.request.urlopen(req_android, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn("text/calendar", resp.headers.get("Content-Type", ""))
            self.assertTrue(resp.headers.get("Content-Disposition", "").startswith("attachment;"))
            self.assertEqual(resp.read().decode("utf-8"), ics_sample)

        # 验证 iPhone Safari UA 返回 inline 以便直拉系统日历添加弹窗
        req_ios = urllib.request.Request(
            ics_url,
            headers={"User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1"},
        )
        with urllib.request.urlopen(req_ios, timeout=5) as resp:
            self.assertTrue(resp.headers.get("Content-Disposition", "").startswith("inline;"))

        # 非法路径应返回 404
        with self.assertRaises(urllib.error.HTTPError) as ctx_404:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status", timeout=5)
        self.assertEqual(ctx_404.exception.code, 404)

        # 切换 IP 测试
        if share["candidateIps"]:
            target_ip = share["candidateIps"][-1]["ip"]
            switched = mgr.switch_ip(token, target_ip)
            self.assertIsNotNone(switched)
            self.assertEqual(switched["selectedIp"], target_ip)
            self.assertIn(target_ip, switched["url"])

        # 撤销后访问应 404
        self.assertTrue(mgr.revoke_share(token))
        with self.assertRaises(urllib.error.HTTPError) as ctx_revoked:
            urllib.request.urlopen(landing_url, timeout=5)
        self.assertEqual(ctx_revoked.exception.code, 404)


class TestAcademicExamAndShareRoutes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="scu_exam_route_test_")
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
        lan_share_manager.shutdown()
        state.api_cache.invalidate()
        state.CUSTOM_EXAMS_FILE = cls._orig_custom_exams_file
        state.set_cred_store(cls._orig_cred_store)
        cls._tmpdir.cleanup()

    def setUp(self):
        state.api_cache.invalidate()
        state.save_custom_exams([])
        state.client.is_logged_in = True
        with state.client._exam_quiz_lock:
            state.client._exam_quiz_state = None

    def tearDown(self):
        lan_share_manager.shutdown()
        state.api_cache.invalidate()

    def test_exam_quiz_and_export_and_lan_share_routes(self):
        stage = {"unlocked": False}

        def fake_req(method, path, **kwargs):
            if method == "GET" and path.startswith("/student/examinationManagement/examPlan/index"):
                return _FakeResp(text=SAMPLE_UNLOCKED_HTML if stage["unlocked"] else SAMPLE_QUIZ_HTML)
            if method == "POST" and path == "/student/examinationManagement/examPlan/getRandomQuestions":
                return _FakeResp(json_data=SAMPLE_QUIZ_JSON)
            if method == "POST" and path == "/student/examinationManagement/examPlan/tijiao":
                stage["unlocked"] = True
                return _FakeResp(json_data={"data": {"result": "ok", "token": "tok_ok"}})
            if method == "GET" and path.startswith("/student/examinationManagement/examPlan/detail"):
                return _FakeResp(json_data=SAMPLE_EXAMS_DETAIL)
            raise AssertionError(f"Unexpected call: {method} {path}")

        sample_schedule = {
            "semesterId": "2026-2027-1",
            "firstMondayDate": "2026-08-31",
            "courses": [
                {
                    "name": "量子力学",
                    "teacher": "李教授",
                    "property": "必修",
                    "credit": 4.0,
                    "courseNumber": "202052030",
                    "unitNumber": "01",
                    "schedules": [
                        {
                            "day": 2,
                            "startSession": 3,
                            "continuingSessions": 2,
                            "campus": "望江",
                            "building": "一教",
                            "classroom": "102",
                            "weeks": [1, 2],
                            "weekDescription": "1-2周",
                        }
                    ],
                }
            ],
        }

        with patch.object(state, "ensure_authenticated", return_value=True), \
             patch.object(state.client, "request", side_effect=fake_req), \
             patch.object(state.client, "get_schedule", return_value=sample_schedule):

            # 1. 未答题时 /api/exams 返回 quizRequired=True 且不写入缓存
            r1 = self.api.get("/api/exams", headers=self.headers)
            self.assertEqual(r1.status_code, 200)
            d1 = r1.json()
            self.assertTrue(d1["quizRequired"])
            self.assertIsNone(state.api_cache.get("exams", ttl_seconds=300))

            # 未解锁时导出考试应返回 409
            r_locked = self.api.post("/api/exams/export-ics", json={}, headers=self.headers)
            self.assertEqual(r_locked.status_code, 409)

            # 2. 提交考风考纪测试（一键智能作答）
            r_sub = self.api.post(
                "/api/exams/discipline-quiz/submit",
                json={"autoFill": True},
                headers=self.headers,
            )
            self.assertEqual(r_sub.status_code, 200)
            d_sub = r_sub.json()
            self.assertTrue(d_sub["passed"])
            self.assertFalse(d_sub["quizRequired"])
            self.assertEqual(len(d_sub["exams"]), 2)
            # 解锁后应已写入缓存
            self.assertIsNotNone(state.api_cache.get("exams", ttl_seconds=300))

            # 3. 导出考试 .ics
            r_ics = self.api.post(
                "/api/exams/export-ics",
                json={"alarmMinutesList": [1440, 60], "includePast": True, "download": True},
                headers=self.headers,
            )
            self.assertEqual(r_ics.status_code, 200)
            self.assertIn("text/calendar", r_ics.headers.get("content-type", ""))
            self.assertIn("【考试】量子力学（座号 18）", r_ics.text)

            # 4. 课表 + 考试合并导出
            r_comb = self.api.post(
                "/api/schedule/export-ics",
                json={"startDate": "2026-08-31", "alarmMinutes": 15, "includeExams": True, "includePastExams": True},
                headers=self.headers,
            )
            self.assertEqual(r_comb.status_code, 200)
            d_comb = r_comb.json()
            self.assertEqual(d_comb["includedExamCount"], 2)
            self.assertEqual(d_comb["eventCount"], 4)

            # 5. 生成与撤销局域网扫码分享
            r_share = self.api.post(
                "/api/calendar/lan-share",
                json={"kind": "exams", "includePast": True, "examAlarmMinutesList": [1440, 60]},
                headers=self.headers,
            )
            self.assertEqual(r_share.status_code, 200)
            d_share = r_share.json()
            self.assertTrue(d_share["success"])
            self.assertEqual(d_share["eventCount"], 2)
            self.assertTrue(d_share["qrSvgDataUrl"].startswith("data:image/svg+xml;base64,"))

            r_del = self.api.delete(f"/api/calendar/lan-share/{d_share['token']}", headers=self.headers)
            self.assertEqual(r_del.status_code, 200)
            self.assertTrue(r_del.json()["revoked"])

    def test_custom_exams_crud_merge_and_calendar_export(self):
        """验证自主安排考试的增删改查、必填校验、与官方考试合并以及同步日历/扫码导出"""
        def fake_req(method, path, **kwargs):
            if method == "GET" and path.startswith("/student/examinationManagement/examPlan/index"):
                return _FakeResp(text=SAMPLE_TIMELINE_UNLOCKED_HTML)
            raise AssertionError(f"Unexpected call: {method} {path}")

        with patch.object(state, "ensure_authenticated", return_value=True), \
             patch.object(state.client, "request", side_effect=fake_req):

            # 1. 空课程名校验返回 400
            r_bad = self.api.post(
                "/api/exams/custom",
                json={"courseName": "   ", "examDate": "2027-01-10"},
                headers=self.headers,
            )
            self.assertEqual(r_bad.status_code, 400)

            # 2. 新增自主考试
            r_add = self.api.post(
                "/api/exams/custom",
                json={
                    "courseName": "普通物理实验",
                    "examName": "实验考核",
                    "examDate": "2027-01-10",
                    "startTime": "09:00",
                    "endTime": "11:00",
                    "location": "江安 二基楼B301",
                    "seatNumber": "09",
                    "examTip": "开卷，可携带实验报告",
                },
                headers=self.headers,
            )
            self.assertEqual(r_add.status_code, 200)
            d_add = r_add.json()
            self.assertTrue(d_add["success"])
            custom_id = d_add["exam"]["id"]
            self.assertTrue(d_add["exam"]["isCustom"])
            self.assertEqual(d_add["exam"]["examTime"], "2027-01-10 09:00-11:00")

            # 3. 查询列表应包含官方(2门) + 自主(1门) = 3门
            r_list = self.api.get("/api/exams", headers=self.headers)
            self.assertEqual(r_list.status_code, 200)
            d_list = r_list.json()
            self.assertEqual(d_list["totalExams"], 3)
            self.assertEqual(d_list["officialCount"], 2)
            self.assertEqual(d_list["customCount"], 1)

            # 4. 按 id 编辑自主考试
            r_edit = self.api.post(
                "/api/exams/custom",
                json={
                    "id": custom_id,
                    "courseName": "普通物理实验（修订）",
                    "examName": "自主安排",
                    "examDate": "2027-01-11",
                    "startTime": "14:00",
                    "endTime": "16:00",
                    "location": "江安 二基楼B302",
                    "seatNumber": "15",
                },
                headers=self.headers,
            )
            self.assertEqual(r_edit.status_code, 200)
            self.assertEqual(len(r_edit.json()["customExams"]), 1)
            self.assertEqual(r_edit.json()["exam"]["courseName"], "普通物理实验（修订）")

            # 5. 导出 .ics 与扫码分享应自动包含自主考试 (共 3 场)
            r_ics = self.api.post(
                "/api/exams/export-ics",
                json={"alarmMinutesList": [1440, 60], "includePast": True, "download": True},
                headers=self.headers,
            )
            self.assertEqual(r_ics.status_code, 200)
            self.assertIn("【考试】普通物理实验（修订）（座号 15）", r_ics.text)

            r_share = self.api.post(
                "/api/calendar/lan-share",
                json={"kind": "exams", "includePast": True},
                headers=self.headers,
            )
            self.assertEqual(r_share.status_code, 200)
            self.assertEqual(r_share.json()["eventCount"], 3)
            self.api.delete(f"/api/calendar/lan-share/{r_share.json()['token']}", headers=self.headers)

            # 6. 删除后立即反映到 /api/exams (仅剩官方 2 门)
            r_del = self.api.delete(f"/api/exams/custom/{custom_id}", headers=self.headers)
            self.assertEqual(r_del.status_code, 200)
            self.assertTrue(r_del.json()["deleted"])

            r_after = self.api.get("/api/exams", headers=self.headers)
            self.assertEqual(r_after.status_code, 200)
            self.assertEqual(r_after.json()["totalExams"], 2)
            self.assertEqual(r_after.json()["customCount"], 0)


if __name__ == "__main__":
    unittest.main()

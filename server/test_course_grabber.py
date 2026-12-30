"""
SCU 智能选课与抢课引擎专项自动化回归测试：
1. 异步结果轮询 (/student/courseSelect/selectResult/query) 精准还原真实报错（不再被限制文案误导）
2. 不可重试硬性校验错误（时间冲突、院系/专业限制、已选/已修、规则上限）首次即自动取消，绝不死循环
3. 多任务队列隔离与多门提交 Token 刷新
4. 课余量不足 (SEATS_FULL) 不误触发熔断；验证码/Token 临时错误 (RETRYABLE) 达到上限正常熔断
5. 预选抽签阶段（负余量、ignore_seats_limit、非 001 预选状态码）支持
6. 多时段排课合并去重、实时选课结果快照与课表回退、一键重排队
"""
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from course_grabber import (
    CAPTCHA_SUBMIT_DELAY_RANGE,
    CourseGrabberManager,
    CourseItem,
    ERROR_CATEGORY_LABELS,
    GrabOutcomeKind,
    GrabStatus,
    PHASE_META,
    SELECT_CONTEXT_TTL_SECONDS,
    _looks_like_course_code,
    parse_kclbdm_options_from_html,
    resolve_course_property,
)


class _DummyResp:
    def __init__(self, json_data=None, text="", content=b"", status_code=200, url=""):
        self._json = json_data
        if text:
            self.text = text
        elif json_data is not None:
            self.text = json.dumps(json_data, ensure_ascii=False)
        else:
            self.text = ""
        self.content = content or self.text.encode("utf-8")
        self.status_code = status_code
        self.url = url

    def json(self):
        if self._json is not None:
            return self._json
        return json.loads(self.text)


class _DummyOcr:
    def __init__(self, code="abcd"):
        self.code = code

    def classification(self, _bytes):
        return self.code


class _DummySession:
    def __init__(self, get_handler, post_handler):
        self._get = get_handler
        self._post = post_handler

    def get(self, url, **kwargs):
        return self._get(url, **kwargs)

    def post(self, url, data=None, **kwargs):
        return self._post(url, data=data or {}, **kwargs)


class _DummyUrpClient:
    def __init__(self, session, username="2024141460001"):
        self.session = session
        self.username = username
        self.is_logged_in = True

    def verify_session_alive(self):
        return True

    def keep_alive(self):
        return True


def _make_course(
    course_id="202276010",
    seq_no="01",
    name="创新能力实践(1)",
    seats_free=5,
    restriction="允许院系专业 物理学院物理学（强基计划） 物理学院物理学（拔尖计划） 允许修读类型 主修 ;",
):
    return CourseItem(
        course_id=course_id,
        seq_no=seq_no,
        name=name,
        teacher="张三",
        seats_free=seats_free,
        capacity=30,
        classroom="江安一教A101",
        plan_id="2026-2027-1-1",
        schedule="周一 第3-4节 1-16周",
        credit=1.0,
        campus="江安",
        restriction=restriction,
        schedules=[{
            "day": 1,
            "startSession": 3,
            "continuingSessions": 2,
            "weeks": list(range(1, 17)),
            "weekDescription": "1-16周",
            "campus": "江安",
            "building": "一教A座",
            "classroom": "A101",
        }],
    )


class TestCourseGrabber(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix="scu_grab_unit_")
        self.gm = CourseGrabberManager(self.tmpdir.name)
        self.gm.config.sleep_time = 0.01
        self.gm.config.sleep_jitter = 0.0
        self.gm.config.max_failures = 3

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_01_async_select_result_returns_real_time_conflict(self):
        course = _make_course()
        query_calls = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input type="hidden" id="tokenValue" value="0123456789abcdef0123456789abcdef" />')

        def on_post(url, data=None, **kwargs):
            if "checkInputCodeAndSubmit" in url:
                return _DummyResp(text="ok")
            if "waitingfor" in url:
                return _DummyResp(text="<script>var redisKey = '20241414600015';</script>")
            if "selectResult/query" in url:
                query_calls["n"] += 1
                self.assertEqual(data.get("redisKey"), "20241414600015")
                if query_calls["n"] == 1:
                    return _DummyResp(json_data={"isFinish": False, "result": []})
                return _DummyResp(json_data={
                    "isFinish": True,
                    "result": ["创新能力实践(1)_01\t对不起，课程和已选课程/实验课程的上课时间冲突！"],
                })
            raise AssertionError(f"Unexpected POST: {url}")

        sess = _DummySession(on_get, on_post)
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("7x9k")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            res = self.gm.attempt_single_grab(
                session=sess,
                course=course,
                token="0123456789abcdef0123456789abcdef",
                phase="free",
                student_id="2024141460001",
            )

        self.assertFalse(res.ok)
        self.assertEqual(res.outcome, GrabOutcomeKind.FATAL_STOP)
        self.assertEqual(res.error_category, "TIME_CONFLICT")
        self.assertIn("上课时间冲突", res.message)
        self.assertNotIn("允许院系专业", res.message)
        self.assertEqual(query_calls["n"], 2)

    def test_02_fatal_errors_auto_cancel_immediately_without_retries(self):
        fatal_cases = [
            ("创新能力实践(1)_01\t对不起，课程和已选课程/实验课程的上课时间冲突！", "TIME_CONFLICT"),
            ("对不起，非本院系专业学生不允许选修该课程！", "RESTRICTION_MISMATCH"),
            ("对不起，您已经选修过该课程，不能重复选课！", "ALREADY_ENROLLED"),
            ("已超过本学期最大选课学分上限，无法继续选课！", "RULE_LIMIT"),
        ]
        for err_msg, expected_cat in fatal_cases:
            with self.subTest(expected_cat=expected_cat):
                tmpdir = tempfile.TemporaryDirectory(prefix="scu_fatal_")
                try:
                    gm = CourseGrabberManager(tmpdir.name)
                    gm.config.sleep_time = 0.01
                    gm.config.sleep_jitter = 0.0
                    gm.config.max_failures = 5

                    course = _make_course()
                    gm.add_task(course)
                    submit_count = {"n": 0}

                    def on_get(url, **kwargs):
                        if "getYzmPic" in url:
                            return _DummyResp(content=b"fakeimg")
                        return _DummyResp(text='<input id="tokenValue" value="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" />')

                    def on_post(url, data=None, **kwargs):
                        if "freeCourse/courseList" in url:
                            return _DummyResp(json_data={
                                "rwRxkZlList": [{
                                    "kch": "202276010",
                                    "kxh": "01",
                                    "kcm": "创新能力实践(1)",
                                    "bkskyl": 5,
                                    "bkskrl": 30,
                                    "zxjxjhh": "2026-2027-1-1",
                                }],
                                "yxkclist": [],
                            })
                        if "checkInputCodeAndSubmit" in url:
                            submit_count["n"] += 1
                            return _DummyResp(text="ok")
                        if "waitingfor" in url:
                            return _DummyResp(text="<input name='redisKey' value='rk_1' />")
                        if "selectResult/query" in url:
                            return _DummyResp(json_data={"isFinish": True, "result": [err_msg]})
                        return _DummyResp(text="")

                    client = _DummyUrpClient(_DummySession(on_get, on_post))
                    with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("1234")), \
                         mock.patch("course_grabber.time.sleep", return_value=None):
                        ok, _ = gm.start_engine(client)
                        self.assertTrue(ok)
                        gm._worker_thread.join(timeout=5)

                    task = gm.get_task(course.kc_id)
                    self.assertEqual(submit_count["n"], 1)
                    self.assertEqual(task.attempts, 1)
                    self.assertEqual(task.status, GrabStatus.CANCELLED)
                    self.assertTrue(task.auto_cancelled)
                    self.assertEqual(task.error_category, expected_cat)
                    self.assertIn(err_msg.replace("\t", " "), task.last_message)
                    self.assertFalse(gm.is_running)
                finally:
                    tmpdir.cleanup()

    def test_03_multi_task_queue_only_cancels_fatal_course_and_refreshes_token(self):
        course_a = _make_course(course_id="202276010", seq_no="01", name="创新能力实践(1)")
        course_b = _make_course(course_id="301001010", seq_no="02", name="量子光学导论")
        self.gm.add_task(course_a)
        self.gm.add_task(course_b)

        submitted_tokens = []
        token_seq = iter([
            "11111111111111111111111111111111",
            "22222222222222222222222222222222",
        ])

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            tok = next(token_seq, "33333333333333333333333333333333")
            return _DummyResp(text=f'<input id="tokenValue" value="{tok}" />')

        last_submitted_kc = {"val": ""}

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                kch = data.get("kch", "")
                if kch == "202276010":
                    return _DummyResp(json_data={"rwRxkZlList": [{"kch": "202276010", "kxh": "01", "kcm": "创新能力实践(1)", "bkskyl": 3, "zxjxjhh": "2026-2027-1-1"}]})
                if kch == "301001010":
                    return _DummyResp(json_data={"rwRxkZlList": [{"kch": "301001010", "kxh": "02", "kcm": "量子光学导论", "bkskyl": 2, "zxjxjhh": "2026-2027-1-1"}]})
                return _DummyResp(json_data={"yxkclist": [{"id": {"coureNumber": "301001010", "coureSequenceNumber": "02"}, "selectCourseStatusCode": "001"}]})
            if "checkInputCodeAndSubmit" in url:
                submitted_tokens.append(data.get("tokenValue"))
                last_submitted_kc["val"] = data.get("kcIds", "")
                return _DummyResp(text="ok")
            if "waitingfor" in url:
                return _DummyResp(text="var redisKey = 'rk_multi';")
            if "selectResult/query" in url:
                if "202276010" in last_submitted_kc["val"]:
                    return _DummyResp(json_data={"isFinish": True, "result": ["对不起，课程和已选课程的上课时间冲突！"]})
                return _DummyResp(json_data={"isFinish": True, "result": ["选课成功！"]})
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("wxyz")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            ok, _ = self.gm.start_engine(client)
            self.assertTrue(ok)
            self.gm._worker_thread.join(timeout=5)

        t_a = self.gm.get_task(course_a.kc_id)
        t_b = self.gm.get_task(course_b.kc_id)
        self.assertEqual(t_a.status, GrabStatus.CANCELLED)
        self.assertTrue(t_a.auto_cancelled)
        self.assertEqual(t_b.status, GrabStatus.SUCCESS)
        self.assertEqual(len(submitted_tokens), 2)
        self.assertNotEqual(submitted_tokens[0], submitted_tokens[1])

    def test_04_seats_full_does_not_trigger_circuit_breaker(self):
        course = _make_course()
        self.gm.config.max_failures = 3
        self.gm.add_task(course)
        full_count = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={"rwRxkZlList": [{"kch": "202276010", "kxh": "01", "kcm": "创新能力实践(1)", "bkskyl": 1, "zxjxjhh": "2026-2027-1-1"}]})
            if "checkInputCodeAndSubmit" in url:
                full_count["n"] += 1
                if full_count["n"] >= 5:
                    # 在第5次（已超过 max_failures=3）后主动停止，验证未被熔断为 FAILED
                    self.gm._stop_event.set()
                return _DummyResp(text="ok")
            if "waitingfor" in url:
                return _DummyResp(text="var redisKey = 'rk_full';")
            if "selectResult/query" in url:
                return _DummyResp(json_data={"isFinish": True, "result": ["对不起，该课程课余量不足！"]})
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("9999")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            self.gm.start_engine(client)
            self.gm._worker_thread.join(timeout=5)

        task = self.gm.get_task(course.kc_id)
        self.assertGreaterEqual(full_count["n"], 5)
        self.assertNotEqual(task.status, GrabStatus.FAILED)
        self.assertNotEqual(task.status, GrabStatus.CANCELLED)

    def test_05_retryable_captcha_error_triggers_circuit_breaker(self):
        course = _make_course()
        self.gm.config.max_failures = 3
        self.gm.add_task(course)
        submit_calls = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={"rwRxkZlList": [{"kch": "202276010", "kxh": "01", "kcm": "创新能力实践(1)", "bkskyl": 2, "zxjxjhh": "2026-2027-1-1"}]})
            if "checkInputCodeAndSubmit" in url:
                submit_calls["n"] += 1
                return _DummyResp(text="验证码错误")
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("0000")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            self.gm.start_engine(client)
            self.gm._worker_thread.join(timeout=5)

        task = self.gm.get_task(course.kc_id)
        self.assertEqual(submit_calls["n"], 3)
        self.assertEqual(task.status, GrabStatus.FAILED)
        self.assertFalse(task.auto_cancelled)

    def test_06_lottery_preselection_negative_seats_and_non_001_status(self):
        # 用例 A: 开启 ignore_seats_limit 时，bkskyl = -15 (预选超选池) 提交并识别 002 (预选中)
        self.gm.config.ignore_seats_limit = True
        course = _make_course(seats_free=-15)
        self.gm.add_task(course)

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="cccccccccccccccccccccccccccccccc" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                if data.get("kch") == "202276010":
                    return _DummyResp(json_data={"rwRxkZlList": [{"kch": "202276010", "kxh": "01", "kcm": "创新能力实践(1)", "bkskyl": -15, "bkskrl": 30, "zxjxjhh": "2026-2027-1-1"}]})
                return _DummyResp(json_data={
                    "yxkclist": [{
                        "id": {"coureNumber": "202276010", "coureSequenceNumber": "01"},
                        "courseName": "创新能力实践(1)",
                        "selectCourseStatusCode": "002",
                        "selectCourseStatusName": "预选中",
                    }]
                })
            if "checkInputCodeAndSubmit" in url:
                return _DummyResp(text="ok")
            if "waitingfor" in url:
                return _DummyResp(text="")
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post), username="")
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("4321")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            self.gm.start_engine(client)
            self.gm._worker_thread.join(timeout=5)

        task = self.gm.get_task(course.kc_id)
        self.assertEqual(task.status, GrabStatus.SUCCESS)
        self.assertIn("预选中", task.last_message)

        # 用例 B: bkskyl = 0 且开启 ignore_seats_limit 时仍提交
        tmpdir2 = tempfile.TemporaryDirectory(prefix="scu_ignore_seats_")
        try:
            gm2 = CourseGrabberManager(tmpdir2.name)
            gm2.config.sleep_time = 0.01
            gm2.config.sleep_jitter = 0.0
            gm2.config.ignore_seats_limit = True
            c0 = _make_course(course_id="999001010", seq_no="01", name="抽签测试课", seats_free=0)
            gm2.add_task(c0)
            submitted = {"ok": False}

            def on_post_2(url, data=None, **kwargs):
                if "freeCourse/courseList" in url:
                    return _DummyResp(json_data={"rwRxkZlList": [{"kch": "999001010", "kxh": "01", "kcm": "抽签测试课", "bkskyl": 0, "zxjxjhh": "2026-2027-1-1"}]})
                if "checkInputCodeAndSubmit" in url:
                    submitted["ok"] = True
                    return _DummyResp(text="ok")
                if "waitingfor" in url:
                    return _DummyResp(text="var redisKey = 'rk_lot';")
                if "selectResult/query" in url:
                    return _DummyResp(json_data={"isFinish": True, "result": ["预选成功！"]})
                return _DummyResp(text="")

            client2 = _DummyUrpClient(_DummySession(on_get, on_post_2))
            with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("8888")), \
                 mock.patch("course_grabber.time.sleep", return_value=None):
                gm2.start_engine(client2)
                gm2._worker_thread.join(timeout=5)

            self.assertTrue(submitted["ok"])
            self.assertEqual(gm2.get_task(c0.kc_id).status, GrabStatus.SUCCESS)
        finally:
            tmpdir2.cleanup()

    def test_07_search_courses_merges_multi_slot_schedules_and_snapshot_fallback(self):
        # 1) 搜索结果多行排课合并
        def on_get(url, **kwargs):
            return _DummyResp(text="<html></html>")

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={
                    "rwRxkZlList": [
                        {
                            "kch": "202052030",
                            "kxh": "01",
                            "kcm": "量子力学",
                            "skjs": "李四",
                            "bkskyl": 2,
                            "bkskrl": 60,
                            "zxjxjhh": "2026-2027-1-1",
                            "skxq": "1",
                            "skjc": "1",
                            "cxjc": "2",
                            "zcsm": "1-16周",
                            "jasm": "综C205",
                            "xq": "03",
                        },
                        {
                            "kch": "202052030",
                            "kxh": "01",
                            "kcm": "量子力学",
                            "skjs": "李四",
                            "bkskyl": 2,
                            "bkskrl": 60,
                            "zxjxjhh": "2026-2027-1-1",
                            "skxq": "3",
                            "skjc": "3",
                            "cxjc": "2",
                            "zcsm": "1-16周",
                            "jasm": "综C205",
                            "xq": "03",
                        },
                    ],
                    "yxkclist": [
                        {
                            "id": {"coureNumber": "101001020", "coureSequenceNumber": "05", "executiveEducationPlanNumber": "2026-2027-1-1"},
                            "courseName": "大学英语(I)",
                            "attendClassTeacher": "王五*",
                            "unit": 2.0,
                            "selectCourseStatusCode": "001",
                            "timeAndPlaceList": [
                                {
                                    "classDay": 2,
                                    "classSessions": 3,
                                    "continuingSession": 2,
                                    "classWeek": "111111111111111100000000",
                                    "weekDescription": "1-16周",
                                    "campusName": "江安",
                                    "teachingBuildingName": "一教B座",
                                    "classroomName": "B203",
                                }
                            ],
                        }
                    ],
                })
            return _DummyResp(status_code=404, text="")

        sess = _DummySession(on_get, on_post)
        found = self.gm.search_courses(sess, "量子力学", phase="free")
        self.assertEqual(len(found), 1)
        self.assertEqual(len(found[0].schedules), 2)
        self.assertIn("周一 第1-2节", found[0].schedule)
        self.assertIn("周三 第3-4节", found[0].schedule)

        # 2) 已选课程快照含结构化 schedules
        snap = self.gm.get_selected_courses_snapshot(sess, phase="free", source="auto")
        self.assertEqual(snap["source"], "selection")
        self.assertEqual(snap["count"], 1)
        self.assertEqual(snap["courses"][0]["schedules"][0]["day"], 2)
        self.assertEqual(snap["courses"][0]["schedules"][0]["startSession"], 3)

        # 3) 选课关闭期间自动回退当前学期课表
        dead_sess = _DummySession(on_get, lambda url, **kw: _DummyResp(status_code=500, text="error"))
        fallback_snap = self.gm.get_selected_courses_snapshot(
            dead_sess,
            phase="free",
            source="auto",
            fallback_schedule_fn=lambda: {
                "semesterName": "2026-2027 秋季学期",
                "courses": [{
                    "name": "电动力学",
                    "courseNumber": "202041010",
                    "unitNumber": "01",
                    "teacher": "赵六",
                    "credit": 3.0,
                    "property": "必修",
                    "schedules": [{
                        "day": 4,
                        "startSession": 5,
                        "continuingSessions": 2,
                        "weeks": [1, 2, 3, 4],
                        "weekDescription": "1-4周",
                        "campus": "江安",
                        "building": "综C",
                        "classroom": "C102",
                    }],
                }],
            },
        )
        self.assertEqual(fallback_snap["source"], "semester_schedule")
        self.assertEqual(fallback_snap["count"], 1)
        self.assertEqual(fallback_snap["courses"][0]["schedules"][0]["day"], 4)

    def test_08_requeue_task_resets_auto_cancelled_state(self):
        course = _make_course()
        task = self.gm.add_task(course)
        task.status = GrabStatus.CANCELLED
        task.attempts = 1
        task.auto_cancelled = True
        task.error_category = "TIME_CONFLICT"
        task.last_message = "已自动取消抢课（上课时间冲突）"

        requeued = self.gm.requeue_task(course.kc_id)
        self.assertIsNotNone(requeued)
        self.assertEqual(requeued.status, GrabStatus.WAITING)
        self.assertEqual(requeued.attempts, 0)
        self.assertFalse(requeued.auto_cancelled)
        self.assertEqual(requeued.error_category, "")
        self.assertEqual(requeued.last_message, "")

    def test_09_extract_select_context_submits_fajhh_sj_trailing_comma_and_no_post_waitingfor(self):
        course = _make_course()
        self.gm.config.major_id = ""
        captured_submit = {}
        get_waiting_called = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            if "waitingfor" in url:
                get_waiting_called["n"] += 1
                return _DummyResp(text="<script>var redisKey = 'rk_from_get';</script>")
            if "freeCourse/index" in url:
                return _DummyResp(
                    text=(
                        '<input type="hidden" id="tokenValue" value="dddddddddddddddddddddddddddddddd" />'
                        '<input type="hidden" id="fajhh" name="fajhh" value="9182" />'
                        '<input type="hidden" name="sj" value="1_0" />'
                    )
                )
            return _DummyResp(text='<input type="hidden" id="tokenValue" value="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" />')

        def on_post(url, data=None, **kwargs):
            if "waitingfor" in url:
                raise AssertionError("绝对禁止向 waitingfor 发送 POST 污染队列状态")
            if "checkInputCodeAndSubmit" in url:
                captured_submit.update(data)
                return _DummyResp(text="ok")
            if "selectResult/query" in url:
                return _DummyResp(json_data={"isFinish": True, "result": ["选课成功！"]})
            return _DummyResp(text="")

        sess = _DummySession(on_get, on_post)
        ctx = self.gm.extract_select_context(sess, phase="free")
        self.assertEqual(ctx["fajhh"], "9182")
        self.assertEqual(ctx["sj"], "1_0")
        self.assertEqual(ctx["token"], "dddddddddddddddddddddddddddddddd")
        self.assertEqual(self.gm.config.major_id, "9182")

        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("ab12")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            # 1) 已知 student_id：直接用 20241414600015，不发 waitingfor
            res = self.gm.attempt_single_grab(
                session=sess,
                course=course,
                token=ctx["token"],
                phase="free",
                student_id="2024141460001",
                sj=ctx["sj"],
                referer=ctx["referer"],
            )
            self.assertTrue(res.ok)
            self.assertEqual(captured_submit["fajhh"], "9182")
            self.assertEqual(captured_submit["sj"], "1_0")
            self.assertTrue(captured_submit["kcms"].endswith(","))
            self.assertEqual(get_waiting_called["n"], 0)

            # 2) 未知 student_id：只读 GET waitingfor 探测 redisKey
            res2 = self.gm.attempt_single_grab(
                session=sess,
                course=course,
                token=ctx["token"],
                phase="free",
                student_id="",
                sj=ctx["sj"],
                referer=ctx["referer"],
            )
            self.assertTrue(res2.ok)
            self.assertEqual(get_waiting_called["n"], 1)

    def test_10_course_abnormal_message_auto_cancels_immediately(self):
        course = _make_course()
        self.gm.config.max_failures = 5
        self.gm.add_task(course)
        submit_calls = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(
                text=(
                    '<input type="hidden" id="tokenValue" value="ffffffffffffffffffffffffffffffff" />'
                    '<input type="hidden" id="fajhh" name="fajhh" value="9182" />'
                )
            )

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={
                    "rwRxkZlList": [{
                        "kch": "202276010",
                        "kxh": "01",
                        "kcm": "创新能力实践(1)",
                        "bkskyl": 7,
                        "zxjxjhh": "2026-2027-2-1",
                    }]
                })
            if "checkInputCodeAndSubmit" in url:
                submit_calls["n"] += 1
                return _DummyResp(text="ok")
            if "selectResult/query" in url:
                return _DummyResp(json_data={
                    "isFinish": True,
                    "result": ["202276010_01:课程异常，请联系管理员处理！"],
                })
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("5678")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            ok, _ = self.gm.start_engine(client)
            self.assertTrue(ok)
            self.gm._worker_thread.join(timeout=5)

        task = self.gm.get_task(course.kc_id)
        self.assertEqual(submit_calls["n"], 1)
        self.assertEqual(task.status, GrabStatus.CANCELLED)
        self.assertTrue(task.auto_cancelled)
        self.assertEqual(task.error_category, "COURSE_ABNORMAL")
        self.assertIn("课程异常，请联系管理员处理", task.last_message)
        self.assertFalse(self.gm.is_running)

    def test_11_campus_building_full_location_and_legacy_task_upgrade(self):
        # 1) 测试用户实际 raw 数据（xqm/kkxqm + jxlm + jasm）及同教室号不同教学楼/校区防合并
        raw_ja = {
            "zxjxjhh": "2026-2027-2-1",
            "kch": "202276010",
            "kxh": "01",
            "kcm": "创新能力实践(1)",
            "bkskyl": 7,
            "bkskrl": 22,
            "kkxqh": "03",
            "kkxqm": "江安",
            "xqm": "江安",
            "jxlm": "综合楼B座",
            "jasm": "B114",
            "zcsm": "1-16周",
            "skxq": "2",
            "skjc": "1",
            "cxjc": "2",
        }
        raw_wj = {
            "zxjxjhh": "2026-2027-2-1",
            "kch": "202276010",
            "kxh": "01",
            "kcm": "创新能力实践(1)",
            "bkskyl": 7,
            "bkskrl": 22,
            "xqm": "望江",
            "jxlm": "一教B座",
            "jasm": "B114",
            "zcsm": "1-16周",
            "skxq": "2",
            "skjc": "1",
            "cxjc": "2",
        }
        item_ja = CourseItem.from_raw(raw_ja)
        self.assertEqual(item_ja.campus, "江安")
        self.assertEqual(item_ja.classroom, "综合楼B座 B114")

        def on_get(url, **kwargs):
            return _DummyResp(text="<html></html>")

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={
                    "rwRxkZlList": [raw_ja, raw_wj],
                    "yxkclist": [{
                        "id": {"coureNumber": "202276010", "coureSequenceNumber": "01", "executiveEducationPlanNumber": "2026-2027-2-1"},
                        "courseName": "创新能力实践(1)",
                        "attendClassTeacher": "张红*",
                        "unit": 1.0,
                        "selectCourseStatusCode": "002",
                        "selectCourseStatusName": "预选中",
                        "timeAndPlaceList": [{
                            "classDay": 2,
                            "classSessions": 1,
                            "continuingSession": 2,
                            "weekDescription": "1-16周",
                            "campusName": "江安",
                            "teachingBuildingName": "综合楼B座",
                            "classroomName": "B114",
                        }],
                    }],
                })
            return _DummyResp(text="")

        sess = _DummySession(on_get, on_post)
        found = self.gm.search_courses(sess, "202276010", phase="free")
        self.assertEqual(len(found), 1)
        # 相同教室号 B114 但不同校区/教学楼不能被错误去重吞并
        self.assertEqual(len(found[0].schedules), 2)
        self.assertIn("江安", found[0].campus)
        self.assertIn("望江", found[0].campus)
        self.assertIn("综合楼B座 B114", found[0].classroom)
        self.assertIn("一教B座 B114", found[0].classroom)

        snap = self.gm.get_selected_courses_snapshot(sess, phase="free", source="selection")
        self.assertEqual(snap["courses"][0]["campus"], "江安")
        self.assertEqual(snap["courses"][0]["location"], "江安 · 综合楼B座 B114")

        # 2) 旧格式 grab_tasks.json 自动补全 campus 与教学楼
        tmpdir = tempfile.TemporaryDirectory(prefix="scu_legacy_loc_")
        try:
            legacy_file = Path(tmpdir.name) / "grab_tasks.json"
            legacy_file.write_text(json.dumps([{
                "course": {
                    "course_id": "202276010",
                    "seq_no": "01",
                    "name": "创新能力实践(1)",
                    "classroom": "B114",
                    "campus": "",
                    "schedules": [{
                        "day": 2, "startSession": 1, "continuingSessions": 2,
                        "weeks": [1, 2], "weekDescription": "1-16周",
                        "campus": "江安", "building": "综合楼B座", "classroom": "B114",
                    }],
                    "raw": raw_ja,
                },
                "status": "WAITING",
            }], ensure_ascii=False), encoding="utf-8")
            gm_legacy = CourseGrabberManager(tmpdir.name)
            loaded_task = gm_legacy.get_task("202276010_01")
            self.assertIsNotNone(loaded_task)
            self.assertEqual(loaded_task.course.campus, "江安")
            self.assertEqual(loaded_task.course.classroom, "综合楼B座 B114")
        finally:
            tmpdir.cleanup()

    def test_12_student_department_requirement_auto_cancelled(self):
        err_msg = "201049050_03:对不起，您不满足课程学生院系的要求！"
        kind, cat = CourseGrabberManager.classify_grab_message(err_msg)
        self.assertEqual(kind, GrabOutcomeKind.FATAL_STOP)
        self.assertEqual(cat, "RESTRICTION_MISMATCH")

        course = _make_course(course_id="201049050", seq_no="03", name="数学分析-2")
        self.gm.add_task(course)
        submit_calls = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="dddddddddddddddddddddddddddddddd" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={
                    "rwRxkZlList": [{
                        "kch": "201049050",
                        "kxh": "03",
                        "kcm": "数学分析-2",
                        "bkskyl": 3,
                        "zxjxjhh": "2026-2027-1-1",
                    }]
                })
            if "checkInputCodeAndSubmit" in url:
                submit_calls["n"] += 1
                return _DummyResp(text="ok")
            if "waitingfor" in url:
                return _DummyResp(text="var redisKey = 'rk_dept';")
            if "selectResult/query" in url:
                return _DummyResp(json_data={"isFinish": True, "result": [err_msg]})
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("5678")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            self.gm.start_engine(client)
            self.gm._worker_thread.join(timeout=5)

        task = self.gm.get_task(course.kc_id)
        self.assertEqual(submit_calls["n"], 1)
        self.assertEqual(task.status, GrabStatus.CANCELLED)
        self.assertTrue(task.auto_cancelled)
        self.assertEqual(task.error_category, "RESTRICTION_MISMATCH")

    def test_13_negative_seats_skipped_when_lottery_mode_disabled(self):
        # 场景 1: 默认正式抢课模式 (ignore_seats_limit=False) 下，bkskyl="-15" 连续 3 轮均不提交也不拉取验证码
        self.assertFalse(self.gm.config.ignore_seats_limit)
        course = _make_course(seats_free=-15)
        self.gm.add_task(course)
        counts = {"query": 0, "captcha": 0, "submit": 0}

        def on_get_s1(url, **kwargs):
            if "getYzmPic" in url:
                counts["captcha"] += 1
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="11111111111111111111111111111111" />')

        def on_post_s1(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                counts["query"] += 1
                if counts["query"] >= 3:
                    self.gm.stop_engine()
                return _DummyResp(json_data={
                    "rwRxkZlList": [{
                        "kch": "202276010",
                        "kxh": "01",
                        "kcm": "创新能力实践(1)",
                        "bkskyl": "-15",
                        "bkskrl": 30,
                        "zxjxjhh": "2026-2027-1-1",
                    }]
                })
            if "checkInputCodeAndSubmit" in url:
                counts["submit"] += 1
                return _DummyResp(text="ok")
            return _DummyResp(text="")

        client_s1 = _DummyUrpClient(_DummySession(on_get_s1, on_post_s1))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("1234")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            self.gm.start_engine(client_s1)
            self.gm._worker_thread.join(timeout=5)

        task_s1 = self.gm.get_task(course.kc_id)
        self.assertEqual(counts["submit"], 0)
        self.assertEqual(counts["captcha"], 0)
        self.assertGreaterEqual(task_s1.attempts, 3)
        self.assertEqual(task_s1.course.seats_free, -15)
        self.assertEqual(task_s1.status, GrabStatus.WAITING)
        self.assertFalse(task_s1.auto_cancelled)
        self.assertEqual(task_s1.last_message, "课余量为 -15，继续等待名额释放")
        logs_text = "\n".join(x.get("message", "") for x in self.gm.get_logs(since_id=0))
        self.assertNotIn("预选/抽签模式提交", logs_text)
        self.assertNotIn("发现余量", logs_text)

        # 场景 2: 正式抢课模式下负余量 -> 0 -> 正余量动态捡漏，仅在余量为正时提交 1 次并成功
        with tempfile.TemporaryDirectory(prefix="scu_neg_to_pos_") as tmpdir2:
            gm2 = CourseGrabberManager(tmpdir2)
            gm2.config.sleep_time = 0.01
            gm2.config.sleep_jitter = 0.0
            self.assertFalse(gm2.config.ignore_seats_limit)
            c2 = _make_course(course_id="302001010", seq_no="01", name="动态捡漏测试课", seats_free=-5)
            gm2.add_task(c2)
            seat_seq = [-5, -5, 0, 1]
            state2 = {"query": 0, "submit": 0, "submit_at_seat": None}

            def on_get_s2(url, **kwargs):
                if "getYzmPic" in url:
                    return _DummyResp(content=b"fakeimg")
                return _DummyResp(text='<input id="tokenValue" value="22222222222222222222222222222222" />')

            def on_post_s2(url, data=None, **kwargs):
                if "freeCourse/courseList" in url:
                    idx = min(state2["query"], len(seat_seq) - 1)
                    cur_seat = seat_seq[idx]
                    state2["query"] += 1
                    state2["last_seat"] = cur_seat
                    return _DummyResp(json_data={
                        "rwRxkZlList": [{
                            "kch": "302001010",
                            "kxh": "01",
                            "kcm": "动态捡漏测试课",
                            "bkskyl": cur_seat,
                            "bkskrl": 30,
                            "zxjxjhh": "2026-2027-1-1",
                        }]
                    })
                if "checkInputCodeAndSubmit" in url:
                    state2["submit"] += 1
                    state2["submit_at_seat"] = state2.get("last_seat")
                    return _DummyResp(text="ok")
                if "waitingfor" in url:
                    return _DummyResp(text="var redisKey = 'rk_pos';")
                if "selectResult/query" in url:
                    return _DummyResp(json_data={"isFinish": True, "result": ["选课成功！"]})
                return _DummyResp(text="")

            client_s2 = _DummyUrpClient(_DummySession(on_get_s2, on_post_s2))
            with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("2345")), \
                 mock.patch("course_grabber.time.sleep", return_value=None):
                gm2.start_engine(client_s2)
                gm2._worker_thread.join(timeout=5)

            self.assertEqual(state2["submit"], 1)
            self.assertEqual(state2["submit_at_seat"], 1)
            self.assertEqual(gm2.get_task(c2.kc_id).status, GrabStatus.SUCCESS)

        # 场景 3: 运行时从关闭切换为开启 ignore_seats_limit=True，负余量 -8 从跳过转为立即提交并成功
        with tempfile.TemporaryDirectory(prefix="scu_neg_toggle_") as tmpdir3:
            gm3 = CourseGrabberManager(tmpdir3)
            gm3.config.sleep_time = 0.01
            gm3.config.sleep_jitter = 0.0
            gm3.config.ignore_seats_limit = False
            c3 = _make_course(course_id="303001010", seq_no="02", name="运行时切换测试课", seats_free=-8)
            gm3.add_task(c3)
            state3 = {"query": 0, "submit": 0, "submit_on_query": None}

            def on_get_s3(url, **kwargs):
                if "getYzmPic" in url:
                    return _DummyResp(content=b"fakeimg")
                return _DummyResp(text='<input id="tokenValue" value="33333333333333333333333333333333" />')

            def on_post_s3(url, data=None, **kwargs):
                if "freeCourse/courseList" in url:
                    state3["query"] += 1
                    if state3["query"] == 2:
                        with gm3._lock:
                            gm3.config.ignore_seats_limit = True
                    return _DummyResp(json_data={
                        "rwRxkZlList": [{
                            "kch": "303001010",
                            "kxh": "02",
                            "kcm": "运行时切换测试课",
                            "bkskyl": -8,
                            "bkskrl": 30,
                            "zxjxjhh": "2026-2027-1-1",
                        }]
                    })
                if "checkInputCodeAndSubmit" in url:
                    state3["submit"] += 1
                    state3["submit_on_query"] = state3["query"]
                    return _DummyResp(text="ok")
                if "waitingfor" in url:
                    return _DummyResp(text="var redisKey = 'rk_tog';")
                if "selectResult/query" in url:
                    return _DummyResp(json_data={"isFinish": True, "result": ["预选成功！"]})
                return _DummyResp(text="")

            client_s3 = _DummyUrpClient(_DummySession(on_get_s3, on_post_s3))
            with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("6789")), \
                 mock.patch("course_grabber.time.sleep", return_value=None):
                gm3.start_engine(client_s3)
                gm3._worker_thread.join(timeout=5)

            self.assertEqual(state3["submit"], 1)
            self.assertEqual(state3["submit_on_query"], 2)
            self.assertEqual(gm3.get_task(c3.kc_id).status, GrabStatus.SUCCESS)

    def test_14_alphanumeric_course_code_search_and_negative_seats(self):
        # 1) _looks_like_course_code 正反用例
        for valid_code in ("106983020", "888007010", "888007010A43", "202276010B", "888007010 a43"):
            self.assertTrue(_looks_like_course_code(valid_code), f"should be course code: {valid_code!r}")
        for non_code in ("", "体育-4太极拳", "Python", "Python3", "CET4", "Math101", "3D打印", "C++"):
            self.assertFalse(_looks_like_course_code(non_code), f"should NOT be course code: {non_code!r}")

        # 2) search_courses 对含字母课程号走 kch 字段，对英文课程名走 kcm 字段
        recorded = []

        def on_get(url, **kwargs):
            return _DummyResp(text='<input id="tokenValue" value="44444444444444444444444444444444" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                recorded.append(dict(data or {}))
                if (data or {}).get("kch") == "888007010A43":
                    return _DummyResp(json_data={
                        "rwRxkZlList": [{
                            "kch": "888007010A43",
                            "kxh": "01",
                            "kcm": "体育-4太极拳",
                            "skjs": "王燚",
                            "bkskyl": -1,
                            "bkskrl": 40,
                            "zxjxjhh": "2026-2027-1-1",
                        }]
                    })
                return _DummyResp(json_data={"rwRxkZlList": []})
            if "checkInputCodeAndSubmit" in url:
                recorded.append({"_submit": True})
                return _DummyResp(text="ok")
            return _DummyResp(text="")

        session = _DummySession(on_get, on_post)
        hits = self.gm.search_courses(session, keyword="888007010A43", phase="free")
        self.assertEqual(recorded[-1]["kch"], "888007010A43")
        self.assertEqual(recorded[-1]["kcm"], "")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0].seats_free, -1)

        cet_hits = self.gm.search_courses(session, keyword="CET4", phase="free")
        self.assertEqual(recorded[-1]["kch"], "")
        self.assertEqual(recorded[-1]["kcm"], "CET4")
        self.assertEqual(cet_hits, [])

        # 3) _run_grab_loop 在正式抢课模式下对 888007010A43_01 (-1) 正常匹配且不提交
        recorded.clear()
        self.gm.config.ignore_seats_limit = False
        course = _make_course(course_id="888007010A43", seq_no="01", name="体育-4太极拳", seats_free=-1)
        self.gm.add_task(course)
        queries = {"n": 0}

        def on_post_loop(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                queries["n"] += 1
                recorded.append(dict(data or {}))
                if queries["n"] >= 2:
                    self.gm.stop_engine()
                return _DummyResp(json_data={
                    "rwRxkZlList": [{
                        "kch": "888007010A43",
                        "kxh": "01",
                        "kcm": "体育-4太极拳",
                        "skjs": "王燚",
                        "bkskyl": -1,
                        "bkskrl": 40,
                        "zxjxjhh": "2026-2027-1-1",
                    }]
                })
            if "checkInputCodeAndSubmit" in url:
                recorded.append({"_submit": True})
                return _DummyResp(text="ok")
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post_loop))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("9999")), \
             mock.patch("course_grabber.time.sleep", return_value=None):
            self.gm.start_engine(client)
            self.gm._worker_thread.join(timeout=5)

        task = self.gm.get_task(course.kc_id)
        self.assertGreaterEqual(queries["n"], 2)
        self.assertTrue(all(r.get("kch") == "888007010A43" and r.get("kcm") == "" for r in recorded if "_submit" not in r))
        self.assertFalse(any("_submit" in r for r in recorded))
        self.assertEqual(task.status, GrabStatus.WAITING)
        self.assertEqual(task.last_message, "课余量为 -1，继续等待名额释放")

    def test_15_auto_grouping_same_course_and_manual_ungroup_rules(self):
        # 1) 同课程号不同课序号自动归组为组 1
        c1 = _make_course(course_id="888001010", seq_no="01", name="大学物理(II)")
        c2 = _make_course(course_id="888001010", seq_no="02", name="大学物理(II)")
        c3 = _make_course(course_id="888001010", seq_no="03", name="大学物理(II)")
        c_other = _make_course(course_id="999002010", seq_no="01", name="乒乓球")

        t1, m1 = self.gm.add_task_with_meta(c1)
        self.assertEqual(t1.group_id, 0)
        self.assertFalse(m1["autoGrouped"])

        t2, m2 = self.gm.add_task_with_meta(c2)
        self.assertTrue(m2["autoGrouped"])
        self.assertEqual(m2["groupId"], 1)
        self.assertEqual(self.gm.get_task(c1.kc_id).group_id, 1)
        self.assertEqual(t2.group_id, 1)

        # 2) 第三门同课程号自动并入既有组 1；不同课程号保持独立
        t3, m3 = self.gm.add_task_with_meta(c3)
        self.assertTrue(m3["autoGrouped"])
        self.assertEqual(t3.group_id, 1)

        t_other, m_other = self.gm.add_task_with_meta(c_other)
        self.assertEqual(t_other.group_id, 0)
        self.assertFalse(m_other["autoGrouped"])

        # 3) 手动移出为独立后标记 manual_ungrouped=True，新加同课程号不会把它拉回
        ok, _, updated, code = self.gm.update_task_group(c2.kc_id, group_id=0)
        self.assertTrue(ok)
        self.assertEqual(code, 200)
        self.assertEqual(updated.group_id, 0)
        self.assertTrue(updated.manual_ungrouped)

        c4 = _make_course(course_id="888001010", seq_no="04", name="大学物理(II)")
        t4, m4 = self.gm.add_task_with_meta(c4)
        self.assertTrue(m4["autoGrouped"])
        self.assertEqual(t4.group_id, 1)
        self.assertEqual(self.gm.get_task(c2.kc_id).group_id, 0)

        # 4) 删课到某组仅剩 1 门课时保留单课组不自动解散
        self.gm.remove_task(c3.kc_id)
        self.gm.remove_task(c4.kc_id)
        self.assertEqual(self.gm.get_task(c1.kc_id).group_id, 1)

        # 5) 最小可用正整数编号：组 1 存在，为 c_other 新建组应分配组 2
        ok_new, _, t_other_new, _ = self.gm.update_task_group(c_other.kc_id, create_new=True)
        self.assertTrue(ok_new)
        self.assertEqual(t_other_new.group_id, 2)
        # 移除组 1 后再新建组应复用编号 1
        self.gm.remove_task(c1.kc_id)
        ok_reuse, _, t_c2_reuse, _ = self.gm.update_task_group(c2.kc_id, create_new=True)
        self.assertTrue(ok_reuse)
        self.assertEqual(t_c2_reuse.group_id, 1)
        self.assertFalse(t_c2_reuse.manual_ungrouped)

        # 6) 已有同课程号 SUCCESS 时，新加入课程保持独立并给出提醒
        t_c2_reuse.status = GrabStatus.SUCCESS
        c5 = _make_course(course_id="888001010", seq_no="05", name="大学物理(II)")
        t5, m5 = self.gm.add_task_with_meta(c5)
        self.assertEqual(t5.group_id, 0)
        self.assertFalse(m5["autoGrouped"])
        self.assertTrue(m5["alreadySucceededSameCourse"])
        self.assertIn("已抢中", m5["notice"])

    def test_16_group_completion_cancels_all_peers_and_locks_group(self):
        c1 = _make_course(course_id="777001010", seq_no="01", name="羽毛球")
        c2 = _make_course(course_id="777002010", seq_no="01", name="乒乓球")
        c3 = _make_course(course_id="777003010", seq_no="01", name="网球")
        c4 = _make_course(course_id="777004010", seq_no="01", name="游泳")

        t1 = self.gm.add_task(c1, group_id=1)
        t2 = self.gm.add_task(c2, group_id=1)
        t3 = self.gm.add_task(c3, group_id=1)
        t4 = self.gm.add_task(c4, group_id=0)

        t1.status = GrabStatus.SUCCESS
        t2.status = GrabStatus.WAITING
        t3.status = GrabStatus.FAILED
        self.gm._cancel_group_peers(t1)

        # 组内其余 WAITING / FAILED 全部变为 CANCELLED + group_completed=True
        for peer in (t2, t3):
            self.assertEqual(peer.status, GrabStatus.CANCELLED)
            self.assertTrue(peer.group_completed)
            self.assertFalse(peer.auto_cancelled)
            self.assertIn("已结束", peer.last_message)

        # 组 1 已锁定：禁止重排队、禁止移入其他任务、禁止改 SUCCESS 任务组别
        ok_rq, msg_rq, _, code_rq = self.gm.requeue_task_checked(c2.kc_id)
        self.assertFalse(ok_rq)
        self.assertEqual(code_rq, 400)
        self.assertIn("已结束", msg_rq)

        ok_mv_in, _, _, code_mv_in = self.gm.update_task_group(c4.kc_id, group_id=1)
        self.assertFalse(ok_mv_in)
        self.assertEqual(code_mv_in, 400)

        ok_mv_win, _, _, code_mv_win = self.gm.update_task_group(c1.kc_id, group_id=0)
        self.assertFalse(ok_mv_win)
        self.assertEqual(code_mv_win, 400)

        with self.assertRaises(ValueError):
            self.gm.add_task_with_meta(_make_course(course_id="777005010", seq_no="01", name="篮球"), group_id=1)

        # start_engine 自动跳过并结束已成功组内的残余 WAITING 任务
        t2.status = GrabStatus.WAITING
        t2.group_completed = False
        self.gm.remove_task(c4.kc_id)
        dummy_client = _DummyUrpClient(_DummySession(lambda *a, **kw: _DummyResp(), lambda *a, **kw: _DummyResp()))
        started, start_msg = self.gm.start_engine(dummy_client)
        self.assertFalse(started)
        self.assertIn("已完成", start_msg)
        self.assertEqual(t2.status, GrabStatus.CANCELLED)
        self.assertTrue(t2.group_completed)

        # 将已结束组中的 t2 移出为独立后自动清除 group_completed 并恢复 WAITING
        ok_out, out_msg, t2_out, code_out = self.gm.update_task_group(c2.kc_id, group_id=0)
        self.assertTrue(ok_out)
        self.assertEqual(code_out, 200)
        self.assertEqual(t2_out.group_id, 0)
        self.assertEqual(t2_out.status, GrabStatus.WAITING)
        self.assertFalse(t2_out.group_completed)
        self.assertIn("恢复为待抢", out_msg)

    def test_17_group_fields_persistence_and_router_endpoints(self):
        # 1) 持久化往返与历史记录自动推断 group_completed
        c1 = _make_course(course_id="666001010", seq_no="01", name="线性代数")
        c2 = _make_course(course_id="666001010", seq_no="02", name="线性代数")
        self.gm.add_task_with_meta(c1)
        self.gm.add_task_with_meta(c2)
        t1 = self.gm.get_task(c1.kc_id)
        t2 = self.gm.get_task(c2.kc_id)
        t1.status = GrabStatus.SUCCESS
        self.gm._cancel_group_peers(t1)
        self.gm.save_tasks()

        gm_reload = CourseGrabberManager(self.tmpdir.name)
        self.assertTrue(gm_reload.get_task(c2.kc_id).group_completed)

        # 旧版无 group_completed 键但包含 "同备选组(" 的取消记录应自动兼容推断
        legacy_file = Path(self.tmpdir.name) / "grab_tasks.json"
        legacy_file.write_text(json.dumps([{
            "course": {"course_id": "666002010", "seq_no": "01", "name": "高数"},
            "status": "CANCELLED",
            "group_id": 2,
            "auto_cancelled": False,
            "last_message": "同备选组(2)课程《高数》已抢到，本任务自动取消",
        }], ensure_ascii=False), encoding="utf-8")
        gm_legacy = CourseGrabberManager(self.tmpdir.name)
        self.assertTrue(gm_legacy.get_task("666002010_01").group_completed)

        # 2) FastAPI 路由端到端校验（隔离替换 grabber_manager）
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        import routers.grab as grab_router

        app = FastAPI()
        app.include_router(grab_router.router)
        tc = TestClient(app)

        with tempfile.TemporaryDirectory(prefix="scu_grab_router_") as rtmp:
            rgm = CourseGrabberManager(rtmp)
            with mock.patch.object(grab_router, "grabber_manager", rgm):
                r1 = tc.post("/api/grab/tasks", json={"courseId": "555001010", "seqNo": "01", "name": "高等数学"})
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(r1.json()["task"]["groupId"], 0)
                self.assertFalse(r1.json()["autoGrouped"])

                r2 = tc.post("/api/grab/tasks", json={"courseId": "555001010", "seqNo": "02", "name": "高等数学"})
                self.assertEqual(r2.status_code, 200)
                self.assertTrue(r2.json()["autoGrouped"])
                self.assertEqual(r2.json()["task"]["groupId"], 1)

                r_list = tc.get("/api/grab/tasks")
                self.assertEqual(r_list.status_code, 200)
                tasks_json = r_list.json()["tasks"]
                self.assertEqual(len(tasks_json), 2)
                self.assertIn("groupCompleted", tasks_json[0])
                self.assertIn("manualUngrouped", tasks_json[0])

                # 模拟组 1 已成功，校验路由 400 锁定拦截
                kc1, kc2 = tasks_json[0]["kcId"], tasks_json[1]["kcId"]
                rgm.get_task(kc1).status = GrabStatus.SUCCESS
                rgm._cancel_group_peers(rgm.get_task(kc1))

                r_rq_block = tc.post(f"/api/grab/tasks/{kc2}/requeue")
                self.assertEqual(r_rq_block.status_code, 400)

                r_mv_out = tc.put(f"/api/grab/tasks/{kc2}/group", json={"groupId": 0})
                self.assertEqual(r_mv_out.status_code, 200)
                self.assertEqual(r_mv_out.json()["task"]["groupId"], 0)
                self.assertEqual(r_mv_out.json()["task"]["status"], "WAITING")
                self.assertFalse(r_mv_out.json()["task"]["groupCompleted"])

                r_mv_back_block = tc.put(f"/api/grab/tasks/{kc2}/group", json={"groupId": 1})
                self.assertEqual(r_mv_back_block.status_code, 400)

                r_new_grp = tc.put(f"/api/grab/tasks/{kc2}/group", json={"createNew": True})
                self.assertEqual(r_new_grp.status_code, 200)
                self.assertEqual(r_new_grp.json()["task"]["groupId"], 2)

    def test_18_token_extract_and_search_errors_trigger_circuit_breaker(self):
        # 1) 会话存活但选课页持续缺少 tokenValue：连续 3 次即触发全局安全熔断并自动停止
        self.gm.config.max_failures = 3
        c1 = _make_course(course_id="444001010", seq_no="01", name="熔断测试课A")
        c2 = _make_course(course_id="444002010", seq_no="01", name="熔断测试课B")
        self.gm.add_task(c1)
        self.gm.add_task(c2)

        token_fetches = {"n": 0}

        def on_get_no_token(url, **kwargs):
            if "courseSelect/index" in url:
                token_fetches["n"] += 1
            return _DummyResp(text="<html><body>当前非选课时间，暂未开放</body></html>")

        client1 = _DummyUrpClient(_DummySession(on_get_no_token, lambda *a, **kw: _DummyResp()))
        with mock.patch("course_grabber.time.sleep", return_value=None):
            ok, _ = self.gm.start_engine(client1)
            self.assertTrue(ok)
            self.gm._worker_thread.join(timeout=5)

        self.assertFalse(self.gm.is_running)
        self.assertEqual(token_fetches["n"], 3)
        for c in (c1, c2):
            t = self.gm.get_task(c.kc_id)
            self.assertEqual(t.status, GrabStatus.FAILED)
            self.assertEqual(t.error_category, "CAPTCHA_OR_TOKEN")
            self.assertIn("非选课开放期", t.last_message)

        # 2) 前 2 次拉取 Token 失败、第 3 次恢复正常并成功抢中：不应误熔断
        with tempfile.TemporaryDirectory(prefix="scu_tok_recover_") as tmp2:
            gm2 = CourseGrabberManager(tmp2)
            gm2.config.sleep_time = 0.01
            gm2.config.sleep_jitter = 0.0
            gm2.config.max_failures = 3
            cr = _make_course(course_id="444003010", seq_no="01", name="恢复测试课")
            gm2.add_task(cr)
            round_idx = {"n": 0}

            def on_get_recover(url, **kwargs):
                if "getYzmPic" in url:
                    return _DummyResp(content=b"fakeimg")
                if "courseSelect/index" in url:
                    round_idx["n"] += 1
                if round_idx["n"] <= 2:
                    return _DummyResp(text="<html><body>临时页面异常</body></html>")
                return _DummyResp(text='<input id="tokenValue" value="abababababababababababababababab" />')

            def on_post_recover(url, data=None, **kwargs):
                if "freeCourse/courseList" in url:
                    return _DummyResp(json_data={
                        "rwRxkZlList": [{
                            "kch": "444003010",
                            "kxh": "01",
                            "kcm": "恢复测试课",
                            "bkskyl": 3,
                            "zxjxjhh": "2026-2027-1-1",
                        }]
                    })
                if "checkInputCodeAndSubmit" in url:
                    return _DummyResp(text="ok")
                if "selectResult/query" in url:
                    return _DummyResp(json_data={"isFinish": True, "result": ["选课成功！"]})
                return _DummyResp(text="")

            client2 = _DummyUrpClient(_DummySession(on_get_recover, on_post_recover))
            with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("7788")), \
                 mock.patch("course_grabber.time.sleep", return_value=None):
                ok, _ = gm2.start_engine(client2)
                self.assertTrue(ok)
                gm2._worker_thread.join(timeout=5)

            self.assertEqual(gm2.get_task(cr.kc_id).status, GrabStatus.SUCCESS)
            self.assertFalse(gm2.is_running)

        # 3) search_courses 连续异常达到 max_failures=3 时单任务自动熔断为 FAILED
        with tempfile.TemporaryDirectory(prefix="scu_search_fail_") as tmp3:
            gm3 = CourseGrabberManager(tmp3)
            gm3.config.sleep_time = 0.01
            gm3.config.sleep_jitter = 0.0
            gm3.config.max_failures = 3
            cs = _make_course(course_id="444004010", seq_no="01", name="检索熔断课")
            gm3.add_task(cs)
            search_calls = {"n": 0}

            def on_get_ok(url, **kwargs):
                return _DummyResp(text='<input id="tokenValue" value="cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd" />')

            def on_post_bad_search(url, data=None, **kwargs):
                if "freeCourse/courseList" in url:
                    search_calls["n"] += 1
                    return _DummyResp(status_code=500, text="server error")
                return _DummyResp(text="")

            client3 = _DummyUrpClient(_DummySession(on_get_ok, on_post_bad_search))
            with mock.patch("course_grabber.time.sleep", return_value=None):
                ok, _ = gm3.start_engine(client3)
                self.assertTrue(ok)
                gm3._worker_thread.join(timeout=5)

            self.assertEqual(search_calls["n"], 3)
            ts = gm3.get_task(cs.kc_id)
            self.assertEqual(ts.status, GrabStatus.FAILED)
            self.assertEqual(ts.error_category, "NETWORK_OR_TIMEOUT")
            self.assertIn("连续检索异常 3 次", ts.last_message)
            self.assertFalse(gm3.is_running)

    def test_18_phase_official_names_and_non_free_search(self):
        # 1) 校验官方阶段顺序、命名、dealType、listKey、needMajorId 与 allowEmptySearch
        self.assertEqual(
            [
                (
                    k,
                    v["name"],
                    v["dealType"],
                    v["listKey"],
                    v["needMajorId"],
                    v["allowEmptySearch"],
                )
                for k, v in PHASE_META.items()
            ],
            [
                ("plan", "方案选课", "2", "rwfalist", True, True),
                ("depart", "系任选课", "4", "rwXirxkZlList", True, True),
                ("school", "校任选课", "3", "rwXarxkZlList", True, True),
                ("free", "自由选课", "5", "rwRxkZlList", False, False),
            ],
        )

        # 2) FastAPI 路由端到端校验 GET /api/grab/phases 与免关键词 GET /api/grab/search
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        import routers.grab as grab_router

        app = FastAPI()
        app.include_router(grab_router.router)
        tc = TestClient(app)

        with tempfile.TemporaryDirectory(prefix="scu_phases_") as ptmp:
            pgm = CourseGrabberManager(ptmp)
            with mock.patch.object(grab_router, "grabber_manager", pgm):
                resp = tc.get("/api/grab/phases")
                self.assertEqual(resp.status_code, 200)
                body = resp.json()
                self.assertEqual(body["currentPhase"], "free")
                self.assertEqual(
                    [(p["id"], p["name"], p["allowEmptySearch"]) for p in body["phases"]],
                    [
                        ("plan", "方案选课", True),
                        ("depart", "系任选课", True),
                        ("school", "校任选课", True),
                        ("free", "自由选课", False),
                    ],
                )

            # 3) depart 阶段缺 major_id 时自动探测 fajhh，并携带 Referer 与 fajhh 请求 departCourse/courseList
            captured_posts = []

            def on_get(url, **kwargs):
                return _DummyResp(text="<html></html>")

            def on_post(url, data=None, headers=None, **kwargs):
                captured_posts.append((url, dict(data or {}), dict(headers or {})))
                if "departCourse/courseList" in url:
                    return _DummyResp(json_data={
                        "rwXirxkZlList": [
                            {
                                "kch": "202201010",
                                "kxh": "01",
                                "kcm": "量子光学",
                                "skjs": "张老师",
                                "bkskyl": 5,
                                "bkskrl": 60,
                                "zxjxjhh": "2026-2027-2-1",
                            },
                            {
                                "kch": "202201020",
                                "kxh": "01",
                                "kcm": "固体物理",
                                "skjs": "赵老师",
                                "bkskyl": 3,
                                "bkskrl": 50,
                                "zxjxjhh": "2026-2027-2-1",
                            },
                        ]
                    })
                if "schoolCourse/courseList" in url:
                    return _DummyResp(json_data={
                        "rwXarxkZlList": [{
                            "kch": "901002010",
                            "kxh": "02",
                            "kcm": "普通心理学",
                            "skjs": "李老师",
                            "bkskyl": 10,
                            "bkskrl": 120,
                            "zxjxjhh": "2026-2027-2-1",
                        }]
                    })
                if "planCourse/courseList" in url:
                    return _DummyResp(json_data={
                        "rwfalist": [{
                            "kch": "202103010",
                            "kxh": "01",
                            "kcm": "理论力学",
                            "skjs": "王老师",
                            "bkskyl": 2,
                            "bkskrl": 80,
                            "zxjxjhh": "2026-2027-2-1",
                        }]
                    })
                return _DummyResp(json_data={})

            sess = _DummySession(on_get, on_post)
            pgm.config.major_id = ""
            with mock.patch.object(pgm, "fetch_major_id", return_value="9182") as m_fetch:
                depart_hits = pgm.search_courses(sess, "量子", phase="depart")
                m_fetch.assert_called_once()
                self.assertEqual(m_fetch.call_args.kwargs.get("phase"), "depart")
            self.assertEqual(len(depart_hits), 1)
            self.assertEqual(depart_hits[0].name, "量子光学")
            dep_url, dep_data, dep_headers = captured_posts[0]
            self.assertIn("departCourse/courseList", dep_url)
            self.assertEqual(dep_data.get("fajhh"), "9182")
            self.assertIn("departCourse/index", dep_headers.get("Referer", ""))

            # 4) school 阶段携带 fajhh 并解析 rwXarxkZlList（若无 fajhh 也能优雅降级）
            pgm.config.major_id = "9182"
            school_hits = pgm.search_courses(sess, "心理学", phase="school")
            self.assertEqual(len(school_hits), 1)
            self.assertEqual(school_hits[0].name, "普通心理学")
            sch_url, sch_data, sch_headers = captured_posts[1]
            self.assertIn("schoolCourse/courseList", sch_url)
            self.assertEqual(sch_data.get("fajhh"), "9182")
            self.assertIn("schoolCourse/index", sch_headers.get("Referer", ""))

            pgm.config.major_id = ""
            with mock.patch.object(pgm, "fetch_major_id", return_value=None):
                school_fallback_hits = pgm.search_courses(sess, "", phase="school")
            self.assertEqual(len(school_fallback_hits), 1)
            self.assertNotIn("fajhh", captured_posts[2][1])
            self.assertEqual(captured_posts[2][1].get("kch"), "")
            self.assertEqual(captured_posts[2][1].get("kcm"), "")

            # 5) plan / depart 空关键词可拉取全部课程，且 kch/kcm 为空、携带 fajhh
            pgm.config.major_id = "9182"
            plan_all = pgm.search_courses(sess, "", phase="plan")
            self.assertEqual([c.name for c in plan_all], ["理论力学"])
            self.assertIn("planCourse/courseList", captured_posts[3][0])
            self.assertEqual(captured_posts[3][1].get("kch"), "")
            self.assertEqual(captured_posts[3][1].get("kcm"), "")
            self.assertEqual(captured_posts[3][1].get("fajhh"), "9182")
            self.assertIn("planCourse/index", captured_posts[3][2].get("Referer", ""))

            depart_all = pgm.search_courses(sess, "   ", phase="depart")
            self.assertEqual([c.name for c in depart_all], ["量子光学", "固体物理"])
            self.assertEqual(captured_posts[4][1].get("kch"), "")
            self.assertEqual(captured_posts[4][1].get("kcm"), "")
            self.assertEqual(captured_posts[4][1].get("fajhh"), "9182")

            # 6) free 阶段空关键词直接返回空列表且不发送网络请求
            before_cnt = len(captured_posts)
            self.assertEqual(pgm.search_courses(sess, "", phase="free"), [])
            self.assertEqual(len(captured_posts), before_cnt)

            # 7) FastAPI 路由校验省略/空 keyword 行为
            dummy_client = _DummyUrpClient(sess)
            with mock.patch.object(grab_router, "grabber_manager", pgm), \
                 mock.patch.object(grab_router.state, "ensure_authenticated", return_value=None), \
                 mock.patch.object(grab_router.state, "client", dummy_client):
                r_plan = tc.get("/api/grab/search?phase=plan")
                self.assertEqual(r_plan.status_code, 200)
                self.assertEqual(r_plan.json()["count"], 1)
                self.assertEqual(r_plan.json()["courses"][0]["name"], "理论力学")

                r_depart = tc.get("/api/grab/search?keyword=&phase=depart")
                self.assertEqual(r_depart.status_code, 200)
                self.assertEqual(r_depart.json()["count"], 2)

                r_free = tc.get("/api/grab/search?keyword=&phase=free")
                self.assertEqual(r_free.status_code, 200)
                self.assertEqual(r_free.json()["count"], 0)
                self.assertEqual(r_free.json()["courses"], [])

            # 8) 非 free 阶段预热对应 indexUrl（60s 内同一阶段仅一次）且兜底键扫描排除 yxkclist
            warm_gets = []

            def on_get_warm(url, params=None, **kwargs):
                warm_gets.append((url, dict(params or {})))
                return _DummyResp(text="<html></html>")

            def on_post_custom(url, data=None, headers=None, **kwargs):
                if "departCourse/courseList" in url:
                    return _DummyResp(json_data={
                        "yxkclist": [{"kch": "999999999", "kcm": "已选课程不应混入"}],
                        "rwCustomXkList": [{
                            "kch": "202309010",
                            "kxh": "01",
                            "kcm": "统计物理",
                            "skjs": "陈老师",
                            "bkskyl": 4,
                            "bkskrl": 40,
                            "zxjxjhh": "2026-2027-2-1",
                        }],
                    })
                return _DummyResp(json_data={})

            gm_warm = CourseGrabberManager(ptmp)
            gm_warm.config.major_id = "9182"
            sess_warm = _DummySession(on_get_warm, on_post_custom)
            hits1 = gm_warm.search_courses(sess_warm, "", phase="depart")
            hits2 = gm_warm.search_courses(sess_warm, "", phase="depart")
            self.assertEqual([c.name for c in hits1], ["统计物理"])
            self.assertEqual([c.name for c in hits2], ["统计物理"])
            depart_index_gets = [g for g in warm_gets if "departCourse/index" in g[0]]
            self.assertEqual(len(depart_index_gets), 1)
            self.assertEqual(depart_index_gets[0][1].get("fajhh"), "9182")

    def test_19_classify_account_submit_limited(self):
        self.assertEqual(ERROR_CATEGORY_LABELS.get("ACCOUNT_SUBMIT_LIMITED"), "账号已被限制提交选课")
        limited_messages = [
            "您已被限制提交选课，请联系管理员处理!",
            "您已被限制提交选课，请联系管理员处理！",
            "您的账号已被限制选课，请稍后再试",
            "提交过于频繁，请稍后重试",
            "操作过于频繁，请稍后再试",
            "选课过于频繁，系统已临时拦截",
            "检测到频繁提交请求，已拒绝",
            "当前账号已被限制选课权限",
        ]
        for msg in limited_messages:
            with self.subTest(msg=msg):
                kind, cat = CourseGrabberManager.classify_grab_message(msg)
                self.assertEqual(kind, GrabOutcomeKind.FATAL_STOP)
                self.assertEqual(cat, "ACCOUNT_SUBMIT_LIMITED")

        # 确认普通“课程异常，请联系管理员处理！”仍归类为单课 COURSE_ABNORMAL，不误伤
        kind_abn, cat_abn = CourseGrabberManager.classify_grab_message("202276010_01:课程异常，请联系管理员处理！")
        self.assertEqual(kind_abn, GrabOutcomeKind.FATAL_STOP)
        self.assertEqual(cat_abn, "COURSE_ABNORMAL")

    def test_20_account_submit_limited_triggers_global_halt_without_fajhh_hint(self):
        for mode in ("async_query", "sync_submit"):
            with self.subTest(mode=mode):
                with tempfile.TemporaryDirectory(prefix=f"scu_limit_{mode}_") as tmpdir:
                    gm = CourseGrabberManager(tmpdir)
                    gm.config.sleep_time = 0.01
                    gm.config.sleep_jitter = 0.0
                    gm.config.max_failures = 5
                    gm.config.major_id = ""  # 刻意置空 fajhh，校验绝不误加 fajhh 提示

                    c1 = _make_course(course_id="202276010", seq_no="01", name="限流测试课A", seats_free=5)
                    c2 = _make_course(course_id="202276020", seq_no="01", name="限流测试课B", seats_free=5)
                    gm.add_task(c1)
                    gm.add_task(c2)

                    submit_by_course = {"202276010": 0, "202276020": 0}
                    limit_msg = "您已被限制提交选课，请联系管理员处理!"

                    def on_get(url, **kwargs):
                        if "getYzmPic" in url:
                            return _DummyResp(content=b"fakeimg")
                        # 刻意不返回 fajhh，保持 fajhh 为空
                        return _DummyResp(text='<input id="tokenValue" value="12121212121212121212121212121212" />')

                    def on_post(url, data=None, **kwargs):
                        if "freeCourse/courseList" in url:
                            kch = (data or {}).get("kch", "")
                            if kch == "202276010":
                                return _DummyResp(json_data={
                                    "rwRxkZlList": [{
                                        "kch": "202276010", "kxh": "01", "kcm": "限流测试课A",
                                        "bkskyl": 5, "zxjxjhh": "2026-2027-1-1",
                                    }]
                                })
                            if kch == "202276020":
                                return _DummyResp(json_data={
                                    "rwRxkZlList": [{
                                        "kch": "202276020", "kxh": "01", "kcm": "限流测试课B",
                                        "bkskyl": 5, "zxjxjhh": "2026-2027-1-1",
                                    }]
                                })
                            return _DummyResp(json_data={"rwRxkZlList": []})
                        if "checkInputCodeAndSubmit" in url:
                            kc_ids = str((data or {}).get("kcIds", ""))
                            for cid in submit_by_course:
                                if cid in kc_ids:
                                    submit_by_course[cid] += 1
                            if mode == "sync_submit":
                                return _DummyResp(text=limit_msg)
                            return _DummyResp(text="ok")
                        if "selectResult/query" in url:
                            return _DummyResp(json_data={"isFinish": True, "result": [limit_msg]})
                        return _DummyResp(text="")

                    client = _DummyUrpClient(_DummySession(on_get, on_post))
                    with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("4321")), \
                         mock.patch("course_grabber.time.sleep", return_value=None):
                        ok, _ = gm.start_engine(client)
                        self.assertTrue(ok)
                        gm._worker_thread.join(timeout=5)

                    self.assertFalse(gm.is_running)
                    self.assertEqual(submit_by_course["202276010"], 1)
                    self.assertEqual(submit_by_course["202276020"], 0)

                    t1 = gm.get_task(c1.kc_id)
                    t2 = gm.get_task(c2.kc_id)
                    self.assertEqual(t1.status, GrabStatus.FAILED)
                    self.assertFalse(t1.auto_cancelled)
                    self.assertEqual(t1.error_category, "ACCOUNT_SUBMIT_LIMITED")
                    self.assertIn(limit_msg, t1.last_message)
                    self.assertIn("请暂停自动化抢课", t1.last_message)
                    self.assertNotIn("fajhh", t1.last_message)
                    self.assertNotIn("方案计划号", t1.last_message)

                    self.assertEqual(t2.status, GrabStatus.WAITING)
                    self.assertEqual(t2.attempts, 0)

                    logs = gm.get_logs(since_id=0)
                    self.assertTrue(any(l["level"] == "ERROR" and "全局急停" in l["message"] for l in logs))

    def test_21_captcha_or_token_exponential_backoff(self):
        # 1) 单元校验指数退避阶梯与封顶
        self.assertEqual(CourseGrabberManager.compute_captcha_backoff(1.0, 1), 3.0)
        self.assertEqual(CourseGrabberManager.compute_captcha_backoff(1.0, 2), 6.0)
        self.assertEqual(CourseGrabberManager.compute_captcha_backoff(1.0, 3), 12.0)
        self.assertEqual(CourseGrabberManager.compute_captcha_backoff(1.0, 4), 15.0)
        self.assertEqual(CourseGrabberManager.compute_captcha_backoff(1.0, 6), 15.0)
        self.assertEqual(CourseGrabberManager.compute_captcha_backoff(20.0, 1), 20.0)

        # 2) 端到端校验连续 CAPTCHA_OR_TOKEN 失败触发 3s -> 6s -> 12s 指数退避，第 4 次熔断停止
        self.gm.config.sleep_time = 0.5
        self.gm.config.sleep_jitter = 0.0
        self.gm.config.max_failures = 4
        course = _make_course(course_id="309001010", seq_no="01", name="退避测试课", seats_free=2)
        self.gm.add_task(course)

        sleep_calls = []

        def record_sleep(sec):
            sleep_calls.append(sec)

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="56565656565656565656565656565656" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                return _DummyResp(json_data={
                    "rwRxkZlList": [{
                        "kch": "309001010", "kxh": "01", "kcm": "退避测试课",
                        "bkskyl": 2, "zxjxjhh": "2026-2027-1-1",
                    }]
                })
            if "checkInputCodeAndSubmit" in url:
                return _DummyResp(text="验证码错误")
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("0000")), \
             mock.patch("course_grabber.time.sleep", side_effect=record_sleep):
            ok, _ = self.gm.start_engine(client)
            self.assertTrue(ok)
            self.gm._worker_thread.join(timeout=5)

        self.assertEqual(self.gm.get_task(course.kc_id).status, GrabStatus.FAILED)
        # 前 3 次未熔断失败对应 3.0 / 6.0 / 12.0，第 4 次触发熔断按基础间隔 0.5
        self.assertEqual(sleep_calls[:3], [3.0, 6.0, 12.0])
        logs_text = "\n".join(x["message"] for x in self.gm.get_logs(since_id=0))
        self.assertIn("指数退避", logs_text)

    def test_22_lazy_select_context_reuse_during_empty_seat_polling(self):
        self.assertEqual(SELECT_CONTEXT_TTL_SECONDS, 45.0)
        course = _make_course(course_id="308001010", seq_no="01", name="纯蹲守复用测试课", seats_free=0)
        self.gm.add_task(course)

        query_count = {"n": 0}
        index_gets = {"n": 0}
        submit_tokens = []
        tok_seq = iter([
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2",
        ])

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            if "courseSelect/index" in url:
                index_gets["n"] += 1
            tok = next(tok_seq, "ccccccccccccccccccccccccccccccc3")
            return _DummyResp(text=f'<input id="tokenValue" value="{tok}" />')

        def on_post(url, data=None, **kwargs):
            if "freeCourse/courseList" in url:
                query_count["n"] += 1
                if query_count["n"] >= 4:
                    self.gm.stop_engine()
                return _DummyResp(json_data={
                    "rwRxkZlList": [{
                        "kch": "308001010", "kxh": "01", "kcm": "纯蹲守复用测试课",
                        "bkskyl": 0, "zxjxjhh": "2026-2027-1-1",
                    }]
                })
            return _DummyResp(text="")

        client = _DummyUrpClient(_DummySession(on_get, on_post))
        with mock.patch.object(self.gm, "extract_select_context", wraps=self.gm.extract_select_context) as spy_ctx, \
             mock.patch("course_grabber.time.sleep", return_value=None):
            ok, _ = self.gm.start_engine(client)
            self.assertTrue(ok)
            self.gm._worker_thread.join(timeout=5)
            ctx_calls = spy_ctx.call_count

        self.assertGreaterEqual(query_count["n"], 4)
        # 连续 4 轮纯查余量且在 45s TTL 内，仅首轮调用 1 次 extract_select_context()
        self.assertEqual(ctx_calls, 1)
        self.assertEqual(index_gets["n"], 1)

        # 子场景：超过 TTL 后进入实际提交前自动刷新上下文
        with tempfile.TemporaryDirectory(prefix="scu_ttl_refresh_") as tmp2:
            gm2 = CourseGrabberManager(tmp2)
            gm2.config.sleep_time = 0.01
            gm2.config.sleep_jitter = 0.0
            c2 = _make_course(course_id="308002010", seq_no="01", name="过期自动刷新课", seats_free=0)
            gm2.add_task(c2)

            mono_clock = {"t": 1000.0}
            q2 = {"n": 0}
            tok_counter = {"n": 0}

            def fake_monotonic():
                return mono_clock["t"]

            def on_get2(url, **kwargs):
                if "getYzmPic" in url:
                    return _DummyResp(content=b"fakeimg")
                if "courseSelect/index" in url:
                    tok_counter["n"] += 1
                tok = f"{tok_counter['n']:032d}"
                return _DummyResp(text=f'<input id="tokenValue" value="{tok}" />')

            def on_post2(url, data=None, **kwargs):
                if "freeCourse/courseList" in url:
                    q2["n"] += 1
                    if q2["n"] == 1:
                        # 第 1 轮余量为 0，查完后时间推进 50 秒（超过 45s TTL）
                        mono_clock["t"] += 50.0
                        seats = 0
                    else:
                        seats = 1
                    return _DummyResp(json_data={
                        "rwRxkZlList": [{
                            "kch": "308002010", "kxh": "01", "kcm": "过期自动刷新课",
                            "bkskyl": seats, "zxjxjhh": "2026-2027-1-1",
                        }]
                    })
                if "checkInputCodeAndSubmit" in url:
                    submit_tokens.append((data or {}).get("tokenValue"))
                    return _DummyResp(text="ok")
                if "selectResult/query" in url:
                    return _DummyResp(json_data={"isFinish": True, "result": ["选课成功！"]})
                return _DummyResp(text="")

            client2 = _DummyUrpClient(_DummySession(on_get2, on_post2))
            with mock.patch("course_grabber.time.monotonic", side_effect=fake_monotonic), \
                 mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("8888")), \
                 mock.patch("course_grabber.time.sleep", return_value=None):
                ok, _ = gm2.start_engine(client2)
                self.assertTrue(ok)
                gm2._worker_thread.join(timeout=5)

            self.assertEqual(gm2.get_task(c2.kc_id).status, GrabStatus.SUCCESS)
            self.assertEqual(len(submit_tokens), 1)
            # 确认第 2 轮已因 TTL 过期重新刷新并使用了新 Token（而非首轮旧 Token）
            self.assertNotEqual(submit_tokens[0], f"{1:032d}")

    def test_23_human_captcha_submit_delay_and_interruptible_stop(self):
        self.assertEqual(CAPTCHA_SUBMIT_DELAY_RANGE, (0.65, 1.15))
        course = _make_course(course_id="307001010", seq_no="01", name="拟人延迟测试课", seats_free=3)

        # 1) 非 mocked time.sleep 下，启用的拟人停顿真实生效并顺利提交
        post_calls = {"n": 0}

        def on_get(url, **kwargs):
            if "getYzmPic" in url:
                return _DummyResp(content=b"fakeimg")
            return _DummyResp(text='<input id="tokenValue" value="78787878787878787878787878787878" />')

        def on_post(url, data=None, **kwargs):
            if "checkInputCodeAndSubmit" in url:
                post_calls["n"] += 1
                return _DummyResp(text="ok")
            if "selectResult/query" in url:
                return _DummyResp(json_data={"isFinish": True, "result": ["选课成功！"]})
            return _DummyResp(text="")

        sess = _DummySession(on_get, on_post)
        self.gm.config.major_id = "9182"
        with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("ab12")), \
             mock.patch.object(self.gm, "CAPTCHA_SUBMIT_DELAY_RANGE", (0.08, 0.10)), \
             mock.patch.object(self.gm, "_poll_select_result", return_value="选课成功！"):
            t0 = time.monotonic()
            res = self.gm.attempt_single_grab(
                session=sess,
                course=course,
                token="78787878787878787878787878787878",
                phase="free",
                student_id="2024141460001",
                stop_event=threading.Event(),
            )
            elapsed = time.monotonic() - t0

        self.assertTrue(res.ok)
        self.assertEqual(post_calls["n"], 1)
        self.assertGreaterEqual(elapsed, 0.07)

        # 2) 等待拟人停顿期间收到 stop_event 信号：及时中断返回，绝不发 POST
        post_calls_stop = {"n": 0}

        def on_post_forbidden(url, data=None, **kwargs):
            if "checkInputCodeAndSubmit" in url:
                post_calls_stop["n"] += 1
            return _DummyResp(text="ok")

        sess_stop = _DummySession(on_get, on_post_forbidden)
        stop_ev = threading.Event()
        stopper = threading.Timer(0.05, stop_ev.set)
        stopper.start()
        try:
            with mock.patch.object(CourseGrabberManager, "ocr", new_callable=mock.PropertyMock, return_value=_DummyOcr("ab12")), \
                 mock.patch.object(self.gm, "CAPTCHA_SUBMIT_DELAY_RANGE", (0.65, 1.15)):
                t0 = time.monotonic()
                res_stop = self.gm.attempt_single_grab(
                    session=sess_stop,
                    course=course,
                    token="78787878787878787878787878787878",
                    phase="free",
                    student_id="2024141460001",
                    stop_event=stop_ev,
                )
                elapsed_stop = time.monotonic() - t0
        finally:
            stopper.cancel()

        self.assertFalse(res_stop.ok)
        self.assertEqual(post_calls_stop["n"], 0)
        self.assertLess(elapsed_stop, 0.45)

    def test_24_course_property_and_category_filter_support(self):
        # 1) resolve_course_property: 原始字段 > 代码映射 > 类别关键词弱推断 > 阶段弱推断 > 空
        self.assertEqual(resolve_course_property({"kcsxmc": "必修"}, course_category="通识选修", phase="school"), "必修")
        self.assertEqual(resolve_course_property({"coursePropertiesName": "限选"}), "限选")
        self.assertEqual(resolve_course_property({"kcsxm": "001"}), "必修")
        self.assertEqual(resolve_course_property({"KCSX": "002"}), "选修")
        self.assertEqual(resolve_course_property({"kcsx": "003"}), "任选")
        self.assertEqual(resolve_course_property({"kcsxmc": "-"}, course_category="公共必修课"), "必修")
        self.assertEqual(resolve_course_property({}, course_category="中华文化(任选)"), "任选")
        self.assertEqual(resolve_course_property({}, course_category="专业限选"), "选修")
        self.assertEqual(resolve_course_property({}, course_category="中华文化", phase="school"), "任选")
        self.assertEqual(resolve_course_property({}, course_category="中华文化", phase="depart"), "任选")
        self.assertEqual(resolve_course_property({}, course_category="中华文化", phase="free"), "")
        self.assertEqual(resolve_course_property({"kcsxmc": "null"}, phase="plan"), "")

        # 2) parse_kclbdm_options_from_html: 过滤占位项、解实体转义、按 code 去重
        sample_html = """
        <html><body>
          <select name="xq" id="xq"><option value="01">望江</option></select>
          <select class="form-control" name="kclbdm" id="kclbdm">
            <option value="">--请选择--</option>
            <option value="0">全部</option>
            <option value="-1">不限</option>
            <option value="001">中华文化</option>
            <option value="002">艺术 &amp; 审美</option>
            <option value="001">重复项</option>
          </select>
        </body></html>
        """
        opts = parse_kclbdm_options_from_html(sample_html)
        self.assertEqual(
            opts,
            [
                {"code": "001", "name": "中华文化"},
                {"code": "002", "name": "艺术 & 审美"},
            ],
        )

        # 兜底 kclbdm2
        fallback_html = '<select id="kclbdm2"><option value="10">通识核心</option></select>'
        self.assertEqual(parse_kclbdm_options_from_html(fallback_html), [{"code": "10", "name": "通识核心"}])
        self.assertEqual(parse_kclbdm_options_from_html(""), [])

        # 3) get_course_categories 缓存命中、refresh 强制刷新与异常降级
        get_hits = []

        def on_get_cat(url, **kwargs):
            get_hits.append(url)
            return _DummyResp(text=sample_html)

        def on_post_cat(url, data=None, **kwargs):
            return _DummyResp(
                json_data={
                    "rwRxkZlList": [
                        {
                            "kch": "902001010",
                            "kxh": "01",
                            "kcm": "论语导读",
                            "skjs": "周老师",
                            "kclbmc": "中华文化",
                            "kcsxmc": "任选",
                            "bkskyl": 12,
                            "bkskrl": 80,
                            "zxjxjhh": "2026-2027-2-1",
                        }
                    ]
                }
            )

        with tempfile.TemporaryDirectory(prefix="scu_cat_") as tmp_dir:
            gm = CourseGrabberManager(tmp_dir)
            sess = _DummySession(on_get_cat, on_post_cat)
            cats1 = gm.get_course_categories(sess, phase="free")
            cats2 = gm.get_course_categories(sess, phase="free")
            self.assertEqual(cats1, opts)
            self.assertEqual(cats2, opts)
            free_idx_gets = [u for u in get_hits if "freeCourse/index" in u]
            self.assertEqual(len(free_idx_gets), 1)

            # refresh=True 跳过缓存重新拉取
            gm.get_course_categories(sess, phase="free", refresh=True)
            free_idx_gets_after = [u for u in get_hits if "freeCourse/index" in u]
            self.assertEqual(len(free_idx_gets_after), 2)

            # 异常场景优雅降级返回 []
            def on_get_err(url, **kwargs):
                raise RuntimeError("boom")

            err_sess = _DummySession(on_get_err, on_post_cat)
            self.assertEqual(gm.get_course_categories(err_sess, phase="free"), [])

            # 4) free 阶段选定 category_code 时支持空关键词检索并透传 kclbdm，同时补全 course_property/course_category_code
            posted = []

            def on_post_record(url, data=None, **kwargs):
                posted.append((url, dict(data or {})))
                return on_post_cat(url, data=data, **kwargs)

            sess2 = _DummySession(on_get_cat, on_post_record)
            found = gm.search_courses(sess2, "", phase="free", category_code="001")
            self.assertEqual(len(found), 1)
            self.assertEqual(posted[0][1].get("kclbdm"), "001")
            self.assertEqual(posted[0][1].get("kch"), "")
            self.assertEqual(posted[0][1].get("kcm"), "")
            self.assertEqual(found[0].course_property, "任选")
            self.assertEqual(found[0].course_category, "中华文化")
            self.assertEqual(found[0].course_category_code, "001")

            # 5) FastAPI 路由校验 /api/grab/categories、/api/grab/search?categoryCode=001 与任务持久化字段
            from fastapi import FastAPI
            from fastapi.testclient import TestClient
            import routers.grab as grab_router

            app = FastAPI()
            app.include_router(grab_router.router)
            tc = TestClient(app)
            dummy_client = _DummyUrpClient(sess2)

            with mock.patch.object(grab_router, "grabber_manager", gm), \
                 mock.patch.object(grab_router.state, "ensure_authenticated", return_value=None), \
                 mock.patch.object(grab_router.state, "client", dummy_client):
                r_cats = tc.get("/api/grab/categories?phase=free")
                self.assertEqual(r_cats.status_code, 200)
                self.assertEqual(r_cats.json()["count"], 2)
                self.assertEqual(r_cats.json()["categories"][0], {"code": "001", "name": "中华文化"})

                r_search = tc.get("/api/grab/search?phase=free&categoryCode=001")
                self.assertEqual(r_search.status_code, 200)
                s_body = r_search.json()
                self.assertEqual(s_body["categoryCode"], "001")
                self.assertEqual(s_body["count"], 1)
                self.assertEqual(s_body["courses"][0]["courseProperty"], "任选")
                self.assertEqual(s_body["courses"][0]["courseCategoryCode"], "001")

                r_add = tc.post(
                    "/api/grab/tasks",
                    json={
                        "courseId": "902001010",
                        "seqNo": "01",
                        "name": "论语导读",
                        "courseCategory": "中华文化",
                        "courseCategoryCode": "001",
                        "courseProperty": "任选",
                        "planId": "2026-2027-2-1",
                    },
                )
                self.assertEqual(r_add.status_code, 200)

                r_tasks = tc.get("/api/grab/tasks")
                self.assertEqual(r_tasks.status_code, 200)
                c_out = r_tasks.json()["tasks"][0]["course"]
                self.assertEqual(c_out["courseProperty"], "任选")
                self.assertEqual(c_out["courseCategoryCode"], "001")

                # 重载确认历史任务反序列化保留字段
                gm_reload = CourseGrabberManager(tmp_dir)
                reloaded_course = gm_reload.tasks[0].course
                self.assertEqual(reloaded_course.course_property, "任选")
                self.assertEqual(reloaded_course.course_category_code, "001")


if __name__ == "__main__":
    unittest.main()

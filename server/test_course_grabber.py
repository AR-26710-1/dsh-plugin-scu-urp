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
import unittest
from pathlib import Path
from unittest import mock

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from course_grabber import (
    CourseGrabberManager,
    CourseItem,
    GrabOutcomeKind,
    GrabStatus,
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
        # 用例 A: bkskyl = -15 (预选超选池)，且 yxkclist 状态码为 002 (预选中)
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


if __name__ == "__main__":
    unittest.main()

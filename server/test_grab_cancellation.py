"""选课任务取消、重启与互斥组的离线回归测试。"""
import datetime
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SERVER_DIR = Path(__file__).resolve().parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import course_grabber as grab


class OfflineManager(grab.CourseGrabberManager):
    """保留真实队列和后台线程，仅模拟外部查询与提交。"""

    def __init__(self, directory):
        super().__init__(directory)
        self.config.sleep_time = 0.2
        self.config.sleep_jitter = 0
        self.submissions = []

    def extract_select_context(self, session, **kwargs):
        return {"token": "offline"}

    def search_courses(self, session, keyword, **kwargs):
        return [course(keyword)]

    def attempt_single_grab(self, course, **kwargs):
        self.submissions.append(course.course_id)
        return grab.GrabAttemptResult(True, "模拟成功", grab.GrabOutcomeKind.SUCCESS)


def course(name):
    return grab.CourseItem(name, "01", name, "模拟", seats_free=1)


def future_time(seconds=120):
    return (datetime.datetime.now() + datetime.timedelta(seconds=seconds)).isoformat(
        sep=" ", timespec="milliseconds"
    )


class QueueTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.manager = OfflineManager(directory.name)
        self.client = SimpleNamespace(is_logged_in=True, username="offline", session=object())
        self.errors = []
        hook = patch.object(threading, "excepthook", lambda event: self.errors.append(event.exc_value))
        hook.start()
        self.addCleanup(hook.stop)

    def tearDown(self):
        if self.manager.get_status_overview()["isRunning"]:
            self.manager.stop_engine()
        if self.manager._worker_thread:
            self.join_worker(self.manager._worker_thread)
        self.assertEqual(self.errors, [])

    def join_worker(self, worker):
        worker.join(timeout=3)
        self.assertFalse(worker.is_alive())

    def test_group_success_skips_peer_but_not_independent_course(self):
        m = self.manager
        m.add_task(course("A"), group_id=1)
        peer = m.add_task(course("B"), group_id=1)
        m.add_task(course("C"))
        self.assertTrue(m.start_engine(self.client)[0])
        self.join_worker(m._worker_thread)
        self.assertEqual(m.submissions, ["A", "C"])
        self.assertEqual(m.get_task(peer.kc_id).status, grab.GrabStatus.CANCELLED)
        self.assertEqual(m.get_task(peer.kc_id).attempts, 0)

    def test_cancel_countdown_returns_task_to_waiting_and_allows_restart(self):
        m = self.manager
        task = m.add_task(course("A"))
        self.assertTrue(m.set_scheduled_time(future_time(), self.client)[0])
        self.assertTrue(m.get_scheduled_status()["isWaiting"])
        self.assertTrue(m.cancel_scheduled()[0])
        self.join_worker(m._worker_thread)
        self.assertFalse(m.get_status_overview()["isRunning"])
        self.assertFalse(m.get_scheduled_status()["hasScheduled"])
        self.assertFalse(m.get_scheduled_status()["isWaiting"])
        self.assertEqual(m.get_task(task.kc_id).status, grab.GrabStatus.WAITING)
        self.assertEqual(m.submissions, [])
        restored = OfflineManager(m.data_dir)
        self.assertFalse(restored.get_scheduled_status()["hasScheduled"])
        self.assertEqual(restored.get_task(task.kc_id).status, grab.GrabStatus.WAITING)
        self.assertTrue(m.start_engine(self.client)[0])
        self.join_worker(m._worker_thread)
        self.assertEqual(m.submissions, ["A"])

    def test_cancel_during_preheat_then_rearm_before_old_worker_exits(self):
        m = self.manager
        m.add_task(course("A"))
        entered, release = threading.Event(), threading.Event()

        def verify_session():
            entered.set()
            return release.wait(3)

        self.client.verify_session_alive = verify_session
        self.assertTrue(m.set_scheduled_time(future_time(20), self.client)[0])
        old_worker = m._worker_thread
        try:
            self.assertTrue(entered.wait(2))
            self.assertTrue(m.cancel_scheduled()[0])
            self.assertTrue(m.set_scheduled_time(future_time(), self.client)[0])
        finally:
            release.set()
            self.join_worker(old_worker)
        self.assertTrue(m.get_scheduled_status()["isWaiting"])
        self.assertEqual(m.get_status_overview()["grabbingCount"], 1)
        self.assertEqual(m.submissions, [])

    def test_deadline_runs_once_and_clears_schedule(self):
        m = self.manager
        m.add_task(course("A"))
        start = datetime.datetime.now().replace(microsecond=0)
        deadline = start + datetime.timedelta(seconds=10)
        with patch.object(grab, "time", wraps=time) as clock:
            clock.time.return_value = start.timestamp()

            def finish_preheat():
                clock.time.return_value = deadline.timestamp()
                raise OSError("模拟预热超时")

            self.client.verify_session_alive = finish_preheat
            self.assertTrue(m.set_scheduled_time(str(deadline), self.client)[0])
            self.join_worker(m._worker_thread)
        self.assertEqual(m.submissions, ["A"])
        self.assertFalse(m.get_scheduled_status()["hasScheduled"])
        self.assertFalse(OfflineManager(m.data_dir).get_scheduled_status()["hasScheduled"])

    def test_rejected_schedule_does_not_leave_a_timer(self):
        m = self.manager
        self.assertFalse(m.set_scheduled_time(future_time(), self.client)[0])
        self.assertFalse(m.get_scheduled_status()["hasScheduled"])
        self.assertFalse(OfflineManager(m.data_dir).get_scheduled_status()["hasScheduled"])

    def test_removed_task_is_not_submitted_after_search_returns(self):
        m = self.manager
        task = m.add_task(course("A"))

        def remove_while_searching(session, keyword, **kwargs):
            m.remove_task(task.kc_id)
            return [course(keyword)]

        m.search_courses = remove_while_searching
        self.assertTrue(m.start_engine(self.client)[0])
        self.join_worker(m._worker_thread)
        self.assertEqual(m.submissions, [])


if __name__ == "__main__":
    unittest.main()

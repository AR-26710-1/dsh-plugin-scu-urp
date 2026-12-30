"""
SCU 智能选课与抢课引擎领域路由
"""
import asyncio
import json
import math
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

import state
from course_grabber import (
    CourseItem,
    PHASE_META,
    format_schedules_text,
    grabber_manager,
    parse_course_schedules,
)

router = APIRouter()


class GrabTaskAddRequest(BaseModel):
    courseId: str
    seqNo: str
    name: str
    teacher: Optional[str] = ""
    seatsFree: Optional[int] = 0
    capacity: Optional[int] = 0
    classroom: Optional[str] = ""
    planId: Optional[str] = ""
    schedule: Optional[str] = ""
    credit: Optional[float] = 0.0
    campus: Optional[str] = ""
    courseCategory: Optional[str] = ""
    courseCategoryCode: Optional[str] = ""
    courseProperty: Optional[str] = ""
    restriction: Optional[str] = ""
    groupId: Optional[int] = None
    schedules: Optional[List[Dict[str, Any]]] = None
    raw: Optional[Dict[str, Any]] = None


class GrabTaskGroupUpdateRequest(BaseModel):
    groupId: Optional[int] = None
    createNew: Optional[bool] = False


class GrabTasksReorderRequest(BaseModel):
    orderedKcIds: List[str]


class GrabTasksClearRequest(BaseModel):
    onlyFinished: Optional[bool] = False


class GrabConfigUpdateRequest(BaseModel):
    sleepTime: Optional[float] = None
    sleepJitter: Optional[float] = None
    maxFailures: Optional[int] = None
    phase: Optional[str] = None
    majorId: Optional[str] = None
    ignoreSeatsLimit: Optional[bool] = None
    sleep_time: Optional[float] = None
    sleep_jitter: Optional[float] = None
    max_failures: Optional[int] = None
    major_id: Optional[str] = None
    ignore_seats_limit: Optional[bool] = None


class GrabScheduledRequest(BaseModel):
    scheduledTime: Optional[str] = None
    scheduled_time: Optional[str] = None


@router.get("/api/grab/phases")
async def get_grab_phases_api():
    """获取四川大学支持的选课阶段元数据及当前选定阶段"""
    phases = list(PHASE_META.values())
    return {
        "currentPhase": grabber_manager.config.phase,
        "current_phase": grabber_manager.config.phase,
        "phases": phases,
    }


@router.get("/api/grab/major-id")
def get_major_id_api(refresh: bool = Query(default=False, description="是否重新从教务处探测")):
    """获取当前学生的方案计划号 (fajhh)"""
    state.ensure_authenticated()
    major_id = grabber_manager.config.major_id
    if refresh or not major_id:
        try:
            detected = grabber_manager.fetch_major_id(state.client.session, auto_save=True)
            if detected:
                major_id = detected
        except Exception:
            pass
    return {
        "majorId": major_id or "",
        "username": state.client.username,
        "studentName": state.client.student_name,
    }


@router.get("/api/grab/categories")
def get_grab_categories_api(
    phase: str = Query(default="free", description="选课阶段 (plan, depart, school, free)"),
    majorId: Optional[str] = Query(default=None, description="自定义方案计划号"),
    refresh: bool = Query(default=False, description="是否忽略缓存重新抓取"),
):
    """获取指定选课阶段的官方课程类别 (kclbdm) 选项列表"""
    state.ensure_authenticated()
    target_phase = phase if phase in PHASE_META else "free"
    try:
        fajhh = majorId.strip() if majorId else (grabber_manager.config.major_id or "")
        categories = grabber_manager.get_course_categories(
            session=state.client.session,
            phase=target_phase,
            major_id=fajhh,
            refresh=bool(refresh),
        )
        return {
            "success": True,
            "phase": target_phase,
            "count": len(categories),
            "categories": categories,
        }
    except HTTPException:
        raise
    except Exception:
        return {
            "success": True,
            "phase": target_phase,
            "count": 0,
            "categories": [],
        }


@router.get("/api/grab/search")
def search_courses_api(
    keyword: str = Query(default="", description="课程名称或课程号（方案/系任/校任选课或选定课程类别后支持留空）"),
    phase: str = Query(default="free", description="选课阶段 (plan, depart, school, free)"),
    majorId: Optional[str] = Query(default=None, description="自定义方案计划号"),
    categoryCode: str = Query(default="", description="课程类别代码 (kclbdm)"),
    kclbdm: str = Query(default="", description="课程类别代码别名"),
):
    """按关键词与课程类别检索课程列表（方案/系任/校任选课或指定类别支持留空关键词浏览）"""
    state.ensure_authenticated()
    meta = PHASE_META.get(phase, PHASE_META["free"])
    clean_kw = (keyword or "").strip()
    clean_cat = (categoryCode or kclbdm or "").strip()
    if not clean_kw and not clean_cat and not meta.get("allowEmptySearch", False):
        return {
            "success": True,
            "keyword": "",
            "phase": phase,
            "categoryCode": "",
            "count": 0,
            "courses": [],
        }
    try:
        fajhh = majorId.strip() if majorId else (grabber_manager.config.major_id or "")
        courses = grabber_manager.search_courses(
            session=state.client.session,
            keyword=clean_kw,
            phase=phase,
            major_id=fajhh,
            category_code=clean_cat,
        )
        data = [
            {
                "kcId": c.kc_id,
                "displayId": c.display_id,
                "courseId": c.course_id,
                "seqNo": c.seq_no,
                "name": c.name,
                "teacher": c.teacher,
                "seatsFree": c.seats_free,
                "capacity": c.capacity,
                "classroom": c.classroom,
                "planId": c.plan_id,
                "schedule": c.schedule,
                "credit": c.credit,
                "campus": c.campus,
                "courseCategory": c.course_category,
                "courseCategoryCode": c.course_category_code,
                "courseProperty": c.course_property,
                "restriction": c.restriction,
                "schedules": c.schedules,
                "raw": c.raw,
            }
            for c in courses
        ]
        return {
            "success": True,
            "keyword": clean_kw,
            "phase": phase,
            "categoryCode": clean_cat,
            "count": len(data),
            "courses": data,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"检索课程失败: {str(e)}")


@router.get("/api/grab/selected")
def get_selected_courses_api(
    phase: Optional[str] = Query(default=None, description="选课阶段 (free, plan, depart, school)"),
    source: str = Query(default="auto", description="数据源 (auto, selection, schedule)"),
):
    """获取当前已选中的课程列表（含结构化排课时间，用于周课表渲染与冲突比对）"""
    state.ensure_authenticated()
    try:
        snapshot = grabber_manager.get_selected_courses_snapshot(
            state.client.session,
            phase=phase or grabber_manager.config.phase,
            major_id=grabber_manager.config.major_id,
            source=source,
            fallback_schedule_fn=state.client.get_schedule,
        )
        return snapshot
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取已选课程列表失败: {str(e)}")


@router.get("/api/grab/tasks")
def get_grab_tasks_api():
    """获取当前抢课任务队列（同步路由避免在主事件循环争抢 grabber_manager._lock）"""
    tasks_data = []
    with grabber_manager._lock:
        for t in grabber_manager.tasks:
            c = t.course
            tasks_data.append({
                "kcId": t.kc_id,
                "status": t.status.value,
                "groupId": t.group_id,
                "attempts": t.attempts,
                "lastMessage": t.last_message,
                "errorCategory": t.error_category,
                "autoCancelled": t.auto_cancelled,
                "groupCompleted": t.group_completed,
                "manualUngrouped": t.manual_ungrouped,
                "createdAt": t.created_at,
                "updatedAt": t.updated_at,
                "course": {
                    "kcId": c.kc_id,
                    "displayId": c.display_id,
                    "courseId": c.course_id,
                    "seqNo": c.seq_no,
                    "name": c.name,
                    "teacher": c.teacher,
                    "seatsFree": c.seats_free,
                    "capacity": c.capacity,
                    "classroom": c.classroom,
                    "planId": c.plan_id,
                    "schedule": c.schedule,
                    "credit": c.credit,
                    "campus": c.campus,
                    "courseCategory": c.course_category,
                    "courseCategoryCode": c.course_category_code,
                    "courseProperty": c.course_property,
                    "restriction": c.restriction,
                    "schedules": c.schedules,
                },
            })
    return {
        "tasks": tasks_data,
        "count": len(tasks_data),
        "status": grabber_manager.get_status_overview(),
    }


@router.post("/api/grab/tasks")
def add_grab_task_api(req: GrabTaskAddRequest):
    """将目标课程添加到抢课任务队列中，支持指定互斥备选组 (groupId)"""
    raw_dict = req.raw or {}
    schedules = req.schedules if (isinstance(req.schedules, list) and len(req.schedules) > 0) else parse_course_schedules(raw_dict)
    schedule_str = (req.schedule or "").strip() or format_schedules_text(schedules)
    course = CourseItem(
        course_id=req.courseId.strip(),
        seq_no=req.seqNo.strip(),
        name=req.name.strip(),
        teacher=req.teacher.strip() if req.teacher else "",
        seats_free=req.seatsFree or 0,
        capacity=req.capacity or 0,
        classroom=req.classroom or "",
        plan_id=req.planId or "",
        schedule=schedule_str,
        credit=req.credit or 0.0,
        campus=req.campus or "",
        course_category=req.courseCategory or "",
        course_category_code=(req.courseCategoryCode or "").strip(),
        course_property=(req.courseProperty or "").strip(),
        restriction=req.restriction or "",
        schedules=schedules,
        raw=raw_dict,
    )
    try:
        task, meta = grabber_manager.add_task_with_meta(course, group_id=req.groupId)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    notice = meta.get("notice") or ""
    base_msg = f"成功将《{course.name}》({course.display_id}) 添加至抢课队列"
    if notice:
        if meta.get("autoGrouped") or meta.get("alreadySucceededSameCourse"):
            full_msg = f"{base_msg}；{notice}"
        else:
            full_msg = notice
    else:
        full_msg = base_msg
    return {
        "success": True,
        "message": full_msg,
        "autoGrouped": bool(meta.get("autoGrouped", False)),
        "groupedPeerCount": int(meta.get("groupedPeerCount", 0)),
        "alreadySucceededSameCourse": bool(meta.get("alreadySucceededSameCourse", False)),
        "notice": notice,
        "task": {
            "kcId": task.kc_id,
            "status": task.status.value,
            "groupId": task.group_id,
            "groupCompleted": task.group_completed,
            "manualUngrouped": task.manual_ungrouped,
        },
    }


@router.put("/api/grab/tasks/{kc_id}/group")
def update_grab_task_group_api(kc_id: str, req: GrabTaskGroupUpdateRequest):
    """调整指定抢课任务的选课组（新建组、移入已有组或移出为独立抢课）"""
    ok, msg, task, status_code = grabber_manager.update_task_group(
        kc_id,
        group_id=req.groupId,
        create_new=bool(req.createNew),
    )
    if not ok or task is None:
        raise HTTPException(status_code=status_code, detail=msg)
    return {
        "success": True,
        "message": msg,
        "task": {
            "kcId": task.kc_id,
            "status": task.status.value,
            "groupId": task.group_id,
            "groupCompleted": task.group_completed,
            "manualUngrouped": task.manual_ungrouped,
        },
    }


@router.delete("/api/grab/tasks/{kc_id}")
def delete_grab_task_api(kc_id: str):
    """从抢课队列中移除指定课程任务"""
    ok = grabber_manager.remove_task(kc_id)
    if not ok:
        raise HTTPException(status_code=404, detail="未找到该抢课任务")
    return {"success": True, "message": f"任务 {kc_id} 已成功移除"}


@router.post("/api/grab/tasks/{kc_id}/requeue")
def requeue_grab_task_api(kc_id: str):
    """将已取消或熔断的抢课任务重新放回待抢队列（拦截已结束选课组）"""
    ok, msg, task, status_code = grabber_manager.requeue_task_checked(kc_id)
    if not ok or task is None:
        raise HTTPException(status_code=status_code, detail=msg)
    return {
        "success": True,
        "message": msg,
        "task": {
            "kcId": task.kc_id,
            "status": task.status.value,
            "groupId": task.group_id,
            "groupCompleted": task.group_completed,
            "manualUngrouped": task.manual_ungrouped,
        },
    }


@router.post("/api/grab/tasks/clear")
def clear_grab_tasks_api(payload: GrabTasksClearRequest = Body(default=GrabTasksClearRequest())):
    """清空抢课队列（支持只清空已完成/终态任务）"""
    grabber_manager.clear_tasks(only_finished=bool(payload.onlyFinished))
    return {"success": True, "message": "队列已清空"}


@router.put("/api/grab/tasks/reorder")
def reorder_grab_tasks_api(req: GrabTasksReorderRequest):
    """批量调整抢课队列任务优先级顺序"""
    grabber_manager.reorder_tasks(req.orderedKcIds)
    return {"success": True, "message": "任务优先级顺序已更新"}


@router.post("/api/grab/start")
def start_grab_api():
    """启动后台抢课守护线程"""
    state.ensure_authenticated()
    ok, msg = grabber_manager.start_engine(state.client)
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return {
        "success": True,
        "message": msg,
        "status": grabber_manager.get_status_overview(),
    }


@router.post("/api/grab/stop")
def stop_grab_api():
    """停止后台抢课守护线程"""
    ok, msg = grabber_manager.stop_engine()
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return {
        "success": True,
        "message": msg,
        "status": grabber_manager.get_status_overview(),
    }


@router.get("/api/grab/status")
def get_grab_status_api():
    """获取当前抢课运行状态（同步路由避免事件循环锁争抢）"""
    return grabber_manager.get_status_overview()


@router.get("/api/grab/logs")
def get_grab_logs_api(since_id: int = Query(default=0, description="增量日志序列号游标")):
    """增量拉取最新的抢课控制台日志"""
    logs = grabber_manager.get_logs(since_id=since_id)
    latest_id = logs[-1]["id"] if logs else since_id
    return {
        "logs": logs,
        "count": len(logs),
        "latestId": latest_id,
        "last_id": latest_id,
        "isRunning": grabber_manager.is_running,
    }


@router.get("/api/grab/config")
def get_grab_config_api():
    """获取抢课配置参数"""
    with grabber_manager._lock:
        cfg = grabber_manager.config
        return {
            "sleepTime": cfg.sleep_time,
            "sleepJitter": cfg.sleep_jitter,
            "maxFailures": cfg.max_failures,
            "phase": cfg.phase,
            "majorId": cfg.major_id,
            "scheduledTime": cfg.scheduled_time,
            "ignoreSeatsLimit": cfg.ignore_seats_limit,
            "sleep_time": cfg.sleep_time,
            "sleep_jitter": cfg.sleep_jitter,
            "max_failures": cfg.max_failures,
            "major_id": cfg.major_id,
            "scheduled_time": cfg.scheduled_time,
            "ignore_seats_limit": cfg.ignore_seats_limit,
        }


@router.post("/api/grab/config")
def update_grab_config_api(req: GrabConfigUpdateRequest):
    """更新抢课配置参数（加锁 + 数值有限性与上下界校验）"""
    sleep_time = req.sleepTime if req.sleepTime is not None else req.sleep_time
    sleep_jitter = req.sleepJitter if req.sleepJitter is not None else req.sleep_jitter
    max_failures = req.maxFailures if req.maxFailures is not None else req.max_failures
    major_id = req.majorId if req.majorId is not None else req.major_id
    ignore_seats = req.ignoreSeatsLimit if req.ignoreSeatsLimit is not None else req.ignore_seats_limit

    with grabber_manager._lock:
        cfg = grabber_manager.config
        if sleep_time is not None:
            val = float(sleep_time)
            if not math.isfinite(val):
                raise HTTPException(status_code=400, detail="休眠间隔必须为有效数字")
            cfg.sleep_time = max(0.2, min(60.0, val))
        if sleep_jitter is not None:
            val = float(sleep_jitter)
            if not math.isfinite(val):
                raise HTTPException(status_code=400, detail="随机抖动必须为有效数字")
            cfg.sleep_jitter = max(0.0, min(30.0, val))
        if max_failures is not None:
            cfg.max_failures = max(1, min(1000, int(max_failures)))
        if req.phase is not None and req.phase in PHASE_META:
            cfg.phase = req.phase
        if major_id is not None:
            cfg.major_id = major_id.strip()
        if ignore_seats is not None:
            cfg.ignore_seats_limit = bool(ignore_seats)

        snapshot = {
            "sleepTime": cfg.sleep_time,
            "sleepJitter": cfg.sleep_jitter,
            "maxFailures": cfg.max_failures,
            "phase": cfg.phase,
            "majorId": cfg.major_id,
            "scheduledTime": cfg.scheduled_time,
            "ignoreSeatsLimit": cfg.ignore_seats_limit,
            "ignore_seats_limit": cfg.ignore_seats_limit,
        }

    grabber_manager.save_config()
    return {
        "success": True,
        "message": "抢课配置参数已保存",
        "config": snapshot,
    }


@router.get("/api/grab/logs/stream")
async def stream_grab_logs_api(request: Request):
    """
    通过 SSE (Server-Sent Events) 实时推送抢课终端日志流
    支持心跳保持、优雅关停秒断、连接自动回收与历史最近日志无缝回放
    """
    async def event_generator():
        loop = asyncio.get_running_loop()
        q = asyncio.Queue(maxsize=200)
        grabber_manager.subscribe_logs(q, loop)
        try:
            recent = grabber_manager.get_logs(since_id=max(0, grabber_manager._log_counter - 25))
            last_sent_id = 0
            for item in recent:
                item_id = int(item.get("id") or 0) if isinstance(item, dict) else 0
                if item_id > last_sent_id:
                    last_sent_id = item_id
                yield f"data: {json.dumps({'type': 'log', 'log': item}, ensure_ascii=False)}\n\n"

            while not state.shutdown_event.is_set():
                if await request.is_disconnected():
                    break
                try:
                    item = await asyncio.wait_for(q.get(), timeout=1.0)
                    item_id = int(item.get("id") or 0) if isinstance(item, dict) else 0
                    if item_id and item_id <= last_sent_id:
                        continue
                    if item_id > last_sent_id:
                        last_sent_id = item_id
                    yield f"data: {json.dumps({'type': 'log', 'log': item}, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    if state.shutdown_event.is_set():
                        break
                    yield ": ping\n\n"
        finally:
            grabber_manager.unsubscribe_logs(q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/api/grab/scheduled")
def get_grab_scheduled_api():
    """获取当前毫秒级定时开抢任务状态、目标时间与剩余倒计时"""
    return grabber_manager.get_scheduled_status()


@router.post("/api/grab/scheduled")
def set_grab_scheduled_api(req: GrabScheduledRequest):
    """设置毫秒级定时开抢时间并启动后台待命与开抢前 30s 自动预热机制"""
    state.ensure_authenticated()
    target_time = (req.scheduledTime or req.scheduled_time or "").strip()
    if not target_time:
        raise HTTPException(status_code=400, detail="请指定定时开抢时间")
    ok, msg, data = grabber_manager.set_scheduled_time(target_time, state.client)
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return {
        "success": True,
        "message": msg,
        "scheduled": data,
    }


@router.delete("/api/grab/scheduled")
@router.post("/api/grab/scheduled/cancel")
def cancel_grab_scheduled_api():
    """取消定时开抢计划"""
    ok, msg = grabber_manager.cancel_scheduled()
    return {
        "success": True,
        "message": msg,
        "scheduled": grabber_manager.get_scheduled_status(),
    }

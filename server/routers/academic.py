"""
教务处核心业务领域路由：课表、日历导出 (GET + POST 自定义排课合并)、成绩与 CSV 导出、考试、空闲教室、待办、培养方案
"""
import asyncio
import csv
import datetime
import io
import threading
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, HTTPException, Query, Response
from pydantic import BaseModel

import state
from storage_utils import update_json_atomic

# 独立轻量并发门控：防止 ADB 下载/批量写入等长耗时阻塞操作耗尽 FastAPI 默认 40 线程池
_adb_semaphore = threading.BoundedSemaphore(2)
from calendar_exporter import (
    _normalize_alarm_minutes_list,
    append_vevents_to_ics,
    build_exam_vevent_lines,
    collect_exam_events,
    collect_schedule_events,
    generate_exams_ics,
    generate_ics,
    merge_schedule_with_customizations,
)
from android_calendar_sync import (
    adb_pair_and_connect,
    cleanup_synced_events,
    download_platform_tools,
    get_adb_status,
    inspect_device_calendar,
    sync_events_to_android,
)
from lan_calendar_share import lan_share_manager

router = APIRouter()


class ScheduleExportIcsRequest(BaseModel):
    startDate: Optional[str] = None
    alarmMinutes: int = 15
    download: bool = False
    overrides: Optional[Dict[str, Any]] = None
    customCourses: Optional[List[Dict[str, Any]]] = None
    includeExams: bool = False
    examAlarmMinutesList: Optional[List[int]] = None
    includePastExams: bool = False


class ExamQuizSubmitRequest(BaseModel):
    answers: Optional[Dict[str, Any]] = None
    tokenValue: Optional[str] = None
    autoFill: bool = False


class ExamExportIcsRequest(BaseModel):
    alarmMinutesList: Optional[List[int]] = None
    alarmMinutes: Optional[int] = None
    includePast: bool = False
    download: bool = False


class CalendarLanShareRequest(BaseModel):
    kind: str = "schedule"
    startDate: Optional[str] = None
    alarmMinutes: int = 15
    overrides: Optional[Dict[str, Any]] = None
    customCourses: Optional[List[Dict[str, Any]]] = None
    includeExams: bool = False
    examAlarmMinutesList: Optional[List[int]] = None
    includePast: bool = False
    preferredIp: Optional[str] = None


class CalendarLanShareSwitchIpRequest(BaseModel):
    ip: str


class CustomExamUpsertRequest(BaseModel):
    id: Optional[str] = None
    courseName: str
    examName: Optional[str] = "自主安排"
    examDate: Optional[str] = ""
    startTime: Optional[str] = ""
    endTime: Optional[str] = ""
    examTime: Optional[str] = ""
    location: Optional[str] = ""
    seatNumber: Optional[str] = ""
    examTip: Optional[str] = ""


class AdbConnectRequest(BaseModel):
    hostPort: str
    pairHostPort: Optional[str] = None
    pairCode: Optional[str] = None


class AdbCalendarSyncRequest(BaseModel):
    serial: str
    kind: str = "schedule"
    startDate: Optional[str] = None
    alarmMinutes: int = 15
    overrides: Optional[Dict[str, Any]] = None
    customCourses: Optional[List[Dict[str, Any]]] = None
    includeExams: bool = False
    examAlarmMinutesList: Optional[List[int]] = None
    includePast: bool = False
    calendarId: Optional[int] = None
    forceReminder: bool = True
    preferFallback: bool = False


class AdbCalendarCleanupRequest(BaseModel):
    serial: str
    scope: str = "all"


def _get_cached_or_fetch_schedule(refresh: bool = False) -> Dict[str, Any]:
    """优先复用 3 分钟内存缓存获取课表数据（内置 Per-Key Single-Flight 防并发击穿）"""
    return state.api_cache.get_or_fetch(
        "schedule",
        ttl_seconds=180,
        fetcher=state.client.get_schedule,
        force_refresh=refresh,
    )


def _get_cached_or_fetch_grades(refresh: bool = False) -> Dict[str, Any]:
    """优先复用 5 分钟内存缓存获取成绩数据（内置 Per-Key Single-Flight 防并发击穿）"""
    return state.api_cache.get_or_fetch(
        "grades",
        ttl_seconds=300,
        fetcher=state.client.get_grades,
        force_refresh=refresh,
    )


def _normalize_custom_exam_record(req: CustomExamUpsertRequest, existing_id: Optional[str] = None) -> Dict[str, Any]:
    course_name = (req.courseName or "").strip()
    if not course_name:
        raise HTTPException(status_code=400, detail="请填写考试课程名称")

    exam_date = (req.examDate or "").strip()
    if exam_date:
        try:
            datetime.date.fromisoformat(exam_date)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的考试日期格式: {exam_date}，需为 YYYY-MM-DD")

    start_time = (req.startTime or "").strip()
    end_time = (req.endTime or "").strip()
    exam_time = (req.examTime or "").strip()

    if not exam_time and exam_date:
        if start_time and end_time:
            exam_time = f"{exam_date} {start_time}-{end_time}"
        elif start_time:
            exam_time = f"{exam_date} {start_time}"
        else:
            exam_time = exam_date

    exam_name = (req.examName or "").strip() or "自主安排"
    record_id = (existing_id or req.id or "").strip() or f"custom_exam_{uuid.uuid4().hex[:10]}"

    return {
        "id": record_id,
        "courseName": course_name,
        "courseCode": "",
        "unitNumber": "",
        "termName": "",
        "examName": exam_name,
        "examDate": exam_date,
        "startTime": start_time,
        "endTime": end_time,
        "examTime": exam_time,
        "location": (req.location or "").strip(),
        "seatNumber": (req.seatNumber or "").strip(),
        "admissionNumber": "",
        "examTip": (req.examTip or "").strip(),
        "status": exam_name,
        "isCustom": True,
        "updatedAt": int(datetime.datetime.now().timestamp()),
    }


def _merge_official_and_custom_exams(official_data: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """将官方考试日程与本地自主添加的考试安排安全合并（不修改缓存原对象）"""
    merged = dict(official_data or {})
    custom_exams = [dict(item, isCustom=True) for item in state.load_custom_exams() if isinstance(item, dict)]

    if merged.get("quizRequired"):
        merged["customExams"] = custom_exams
        merged["customCount"] = len(custom_exams)
        return merged

    official_list = [dict(item, isCustom=False) for item in (merged.get("exams") or []) if isinstance(item, dict)]
    combined = official_list + custom_exams
    merged["exams"] = combined
    merged["officialCount"] = len(official_list)
    merged["customCount"] = len(custom_exams)
    merged["totalExams"] = len(combined)
    merged["message"] = "当前区间暂无已排定的考试安排" if not combined else "获取成功"
    return merged


def _get_cached_or_fetch_exams(refresh: bool = False) -> Dict[str, Any]:
    """获取考试日程（接入 Single-Flight 与条件缓存：若处于考风考纪测试拦截态则绝不写入缓存）"""
    return state.api_cache.get_or_fetch(
        "exams",
        ttl_seconds=300,
        fetcher=state.client.get_exams,
        force_refresh=refresh,
        cache_if=lambda d: isinstance(d, dict) and not d.get("quizRequired"),
    )


def _build_schedule_ics_bundle(
    schedule_data: Dict[str, Any],
    start_date: Optional[str],
    alarm_minutes: int,
    overrides: Optional[Dict[str, Any]] = None,
    custom_courses: Optional[List[Dict[str, Any]]] = None,
    include_exams: bool = False,
    exam_alarm_minutes_list: Optional[List[int]] = None,
    include_past_exams: bool = False,
) -> tuple[str, int, str, int]:
    actual_start_date = (start_date or "").strip() or schedule_data.get("firstMondayDate") or "2026-08-31"
    try:
        datetime.date.fromisoformat(actual_start_date)
    except ValueError:
        try:
            datetime.datetime.strptime(actual_start_date, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的开学周一日期格式: {actual_start_date}，需为 YYYY-MM-DD")

    final_schedule = (
        merge_schedule_with_customizations(schedule_data, overrides=overrides, custom_courses=custom_courses)
        if (overrides or custom_courses)
        else schedule_data
    )

    owner_tag = state.client.student_name or state.client.username or "川大学子"
    ics_text, count = generate_ics(
        final_schedule,
        start_monday_str=actual_start_date,
        alarm_minutes=alarm_minutes,
        calendar_name=f"川大课表 ({owner_tag})",
    )

    included_exam_count = 0
    if include_exams:
        try:
            official_data = _get_cached_or_fetch_exams(refresh=False)
            merged_exam_data = _merge_official_and_custom_exams(official_data)
            exams_for_export = (
                merged_exam_data.get("customExams") or []
                if merged_exam_data.get("quizRequired")
                else merged_exam_data.get("exams") or []
            )
            if exams_for_export:
                alarms = exam_alarm_minutes_list if exam_alarm_minutes_list is not None else [1440, 60]
                exam_lines, exam_cnt, _ = build_exam_vevent_lines(
                    exams=exams_for_export,
                    alarm_minutes_list=alarms,
                    include_past=include_past_exams,
                )
                if exam_cnt > 0:
                    ics_text = append_vevents_to_ics(
                        ics_text,
                        exam_lines,
                        new_calendar_name=f"川大课表与考试 ({owner_tag})",
                    )
                    count += exam_cnt
                    included_exam_count = exam_cnt
        except Exception:
            pass

    return ics_text, count, actual_start_date, included_exam_count


def _build_exams_ics_bundle(
    alarm_minutes_list: Optional[List[int]] = None,
    alarm_minutes: Optional[int] = None,
    include_past: bool = False,
) -> tuple[str, int, int, List[int]]:
    official_data = _get_cached_or_fetch_exams(refresh=False)
    merged_data = _merge_official_and_custom_exams(official_data)
    if merged_data.get("quizRequired"):
        exams_to_export = merged_data.get("customExams") or []
        if not exams_to_export:
            raise HTTPException(status_code=409, detail="请先完成考风考纪测试解锁考试安排，或先手动添加自主考试后再导出")
    else:
        exams_to_export = merged_data.get("exams") or []

    raw_alarms: Any = alarm_minutes_list
    if raw_alarms is None:
        raw_alarms = [alarm_minutes] if alarm_minutes is not None else [1440, 60]
    alarms_used = _normalize_alarm_minutes_list(raw_alarms)

    owner_tag = state.client.student_name or state.client.username or "川大学子"
    ics_text, exported_count, skipped_count = generate_exams_ics(
        exams=exams_to_export,
        alarm_minutes_list=alarms_used,
        include_past=include_past,
        calendar_name=f"川大考试日程 ({owner_tag})",
    )
    return ics_text, exported_count, skipped_count, alarms_used


def _build_ics_response(
    schedule_data: Dict[str, Any],
    start_date: Optional[str],
    alarm_minutes: int,
    download: bool,
    overrides: Optional[Dict[str, Any]] = None,
    custom_courses: Optional[List[Dict[str, Any]]] = None,
    include_exams: bool = False,
    exam_alarm_minutes_list: Optional[List[int]] = None,
    include_past_exams: bool = False,
):
    ics_text, count, actual_start_date, included_exam_count = _build_schedule_ics_bundle(
        schedule_data=schedule_data,
        start_date=start_date,
        alarm_minutes=alarm_minutes,
        overrides=overrides,
        custom_courses=custom_courses,
        include_exams=include_exams,
        exam_alarm_minutes_list=exam_alarm_minutes_list,
        include_past_exams=include_past_exams,
    )

    if download:
        fname = (
            f"scu_schedule_exams_{actual_start_date}.ics"
            if included_exam_count > 0
            else f"scu_schedule_{actual_start_date}.ics"
        )
        headers = {
            "Content-Disposition": f'attachment; filename="{fname}"',
            "Content-Type": "text/calendar; charset=utf-8",
        }
        return Response(content=ics_text.encode("utf-8"), headers=headers, media_type="text/calendar")

    return {
        "success": True,
        "eventCount": count,
        "includedExamCount": included_exam_count,
        "startDate": actual_start_date,
        "alarmMinutes": alarm_minutes,
        "icsContent": ics_text,
        "downloadUrl": f"/api/schedule/export-ics?startDate={actual_start_date}&alarmMinutes={alarm_minutes}&download=true",
    }


@router.get("/api/schedule")
async def get_schedule(refresh: bool = Query(default=False, description="是否跳过本地缓存强制刷新")):
    """获取当前学期课表（命中 3 分钟内存缓存时零序列化、零线程池切换直出）"""
    if state.client.is_logged_in and not refresh:
        raw_bytes = state.api_cache.get_json_bytes("schedule", ttl_seconds=180)
        if raw_bytes is not None:
            return Response(content=raw_bytes, media_type="application/json")
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        return await asyncio.to_thread(_get_cached_or_fetch_schedule, refresh)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取课表失败: {str(e)}")


@router.get("/api/grades")
async def get_grades(refresh: bool = Query(default=False, description="是否跳过本地缓存强制刷新")):
    """获取全量成绩与 GPA 统计（命中 5 分钟内存缓存时零序列化、零线程池切换直出）"""
    if state.client.is_logged_in and not refresh:
        raw_bytes = state.api_cache.get_json_bytes("grades", ttl_seconds=300)
        if raw_bytes is not None:
            return Response(content=raw_bytes, media_type="application/json")
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        return await asyncio.to_thread(_get_cached_or_fetch_grades, refresh)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取成绩失败: {str(e)}")


@router.get("/api/exams")
async def get_exams(refresh: bool = Query(default=False, description="是否跳过本地缓存强制刷新")):
    """获取考试日程（自动合并本地自主安排考试；命中 5 分钟已解锁内存缓存时零上游请求直出）"""
    if state.client.is_logged_in and not refresh:
        cached = state.api_cache.get("exams", ttl_seconds=300)
        if isinstance(cached, dict) and not cached.get("quizRequired"):
            return await asyncio.to_thread(_merge_official_and_custom_exams, cached)
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        official_data = await asyncio.to_thread(_get_cached_or_fetch_exams, refresh)
        return await asyncio.to_thread(_merge_official_and_custom_exams, official_data)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取考试日程失败: {str(e)}")


@router.get("/api/exams/custom")
def list_custom_exams():
    """读取所有手动添加的自主安排考试（同步路由避免事件循环锁争抢）"""
    items = [dict(item, isCustom=True) for item in state.load_custom_exams() if isinstance(item, dict)]
    return {"success": True, "customExams": items}


@router.post("/api/exams/custom")
def upsert_custom_exam(req: CustomExamUpsertRequest):
    """新增或更新一条手动自主安排考试（单次文件锁原子读改写，防并发 Lost Update）"""
    req_id = (req.id or "").strip()
    saved_record: Dict[str, Any] = {}

    def _updater(cur: Any) -> List[Dict[str, Any]]:
        nonlocal saved_record
        items = [dict(item) for item in (cur if isinstance(cur, list) else []) if isinstance(item, dict)]
        target_idx = next((idx for idx, item in enumerate(items) if str(item.get("id") or "") == req_id), -1) if req_id else -1
        record = _normalize_custom_exam_record(req, existing_id=req_id if target_idx >= 0 else None)
        saved_record = record
        if target_idx >= 0:
            items[target_idx] = record
        else:
            items.append(record)
        return items

    ok, latest = update_json_atomic(state.CUSTOM_EXAMS_FILE, list, _updater)
    if not ok:
        raise HTTPException(status_code=500, detail="保存自主考试记录失败")
    return {"success": True, "exam": saved_record, "customExams": latest}


@router.delete("/api/exams/custom/{exam_id}")
def delete_custom_exam(exam_id: str):
    """删除一条手动添加的自主安排考试（单次文件锁原子读改写）"""
    clean_id = (exam_id or "").strip()
    deleted_flag = False

    def _updater(cur: Any) -> List[Dict[str, Any]]:
        nonlocal deleted_flag
        items = [dict(item) for item in (cur if isinstance(cur, list) else []) if isinstance(item, dict)]
        next_items = [item for item in items if str(item.get("id") or "") != clean_id]
        deleted_flag = len(next_items) != len(items)
        return next_items

    ok, latest = update_json_atomic(state.CUSTOM_EXAMS_FILE, list, _updater)
    if deleted_flag and not ok:
        raise HTTPException(status_code=500, detail="删除自主考试记录失败")
    return {"success": True, "deleted": deleted_flag, "customExams": latest}


@router.post("/api/exams/discipline-quiz/refresh")
async def refresh_exam_discipline_quiz():
    """强制重新抽取一组考风考纪测试题"""
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        data = await asyncio.to_thread(state.client.refresh_exam_discipline_quiz)
        if isinstance(data, dict) and not data.get("quizRequired"):
            state.api_cache.set("exams", data)
        else:
            state.api_cache.invalidate("exams")
        return await asyncio.to_thread(_merge_official_and_custom_exams, data)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"刷新考风考纪题目失败: {str(e)}")


@router.post("/api/exams/discipline-quiz/submit")
async def submit_exam_discipline_quiz(req: ExamQuizSubmitRequest = Body(default=ExamQuizSubmitRequest())):
    """提交考风考纪测试答案，通过后自动解锁并同步最新考试安排（含自主安排合并）"""
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        res = await asyncio.to_thread(
            state.client.submit_exam_discipline_quiz,
            answers=req.answers,
            token_value=req.tokenValue,
            auto_fill=req.autoFill,
        )
        if res.get("passed"):
            state.api_cache.invalidate("exams")
            if not res.get("quizRequired"):
                official_snapshot = {
                    "quizRequired": False,
                    "quiz": None,
                    "totalExams": res.get("totalExams", 0),
                    "exams": res.get("exams", []),
                    "message": res.get("message", "获取成功"),
                }
                state.api_cache.set("exams", official_snapshot)
                merged = await asyncio.to_thread(_merge_official_and_custom_exams, official_snapshot)
                return {**res, **merged}
        return res
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"提交考风考纪测试失败: {str(e)}")


def _build_exam_ics_http_response(
    alarm_minutes_list: Optional[List[int]],
    alarm_minutes: Optional[int],
    include_past: bool,
    download: bool,
):
    ics_text, exported_count, skipped_count, alarms_used = _build_exams_ics_bundle(
        alarm_minutes_list=alarm_minutes_list,
        alarm_minutes=alarm_minutes,
        include_past=include_past,
    )
    if download:
        headers = {
            "Content-Disposition": 'attachment; filename="scu_exams.ics"',
            "Content-Type": "text/calendar; charset=utf-8",
        }
        return Response(content=ics_text.encode("utf-8"), headers=headers, media_type="text/calendar")

    alarms_param = ",".join(str(m) for m in alarms_used)
    return {
        "success": True,
        "eventCount": exported_count,
        "skippedCount": skipped_count,
        "alarmMinutesList": alarms_used,
        "includePast": include_past,
        "icsContent": ics_text,
        "downloadUrl": f"/api/exams/export-ics?alarmMinutesList={alarms_param}&includePast={'true' if include_past else 'false'}&download=true",
    }


@router.get("/api/exams/export-ics")
def export_exams_ics(
    alarmMinutesList: Optional[str] = Query(default=None, description="逗号分隔的考前提醒分钟数，如 1440,60"),
    alarmMinutes: Optional[int] = Query(default=None, description="单个考前提醒分钟数"),
    includePast: bool = Query(default=False, description="是否包含已结束考试"),
    download: bool = Query(default=False, description="是否直接以文件下载形式响应"),
):
    """将已排定的考试安排导出为标准 .ics 日历文件（支持多闹钟提醒）"""
    state.ensure_authenticated()
    try:
        parsed_list = _normalize_alarm_minutes_list(alarmMinutesList) if alarmMinutesList is not None else None
        return _build_exam_ics_http_response(parsed_list, alarmMinutes, includePast, download)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成考试日历失败: {str(e)}")


@router.post("/api/exams/export-ics")
def export_exams_ics_post(req: ExamExportIcsRequest = Body(default=ExamExportIcsRequest())):
    """POST 导出考试安排 .ics 日历文件"""
    state.ensure_authenticated()
    try:
        return _build_exam_ics_http_response(
            req.alarmMinutesList,
            req.alarmMinutes,
            req.includePast,
            req.download,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成考试日历失败: {str(e)}")


@router.get("/api/schedule/export-ics")
def export_schedule_ics(
    startDate: Optional[str] = Query(default=None, description="第一周周一公历日期 (YYYY-MM-DD)"),
    alarmMinutes: int = Query(default=15, description="课前提醒分钟数"),
    download: bool = Query(default=False, description="是否直接以文件下载形式响应"),
):
    """将课表导出为标准 iCalendar (.ics) 日历格式（优先复用 api_cache）"""
    state.ensure_authenticated()
    try:
        schedule_data = _get_cached_or_fetch_schedule(refresh=False)
        return _build_ics_response(
            schedule_data=schedule_data,
            start_date=startDate,
            alarm_minutes=alarmMinutes,
            download=download,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成日历文件失败: {str(e)}")


@router.post("/api/schedule/export-ics")
def export_schedule_ics_post(req: ScheduleExportIcsRequest = Body(default=ScheduleExportIcsRequest())):
    """
    将课表与前端本地修改 (overrides) / 自定义日程 (customCourses) 合并后导出为 .ics 文件
    （支持同步合并考试安排，优先复用 api_cache，保留 GET 接口向后兼容）
    """
    state.ensure_authenticated()
    try:
        schedule_data = _get_cached_or_fetch_schedule(refresh=False)
        return _build_ics_response(
            schedule_data=schedule_data,
            start_date=req.startDate,
            alarm_minutes=req.alarmMinutes,
            download=req.download,
            overrides=req.overrides,
            custom_courses=req.customCourses,
            include_exams=req.includeExams,
            exam_alarm_minutes_list=req.examAlarmMinutesList,
            include_past_exams=req.includePastExams,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成自定义日历文件失败: {str(e)}")


@router.post("/api/calendar/lan-share")
def create_calendar_lan_share(req: CalendarLanShareRequest = Body(default=CalendarLanShareRequest())):
    """生成局域网手机扫码直导 .ics 的临时短效分享链接与纯 SVG 二维码"""
    state.ensure_authenticated()
    kind = (req.kind or "schedule").strip().lower()
    if kind not in ("schedule", "exams", "combined"):
        raise HTTPException(status_code=400, detail=f"不支持的导出类型: {req.kind}")

    try:
        if kind == "exams":
            ics_text, event_count, skipped_count, _ = _build_exams_ics_bundle(
                alarm_minutes_list=req.examAlarmMinutesList,
                alarm_minutes=None,
                include_past=req.includePast,
            )
            if event_count <= 0:
                raise HTTPException(
                    status_code=400,
                    detail="当前没有可导入的考试日程（可能暂无已排定考试或时间均已结束/待定）",
                )
            share = lan_share_manager.create_share(
                ics_text=ics_text,
                filename="scu_exams.ics",
                event_count=event_count,
                title="四川大学考试日程同步",
                subtitle=f"共 {event_count} 场考试（含考场、座位号与考前双提醒）",
                preferred_ip=req.preferredIp,
            )
            share["skippedCount"] = skipped_count
            return share

        schedule_data = _get_cached_or_fetch_schedule(refresh=False)
        include_exams = (kind == "combined") or bool(req.includeExams)
        ics_text, event_count, actual_start_date, included_exam_count = _build_schedule_ics_bundle(
            schedule_data=schedule_data,
            start_date=req.startDate,
            alarm_minutes=req.alarmMinutes,
            overrides=req.overrides,
            custom_courses=req.customCourses,
            include_exams=include_exams,
            exam_alarm_minutes_list=req.examAlarmMinutesList,
            include_past_exams=req.includePast,
        )
        if event_count <= 0:
            raise HTTPException(status_code=400, detail="当前没有可导出的日程事件")

        if included_exam_count > 0:
            filename = f"scu_schedule_exams_{actual_start_date}.ics"
            title = "四川大学课表与考试同步"
            subtitle = f"共 {event_count} 条日程（含 {included_exam_count} 场考试安排）"
        else:
            filename = f"scu_schedule_{actual_start_date}.ics"
            title = "四川大学课程表同步"
            subtitle = f"开学周一 {actual_start_date} · 课前 {max(0, int(req.alarmMinutes))} 分钟提醒"

        share = lan_share_manager.create_share(
            ics_text=ics_text,
            filename=filename,
            event_count=event_count,
            title=title,
            subtitle=subtitle,
            preferred_ip=req.preferredIp,
        )
        share["includedExamCount"] = included_exam_count
        return share
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成局域网扫码分享失败: {str(e)}")


@router.post("/api/calendar/lan-share/{token}/switch-ip")
def switch_calendar_lan_share_ip(token: str, req: CalendarLanShareSwitchIpRequest):
    """切换局域网分享链接所使用的本机网卡 IP 并重算二维码"""
    try:
        updated = lan_share_manager.switch_ip(token, req.ip)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not updated:
        raise HTTPException(status_code=404, detail="该分享会话已过期或不存在，请重新生成")
    return updated


@router.delete("/api/calendar/lan-share/{token}")
def revoke_calendar_lan_share(token: str):
    """主动销毁局域网临时分享会话"""
    removed = lan_share_manager.revoke_share(token)
    return {"success": True, "revoked": removed}


# ================== Android 有线/无线 ADB 日历一键直写 ==================

@router.get("/api/calendar/adb/status")
def get_adb_calendar_status():
    """探测本机 ADB 工具可用性及已连接的 Android 设备状态"""
    try:
        return {"success": True, **get_adb_status()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"检测 ADB 状态失败: {str(e)}")


@router.post("/api/calendar/adb/install")
def install_adb_platform_tools():
    """从官方源按需下载并解压 Android Platform-Tools 到插件本地数据目录（限流并发防打满线程池）"""
    if not _adb_semaphore.acquire(timeout=2.0):
        raise HTTPException(status_code=429, detail="另一项 ADB 操作正在进行中，请稍候重试")
    try:
        return download_platform_tools()
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"安装 ADB 工具失败: {str(e)}")
    finally:
        _adb_semaphore.release()


@router.post("/api/calendar/adb/connect")
def connect_adb_wireless_device(req: AdbConnectRequest):
    """通过无线调试 IP:端口（及可选首次 6 位配对码）连接 Android 手机"""
    if not _adb_semaphore.acquire(timeout=2.0):
        raise HTTPException(status_code=429, detail="另一项 ADB 操作正在进行中，请稍候重试")
    try:
        return adb_pair_and_connect(
            host_port=req.hostPort,
            pair_host_port=req.pairHostPort or "",
            pair_code=req.pairCode or "",
        )
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        _adb_semaphore.release()


@router.get("/api/calendar/adb/inspect")
def inspect_adb_device_calendar(serial: str = Query(..., description="Android 设备序列号")):
    """探测目标 Android 设备的可写日历账户与 ColorOS 强响铃字段支持情况"""
    try:
        return inspect_device_calendar(serial)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"探测手机日历权限失败: {str(e)}")


def _resolve_exams_list_for_sync() -> List[Dict[str, Any]]:
    official_data = _get_cached_or_fetch_exams(refresh=False)
    merged_data = _merge_official_and_custom_exams(official_data)
    if merged_data.get("quizRequired"):
        exams = merged_data.get("customExams") or []
        if not exams:
            raise HTTPException(status_code=409, detail="请先完成考风考纪测试解锁考试安排，或先手动添加自主考试后再同步")
        return exams
    return merged_data.get("exams") or []


@router.post("/api/calendar/adb/sync")
def sync_calendar_via_adb(req: AdbCalendarSyncRequest):
    """一键将课表 / 考试 / 合并日程直写到 Android 系统日历（受限机型自动降级推送 .ics）"""
    state.ensure_authenticated()
    kind = (req.kind or "schedule").strip().lower()
    if kind not in ("schedule", "exams", "combined"):
        raise HTTPException(status_code=400, detail=f"不支持的同步类型: {req.kind}")

    if not _adb_semaphore.acquire(timeout=2.0):
        raise HTTPException(status_code=429, detail="另一项 ADB 日历同步任务正在进行中，请稍候重试")
    try:
        if kind == "exams":
            exams_list = _resolve_exams_list_for_sync()
            exam_alarms = req.examAlarmMinutesList if req.examAlarmMinutesList is not None else [1440, 60]
            events, skipped_cnt = collect_exam_events(
                exams=exams_list,
                alarm_minutes_list=exam_alarms,
                include_past=req.includePast,
            )
            if not events:
                raise HTTPException(status_code=400, detail="当前没有可同步的有效考试日程（可能均已结束或时间待定）")
            ics_text, _, _, _ = _build_exams_ics_bundle(
                alarm_minutes_list=exam_alarms,
                alarm_minutes=None,
                include_past=req.includePast,
            )
            res = sync_events_to_android(
                serial=req.serial,
                events=events,
                ics_text=ics_text,
                filename="scu_exams.ics",
                calendar_id=req.calendarId,
                force_reminder=req.forceReminder,
                prefer_fallback=req.preferFallback,
            )
            res["skippedPastOrUndated"] = skipped_cnt
            return res

        schedule_data = _get_cached_or_fetch_schedule(refresh=False)
        include_exams = (kind == "combined") or bool(req.includeExams)
        ics_text, _, actual_start_date, included_exam_count = _build_schedule_ics_bundle(
            schedule_data=schedule_data,
            start_date=req.startDate,
            alarm_minutes=req.alarmMinutes,
            overrides=req.overrides,
            custom_courses=req.customCourses,
            include_exams=include_exams,
            exam_alarm_minutes_list=req.examAlarmMinutesList,
            include_past_exams=req.includePast,
        )
        final_schedule = (
            merge_schedule_with_customizations(schedule_data, overrides=req.overrides, custom_courses=req.customCourses)
            if (req.overrides or req.customCourses)
            else schedule_data
        )
        events = collect_schedule_events(
            final_schedule,
            start_monday_str=actual_start_date,
            alarm_minutes=req.alarmMinutes,
        )

        if include_exams:
            try:
                exams_list = _resolve_exams_list_for_sync()
                exam_alarms = req.examAlarmMinutesList if req.examAlarmMinutesList is not None else [1440, 60]
                exam_events, _ = collect_exam_events(
                    exams=exams_list,
                    alarm_minutes_list=exam_alarms,
                    include_past=req.includePast,
                )
                events.extend(exam_events)
            except Exception:
                pass

        if not events:
            raise HTTPException(status_code=400, detail="当前没有可同步的课表或考试日程")

        fname = f"scu_schedule_exams_{actual_start_date}.ics" if included_exam_count > 0 else f"scu_schedule_{actual_start_date}.ics"
        return sync_events_to_android(
            serial=req.serial,
            events=events,
            ics_text=ics_text,
            filename=fname,
            calendar_id=req.calendarId,
            force_reminder=req.forceReminder,
            prefer_fallback=req.preferFallback,
        )
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"同步到 Android 日历失败: {str(e)}")
    finally:
        _adb_semaphore.release()


@router.post("/api/calendar/adb/cleanup")
def cleanup_adb_synced_calendar(req: AdbCalendarCleanupRequest):
    """清理手机日历中由本插件直写的历史课表/考试日程（与同步共享 ADB 并发槽防互踩）"""
    if not _adb_semaphore.acquire(blocking=False):
        raise HTTPException(status_code=429, detail="当前已有 Android 日历同步/清理任务正在执行，请稍候完成后重试")
    try:
        return cleanup_synced_events(serial=req.serial, scope=req.scope)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        _adb_semaphore.release()


@router.get("/api/grades/export-csv")
def export_grades_csv(
    onlyRequired: bool = Query(default=False, description="是否仅导出必修课程"),
    download: bool = Query(default=False, description="是否直接以文件下载形式响应"),
):
    """将全量成绩导出为标准 UTF-8 BOM CSV/Excel 文件（优先复用 api_cache）"""
    state.ensure_authenticated()
    try:
        data = _get_cached_or_fetch_grades(refresh=False)
        grades = data.get("grades", [])
        if onlyRequired:
            grades = [g for g in grades if g.get("isRequired")]

        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\r\n")
        writer.writerow(["序号", "学期", "课程代码", "课程名称", "学分", "课程性质", "是否必修", "成绩", "等级", "绩点", "未通过原因"])
        for idx, g in enumerate(grades, 1):
            writer.writerow([
                str(idx),
                g.get("term", ""),
                g.get("code", ""),
                g.get("name", ""),
                str(g.get("credit", 0.0)),
                g.get("property", ""),
                "是" if g.get("isRequired") else "否",
                str(g.get("score", "")),
                g.get("gradeLevel", ""),
                str(g.get("gpa", 0.0)),
                g.get("unpassReason", "") or "",
            ])

        csv_text = "\ufeff" + buf.getvalue()

        if download:
            filename = "scu_grades_required.csv" if onlyRequired else "scu_grades_all.csv"
            headers = {
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Content-Type": "text/csv; charset=utf-8",
            }
            return Response(content=csv_text.encode("utf-8"), headers=headers, media_type="text/csv")

        return {
            "success": True,
            "totalExported": len(grades),
            "onlyRequired": onlyRequired,
            "downloadUrl": f"/api/grades/export-csv?onlyRequired={'true' if onlyRequired else 'false'}&download=true",
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"导出成绩单失败: {str(e)}")


@router.get("/api/classrooms/buildings")
async def get_classroom_buildings():
    """获取支持查询自习室的校区与各校区常用教学楼字典"""
    return {
        "campuses": state.client.SCU_CAMPUS_DICT,
        "buildings": state.client.SCU_BUILDINGS_DICT,
    }


@router.get("/api/classrooms/free")
def get_free_classrooms_api(
    campus: str = Query(default="03", description="校区代码或名称，如 '03' 或 '江安'"),
    building: str = Query(default="301", description="教学楼代码或名称，如 '301' 或 '一教A座'"),
    date: Optional[str] = Query(default=None, description="查询日期，格式 YYYY-MM-DD，留空则为当天"),
    session: Optional[int] = Query(default=None, description="指定具体第几节 (1~12)"),
    timeSlot: Optional[str] = Query(default=None, description="指定时段，如 'morning', 'afternoon', 'evening', 'all'"),
    minCapacity: int = Query(default=0, description="最小座位容量过滤"),
    onlyFreeNow: bool = Query(default=False, description="是否仅展示目标时段空闲的教室"),
):
    """获取指定校区、教学楼、日期与精确时段/小节的空闲教室与 1~12 节占用矩阵"""
    state.ensure_authenticated()
    try:
        return state.client.get_free_classrooms(
            campus=campus,
            building=building,
            query_date=date,
            session=session,
            time_slot=timeSlot,
            min_capacity=minCapacity,
            only_current_free=onlyFreeNow,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取空闲自习室信息失败: {str(e)}")


@router.get("/api/todos")
def get_todos_api():
    """获取所有课程随堂备忘录与作业待办（同步路由避免事件循环锁争抢）"""
    return {"todos": state.load_todos()}


@router.post("/api/todos")
def save_todos_api(payload: dict = Body(...)):
    """保存或更新课程随堂备忘录与作业待办（线程安全原子持久化 + 写盘失败返回 500）"""
    todos = payload.get("todos", [])
    if not isinstance(todos, list):
        raise HTTPException(status_code=400, detail="todos 参数必须为数组")
    ok = state.save_todos(todos)
    if not ok:
        raise HTTPException(status_code=500, detail="持久化保存待办事项失败，请检查磁盘空间或权限")
    return {"success": True, "todos": todos}


def _fetch_program_scheme_with_cache(refresh: bool = False) -> Dict[str, Any]:
    """优先复用已缓存的 grades 与 schedule 数据构建培养方案，避免重复远程爬网"""
    cached_grades = None if refresh else state.api_cache.get("grades", ttl_seconds=300)
    cached_schedule = None if refresh else state.api_cache.get("schedule", ttl_seconds=180)
    return state.client.get_study_plan(
        grades_data=cached_grades,
        schedule_data=cached_schedule,
        force_refresh=refresh,
    )


@router.get("/api/program/scheme")
async def get_program_scheme_api(refresh: bool = Query(default=False, description="是否跳过本地缓存强制刷新")):
    """获取培养方案全景大纲与未来加权均分/GPA预测模拟数据（带 10 分钟内存缓存与 Single-Flight）"""
    if state.client.is_logged_in and not refresh:
        raw_bytes = state.api_cache.get_json_bytes("program_scheme", ttl_seconds=600)
        if raw_bytes is not None:
            return Response(content=raw_bytes, media_type="application/json")
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        return await asyncio.to_thread(
            state.api_cache.get_or_fetch,
            "program_scheme",
            600,
            lambda: _fetch_program_scheme_with_cache(refresh=refresh),
            refresh,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取培养方案数据失败: {str(e)}")

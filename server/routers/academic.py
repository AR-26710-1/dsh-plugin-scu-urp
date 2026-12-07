"""
教务处核心业务领域路由：课表、日历导出 (GET + POST 自定义排课合并)、成绩与 CSV 导出、考试、空闲教室、待办、培养方案
"""
import asyncio
import csv
import datetime
import io
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Body, HTTPException, Query, Response
from pydantic import BaseModel

import state
from calendar_exporter import generate_ics, merge_schedule_with_customizations

router = APIRouter()


class ScheduleExportIcsRequest(BaseModel):
    startDate: Optional[str] = None
    alarmMinutes: int = 15
    download: bool = False
    overrides: Optional[Dict[str, Any]] = None
    customCourses: Optional[List[Dict[str, Any]]] = None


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


def _build_ics_response(
    schedule_data: Dict[str, Any],
    start_date: Optional[str],
    alarm_minutes: int,
    download: bool,
    overrides: Optional[Dict[str, Any]] = None,
    custom_courses: Optional[List[Dict[str, Any]]] = None,
):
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

    ics_text, count = generate_ics(
        final_schedule,
        start_monday_str=actual_start_date,
        alarm_minutes=alarm_minutes,
        calendar_name=f"川大课表 ({state.client.student_name or state.client.username})",
    )

    if download:
        headers = {
            "Content-Disposition": f'attachment; filename="scu_schedule_{actual_start_date}.ics"',
            "Content-Type": "text/calendar; charset=utf-8",
        }
        return Response(content=ics_text.encode("utf-8"), headers=headers, media_type="text/calendar")

    return {
        "success": True,
        "eventCount": count,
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
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取成绩失败: {str(e)}")


@router.get("/api/exams")
async def get_exams(refresh: bool = Query(default=False, description="是否跳过本地缓存强制刷新")):
    """获取考试日程（命中 5 分钟内存缓存时零序列化、零线程池切换直出）"""
    if state.client.is_logged_in and not refresh:
        raw_bytes = state.api_cache.get_json_bytes("exams", ttl_seconds=300)
        if raw_bytes is not None:
            return Response(content=raw_bytes, media_type="application/json")
    await asyncio.to_thread(state.ensure_authenticated)
    try:
        return await asyncio.to_thread(
            state.api_cache.get_or_fetch,
            "exams",
            300,
            state.client.get_exams,
            refresh,
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取考试日程失败: {str(e)}")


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
    （优先复用 api_cache，保留 GET 接口向后兼容）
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
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成自定义日历文件失败: {str(e)}")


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
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取空闲自习室信息失败: {str(e)}")


@router.get("/api/todos")
async def get_todos_api():
    """获取所有课程随堂备忘录与作业待办（命中 stat 缓存时零磁盘 I/O 与零线程池调度）"""
    return {"todos": state.load_todos()}


@router.post("/api/todos")
def save_todos_api(payload: dict = Body(...)):
    """保存或更新课程随堂备忘录与作业待办（线程安全原子持久化）"""
    todos = payload.get("todos", [])
    ok = state.save_todos(todos)
    return {"success": ok, "todos": todos}


def _fetch_program_scheme_with_cache(refresh: bool = False) -> Dict[str, Any]:
    """优先复用已缓存的 grades 与 schedule 数据构建培养方案，避免重复远程爬网"""
    cached_grades = None if refresh else state.api_cache.get("grades", ttl_seconds=300)
    cached_schedule = None if refresh else state.api_cache.get("schedule", ttl_seconds=180)
    return state.client.get_study_plan(grades_data=cached_grades, schedule_data=cached_schedule)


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
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取培养方案数据失败: {str(e)}")

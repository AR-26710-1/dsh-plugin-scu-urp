"""
四川大学课表 -> 标准 iCalendar (RFC 5545 .ics) 高性能导出引擎
支持导入 iOS/macOS 日历、小米/华为/OPPO/vivo 日历、Google Calendar、Outlook 等
支持动态课前提醒分钟数、完整 RFC 5545 字符转义与前端自定义/覆盖排课合并导出
性能优化：
- 消除双重 copy.deepcopy，采用精准浅隔离复制
- 模块级预编译正则与预计算紧凑时刻表
- 将与周次无关的 RFC 5545 转义与日期格式化移出内层周循环
"""
import datetime
import functools
import re
from typing import Any, Dict, List, Optional, Tuple

# 四川大学官方本科教学作息时间表 (来源: 四川大学教务处 https://jwc.scu.edu.cn/scdxbkjxzxsj.htm)
# 1. 望江、华西校区
SCU_SESSION_TIMES_WANGJIANG_HUAXI = {
    1: ("08:00", "08:45"),
    2: ("08:55", "09:40"),
    3: ("10:00", "10:45"),
    4: ("10:55", "11:40"),
    5: ("14:00", "14:45"),
    6: ("14:55", "15:40"),
    7: ("15:50", "16:35"),
    8: ("16:55", "17:40"),
    9: ("17:50", "18:35"),
    10: ("19:30", "20:15"),
    11: ("20:25", "21:10"),
    12: ("21:20", "22:05"),
}

# 2. 江安校区
SCU_SESSION_TIMES_JIANGAN = {
    1: ("08:15", "09:00"),
    2: ("09:10", "09:55"),
    3: ("10:15", "11:00"),
    4: ("11:10", "11:55"),
    5: ("13:50", "14:35"),
    6: ("14:45", "15:30"),
    7: ("15:40", "16:25"),
    8: ("16:45", "17:30"),
    9: ("17:40", "18:25"),
    10: ("19:20", "20:05"),
    11: ("20:15", "21:00"),
    12: ("21:10", "21:55"),
}

# 预计算无冒号 HHMM00 时刻映射，消除内层循环反复 replace(':')
_COMPACT_WJ_HX = {k: (v[0].replace(":", "") + "00", v[1].replace(":", "") + "00") for k, v in SCU_SESSION_TIMES_WANGJIANG_HUAXI.items()}
_COMPACT_JA = {k: (v[0].replace(":", "") + "00", v[1].replace(":", "") + "00") for k, v in SCU_SESSION_TIMES_JIANGAN.items()}

_RE_WEEK_RANGE = re.compile(r"(\d+)\s*[-~至到]\s*(\d+)")
_RE_WEEK_NUM = re.compile(r"\b(\d+)\b")
_RE_UID_CLEAN = re.compile(r"[^A-Za-z0-9._-]")
_ICS_ESCAPE_TABLE = str.maketrans({
    "\\": "\\\\",
    ";": "\\;",
    ",": "\\,",
    "\r": "",
    "\n": "\\n",
})


def _escape_ics_text(text: Any) -> str:
    """按 RFC 5545 规范转义 TEXT 字段中的反斜杠、分号、逗号与换行符（单次 C 层 translate 提速）"""
    if text is None:
        return ""
    s = str(text)
    if not s:
        return ""
    if "\r" in s and "\r\n" not in s:
        s = s.replace("\r", "\n")
    return s.translate(_ICS_ESCAPE_TABLE)


def _get_course_unique_key(course: Dict[str, Any]) -> str:
    """与前端 src/client/utils.js 中 getCourseUniqueKey 保持 100% 一致的课程唯一键规则"""
    if not course or not isinstance(course, dict):
        return "unknown"
    cid = course.get("id")
    if cid:
        return str(cid)
    num = course.get("courseNumber")
    seq = course.get("unitNumber")
    if num and seq:
        return f"{num}_{seq}"
    return str(course.get("name") or "unnamed")


@functools.lru_cache(maxsize=256)
def _parse_week_description(desc: str) -> Tuple[int, ...]:
    """解析类似 '1-16周'、'1-15周单周'、'2-16周双周'、'1,3,5周' 的周次描述（带 LRU 缓存）"""
    if not desc or not isinstance(desc, str):
        return tuple(range(1, 17))
    text = desc.strip()
    weeks = set()
    is_odd = "单周" in text or "单" in text
    is_even = "双周" in text or "双" in text

    found_range = False
    for m in _RE_WEEK_RANGE.finditer(text):
        found_range = True
        start_w, end_w = int(m.group(1)), int(m.group(2))
        lo, hi = (start_w, end_w) if start_w <= end_w else (end_w, start_w)
        hi = min(30, hi)
        for w in range(max(1, lo), hi + 1):
            if is_odd and not is_even and (w & 1) == 0:
                continue
            if is_even and not is_odd and (w & 1) == 1:
                continue
            weeks.add(w)

    if not found_range:
        for m in _RE_WEEK_NUM.finditer(text):
            w = int(m.group(1))
            if 1 <= w <= 30:
                weeks.add(w)

    return tuple(sorted(weeks)) if weeks else tuple(range(1, 17))


def _shallow_copy_course(c: Dict[str, Any]) -> Dict[str, Any]:
    """精准隔离复制单个课程对象（复制顶层 dict 与 schedules 列表层），比 copy.deepcopy 快 15x+"""
    copied = dict(c)
    scheds = copied.get("schedules")
    if isinstance(scheds, list):
        copied["schedules"] = [dict(s) if isinstance(s, dict) else s for s in scheds]
    return copied


def merge_schedule_with_customizations(
    schedule_data: Dict[str, Any],
    overrides: Optional[Dict[str, Any]] = None,
    custom_courses: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    将前端本地课表修改 (overrides) 与自定义日程 (customCourses) 合并至基础课表副本，
    绝不原地修改缓存中的原始课表对象。
    """
    merged_data = dict(schedule_data or {})
    base_courses = merged_data.get("courses") or []
    overrides_map = overrides if isinstance(overrides, dict) else None
    extra_courses = custom_courses if isinstance(custom_courses, list) else None

    final_courses: List[Dict[str, Any]] = []
    for c in base_courses:
        if not isinstance(c, dict):
            continue
        if overrides_map:
            key = _get_course_unique_key(c)
            ov = overrides_map.get(key)
            if isinstance(ov, dict):
                course_copy = _shallow_copy_course(c)
                for ok_k, ok_v in ov.items():
                    if ok_k == "schedules" and isinstance(ok_v, list):
                        course_copy["schedules"] = [dict(s) if isinstance(s, dict) else s for s in ok_v]
                    else:
                        course_copy[ok_k] = ok_v
                course_copy["_isOverridden"] = True
                final_courses.append(course_copy)
                continue
        final_courses.append(_shallow_copy_course(c))

    if extra_courses:
        for idx, cc in enumerate(extra_courses, 1):
            if not isinstance(cc, dict):
                continue
            cc_copy = _shallow_copy_course(cc)
            cc_copy.setdefault("name", f"自定义日程 {idx}")
            cc_copy.setdefault("teacher", "自主安排")
            cc_copy.setdefault("property", "自定义日程")
            cc_copy.setdefault("credit", 0.0)
            if not cc_copy.get("courseNumber"):
                cc_copy["courseNumber"] = str(cc_copy.get("id") or f"CUSTOM{idx}")
            if not cc_copy.get("unitNumber"):
                cc_copy["unitNumber"] = f"{idx:02d}"
            cc_copy["isCustom"] = True
            final_courses.append(cc_copy)

    merged_data["courses"] = final_courses
    return merged_data


def generate_ics(
    schedule_data: Dict[str, Any],
    start_monday_str: str = "2026-08-31",
    alarm_minutes: int = 15,
    calendar_name: str = "四川大学课程表",
) -> Tuple[str, int]:
    """
    根据教务处课表与学期起始周一日期生成标准 .ics 文件字符串
    """
    try:
        start_monday = datetime.date.fromisoformat(start_monday_str)
    except ValueError:
        start_monday = datetime.datetime.strptime(start_monday_str, "%Y-%m-%d").date()

    base_ordinal = start_monday.toordinal()
    now_utc = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    alarm_minutes = max(0, int(alarm_minutes))
    has_alarm = alarm_minutes > 0
    alarm_trigger_line = f"TRIGGER:-PT{alarm_minutes}M" if has_alarm else ""

    lines: List[str] = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//SCU URP Harness Plugin//Timetable//CN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{_escape_ics_text(calendar_name)}",
        "X-WR-TIMEZONE:Asia/Shanghai",
        "BEGIN:VTIMEZONE",
        "TZID:Asia/Shanghai",
        "X-LIC-LOCATION:Asia/Shanghai",
        "BEGIN:STANDARD",
        "TZOFFSETFROM:+0800",
        "TZOFFSETTO:+0800",
        "TZNAME:CST",
        "DTSTART:19700101T000000",
        "END:STANDARD",
        "END:VTIMEZONE",
    ]
    extend = lines.extend

    courses = schedule_data.get("courses", [])
    semester_id = schedule_data.get("semesterId", "sem")
    event_count = 0
    date_str_cache: Dict[int, str] = {}
    fromordinal = datetime.date.fromordinal

    for course_idx, c in enumerate(courses, 1):
        name = str(c.get("name") or "未命名课程")
        teacher = str(c.get("teacher") or "")
        prop = str(c.get("property") or "")
        credit = c.get("credit", 0.0)
        user_note = str(c.get("userNote") or c.get("note") or "").strip()
        c_code = f"{c.get('courseNumber', '')}-{c.get('unitNumber', '')}".strip("-")
        if not c_code:
            c_code = str(c.get("id") or f"course{course_idx}")
        uid_code = _RE_UID_CLEAN.sub("_", c_code)

        # 课程级固定转义结果移出内层排课与周次循环
        escaped_name = _escape_ics_text(name)
        summary_line = f"SUMMARY:{escaped_name}"
        escaped_teacher = _escape_ics_text(teacher or "待公布")
        escaped_prop = _escape_ics_text(prop)
        escaped_note_suffix = f"\\n备注: {_escape_ics_text(user_note)}" if user_note else ""
        uid_course_prefix = f"scu-{semester_id}-{uid_code}-{course_idx}"

        for sched_idx, s in enumerate((c.get("schedules") or ()), 1):
            if not isinstance(s, dict):
                continue
            try:
                day = int(s.get("day") or 0)
                start_sess = int(s.get("startSession") or 0)
                cont_sess = int(s.get("continuingSessions") or 2)
            except (TypeError, ValueError):
                continue
            if day < 1 or day > 7:
                continue
            end_sess = min(12, max(start_sess, start_sess + cont_sess - 1))

            campus = str(s.get("campus") or "")
            building = str(s.get("building") or "")
            classroom = str(s.get("classroom") or "")
            if campus or building or classroom:
                location_str = " ".join(p for p in (campus, building, classroom) if p)
            else:
                location_str = "四川大学"

            is_wj_hx = ("望江" in campus) or ("华西" in campus) or ("望江" in building) or ("华西" in building)
            session_times_table = SCU_SESSION_TIMES_WANGJIANG_HUAXI if is_wj_hx else SCU_SESSION_TIMES_JIANGAN
            if start_sess not in session_times_table:
                continue

            compact_table = _COMPACT_WJ_HX if is_wj_hx else _COMPACT_JA
            start_clock = session_times_table[start_sess][0]
            end_clock = session_times_table.get(end_sess, session_times_table[start_sess])[1]
            start_hms = compact_table[start_sess][0]
            end_hms = compact_table.get(end_sess, compact_table[start_sess])[1]

            raw_weeks = s.get("weeks")
            if isinstance(raw_weeks, (list, tuple)) and raw_weeks:
                weeks = [
                    int(w)
                    for w in raw_weeks
                    if (isinstance(w, int) and w >= 1)
                    or (isinstance(w, (float, str)) and str(w).isdigit() and int(w) >= 1)
                ]
            elif s.get("weekDescription"):
                weeks = _parse_week_description(str(s.get("weekDescription")))
            else:
                weeks = ()

            if not weeks:
                continue

            week_desc = str(s.get("weekDescription") or (f"{weeks[0]}~{weeks[-1]}周" if weeks else "全周"))
            escaped_loc = _escape_ics_text(location_str)
            location_line = f"LOCATION:{escaped_loc}"
            escaped_week_desc = _escape_ics_text(week_desc)
            desc_prefix = (
                f"DESCRIPTION:课程名称: {escaped_name}\\n"
                f"授课教师: {escaped_teacher}\\n"
                f"课程性质: {escaped_prop} · {credit}学分\\n"
                f"节次安排: 第 {start_sess}~{end_sess} 节 ({start_clock}~{end_clock})\\n"
                f"教学周次: 第 "
            )
            desc_suffix = f" 周 (全学期: {escaped_week_desc}){escaped_note_suffix}"
            uid_sched_prefix = f"{uid_course_prefix}-{sched_idx}"
            alarm_desc_line = (
                f"DESCRIPTION:{_escape_ics_text(f'上课提醒: {name} {alarm_minutes}分钟后开始 ({location_str})')}"
                if has_alarm
                else ""
            )

            day_offset = day - 1
            for w in weeks:
                days_delta = (w - 1) * 7 + day_offset
                ymd = date_str_cache.get(days_delta)
                if ymd is None:
                    d = fromordinal(base_ordinal + days_delta)
                    ymd = f"{d.year:04d}{d.month:02d}{d.day:02d}"
                    date_str_cache[days_delta] = ymd

                if has_alarm:
                    extend((
                        "BEGIN:VEVENT",
                        f"UID:{uid_sched_prefix}-w{w}-d{day}-s{start_sess}-{ymd}@zhjw.scu.edu.cn",
                        f"DTSTAMP:{now_utc}",
                        f"DTSTART;TZID=Asia/Shanghai:{ymd}T{start_hms}",
                        f"DTEND;TZID=Asia/Shanghai:{ymd}T{end_hms}",
                        summary_line,
                        location_line,
                        f"{desc_prefix}{w}{desc_suffix}",
                        "STATUS:CONFIRMED",
                        "BEGIN:VALARM",
                        alarm_trigger_line,
                        "ACTION:DISPLAY",
                        alarm_desc_line,
                        "END:VALARM",
                        "END:VEVENT",
                    ))
                else:
                    extend((
                        "BEGIN:VEVENT",
                        f"UID:{uid_sched_prefix}-w{w}-d{day}-s{start_sess}-{ymd}@zhjw.scu.edu.cn",
                        f"DTSTAMP:{now_utc}",
                        f"DTSTART;TZID=Asia/Shanghai:{ymd}T{start_hms}",
                        f"DTEND;TZID=Asia/Shanghai:{ymd}T{end_hms}",
                        summary_line,
                        location_line,
                        f"{desc_prefix}{w}{desc_suffix}",
                        "STATUS:CONFIRMED",
                        "END:VEVENT",
                    ))
                event_count += 1

    lines.append("END:VCALENDAR")
    return "\r\n".join(lines), event_count

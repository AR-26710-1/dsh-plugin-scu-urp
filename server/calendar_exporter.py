"""
四川大学课表 -> 标准 iCalendar (RFC 5545 .ics) 导出引擎
支持导入 iOS/macOS 日历、小米/华为/OPPO/vivo 日历、Google Calendar、Outlook 等
支持动态课前提醒分钟数、完整 RFC 5545 字符转义与前端自定义/覆盖排课合并导出
"""
import copy
import datetime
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


def _escape_ics_text(text: Any) -> str:
    """按 RFC 5545 规范转义 TEXT 字段中的反斜杠、分号、逗号与换行符（保留 \\n 换行）"""
    if text is None:
        return ""
    s = str(text)
    if not s:
        return ""
    s = s.replace("\\", "\\\\")
    s = s.replace(";", "\\;")
    s = s.replace(",", "\\,")
    s = s.replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n")
    return s


def _get_course_unique_key(course: Dict[str, Any]) -> str:
    """与前端 src/client/utils.js 中 getCourseUniqueKey 保持 100% 一致的课程唯一键规则"""
    if not course or not isinstance(course, dict):
        return "unknown"
    if course.get("id"):
        return str(course["id"])
    num = str(course.get("courseNumber") or "")
    seq = str(course.get("unitNumber") or "")
    if num and seq:
        return f"{num}_{seq}"
    return str(course.get("name") or "unnamed")


def _parse_week_description(desc: str) -> List[int]:
    """解析类似 '1-16周'、'1-15周单周'、'2-16周双周'、'1,3,5周' 的周次描述"""
    if not desc or not isinstance(desc, str):
        return list(range(1, 17))
    text = desc.strip()
    weeks = set()
    is_odd = "单周" in text or "单" in text
    is_even = "双周" in text or "双" in text

    found_range = False
    for m in re.finditer(r"(\d+)\s*[-~至到]\s*(\d+)", text):
        found_range = True
        start_w, end_w = int(m.group(1)), int(m.group(2))
        lo, hi = min(start_w, end_w), min(30, max(start_w, end_w))
        for w in range(max(1, lo), hi + 1):
            if is_odd and not is_even and w % 2 == 0:
                continue
            if is_even and not is_odd and w % 2 != 0:
                continue
            weeks.add(w)

    if not found_range:
        for m in re.finditer(r"\b(\d+)\b", text):
            w = int(m.group(1))
            if 1 <= w <= 30:
                weeks.add(w)

    return sorted(weeks) if weeks else list(range(1, 17))


def merge_schedule_with_customizations(
    schedule_data: Dict[str, Any],
    overrides: Optional[Dict[str, Any]] = None,
    custom_courses: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    将前端本地课表修改 (overrides) 与自定义日程 (customCourses) 合并至基础课表副本，
    绝不原地修改缓存中的原始课表对象。
    """
    merged_data = copy.deepcopy(schedule_data or {})
    base_courses = merged_data.get("courses") or []
    overrides_map = overrides if isinstance(overrides, dict) else {}
    extra_courses = custom_courses if isinstance(custom_courses, list) else []

    final_courses: List[Dict[str, Any]] = []
    for c in base_courses:
        if not isinstance(c, dict):
            continue
        course_copy = copy.deepcopy(c)
        key = _get_course_unique_key(course_copy)
        ov = overrides_map.get(key)
        if isinstance(ov, dict):
            course_copy.update(copy.deepcopy(ov))
            course_copy["_isOverridden"] = True
        final_courses.append(course_copy)

    for idx, cc in enumerate(extra_courses, 1):
        if not isinstance(cc, dict):
            continue
        cc_copy = copy.deepcopy(cc)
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
    :param schedule_data: get_schedule() 返回的字典（或合并后的课表字典）
    :param start_monday_str: 第一教学周周一的公历日期 (格式 YYYY-MM-DD)
    :param alarm_minutes: 课前提前提醒分钟数，默认 15 分钟 (传 0 则不添加闹钟)
    :param calendar_name: 日历名称
    """
    start_monday = datetime.datetime.strptime(start_monday_str, "%Y-%m-%d").date()
    now_utc = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    alarm_minutes = max(0, int(alarm_minutes))

    lines = [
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

    courses = schedule_data.get("courses", [])
    semester_id = schedule_data.get("semesterId", "sem")
    event_count = 0

    for course_idx, c in enumerate(courses, 1):
        name = str(c.get("name") or "未命名课程")
        teacher = str(c.get("teacher") or "")
        prop = str(c.get("property") or "")
        credit = c.get("credit", 0.0)
        user_note = str(c.get("userNote") or c.get("note") or "").strip()
        c_code = f"{c.get('courseNumber', '')}-{c.get('unitNumber', '')}".strip("-")
        if not c_code:
            c_code = str(c.get("id") or f"course{course_idx}")
        uid_code = re.sub(r"[^A-Za-z0-9._-]", "_", c_code)

        for sched_idx, s in enumerate((c.get("schedules") or []), 1):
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

            # 地点格式化与校区时刻表判定 (来源: 四川大学教务处 https://jwc.scu.edu.cn/scdxbkjxzxsj.htm)
            campus = str(s.get("campus") or "")
            building = str(s.get("building") or "")
            classroom = str(s.get("classroom") or "")
            loc_parts = [p for p in [campus, building, classroom] if p]
            location_str = " ".join(loc_parts) if loc_parts else "四川大学"

            is_wj_hx = ("望江" in campus) or ("华西" in campus) or ("望江" in building) or ("华西" in building)
            session_times_table = SCU_SESSION_TIMES_WANGJIANG_HUAXI if is_wj_hx else SCU_SESSION_TIMES_JIANGAN

            if start_sess not in session_times_table:
                continue

            start_clock = session_times_table[start_sess][0]
            end_clock = session_times_table.get(end_sess, session_times_table[start_sess])[1]

            raw_weeks = s.get("weeks")
            if isinstance(raw_weeks, list) and len(raw_weeks) > 0:
                weeks = [int(w) for w in raw_weeks if isinstance(w, (int, float, str)) and str(w).isdigit() and int(w) >= 1]
            elif s.get("weekDescription"):
                weeks = _parse_week_description(str(s.get("weekDescription")))
            else:
                weeks = []

            if not weeks:
                continue

            week_desc = str(s.get("weekDescription") or (f"{weeks[0]}~{weeks[-1]}周" if weeks else "全周"))

            for w in weeks:
                # 计算该周上课当天的具体日期
                days_delta = (w - 1) * 7 + (day - 1)
                event_date = start_monday + datetime.timedelta(days=days_delta)

                dtstart = f"{event_date.strftime('%Y%m%d')}T{start_clock.replace(':', '')}00"
                dtend = f"{event_date.strftime('%Y%m%d')}T{end_clock.replace(':', '')}00"
                uid = (
                    f"scu-{semester_id}-{uid_code}-{course_idx}-{sched_idx}"
                    f"-w{w}-d{day}-s{start_sess}-{event_date.strftime('%Y%m%d')}@zhjw.scu.edu.cn"
                )

                desc_lines = [
                    f"课程名称: {name}",
                    f"授课教师: {teacher or '待公布'}",
                    f"课程性质: {prop} · {credit}学分",
                    f"节次安排: 第 {start_sess}~{end_sess} 节 ({start_clock}~{end_clock})",
                    f"教学周次: 第 {w} 周 (全学期: {week_desc})",
                ]
                if user_note:
                    desc_lines.append(f"备注: {user_note}")
                escaped_description = _escape_ics_text("\n".join(desc_lines))

                lines.extend([
                    "BEGIN:VEVENT",
                    f"UID:{uid}",
                    f"DTSTAMP:{now_utc}",
                    f"DTSTART;TZID=Asia/Shanghai:{dtstart}",
                    f"DTEND;TZID=Asia/Shanghai:{dtend}",
                    f"SUMMARY:{_escape_ics_text(name)}",
                    f"LOCATION:{_escape_ics_text(location_str)}",
                    f"DESCRIPTION:{escaped_description}",
                    "STATUS:CONFIRMED",
                ])

                if alarm_minutes > 0:
                    alarm_desc = _escape_ics_text(f"上课提醒: {name} {alarm_minutes}分钟后开始 ({location_str})")
                    lines.extend([
                        "BEGIN:VALARM",
                        f"TRIGGER:-PT{alarm_minutes}M",
                        "ACTION:DISPLAY",
                        f"DESCRIPTION:{alarm_desc}",
                        "END:VALARM",
                    ])

                lines.append("END:VEVENT")
                event_count += 1

    lines.append("END:VCALENDAR")
    return "\r\n".join(lines), event_count

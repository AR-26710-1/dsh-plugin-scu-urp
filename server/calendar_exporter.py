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
import zlib
from typing import Any, Dict, Iterable, List, Optional, Tuple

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
_RE_EXAM_DATE = re.compile(r"(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})(?:日)?")
_RE_EXAM_TIME = re.compile(r"(?<!\d)(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?(?!\d)")
_SHANGHAI_TZ = datetime.timezone(datetime.timedelta(hours=8))


def _to_shanghai_epoch_ms(dt: datetime.datetime) -> int:
    """将本地无时区（或带时区）的 Asia/Shanghai 时间转换为毫秒级 Unix 时间戳"""
    aware = dt.replace(tzinfo=_SHANGHAI_TZ) if dt.tzinfo is None else dt.astimezone(_SHANGHAI_TZ)
    return int(aware.timestamp() * 1000)


def _resolve_start_monday(start_monday_str: str) -> datetime.date:
    raw = str(start_monday_str or "").strip()
    if raw:
        norm = raw[:10].replace("/", "-").replace(".", "-")
        try:
            return datetime.date.fromisoformat(norm)
        except ValueError:
            pass
    today = datetime.date.today()
    return today - datetime.timedelta(days=today.isoweekday() - 1)


def _resolve_schedule_slot(s: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """统一解析单条排课记录的星期、节次、校区作息时钟、地点与周次"""
    if not isinstance(s, dict):
        return None
    try:
        day = int(s.get("day") or 0)
        start_sess = int(s.get("startSession") or 0)
        cont_sess = int(s.get("continuingSessions") or 2)
    except (TypeError, ValueError):
        return None
    if day < 1 or day > 7:
        return None
    end_sess = min(12, max(start_sess, start_sess + cont_sess - 1))

    campus = str(s.get("campus") or "")
    building = str(s.get("building") or "")
    classroom = str(s.get("classroom") or "")
    location_str = " ".join(p for p in (campus, building, classroom) if p) if (campus or building or classroom) else "四川大学"

    is_wj_hx = ("望江" in campus) or ("华西" in campus) or ("望江" in building) or ("华西" in building)
    session_times_table = SCU_SESSION_TIMES_WANGJIANG_HUAXI if is_wj_hx else SCU_SESSION_TIMES_JIANGAN
    if start_sess not in session_times_table:
        return None

    compact_table = _COMPACT_WJ_HX if is_wj_hx else _COMPACT_JA
    start_clock = session_times_table[start_sess][0]
    end_clock = session_times_table.get(end_sess, session_times_table[start_sess])[1]
    start_hms = compact_table[start_sess][0]
    end_hms = compact_table.get(end_sess, compact_table[start_sess])[1]

    raw_weeks = s.get("weeks")
    if isinstance(raw_weeks, (list, tuple)) and raw_weeks:
        weeks = []
        for w in raw_weeks:
            if isinstance(w, bool):
                continue
            try:
                wi = int(w) if isinstance(w, int) else (int(str(w).strip()) if str(w).strip().isdigit() else 0)
            except (TypeError, ValueError):
                wi = 0
            if 1 <= wi <= 53:
                weeks.append(wi)
    elif s.get("weekDescription"):
        weeks = [wi for wi in _parse_week_description(str(s.get("weekDescription"))) if 1 <= wi <= 53]
    else:
        weeks = []

    if not weeks:
        return None

    week_desc = str(s.get("weekDescription") or f"{weeks[0]}~{weeks[-1]}周")
    return {
        "day": day,
        "start_sess": start_sess,
        "end_sess": end_sess,
        "location_str": location_str,
        "start_clock": start_clock,
        "end_clock": end_clock,
        "start_hms": start_hms,
        "end_hms": end_hms,
        "weeks": weeks,
        "week_desc": week_desc,
    }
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
    start_monday = _resolve_start_monday(start_monday_str or str((schedule_data or {}).get("firstMondayDate") or ""))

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

    courses = (schedule_data or {}).get("courses") or []
    semester_id = (schedule_data or {}).get("semesterId", "sem")
    event_count = 0
    date_str_cache: Dict[int, str] = {}
    fromordinal = datetime.date.fromordinal

    for course_idx, c in enumerate(courses, 1):
        if not isinstance(c, dict):
            continue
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
            slot = _resolve_schedule_slot(s)
            if not slot:
                continue

            day = slot["day"]
            start_sess = slot["start_sess"]
            end_sess = slot["end_sess"]
            location_str = slot["location_str"]
            start_clock = slot["start_clock"]
            end_clock = slot["end_clock"]
            start_hms = slot["start_hms"]
            end_hms = slot["end_hms"]
            weeks = slot["weeks"]
            week_desc = slot["week_desc"]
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


def parse_exam_time_range(exam_time: str) -> Optional[Tuple[datetime.datetime, datetime.datetime]]:
    """
    解析多种格式的考试时间字符串为 (start_dt, end_dt)：
    支持:
    - '2026-12-28 14:30-16:30' / '2026-12-28 14:30 ~ 16:30'
    - '2026-12-28 14:30 ~ 2026-12-28 16:30'
    - '2026年12月28日 09:00-11:00' / '2026/12/28 09:00~11:00'
    - '2026-12-28T14:30:00 ~ 2026-12-28T16:30:00'
    """
    if not exam_time or not isinstance(exam_time, str):
        return None
    text = exam_time.strip()
    if not text:
        return None

    date_matches = list(_RE_EXAM_DATE.finditer(text))
    if not date_matches:
        return None

    dates: List[datetime.date] = []
    for dm in date_matches:
        try:
            dates.append(datetime.date(int(dm.group(1)), int(dm.group(2)), int(dm.group(3))))
        except ValueError:
            return None

    time_matches = list(_RE_EXAM_TIME.finditer(text))
    times: List[datetime.time] = []
    for tm in time_matches:
        try:
            hh = int(tm.group(1))
            mm = int(tm.group(2))
            ss = int(tm.group(3) or 0)
            if 0 <= hh <= 23 and 0 <= mm <= 59 and 0 <= ss <= 59:
                times.append(datetime.time(hh, mm, ss))
        except ValueError:
            continue

    start_date = dates[0]
    end_date = dates[1] if len(dates) >= 2 else start_date

    if len(times) >= 2:
        start_dt = datetime.datetime.combine(start_date, times[0])
        end_dt = datetime.datetime.combine(end_date, times[1])
    elif len(times) == 1:
        start_dt = datetime.datetime.combine(start_date, times[0])
        end_dt = start_dt + datetime.timedelta(minutes=120)
    else:
        start_dt = datetime.datetime.combine(start_date, datetime.time(9, 0, 0))
        end_dt = datetime.datetime.combine(end_date, datetime.time(11, 0, 0))

    if end_dt <= start_dt:
        end_dt = start_dt + datetime.timedelta(minutes=120)

    return start_dt, end_dt


def _normalize_alarm_minutes_list(alarm_minutes_list: Any) -> List[int]:
    if alarm_minutes_list is None:
        return [1440, 60]
    if isinstance(alarm_minutes_list, (int, float)):
        raw_items: Iterable[Any] = [alarm_minutes_list]
    elif isinstance(alarm_minutes_list, str):
        raw_items = [p.strip() for p in alarm_minutes_list.split(",") if p.strip()]
    elif isinstance(alarm_minutes_list, (list, tuple, set)):
        raw_items = alarm_minutes_list
    else:
        return [1440, 60]

    cleaned = set()
    for item in raw_items:
        try:
            val = int(item)
            if val > 0:
                cleaned.add(min(43200, val))
        except (TypeError, ValueError):
            continue
    return sorted(cleaned, reverse=True)


def _format_alarm_lead(minutes: int) -> str:
    if minutes >= 1440 and minutes % 1440 == 0:
        return f"{minutes // 1440} 天"
    if minutes >= 60 and minutes % 60 == 0:
        return f"{minutes // 60} 小时"
    return f"{minutes} 分钟"


def build_exam_vevent_lines(
    exams: List[Dict[str, Any]],
    alarm_minutes_list: Any = (1440, 60),
    include_past: bool = False,
    now_dt: Optional[datetime.datetime] = None,
) -> Tuple[List[str], int, int]:
    """
    为考试列表生成标准 VEVENT 行列表，返回 (vevent_lines, exported_count, skipped_count)
    """
    alarms = _normalize_alarm_minutes_list(alarm_minutes_list)
    ref_now = now_dt or datetime.datetime.now()
    now_utc = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    lines: List[str] = []
    exported_count = 0
    skipped_count = 0

    for idx, exam in enumerate(exams or (), 1):
        if not isinstance(exam, dict):
            skipped_count += 1
            continue

        exam_time_raw = str(exam.get("examTime") or "").strip()
        parsed = parse_exam_time_range(exam_time_raw)
        if not parsed:
            skipped_count += 1
            continue

        start_dt, end_dt = parsed
        if not include_past and end_dt < ref_now:
            skipped_count += 1
            continue

        course_name = str(exam.get("courseName") or "未命名考试").strip() or "未命名考试"
        location = str(exam.get("location") or "").strip() or "四川大学"
        seat = str(exam.get("seatNumber") or "").strip()
        seat_valid = bool(seat and seat not in ("待公布", "现场公布", "见现场", "待定", "-"))

        exam_name = str(exam.get("examName") or "").strip()
        exam_tip = str(exam.get("examTip") or "").strip()
        summary = f"【考试】{course_name}（座号 {seat}）" if seat_valid else f"【考试】{course_name}"
        display_time = exam_time_raw or f"{start_dt:%Y-%m-%d %H:%M}~{end_dt:%H:%M}"
        desc_parts = [
            f"考试科目: {course_name}",
        ]
        if exam_name:
            desc_parts.append(f"考试类别: {exam_name}")
        desc_parts.extend([
            f"考试时间: {display_time}",
            f"考场地点: {location}",
            f"座位号: {seat or '现场公布'}",
        ])
        if exam_tip and exam_tip not in ("无", "暂无", "-"):
            desc_parts.append(f"考试提示: {exam_tip}")
        desc_parts.append("考前清单: 请携带身份证、学生证/一卡通及必要考试文具，提前到达考场。")
        desc_text = "\n".join(desc_parts)

        fingerprint = zlib.crc32(f"{course_name}|{start_dt:%Y%m%dT%H%M%S}|{location}".encode("utf-8")) & 0xFFFFFFFF
        uid = f"scu-exam-{start_dt:%Y%m%dT%H%M%S}-{fingerprint:08x}-{idx}@zhjw.scu.edu.cn"

        lines.extend((
            "BEGIN:VEVENT",
            f"UID:{uid}",
            f"DTSTAMP:{now_utc}",
            f"DTSTART;TZID=Asia/Shanghai:{start_dt:%Y%m%dT%H%M%S}",
            f"DTEND;TZID=Asia/Shanghai:{end_dt:%Y%m%dT%H%M%S}",
            f"SUMMARY:{_escape_ics_text(summary)}",
            f"LOCATION:{_escape_ics_text(location)}",
            f"DESCRIPTION:{_escape_ics_text(desc_text)}",
            "STATUS:CONFIRMED",
        ))
        for m in alarms:
            lead = _format_alarm_lead(m)
            alarm_msg = f"考试提醒: {course_name} 将于 {lead}后开始 ({location}{f' 座号{seat}' if seat_valid else ''})"
            lines.extend((
                "BEGIN:VALARM",
                f"TRIGGER:-PT{m}M",
                "ACTION:DISPLAY",
                f"DESCRIPTION:{_escape_ics_text(alarm_msg)}",
                "END:VALARM",
            ))
        lines.append("END:VEVENT")
        exported_count += 1

    return lines, exported_count, skipped_count


def generate_exams_ics(
    exams: List[Dict[str, Any]],
    alarm_minutes_list: Any = (1440, 60),
    include_past: bool = False,
    calendar_name: str = "四川大学考试日程",
    now_dt: Optional[datetime.datetime] = None,
) -> Tuple[str, int, int]:
    """生成考试日程标准 .ics 字符串，返回 (ics_text, exported_count, skipped_count)"""
    vevent_lines, exported_count, skipped_count = build_exam_vevent_lines(
        exams=exams,
        alarm_minutes_list=alarm_minutes_list,
        include_past=include_past,
        now_dt=now_dt,
    )
    lines: List[str] = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//SCU URP Harness Plugin//Exams//CN",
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
    lines.extend(vevent_lines)
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines), exported_count, skipped_count


def append_vevents_to_ics(
    base_ics: str,
    extra_vevent_lines: List[str],
    new_calendar_name: Optional[str] = None,
) -> str:
    """在现有 .ics 文本的 END:VCALENDAR 之前安全追加额外 VEVENT"""
    text = base_ics or ""
    if new_calendar_name:
        escaped = _escape_ics_text(new_calendar_name)
        text = re.sub(
            r"(?m)^X-WR-CALNAME:.*$",
            f"X-WR-CALNAME:{escaped}",
            text,
            count=1,
        )
    if not extra_vevent_lines:
        return text

    extra_block = "\r\n".join(extra_vevent_lines)
    marker = "END:VCALENDAR"
    idx = text.rfind(marker)
    if idx == -1:
        sep = "\r\n" if text and not text.endswith(("\r\n", "\n")) else ""
        return f"{text}{sep}{extra_block}\r\n{marker}"

    prefix = text[:idx].rstrip("\r\n")
    suffix = text[idx:]
    return f"{prefix}\r\n{extra_block}\r\n{suffix}"


def _resolve_exam_entry(
    exam: Dict[str, Any],
    include_past: bool,
    ref_now: datetime.datetime,
) -> Optional[Dict[str, Any]]:
    """解析单条考试记录为规范事件字段，无法解析或已结束(且未开启include_past)返回 None"""
    if not isinstance(exam, dict):
        return None
    exam_time_raw = str(exam.get("examTime") or "").strip()
    parsed = parse_exam_time_range(exam_time_raw)
    if not parsed:
        return None
    start_dt, end_dt = parsed
    if not include_past and end_dt < ref_now:
        return None

    course_name = str(exam.get("courseName") or "未命名考试").strip() or "未命名考试"
    location = str(exam.get("location") or "").strip() or "四川大学"
    seat = str(exam.get("seatNumber") or "").strip()
    seat_valid = bool(seat and seat not in ("待公布", "现场公布", "见现场", "待定", "-"))
    exam_name = str(exam.get("examName") or "").strip()
    exam_tip = str(exam.get("examTip") or "").strip()

    title = f"【考试】{course_name}（座号 {seat}）" if seat_valid else f"【考试】{course_name}"
    display_time = exam_time_raw or f"{start_dt:%Y-%m-%d %H:%M}~{end_dt:%H:%M}"
    desc_parts = [f"考试科目: {course_name}"]
    if exam_name:
        desc_parts.append(f"考试类别: {exam_name}")
    desc_parts.extend([
        f"考试时间: {display_time}",
        f"考场地点: {location}",
        f"座位号: {seat or '现场公布'}",
    ])
    if exam_tip and exam_tip not in ("无", "暂无", "-"):
        desc_parts.append(f"考试提示: {exam_tip}")
    desc_parts.append("考前清单: 请携带身份证、学生证/一卡通及必要考试文具，提前到达考场。")

    return {
        "course_name": course_name,
        "location": location,
        "seat": seat,
        "seat_valid": seat_valid,
        "title": title,
        "description": "\n".join(desc_parts),
        "start_dt": start_dt,
        "end_dt": end_dt,
    }


def collect_schedule_events(
    schedule_data: Dict[str, Any],
    start_monday_str: str = "2026-08-31",
    alarm_minutes: int = 15,
) -> List[Dict[str, Any]]:
    """将课表数据提取为结构化日程事件列表（供 Android Calendar Provider 直写使用）"""
    start_monday = _resolve_start_monday(start_monday_str)
    base_ordinal = start_monday.toordinal()
    alarm_min = max(0, int(alarm_minutes))
    alarms = [alarm_min] if alarm_min > 0 else []

    events: List[Dict[str, Any]] = []
    fromordinal = datetime.date.fromordinal

    for c in ((schedule_data or {}).get("courses") or []):
        if not isinstance(c, dict):
            continue
        name = str(c.get("name") or "未命名课程").strip() or "未命名课程"
        teacher = str(c.get("teacher") or "").strip() or "待公布"
        prop = str(c.get("property") or "").strip()
        credit = c.get("credit", 0.0)
        user_note = str(c.get("userNote") or c.get("note") or "").strip()

        for s in (c.get("schedules") or ()):
            slot = _resolve_schedule_slot(s)
            if not slot:
                continue
            day = slot["day"]
            start_sess = slot["start_sess"]
            end_sess = slot["end_sess"]
            location_str = slot["location_str"]
            start_clock = slot["start_clock"]
            end_clock = slot["end_clock"]
            week_desc = slot["week_desc"]

            sh, sm = map(int, start_clock.split(":"))
            eh, em = map(int, end_clock.split(":"))
            start_t = datetime.time(sh, sm)
            end_t = datetime.time(eh, em)
            day_offset = day - 1

            for w in slot["weeks"]:
                d = fromordinal(base_ordinal + (w - 1) * 7 + day_offset)
                start_dt = datetime.datetime.combine(d, start_t)
                end_dt = datetime.datetime.combine(d, end_t)
                desc_lines = [
                    f"课程名称: {name}",
                    f"授课教师: {teacher}",
                    f"课程性质: {prop} · {credit}学分",
                    f"节次安排: 第 {start_sess}~{end_sess} 节 ({start_clock}~{end_clock})",
                    f"教学周次: 第 {w} 周 (全学期: {week_desc})",
                ]
                if user_note:
                    desc_lines.append(f"备注: {user_note}")
                events.append({
                    "title": name,
                    "location": location_str,
                    "description": "\n".join(desc_lines),
                    "startMs": _to_shanghai_epoch_ms(start_dt),
                    "endMs": _to_shanghai_epoch_ms(end_dt),
                    "alarms": list(alarms),
                    "category": "schedule",
                })

    return events


def collect_exam_events(
    exams: List[Dict[str, Any]],
    alarm_minutes_list: Any = (1440, 60),
    include_past: bool = False,
    now_dt: Optional[datetime.datetime] = None,
) -> Tuple[List[Dict[str, Any]], int]:
    """将考试列表提取为结构化日程事件列表，返回 (events, skipped_count)"""
    alarms = _normalize_alarm_minutes_list(alarm_minutes_list)
    ref_now = now_dt or datetime.datetime.now()
    events: List[Dict[str, Any]] = []
    skipped_count = 0

    for exam in (exams or ()):
        entry = _resolve_exam_entry(exam, include_past=include_past, ref_now=ref_now)
        if not entry:
            skipped_count += 1
            continue
        events.append({
            "title": entry["title"],
            "location": entry["location"],
            "description": entry["description"],
            "startMs": _to_shanghai_epoch_ms(entry["start_dt"]),
            "endMs": _to_shanghai_epoch_ms(entry["end_dt"]),
            "alarms": list(alarms),
            "category": "exams",
        })

    return events, skipped_count

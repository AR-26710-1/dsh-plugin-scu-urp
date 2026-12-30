"""
四川大学教务系统 (URP) 课程检索与智能抢课后端核心引擎
整合自 SCU-CourseGrabber 核心业务逻辑，为 DeepSeek Harness 插件提供：
- 全阶段选课支持 (方案选课 / 系任选课 / 校任选课 / 自由选课)
- 动态安全 Token 提取与 ddddocr 本地验证码识别
- 课程名 Unicode 十进制逗号拼接编码
- 提交结果二次核实防误报机制 (verify_enrollment)
- 独立后台守护线程轮询与高频限流防护 (Sleep + Jitter 抖动)
- 互斥备选组联动 (Group ID 同组一门成功其余自动取消)
- 连续失败安全熔断机制 (防死循环导致封号)
- 环形增量日志队列与任务持久化
"""
import collections
import datetime
import functools
import html as html_lib
import json
import logging
import os
import random
import re
import sys
import threading
import time
from dataclasses import asdict, dataclass, field
from enum import Enum
from html.parser import HTMLParser
from typing import Any, Dict, List, Optional, Tuple

import requests

from ocr_service import get_ocr
from storage_utils import write_json_atomic

_RE_TOKEN_VAL_32 = re.compile(r'value=["\']([a-zA-Z0-9]{32})["\']')
_RE_NON_ALNUM = re.compile(r"[^a-zA-Z0-9]")
_FAJHH_PATTERNS = tuple(
    re.compile(p, re.IGNORECASE)
    for p in (
        r'(?:id|name)=["\']fajhh["\'][^>]*value=["\'](\d+)["\']',
        r'value=["\'](\d+)["\'][^>]*(?:id|name)=["\']fajhh["\']',
        r'fajhh=(\d+)',
        r'fajhh\s*=\s*["\'](\d+)["\']',
        r'["\']?fajhh["\']?\s*:\s*["\']?(\d+)["\']?',
    )
)
_SJ_PATTERNS = tuple(
    re.compile(p, re.IGNORECASE)
    for p in (
        r'(?:id|name)=["\']sj["\'][^>]*value=["\']([^"\']+)["\']',
        r'value=["\']([^"\']+)["\'][^>]*(?:id|name)=["\']sj["\']',
    )
)


@functools.lru_cache(maxsize=512)
def _encode_course_name_cached(name_with_seq: str) -> str:
    if not name_with_seq:
        return ""
    return ",".join(str(ord(ch)) for ch in name_with_seq) + ","

logger = logging.getLogger("CourseGrabber")

BASE_URL = "http://zhjw.scu.edu.cn"
COURSE_SELECT_URL = f"{BASE_URL}/student/courseSelect/courseSelect/index"
FREE_COURSE_SELECT_URL = f"{BASE_URL}/student/courseSelect/freeCourse/courseList"
PLAN_COURSE_SELECT_URL = f"{BASE_URL}/student/courseSelect/planCourse/courseList"
DEPART_COURSE_SELECT_URL = f"{BASE_URL}/student/courseSelect/departCourse/courseList"
SCHOOL_COURSE_SELECT_URL = f"{BASE_URL}/student/courseSelect/schoolCourse/courseList"
COURSE_SUBMIT_URL = f"{BASE_URL}/student/courseSelect/selectCourse/checkInputCodeAndSubmit"
COURSE_WAITING_URL = f"{BASE_URL}/student/courseSelect/selectCourse/waitingfor"
COURSE_RESULT_QUERY_URL = f"{BASE_URL}/student/courseSelect/selectResult/query"
YZM_PIC_URL = f"{BASE_URL}/student/courseSelect/selectCourse/getYzmPic.jpg"

HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "X-Requested-With": "XMLHttpRequest",
    "Referer": COURSE_SELECT_URL,
}

PHASE_META = {
    "plan": {
        "id": "plan",
        "name": "方案选课",
        "dealType": "2",
        "indexUrl": f"{BASE_URL}/student/courseSelect/planCourse/index",
        "url": PLAN_COURSE_SELECT_URL,
        "listKey": "rwfalist",
        "needMajorId": True,
        "allowEmptySearch": True,
    },
    "depart": {
        "id": "depart",
        "name": "系任选课",
        "dealType": "4",
        "indexUrl": f"{BASE_URL}/student/courseSelect/departCourse/index",
        "url": DEPART_COURSE_SELECT_URL,
        "listKey": "rwXirxkZlList",
        "needMajorId": True,
        "allowEmptySearch": True,
    },
    "school": {
        "id": "school",
        "name": "校任选课",
        "dealType": "3",
        "indexUrl": f"{BASE_URL}/student/courseSelect/schoolCourse/index",
        "url": SCHOOL_COURSE_SELECT_URL,
        "listKey": "rwXarxkZlList",
        "needMajorId": True,
        "allowEmptySearch": True,
    },
    "free": {
        "id": "free",
        "name": "自由选课",
        "dealType": "5",
        "indexUrl": f"{BASE_URL}/student/courseSelect/freeCourse/index",
        "url": FREE_COURSE_SELECT_URL,
        "listKey": "rwRxkZlList",
        "needMajorId": False,
        "allowEmptySearch": False,
    },
}


_RE_ALNUM_COURSE_CODE = re.compile(r"^\d{5,}[A-Za-z][0-9A-Za-z]*$")


def _looks_like_course_code(keyword: str) -> bool:
    """判断检索词是否为川大课程号（兼容纯数字课程号/前缀，以及 5 位及以上数字起头的字母数字混合课程号如 888007010A43）"""
    compact = (keyword or "").replace(" ", "").strip()
    if not compact:
        return False
    return compact.isdigit() or bool(_RE_ALNUM_COURSE_CODE.fullmatch(compact))


class GrabStatus(str, Enum):
    WAITING = "WAITING"        # 等待中
    GRABBING = "GRABBING"      # 抢课轮询中
    SUCCESS = "SUCCESS"        # 已成功抢到
    FAILED = "FAILED"          # 失败 (达上限熔断或不可选)
    CANCELLED = "CANCELLED"    # 已取消 (手动取消、硬性校验错误自动取消或备选组同组触发)


class GrabOutcomeKind(str, Enum):
    SUCCESS = "SUCCESS"        # 明确选课/预选成功
    FATAL_STOP = "FATAL_STOP"  # 不可重试硬性校验失败 (时间冲突/院系专业不符/已选/规则限制等)
    SEATS_FULL = "SEATS_FULL"  # 课余量不足/人数已满 (正常等待捡漏，不触发连续失败熔断)
    RETRYABLE = "RETRYABLE"    # 验证码/Token/网络/排队超时等临时异常 (计入连续失败熔断)


ERROR_CATEGORY_LABELS: Dict[str, str] = {
    "ACCOUNT_SUBMIT_LIMITED": "账号已被限制提交选课",
    "TIME_CONFLICT": "上课时间冲突",
    "RESTRICTION_MISMATCH": "选课限制不符",
    "ALREADY_ENROLLED": "课程已选/已修",
    "RULE_LIMIT": "选课规则限制",
    "COURSE_ABNORMAL": "课程/选课参数异常",
    "SEATS_FULL": "课余量不足",
    "CAPTCHA_OR_TOKEN": "验证码或Token校验异常",
    "NETWORK_OR_TIMEOUT": "网络或排队异常",
}

ACCOUNT_SUBMIT_LIMITED_KEYWORDS: Tuple[str, ...] = (
    "限制提交选课",
    "已被限制",
    "提交过于频繁",
    "操作过于频繁",
    "选课过于频繁",
    "频繁提交",
    "限制选课",
)

CAPTCHA_SUBMIT_DELAY_RANGE: Tuple[float, float] = (0.65, 1.15)
SELECT_CONTEXT_TTL_SECONDS: float = 45.0

_DAY_CHAR_MAP: Dict[str, int] = {
    "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7, "天": 7,
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7,
}
_DAY_NUM_CN: Dict[int, str] = {
    1: "周一", 2: "周二", 3: "周三", 4: "周四", 5: "周五", 6: "周六", 7: "周日",
}
_RE_WEEK_RANGE = re.compile(r"(?:第)?(\d+)(?:[-~至到](\d+))?周(?:\(([单双])\)|([单双]))?")
_RE_WEEK_LIST = re.compile(r"((?:\d+[、,，\s]+)+\d+)周")
_RE_DIGITS = re.compile(r"\d+")
_RE_HTML_TAGS = re.compile(r"<[^>]+>")
_RE_MULTI_WS = re.compile(r"[ \t\r\n]+")
_RE_TEXT_SCHED_SEG = re.compile(
    r"(?:周|星期)([一二三四五六日天1-7])\s*(?:第)?(\d+)(?:[-~至到](\d+))?节?"
)
_RE_STUDENT_ID_13 = re.compile(r"\b(\d{13})\b")
_RE_REDIS_KEY_1 = re.compile(r"redisKey\s*[:=]\s*['\"]([^'\"]+)['\"]", re.IGNORECASE)
_RE_REDIS_KEY_2 = re.compile(r"(?:id|name)=['\"]redisKey['\"][^>]*value=['\"]([^'\"]+)['\"]", re.IGNORECASE)
_RE_REDIS_KEY_3 = re.compile(r"value=['\"]([^'\"]+)['\"][^>]*(?:id|name)=['\"]redisKey['\"]", re.IGNORECASE)
_RE_SPLIT_DELIM = re.compile(r"[,;；/\n]|<br\s*/?>", re.IGNORECASE)

_COURSE_PROPERTY_CODE_MAP: Dict[str, str] = {
    "001": "必修",
    "002": "选修",
    "003": "任选",
}
_COURSE_PROPERTY_RAW_KEYS: Tuple[str, ...] = (
    "kcsxmc",
    "KCSXMC",
    "coursePropertiesName",
    "COURSEPROPERTIESNAME",
    "kcsx",
    "KCSX",
    "kcxzmc",
    "KCXZMC",
    "xksxmc",
    "XKSXMC",
    "kcsxm",
    "KCSXM",
    "property",
)
_IGNORED_PROPERTY_VALUES = {"-", "--", "无", "null", "none", "n/a"}
_IGNORED_CATEGORY_CODES = {"", "-1", "0"}
_IGNORED_CATEGORY_LABELS = {"全部", "请选择", "--请选择--", "-请选择-", "不限"}


def resolve_course_property(
    raw: Optional[Dict[str, Any]],
    course_category: str = "",
    phase: str = "",
) -> str:
    """
    忠实提取课程属性并做智能弱推断：
    1. 优先读取教务原始属性字段（兼容常见字段名及 001/002/003 代码映射）
    2. 缺失时若课程类别名含「必修 / 任选 / 公选 / 选修 / 限选」则弱推断
    3. 仍缺失且属于 depart / school 选课阶段时弱推断为「任选」
    4. 其余返回空字符串（前端筛选归入「未标注」）
    """
    if isinstance(raw, dict):
        for key in _COURSE_PROPERTY_RAW_KEYS:
            val = raw.get(key)
            if val is None:
                continue
            s = str(val).strip()
            if not s or s.lower() in _IGNORED_PROPERTY_VALUES:
                continue
            if s in _COURSE_PROPERTY_CODE_MAP:
                return _COURSE_PROPERTY_CODE_MAP[s]
            return s

    cat = str(course_category or "").strip()
    if cat:
        if "必修" in cat:
            return "必修"
        if "任选" in cat or "公选" in cat:
            return "任选"
        if "选修" in cat or "限选" in cat:
            return "选修"

    ph = str(phase or "").strip().lower()
    if ph in ("depart", "school"):
        return "任选"
    return ""


class _KclbdmSelectParser(HTMLParser):
    """解析选课页 HTML 中 id/name 为 kclbdm（兜底 kclbdm2）的 <select> 选项"""

    def __init__(self, target_names: Tuple[str, ...]):
        super().__init__(convert_charrefs=True)
        self._target_names = {n.lower() for n in target_names}
        self._in_select = False
        self._in_option = False
        self._current_select_key = ""
        self._current_val = ""
        self._current_text_parts: List[str] = []
        self.options_by_key: Dict[str, List[Tuple[str, str]]] = {}

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag_low = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if tag_low == "select":
            sel_id = attr_map.get("id", "").strip().lower()
            sel_name = attr_map.get("name", "").strip().lower()
            matched = ""
            if sel_id in self._target_names:
                matched = sel_id
            elif sel_name in self._target_names:
                matched = sel_name
            if matched:
                self._in_select = True
                self._current_select_key = matched
                self.options_by_key.setdefault(matched, [])
            else:
                self._in_select = False
                self._current_select_key = ""
        elif tag_low == "option" and self._in_select:
            self._in_option = True
            self._current_val = attr_map.get("value", "").strip()
            self._current_text_parts = []

    def handle_data(self, data: str) -> None:
        if self._in_select and self._in_option and data:
            self._current_text_parts.append(data)

    def handle_endtag(self, tag: str) -> None:
        tag_low = tag.lower()
        if tag_low == "option" and self._in_option:
            label = _RE_MULTI_WS.sub(" ", html_lib.unescape("".join(self._current_text_parts))).strip()
            self.options_by_key.setdefault(self._current_select_key, []).append((self._current_val, label))
            self._in_option = False
            self._current_val = ""
            self._current_text_parts = []
        elif tag_low == "select" and self._in_select:
            self._in_select = False
            self._in_option = False
            self._current_select_key = ""


def parse_kclbdm_options_from_html(html: str) -> List[Dict[str, str]]:
    """
    从川大 URP 选课页 HTML 提取课程类别 (kclbdm，兜底 kclbdm2) 下拉选项。
    跳过空值 / -1 / 0 与「全部 / 请选择」占位项，按 code 去重保序。
    """
    if not html or not isinstance(html, str):
        return []
    parser = _KclbdmSelectParser(("kclbdm", "kclbdm2"))
    try:
        parser.feed(html)
        parser.close()
    except Exception:
        pass

    raw_pairs = parser.options_by_key.get("kclbdm") or parser.options_by_key.get("kclbdm2") or []
    result: List[Dict[str, str]] = []
    seen_codes = set()
    for code_raw, name_raw in raw_pairs:
        code = str(code_raw or "").strip()
        name = _RE_MULTI_WS.sub(" ", str(name_raw or "")).strip()
        if code in _IGNORED_CATEGORY_CODES:
            continue
        if not name or name in _IGNORED_CATEGORY_LABELS:
            continue
        if code in seen_codes:
            continue
        seen_codes.add(code)
        result.append({"code": code, "name": name})
    return result


def parse_class_weeks(bitmap: str) -> List[int]:
    """解析 24 位周次位图字符串"""
    if not bitmap or not isinstance(bitmap, str):
        return []
    return [idx + 1 for idx, ch in enumerate(bitmap.strip()[:30]) if ch == "1"]


def parse_weeks_from_description(desc: str) -> List[int]:
    """从周次文字描述（如 '1-16周', '1-15周(单)', '1,3,5周'）解析整型周次列表"""
    if not desc or not isinstance(desc, str):
        return []
    weeks = set()
    for m in _RE_WEEK_RANGE.finditer(desc):
        try:
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else start
            odd_even = m.group(3) or m.group(4) or ""
            if not odd_even:
                tail = desc[m.end():m.end() + 4]
                if "单" in tail:
                    odd_even = "单"
                elif "双" in tail:
                    odd_even = "双"
            if 1 <= start <= 30 and 1 <= end <= 30:
                lo, hi = min(start, end), max(start, end)
                for w in range(lo, hi + 1):
                    if odd_even == "单" and w % 2 == 0:
                        continue
                    if odd_even == "双" and w % 2 == 1:
                        continue
                    weeks.add(w)
        except Exception:
            continue

    m_list = _RE_WEEK_LIST.search(desc)
    if m_list:
        for num_s in _RE_DIGITS.findall(m_list.group(1)):
            try:
                w = int(num_s)
                if 1 <= w <= 30:
                    weeks.add(w)
            except Exception:
                pass
    return sorted(weeks)


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None or val == "":
        return default
    try:
        return int(float(str(val).strip()))
    except Exception:
        return default


def _parse_day_value(val: Any) -> int:
    if isinstance(val, int):
        return val if 1 <= val <= 7 else 0
    s = str(val or "").strip()
    if not s:
        return 0
    s = s.replace("星期", "").replace("周", "").strip()
    return _DAY_CHAR_MAP.get(s, 0)


def _normalize_campus_name(raw_campus: Any) -> str:
    s = str(raw_campus or "").strip()
    if not s:
        return ""
    if s == "01":
        return "望江"
    if s == "02":
        return "华西"
    if s == "03":
        return "江安"
    if s.endswith("校区") and len(s) > 2:
        s = s[:-2].strip()
    return s


def format_building_room(building: str = "", classroom: str = "") -> str:
    """将教学楼与教室号规范拼接（如 '综合楼B座 B114'、'一教B座 B203'）"""
    b = str(building or "").strip()
    r = str(classroom or "").strip()
    if b and r:
        if b in r:
            return r
        return f"{b} {r}"
    return b or r


def format_full_location(campus: str = "", building: str = "", classroom: str = "") -> str:
    """将校区、教学楼与教室号拼接为完整可读地点（如 '江安 · 综合楼B座 B114'）"""
    c = _normalize_campus_name(campus)
    br = format_building_room(building, classroom)
    if c and br:
        if br.startswith(c):
            return br
        return f"{c} · {br}"
    return c or br


def summarize_location_from_schedules(
    schedules: List[Dict[str, Any]],
    fallback_campus: str = "",
    fallback_building: str = "",
    fallback_classroom: str = "",
) -> Tuple[str, str, str]:
    """
    基于排课片段汇总去重后的 (校区汇总, 含教学楼的教室汇总, 完整地点汇总)。
    """
    campuses: List[str] = []
    rooms: List[str] = []
    full_locs: List[str] = []
    fb_c = _normalize_campus_name(fallback_campus)
    fb_b = str(fallback_building or "").strip()
    fb_r = str(fallback_classroom or "").strip()

    for s in schedules or []:
        if not isinstance(s, dict):
            continue
        sc = _normalize_campus_name(s.get("campus") or fb_c)
        sb = str(s.get("building") or "").strip()
        sr = str(s.get("classroom") or "").strip()
        if sc and sc not in campuses:
            campuses.append(sc)
        br = format_building_room(sb, sr)
        if br and br not in rooms:
            rooms.append(br)
        fl = format_full_location(sc, sb or fb_b, sr or fb_r)
        if fl and fl not in full_locs:
            full_locs.append(fl)

    if not campuses and fb_c:
        campuses.append(fb_c)
    if not rooms:
        fb_br = format_building_room(fb_b, fb_r)
        if fb_br:
            rooms.append(fb_br)
    if not full_locs:
        fb_fl = format_full_location(fb_c, fb_b, fb_r)
        if fb_fl:
            full_locs.append(fb_fl)

    return "/".join(campuses), " / ".join(rooms), " / ".join(full_locs)


def _dedup_schedules(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """按时段与地点（含校区与教学楼）去重并规范化排课片段"""
    merged: Dict[Tuple[Any, ...], Dict[str, Any]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        day = _safe_int(item.get("day"), 0)
        start_sess = _safe_int(item.get("startSession"), 0)
        cont_sess = max(1, _safe_int(item.get("continuingSessions"), 1))
        if not (1 <= day <= 7 and 1 <= start_sess <= 12):
            continue
        cont_sess = min(13 - start_sess, cont_sess)
        weeks = sorted({int(w) for w in (item.get("weeks") or []) if isinstance(w, (int, float)) or str(w).isdigit()})
        week_desc = str(item.get("weekDescription") or "").strip()
        campus = _normalize_campus_name(item.get("campus") or "")
        building = str(item.get("building") or "").strip()
        classroom = str(item.get("classroom") or "").strip()

        key = (day, start_sess, cont_sess, tuple(weeks), week_desc, campus, building, classroom)
        if key not in merged:
            merged[key] = {
                "day": day,
                "startSession": start_sess,
                "continuingSessions": cont_sess,
                "weeks": weeks,
                "weekDescription": week_desc,
                "campus": campus,
                "building": building,
                "classroom": classroom,
            }
    return sorted(merged.values(), key=lambda x: (x["day"], x["startSession"], x["continuingSessions"]))


def parse_course_schedules(raw: dict) -> List[Dict[str, Any]]:
    """
    将教务处课程/已选课程原始记录解析为标准排课列表：
    [{"day": int, "startSession": int, "continuingSessions": int, "weeks": [...],
      "weekDescription": str, "campus": str, "building": str, "classroom": str}]
    """
    if not isinstance(raw, dict):
        return []

    parsed: List[Dict[str, Any]] = []

    # 1. 优先解析 timeAndPlaceList（选课 yxkclist 或检索详情常见字段）
    tp_list = raw.get("timeAndPlaceList") or raw.get("TIMEANDPLACELIST")
    if isinstance(tp_list, str) and tp_list.strip().startswith("["):
        try:
            tp_list = json.loads(tp_list)
        except Exception:
            tp_list = []

    if isinstance(tp_list, list) and len(tp_list) > 0:
        for tp in tp_list:
            if not isinstance(tp, dict):
                continue
            day = _parse_day_value(tp.get("classDay") or tp.get("skxq") or tp.get("day"))
            start_sess = _safe_int(tp.get("classSessions") or tp.get("skjc") or tp.get("startSession"), 0)
            cont_sess = _safe_int(tp.get("continuingSession") or tp.get("continuingSessions") or tp.get("cxjc"), 2) or 2
            bitmap = str(tp.get("classWeek") or tp.get("skzc") or "").strip()
            week_desc = str(tp.get("weekDescription") or tp.get("zcsm") or raw.get("zcsm") or "").strip()
            weeks = parse_class_weeks(bitmap)
            if not weeks and week_desc:
                weeks = parse_weeks_from_description(week_desc)
            if 1 <= day <= 7 and 1 <= start_sess <= 12:
                parsed.append({
                    "day": day,
                    "startSession": start_sess,
                    "continuingSessions": max(1, min(13 - start_sess, cont_sess)),
                    "weeks": weeks,
                    "weekDescription": week_desc,
                    "campus": _normalize_campus_name(
                        tp.get("campusName")
                        or tp.get("xqm")
                        or tp.get("XQM")
                        or tp.get("xq")
                        or raw.get("xqm")
                        or raw.get("XQM")
                        or raw.get("kkxqm")
                        or raw.get("KKXQM")
                        or raw.get("campusName")
                        or raw.get("xq")
                        or raw.get("XQ")
                        or raw.get("kkxqh")
                        or raw.get("KKXQH")
                    ),
                    "building": str(tp.get("teachingBuildingName") or tp.get("jxlm") or raw.get("jxlm") or raw.get("JXLM") or "").strip(),
                    "classroom": str(tp.get("classroomName") or tp.get("jasm") or raw.get("jasm") or raw.get("JASM") or "").strip(),
                })
        if parsed:
            return _dedup_schedules(parsed)

    # 2. 扁平字段 skxq / skjc / cxjc / zcsm / skzc（选课列表接口常见格式，支持多段拼接）
    raw_day = raw.get("skxq") or raw.get("SKXQ") or raw.get("classDay") or ""
    raw_start = raw.get("skjc") or raw.get("SKJC") or raw.get("classSessions") or ""
    raw_cont = raw.get("cxjc") or raw.get("CXJC") or raw.get("continuingSession") or ""
    raw_weeks_desc = str(raw.get("zcsm") or raw.get("ZCSM") or raw.get("weekDescription") or "").strip()
    raw_bitmap = str(raw.get("skzc") or raw.get("SKZC") or raw.get("classWeek") or "").strip()
    raw_campus_val = (
        raw.get("xqm")
        or raw.get("XQM")
        or raw.get("kkxqm")
        or raw.get("KKXQM")
        or raw.get("campusName")
        or raw.get("xq")
        or raw.get("XQ")
        or raw.get("kkxqh")
        or raw.get("KKXQH")
        or ""
    )
    raw_campus = _normalize_campus_name(raw_campus_val)
    raw_building = str(raw.get("jxlm") or raw.get("JXLM") or raw.get("teachingBuildingName") or "").strip()
    raw_room = str(raw.get("jasm") or raw.get("JASM") or raw.get("classroomName") or "").strip()

    days_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(str(raw_day)) if p.strip()]
    starts_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(str(raw_start)) if p.strip()]
    conts_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(str(raw_cont)) if p.strip()]
    wdesc_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(raw_weeks_desc) if p.strip()]
    bitmap_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(raw_bitmap) if p.strip()]
    campus_parts = [_normalize_campus_name(p) for p in _RE_SPLIT_DELIM.split(str(raw_campus_val)) if p.strip()]
    building_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(raw_building) if p.strip()]
    room_parts = [p.strip() for p in _RE_SPLIT_DELIM.split(raw_room) if p.strip()]

    seg_count = min(len(days_parts), len(starts_parts))
    if seg_count > 0:
        for i in range(seg_count):
            day = _parse_day_value(days_parts[i])
            start_sess = _safe_int(starts_parts[i], 0)
            cont_val = conts_parts[i] if i < len(conts_parts) else (conts_parts[0] if conts_parts else "1")
            cont_sess = max(1, _safe_int(cont_val, 1))
            w_desc = wdesc_parts[i] if i < len(wdesc_parts) else (wdesc_parts[0] if wdesc_parts else raw_weeks_desc)
            bm = bitmap_parts[i] if i < len(bitmap_parts) else (bitmap_parts[0] if bitmap_parts else "")
            seg_campus = campus_parts[i] if i < len(campus_parts) else (campus_parts[0] if campus_parts else raw_campus)
            seg_building = building_parts[i] if i < len(building_parts) else (building_parts[0] if building_parts else raw_building)
            room = room_parts[i] if i < len(room_parts) else (room_parts[0] if room_parts else raw_room)

            weeks = parse_class_weeks(bm)
            if not weeks and w_desc:
                weeks = parse_weeks_from_description(w_desc)
            if 1 <= day <= 7 and 1 <= start_sess <= 12:
                parsed.append({
                    "day": day,
                    "startSession": start_sess,
                    "continuingSessions": max(1, min(13 - start_sess, cont_sess)),
                    "weeks": weeks,
                    "weekDescription": w_desc,
                    "campus": seg_campus,
                    "building": seg_building,
                    "classroom": room,
                })
        if parsed:
            return _dedup_schedules(parsed)

    # 3. 文本兜底解析（sksj / sjdd / sksjdd / pkbz）
    combined_text = " ".join(
        str(raw.get(k) or "").strip()
        for k in ("sksj", "SKSJ", "sjdd", "SJDD", "sksjdd", "SKSJDD", "pkbz", "PKBZ")
        if raw.get(k)
    ).strip()
    if combined_text:
        default_weeks = parse_weeks_from_description(raw_weeks_desc or combined_text)
        for m in _RE_TEXT_SCHED_SEG.finditer(combined_text):
            day = _parse_day_value(m.group(1))
            start_sess = _safe_int(m.group(2), 0)
            end_sess = _safe_int(m.group(3), start_sess) if m.group(3) else start_sess
            if 1 <= day <= 7 and 1 <= start_sess <= 12:
                cont_sess = max(1, min(13 - start_sess, end_sess - start_sess + 1))
                seg_prefix = combined_text[max(0, m.start() - 24):m.start()]
                seg_weeks = parse_weeks_from_description(seg_prefix) or default_weeks
                parsed.append({
                    "day": day,
                    "startSession": start_sess,
                    "continuingSessions": cont_sess,
                    "weeks": seg_weeks,
                    "weekDescription": raw_weeks_desc,
                    "campus": raw_campus,
                    "building": raw_building,
                    "classroom": raw_room,
                })
        if parsed:
            return _dedup_schedules(parsed)

    return []


def format_schedules_text(schedules: List[Dict[str, Any]]) -> str:
    """将结构化排课列表格式化为简洁可读的中文上课时间串"""
    if not schedules:
        return ""
    parts: List[str] = []
    for s in schedules:
        day = _safe_int(s.get("day"), 0)
        start = _safe_int(s.get("startSession"), 0)
        cont = max(1, _safe_int(s.get("continuingSessions"), 1))
        if not (1 <= day <= 7 and 1 <= start <= 12):
            continue
        day_name = _DAY_NUM_CN.get(day, f"周{day}")
        end = min(12, start + cont - 1)
        sec_str = f"第{start}节" if end == start else f"第{start}-{end}节"
        w_desc = str(s.get("weekDescription") or "").strip()
        piece = f"{day_name} {sec_str}"
        if w_desc:
            piece = f"{piece} {w_desc}"
        if piece not in parts:
            parts.append(piece)
    return "；".join(parts)


@dataclass
class GrabAttemptResult:
    ok: bool
    message: str
    outcome: GrabOutcomeKind
    error_category: str = ""
    raw_result: str = ""
    new_token: str = ""


@dataclass
class CourseItem:
    course_id: str           # kch 课程号
    seq_no: str              # kxh 课序号
    name: str                # kcm 课程名称
    teacher: str = ""        # skjs 教师
    seats_free: int = 0      # bkskyl 本科生课余量
    capacity: int = 0        # 课容量
    classroom: str = ""      # jasm 上课地点
    plan_id: str = ""        # zxjxjhh / termCode 执行教学计划号
    schedule: str = ""       # 整理后的格式化时间描述
    credit: float = 0.0      # xf 学分
    campus: str = ""         # xq 校区
    course_category: str = ""# kclbmc 课程类别
    course_category_code: str = ""  # kclbdm 课程类别代码
    course_property: str = ""# kcsxmc/coursePropertiesName 课程属性（必修/选修/任选等）
    restriction: str = ""    # xkxzsm 选课限制说明
    schedules: List[Dict[str, Any]] = field(default_factory=list)
    raw: dict = field(default_factory=dict)

    @property
    def kc_id(self) -> str:
        """全局唯一标识: 课程号_课序号_计划号"""
        if self.plan_id:
            return f"{self.course_id}_{self.seq_no}_{self.plan_id}"
        return f"{self.course_id}_{self.seq_no}"

    @property
    def display_id(self) -> str:
        return f"{self.course_id}_{self.seq_no}"

    @classmethod
    def from_raw(cls, raw: dict, phase: str = "") -> "CourseItem":
        # 兼容不同接口返回的字段大小写
        c_id = str(raw.get("kch") or raw.get("KCH") or raw.get("courseNum") or "").strip()
        c_seq = str(raw.get("kxh") or raw.get("KXH") or raw.get("classNum") or "").strip()
        name = str(raw.get("kcm") or raw.get("KCM") or "").strip()
        teacher = str(raw.get("skjs") or raw.get("SKJS") or "").strip().rstrip("*")

        # 课余量与容量解析（保留负数等真实值，避免 0 被 or 吞掉）
        raw_free = raw.get("bkskyl") if raw.get("bkskyl") is not None else raw.get("BKSKYL")
        free = _safe_int(raw_free, 0)

        raw_cap = raw.get("bkskrl") if raw.get("bkskrl") is not None else raw.get("BKSKRL")
        cap = _safe_int(raw_cap, 0)

        try:
            raw_xf = raw.get("xf") if raw.get("xf") is not None else raw.get("XF")
            credit = float(raw_xf if raw_xf not in (None, "") else 0.0)
        except (ValueError, TypeError):
            credit = 0.0

        raw_room = str(raw.get("jasm") or raw.get("JASM") or raw.get("classroomName") or "").strip()
        raw_building = str(raw.get("jxlm") or raw.get("JXLM") or raw.get("teachingBuildingName") or "").strip()
        plan_id = str(raw.get("zxjxjhh") or raw.get("ZXJXJHH") or raw.get("termCode") or "").strip()
        raw_campus = _normalize_campus_name(
            raw.get("xqm")
            or raw.get("XQM")
            or raw.get("kkxqm")
            or raw.get("KKXQM")
            or raw.get("campusName")
            or raw.get("xq")
            or raw.get("XQ")
            or raw.get("kkxqh")
            or raw.get("KKXQH")
            or ""
        )
        cat = str(raw.get("kclbmc") or raw.get("KCLBMC") or raw.get("kclbm") or raw.get("KCLBM") or "").strip()
        cat_code = str(raw.get("kclbdm") or raw.get("KCLBDM") or "").strip()
        course_prop = resolve_course_property(raw, course_category=cat, phase=phase)
        restriction = str(raw.get("xkxzsm") or raw.get("XKXZSM") or "").strip()

        schedules = parse_course_schedules(raw)
        schedule = format_schedules_text(schedules)

        if not schedule:
            day = raw.get("skxq") or raw.get("SKXQ") or ""
            start = raw.get("skjc") or raw.get("SKJC") or ""
            cont = raw.get("cxjc") or raw.get("CXJC") or ""
            weeks = raw.get("zcsm") or raw.get("ZCSM") or ""
            if day and start:
                day_map = {"1": "周一", "2": "周二", "3": "周三", "4": "周四", "5": "周五", "6": "周六", "7": "周日"}
                day_name = day_map.get(str(day), f"周{day}")
                try:
                    duration = int(str(cont)) if cont else 1
                    end = int(str(start)) + duration - 1
                    schedule = f"{day_name} 第{start}-{end}节 {weeks}".strip()
                except Exception:
                    schedule = f"{day_name} 第{start}节 {weeks}".strip()

        campus, classroom, _ = summarize_location_from_schedules(
            schedules,
            fallback_campus=raw_campus,
            fallback_building=raw_building,
            fallback_classroom=raw_room,
        )

        return cls(
            course_id=c_id,
            seq_no=c_seq,
            name=name,
            teacher=teacher,
            seats_free=free,
            capacity=cap,
            classroom=classroom,
            plan_id=plan_id,
            schedule=schedule,
            credit=credit,
            campus=campus,
            course_category=cat,
            course_category_code=cat_code,
            course_property=course_prop,
            restriction=restriction,
            schedules=schedules,
            raw=raw,
        )


@dataclass
class GrabTask:
    course: CourseItem
    status: GrabStatus = GrabStatus.WAITING
    group_id: int = 0          # 0 表示独立抢课; >0 表示同组多选一 (同组任意一门抢中其余自动结束)
    attempts: int = 0          # 尝试轮询次数
    last_message: str = ""     # 最近一次执行结果描述
    error_category: str = ""   # 最近一次失败/自动取消的错误分类
    auto_cancelled: bool = False  # 是否因硬性校验错误被系统自动取消
    group_completed: bool = False  # 是否因同选课组已有课程抢中而结束
    manual_ungrouped: bool = False  # 是否由用户手动移出为独立（不再被自动归组拉回）
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    @property
    def kc_id(self) -> str:
        return self.course.kc_id


@dataclass
class GrabConfig:
    sleep_time: float = 2.0        # 轮询基础等待秒数
    sleep_jitter: float = 0.5      # 抖动随机浮动秒数
    max_failures: int = 5          # 单门课程连续临时失败上限（熔断）
    phase: str = "free"            # 默认选课批次 (free, plan, depart, school)
    major_id: str = ""             # 专业方案计划号 (fajhh)
    scheduled_time: str = ""       # 定时开抢时间 (如 "13:00:00" 或 "2026-09-18 13:00:00")
    ignore_seats_limit: bool = False  # 预选/抽签模式：允许课余量 <= 0 直接提交


def _safe_put_sse(queue: Any, item: Dict[str, Any]) -> None:
    """SSE 慢客户端滑窗投递：队列满时丢弃最旧一条，避免主事件循环抛 QueueFull 异常风暴"""
    try:
        if queue.full():
            try:
                queue.get_nowait()
            except Exception:
                pass
        queue.put_nowait(item)
    except Exception:
        pass


def _is_sleep_mocked() -> bool:
    return getattr(time.sleep, "__module__", "") != "time"


def _interruptible_wait(stop_event: threading.Event, seconds: float) -> bool:
    """可中断等待：兼容离线单测 patch time.sleep，真实运行时用 Event.wait 秒级响应停止指令"""
    delay = max(0.0, float(seconds))
    if _is_sleep_mocked():
        time.sleep(delay)
        return stop_event.is_set()
    return stop_event.wait(timeout=delay)


def _is_valid_image_bytes(content: bytes) -> bool:
    if not content or len(content) < 4:
        return False
    return (
        content.startswith(b"\xff\xd8\xff")
        or content.startswith(b"\x89PNG")
        or content.startswith(b"GIF8")
        or content.startswith(b"BM")
        or (len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP")
    )


def _session_warm_key(session: Any) -> Tuple[int, str]:
    sid = id(session)
    jsid = ""
    cookies = getattr(session, "cookies", None)
    if cookies is not None:
        try:
            for c in cookies:
                if getattr(c, "name", "") == "JSESSIONID":
                    jsid = str(getattr(c, "value", "") or "")
                    break
        except Exception:
            pass
    return (sid, jsid)


class CourseGrabberManager:
    """选课与智能抢课业务管理器（单例）"""

    CAPTCHA_SUBMIT_DELAY_RANGE: Tuple[float, float] = CAPTCHA_SUBMIT_DELAY_RANGE
    SELECT_CONTEXT_TTL_SECONDS: float = SELECT_CONTEXT_TTL_SECONDS

    def __init__(self, data_dir: str):
        self.data_dir = data_dir
        self.tasks_file = os.path.join(data_dir, "grab_tasks.json")
        self.config_file = os.path.join(data_dir, "grab_config.json")

        self._lock = threading.RLock()
        self.tasks: List[GrabTask] = []
        self.config = GrabConfig()

        # 环形实时日志队列 (最新 300 条)
        self._logs = collections.deque(maxlen=300)
        self._log_counter = 0
        # SSE 日志订阅客户端列表: [(asyncio.Queue, asyncio.AbstractEventLoop)]
        self._subscribers: List[Tuple[Any, Any]] = []

        # 后台抢课线程控制（每轮启动分配独立 stop Event 与递增 run_gen，根除快速启停双线程互踩）
        self._worker_thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._active_stop_event: threading.Event = self._stop_event
        self._run_gen: int = 0
        self._consecutive_failures: Dict[str, int] = {}
        self.is_running = False
        self.start_time: Optional[float] = None
        self.total_attempts: int = 0
        self.success_count: int = 0

        # 定时开抢调度控制 (毫秒级精度)
        self.scheduled_epoch: Optional[float] = None
        self.is_scheduled_waiting: bool = False

        # OCR 引擎实例缓存与选课入口预热记录（键绑定 session id + JSESSIONID，重登后自动失效）
        self._ocr = None
        self._select_page_warm_at: Dict[Tuple[int, str], float] = {}
        self._phase_index_warm_at: Dict[Tuple[int, str, str], float] = {}
        self._category_cache: Dict[Tuple[int, str, str], Tuple[float, List[Dict[str, str]]]] = {}

        self._load_config()
        self._load_tasks()

    @property
    def ocr(self):
        """共享全局懒加载 OCR 引擎"""
        return get_ocr()

    def subscribe_logs(self, queue, loop):
        """注册 SSE 实时日志推送队列"""
        with self._lock:
            self._subscribers.append((queue, loop))

    def unsubscribe_logs(self, queue):
        """移除已断开连接的 SSE 队列"""
        with self._lock:
            self._subscribers = [(q, l) for q, l in self._subscribers if q != queue]

    def add_log(self, level: str, message: str):
        """向环形队列投递结构化日志，并通过 SSE 实时广播给所有在线前端客户端（锁外打日志 + 滑窗防 QueueFull）"""
        with self._lock:
            self._log_counter += 1
            now_str = datetime.datetime.now().strftime("%H:%M:%S")
            log_item = {
                "id": self._log_counter,
                "time": now_str,
                "level": level.upper(),  # DEBUG, INFO, SUCCESS, WARNING, ERROR
                "message": message,
            }
            self._logs.append(log_item)
            alive_subs: List[Tuple[Any, Any]] = []
            for q, loop in self._subscribers:
                try:
                    if getattr(loop, "is_closed", lambda: False)():
                        continue
                    alive_subs.append((q, loop))
                except Exception:
                    continue
            self._subscribers = alive_subs
            subs_snapshot = list(alive_subs)

        logger.info(f"[{log_item['level']}] {message}")

        for q, loop in subs_snapshot:
            try:
                if loop.is_running():
                    loop.call_soon_threadsafe(_safe_put_sse, q, log_item)
            except Exception:
                pass

    def get_logs(self, since_id: int = 0) -> List[Dict[str, Any]]:
        """获取序列号大于 since_id 的增量日志（利用严格单调 ID 实现 O(k) 尾部截取）"""
        with self._lock:
            if not self._logs or since_id >= self._log_counter:
                return []
            if since_id <= 0:
                return list(self._logs)
            oldest_id = self._logs[0]["id"]
            if since_id < oldest_id:
                return list(self._logs)
            # id 连续递增，直接从偏移位置切片返回
            tail_count = self._log_counter - since_id
            logs_len = len(self._logs)
            if tail_count >= logs_len:
                return list(self._logs)
            # deque 尾部索引精准读取，避免扫描整条 300 长度队列
            return [self._logs[i] for i in range(logs_len - tail_count, logs_len)]

    @staticmethod
    def parse_scheduled_epoch(time_str: str) -> Optional[float]:
        """
        解析定时开抢时间字符串为未来目标时间戳 (秒+毫秒)。
        支持 '13:00:00', '13:00:00.000', '2026-09-18 13:00:00' 等格式。
        若仅输入时分秒且已过去超过 10 分钟，自动顺延至明天。
        """
        if not time_str or not time_str.strip():
            return None
        s = time_str.strip()
        now = datetime.datetime.now()

        # 格式 1: 完整日期时间
        for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"):
            try:
                dt = datetime.datetime.strptime(s, fmt)
                return dt.timestamp()
            except ValueError:
                pass

        # 格式 2: 当天时刻 'HH:MM:SS' 或 'HH:MM:SS.fff'
        for fmt in ("%H:%M:%S.%f", "%H:%M:%S"):
            try:
                t_part = datetime.datetime.strptime(s, fmt).time()
                target_dt = datetime.datetime.combine(now.date(), t_part)
                # 若当前时间已经超过目标时间 10 分钟以上，视为明天该时刻
                if (target_dt.timestamp() - now.timestamp()) < -600:
                    target_dt += datetime.timedelta(days=1)
                return target_dt.timestamp()
            except ValueError:
                pass

        return None

    def set_scheduled_time(self, time_str: str, urp_client) -> Tuple[bool, str, Dict[str, Any]]:
        """设置定时开抢并启动待命"""
        with self._lock:
            if self.is_running and not self.is_scheduled_waiting:
                return False, "引擎已开始执行，请先停止再设置定时", {}
            if not time_str.strip():
                return False, "定时开抢时间不能为空", {}
            epoch = self.parse_scheduled_epoch(time_str)
            if not epoch:
                return False, "时间格式无效，请使用 '13:00:00' 或 'YYYY-MM-DD HH:MM:SS'", {}

            now = time.time()
            diff = epoch - now
            if diff <= 0:
                return False, "设定的时间已成为过去，请指定未来的时间点", {}

            previous = (self.config.scheduled_time, self.scheduled_epoch)
            self.config.scheduled_time = time_str.strip()
            self.scheduled_epoch = epoch

            # 若引擎未在运行，自动拉起引擎进入定时待命模式；启动失败立即回滚，不留幽灵定时配置
            if not self.is_running:
                ok, msg = self.start_engine(urp_client)
                if not ok:
                    self.config.scheduled_time, self.scheduled_epoch = previous
                    return False, msg, {}

            self.save_config()
            target_str = datetime.datetime.fromtimestamp(epoch).strftime("%Y-%m-%d %H:%M:%S")
            self.add_log("INFO", f"⏰ 已设定定时开抢: {target_str} (倒计时: {int(diff)} 秒)")
            return True, f"定时开抢已就绪，将在 {target_str} 准点开抢", self.get_scheduled_status()

    def _clear_schedule_locked(self):
        self.config.scheduled_time = ""
        self.scheduled_epoch = None
        self.is_scheduled_waiting = False
        self.save_config()

    def cancel_scheduled(self) -> Tuple[bool, str]:
        """取消定时开抢计划"""
        with self._lock:
            # 与倒计时到点共用同一把锁：取消待命时同步停止待命引擎，防止旧线程干扰新状态或滑入立即执行
            if self.is_scheduled_waiting:
                self.stop_engine()
            self._clear_schedule_locked()
            self.add_log("WARNING", "已取消定时开抢计划")
            return True, "已成功取消定时开抢"

    def get_scheduled_status(self) -> Dict[str, Any]:
        """获取当前定时开抢详细状态"""
        with self._lock:
            has_scheduled = bool(self.scheduled_epoch and self.scheduled_epoch > 0)
            remaining_sec = max(0.0, self.scheduled_epoch - time.time()) if has_scheduled else 0.0
            target_str = datetime.datetime.fromtimestamp(self.scheduled_epoch).strftime("%Y-%m-%d %H:%M:%S") if has_scheduled else ""

            return {
                "hasScheduled": has_scheduled,
                "isScheduled": has_scheduled,
                "scheduledTime": self.config.scheduled_time,
                "targetDateTime": target_str,
                "remainingSeconds": round(remaining_sec, 2),
                "isWaiting": self.is_scheduled_waiting,
                "formattedCountdown": str(datetime.timedelta(seconds=int(remaining_sec))) if has_scheduled else "",
            }

    def _load_config(self):
        try:
            if os.path.exists(self.config_file):
                with open(self.config_file, "r", encoding="utf-8") as f:
                    d = json.load(f)
                    sch_time = str(d.get("scheduled_time", ""))
                    self.config = GrabConfig(
                        sleep_time=float(d.get("sleep_time", 2.0)),
                        sleep_jitter=float(d.get("sleep_jitter", 0.5)),
                        max_failures=int(d.get("max_failures", 5)),
                        phase=str(d.get("phase", "free")),
                        major_id=str(d.get("major_id", "")),
                        scheduled_time=sch_time,
                        ignore_seats_limit=bool(d.get("ignore_seats_limit", False)),
                    )
                    if sch_time:
                        self.scheduled_epoch = self.parse_scheduled_epoch(sch_time)
        except Exception as e:
            logger.warning(f"加载抢课配置失败: {e}")

    def save_config(self, new_cfg: Optional[GrabConfig] = None):
        if new_cfg:
            self.config = new_cfg
        try:
            write_json_atomic(self.config_file, asdict(self.config))
        except Exception as e:
            logger.error(f"保存抢课配置失败: {e}")

    def _load_tasks(self):
        try:
            if not os.path.exists(self.tasks_file):
                return
            with open(self.tasks_file, "r", encoding="utf-8") as f:
                raw_list = json.load(f)
            if not isinstance(raw_list, list):
                logger.warning("grab_tasks.json 顶层格式不是列表，已跳过加载")
                return
            loaded: List[GrabTask] = []
            for idx, item in enumerate(raw_list):
                try:
                    if not isinstance(item, dict):
                        continue
                    raw_course = item.get("course")
                    if not isinstance(raw_course, dict):
                        logger.warning(f"跳过缺少有效 course 对象的损坏任务记录 #{idx}")
                        continue
                    c_dict = raw_course
                    if not str(c_dict.get("course_id") or "").strip():
                        logger.warning(f"跳过缺少 course_id 的损坏任务记录 #{idx}")
                        continue
                    raw_dict = c_dict.get("raw") if isinstance(c_dict.get("raw"), dict) else {}
                    schedules_val = c_dict.get("schedules")
                    if not isinstance(schedules_val, list) or not schedules_val:
                        schedules_val = parse_course_schedules(raw_dict)
                    # 自动从 schedules / raw 补全历史任务缺失的校区或教学楼信息
                    fb_campus = (
                        c_dict.get("campus", "")
                        or raw_dict.get("xqm")
                        or raw_dict.get("kkxqm")
                        or raw_dict.get("xq")
                        or ""
                    )
                    fb_building = str(raw_dict.get("jxlm") or raw_dict.get("teachingBuildingName") or "").strip()
                    fb_room = str(c_dict.get("classroom", "") or raw_dict.get("jasm") or "").strip()
                    summ_campus, summ_classroom, _ = summarize_location_from_schedules(
                        schedules_val,
                        fallback_campus=fb_campus,
                        fallback_building=fb_building,
                        fallback_classroom=fb_room,
                    )
                    try:
                        credit_val = float(c_dict.get("credit") or 0.0)
                    except (ValueError, TypeError):
                        credit_val = 0.0
                    cat_val = str(c_dict.get("course_category") or "")
                    cat_code_val = str(c_dict.get("course_category_code") or raw_dict.get("kclbdm") or raw_dict.get("KCLBDM") or "").strip()
                    prop_val = str(c_dict.get("course_property") or "").strip() or resolve_course_property(raw_dict, course_category=cat_val)
                    course = CourseItem(
                        course_id=str(c_dict.get("course_id") or ""),
                        seq_no=str(c_dict.get("seq_no") or ""),
                        name=str(c_dict.get("name") or ""),
                        teacher=str(c_dict.get("teacher") or ""),
                        seats_free=_safe_int(c_dict.get("seats_free"), 0),
                        capacity=_safe_int(c_dict.get("capacity"), 0),
                        classroom=summ_classroom or fb_room,
                        plan_id=str(c_dict.get("plan_id") or ""),
                        schedule=str(c_dict.get("schedule") or "") or format_schedules_text(schedules_val),
                        credit=credit_val,
                        campus=summ_campus or _normalize_campus_name(fb_campus),
                        course_category=cat_val,
                        course_category_code=cat_code_val,
                        course_property=prop_val,
                        restriction=str(c_dict.get("restriction") or ""),
                        schedules=schedules_val,
                        raw=raw_dict,
                    )
                    st_str = str(item.get("status") or "WAITING")
                    # 如果退出前正在抢课，恢复为等待中
                    if st_str == "GRABBING":
                        st_str = "WAITING"
                    try:
                        status_enum = GrabStatus(st_str)
                    except ValueError:
                        status_enum = GrabStatus.WAITING
                    now_ts = time.time()
                    try:
                        created_at = float(item.get("created_at") if item.get("created_at") is not None else now_ts)
                    except (ValueError, TypeError):
                        created_at = now_ts
                    try:
                        updated_at = float(item.get("updated_at") if item.get("updated_at") is not None else now_ts)
                    except (ValueError, TypeError):
                        updated_at = now_ts
                    last_msg_val = str(item.get("last_message") or "")
                    auto_cancelled_val = bool(item.get("auto_cancelled", False))
                    if "group_completed" in item:
                        group_completed_val = bool(item.get("group_completed", False))
                    else:
                        group_completed_val = (
                            status_enum == GrabStatus.CANCELLED
                            and not auto_cancelled_val
                            and ("同备选组(" in last_msg_val or "同选课组(" in last_msg_val)
                        )
                    task = GrabTask(
                        course=course,
                        status=status_enum,
                        group_id=_safe_int(item.get("group_id"), 0),
                        attempts=_safe_int(item.get("attempts"), 0),
                        last_message=last_msg_val,
                        error_category=str(item.get("error_category") or ""),
                        auto_cancelled=auto_cancelled_val,
                        group_completed=group_completed_val,
                        manual_ungrouped=bool(item.get("manual_ungrouped", False)),
                        created_at=created_at,
                        updated_at=updated_at,
                    )
                    loaded.append(task)
                except Exception as item_err:
                    logger.warning(f"跳过损坏的历史抢课任务记录 #{idx}: {item_err}")
            self.tasks = loaded
        except Exception as e:
            logger.warning(f"加载抢课任务队列失败: {e}")

    def save_tasks(self):
        with self._lock:
            try:
                serialized = []
                for t in self.tasks:
                    serialized.append({
                        "course": asdict(t.course),
                        "status": t.status.value,
                        "group_id": t.group_id,
                        "attempts": t.attempts,
                        "last_message": t.last_message,
                        "error_category": t.error_category,
                        "auto_cancelled": t.auto_cancelled,
                        "group_completed": t.group_completed,
                        "manual_ungrouped": t.manual_ungrouped,
                        "created_at": t.created_at,
                        "updated_at": t.updated_at,
                    })
                write_json_atomic(self.tasks_file, serialized)
            except Exception as e:
                logger.error(f"持久化抢课队列异常: {e}")

    # ================== 选课底层 API 交互能力 ==================

    @staticmethod
    def encode_course_name(name_with_seq: str) -> str:
        """
        四川大学教务处 checkInputCodeAndSubmit 核心算法（LRU 缓存加速）:
        将 '课程名_课序号' 每个字符转化为 Unicode 十进制字符码并用英文逗号拼接
        """
        return _encode_course_name_cached(name_with_seq)

    @staticmethod
    def _extract_token_from_html(html: str) -> str:
        if not html:
            return ""
        idx = html.find('id="tokenValue"')
        if idx == -1:
            idx = html.find('name="tokenValue"')
        if idx == -1:
            idx = html.find("id='tokenValue'")
        if idx == -1:
            idx = html.find("name='tokenValue'")
        if idx != -1:
            val_m = _RE_TOKEN_VAL_32.search(html[max(0, idx - 20) : idx + 80])
            if val_m:
                return val_m.group(1)
            return html[idx + 23 : idx + 55].strip('"\'> ')
        return ""

    @staticmethod
    def _extract_fajhh_from_html(html: str) -> str:
        if not html:
            return ""
        for pat in _FAJHH_PATTERNS:
            m = pat.search(html)
            if m and m.group(1).strip():
                return m.group(1).strip()
        return ""

    @staticmethod
    def _extract_sj_from_html(html: str) -> str:
        if not html:
            return ""
        for pat in _SJ_PATTERNS:
            m = pat.search(html)
            if m and m.group(1).strip():
                return m.group(1).strip()
        return ""

    def _mark_session_warm(self, session: requests.Session) -> None:
        key = _session_warm_key(session)
        if len(self._select_page_warm_at) > 16:
            self._select_page_warm_at.clear()
        self._select_page_warm_at[key] = time.monotonic()

    def _is_session_warm(self, session: requests.Session, ttl_seconds: float = 60.0) -> bool:
        key = _session_warm_key(session)
        return (time.monotonic() - self._select_page_warm_at.get(key, 0.0)) <= ttl_seconds

    def _mark_phase_warm(self, session: requests.Session, phase: str) -> None:
        base_key = _session_warm_key(session)
        key = (base_key[0], base_key[1], str(phase or ""))
        if len(self._phase_index_warm_at) > 32:
            self._phase_index_warm_at.clear()
        self._phase_index_warm_at[key] = time.monotonic()

    def _is_phase_warm(self, session: requests.Session, phase: str, ttl_seconds: float = 60.0) -> bool:
        base_key = _session_warm_key(session)
        key = (base_key[0], base_key[1], str(phase or ""))
        return (time.monotonic() - self._phase_index_warm_at.get(key, 0.0)) <= ttl_seconds

    def extract_token_from_page(self, session: requests.Session, phase: str = "") -> str:
        """从选课主页（或指定阶段页）抓取 32 位动态 security tokenValue"""
        if phase and phase in PHASE_META:
            ctx = self.extract_select_context(session, phase=phase)
            if ctx.get("token"):
                return ctx["token"]
            raise RuntimeError("选课页面未找到动态 tokenValue 标识")
        try:
            resp = session.get(COURSE_SELECT_URL, headers=HTTP_HEADERS, timeout=(3.05, 12.0))
            self._mark_session_warm(session)
            html = resp.text
            fajhh = self._extract_fajhh_from_html(html)
            if fajhh and fajhh != self.config.major_id:
                self.config.major_id = fajhh
                self.save_config()
            token = self._extract_token_from_html(html)
            if token:
                return token
            raise RuntimeError("选课页面未找到动态 tokenValue 标识")
        except Exception as e:
            raise RuntimeError(f"提取选课页面安全 Token 失败: {e}")

    def extract_select_context(self, session: requests.Session, phase: str = "free") -> Dict[str, str]:
        """
        依次预热选课主页及当前选课阶段入口页，提取完整动态提交上下文：
        token / fajhh / sj / student_id / referer
        """
        meta = PHASE_META.get(phase, PHASE_META["free"])
        ctx: Dict[str, str] = {
            "token": "",
            "fajhh": self.config.major_id or "",
            "sj": "0_0",
            "student_id": "",
            "referer": meta.get("indexUrl") or COURSE_SELECT_URL,
        }

        urls_to_probe: List[Tuple[str, Dict[str, str]]] = [(COURSE_SELECT_URL, HTTP_HEADERS)]
        index_url = meta.get("indexUrl") or ""
        if index_url and index_url != COURSE_SELECT_URL:
            urls_to_probe.append((index_url, {**HTTP_HEADERS, "Referer": COURSE_SELECT_URL}))

        last_err: Optional[Exception] = None
        maybe_not_open = False
        for url, req_headers in urls_to_probe:
            try:
                resp = session.get(url, headers=req_headers, timeout=(3.05, 12.0))
                self._mark_session_warm(session)
                if resp.status_code != 200 or "login" in (resp.url or ""):
                    continue
                html = resp.text or ""
                if any(
                    kw in html
                    for kw in ("非选课时间", "不在选课时间", "未开放", "选课尚未开始", "选课已结束")
                ):
                    maybe_not_open = True
                tok = self._extract_token_from_html(html)
                if tok:
                    ctx["token"] = tok
                fajhh = self._extract_fajhh_from_html(html)
                if fajhh:
                    ctx["fajhh"] = fajhh
                sj_val = self._extract_sj_from_html(html)
                if sj_val:
                    ctx["sj"] = sj_val
                stu_m = _RE_STUDENT_ID_13.search(html)
                if stu_m:
                    ctx["student_id"] = stu_m.group(1)
            except Exception as e:
                last_err = e

        # 若仍缺 fajhh，补探一次 planCourse/index（部分账号方案号仅在培养方案选课页输出）
        if not ctx["fajhh"]:
            plan_index = PHASE_META["plan"]["indexUrl"]
            if plan_index not in [u for u, _ in urls_to_probe]:
                try:
                    resp = session.get(plan_index, headers={**HTTP_HEADERS, "Referer": COURSE_SELECT_URL}, timeout=10)
                    if resp.status_code == 200 and "login" not in (resp.url or ""):
                        fajhh = self._extract_fajhh_from_html(resp.text or "")
                        if fajhh:
                            ctx["fajhh"] = fajhh
                except Exception:
                    pass

        if ctx["fajhh"] and ctx["fajhh"] != self.config.major_id:
            self.config.major_id = ctx["fajhh"]
            self.save_config()

        if not ctx["token"]:
            if last_err is not None:
                raise RuntimeError(f"提取选课页面安全 Token 失败: {last_err}")
            hint = "（教务系统提示当前可能非选课开放期）" if maybe_not_open else ""
            raise RuntimeError(f"选课页面未找到动态 tokenValue 标识{hint}")

        return ctx

    def fetch_major_id(
        self,
        session: requests.Session,
        auto_save: bool = True,
        phase: str = "",
    ) -> Optional[str]:
        """从选课主页及各选课阶段入口页中探测并自动更新方案计划号 (fajhh)"""
        probe_urls: List[str] = [COURSE_SELECT_URL]
        if phase and phase in PHASE_META and PHASE_META[phase].get("indexUrl"):
            probe_urls.append(PHASE_META[phase]["indexUrl"])
        for ph in ("plan", "free", "depart", "school"):
            u = PHASE_META.get(ph, {}).get("indexUrl")
            if u and u not in probe_urls:
                probe_urls.append(u)

        for url in probe_urls:
            try:
                resp = session.get(url, headers=HTTP_HEADERS, timeout=(3.05, 12.0))
                self._mark_session_warm(session)
                if resp.status_code != 200 or "login" in (resp.url or ""):
                    continue
                fajhh = self._extract_fajhh_from_html(resp.text or "")
                if fajhh:
                    if auto_save:
                        self.config.major_id = fajhh
                        self.save_config()
                    return fajhh
            except Exception as e:
                logger.warning(f"自动抓取专业计划号异常({url}): {e}")
        return self.config.major_id or None

    def _cache_categories_from_html(
        self,
        session: requests.Session,
        phase: str,
        html: str,
    ) -> List[Dict[str, str]]:
        """解析选课页 HTML 中的 kclbdm 下拉选项并在非空时写入按会话+阶段隔离的 TTL 缓存"""
        options = parse_kclbdm_options_from_html(html)
        if not options:
            return []
        base_key = _session_warm_key(session)
        key = (base_key[0], base_key[1], str(phase or "free"))
        if len(self._category_cache) > 32:
            self._category_cache.clear()
        self._category_cache[key] = (time.monotonic(), [dict(opt) for opt in options])
        return options

    def get_course_categories(
        self,
        session: requests.Session,
        phase: str = "free",
        major_id: str = "",
        refresh: bool = False,
        ttl_seconds: float = 300.0,
    ) -> List[Dict[str, str]]:
        """
        动态从川大 URP 选课入口页提取指定选课阶段的官方课程类别 (kclbdm) 选项列表。
        失败时返回空列表而不抛异常，避免阻断选课页面正常使用。
        """
        target_phase = phase if phase in PHASE_META else "free"
        meta = PHASE_META[target_phase]
        base_key = _session_warm_key(session)
        cache_key = (base_key[0], base_key[1], target_phase)

        if not refresh:
            cached = self._category_cache.get(cache_key)
            if cached and (time.monotonic() - cached[0]) <= ttl_seconds:
                return [dict(opt) for opt in cached[1]]

        fajhh = major_id.strip() or self.config.major_id or ""
        if meta.get("needMajorId") and not fajhh:
            detected = self.fetch_major_id(session, auto_save=True, phase=target_phase)
            if detected:
                fajhh = detected

        main_html_options: List[Dict[str, str]] = []
        if not self._is_session_warm(session, 60.0):
            try:
                main_resp = session.get(COURSE_SELECT_URL, headers=HTTP_HEADERS, timeout=(3.05, 10.0))
                self._mark_session_warm(session)
                if getattr(main_resp, "status_code", 200) == 200 and "login" not in (getattr(main_resp, "url", "") or ""):
                    main_html_options = parse_kclbdm_options_from_html(getattr(main_resp, "text", "") or "")
            except Exception as e:
                logger.debug(f"预热选课主页读取类别失败: {e}")

        index_url = meta.get("indexUrl") or ""
        if index_url:
            try:
                idx_params = {"fajhh": fajhh} if (meta.get("needMajorId") and fajhh) else None
                idx_resp = session.get(
                    index_url,
                    params=idx_params,
                    headers={**HTTP_HEADERS, "Referer": COURSE_SELECT_URL},
                    timeout=(3.05, 12.0),
                )
                self._mark_phase_warm(session, target_phase)
                if getattr(idx_resp, "status_code", 200) == 200 and "login" not in (getattr(idx_resp, "url", "") or ""):
                    idx_html = getattr(idx_resp, "text", "") or ""
                    if not fajhh:
                        detected_fajhh = self._extract_fajhh_from_html(idx_html)
                        if detected_fajhh:
                            self.config.major_id = detected_fajhh
                            self.save_config()
                    opts = self._cache_categories_from_html(session, target_phase, idx_html)
                    if opts:
                        return [dict(opt) for opt in opts]
            except Exception as e:
                logger.debug(f"拉取选课阶段({target_phase})课程类别失败: {e}")

        if main_html_options:
            if len(self._category_cache) > 32:
                self._category_cache.clear()
            self._category_cache[cache_key] = (time.monotonic(), [dict(opt) for opt in main_html_options])
            return [dict(opt) for opt in main_html_options]
        return []

    def search_courses(
        self,
        session: requests.Session,
        keyword: str,
        phase: str = "free",
        major_id: str = "",
        force_course_id: bool = False,
        category_code: str = "",
    ) -> List[CourseItem]:
        """
        按关键词、课程类别代码 (kclbdm)、选课批次和专业号检索可用课程
        支持纯数字及含字母的课程号 (kch，如 888007010A43) 精准检索、课程名称 (kcm) 模糊搜索，
        以及在方案选课 / 系任选课 / 校任选课（或自由选课已选定课程类别时）留空关键词直接检索。
        """
        clean_kw = (keyword or "").strip()
        clean_cat_code = (category_code or "").strip()
        meta = PHASE_META.get(phase, PHASE_META["free"])
        if not clean_kw and not clean_cat_code and not meta.get("allowEmptySearch", False):
            return []

        fajhh = major_id.strip() or self.config.major_id or ""
        if meta["needMajorId"] and not fajhh:
            detected = self.fetch_major_id(session, auto_save=True, phase=phase)
            if detected:
                fajhh = detected
        compact_kw = clean_kw.replace(" ", "")
        is_course_code = bool(clean_kw) and (bool(force_course_id) or _looks_like_course_code(clean_kw))

        # 构造查询载荷
        payload = {
            "kkxsh": "",
            "kch": compact_kw if is_course_code else "",
            "kcm": "" if (not clean_kw or is_course_code) else clean_kw,
            "skjs": "",
            "kclbdm": clean_cat_code,
            "xq": "0",
            "jc": "0",
        }
        if meta["needMajorId"] and fajhh:
            payload["fajhh"] = fajhh

        # 确保已先进入选课主页就绪（60 秒内已访问过则跳过冗余整页 GET，抢课轮询 RTT 减半；键含 JSESSIONID 防重登失真）
        if not self._is_session_warm(session, 60.0):
            try:
                session.get(COURSE_SELECT_URL, headers=HTTP_HEADERS, timeout=(3.05, 10.0))
                self._mark_session_warm(session)
            except Exception:
                pass

        # 非 free 阶段额外预热对应阶段入口页以初始化服务端上下文，并顺手补全 fajhh 与课程类别缓存
        if phase != "free" and meta.get("indexUrl") and not self._is_phase_warm(session, phase, 60.0):
            try:
                idx_params = {"fajhh": fajhh} if fajhh else None
                idx_resp = session.get(
                    meta["indexUrl"],
                    params=idx_params,
                    headers={**HTTP_HEADERS, "Referer": COURSE_SELECT_URL},
                    timeout=(3.05, 10.0),
                )
                self._mark_phase_warm(session, phase)
                idx_html = getattr(idx_resp, "text", "") or ""
                if idx_html:
                    self._cache_categories_from_html(session, phase, idx_html)
                if not fajhh:
                    detected_fajhh = self._extract_fajhh_from_html(idx_html)
                    if detected_fajhh:
                        fajhh = detected_fajhh
                        payload["fajhh"] = fajhh
                        if detected_fajhh != self.config.major_id:
                            self.config.major_id = detected_fajhh
                            self.save_config()
            except Exception:
                pass

        req_headers = {**HTTP_HEADERS, "Referer": meta.get("indexUrl") or COURSE_SELECT_URL}
        try:
            resp = session.post(meta["url"], data=payload, headers=req_headers, timeout=(3.05, 15.0))
        except Exception as e:
            raise RuntimeError(f"请求课程列表网络异常: {e}")

        if resp.status_code != 200:
            if "login" in resp.url or resp.status_code in (302, 401):
                raise RuntimeError("教务系统会话已过期，请重新登录")
            raise RuntimeError(f"课程列表接口返回状态码 {resp.status_code}")

        raw_text = resp.text.strip()
        if not raw_text or "login" in raw_text[:300]:
            raise RuntimeError("获取课程列表失败，响应可能重定向至登录页")

        try:
            data = json.loads(raw_text)
        except Exception:
            raise RuntimeError("课程列表响应格式异常，非合法的 JSON 数据")

        def _extract_list(val: Any) -> List[Any]:
            if isinstance(val, str):
                stripped = val.strip()
                if not stripped:
                    return []
                try:
                    val = json.loads(stripped)
                except Exception:
                    return []
            return val if isinstance(val, list) else []

        list_key = meta["listKey"]
        raw_list: List[Any] = []
        if isinstance(data, dict):
            raw_list = _extract_list(data.get(list_key))
            if not raw_list:
                for fallback_key in ("rwfalist", "rwXirxkZlList", "rwXarxkZlList", "rwRxkZlList"):
                    if fallback_key == list_key:
                        continue
                    candidate = _extract_list(data.get(fallback_key))
                    if candidate:
                        raw_list = candidate
                        break
            if not raw_list:
                ignored_keys = {"yxkclist", "kchlist", "kylmap"}
                for k, v in data.items():
                    if str(k).strip().lower() in ignored_keys:
                        continue
                    candidate = _extract_list(v)
                    if candidate and isinstance(candidate[0], dict):
                        first = candidate[0]
                        if any(fk in first for fk in ("kch", "KCH", "kcm", "KCM", "courseNum")):
                            raw_list = candidate
                            break

        raw_items: List[CourseItem] = []
        for item in raw_list:
            if not isinstance(item, dict):
                continue
            c_obj = CourseItem.from_raw(item, phase=phase)
            if clean_cat_code and not c_obj.course_category_code:
                c_obj.course_category_code = clean_cat_code
            raw_items.append(c_obj)

        # 对相同 kc_id（课程号+课序号+计划号）的多条原始记录合并排课与信息并去重
        merged_map: Dict[str, CourseItem] = {}
        results: List[CourseItem] = []
        for c in raw_items:
            merge_key = c.kc_id if (c.course_id or c.seq_no) else ""
            if not merge_key:
                results.append(c)
                continue
            if merge_key not in merged_map:
                merged_map[merge_key] = c
                results.append(c)
            else:
                ex = merged_map[merge_key]
                combined_scheds = _dedup_schedules(list(ex.schedules) + list(c.schedules))
                ex.schedules = combined_scheds
                sched_txt = format_schedules_text(combined_scheds)
                if sched_txt:
                    ex.schedule = sched_txt
                elif c.schedule and c.schedule not in ex.schedule:
                    ex.schedule = f"{ex.schedule}；{c.schedule}" if ex.schedule else c.schedule
                if not ex.teacher and c.teacher:
                    ex.teacher = c.teacher
                if not ex.restriction and c.restriction:
                    ex.restriction = c.restriction
                if not ex.course_category and c.course_category:
                    ex.course_category = c.course_category
                if not ex.course_category_code and c.course_category_code:
                    ex.course_category_code = c.course_category_code
                if not ex.course_property and c.course_property:
                    ex.course_property = c.course_property
                summ_campus, summ_classroom, _ = summarize_location_from_schedules(
                    combined_scheds,
                    fallback_campus=ex.campus or c.campus,
                    fallback_classroom=ex.classroom or c.classroom,
                )
                if summ_campus:
                    ex.campus = summ_campus
                if summ_classroom:
                    ex.classroom = summ_classroom
                elif c.classroom and c.classroom not in ex.classroom:
                    ex.classroom = f"{ex.classroom} / {c.classroom}" if ex.classroom else c.classroom
                ex.seats_free = c.seats_free
                if c.capacity > ex.capacity:
                    ex.capacity = c.capacity
                if c.credit > ex.credit:
                    ex.credit = c.credit

        # 如果是按关键词模糊搜，且接口返回全量时做本地双重过滤
        if clean_kw and not is_course_code:
            kw_low = clean_kw.lower()
            results = [
                c for c in results
                if kw_low in c.name.lower() or kw_low in c.teacher.lower() or kw_low in c.course_id.lower()
            ]

        return results

    def _extract_student_id(self, session: requests.Session, urp_client: Any = None) -> str:
        """提取当前登录学生 13 位学号（用于构造 selectResult/query 的默认 redisKey）"""
        if urp_client is not None:
            uname = str(getattr(urp_client, "username", "") or "").strip()
            if uname:
                return uname
        try:
            resp = session.get(COURSE_SELECT_URL, headers=HTTP_HEADERS, timeout=(3.05, 10.0))
            self._mark_session_warm(session)
            m = _RE_STUDENT_ID_13.search(resp.text or "")
            if m:
                return m.group(1)
        except Exception:
            pass
        return ""

    @staticmethod
    def _clean_urp_result_text(raw_val: Any) -> str:
        """清洗教务处 selectResult/query 返回的 HTML/制表符文本"""
        if raw_val is None:
            return ""
        if isinstance(raw_val, list):
            parts = [CourseGrabberManager._clean_urp_result_text(x) for x in raw_val]
            return "；".join(p for p in parts if p)
        if isinstance(raw_val, dict):
            for k in ("msg", "message", "result", "errorMsg", "info"):
                if raw_val.get(k):
                    return CourseGrabberManager._clean_urp_result_text(raw_val[k])
            return json.dumps(raw_val, ensure_ascii=False)
        txt = str(raw_val)
        txt = _RE_HTML_TAGS.sub(" ", txt)
        txt = txt.replace("\t", " ")
        txt = _RE_MULTI_WS.sub(" ", txt).strip()
        return txt

    def _probe_waitingfor_redis_key(
        self,
        session: requests.Session,
        deal_type: str,
        referer: str = "",
    ) -> str:
        """只读轻量探测 /student/courseSelect/selectCourse/waitingfor 页面中的 redisKey（避免 POST 干扰队列）"""
        try:
            req_headers = {**HTTP_HEADERS, "Referer": referer or COURSE_SELECT_URL}
            resp = session.get(
                COURSE_WAITING_URL,
                params={"dealType": deal_type},
                headers=req_headers,
                timeout=8,
            )
            if resp.status_code != 200:
                return ""
            html = resp.text or ""
            if html.lstrip().startswith("{"):
                try:
                    j = json.loads(html)
                    rk = str(j.get("redisKey") or "").strip()
                    if rk:
                        return rk
                except Exception:
                    pass
            for pat in (_RE_REDIS_KEY_1, _RE_REDIS_KEY_2, _RE_REDIS_KEY_3):
                m = pat.search(html)
                if m and m.group(1).strip():
                    return m.group(1).strip()
        except Exception:
            pass
        return ""

    def _poll_select_result(
        self,
        session: requests.Session,
        redis_key: str,
        kc_num: int = 1,
        stop_event: Optional[threading.Event] = None,
    ) -> Optional[str]:
        """轮询 /student/courseSelect/selectResult/query 获取教务处真实异步选课结果文本"""
        clean_key = str(redis_key or "").strip()
        if not clean_key:
            return None

        delays = (0.4, 0.5, 0.6, 0.7, 0.8, 0.8, 1.0, 1.0)
        stop_ev = stop_event or self._active_stop_event
        for wait_sec in delays:
            if stop_ev.is_set() or (stop_event is None and self._stop_event.is_set()):
                return None
            if _interruptible_wait(stop_ev, wait_sec):
                return None
            if stop_event is None and self._stop_event.is_set():
                return None
            try:
                resp = session.post(
                    COURSE_RESULT_QUERY_URL,
                    data={"kcNum": str(kc_num), "redisKey": clean_key},
                    headers=HTTP_HEADERS,
                    timeout=10,
                )
                if resp.status_code != 200 or "login" in (resp.url or ""):
                    return None
                raw_text = (resp.text or "").strip()
                if not raw_text or "login" in raw_text[:200]:
                    return None
                data = json.loads(raw_text)
                if not isinstance(data, dict):
                    continue
                is_finish_raw = data.get("isFinish")
                if is_finish_raw is None:
                    is_finish_raw = data.get("isfinish")
                if is_finish_raw is None:
                    is_finish_raw = data.get("finish")
                is_finish = (
                    is_finish_raw is True
                    or str(is_finish_raw).strip().lower() in ("true", "1", "yes")
                )
                result_val = data.get("result")
                if result_val is None:
                    result_val = data.get("msg") or data.get("message")
                cleaned = self._clean_urp_result_text(result_val)
                if cleaned:
                    return cleaned
                if is_finish:
                    return ""
            except Exception as e:
                logger.debug(f"轮询选课异步结果异常: {e}")
                continue
        return None

    @staticmethod
    def classify_grab_message(message: str) -> Tuple[GrabOutcomeKind, str]:
        """
        将教务处返回的消息精确分类为：
        - SUCCESS: 选课/预选成功
        - FATAL_STOP: 不可重试硬性校验错误（时间冲突/院系专业限制/已选/规则限制）
        - SEATS_FULL: 课余量不足/人数已满（等待名额，不计入连续失败熔断）
        - RETRYABLE: 验证码/Token/网络排队等临时错误
        """
        msg = str(message or "").strip()
        if not msg:
            return GrabOutcomeKind.RETRYABLE, "NETWORK_OR_TIMEOUT"

        low = msg.lower()

        # 0. 账号级提交限制（最高优先级：触发整个抢课引擎全局急停，绝不误归为单课异常）
        if any(k in msg for k in ACCOUNT_SUBMIT_LIMITED_KEYWORDS):
            return GrabOutcomeKind.FATAL_STOP, "ACCOUNT_SUBMIT_LIMITED"

        # 1. 硬性不可重试校验错误（优先判冲突与限制）
        if (
            "时间冲突" in msg
            or "上课时间冲突" in msg
            or "实验课程的上课时间冲突" in msg
            or "节次冲突" in msg
            or ("冲突" in msg and any(k in msg for k in ("已选", "实验", "上课", "课程")))
        ):
            return GrabOutcomeKind.FATAL_STOP, "TIME_CONFLICT"

        if any(
            k in msg
            for k in (
                "选课限制", "允许院系", "允许专业", "院系专业", "非本专业", "非本院",
                "专业不符", "院系不符", "年级不符", "校区不符", "修读类型", "不允许修读",
                "无选课权限", "不在选课范围", "限制条件", "面向专业", "不能选修",
                "限选", "不可选", "不允许选",
                "不满足课程", "学生院系", "院系的要求", "专业的要求", "年级的要求",
                "修读类型的要求", "校区的要求", "性别的要求", "班级的要求",
            )
        ) or (
            ("不符合" in msg or "不满足" in msg)
            and any(k in msg for k in ("条件", "要求", "院系", "专业", "年级", "校区", "修读", "班级"))
        ):
            return GrabOutcomeKind.FATAL_STOP, "RESTRICTION_MISMATCH"

        if any(
            k in msg
            for k in (
                "已选过", "已经选", "不能重复选", "重复选", "已修读",
                "已通过", "已获得学分", "同类课程已选",
            )
        ):
            return GrabOutcomeKind.FATAL_STOP, "ALREADY_ENROLLED"

        if any(
            k in msg
            for k in (
                "学分上限", "超过最大", "门数已达", "先修课程", "前置课程",
                "未通过前置", "需先修", "不允许网上", "停开", "已取消开课", "不可跨校区",
                "选课已结束", "本轮选课已结束",
            )
        ) or ("超出" in msg and "学分" in msg) or ("门数" in msg and "上限" in msg):
            return GrabOutcomeKind.FATAL_STOP, "RULE_LIMIT"

        if any(k in msg for k in ("课程异常", "请联系管理员", "联系管理员")):
            return GrabOutcomeKind.FATAL_STOP, "COURSE_ABNORMAL"

        # 2. 课余量不足 / 人数已满（非硬性致命错误，继续蹲守捡漏）
        if any(
            k in msg
            for k in ("课余量不足", "人数已满", "名额已满", "没有课余量", "无课余量", "余量为0", "已达上限人数")
        ) or ("已满" in msg and "学分" not in msg and "门数" not in msg):
            return GrabOutcomeKind.SEATS_FULL, "SEATS_FULL"

        # 3. 明确成功
        negatives = ("未成功", "不成功", "失败", "对不起", "不能", "无法", "错误", "冲突", "不足", "已满", "不符合", "不满足")
        if any(k in msg for k in ("选课成功", "预选成功", "提交成功", "成功")) and not any(n in msg for n in negatives):
            return GrabOutcomeKind.SUCCESS, ""
        if "志愿" in msg and "成功" in msg and not any(n in msg for n in negatives):
            return GrabOutcomeKind.SUCCESS, ""

        # 4. 验证码 / Token / 非法请求
        if any(k in msg for k in ("验证码", "非法请求", "重复提交")) or "token" in low:
            return GrabOutcomeKind.RETRYABLE, "CAPTCHA_OR_TOKEN"

        return GrabOutcomeKind.RETRYABLE, "NETWORK_OR_TIMEOUT"

    @staticmethod
    def _parse_yxkclist_from_payload(data: Any) -> Optional[List[Dict[str, Any]]]:
        if not isinstance(data, dict):
            return None
        if "yxkclist" not in data:
            return None
        raw_selected = data.get("yxkclist")
        if isinstance(raw_selected, str):
            raw_selected = raw_selected.strip()
            if not raw_selected:
                return []
            try:
                parsed = json.loads(raw_selected)
                return parsed if isinstance(parsed, list) else []
            except Exception:
                return None
        if isinstance(raw_selected, list):
            return raw_selected
        return None

    @staticmethod
    def _resolve_selected_status(item: Dict[str, Any]) -> Tuple[str, str, bool]:
        """解析已选课程状态码、状态标签以及是否属于有效选中/预选状态"""
        code = str(item.get("selectCourseStatusCode") or "").strip()
        raw_name = str(
            item.get("selectCourseStatusName")
            or item.get("xkzt")
            or item.get("statusName")
            or ""
        ).strip()

        if code == "001":
            return code, raw_name or "已选中", True

        if raw_name:
            is_valid = (
                any(k in raw_name for k in ("选中", "预选", "待抽签", "抽签", "志愿", "已选"))
                and not any(bad in raw_name for bad in ("退选", "失败", "未中"))
            )
            return code, raw_name, is_valid

        if code in ("002", "003", "004"):
            return code, "预选中(待抽签)" if code == "002" else "处理中", True

        return code, "处理中", False

    def _verify_enrollment_detail(
        self,
        session: requests.Session,
        course: CourseItem,
        phase: str = "free",
    ) -> Tuple[bool, str]:
        """
        防误报二次校验：
        优先向当前选课批次接口（兜底 freeCourse）查询 yxkclist，
        支持正式选课 ('001') 与预选/抽签阶段 ('002'/'003'/'004' 或含预选/志愿状态名)。
        """
        candidate_phases: List[str] = []
        if phase and phase in PHASE_META:
            candidate_phases.append(phase)
        if "free" not in candidate_phases:
            candidate_phases.append("free")

        base_payload = {
            "kkxsh": "",
            "kch": "",
            "kcm": "",
            "skjs": "",
            "kclbdm": "",
            "xq": "0",
            "jc": "0",
        }

        for ph in candidate_phases:
            meta = PHASE_META.get(ph, PHASE_META["free"])
            payload = dict(base_payload)
            if meta.get("needMajorId") and self.config.major_id:
                payload["fajhh"] = self.config.major_id
            try:
                resp = session.post(meta["url"], data=payload, headers=HTTP_HEADERS, timeout=10)
                if resp.status_code != 200:
                    continue
                data = json.loads(resp.text)
                selected_list = self._parse_yxkclist_from_payload(data)
                if selected_list is None:
                    continue
                for item in selected_list:
                    if not isinstance(item, dict):
                        continue
                    id_obj = item.get("id", {})
                    if isinstance(id_obj, dict):
                        c_num = str(id_obj.get("coureNumber") or item.get("coureNumber") or "").strip()
                        c_seq = str(id_obj.get("coureSequenceNumber") or item.get("coureSequenceNumber") or "").strip()
                    else:
                        c_num = str(item.get("coureNumber") or "").strip()
                        c_seq = str(item.get("coureSequenceNumber") or "").strip()

                    if c_num == course.course_id and c_seq == course.seq_no:
                        status_code, status_name, is_valid = self._resolve_selected_status(item)
                        if is_valid:
                            return True, f"抢课成功！教务处已确认状态：{status_name} ({status_code or '已登记'})"
            except Exception as e:
                logger.warning(f"二次校验已选课程异常({ph}): {e}")
        return False, ""

    def verify_enrollment(self, session: requests.Session, course: CourseItem, phase: str = "free") -> bool:
        """向后兼容的布尔版二次校验"""
        ok, _ = self._verify_enrollment_detail(session, course, phase=phase)
        return ok

    def get_selected_courses_snapshot(
        self,
        session: requests.Session,
        phase: str = "",
        major_id: str = "",
        source: str = "auto",
        fallback_schedule_fn: Any = None,
    ) -> Dict[str, Any]:
        """
        获取当前已选/预选课程快照（含结构化排课 schedules 与数据源元数据）。
        source 支持:
        - 'auto': 优先实时选课结果 yxkclist，若不可用且提供 fallback_schedule_fn 则自动回退学期课表
        - 'selection': 仅查询选课系统实时 yxkclist
        - 'schedule': 直接查询学期个人课表
        """
        src_mode = (source or "auto").strip().lower()
        target_phase = phase.strip() if (phase and phase in PHASE_META) else self.config.phase
        if target_phase not in PHASE_META:
            target_phase = "free"

        def _build_from_semester_schedule() -> Optional[Dict[str, Any]]:
            if fallback_schedule_fn is None:
                return None
            try:
                sch_data = fallback_schedule_fn()
            except Exception as e:
                logger.warning(f"回退拉取当前学期课表失败: {e}")
                return None
            raw_courses = (sch_data or {}).get("courses") or []
            norm_courses: List[Dict[str, Any]] = []
            total_credits = 0.0
            for c in raw_courses:
                if not isinstance(c, dict):
                    continue
                c_num = str(c.get("courseNumber") or c.get("coureNumber") or "").strip()
                c_seq = str(c.get("unitNumber") or c.get("coureSequenceNumber") or "").strip()
                c_name = str(c.get("name") or c.get("courseName") or "").strip()
                if not c_name:
                    continue
                try:
                    credit = float(c.get("credit") or 0.0)
                except (ValueError, TypeError):
                    credit = 0.0
                total_credits += credit
                scheds = _dedup_schedules(c.get("schedules") or [])
                sched_text = format_schedules_text(scheds)
                c_campus, _, c_location = summarize_location_from_schedules(
                    scheds,
                    fallback_campus=c.get("campus") or "",
                    fallback_classroom=c.get("classroom") or "",
                )
                norm_courses.append({
                    "kcId": f"{c_num}_{c_seq}" if c_num else c_name,
                    "courseId": c_num,
                    "seqNo": c_seq,
                    "displayId": f"{c_num}_{c_seq}" if (c_num and c_seq) else (c_num or c_name),
                    "name": c_name,
                    "teacher": str(c.get("teacher") or "").rstrip("*").strip(),
                    "credit": credit,
                    "property": str(c.get("property") or "").strip(),
                    "status": "001",
                    "statusName": "当前学期课表",
                    "campus": c_campus,
                    "location": c_location,
                    "schedules": scheds,
                    "scheduleText": sched_text,
                    "raw": c,
                })
            sem_name = str((sch_data or {}).get("semesterName") or "").strip()
            label = f"当前学期课表{f' · {sem_name}' if sem_name else ''}（当前未拉取到实时选课结果，已自动回退）"
            return {
                "success": True,
                "source": "semester_schedule",
                "sourceLabel": label,
                "phase": target_phase,
                "count": len(norm_courses),
                "totalCredits": round(total_credits, 1),
                "courses": norm_courses,
            }

        if src_mode == "schedule":
            sch_snap = _build_from_semester_schedule()
            if sch_snap is not None:
                sch_snap["sourceLabel"] = sch_snap["sourceLabel"].replace("（当前未拉取到实时选课结果，已自动回退）", "")
                return sch_snap
            return {
                "success": True,
                "source": "semester_schedule",
                "sourceLabel": "当前学期课表",
                "phase": target_phase,
                "count": 0,
                "totalCredits": 0.0,
                "courses": [],
            }

        # 确保选课页面预热（60秒窗口，键含 JSESSIONID 防重登失真）
        if not self._is_session_warm(session, 60.0):
            try:
                session.get(COURSE_SELECT_URL, headers=HTTP_HEADERS, timeout=(3.05, 10.0))
                self._mark_session_warm(session)
            except Exception:
                pass

        fajhh = major_id.strip() or self.config.major_id or ""
        phases_to_try = [target_phase] + [p for p in ("free", "plan", "depart", "school") if p != target_phase]
        base_payload = {
            "kkxsh": "",
            "kch": "",
            "kcm": "",
            "skjs": "",
            "kclbdm": "",
            "xq": "0",
            "jc": "0",
        }

        matched_phase = target_phase
        selected_list_found: Optional[List[Dict[str, Any]]] = None

        for ph in phases_to_try:
            meta = PHASE_META.get(ph, PHASE_META["free"])
            if meta.get("needMajorId") and not fajhh:
                detected = self.fetch_major_id(session, auto_save=True)
                if detected:
                    fajhh = detected
            payload = dict(base_payload)
            if meta.get("needMajorId") and fajhh:
                payload["fajhh"] = fajhh

            try:
                resp = session.post(meta["url"], data=payload, headers=HTTP_HEADERS, timeout=12)
                if resp.status_code != 200:
                    continue
                raw_text = (resp.text or "").strip()
                if not raw_text or "login" in raw_text[:300]:
                    continue
                data = json.loads(raw_text)
                parsed_list = self._parse_yxkclist_from_payload(data)
                if parsed_list is None:
                    continue
                if selected_list_found is None:
                    selected_list_found = parsed_list
                    matched_phase = ph
                if len(parsed_list) > 0:
                    selected_list_found = parsed_list
                    matched_phase = ph
                    break
            except Exception as e:
                logger.debug(f"查询批次 {ph} 选课结果失败: {e}")
                continue

        if selected_list_found is None:
            if src_mode == "auto":
                fallback = _build_from_semester_schedule()
                if fallback is not None:
                    return fallback
            return {
                "success": True,
                "source": "selection",
                "sourceLabel": "实时选课结果（暂无响应或当前非选课开放期）",
                "phase": target_phase,
                "count": 0,
                "totalCredits": 0.0,
                "courses": [],
            }

        # 如果实时选课结果为空且是 auto 模式，仍保留实时选课结果（若需要对比课表用户可切到“当前学期课表”）
        merged_courses: Dict[str, Dict[str, Any]] = {}
        ordered_courses: List[Dict[str, Any]] = []

        for item in selected_list_found:
            if not isinstance(item, dict):
                continue
            id_obj = item.get("id", {})
            if isinstance(id_obj, dict):
                c_num = str(id_obj.get("coureNumber") or item.get("coureNumber") or "").strip()
                c_seq = str(id_obj.get("coureSequenceNumber") or item.get("coureSequenceNumber") or "").strip()
                plan_id = str(id_obj.get("executiveEducationPlanNumber") or item.get("zxjxjhh") or "").strip()
            else:
                c_num = str(item.get("coureNumber") or "").strip()
                c_seq = str(item.get("coureSequenceNumber") or "").strip()
                plan_id = str(item.get("zxjxjhh") or "").strip()

            c_name = str(item.get("courseName") or item.get("kcm") or "").strip()
            if not c_name and not c_num:
                continue

            status_code, status_name, _ = self._resolve_selected_status(item)
            try:
                credit = float(item.get("unit") or item.get("xf") or 0.0)
            except (ValueError, TypeError):
                credit = 0.0

            scheds = parse_course_schedules(item)
            merge_key = f"{c_num}_{c_seq}" if (c_num or c_seq) else c_name
            if merge_key in merged_courses:
                ex = merged_courses[merge_key]
                ex["schedules"] = _dedup_schedules(list(ex["schedules"]) + list(scheds))
                ex["scheduleText"] = format_schedules_text(ex["schedules"])
                ex_campus, _, ex_location = summarize_location_from_schedules(
                    ex["schedules"],
                    fallback_campus=ex.get("campus") or "",
                )
                ex["campus"] = ex_campus
                ex["location"] = ex_location
                continue

            c_campus, _, c_location = summarize_location_from_schedules(
                scheds,
                fallback_campus=str(
                    item.get("xqm")
                    or item.get("kkxqm")
                    or item.get("campusName")
                    or item.get("xq")
                    or ""
                ),
                fallback_building=str(item.get("jxlm") or item.get("teachingBuildingName") or "").strip(),
                fallback_classroom=str(item.get("jasm") or item.get("classroomName") or "").strip(),
            )
            kc_id = f"{c_num}_{c_seq}_{plan_id}" if (c_num and plan_id) else merge_key
            record = {
                "kcId": kc_id,
                "courseId": c_num,
                "seqNo": c_seq,
                "displayId": f"{c_num}_{c_seq}" if (c_num and c_seq) else (c_num or c_name),
                "name": c_name,
                "teacher": str(item.get("attendClassTeacher") or item.get("skjs") or "").rstrip("*").strip(),
                "credit": credit,
                "property": str(item.get("coursePropertiesName") or item.get("kclbmc") or "").strip(),
                "status": status_code,
                "statusName": status_name,
                "campus": c_campus,
                "location": c_location,
                "schedules": scheds,
                "scheduleText": format_schedules_text(scheds),
                "raw": item,
            }
            merged_courses[merge_key] = record
            ordered_courses.append(record)

        total_credits = sum(float(c.get("credit") or 0.0) for c in ordered_courses)
        phase_name = PHASE_META.get(matched_phase, {}).get("name", matched_phase)
        return {
            "success": True,
            "source": "selection",
            "sourceLabel": f"实时选课结果 · {phase_name}",
            "phase": matched_phase,
            "count": len(ordered_courses),
            "totalCredits": round(total_credits, 1),
            "courses": ordered_courses,
        }

    def get_selected_courses(self, session: requests.Session) -> List[Dict[str, Any]]:
        """获取当前已成功选修/预选的全部课程列表（向后兼容旧签名）"""
        try:
            snap = self.get_selected_courses_snapshot(session, source="selection")
            return snap.get("courses", [])
        except Exception as e:
            logger.error(f"获取已选课程列表异常: {e}")
            return []

    def attempt_single_grab(
        self,
        session: requests.Session,
        course: CourseItem,
        token: str,
        phase: str = "free",
        student_id: str = "",
        sj: str = "",
        referer: str = "",
        stop_event: Optional[threading.Event] = None,
    ) -> GrabAttemptResult:
        """
        执行单次选课提交与真实结果追踪：
        1. 获取验证码图片并识别
        2. 自动补全 fajhh / sj / Unicode 尾逗号 kcms 编码并提交 checkInputCodeAndSubmit
        3. 若进入队列 ('ok')，优先按 resp_redis_key / student_id+dealType（或只读 GET waitingfor）轮询 selectResult/query
        4. 对结果进行精确分类（SUCCESS / FATAL_STOP / SEATS_FULL / RETRYABLE）
        """
        meta = PHASE_META.get(phase, PHASE_META["free"])
        deal_type = meta["dealType"]
        req_referer = referer or meta.get("indexUrl") or COURSE_SELECT_URL
        req_headers = {**HTTP_HEADERS, "Referer": req_referer}

        # 1. 获取选课验证码图片并识别（校验 HTTP 状态码与图片字节头，防 502 HTML 喂给 OCR）
        try:
            ts = int(time.time() * 1000)
            captcha_resp = session.get(f"{YZM_PIC_URL}?_={ts}", headers=req_headers, timeout=(3.05, 10.0))
            if getattr(captcha_resp, "status_code", 200) != 200:
                return GrabAttemptResult(
                    ok=False,
                    message=f"拉取选课验证码失败 (HTTP {captcha_resp.status_code})",
                    outcome=GrabOutcomeKind.RETRYABLE,
                    error_category="CAPTCHA_OR_TOKEN",
                )
            cap_bytes = captcha_resp.content or b""
            # 兼容离线单测的假字节 b"fakeimg"：若内容以 '<' 或 '{' 开头且含 html/error 视为网关报错页
            if not cap_bytes or (
                not _is_valid_image_bytes(cap_bytes)
                and (cap_bytes.lstrip().startswith((b"<", b"{")) and len(cap_bytes) >= 16)
            ):
                return GrabAttemptResult(
                    ok=False,
                    message="选课验证码响应异常（可能返回了维护页或登录页）",
                    outcome=GrabOutcomeKind.RETRYABLE,
                    error_category="CAPTCHA_OR_TOKEN",
                )
            if self.ocr is None:
                return GrabAttemptResult(
                    ok=False,
                    message="系统未安装或无法初始化 ddddocr OCR 识别引擎",
                    outcome=GrabOutcomeKind.RETRYABLE,
                    error_category="CAPTCHA_OR_TOKEN",
                )

            raw_code = self.ocr.classification(cap_bytes)
            clean_code = re.sub(r"[^a-zA-Z0-9]", "", raw_code)
            input_code = clean_code[-4:] if len(clean_code) >= 4 else clean_code
        except Exception as e:
            return GrabAttemptResult(
                ok=False,
                message=f"拉取或识别验证码异常: {e}",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="CAPTCHA_OR_TOKEN",
            )

        if not input_code:
            return GrabAttemptResult(
                ok=False,
                message="验证码识别为空，准备重试",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="CAPTCHA_OR_TOKEN",
            )

        # 2. 自动补全方案计划号 fajhh 与转换参数
        encoded_name = self.encode_course_name(f"{course.name}_{course.seq_no}")
        fajhh = (self.config.major_id or "").strip()
        if not fajhh:
            fajhh = (self.fetch_major_id(session, auto_save=True, phase=phase) or "").strip()
        sj_val = (sj or "").strip() or "0_0"

        post_data = {
            "dealType": deal_type,
            "kcIds": course.kc_id,
            "kcms": encoded_name,
            "fajhh": fajhh,
            "sj": sj_val,
            "kkxsh": "",
            "kclbdm": "",
            "kclbdm2": "",
            "inputCode": input_code,
            "tokenValue": token,
        }

        self.add_log(
            "DEBUG",
            f"提交选课参数: phase={phase}, dealType={deal_type}, kcIds={course.kc_id}, fajhh={fajhh or '<empty>'}, sj={sj_val}",
        )

        # 2.5 验证码识别成功后加入拟人短停顿（0.65s ~ 1.15s），避免本地秒级 OCR 触发教务提交风控
        stop_ev = stop_event or self._active_stop_event
        if stop_ev.is_set():
            return GrabAttemptResult(
                ok=False,
                message="提交前收到停止信号，已中止本次选课提交",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="NETWORK_OR_TIMEOUT",
            )
        delay_lo, delay_hi = self.CAPTCHA_SUBMIT_DELAY_RANGE
        if delay_hi > 0 and not _is_sleep_mocked():
            low_s = max(0.0, float(delay_lo))
            high_s = max(low_s, float(delay_hi))
            human_delay = random.uniform(low_s, high_s)
            if human_delay > 0 and _interruptible_wait(stop_ev, human_delay):
                return GrabAttemptResult(
                    ok=False,
                    message="提交前收到停止信号，已中止本次选课提交",
                    outcome=GrabOutcomeKind.RETRYABLE,
                    error_category="NETWORK_OR_TIMEOUT",
                )

        # 3. 提交选课请求
        try:
            submit_resp = session.post(COURSE_SUBMIT_URL, data=post_data, headers=req_headers, timeout=12)
            resp_text = (submit_resp.text or "").strip()
        except Exception as e:
            return GrabAttemptResult(
                ok=False,
                message=f"选课提交网络异常: {e}",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="NETWORK_OR_TIMEOUT",
            )

        # 4. 解析提交接口响应（兼容 JSON 与纯文本）
        new_token = ""
        resp_redis_key = ""
        parsed_result_str = resp_text
        accepted_into_queue = False

        if resp_text.startswith("{"):
            try:
                jdata = json.loads(resp_text)
                if isinstance(jdata, dict):
                    new_token = str(jdata.get("token") or jdata.get("tokenValue") or "").strip()
                    resp_redis_key = str(jdata.get("redisKey") or "").strip()
                    val = jdata.get("result")
                    if val is None:
                        val = jdata.get("msg") or jdata.get("message") or ""
                    parsed_result_str = self._clean_urp_result_text(val)
                    if str(val).strip().lower() == "ok":
                        accepted_into_queue = True
            except Exception:
                pass

        if not accepted_into_queue:
            if "ok" in resp_text.lower() and not any(bad in resp_text for bad in ("错误", "失败", "对不起", "冲突")):
                accepted_into_queue = True

        def _attach_fajhh_hint(msg_text: str, err_cat_val: str) -> str:
            if err_cat_val == "ACCOUNT_SUBMIT_LIMITED":
                return msg_text
            if err_cat_val == "COURSE_ABNORMAL" and not fajhh:
                return f"{msg_text}（提示：当前方案计划号 fajhh 为空，请点击「频率与策略参数」自动探测或确认选课批次）"
            return msg_text

        # 5. 若进入异步队列，查询 selectResult/query 获取教务处真实结果
        if accepted_into_queue:
            redis_key = resp_redis_key
            if not redis_key and student_id:
                redis_key = f"{student_id}{deal_type}"
            if not redis_key:
                redis_key = self._probe_waitingfor_redis_key(session, deal_type, referer=req_referer)

            result_text = (
                self._poll_select_result(session, redis_key, kc_num=1, stop_event=stop_event)
                if redis_key
                else None
            )

            if result_text:
                outcome, err_cat = self.classify_grab_message(result_text)
                if outcome == GrabOutcomeKind.SUCCESS:
                    return GrabAttemptResult(
                        ok=True,
                        message=f"选课成功！教务处返回：{result_text}",
                        outcome=GrabOutcomeKind.SUCCESS,
                        raw_result=result_text,
                        new_token=new_token,
                    )
                if outcome == GrabOutcomeKind.FATAL_STOP:
                    final_msg = _attach_fajhh_hint(result_text, err_cat)
                    if err_cat == "ALREADY_ENROLLED":
                        enrolled, status_desc = self._verify_enrollment_detail(session, course, phase=phase)
                        if enrolled and status_desc:
                            final_msg = f"{result_text}（核查：{status_desc}）"
                    return GrabAttemptResult(
                        ok=False,
                        message=final_msg,
                        outcome=GrabOutcomeKind.FATAL_STOP,
                        error_category=err_cat,
                        raw_result=result_text,
                        new_token=new_token,
                    )
                if outcome == GrabOutcomeKind.SEATS_FULL:
                    return GrabAttemptResult(
                        ok=False,
                        message=result_text,
                        outcome=GrabOutcomeKind.SEATS_FULL,
                        error_category="SEATS_FULL",
                        raw_result=result_text,
                        new_token=new_token,
                    )
                return GrabAttemptResult(
                    ok=False,
                    message=result_text,
                    outcome=GrabOutcomeKind.RETRYABLE,
                    error_category=err_cat,
                    raw_result=result_text,
                    new_token=new_token,
                )

            # 未拿到异步结果文本时，回退等待后核查已选列表（不再硬拼接 restriction 误导）
            if not redis_key:
                _interruptible_wait(stop_event or self._active_stop_event, 1.0)
            verified, status_msg = self._verify_enrollment_detail(session, course, phase=phase)
            if verified:
                return GrabAttemptResult(
                    ok=True,
                    message=status_msg,
                    outcome=GrabOutcomeKind.SUCCESS,
                    new_token=new_token,
                )
            return GrabAttemptResult(
                ok=False,
                message="提交队列已被接受，但未在已选列表检测到该课程且教务处未返回具体错误原因",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="NETWORK_OR_TIMEOUT",
                new_token=new_token,
            )

        # 6. 提交接口直接返回同步提示（如账号限流、验证码错误、Token 失效或直接拒绝）
        direct_msg = parsed_result_str or resp_text
        outcome, err_cat = self.classify_grab_message(direct_msg)
        if err_cat == "ACCOUNT_SUBMIT_LIMITED":
            return GrabAttemptResult(
                ok=False,
                message=direct_msg[:180],
                outcome=GrabOutcomeKind.FATAL_STOP,
                error_category="ACCOUNT_SUBMIT_LIMITED",
                raw_result=direct_msg,
                new_token=new_token,
            )

        if "错误" in direct_msg and "验证码" not in direct_msg and "冲突" not in direct_msg and "限制" not in direct_msg:
            return GrabAttemptResult(
                ok=False,
                message=f"教务处返回错误提示 (可能验证码未匹配: {input_code}): {direct_msg[:100]}",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="CAPTCHA_OR_TOKEN",
                raw_result=direct_msg,
                new_token=new_token,
            )

        if outcome == GrabOutcomeKind.SUCCESS:
            verified, status_msg = self._verify_enrollment_detail(session, course, phase=phase)
            if verified:
                return GrabAttemptResult(
                    ok=True,
                    message=status_msg,
                    outcome=GrabOutcomeKind.SUCCESS,
                    raw_result=direct_msg,
                    new_token=new_token,
                )
            return GrabAttemptResult(
                ok=False,
                message=f"提交返回 {direct_msg[:80]}，但未在已选列表确认状态",
                outcome=GrabOutcomeKind.RETRYABLE,
                error_category="NETWORK_OR_TIMEOUT",
                raw_result=direct_msg,
                new_token=new_token,
            )

        return GrabAttemptResult(
            ok=False,
            message=_attach_fajhh_hint(direct_msg[:180], err_cat) if direct_msg else f"提交返回异常 ({input_code})",
            outcome=outcome,
            error_category=err_cat,
            raw_result=direct_msg,
            new_token=new_token,
        )

    # ================== 抢课任务与队列管理 ==================

    def get_task(self, kc_id: str) -> Optional[GrabTask]:
        with self._lock:
            for t in self.tasks:
                if t.kc_id == kc_id:
                    return t
        return None

    def _next_available_group_id_locked(self) -> int:
        """分配当前队列中未被占用的最小正整数选课组编号（1, 2, 3...）"""
        used = {t.group_id for t in self.tasks if t.group_id and t.group_id > 0}
        candidate = 1
        while candidate in used:
            candidate += 1
        return candidate

    def _get_group_winner_locked(self, group_id: int) -> Optional[GrabTask]:
        """返回指定选课组内已抢中 (SUCCESS) 的课程任务；未结束则返回 None"""
        if not group_id or group_id <= 0:
            return None
        for t in self.tasks:
            if t.group_id == group_id and t.status == GrabStatus.SUCCESS:
                return t
        return None

    def _is_group_completed_locked(self, group_id: int) -> bool:
        return self._get_group_winner_locked(group_id) is not None

    def _apply_auto_group_locked(
        self,
        course: CourseItem,
        exclude_task: Optional[GrabTask] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        """
        对未显式指定组别的新增/重激活任务执行同课程号自动归组：
        - 若同课程号已有 SUCCESS 任务，保持独立并返回提醒；
        - 若存在未抢中、未手动拆出且位于未结束组内的同课程号同伴，并入最早出现的组（同时收拢同课号独立同伴）；
        - 若存在未抢中、未手动拆出且当前的独立同伴，分配最小可用正整数新建一组并打包；
        - 否则保持独立 (0)。
        """
        meta: Dict[str, Any] = {
            "autoGrouped": False,
            "groupId": 0,
            "groupedPeerCount": 0,
            "alreadySucceededSameCourse": False,
            "notice": "",
        }
        cid = (course.course_id or "").strip()
        if not cid:
            return 0, meta

        same_course_peers = [
            t for t in self.tasks
            if t is not exclude_task
            and (t.course.course_id or "").strip() == cid
            and (t.course.seq_no or "").strip() != (course.seq_no or "").strip()
        ]
        if not same_course_peers:
            return 0, meta

        succeeded_peers = [t for t in same_course_peers if t.status == GrabStatus.SUCCESS]
        if succeeded_peers:
            winner = succeeded_peers[0]
            meta["alreadySucceededSameCourse"] = True
            meta["notice"] = (
                f"同课程号《{winner.course.name}》({winner.course.display_id}) 已抢中，本次新加课程已保持独立加入"
            )
            return 0, meta

        eligible_peers = [
            t for t in same_course_peers
            if t.status != GrabStatus.SUCCESS and not t.manual_ungrouped
        ]
        grouped_peers = [
            t for t in eligible_peers
            if t.group_id > 0 and not self._is_group_completed_locked(t.group_id)
        ]
        ungrouped_peers = [t for t in eligible_peers if t.group_id == 0]

        now_ts = time.time()
        if grouped_peers:
            target_gid = grouped_peers[0].group_id
            for peer in ungrouped_peers:
                peer.group_id = target_gid
                peer.updated_at = now_ts
            meta["autoGrouped"] = True
            meta["groupId"] = target_gid
            meta["groupedPeerCount"] = len(grouped_peers) + len(ungrouped_peers)
            meta["notice"] = f"检测到同课程号 ({cid}) 备选课，已自动并入选课组 {target_gid}"
            return target_gid, meta

        if ungrouped_peers:
            target_gid = self._next_available_group_id_locked()
            for peer in ungrouped_peers:
                peer.group_id = target_gid
                peer.updated_at = now_ts
            meta["autoGrouped"] = True
            meta["groupId"] = target_gid
            meta["groupedPeerCount"] = len(ungrouped_peers)
            meta["notice"] = f"检测到同课程号 ({cid}) 多门课序号，已自动归入选课组 {target_gid}（多选一）"
            return target_gid, meta

        return 0, meta

    def add_task_with_meta(
        self,
        course: CourseItem,
        group_id: Optional[int] = None,
    ) -> Tuple[GrabTask, Dict[str, Any]]:
        """
        添加或更新抢课任务，返回 (task, meta)。
        group_id 为 None 时自动触发同课程号归组；显式传 0 表示强制独立；显式传 >0 表示指定组。
        """
        with self._lock:
            meta: Dict[str, Any] = {
                "autoGrouped": False,
                "groupId": 0,
                "groupedPeerCount": 0,
                "alreadySucceededSameCourse": False,
                "notice": "",
            }
            if group_id is not None:
                group_id = int(group_id)
                if group_id < 0:
                    raise ValueError("选课组编号不能为负数")

            existing: Optional[GrabTask] = None
            for t in self.tasks:
                if t.kc_id == course.kc_id:
                    existing = t
                    break

            if group_id is not None and group_id > 0 and self._is_group_completed_locked(group_id):
                if existing is None or existing.status != GrabStatus.SUCCESS or existing.group_id != group_id:
                    raise ValueError(f"选课组 {group_id} 已有课程抢中并已结束，无法再加入新课程")

            if existing is not None:
                if existing.status == GrabStatus.SUCCESS:
                    meta["groupId"] = existing.group_id
                    meta["notice"] = f"《{existing.course.name}》已抢中，无需重复添加"
                    return existing, meta

                if group_id is None and existing.group_id > 0 and self._is_group_completed_locked(existing.group_id):
                    raise ValueError(
                        f"选课组 {existing.group_id} 已有课程抢中并已结束，如需继续抢本课，请先将其移出该选课组"
                    )

                existing.course = course
                existing.status = GrabStatus.WAITING
                existing.error_category = ""
                existing.auto_cancelled = False
                existing.group_completed = False
                existing.last_message = ""
                existing.updated_at = time.time()
                self._consecutive_failures.pop(existing.kc_id, None)

                if group_id is not None:
                    existing.group_id = group_id
                    existing.manual_ungrouped = (group_id == 0)
                    meta["groupId"] = group_id
                elif existing.group_id == 0 and not existing.manual_ungrouped:
                    assigned_gid, auto_meta = self._apply_auto_group_locked(course, exclude_task=existing)
                    existing.group_id = assigned_gid
                    meta = auto_meta
                else:
                    meta["groupId"] = existing.group_id

                self.save_tasks()
                if meta["autoGrouped"]:
                    self.add_log("INFO", f"已更新任务: {course.name} ({course.display_id}) · {meta['notice']}")
                elif meta["alreadySucceededSameCourse"]:
                    self.add_log("WARNING", f"已更新任务: {course.name} ({course.display_id}) · {meta['notice']}")
                else:
                    self.add_log("INFO", f"已更新任务: {course.name} ({course.display_id}) 选课组={existing.group_id or '独立'}")
                return existing, meta

            if group_id is not None:
                assigned_gid = group_id
                manual_ungrouped = (assigned_gid == 0)
                meta["groupId"] = assigned_gid
            else:
                assigned_gid, meta = self._apply_auto_group_locked(course)
                manual_ungrouped = False

            new_task = GrabTask(
                course=course,
                status=GrabStatus.WAITING,
                group_id=assigned_gid,
                manual_ungrouped=manual_ungrouped,
            )
            self.tasks.append(new_task)
            self.save_tasks()
            if meta["autoGrouped"]:
                self.add_log("INFO", f"新增抢课目标: {course.name} ({course.display_id}) · {meta['notice']}")
            elif meta["alreadySucceededSameCourse"]:
                self.add_log("WARNING", f"新增抢课目标: {course.name} ({course.display_id}) · {meta['notice']}")
            else:
                self.add_log("INFO", f"新增抢课目标: {course.name} ({course.display_id}) 选课组={assigned_gid or '独立'}")
            return new_task, meta

    def add_task(self, course: CourseItem, group_id: Optional[int] = None) -> GrabTask:
        task, _ = self.add_task_with_meta(course, group_id=group_id)
        return task

    def update_task_group(
        self,
        kc_id: str,
        group_id: Optional[int] = None,
        create_new: bool = False,
    ) -> Tuple[bool, str, Optional[GrabTask], int]:
        """调整指定任务的选课组（支持新建组、并入已有未结束组、或移出为独立抢课）"""
        with self._lock:
            task: Optional[GrabTask] = None
            for t in self.tasks:
                if t.kc_id == kc_id:
                    task = t
                    break
            if task is None:
                return False, "未找到该抢课任务", None, 404

            if task.status == GrabStatus.SUCCESS:
                return (
                    False,
                    "已抢中课程不可调整选课组；如需解锁该组，请移除已抢中记录或将其他课程移出该组",
                    None,
                    400,
                )

            if create_new:
                target_gid = self._next_available_group_id_locked()
            else:
                if group_id is None:
                    return False, "请指定目标选课组编号", None, 400
                try:
                    target_gid = int(group_id)
                except (TypeError, ValueError):
                    return False, "选课组编号必须为非负整数", None, 400
                if target_gid < 0:
                    return False, "选课组编号不能为负数", None, 400

            if target_gid > 0 and self._is_group_completed_locked(target_gid):
                return False, f"选课组 {target_gid} 已有课程抢中并已结束，无法加入该组", None, 400

            old_gid = task.group_id
            was_group_completed = task.group_completed
            task.group_id = target_gid
            task.manual_ungrouped = (target_gid == 0)

            restored_waiting = False
            if was_group_completed and target_gid != old_gid:
                task.group_completed = False
                task.auto_cancelled = False
                task.error_category = ""
                task.last_message = ""
                task.status = GrabStatus.WAITING
                self._consecutive_failures.pop(kc_id, None)
                restored_waiting = True

            task.updated_at = time.time()
            self.save_tasks()

            if create_new:
                msg = f"已为《{task.course.name}》新建并移入选课组 {target_gid}"
            elif target_gid == 0:
                msg = f"已将《{task.course.name}》设为独立抢课"
            else:
                msg = f"已将《{task.course.name}》移入选课组 {target_gid}"

            if restored_waiting:
                msg += "，并恢复为待抢状态"

            self.add_log("INFO", msg)
            return True, msg, task, 200

    def requeue_task_checked(self, kc_id: str) -> Tuple[bool, str, Optional[GrabTask], int]:
        """将已取消或熔断的任务重新放回待抢队列（拦截已结束选课组）"""
        with self._lock:
            for t in self.tasks:
                if t.kc_id == kc_id:
                    if t.group_id > 0 and self._is_group_completed_locked(t.group_id):
                        return (
                            False,
                            f"选课组 {t.group_id} 已有课程抢中并已结束，请先将本课移出该组再重新排队",
                            None,
                            400,
                        )
                    t.status = GrabStatus.GRABBING if self.is_running else GrabStatus.WAITING
                    t.attempts = 0
                    t.error_category = ""
                    t.auto_cancelled = False
                    t.group_completed = False
                    t.last_message = ""
                    t.updated_at = time.time()
                    self._consecutive_failures.pop(kc_id, None)
                    self.save_tasks()
                    msg = f"已将《{t.course.name}》({t.course.display_id}) 重新加入待抢队列"
                    self.add_log("INFO", msg)
                    return True, msg, t, 200
        return False, "未找到该抢课任务", None, 404

    def requeue_task(self, kc_id: str) -> Optional[GrabTask]:
        """将已取消或熔断的任务重新放回待抢队列，同时清零该课程连续失败计数"""
        ok, _, task, _ = self.requeue_task_checked(kc_id)
        return task if ok else None

    def remove_task(self, kc_id: str) -> bool:
        with self._lock:
            orig_len = len(self.tasks)
            self.tasks = [t for t in self.tasks if t.kc_id != kc_id]
            if len(self.tasks) != orig_len:
                self.save_tasks()
                self.add_log("INFO", f"已从队列移除课程任务: {kc_id}")
                return True
        return False

    def clear_tasks(self, only_finished: bool = False):
        with self._lock:
            if only_finished:
                self.tasks = [t for t in self.tasks if t.status not in (GrabStatus.SUCCESS, GrabStatus.FAILED, GrabStatus.CANCELLED)]
                self.add_log("INFO", "已清除所有已完成与终态的抢课任务")
            else:
                self.tasks = []
                self.add_log("INFO", "已清空全部抢课任务队列")
            self.save_tasks()

    def reorder_tasks(self, ordered_kc_ids: List[str]):
        """调整任务优先级，保持前端排序"""
        with self._lock:
            task_map = {t.kc_id: t for t in self.tasks}
            new_list = []
            for kid in ordered_kc_ids:
                if kid in task_map:
                    new_list.append(task_map.pop(kid))
            for remaining in task_map.values():
                new_list.append(remaining)
            self.tasks = new_list
            self.save_tasks()

    def _task_is_active(self, task: GrabTask, stop_event: threading.Event) -> bool:
        with self._lock:
            return (
                not stop_event.is_set()
                and task.status == GrabStatus.GRABBING
                and any(current is task for current in self.tasks)
                and not (task.group_id > 0 and self._is_group_completed_locked(task.group_id))
            )

    def _cancel_group_peers(self, succeeded_task: GrabTask):
        """互斥选课组联动: 同组任意一门成功抢到，同组其余 WAITING/GRABBING/FAILED 任务立即全部结束"""
        gid = succeeded_task.group_id
        if not gid or gid <= 0:
            return
        with self._lock:
            changed = False
            for t in self.tasks:
                if t is not succeeded_task and t.group_id == gid:
                    if t.status in (GrabStatus.WAITING, GrabStatus.GRABBING, GrabStatus.FAILED):
                        t.status = GrabStatus.CANCELLED
                        t.group_completed = True
                        t.auto_cancelled = False
                        t.error_category = ""
                        t.last_message = (
                            f"同选课组(组 {gid})课程《{succeeded_task.course.name}》"
                            f"({succeeded_task.course.display_id})已抢中，本组已结束"
                        )
                        t.updated_at = time.time()
                        changed = True
                        self.add_log(
                            "INFO",
                            f"🏁 选课组 {gid} 已完成（《{succeeded_task.course.name}》抢中），"
                            f"同组《{t.course.name}》({t.course.display_id}) 已自动结束",
                        )
            if changed:
                self.save_tasks()

    # ================== 后台抢课线程生命周期 ==================

    def get_sleep_interval(self) -> float:
        base = max(0.2, self.config.sleep_time)
        jitter = abs(self.config.sleep_jitter)
        delay = base + random.uniform(-jitter, jitter)
        return max(0.1, delay)

    @staticmethod
    def compute_captcha_backoff(base_interval: float, consecutive_failures: int) -> float:
        """计算连续 CAPTCHA_OR_TOKEN 异常的指数退避等待时长（3s -> 6s -> 12s -> 15s 封顶）"""
        backoff = min(15.0, 3.0 * (2 ** max(0, int(consecutive_failures) - 1)))
        return max(float(base_interval), backoff)

    def start_engine(self, urp_client) -> Tuple[bool, str]:
        """启动后台抢课守护线程（独立运行期 Event + run_gen 代次隔离，根除快速启停双线程互踩）"""
        with self._lock:
            if self.is_running:
                return False, "抢课引擎已在运行中"

            if not urp_client.is_logged_in:
                return False, "教务系统尚未登录，请先登录账号"

            # 严格闭环保护：若某任务所属选课组已有 SUCCESS 任务，自动结束并跳过
            completed_winners: Dict[int, GrabTask] = {}
            for t in self.tasks:
                if t.group_id > 0 and t.status == GrabStatus.SUCCESS and t.group_id not in completed_winners:
                    completed_winners[t.group_id] = t

            cleaned_completed = False
            for t in self.tasks:
                if t.group_id in completed_winners and t.status in (GrabStatus.WAITING, GrabStatus.FAILED):
                    winner = completed_winners[t.group_id]
                    t.status = GrabStatus.CANCELLED
                    t.group_completed = True
                    t.auto_cancelled = False
                    t.error_category = ""
                    t.last_message = (
                        f"同选课组(组 {t.group_id})课程《{winner.course.name}》"
                        f"({winner.course.display_id})已抢中，本组已结束"
                    )
                    t.updated_at = time.time()
                    cleaned_completed = True
                    self.add_log(
                        "INFO",
                        f"选课组 {t.group_id} 已结束，启动时自动跳过同组《{t.course.name}》({t.course.display_id})",
                    )

            pending_tasks = [
                t for t in self.tasks
                if t.status in (GrabStatus.WAITING, GrabStatus.FAILED)
                and not (t.group_id > 0 and t.group_id in completed_winners)
            ]
            if not pending_tasks:
                if cleaned_completed:
                    self.save_tasks()
                return False, "队列中没有可执行的待抢任务（无待抢课程或所属选课组均已完成）"

            # 将等待中的任务状态置为 GRABBING
            for t in pending_tasks:
                t.status = GrabStatus.GRABBING
                t.updated_at = time.time()
            self.save_tasks()

            # 为本轮运行创建专属 Event，旧线程持有的旧 Event 永不被 clear() 复活
            self._stop_event = threading.Event()
            run_stop_ev = self._stop_event
            self._active_stop_event = run_stop_ev
            self._run_gen += 1
            run_gen = self._run_gen

            self.is_running = True
            self.is_scheduled_waiting = bool(self.scheduled_epoch and self.scheduled_epoch > 0)
            self.start_time = time.time()
            self.total_attempts = 0
            self.success_count = 0

            self.add_log("INFO", f"抢课引擎已启动！待抢任务数: {len(pending_tasks)}，轮询间隔: {self.config.sleep_time}s (±{self.config.sleep_jitter}s)")

            self._worker_thread = threading.Thread(
                target=self._run_grab_loop,
                args=(urp_client, run_stop_ev, run_gen),
                daemon=True,
                name=f"GrabEngineWorker-{run_gen}",
            )
            self._worker_thread.start()
            return True, "抢课引擎启动成功"

    def stop_engine(self) -> Tuple[bool, str]:
        """停止后台抢课引擎"""
        with self._lock:
            if not self.is_running:
                return False, "抢课引擎当前未在运行"

            self._stop_event.set()
            self._active_stop_event.set()
            self.is_running = False
            self.is_scheduled_waiting = False
            for t in self.tasks:
                if t.status == GrabStatus.GRABBING:
                    t.status = GrabStatus.WAITING
                    t.updated_at = time.time()
            self.save_tasks()
            self.add_log("WARNING", "抢课引擎已收到停止指令，正在安全退出...")
            return True, "抢课引擎已停止"

    def _run_grab_loop(
        self,
        urp_client,
        run_stop_ev: Optional[threading.Event] = None,
        run_gen: Optional[int] = None,
    ):
        """核心抢课多目标轮询线程函数（顶层 try...finally 保底复位，防任何异常致 is_running 死锁）"""
        if run_stop_ev is None:
            run_stop_ev = self._stop_event
        if run_gen is None:
            with self._lock:
                run_gen = self._run_gen

        try:
            session = urp_client.session
            with self._lock:
                self._consecutive_failures.clear()
            student_id = self._extract_student_id(session, urp_client)

            self.add_log("DEBUG", "后台抢课守护线程已就绪，正在预备动态 Token 与验证码模块...")

            # === 毫秒级定时开抢分支 ===
            with self._lock:
                if run_stop_ev.is_set():
                    return
                init_epoch = self.scheduled_epoch if (self.scheduled_epoch and self.scheduled_epoch > 0) else None
                if init_epoch is not None:
                    if init_epoch <= time.time():
                        self._clear_schedule_locked()
                        init_epoch = None
                        fired_immediately = True
                    else:
                        self.is_scheduled_waiting = True
                        fired_immediately = False
                else:
                    fired_immediately = False

            if fired_immediately:
                self.add_log(
                    "SUCCESS",
                    f"🚀【准星击发】到达指定开抢时间 ({datetime.datetime.now().strftime('%H:%M:%S.%f')[:-3]})！并发唤醒所有待抢任务！",
                )
            elif init_epoch is not None:
                preheated = False
                target_dt_str = datetime.datetime.fromtimestamp(init_epoch).strftime("%Y-%m-%d %H:%M:%S")
                self.add_log("INFO", f"🎯 抢课引擎进入定时待命状态，目标开抢时间: {target_dt_str}")

                last_broadcast_remain = 999999.0
                while True:
                    with self._lock:
                        if run_stop_ev.is_set():
                            return
                        target_epoch = self.scheduled_epoch
                        if target_epoch is None or target_epoch <= 0:
                            self.add_log("WARNING", "定时开抢计划已取消，待命线程安全退出")
                            return
                        now = time.time()
                        remaining = target_epoch - now
                        if remaining <= 0:
                            self._clear_schedule_locked()
                            break

                    if remaining > last_broadcast_remain:
                        last_broadcast_remain = remaining

                    # (1) 周期性倒计时广播
                    if remaining > 60 and (last_broadcast_remain - remaining >= 60):
                        last_broadcast_remain = remaining
                        self.add_log("INFO", f"⏳ 定时开抢待命中: 距离开抢还有 {int(remaining // 60)} 分 {int(remaining % 60)} 秒...")
                    elif remaining <= 60 and remaining > 30 and (last_broadcast_remain - remaining >= 10):
                        last_broadcast_remain = remaining
                        self.add_log("INFO", f"⏳ 距离开抢仅剩 {int(remaining)} 秒，准备深度预热...")

                    # (2) 开抢前 30 秒深度自动预热 (Session 活性 + Token 预取 + OCR 模型预热)
                    if remaining <= 30.0 and not preheated:
                        preheated = True
                        self.add_log("INFO", "⚡ 开抢倒计时进入 30 秒！启动深度预热：检测会话活性与预取选课 Token...")
                        try:
                            alive = urp_client.verify_session_alive()
                            if run_stop_ev.is_set():
                                return
                            if not alive:
                                self.add_log("WARNING", "预热检测: 会话已失效，立即触发透明静默重新登录...")
                                urp_client.keep_alive()
                                if run_stop_ev.is_set():
                                    return
                            _pre_token = self.extract_token_from_page(session)
                            if run_stop_ev.is_set():
                                return
                            if self.ocr is not None:
                                try:
                                    _dummy = session.get(YZM_PIC_URL, headers=HTTP_HEADERS, timeout=(3.05, 5.0)).content
                                    if not run_stop_ev.is_set() and _is_valid_image_bytes(_dummy):
                                        self.ocr.classification(_dummy)
                                except Exception:
                                    pass
                            if run_stop_ev.is_set():
                                return
                            self.add_log("SUCCESS", f"✅ 深度预热完成！Token: {_pre_token[:10]}... 已锁定，就绪等待准星击发！")
                        except Exception as pre_err:
                            if run_stop_ev.is_set():
                                return
                            self.add_log("WARNING", f"预热过程产生异常: {pre_err}，开抢时将重新拉取")
                        # 预热可能耗时，立即回到循环顶部重新读取截止时间与取消信号
                        continue

                    # (3) 步长自适应可中断休眠，最后 50ms 让出 GIL 防阻塞主事件循环
                    if remaining > 3.0:
                        if _interruptible_wait(run_stop_ev, min(0.5, remaining - 3.0)):
                            return
                    elif remaining > 0.05:
                        if _interruptible_wait(run_stop_ev, 0.01):
                            return
                    else:
                        while not run_stop_ev.is_set():
                            with self._lock:
                                cur_epoch = self.scheduled_epoch
                            if cur_epoch is None or cur_epoch <= 0:
                                return
                            if time.time() >= cur_epoch:
                                break
                            time.sleep(0.001)

                self.add_log(
                    "SUCCESS",
                    f"🚀【准星击发】到达指定开抢时间 ({datetime.datetime.now().strftime('%H:%M:%S.%f')[:-3]})！并发唤醒所有待抢任务！",
                )

            consecutive_context_failures = 0
            search_fail_counts: Dict[str, int] = {}
            cached_token = ""
            cached_sj = "0_0"
            cached_referer = ""
            cached_phase = ""
            ctx_refreshed_at = 0.0
            token_consumed = False
            account_limited_halt = False

            while not run_stop_ev.is_set() and not account_limited_halt:
                # 1. 过滤当前仍在进行中的任务，并快照当前选课阶段
                with self._lock:
                    active_tasks = [t for t in self.tasks if t.status == GrabStatus.GRABBING]
                    current_phase = self.config.phase

                if not active_tasks:
                    self.add_log("SUCCESS", "队列中所有任务均已执行完成或已取消，抢课引擎自动结束")
                    break

                # 2. 惰性复用选课上下文：仅首轮/无有效 Token/已被消费/阶段变化/超过 45s 时刷新
                ctx_ttl = max(0.0, float(self.SELECT_CONTEXT_TTL_SECONDS))
                need_refresh_ctx = (
                    not cached_token
                    or token_consumed
                    or cached_phase != current_phase
                    or (time.monotonic() - ctx_refreshed_at) >= ctx_ttl
                )
                if need_refresh_ctx:
                    try:
                        select_ctx = self.extract_select_context(session, phase=current_phase)
                        cached_token = select_ctx["token"]
                        cached_sj = select_ctx.get("sj") or "0_0"
                        cached_referer = select_ctx.get("referer") or ""
                        cached_phase = current_phase
                        ctx_refreshed_at = time.monotonic()
                        token_consumed = False
                        if not student_id and select_ctx.get("student_id"):
                            student_id = select_ctx["student_id"]
                        consecutive_context_failures = 0
                    except Exception as e:
                        if not urp_client.verify_session_alive():
                            self.add_log("ERROR", f"拉取选课动态 Token 异常: {e}，检测到教务处会话已失效，正在尝试静默重新登录保活...")
                            ok = urp_client.keep_alive()
                            if not ok:
                                self.add_log("ERROR", "自动重登失败，抢课引擎暂停，请在面板重新登录")
                                break
                        consecutive_context_failures += 1
                        max_fail = max(1, int(self.config.max_failures))
                        if consecutive_context_failures >= max_fail:
                            with self._lock:
                                now_ts = time.time()
                                for t in self.tasks:
                                    if t.status == GrabStatus.GRABBING:
                                        t.status = GrabStatus.FAILED
                                        t.error_category = "CAPTCHA_OR_TOKEN"
                                        t.auto_cancelled = False
                                        t.last_message = (
                                            f"连续 {consecutive_context_failures} 次无法获取选课动态 Token，"
                                            f"已触发安全熔断停止（可能当前未开放选课或页面异常；最后原因：{e}）"
                                        )
                                        t.updated_at = now_ts
                            self.save_tasks()
                            self.add_log(
                                "ERROR",
                                f"⚠️ 连续 {consecutive_context_failures} 次无法获取选课动态 Token（已达 {max_fail} 次上限），"
                                f"已触发全局安全熔断并自动停止抢课引擎（可能当前未处于选课开放期）",
                            )
                            break

                        with self._lock:
                            now_ts = time.time()
                            for t in self.tasks:
                                if t.status == GrabStatus.GRABBING:
                                    t.error_category = "CAPTCHA_OR_TOKEN"
                                    t.last_message = f"拉取选课动态 Token 失败 ({consecutive_context_failures}/{max_fail})：{e}"
                                    t.updated_at = now_ts
                        self.add_log(
                            "ERROR",
                            f"拉取选课动态 Token 异常 ({consecutive_context_failures}/{max_fail}): {e}，会话仍有效，稍后重试...",
                        )
                        _interruptible_wait(run_stop_ev, self.get_sleep_interval())
                        continue

                # 3. 逐一检查并尝试抢课
                for task in active_tasks:
                    if run_stop_ev.is_set() or account_limited_halt:
                        break

                    with self._lock:
                        if not self._task_is_active(task, run_stop_ev):
                            continue
                        course = task.course
                        task.attempts += 1
                        self.total_attempts += 1
                        task.updated_at = time.time()
                        attempt_no = task.attempts

                    self.add_log("DEBUG", f"[{attempt_no}] 正在检查余量: 《{course.name}》({course.display_id})...")

                    # 4. 实时重新搜索查询余量
                    try:
                        search_kw = course.course_id if course.course_id else course.name
                        fresh_list = self.search_courses(
                            session,
                            keyword=search_kw,
                            phase=current_phase,
                            major_id=self.config.major_id,
                            force_course_id=bool(course.course_id),
                        )
                        search_fail_counts.pop(course.kc_id, None)
                    except Exception as e:
                        err_str = str(e)
                        if any(k in err_str for k in ("会话已过期", "登录页", "401")):
                            self.add_log("WARNING", f"检索课程《{course.name}》失败: {err_str}，尝试自动保活重连...")
                            try:
                                if not urp_client.keep_alive():
                                    self.add_log("ERROR", "自动重连失败，抢课引擎暂停")
                                    return
                                # 重登后旧会话上下文立即失效，确保下次刷新
                                cached_token = ""
                                token_consumed = True
                            except Exception:
                                pass
                        curr_search_fail = search_fail_counts.get(course.kc_id, 0) + 1
                        search_fail_counts[course.kc_id] = curr_search_fail
                        max_fail = max(1, int(self.config.max_failures))
                        if curr_search_fail >= max_fail:
                            with self._lock:
                                if self._task_is_active(task, run_stop_ev):
                                    task.status = GrabStatus.FAILED
                                    task.error_category = "NETWORK_OR_TIMEOUT"
                                    task.auto_cancelled = False
                                    task.last_message = f"连续检索异常 {curr_search_fail} 次，已触发安全熔断停止（最后原因：{err_str}）"
                                    task.updated_at = time.time()
                            self.save_tasks()
                            self.add_log(
                                "ERROR",
                                f"⚠️ 《{course.name}》连续检索异常达到 {max_fail} 次上限，自动熔断停止: {err_str}",
                            )
                        else:
                            with self._lock:
                                if self._task_is_active(task, run_stop_ev):
                                    task.error_category = "NETWORK_OR_TIMEOUT"
                                    task.last_message = f"检索异常 ({curr_search_fail}/{max_fail})：{err_str}"
                                    task.updated_at = time.time()
                            self.add_log("WARNING", f"检索课程《{course.name}》失败 ({curr_search_fail}/{max_fail}): {err_str}")
                        _interruptible_wait(run_stop_ev, self.get_sleep_interval())
                        continue

                    matched: Optional[CourseItem] = None
                    for c in fresh_list:
                        if c.course_id == course.course_id and c.seq_no == course.seq_no:
                            matched = c
                            break

                    if matched is None:
                        for c in fresh_list:
                            if c.name == course.name and c.seq_no == course.seq_no:
                                matched = c
                                break

                    if matched is None:
                        with self._lock:
                            if self._task_is_active(task, run_stop_ev):
                                task.last_message = "当前选课批次列表中未检索到该课程"
                        self.add_log("WARNING", f"《{course.name}》({course.display_id}) 在当前阶段未找到，稍后重试")
                        _interruptible_wait(run_stop_ev, self.get_sleep_interval())
                        continue

                    # 更新最新余量与排课信息，并快照当前预选/抽签模式开关
                    with self._lock:
                        if not self._task_is_active(task, run_stop_ev):
                            continue
                        task.course.seats_free = matched.seats_free
                        task.course.classroom = matched.classroom or task.course.classroom
                        if matched.schedules:
                            task.course.schedules = matched.schedules
                            task.course.schedule = matched.schedule or task.course.schedule
                        ignore_seats_limit = bool(self.config.ignore_seats_limit)

                    # 5. 余量判断：仅在课余量 > 0，或显式开启预选/抽签模式 (ignore_seats_limit) 时提交
                    should_submit = matched.seats_free > 0 or ignore_seats_limit
                    if not should_submit:
                        with self._lock:
                            if self._task_is_active(task, run_stop_ev):
                                task.last_message = f"课余量为 {matched.seats_free}，继续等待名额释放"
                        self.add_log(
                            "DEBUG",
                            f"《{course.name}》({course.display_id}) 当前课余量为 {matched.seats_free}，未开启预选/抽签模式，继续等待名额释放",
                        )
                        _interruptible_wait(run_stop_ev, self.get_sleep_interval())
                        continue

                    # 进入实际提交前：若 Token 已消费、为空、阶段变化或超过 45s 有效期，先自动刷新上下文
                    ctx_ttl = max(0.0, float(self.SELECT_CONTEXT_TTL_SECONDS))
                    if (
                        token_consumed
                        or not cached_token
                        or cached_phase != current_phase
                        or (time.monotonic() - ctx_refreshed_at) >= ctx_ttl
                    ):
                        try:
                            refreshed_ctx = self.extract_select_context(session, phase=current_phase)
                            cached_token = refreshed_ctx["token"]
                            if refreshed_ctx.get("sj"):
                                cached_sj = refreshed_ctx["sj"]
                            if refreshed_ctx.get("referer"):
                                cached_referer = refreshed_ctx["referer"]
                            cached_phase = current_phase
                            ctx_refreshed_at = time.monotonic()
                            token_consumed = False
                        except Exception as tok_err:
                            max_fail = max(1, int(self.config.max_failures))
                            with self._lock:
                                curr_fail = self._consecutive_failures.get(course.kc_id, 0) + 1
                                self._consecutive_failures[course.kc_id] = curr_fail
                                tripped = curr_fail >= max_fail
                                if self._task_is_active(task, run_stop_ev):
                                    task.error_category = "CAPTCHA_OR_TOKEN"
                                    task.updated_at = time.time()
                                    if tripped:
                                        task.status = GrabStatus.FAILED
                                        task.auto_cancelled = False
                                        task.last_message = f"连续失败 {curr_fail} 次，已触发安全熔断停止（刷新 Token 异常：{tok_err}）"
                                    else:
                                        task.last_message = f"刷新多任务提交 Token 失败 ({curr_fail}/{max_fail})：{tok_err}"
                            if tripped:
                                self.save_tasks()
                                self.add_log(
                                    "ERROR",
                                    f"⚠️ 《{course.name}》刷新 Token 连续失败达到 {max_fail} 次上限，自动熔断停止: {tok_err}",
                                )
                                _interruptible_wait(run_stop_ev, self.get_sleep_interval())
                            else:
                                backoff_wait = self.compute_captcha_backoff(self.get_sleep_interval(), curr_fail)
                                self.add_log(
                                    "WARNING",
                                    f"刷新多任务提交 Token 失败 ({curr_fail}/{max_fail}): {tok_err}，触发防风控退避等待 {backoff_wait:.1f}s",
                                )
                                _interruptible_wait(run_stop_ev, backoff_wait)
                            continue

                    # 查询余量或刷新 Token 的网络 I/O 期间队列可能已变更，二次校验任务仍有效且未停止
                    if not self._task_is_active(task, run_stop_ev):
                        continue

                    # 6. 发起选课提交！
                    if matched.seats_free > 0:
                        self.add_log("INFO", f"⚡ 发现余量 ({matched.seats_free}个)! 立即为《{course.name}》({course.display_id}) 提交选课...")
                    else:
                        self.add_log("INFO", f"🎯 预选/抽签模式提交（余量 {matched.seats_free}）: 正在提交《{course.name}》({course.display_id})...")

                    attempt_res = self.attempt_single_grab(
                        session=session,
                        course=matched,
                        token=cached_token,
                        phase=current_phase,
                        student_id=student_id,
                        sj=cached_sj,
                        referer=cached_referer,
                        stop_event=run_stop_ev,
                    )
                    token_consumed = True
                    if attempt_res.new_token:
                        cached_token = attempt_res.new_token
                        ctx_refreshed_at = time.monotonic()
                        token_consumed = False

                    wait_sec: Optional[float] = None
                    need_cancel_peers = False
                    log_entry: Tuple[str, str] = ("INFO", "")

                    with self._lock:
                        is_success = attempt_res.outcome == GrabOutcomeKind.SUCCESS or attempt_res.ok
                        still_in_queue = any(current is task for current in self.tasks)
                        still_active = still_in_queue and task.status == GrabStatus.GRABBING
                        # 若选课已真实成功但中途刚好点击停止导致状态切回 WAITING，绝不吞掉成功结果！
                        if not still_active and not (is_success and still_in_queue and task.status == GrabStatus.WAITING):
                            continue
                        now_ts = time.time()
                        task.updated_at = now_ts

                        if attempt_res.error_category == "ACCOUNT_SUBMIT_LIMITED":
                            task.status = GrabStatus.FAILED
                            task.auto_cancelled = False
                            task.error_category = "ACCOUNT_SUBMIT_LIMITED"
                            task.last_message = (
                                f"{attempt_res.message}（请暂停自动化抢课，稍后在教务系统网页手动核查或联系学院教务老师处理）"
                            )
                            for other in self.tasks:
                                if other is not task and other.status == GrabStatus.GRABBING:
                                    other.status = GrabStatus.WAITING
                                    other.updated_at = now_ts
                            account_limited_halt = True
                            log_entry = (
                                "ERROR",
                                f"🚨【全局急停】教务系统返回账号级选课提交限制（《{course.name}》{course.display_id}：{attempt_res.message}）！"
                                "已立即停止整个抢课引擎并暂停队列中其余全部任务，请暂停自动化抢课，稍后在教务系统网页手动核查或联系学院教务老师处理。",
                            )
                        elif is_success:
                            self._consecutive_failures[course.kc_id] = 0
                            task.status = GrabStatus.SUCCESS
                            task.error_category = ""
                            task.auto_cancelled = False
                            task.last_message = attempt_res.message
                            self.success_count += 1
                            need_cancel_peers = True
                            log_entry = ("SUCCESS", f"🎉 恭喜！《{course.name}》({course.display_id}) 选课成功！{attempt_res.message}")
                        elif attempt_res.outcome == GrabOutcomeKind.FATAL_STOP:
                            cat_label = ERROR_CATEGORY_LABELS.get(attempt_res.error_category, "选修校验未通过")
                            task.status = GrabStatus.CANCELLED
                            task.auto_cancelled = True
                            task.error_category = attempt_res.error_category
                            task.last_message = f"已自动取消抢课（{cat_label}）：{attempt_res.message}"
                            log_entry = (
                                "ERROR",
                                f"⛔ 《{course.name}》({course.display_id}) 触发不可重试校验错误（{cat_label}），已自动取消抢课：{attempt_res.message}",
                            )
                        elif attempt_res.outcome == GrabOutcomeKind.SEATS_FULL:
                            # 正常蹲守名额清零连续临时失败计数，杜绝长时捡漏误触发熔断
                            self._consecutive_failures[course.kc_id] = 0
                            task.error_category = "SEATS_FULL"
                            task.last_message = attempt_res.message
                            log_entry = ("WARNING", f"《{course.name}》({course.display_id}) 名额已满，继续蹲守捡漏：{attempt_res.message}")
                        else:
                            task.error_category = attempt_res.error_category
                            task.last_message = attempt_res.message
                            curr_fail = self._consecutive_failures.get(course.kc_id, 0) + 1
                            self._consecutive_failures[course.kc_id] = curr_fail
                            if attempt_res.error_category == "CAPTCHA_OR_TOKEN":
                                token_consumed = True
                            if curr_fail >= self.config.max_failures:
                                task.status = GrabStatus.FAILED
                                task.last_message = f"连续失败 {curr_fail} 次，已触发安全熔断停止（最后原因：{attempt_res.message}）"
                                log_entry = ("ERROR", f"⚠️ 《{course.name}》连续失败达到 {self.config.max_failures} 次上限，自动熔断停止")
                            elif attempt_res.error_category == "CAPTCHA_OR_TOKEN":
                                wait_sec = self.compute_captcha_backoff(self.get_sleep_interval(), curr_fail)
                                log_entry = (
                                    "WARNING",
                                    f"提交《{course.name}》验证码/Token 异常 ({curr_fail}/{self.config.max_failures})：{attempt_res.message}，"
                                    f"已触发防风控指数退避，等待 {wait_sec:.1f}s 后重试",
                                )
                            else:
                                log_entry = ("ERROR", f"提交《{course.name}》未成功: {attempt_res.message}")

                    self.add_log(log_entry[0], log_entry[1])
                    if need_cancel_peers:
                        self._cancel_group_peers(task)
                    self.save_tasks()

                    if account_limited_halt:
                        break

                    _interruptible_wait(run_stop_ev, wait_sec if wait_sec is not None else self.get_sleep_interval())
        except Exception as fatal_err:
            logger.exception("后台抢课线程遭遇未预期异常")
            self.add_log("ERROR", f"抢课引擎遭遇未预期异常并安全停止: {fatal_err}")
        finally:
            # 仅当前代次 Worker 负责复位全局状态，避免旧线程覆盖新启动线程状态
            with self._lock:
                if self._run_gen == run_gen:
                    self.is_running = False
                    self.is_scheduled_waiting = False
                    for t in self.tasks:
                        if t.status == GrabStatus.GRABBING:
                            t.status = GrabStatus.WAITING
                    self.save_tasks()
            self.add_log("INFO", "抢课引擎后台循环已安全结束")

    def get_status_overview(self) -> Dict[str, Any]:
        """获取当前抢课运行状态汇总数据"""
        with self._lock:
            elapsed_sec = int(time.time() - self.start_time) if (self.is_running and self.start_time) else 0
            waiting = sum(1 for t in self.tasks if t.status == GrabStatus.WAITING)
            grabbing = sum(1 for t in self.tasks if t.status == GrabStatus.GRABBING)
            success = sum(1 for t in self.tasks if t.status == GrabStatus.SUCCESS)
            failed = sum(1 for t in self.tasks if t.status == GrabStatus.FAILED)
            cancelled = sum(1 for t in self.tasks if t.status == GrabStatus.CANCELLED)

            has_scheduled = bool(self.scheduled_epoch and self.scheduled_epoch > 0)
            remaining_sec = max(0.0, self.scheduled_epoch - time.time()) if has_scheduled else 0.0

            elapsed_formatted = str(datetime.timedelta(seconds=elapsed_sec))
            return {
                "isRunning": self.is_running,
                "elapsedSeconds": elapsed_sec,
                "elapsedFormatted": elapsed_formatted,
                "duration": elapsed_formatted,
                "totalAttempts": self.total_attempts,
                "successCount": success,
                "failedCount": failed,
                "waitingCount": waiting,
                "grabbingCount": grabbing,
                "cancelledCount": cancelled,
                "totalTasks": len(self.tasks),
                "phase": self.config.phase,
                "phaseName": PHASE_META.get(self.config.phase, {}).get("name", "自由选课"),
                "majorId": self.config.major_id,
                "ignoreSeatsLimit": self.config.ignore_seats_limit,
                "ignore_seats_limit": self.config.ignore_seats_limit,
                "hasScheduled": has_scheduled,
                "isScheduled": has_scheduled,
                "scheduledTime": self.config.scheduled_time,
                "isScheduledWaiting": self.is_scheduled_waiting,
                "scheduledRemainingSeconds": round(remaining_sec, 2),
                "formattedCountdown": str(datetime.timedelta(seconds=int(remaining_sec))) if has_scheduled else "",
            }


# 全局单例管理器
try:
    from path_utils import get_data_dir
    DATA_DIR = get_data_dir()
except Exception:
    DATA_DIR = os.path.join(os.path.dirname(__file__), "data")
grabber_manager = CourseGrabberManager(DATA_DIR)

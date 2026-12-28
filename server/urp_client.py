"""
四川大学教务系统 (URP) API 客户端
基于 URP_API_SPEC.md 规范实现：
- 双重 MD5 加密
- ddddocr 本地验证码识别与重试
- 24位周次位图解码
- 成绩、学分与 GPA 统计
- 考试安排查询
- Session 自动保活与透明重连
"""
import concurrent.futures
import functools
import html
import io
import json
import re
import sys
import time
import hashlib
import datetime
import functools
import hashlib
import html
import io
import json
import logging
import re
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from ocr_service import get_ocr

_logger = logging.getLogger("SCUUrpClient")


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None or val == "":
        return default
    try:
        return int(float(str(val).strip()))
    except (ValueError, TypeError):
        return default


def _as_dict(val: Any) -> Dict[str, Any]:
    return val if isinstance(val, dict) else {}


def _as_list(val: Any) -> List[Any]:
    return val if isinstance(val, list) else []


def _normalize_timeout(timeout: Any) -> Tuple[float, float]:
    if isinstance(timeout, tuple) and len(timeout) == 2:
        return (float(timeout[0]), float(timeout[1]))
    try:
        read_t = max(1.0, float(timeout))
    except (TypeError, ValueError):
        read_t = 15.0
    return (3.05, read_t)


def _is_valid_image_bytes(content: bytes) -> bool:
    if not content or len(content) < 4:
        return False
    # JPEG / PNG / GIF / BMP / WebP 魔数校验，防止 502 HTML 维护页喂给 OCR 崩溃
    return (
        content.startswith(b"\xff\xd8\xff")
        or content.startswith(b"\x89PNG")
        or content.startswith(b"GIF8")
        or content.startswith(b"BM")
        or (len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP")
    )


def _build_urp_adapter() -> HTTPAdapter:
    retry = Retry(
        total=1,
        connect=1,
        read=0,
        status=0,
        allowed_methods=frozenset(["GET", "HEAD", "OPTIONS"]),
    )
    return HTTPAdapter(pool_connections=16, pool_maxsize=32, max_retries=retry)


def _parse_json_safe(resp: Any, service_name: str = "教务系统") -> Any:
    try:
        return resp.json()
    except Exception as exc:
        status_code = getattr(resp, "status_code", "?")
        snippet = re.sub(r"\s+", " ", (getattr(resp, "text", "") or "")[:120]).strip()
        raise RuntimeError(
            f"{service_name}返回非 JSON 响应 (HTTP {status_code})，可能正在维护或限流: {snippet}"
        ) from exc


def _sm3_pure_python(data: bytes) -> str:
    """标准国密 GM/T 0004-2012 SM3 纯 Python 实现（仅在 OpenSSL 未编译 sm3 时作为精确后备）"""
    def _rotl(x: int, n: int) -> int:
        n &= 31
        return ((x << n) | (x >> (32 - n))) & 0xFFFFFFFF

    def _p0(x: int) -> int:
        return x ^ _rotl(x, 9) ^ _rotl(x, 17)

    def _p1(x: int) -> int:
        return x ^ _rotl(x, 15) ^ _rotl(x, 23)

    iv = [
        0x7380166F, 0x4914B2B9, 0x172442D7, 0xDA8A0600,
        0xA96F30BC, 0x163138AA, 0xE38DEE4D, 0xB0FB0E4E,
    ]
    msg = bytearray(data)
    bit_len = len(msg) * 8
    msg.append(0x80)
    while (len(msg) % 64) != 56:
        msg.append(0)
    msg.extend(bit_len.to_bytes(8, "big"))

    v = iv
    for offset in range(0, len(msg), 64):
        block = msg[offset:offset + 64]
        w = [int.from_bytes(block[i:i + 4], "big") for i in range(0, 64, 4)]
        for j in range(16, 68):
            w.append(
                (_p1(w[j - 16] ^ w[j - 9] ^ _rotl(w[j - 3], 15)) ^ _rotl(w[j - 13], 7) ^ w[j - 6])
                & 0xFFFFFFFF
            )
        w1 = [w[j] ^ w[j + 4] for j in range(64)]
        a, b, c, d, e, f, g, h = v
        for j in range(64):
            t_j = 0x79CC4519 if j < 16 else 0x7A879D8A
            ss1 = _rotl((_rotl(a, 12) + e + _rotl(t_j, j)) & 0xFFFFFFFF, 7)
            ss2 = ss1 ^ _rotl(a, 12)
            if j < 16:
                ff = a ^ b ^ c
                gg = e ^ f ^ g
            else:
                ff = (a & b) | (a & c) | (b & c)
                gg = (e & f) | ((~e & 0xFFFFFFFF) & g)
            tt1 = (ff + d + ss2 + w1[j]) & 0xFFFFFFFF
            tt2 = (gg + h + ss1 + w[j]) & 0xFFFFFFFF
            d = c
            c = _rotl(b, 9)
            b = a
            a = tt1
            h = g
            g = _rotl(f, 19)
            f = e
            e = _p0(tt2)
        v = [v[0] ^ a, v[1] ^ b, v[2] ^ c, v[3] ^ d, v[4] ^ e, v[5] ^ f, v[6] ^ g, v[7] ^ h]
    return "".join(f"{x:08x}" for x in v)


class _InflightSlot:
    __slots__ = ("event", "result", "exc")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: Any = None
        self.exc: Optional[BaseException] = None

# 模块级预编译高频正则与常量查找表，消除热路径反复编译与临时 dict 构造
_RE_TOKEN_1 = re.compile(r'(?:id|name)=[\'"]tokenValue[\'"][^>]*value=[\'"]([^\'"]+)[\'"]', re.IGNORECASE)
_RE_TOKEN_2 = re.compile(r'value=[\'"]([^\'"]+)[\'"][^>]*(?:id|name)=[\'"]tokenValue[\'"]', re.IGNORECASE)
_RE_ENCODE_1 = re.compile(r'(?:id|name)=[\'"]loginEncodeType[\'"][^>]*value=[\'"]([^\'"]+)[\'"]', re.IGNORECASE)
_RE_ENCODE_2 = re.compile(r'value=[\'"]([^\'"]+)[\'"][^>]*(?:id|name)=[\'"]loginEncodeType[\'"]', re.IGNORECASE)
_RE_HIDDEN_INPUT = re.compile(r'<input[^>]+type=[\'"]hidden[\'"][^>]*>', re.IGNORECASE)
_RE_INPUT_NAME = re.compile(r'name=[\'"]([^\'"]+)[\'"]')
_RE_INPUT_VAL = re.compile(r'value=[\'"]([^\'"]*)[\'"]')
_RE_NON_ALNUM = re.compile(r'[^a-zA-Z0-9]')
_RE_USER_NAME = re.compile(r'class="userName"[^>]*>([^<]+)<')
_RE_STUDENT_ID = re.compile(r'(\d{13})')
_RE_ALERT_BLOCK = re.compile(r'<div[^>]*class="[^"]*alert[^"]*"[^>]*>([\s\S]*?)</div>', re.IGNORECASE)
_RE_REMAINING_TIME_1 = re.compile(r'(?:id|name)=[\'"]remainingTime[\'"][^>]*value=[\'"](\d+)[\'"]', re.IGNORECASE)
_RE_REMAINING_TIME_2 = re.compile(r'value=[\'"](\d+)[\'"][^>]*(?:id|name)=[\'"]remainingTime[\'"]', re.IGNORECASE)
_RE_REMAINING_SECONDS = re.compile(r'(\d+)\s*秒')
_RE_ERROR_CODE = re.compile(r'[?&]errorCode=([^&#]+)')
_RE_ALERT_TEXT = re.compile(r'class="[^"]*alert[^"]*"[^>]*>(?:[\s\S]*?<strong>[^<]*</strong>)?\s*([^<]+)')
_RE_WEEK_DESC_RANGE = re.compile(r'(?:第)?(\d+)(?:[-~至到](\d+))?周(?:\(([单双])\))?')
_RE_WEEK_DESC_LIST = re.compile(r'((?:\d+[、,，\s]+)+\d+)周')
_RE_DIGITS = re.compile(r'\d+')
_RE_SCHED_DAY = re.compile(r'(?:周|星期)([一二三四五六日天1-7])')
_RE_SCHED_SEC = re.compile(r'第?(\d+)(?:[-~至到](\d+))?节')
_RE_SCHED_ROOM = re.compile(r'((?:[一二三四五六七八]教|综合楼|综|基教楼|文科楼|二基楼|临医楼|逸夫楼)[A-Za-z0-9-座区]*|\d{3,4}|[A-Za-z0-9-]+教室)')
_RE_CAL_SPAN = re.compile(r'<span[^>]*class=["\']span_bbzx["\'][^>]*>(.*?)</span>', re.S)
_RE_CAL_ALT = re.compile(r'(\d{4}\s*[-–—~至]\s*\d{4}[^<>\r\n]+第\s*\d+\s*周[^<>\r\n]*)')
_RE_WHITESPACE = re.compile(r'\s+')
_RE_CAL_YEAR = re.compile(r'(\d{4}\s*[-–—~至]\s*\d{4})')
_RE_CAL_TERM = re.compile(r'([春秋夏])(?:季|学期)?')
_RE_CAL_WEEK = re.compile(r'第\s*(\d+)\s*周')
_RE_CAL_DAY = re.compile(r'(?:星期|周)([一二三四五六日天])')
_RE_SEMESTER_ID = re.compile(r'soliderboxval[^>]*value="([^"]+)"')
_RE_SCORE_TOKEN = re.compile(r'/scoreQuery/([^/]+)/allTermScores/data')
_RE_COLLEGE = re.compile(r'学院[：:]\s*([^\s<]+)')
_RE_MAJOR = re.compile(r'专业[：:]\s*([^\s<]+)')
_RE_HTML_TAG = re.compile(r'<[^>]+>')
_RE_COURSE_PROP_TAIL = re.compile(r'\s*(?:必修|选修|限选|任选)(?:[\s（(].*)?$')
_RE_COURSE_CODE_PREFIX = re.compile(r'^(?:\[[^\]]+\]|\([^)]*\d{5,}[^)]*\))\s*')
_RE_CREDIT_IN_TEXT = re.compile(r'(\d+(?:\.\d+)?)\s*学分')
_RE_PARENS_CREDIT = re.compile(r'\s*[（(]\s*\d+(?:\.\d+)?\s*学分\s*[）)]')
_RE_EMPTY_PARENS = re.compile(r'\s*(?:[（(]\s*[）)]|\[\s*\])')
_RE_GROUP_MIN_CREDITS = re.compile(
    r'(?:(?:最低修读学分|最低学分|要求最低学分|最低要求学分|要求学分)\s*[:：]\s*(\d+(?:\.\d+)?)'
    r'|(?:最低|要求|需修|至少|应修)[^0-9]{0,8}(\d+(?:\.\d+)?)\s*学分)'
)
_RE_GROUP_PASSED_CREDITS = re.compile(r'通过学分\s*[:：]\s*(\d+(?:\.\d+)?)')
_RE_GROUP_REQ_UNREAD = re.compile(r'必修课未修读\s*[:：]\s*(\d+)')
_RE_GROUP_PASSED_COUNT = re.compile(r'已及格课程门数\s*[:：]\s*(\d+)')
_RE_GROUP_MIN_COUNT = re.compile(
    r'(?:(?:[Nn]|\d+|多)\s*选\s*(\d+|[一二三四五])|(?:任选|至少选|需选|限选)\s*(\d+|[一二三四五])\s*门)'
)
_RE_GROUP_STATS_TAIL = re.compile(r'\s*[（(][^()（）]*最低修读学分[^()（）]*[）)]\s*$')
_RE_PLAN_COMPLETION_COURSE = re.compile(
    r'^\[([A-Za-z0-9_-]+)\]\s*(.+?)\s*\[([^\]]*学分[^\]]*)\](?:\s*\((.*)\))?\s*$'
)
_RE_TOTAL_REQ_CREDITS = re.compile(r'(?:要求总学分|最低修读总学分|毕业要求总学分|毕业要求学分|总学分要求)\s*[:：]?\s*(\d+(?:\.\d+)?)')
_RE_PARENS_TAIL = re.compile(r'\s*\([^)]*\)')
_RE_PE_NORMALIZE = re.compile(r'^(?:大学)?体育(?:[\s\-]*(?:\((\d+)\)|(\d+)))?$')
_RE_PE_PREFIX = re.compile(r'^(?:大学)?体育(?:[\s\-\(]|$)')
_RE_ROMAN_SUFFIX = re.compile(r'(?:^|(?<=[\s\-(\[]))(IV|III|II|I|VI|V)(?=$|[\s)\]])')
_RE_QUIZ_BR = re.compile(r'<br\s*/?>', re.IGNORECASE)
_RE_QUIZ_BLOCK_END = re.compile(r'</(?:div|p|li|tr)>', re.IGNORECASE)
_RE_QUIZ_PUNISH = re.compile(r'给予\s*([^，。；\n]{1,12}?)\s*(?:的)?处分')
_RE_QUIZ_MINUTES = re.compile(r'(\d+)\s*分钟')

_ROMAN_UNICODE_MAP = str.maketrans({
    'Ⅰ': '1', 'Ⅱ': '2', 'Ⅲ': '3', 'Ⅳ': '4', 'Ⅴ': '5', 'Ⅵ': '6',
    '（': '(', '）': ')', '－': '-', '—': '-', '–': '-', '　': ' ',
})
_ROMAN_ASCII_MAP = {'I': '1', 'II': '2', 'III': '3', 'IV': '4', 'V': '5', 'VI': '6'}
_CN_NUM_MAP = {'一': 1, '二': 2, '三': 3, '四': 4, '五': 5}

_FAIL_LEVELS = frozenset({
    "F", "不及格", "不合格", "未通过", "缺考", "旷考", "缓考", "取消资格", "NP", "FAIL",
})
_PASS_LEVELS = frozenset({
    "A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "D-",
    "优秀", "优", "良好", "良", "中等", "中", "及格", "合格", "通过", "P", "PASS",
})
_FIVE_HISTORIES_KEYWORDS = (
    "党史", "中国共产党史", "中国共产党历史",
    "新中国史", "中华人民共和国史",
    "改革开放史", "社会主义发展史", "中华民族发展史",
    "四史", "五史",
)

_DAY_CHAR_MAP = {
    "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7, "天": 7,
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7,
}
_GPA_LEVEL_MAP = {
    "A": 4.0, "A-": 3.7, "B+": 3.3, "B": 3.0, "B-": 2.7,
    "C+": 2.3, "C": 2.0, "C-": 1.7, "D+": 1.3, "D": 1.0, "F": 0.0,
    "优秀": 4.0, "良好": 3.3, "中等": 2.3, "及格": 1.0, "不及格": 0.0,
}

# 预计算望江/华西与江安校区每节结束分钟数，消除热路径字符串切分
_TIMETABLE_END_MINS_WJ_HX = (
    (1, 525), (2, 580), (3, 645), (4, 700),
    (5, 885), (6, 940), (7, 995), (8, 1060), (9, 1115),
    (10, 1215), (11, 1270), (12, 1325),
)
_TIMETABLE_END_MINS_JA = (
    (1, 540), (2, 595), (3, 660), (4, 715),
    (5, 875), (6, 930), (7, 985), (8, 1050), (9, 1105),
    (10, 1205), (11, 1260), (12, 1315),
)


@functools.lru_cache(maxsize=512)
def _parse_class_weeks_cached(class_week_bitmap: str) -> Tuple[int, ...]:
    return tuple(idx + 1 for idx, bit in enumerate(class_week_bitmap[:24]) if bit == "1")


@functools.lru_cache(maxsize=512)
def _parse_weeks_desc_cached(desc: str) -> Tuple[int, ...]:
    if not desc:
        return ()
    weeks = set()
    for m in _RE_WEEK_DESC_RANGE.finditer(desc):
        try:
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else start
            odd_even = m.group(3)
            if 1 <= start <= 30 and 1 <= end <= 30:
                for w in range(start, end + 1):
                    if odd_even == '单' and (w & 1) == 0:
                        continue
                    if odd_even == '双' and (w & 1) == 1:
                        continue
                    weeks.add(w)
        except Exception:
            continue

    m_list = _RE_WEEK_DESC_LIST.search(desc)
    if m_list:
        for num_s in _RE_DIGITS.findall(m_list.group(1)):
            try:
                w = int(num_s)
                if 1 <= w <= 30:
                    weeks.add(w)
            except Exception:
                pass

    return tuple(sorted(weeks))


class SCUUrpClient:
    BASE_URL = "http://zhjw.scu.edu.cn"

    def __init__(self, username: str = "", password: str = ""):
        self._session_lock = threading.RLock()
        self.username = username
        self.password = password
        self.session = requests.Session()
        # 避坑要点：禁用环境代理，防止校园网内网路由被系统科学上网工具劫持
        self.session.trust_env = False
        _adapter = _build_urp_adapter()
        self.session.mount("http://", _adapter)
        self.session.mount("https://", _adapter)
        self.headers = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            ),
            "X-Requested-With": "XMLHttpRequest",
            "Referer": f"{self.BASE_URL}/login",
        }
        self._ocr_instance = None
        self.is_logged_in = False
        self.student_name = ""
        # 跨模块回调：统一认证/扫码模式下会话过期时，在锁外调用此回调透明续期（防 AB-BA 死锁）
        self.sso_reauth_callback: Optional[Callable[[], Any]] = None
        # Single-Flight 认证纪元与进程内锁号冷却熔断器
        self._auth_epoch: int = 0
        self._locked_until_mono: float = 0.0
        self._locked_msg: str = ""
        self._sso_lock = threading.RLock()
        self._sso_sessions: Dict[str, Dict[str, Any]] = {}
        # 性能缓存：整楼自习室原始占用矩阵 (120s TTL)、专业学院信息与培养方案树 (30min TTL)
        self._cache_lock = threading.RLock()
        self._classroom_raw_cache: Dict[Tuple[str, str, str], Tuple[float, Dict[str, Any]]] = {}
        self._classroom_inflight: Dict[Tuple[str, str, str], _InflightSlot] = {}
        self._program_cache: Dict[Tuple[str, str], Tuple[float, Tuple[float, str, List[Dict[str, Any]]]]] = {}
        self._cached_college: str = ""
        self._cached_major: str = ""
        self._exam_quiz_lock = threading.RLock()
        self._exam_quiz_state: Optional[Dict[str, Any]] = None

    @property
    def ocr(self):
        """共享全局懒加载 OCR 实例"""
        return get_ocr()

    @staticmethod
    def _md5_hex(s: str) -> str:
        return hashlib.md5(s.encode("utf-8")).hexdigest()

    @staticmethod
    def _sm3_hex(s: str) -> str:
        """国密 SM3 哈希计算（优先 OpenSSL 原生 sm3，不支持时使用纯 Python 国密标准实现，严禁回退 MD5）"""
        raw = s.encode("utf-8")
        try:
            return hashlib.new("sm3", raw).hexdigest().lower()
        except Exception:
            return _sm3_pure_python(raw)

    @classmethod
    def _hex_md5(cls, string: str, ver: str = "") -> str:
        """
        还原教务处前端 /js/md5/md5.min.js 的 hex_md5 加盐算法:
        string = md5_Utf8Encode(string + (ver ? "{" + (ver === "v6" ? "Urp602019" : ver) + "}" : ""));
        """
        if ver:
            salt = "Urp602019" if ver == "v6" else ver
            string = f"{string}{{{salt}}}"
        return cls._md5_hex(string)

    @classmethod
    def encrypt_password(cls, password: str, token_value: str = "", encode_type: str = "md5") -> str:
        """
        四川大学综合教务系统官方前端真实加密逻辑 (源自 /js/login/login.js encodePass)
        - 若 loginEncodeType === "sm3":
            pass = hex_md5(SM3Encode(pwd), token) + '*' + hex_md5(hex_md5(pwd, ''), token)
            其中 SM3Encode(msg) = sm3(msg + "{Urp602023}")
        - 默认 loginEncodeType === "md5":
            pass = hex_md5(hex_md5(pwd, 'v6'), token) + '*' + hex_md5(hex_md5(pwd, ''), token)
            其中 hex_md5(pwd, 'v6') = md5(pwd + "{Urp602019}")
            外层 hex_md5(..., token) = md5(... + "{" + token + "}")
        """
        if encode_type == "sm3":
            sm3_pass = cls._sm3_hex(f"{password}{{Urp602023}}")
            p1 = cls._hex_md5(sm3_pass, token_value)
        else:
            p1 = cls._hex_md5(cls._hex_md5(password, "v6"), token_value)

        p2 = cls._hex_md5(cls._hex_md5(password, ""), token_value)
        return f"{p1}*{p2}"

    def update_credentials(self, username: str, password: str):
        with self._session_lock:
            changed = (username != self.username) or (password != self.password)
            self.username = username
            self.password = password
            self.is_logged_in = False
            if changed:
                self._locked_until_mono = 0.0
                self._locked_msg = ""

    def update_session(
        self,
        session: requests.Session,
        username: str = "",
        student_name: str = "",
        clear_password: bool = True,
    ):
        """从统一认证中枢注入已登录的 requests.Session 与用户信息"""
        with self._session_lock:
            self.session.cookies.clear()
            self.session.cookies.update(session.cookies)
            self.is_logged_in = True
            self._auth_epoch += 1
            self._locked_until_mono = 0.0
            self._locked_msg = ""
            if clear_password:
                self.password = ""
            if username:
                self.username = username
            if student_name:
                self.student_name = student_name

    def clear_state(self):
        """线程安全清空教务系统会话、用户状态与业务缓存"""
        with self._session_lock:
            self.username = ""
            self.password = ""
            self.student_name = ""
            self.is_logged_in = False
            self._auth_epoch += 1
            self._locked_until_mono = 0.0
            self._locked_msg = ""
            self.session.cookies.clear()
        with self._sso_lock:
            old_sso = list(self._sso_sessions.values())
            self._sso_sessions.clear()
        for rec in old_sso:
            sess = rec.get("session")
            if sess is not None:
                try:
                    sess.close()
                except Exception:
                    pass
        with self._cache_lock:
            self._classroom_raw_cache.clear()
            self._program_cache.clear()
            self._cached_college = ""
            self._cached_major = ""
        with self._exam_quiz_lock:
            self._exam_quiz_state = None

    @staticmethod
    def _extract_alert_text(resp_text: str) -> str:
        """完整提取教务处 alert 提示框纯文本（避免内嵌 <button> 截断）"""
        if not resp_text:
            return ""
        m_blk = _RE_ALERT_BLOCK.search(resp_text)
        if m_blk:
            inner = re.sub(r"<button[\s\S]*?</button>", " ", m_blk.group(1), flags=re.IGNORECASE)
            inner = html.unescape(_RE_HTML_TAG.sub(" ", inner))
            cleaned = _RE_WHITESPACE.sub(" ", inner).strip()
            if cleaned:
                return cleaned
        m_alt = _RE_ALERT_TEXT.search(resp_text)
        return m_alt.group(1).strip() if m_alt else ""

    @staticmethod
    def _detect_account_lock(resp_text: str, final_url: str = "") -> Optional[int]:
        """检测页面或跳转 URL 是否处于账号锁定状态，返回预计剩余锁定秒数（未锁定返回 None）"""
        text = resp_text or ""
        url = final_url or ""
        locked = (
            "accountLocked" in url
            or "账号已被锁定" in text
            or "账户已被锁定" in text
            or "账号被锁定" in text
        )
        if not locked:
            return None
        m_rem = _RE_REMAINING_TIME_1.search(text) or _RE_REMAINING_TIME_2.search(text)
        if m_rem:
            return max(10, int(m_rem.group(1)))
        m_sec = _RE_REMAINING_SECONDS.search(text)
        if m_sec:
            return max(10, int(m_sec.group(1)))
        return 180

    @staticmethod
    def _is_auth_expired_response(resp: Any) -> bool:
        """精准判定响应是否属于教务会话过期（避免 JSON 业务正文含'登录'二字误触发重登）"""
        if resp is None:
            return False
        url = str(getattr(resp, "url", "") or "")
        status_code = getattr(resp, "status_code", 200)
        if "/login" in url or status_code in (302, 401):
            return True
        headers = getattr(resp, "headers", None) or {}
        ct = str(headers.get("Content-Type") or headers.get("content-type") or "").lower()
        if "application/json" in ct:
            return False
        snippet = (getattr(resp, "text", "") or "")[:1500]
        if not snippet:
            return False
        return (
            "j_spring_security_check" in snippet
            or 'name="j_username"' in snippet
            or "name='j_username'" in snippet
            or 'name="j_password"' in snippet
            or "name='j_password'" in snippet
            or "<title>登录" in snippet
            or ("<title>四川大学综合教务系统" in snippet and "登录" in snippet)
        )

    def _get_cookie_safe(self, name: str) -> str:
        """安全读取 Cookie，避免 requests 抛出 CookieConflictError"""
        with self._session_lock:
            for cookie in self.session.cookies:
                if cookie.name == name:
                    return cookie.value
            return ""

    def login(self, max_retries: int = 5) -> Tuple[bool, str]:
        """
        执行教务系统登录流程，带会话修复、字符清洗与自动重试（线程安全会话锁保护）
        """
        with self._session_lock:
            return self._login_unlocked(max_retries=max_retries)

    def _login_unlocked(self, max_retries: int = 5) -> Tuple[bool, str]:
        if not self.username or not self.password:
            return False, "学号或密码为空"

        now_mono = time.monotonic()
        if now_mono < self._locked_until_mono:
            wait_sec = int(self._locked_until_mono - now_mono) + 1
            return False, f"教务系统账号处于临时锁定保护期，请等待约 {wait_sec} 秒后再试（期间请勿重试以免刷新锁定时长）"

        for attempt in range(1, max_retries + 1):
            try:
                # 每次登录尝试前清空旧会话，确保干净的环境
                self.session.cookies.clear()

                # 1. 访问登录页面
                login_page_resp = self.session.get(
                    f"{self.BASE_URL}/login",
                    headers=self.headers,
                    timeout=(3.05, 12.0),
                )
                page_html = login_page_resp.text or ""

                if login_page_resp.status_code != 200:
                    if attempt < max_retries:
                        time.sleep(0.4 * attempt)
                        continue
                    return False, f"教务系统登录页响应异常 (HTTP {login_page_resp.status_code})，请稍后重试"

                # 登录前优先检查锁号状态，严禁在锁定期间提交 POST 刷新锁定时长
                lock_rem = self._detect_account_lock(page_html, login_page_resp.url)
                if lock_rem is not None:
                    cool_sec = lock_rem + 30
                    self._locked_until_mono = time.monotonic() + cool_sec
                    self._locked_msg = f"教务系统账号已被临时锁定，请等待约 {cool_sec} 秒后再试（期间请勿重试以免刷新锁定时长）"
                    return False, self._locked_msg

                # 提取动态 tokenValue 与加密类型 loginEncodeType
                token_match = _RE_TOKEN_1.search(page_html) or _RE_TOKEN_2.search(page_html)
                token_value = token_match.group(1) if token_match else ""
                if not token_value:
                    if attempt < max_retries:
                        time.sleep(0.4 * attempt)
                        continue
                    return False, "教务系统登录页未返回安全 tokenValue（可能正在维护或被网关拦截），已中止提交以保护账号"

                encode_match = _RE_ENCODE_1.search(page_html) or _RE_ENCODE_2.search(page_html)
                encode_type = encode_match.group(1).lower() if encode_match else "md5"

                hidden_inputs = {}
                for m in _RE_HIDDEN_INPUT.finditer(page_html):
                    tag = m.group(0)
                    name_m = _RE_INPUT_NAME.search(tag)
                    val_m = _RE_INPUT_VAL.search(tag)
                    if name_m and val_m:
                        hidden_inputs[name_m.group(1)] = val_m.group(1)

                # 2. 获取验证码图片，校验图像魔数并清洗噪点确保 4 位有效字母数字
                captcha_code = ""
                captcha_attempts = 0
                while len(captcha_code) != 4 and captcha_attempts < 3:
                    captcha_attempts += 1
                    timestamp = int(time.time() * 1000)
                    captcha_url = f"{self.BASE_URL}/img/captcha.jpg?_={timestamp}"
                    captcha_resp = self.session.get(captcha_url, timeout=(3.05, 12.0))

                    if captcha_resp.status_code != 200 or not _is_valid_image_bytes(captcha_resp.content):
                        continue

                    if self.ocr is None:
                        return False, "未安装或无法加载 ddddocr 识别引擎"

                    # 修复 Cookie 作用域与 Secure 标记：
                    # 教务处下发 /img/captcha.jpg 时将 JSESSIONID 的 Path 设为了 /img，且带了 Secure 标记。
                    # 在 HTTP 环境下 requests 会拒绝向 /j_spring_security_check 携带它，导致服务端找不到验证码 Session！
                    jsessionid = None
                    for c in list(self.session.cookies):
                        if c.name == "JSESSIONID":
                            jsessionid = c.value
                            break

                    if jsessionid:
                        self.session.cookies.set("JSESSIONID", jsessionid, domain="zhjw.scu.edu.cn", path="/")

                    raw_code = self.ocr.classification(captcha_resp.content)
                    # 过滤可能识别出的噪点标点符号（如 '+', '-', '.'）和中文乱码，保留 4 位字母数字
                    clean_code = _RE_NON_ALNUM.sub("", raw_code)
                    if len(clean_code) == 4:
                        captcha_code = clean_code
                        break
                    elif len(clean_code) > 4:
                        # 若仅因首尾噪点多出，取前 4 位
                        captcha_code = clean_code[:4]
                        break

                if not captcha_code:
                    if attempt < max_retries:
                        time.sleep(0.3)
                    continue

                # 3. 构造请求载荷与头部（动态 tokenValue 双重 MD5 / SM3 拼接 * 加密）
                encrypted_pwd = self.encrypt_password(self.password, token_value, encode_type)
                payload = {
                    "j_username": self.username,
                    "j_password": encrypted_pwd,
                    "j_captcha": captcha_code,
                    "tokenValue": token_value,
                    **hidden_inputs,
                }

                # 确保请求头携带正确的 Referer 与 Cookie
                post_headers = {
                    **self.headers,
                    "Referer": f"{self.BASE_URL}/login",
                }

                login_resp = self.session.post(
                    f"{self.BASE_URL}/j_spring_security_check",
                    data=payload,
                    headers=post_headers,
                    allow_redirects=True,
                    timeout=(3.05, 15.0),
                )

                resp_text = login_resp.text or ""
                final_url = login_resp.url or ""

                # 1. 登录成功判断
                if "退出系统" in resp_text or "/student/" in final_url or "top_img" in resp_text:
                    self.is_logged_in = True
                    self._auth_epoch += 1
                    self._locked_until_mono = 0.0
                    self._locked_msg = ""
                    name_match = _RE_USER_NAME.search(resp_text)
                    if name_match:
                        self.student_name = name_match.group(1).strip()
                    return True, "登录成功"

                # 2. 优先检查锁号状态（搜全文，置于密码错误之前，防止锁号假象误判继续刷新锁期）
                post_lock_rem = self._detect_account_lock(resp_text, final_url)
                if post_lock_rem is not None:
                    cool_sec = post_lock_rem + 30
                    self._locked_until_mono = time.monotonic() + cool_sec
                    self._locked_msg = f"教务系统账号已被临时锁定，请等待约 {cool_sec} 秒后再试（期间请勿重试以免刷新锁定时长）"
                    return False, self._locked_msg

                # 3. 从重定向 URL 中的 errorCode 参数精准提取错误类型
                error_code_match = _RE_ERROR_CODE.search(final_url)
                error_code = error_code_match.group(1) if error_code_match else ""

                # 4. 从页面 alert 提示框中完整提取教务处真实提示文字（防 <button> 截断）
                alert_text = self._extract_alert_text(resp_text)

                if error_code == "accountLocked" or "锁定" in alert_text:
                    cool_sec = 210
                    self._locked_until_mono = time.monotonic() + cool_sec
                    return False, f"教务系统提示: 账号已被锁定 ({alert_text or '请等待约 3 分钟后再试，期间切勿重复尝试'})"

                # 精确密码错误诊断（避免被宽泛的“验证码”字样误判为验证码错误）
                if error_code == "badCredentials" or "用户密码错误" in alert_text or "密码错误" in resp_text:
                    return False, "教务系统提示: 用户密码错误，请检查学号与密码（注意：综合教务系统密码可能与学校统一认证密码不同）"

                if error_code == "badCaptcha" or "验证码错误" in alert_text:
                    if attempt < max_retries:
                        time.sleep(0.3)
                        continue
                    return False, "验证码识别错误，重试超限"

                if "token校验失败" in resp_text or error_code == "invalidToken":
                    if attempt < max_retries:
                        time.sleep(0.3)
                        continue
                    return False, "教务系统安全 token 校验失败，请稍后重试"

                # 兜底返回真实服务端 alert
                if alert_text:
                    return False, f"教务系统提示: {alert_text}"

                if attempt >= max_retries:
                    return False, "登录未能成功，请检查学号与密码是否正确"
                time.sleep(0.35 * attempt)

            except Exception as e:
                if attempt >= max_retries:
                    return False, f"登录网络异常: {str(e)}"
                time.sleep(0.35 * attempt)

        return False, "教务系统登录未能成功，请检查网络或账号密码"

    def request(self, method: str, path: str, **kwargs) -> requests.Response:
        """
        带真 Single-Flight 自动重连与会话保活的统一请求封装：
        - 常规已登录请求直接利用 urllib3 线程安全连接池并发执行（不持重锁）
        - 统一认证/扫码模式下，必须在未持有 _session_lock 的锁外调用 sso_reauth_callback（防 AB-BA 死锁）
        - legacy_urp 密码模式下，在 _session_lock 内校验 _auth_epoch，避免并发连环重登踩空 Cookie
        """
        url = path if path.startswith("http") else f"{self.BASE_URL}{path}"
        extra_headers = kwargs.pop("headers", None)
        req_headers = {**self.headers, **extra_headers} if isinstance(extra_headers, dict) else self.headers
        req_timeout = _normalize_timeout(kwargs.pop("timeout", 15))
        epoch_before = self._auth_epoch
        resp = self.session.request(method, url, headers=req_headers, timeout=req_timeout, **kwargs)

        if self._is_auth_expired_response(resp):
            reauth_cb = self.sso_reauth_callback
            has_legacy_pwd = bool(self.password)
            if not has_legacy_pwd and callable(reauth_cb):
                # 严禁在持有 self._session_lock 时回调 state 层（防与 state.auth_lock 形成 AB-BA 死锁）
                with self._session_lock:
                    already_refreshed = (self._auth_epoch != epoch_before and self.is_logged_in)
                    if not already_refreshed:
                        self.is_logged_in = False
                if already_refreshed:
                    resp = self.session.request(method, url, headers=req_headers, timeout=req_timeout, **kwargs)
                else:
                    ok_sso = False
                    sso_err: Optional[Exception] = None
                    try:
                        try:
                            cb_res = reauth_cb(epoch_before)
                        except TypeError:
                            cb_res = reauth_cb()
                        ok_sso = bool(cb_res) if not isinstance(cb_res, tuple) else bool(cb_res[0])
                    except Exception as exc:
                        sso_err = exc
                    if ok_sso or self.is_logged_in:
                        resp = self.session.request(method, url, headers=req_headers, timeout=req_timeout, **kwargs)
                    else:
                        detail = f": {sso_err}" if sso_err else ""
                        raise RuntimeError(f"教务系统会话失效且统一认证自动续期失败{detail}")
            else:
                with self._session_lock:
                    if self._auth_epoch != epoch_before and self.is_logged_in:
                        # 前序并发线程已完成重登，直接复用新 Cookie 重发，严禁再次 cookies.clear()
                        ok, msg = True, "reused"
                    else:
                        self.is_logged_in = False
                        ok, msg = self._login_unlocked()
                if ok:
                    resp = self.session.request(method, url, headers=req_headers, timeout=req_timeout, **kwargs)
                else:
                    raise RuntimeError(f"教务系统会话失效且自动重登失败: {msg}")

        resp.raise_for_status()
        return resp

    def load_session_cookies(self, cookies: Dict[str, str]) -> bool:
        """载入持久化的 Session Cookies 并验证恢复会话"""
        with self._session_lock:
            self.session.cookies.clear()
            self.session.cookies.update(cookies)
            return self.verify_session_alive()

    def verify_session_alive(self) -> bool:
        """轻量级探针检测当前 Session 是否存活且已登录"""
        with self._session_lock:
            try:
                test_url = f"{self.BASE_URL}/student/personalSenate/giveLessonInfo/thisSemesterSchedule/weekLySchedule"
                resp = self.session.get(test_url, headers=self.headers, timeout=(3.05, 8.0), allow_redirects=True)
                if self._is_auth_expired_response(resp):
                    self.is_logged_in = False
                    return False
                self.is_logged_in = True
                if not self.student_name:
                    # 尝试从主页抓取姓名
                    r_home = self.session.get(f"{self.BASE_URL}/student/index", headers=self.headers, timeout=(3.05, 8.0))
                    m = _RE_USER_NAME.search(r_home.text or "")
                    if m:
                        self.student_name = m.group(1).strip()
                return True
            except Exception:
                self.is_logged_in = False
                return False

    def keep_alive(self) -> bool:
        """
        轻量级教务系统会话保活探针
        定时向教务系统发送心跳探针，无论密码凭据还是扫码会话均能实现长效保活
        """
        if not self.username and not self.session.cookies:
            return False
        try:
            alive = self.verify_session_alive()
            if alive:
                return True
            # 若失效且为统一认证模式，优先走锁外 SSO 续期回调
            if not self.password and callable(self.sso_reauth_callback):
                cb_res = self.sso_reauth_callback()
                return bool(cb_res) if not isinstance(cb_res, tuple) else bool(cb_res[0])
            # 若存在 legacy_urp 账密，则尝试透明静默重连
            if self.username and self.password:
                ok, _ = self.login()
                return ok
            return False
        except Exception:
            return False

    def _prune_sso_sessions_locked(self) -> List[requests.Session]:
        now = time.time()
        expired_sessions: List[requests.Session] = []
        for k in list(self._sso_sessions.keys()):
            rec = self._sso_sessions.get(k)
            if not rec or (now - rec.get("created_at", 0.0) > 180):
                popped = self._sso_sessions.pop(k, None)
                if popped and popped.get("session") is not None:
                    expired_sessions.append(popped["session"])
        return expired_sessions

    def start_sso_qrcode(self) -> Dict[str, Any]:
        """
        初始化四川大学统一身份认证 (竹云 IDaaS) 微信/微川大扫码登录会话
        """
        import base64
        import urllib.parse

        s = requests.Session()
        s.trust_env = False
        _adp = _build_urp_adapter()
        s.mount("http://", _adp)
        s.mount("https://", _adp)
        s.headers.update({
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            ),
            "Referer": "https://id.scu.edu.cn/frontend/login",
        })

        try:
            # 1. 请求教务处 SSO 入口解析 sp_code
            sso_entry = "https://id.scu.edu.cn/enduser/sp/sso/scdxplugin_jwt23?enterpriseId=scdx&target_url=index"
            r1 = s.get(sso_entry, allow_redirects=True, timeout=(3.05, 12.0))
            sp_code = ""
            m = re.search(r'var goUrl = "(.*?)";', r1.text or "")
            if m:
                go_url = m.group(1)
                if "#/login?" in go_url:
                    frag_query = go_url.split("#/login?")[1]
                    qs = urllib.parse.parse_qs(frag_query)
                    sp_code = qs.get("sp_code", [""])[0]

            # 2. 调用 init_code 获取扫码临时会话票据
            r2 = s.get("https://id.scu.edu.cn/api/public/bff/v1.2/one_time_login/init_code?enterpriseId=scdx", timeout=(3.05, 10.0))
            d2 = _as_dict(_parse_json_safe(r2, "统一身份认证"))
            code = _as_dict(d2.get("data")).get("code")
            if not code:
                raise RuntimeError("获取统一认证扫码临时标识失败")

            # 3. 获取实时二维码图片并转换为 Base64
            r3 = s.get(f"https://id.scu.edu.cn/api/public/bff/v1.2/one_time_login/show/{code}?enterpriseId=scdx", timeout=(3.05, 10.0))
            qr_b64 = base64.b64encode(r3.content).decode("ascii")
        except Exception:
            try:
                s.close()
            except Exception:
                pass
            raise

        with self._sso_lock:
            stale_sessions = self._prune_sso_sessions_locked()
            self._sso_sessions[code] = {
                "session": s,
                "sp_code": sp_code,
                "created_at": time.time(),
            }
        for stale_s in stale_sessions:
            try:
                stale_s.close()
            except Exception:
                pass

        return {
            "code": code,
            "qrcode": f"data:image/png;base64,{qr_b64}",
            "expiresIn": 180,
        }

    def check_sso_qrcode(self, code: str) -> Tuple[str, str, Dict[str, Any]]:
        """
        轮询检测统一认证二维码扫码状态
        用户确认扫码后自动兑换教务处会话，并提取学号与姓名
        """
        import urllib.parse

        with self._sso_lock:
            record = self._sso_sessions.get(code)
            if not record:
                return "EXPIRED", "二维码已失效，请重新生成", {}
            if time.time() - record["created_at"] > 180:
                popped = self._sso_sessions.pop(code, None)
                stale_s = popped.get("session") if popped else None
            else:
                stale_s = None
        if stale_s is not None:
            try:
                stale_s.close()
            except Exception:
                pass
            return "EXPIRED", "二维码已超时，请刷新重试", {}

        s = record["session"]
        try:
            r = s.get(
                f"https://id.scu.edu.cn/api/public/bff/v1.2/one_time_login/obtain_confirm_status/{code}?enterpriseId=scdx",
                timeout=(3.05, 10.0),
            )
            data = _as_dict(_parse_json_safe(r, "统一身份认证"))
            is_confirmed = bool(_as_dict(data.get("data")).get("result", False))

            if not is_confirmed:
                return "WAITING", "等待微信或微川大扫码确认...", {}

            # 扫码确认！调用 success 接口兑换 access_token
            r_succ = s.post(
                f"https://id.scu.edu.cn/api/public/bff/v1.2/one_time_login/success/{code}",
                json={"code": code, "enterpriseId": "scdx"},
                timeout=(3.05, 10.0),
            )
            token_data = _as_dict(_parse_json_safe(r_succ, "统一身份认证"))
            access_token = str(_as_dict(token_data.get("data")).get("access_token") or "")

            # 调用 sp_logged 单点登录重定向跳回综合教务处
            sp_code = record["sp_code"]
            sp_url = (
                f"https://id.scu.edu.cn/api/bff/v1.2/commons/sp_logged"
                f"?sp_code={urllib.parse.quote(sp_code)}&application_key=scdxplugin_jwt23"
            )
            if access_token:
                sp_url += f"&access_token={access_token}"

            s.get(sp_url, allow_redirects=True, timeout=(3.05, 15.0))

            # 访问教务处首页获取学生真实姓名与学号（持锁原子更新主会话）
            with self._session_lock:
                self.session.cookies.clear()
                self.session.cookies.update(s.cookies)
                r_home = self.session.get(f"{self.BASE_URL}/student/index", headers=self.headers, timeout=(3.05, 12.0))
                page_html = r_home.text or ""

                name_match = _RE_USER_NAME.search(page_html)
                student_name = name_match.group(1).strip() if name_match else ""

                user_match = _RE_STUDENT_ID.search(page_html)
                username = user_match.group(1) if user_match else ""

                self.is_logged_in = True
                self._auth_epoch += 1
                self.password = ""
                if student_name:
                    self.student_name = student_name
                if username:
                    self.username = username

                cookies_dict = requests.utils.dict_from_cookiejar(self.session.cookies)
                final_name = self.student_name
                final_user = self.username

            with self._sso_lock:
                popped = self._sso_sessions.pop(code, None)
            if popped and popped.get("session") is not None:
                try:
                    popped["session"].close()
                except Exception:
                    pass

            return "SUCCESS", "统一身份认证扫码登录成功！", {
                "studentName": final_name,
                "username": final_user,
                "cookies": cookies_dict,
            }
        except Exception as e:
            return "ERROR", f"扫码认证校验异常: {str(e)}", {}

    @staticmethod
    def parse_class_weeks(class_week_bitmap: str) -> List[int]:
        """
        解析 24 位周次位图字符串（LRU 缓存加速）
        例如 '0111111000...' -> [2, 3, 4, 5, 6, 7]
        """
        if not class_week_bitmap:
            return []
        return list(_parse_class_weeks_cached(class_week_bitmap))

    @staticmethod
    def parse_weeks_from_description(desc: str) -> List[int]:
        """
        从周次文字描述中智能解析整型周次列表（预编译正则 + LRU 缓存）
        """
        if not desc:
            return []
        return list(_parse_weeks_desc_cached(desc))

    @staticmethod
    def _parse_schedule_from_text(text: str) -> Tuple[int, int, int, str]:
        """
        从排课备注或综合文本中正则解析星期 (1-7)、起始节次、持续节次与教室
        例如: '周三 第1-2节 综B303' -> (3, 1, 2, '综B303')
        """
        if not text:
            return 0, 0, 0, ""
        day = 0
        m_day = _RE_SCHED_DAY.search(text)
        if m_day:
            day = _DAY_CHAR_MAP.get(m_day.group(1), 0)

        start_sec = 0
        cont_sec = 2
        m_sec = _RE_SCHED_SEC.search(text)
        if m_sec:
            try:
                start_sec = int(m_sec.group(1))
                if m_sec.group(2):
                    cont_sec = max(1, int(m_sec.group(2)) - start_sec + 1)
                else:
                    cont_sec = 1
            except Exception:
                pass

        room = ""
        m_room = _RE_SCHED_ROOM.search(text)
        if m_room:
            room = m_room.group(1)

        return day, start_sec, cont_sec, room

    @staticmethod
    def parse_school_calendar_text(page_html: str) -> Dict[str, Any]:
        """
        从教务处页面中提取并解析官方当前学年、学期、教学周次与星期信息
        """
        if not page_html:
            return {}

        m_span = _RE_CAL_SPAN.search(page_html)
        raw_text = m_span.group(1).strip() if m_span else ""
        if not raw_text:
            m_alt = _RE_CAL_ALT.search(page_html)
            raw_text = m_alt.group(1).strip() if m_alt else ""

        if not raw_text:
            return {}

        clean_text = _RE_WHITESPACE.sub(' ', raw_text)

        year_m = _RE_CAL_YEAR.search(clean_text)
        academic_year = year_m.group(1).replace(' ', '') if year_m else ''

        term_m = _RE_CAL_TERM.search(clean_text)
        term = term_m.group(1) if term_m else ''

        week_m = _RE_CAL_WEEK.search(clean_text)
        week_num = int(week_m.group(1)) if week_m else 0

        day_m = _RE_CAL_DAY.search(clean_text)
        day_char = day_m.group(1) if day_m else ''
        day_num = _DAY_CHAR_MAP.get(day_char, 0)
        day_name = f"星期{day_char}" if day_char else ''

        today = datetime.date.today()
        first_monday_str = ''
        if week_num > 0:
            offset_to_this_monday = (day_num - 1) if (1 <= day_num <= 7) else (today.isoweekday() - 1)
            this_week_monday = today - datetime.timedelta(days=offset_to_this_monday)
            first_monday = this_week_monday - datetime.timedelta(weeks=(week_num - 1))
            first_monday_str = first_monday.strftime('%Y-%m-%d')

        return {
            "rawText": clean_text,
            "academicYear": academic_year,
            "term": term,
            "semesterName": f"{academic_year} {term}季学期" if (academic_year and term) else clean_text,
            "currentWeek": week_num,
            "dayOfWeek": day_num,
            "dayName": day_name,
            "firstMondayDate": first_monday_str,
            "fetchedDate": today.strftime('%Y-%m-%d'),
        }

    def get_schedule(self) -> Dict[str, Any]:
        """
        获取并整理个人课表数据
        同时缓存页面中的学院与专业信息，避免 get_study_plan() 重复请求 weekLySchedule 页面。
        """
        # 1. 提取当前学年编号与教务处当前教学周/学期信息
        page = self.request("GET", "/student/personalSenate/giveLessonInfo/thisSemesterSchedule/weekLySchedule").text
        calendar_info = self.parse_school_calendar_text(page)
        col_m = _RE_COLLEGE.search(page)
        maj_m = _RE_MAJOR.search(page)
        if col_m or maj_m:
            with self._cache_lock:
                if col_m:
                    self._cached_college = col_m.group(1).strip()
                if maj_m:
                    self._cached_major = maj_m.group(1).strip()
        sem_match = _RE_SEMESTER_ID.search(page)
        if not sem_match:
            raise RuntimeError("未能从教务系统页面中提取当前学期编号")
        semester_id = sem_match.group(1)

        # 2. 拉取课表详情
        sched_resp = self.request(
            "GET",
            f"/student/courseSelect/thisSemesterCurriculum/ajaxStudentSchedule/weekLySchedule/callback/{semester_id}",
        )
        data = _as_dict(_parse_json_safe(sched_resp, "课表接口"))

        # 收集所有原始课程候选池（去重归一化）
        raw_courses_pool: List[Dict[str, Any]] = []

        # (1) 主周历时间表 dateList
        date_list = data.get("dateList") or []
        for item in date_list:
            if not isinstance(item, dict):
                continue
            sub_list = item.get("selectCourseList") or []
            for c in sub_list:
                if isinstance(c, dict):
                    raw_courses_pool.append(c)

        # (2) 补充扫描其他课程字段（如 allCourseList, notArrangementCourseList 等，覆盖《形势与政策》等未进周历网格的课程）
        for extra_key in ("allCourseList", "otherCourseList", "notArrangementCourseList", "noScheduleList", "selectCourseList"):
            extra_list = data.get(extra_key) or []
            if isinstance(extra_list, list):
                for c in extra_list:
                    if isinstance(c, dict):
                        raw_courses_pool.append(c)

        # 按课程标识合并与组织课表
        courses_map: Dict[str, Dict[str, Any]] = {}

        for c in raw_courses_pool:
            cid = c.get("id") or {}
            if isinstance(cid, dict):
                c_num = str(cid.get("coureNumber") or c.get("coureNumber") or c.get("courseNumber") or "").strip()
                c_seq = str(cid.get("coureSequenceNumber") or c.get("coureSequenceNumber") or c.get("classNum") or "").strip()
            else:
                c_num = str(c.get("coureNumber") or c.get("courseNumber") or "").strip()
                c_seq = str(c.get("coureSequenceNumber") or c.get("classNum") or "").strip()

            c_name = str(c.get("courseName") or c.get("kcm") or "").strip()
            if not c_name:
                continue

            course_key = f"{c_num}_{c_seq}" if c_num else c_name

            # 基础信息解析
            prop = str(c.get("coursePropertiesName") or c.get("kclbmc") or "").strip()
            teacher = str(c.get("attendClassTeacher") or c.get("skjs") or "").strip().rstrip("*")
            try:
                credit = float(c.get("unit") or c.get("xf") or 0.0)
            except (ValueError, TypeError):
                credit = 0.0

            pkbz = str(c.get("pkbz") or c.get("PKBZ") or "").strip()
            skzcs = str(c.get("skzcs") or c.get("zcsm") or "").strip()
            exam_type = str(c.get("examTypeName") or "").strip()

            # 解析排期与时间地点
            time_places: List[Dict[str, Any]] = []
            tp_list = c.get("timeAndPlaceList") or []

            if isinstance(tp_list, list) and len(tp_list) > 0:
                for tp in tp_list:
                    if not isinstance(tp, dict):
                        continue
                    raw_bitmap = str(tp.get("classWeek") or "")
                    w_desc = str(tp.get("weekDescription") or skzcs or pkbz or "").strip()

                    # 智能解析周次：优先位图；若位图为空或全 0，自动从文字说明中解析！
                    weeks = self.parse_class_weeks(raw_bitmap) if raw_bitmap else []
                    if not weeks and w_desc:
                        weeks = self.parse_weeks_from_description(w_desc)

                    raw_day = tp.get("classDay")
                    raw_start = tp.get("classSessions")
                    raw_cont = tp.get("continuingSession", 2) or 2
                    c_room = str(tp.get("classroomName") or "").strip()
                    c_bldg = str(tp.get("teachingBuildingName") or "").strip()
                    c_campus = str(tp.get("campusName") or "").strip()

                    # 若星期或节次缺失，尝试从备注与文本中智能补全（针对阶段性集中上课）
                    if not raw_day or raw_day == 0 or not raw_start or raw_start == 0:
                        parsed_d, parsed_s, parsed_c, parsed_r = self._parse_schedule_from_text(f"{w_desc} {pkbz} {c_room}")
                        if parsed_d > 0 and (not raw_day or raw_day == 0):
                            raw_day = parsed_d
                        if parsed_s > 0 and (not raw_start or raw_start == 0):
                            raw_start = parsed_s
                            raw_cont = parsed_c
                        if not c_room and parsed_r:
                            c_room = parsed_r

                    time_places.append({
                        "day": int(raw_day) if (raw_day and str(raw_day).isdigit()) else 0,
                        "startSession": int(raw_start) if (raw_start and str(raw_start).isdigit()) else 0,
                        "continuingSessions": int(raw_cont) if (raw_cont and str(raw_cont).isdigit()) else 2,
                        "building": c_bldg,
                        "classroom": c_room or ("详见备注" if pkbz else "待安排"),
                        "campus": c_campus,
                        "weekDescription": w_desc,
                        "rawWeeks": raw_bitmap,
                        "weeks": weeks,
                    })

            # 若 timeAndPlaceList 为空列表（典型如《形势与政策》等集中授课或实践类课程）
            if not time_places:
                raw_day = c.get("skxq") or c.get("classDay")
                raw_start = c.get("skjc") or c.get("classSessions")
                raw_cont = c.get("cxjc") or c.get("continuingSession") or 2
                c_room = str(c.get("jasm") or c.get("classroomName") or "").strip()
                c_bldg = str(c.get("teachingBuildingName") or "").strip()
                c_campus = str(c.get("campusName") or "").strip()

                combined_text = f"{pkbz} {skzcs} {c_room}".strip()
                parsed_d, parsed_s, parsed_c, parsed_r = self._parse_schedule_from_text(combined_text)

                final_day = int(raw_day) if (raw_day and str(raw_day).isdigit() and int(raw_day) > 0) else parsed_d
                final_start = int(raw_start) if (raw_start and str(raw_start).isdigit() and int(raw_start) > 0) else parsed_s
                final_cont = int(raw_cont) if (raw_cont and str(raw_cont).isdigit() and int(raw_cont) > 0) else parsed_c
                final_room = c_room or parsed_r or (pkbz if pkbz else "见任课教师通知")

                desc = pkbz or skzcs or "阶段性/专题集中授课"
                weeks = self.parse_weeks_from_description(desc)

                time_places.append({
                    "day": final_day,
                    "startSession": final_start,
                    "continuingSessions": final_cont,
                    "building": c_bldg,
                    "classroom": final_room,
                    "campus": c_campus,
                    "weekDescription": desc,
                    "rawWeeks": "",
                    "weeks": weeks,
                    "isSpecialSchedule": True,  # 标注为阶段性或特殊授课
                })

            # 合并到现有课程或新增课程
            if course_key in courses_map:
                existing = courses_map[course_key]
                # 合并 schedules，根据 (day, startSession, classroom) 去重
                existing_schedules = existing["schedules"]
                existing_fingerprints = {
                    (s.get("day"), s.get("startSession"), s.get("classroom"), tuple(s.get("weeks", [])))
                    for s in existing_schedules
                }
                for tp in time_places:
                    fp = (tp.get("day"), tp.get("startSession"), tp.get("classroom"), tuple(tp.get("weeks", [])))
                    if fp not in existing_fingerprints:
                        existing_schedules.append(tp)
                        existing_fingerprints.add(fp)
                if not existing.get("note") and pkbz:
                    existing["note"] = pkbz
            else:
                courses_map[course_key] = {
                    "name": c_name,
                    "courseNumber": c_num,
                    "unitNumber": c_seq,
                    "property": prop,
                    "teacher": teacher,
                    "credit": credit,
                    "examType": exam_type,
                    "note": pkbz,
                    "schedules": time_places,
                }

        formatted_courses = list(courses_map.values())

        return {
            "semesterId": semester_id,
            "calendar": calendar_info,
            "semesterName": calendar_info.get("semesterName", f"{semester_id}学期"),
            "academicYear": calendar_info.get("academicYear", ""),
            "term": calendar_info.get("term", ""),
            "currentWeek": calendar_info.get("currentWeek", 1),
            "dayOfWeek": calendar_info.get("dayOfWeek", 0),
            "dayName": calendar_info.get("dayName", ""),
            "firstMondayDate": calendar_info.get("firstMondayDate", ""),
            "schoolCalendarText": calendar_info.get("rawText", ""),
            "calendarFetchedDate": calendar_info.get("fetchedDate", ""),
            "totalCourses": len(formatted_courses),
            "courses": formatted_courses,
        }

    @staticmethod
    def calculate_gpa(score_str: str, grade_level: str = "") -> float:
        """
        四川大学标准绩点换算逻辑 (五级等级制与百分制对照，使用常量表免反复建 dict)
        """
        if grade_level:
            grade_upper = grade_level.strip().upper()
            mapped = _GPA_LEVEL_MAP.get(grade_upper)
            if mapped is not None:
                return mapped

        try:
            num = float(score_str)
            if num >= 90: return 4.0
            if num >= 85: return 3.7
            if num >= 82: return 3.3
            if num >= 78: return 3.0
            if num >= 75: return 2.7
            if num >= 72: return 2.3
            if num >= 68: return 2.0
            if num >= 64: return 1.5
            if num >= 60: return 1.0
            return 0.0
        except (ValueError, TypeError):
            return 0.0

    @staticmethod
    def _normalize_course_name(name: str) -> str:
        """规范化课程名称（统一全半角括号/连字符、罗马数字、体育课编号）"""
        if not name:
            return ""
        s = str(name).translate(_ROMAN_UNICODE_MAP).strip()
        # 常见全角字母数字转为半角
        normalized_chars = []
        for ch in s:
            code = ord(ch)
            if 0xFF01 <= code <= 0xFF5E:
                normalized_chars.append(chr(code - 0xFEE0))
            else:
                normalized_chars.append(ch)
        s = "".join(normalized_chars)
        s = _RE_ROMAN_SUFFIX.sub(lambda m: _ROMAN_ASCII_MAP.get(m.group(1), m.group(1)), s)
        s = _RE_WHITESPACE.sub(" ", s).strip()
        # 规范化括号内多余空格
        s = re.sub(r'\s*\(\s*', '(', s)
        s = re.sub(r'\s*\)\s*', ')', s)
        s = re.sub(r'\s*-\s*', '-', s)
        # 统一体育课写法：大学体育-2 / 体育(2) / 体育2 -> 体育-2
        m_pe = _RE_PE_NORMALIZE.match(s)
        if m_pe:
            num = m_pe.group(1) or m_pe.group(2)
            return f"体育-{num}" if num else "体育"
        if s.startswith("大学体育"):
            s = "体育" + s[len("大学体育"):]
        return s

    @classmethod
    def _extract_course_base_name(cls, name: str) -> str:
        """提取去除括号细分方向后的主干课程名，如 '体育-2(羽毛球)' -> '体育-2'"""
        norm = cls._normalize_course_name(name)
        if not norm:
            return ""
        stripped = _RE_PARENS_TAIL.sub("", norm).strip()
        return cls._normalize_course_name(stripped or norm)

    @classmethod
    def _is_pe_course(cls, name: str) -> bool:
        """判断是否为公共体育课程（排除体育管理/体育经济等专业课）"""
        base = cls._extract_course_base_name(name)
        if not base:
            return False
        if base == "体育" or re.match(r'^体育-[1-6]$', base):
            return True
        return bool(_RE_PE_PREFIX.match(base)) and not any(
            kw in base for kw in ("管理", "经济", "产业", "理论", "教学法", "解剖", "心理", "保健")
        )

    @staticmethod
    def _is_five_histories_course(name: str, group_name: str = "") -> bool:
        """判断课程是否属于四史/五史多选一专题"""
        combined = f"{name} {group_name}"
        return any(kw in combined for kw in _FIVE_HISTORIES_KEYWORDS)

    @staticmethod
    def _is_grade_passed(score_str: str, grade_level: str = "", gpa: float = 0.0, unpass_reason: str = "") -> bool:
        """精准判断单条成绩是否通过（未通过则不可计入已修学分，也不能掩盖培养方案待修）"""
        lvl = (grade_level or "").strip().upper()
        if lvl in _FAIL_LEVELS:
            return False
        if lvl in _PASS_LEVELS:
            return True
        s_clean = (score_str or "").strip().upper()
        if s_clean in _FAIL_LEVELS:
            return False
        if s_clean in _PASS_LEVELS:
            return True
        try:
            return float(score_str) >= 60.0
        except (ValueError, TypeError):
            pass
        if unpass_reason and any(k in unpass_reason for k in ("不及格", "未通过", "缺考", "旷考", "取消")) and gpa <= 0:
            return False
        return gpa > 0.0

    @staticmethod
    def _grade_rank_key(item: Dict[str, Any]) -> Tuple[int, float, float, str]:
        """同一课程多次修读记录的择优键：已通过优先 > 高 GPA > 高原始分 > 新学期"""
        passed_flag = 1 if item.get("isPassed") else 0
        try:
            gpa_val = float(item.get("gpa") or 0.0)
        except (ValueError, TypeError):
            gpa_val = 0.0
        raw_s = item.get("rawScore") if item.get("rawScore") not in (None, "") else item.get("score")
        try:
            score_val = float(raw_s)
        except (ValueError, TypeError):
            score_val = -1.0
        return (passed_flag, gpa_val, score_val, str(item.get("term") or ""))

    def get_grades(self) -> Dict[str, Any]:
        """获取全量成绩并计算加权绩点与均分（按课程号自动去重，杜绝挂科重修重复计入）"""
        page = self.request("GET", "/student/integratedQuery/scoreQuery/allTermScores/index").text
        token_match = _RE_SCORE_TOKEN.search(page)
        if not token_match:
            raise RuntimeError("未能从成绩页面获取动态安全 Token")
        token = token_match.group(1)

        raw_resp = self.request(
            "POST",
            f"/student/integratedQuery/scoreQuery/{token}/allTermScores/data",
            data={"pageNum": 1, "pageSize": 1000},
        )
        raw_data = _parse_json_safe(raw_resp, "成绩接口")

        raw_list = []
        if isinstance(raw_data, dict):
            list_field = raw_data.get("list")
            if isinstance(list_field, dict):
                raw_list = list_field.get("records") or []
            elif isinstance(list_field, list):
                raw_list = list_field
            else:
                raw_list = raw_data.get("records") or []
        elif isinstance(raw_data, list):
            raw_list = raw_data

        formatted_grades: List[Dict[str, Any]] = []
        dedup_groups: Dict[str, List[Dict[str, Any]]] = {}
        term_groups: Dict[str, List[Dict[str, Any]]] = {}

        for g in raw_list:
            if not isinstance(g, dict):
                continue
            kcm = str(g.get("KCM") or "").strip()
            kch = str(g.get("KCH") or "").strip()
            kxh = str(g.get("KXH") or "").strip()
            try:
                credit = float(g.get("XF") or 0.0)
            except (ValueError, TypeError):
                credit = 0.0

            score = str(g.get("KCCJ") or "")
            djm = str(g.get("DJM") or "")
            term = str(g.get("ZXJXJHM") or "")
            prop = str(g.get("KCSXMC") or "")
            unpass_reason = str(g.get("WTGYYSM") or "")

            # 若录入方式为等级制 (002)，优先展示等级名称
            display_score = djm if g.get("CJLRFSDM") == "002" and djm else (score or djm)
            gpa = self.calculate_gpa(score, djm)
            is_passed = self._is_grade_passed(score, djm, gpa, unpass_reason)
            dedup_key = kch if kch else self._normalize_course_name(kcm)

            item = {
                "name": kcm,
                "courseNumber": kch,
                "code": f"{kch}_{kxh}" if kxh else kch,
                "term": term,
                "credit": credit,
                "score": display_score,
                "rawScore": score,
                "gradeLevel": djm,
                "property": prop,
                "isRequired": (prop == "必修"),
                "gpa": gpa,
                "unpassReason": unpass_reason,
                "isPassed": is_passed,
                "isEffective": True,
                "isRetakeReplaced": False,
                "attemptCount": 1,
                "_dedupKey": dedup_key,
            }
            formatted_grades.append(item)
            dedup_groups.setdefault(dedup_key, []).append(item)
            if term:
                term_groups.setdefault(term, []).append(item)

        # 按课程号去重择优：挂科后重修通过只计入有效最高记录，避免总学分翻倍及拉低 GPA
        for group in dedup_groups.values():
            count = len(group)
            if count > 1:
                best = max(group, key=self._grade_rank_key)
                for it in group:
                    it["attemptCount"] = count
                    if it is best:
                        it["isEffective"] = True
                        it["isRetakeReplaced"] = False
                    else:
                        it["isEffective"] = False
                        it["isRetakeReplaced"] = True

        total_credit = 0.0
        weighted_gpa_sum = 0.0
        weighted_score_sum = 0.0
        score_credit_sum = 0.0
        effective_course_count = 0

        # 必修课程专用统计 (保研与评奖指标)
        req_credit = 0.0
        req_gpa_sum = 0.0
        req_score_sum = 0.0
        req_score_credit = 0.0
        req_course_count = 0

        for item in formatted_grades:
            dedup_key = item.pop("_dedupKey", "")
            if not item["isEffective"]:
                continue
            effective_course_count += 1
            credit = item["credit"]
            gpa = item["gpa"]
            score = item["rawScore"]
            is_req = item["isRequired"]

            if credit > 0:
                total_credit += credit
                weighted_gpa_sum += gpa * credit
                try:
                    num_score = float(score)
                    weighted_score_sum += num_score * credit
                    score_credit_sum += credit
                except (ValueError, TypeError):
                    pass

                if is_req:
                    req_course_count += 1
                    req_credit += credit
                    req_gpa_sum += gpa * credit
                    try:
                        num_score = float(score)
                        req_score_sum += num_score * credit
                        req_score_credit += credit
                    except (ValueError, TypeError):
                        pass

        avg_gpa = round(weighted_gpa_sum / total_credit, 2) if total_credit > 0 else 0.0
        avg_score = round(weighted_score_sum / score_credit_sum, 2) if score_credit_sum > 0 else 0.0

        required_gpa = round(req_gpa_sum / req_credit, 2) if req_credit > 0 else 0.0
        required_avg_score = round(req_score_sum / req_score_credit, 2) if req_score_credit > 0 else 0.0

        # 学期统计按时间正序排序，同学期若存在补考/重考记录亦去重择优
        sorted_terms = sorted(list(term_groups.keys()))
        term_stats = []
        for t in sorted_terms:
            by_course: Dict[str, Dict[str, Any]] = {}
            for x in term_groups[t]:
                dk = x.get("courseNumber") or self._normalize_course_name(x.get("name", ""))
                prev = by_course.get(dk)
                if prev is None or self._grade_rank_key(x) > self._grade_rank_key(prev):
                    by_course[dk] = x

            t_items = list(by_course.values())
            t_credit = sum(x["credit"] for x in t_items)
            t_gpa_sum = sum(x["gpa"] * x["credit"] for x in t_items)
            t_score_credit = 0.0
            t_score_sum = 0.0
            for x in t_items:
                try:
                    num = float(x["rawScore"])
                    t_score_sum += num * x["credit"]
                    t_score_credit += x["credit"]
                except (ValueError, TypeError):
                    pass

            term_stats.append({
                "term": t,
                "coursesCount": len(t_items),
                "credits": round(t_credit, 1),
                "gpa": round(t_gpa_sum / t_credit, 2) if t_credit > 0 else 0.0,
                "avgScore": round(t_score_sum / t_score_credit, 2) if t_score_credit > 0 else 0.0,
            })

        return {
            "totalCourses": effective_course_count,
            "rawRecordCount": len(formatted_grades),
            "totalCredit": round(total_credit, 1),
            "overallGpa": avg_gpa,
            "overallAvgScore": avg_score,
            "requiredGpa": required_gpa,
            "requiredCredit": round(req_credit, 1),
            "requiredCourses": req_course_count,
            "requiredAvgScore": required_avg_score,
            "termStats": term_stats,
            "terms": sorted(list(term_groups.keys()), reverse=True),
            "grades": formatted_grades,
        }

    @staticmethod
    def _clean_quiz_html(raw: str) -> str:
        """清理考风考纪规章提示中的 HTML 标签与空白字符"""
        if not raw:
            return ""
        text = _RE_QUIZ_BR.sub("\n", str(raw))
        text = _RE_QUIZ_BLOCK_END.sub("\n", text)
        text = _RE_HTML_TAG.sub("", text)
        text = html.unescape(text).replace("\xa0", " ")
        lines = [line.strip() for line in text.splitlines()]
        cleaned: List[str] = []
        for line in lines:
            if line:
                cleaned.append(re.sub(r"\s+", " ", line))
        return "\n".join(cleaned)

    @staticmethod
    def _infer_quiz_recommended_answers(
        stem: str,
        q_type: str,
        tip_text: str,
        raw_opts: List[Any],
    ) -> List[str]:
        """
        推导考风考纪题目的推荐答案：
        1. 主策略：匹配教务处 getRandomQuestions 返回体中 x[3] 为整数 0（或真值 1）的正确项标记；
        2. 兜底策略：结合官方规章原文 tip_text 与题干/选项进行规则比对。
        """
        primary_hits: List[str] = []
        for opt in raw_opts:
            if not isinstance(opt, (list, tuple)) or len(opt) < 4:
                continue
            val = str(opt[1])
            flag = opt[3]
            if (isinstance(flag, int) and not isinstance(flag, bool) and flag == 0) or flag in (1, "1", True):
                primary_hits.append(val)

        if primary_hits:
            if q_type == "single":
                if len(primary_hits) == 1:
                    return primary_hits
            elif len(primary_hits) >= 1:
                return primary_hits

        # 二级兜底：基于规章原文与题干/选项语义匹配
        parsed_opts = [
            (str(opt[1]), str(opt[2]).strip())
            for opt in raw_opts
            if isinstance(opt, (list, tuple)) and len(opt) >= 3
        ]
        if not parsed_opts:
            return []

        tip_clean = re.sub(r"\s+", "", tip_text or "")
        stem_clean = re.sub(r"\s+", "", stem or "")

        # 判断题（正确/错误 或 对/错）
        labels = [lbl for _, lbl in parsed_opts]
        if len(parsed_opts) == 2 and set(labels) <= {"正确", "错误", "对", "错"}:
            true_val = next((v for v, l in parsed_opts if l in ("正确", "对")), "")
            false_val = next((v for v, l in parsed_opts if l in ("错误", "错")), "")
            neg_pairs = (
                ("不用", "必须"),
                ("不需", "必须"),
                ("直接离开", "方能离开"),
                ("可以携带", "只准携带"),
                ("不得参加", "可以参加"),
            )
            for a, b in neg_pairs:
                if (a in stem_clean and b in tip_clean) or (b in stem_clean and a in tip_clean):
                    return [false_val] if false_val else []
            if "必须重修" in stem_clean and "必须重修" in tip_clean:
                return [true_val] if true_val else []
            return [true_val] if (stem_clean and stem_clean[:12] in tip_clean and true_val) else []

        # 处分等级匹配
        m_punish = _RE_QUIZ_PUNISH.search(tip_text or "")
        if m_punish:
            target = m_punish.group(1).strip()
            for val, lbl in parsed_opts:
                if target == lbl or target in lbl:
                    return [val]

        # 分钟数字匹配
        if "分钟" in stem_clean:
            m_min = _RE_QUIZ_MINUTES.search(tip_text or "")
            if m_min:
                num = m_min.group(1)
                for val, lbl in parsed_opts:
                    if num == lbl or num in lbl:
                        return [val]

        # 通用文本包含匹配（多选优先）
        matched: List[str] = []
        for val, lbl in parsed_opts:
            lbl_clean = re.sub(r"\s+", "", lbl)
            if len(lbl_clean) >= 2 and lbl_clean in tip_clean:
                matched.append(val)
        if matched:
            return matched[:1] if q_type == "single" else matched
        return []

    @staticmethod
    def _extract_exam_token(html_text: str) -> str:
        m = _RE_TOKEN_1.search(html_text) or _RE_TOKEN_2.search(html_text)
        return m.group(1).strip() if m else ""

    @staticmethod
    def _parse_exams_from_index_html(html_text: str) -> List[Dict[str, Any]]:
        """
        直接解析 GET /student/examinationManagement/examPlan/index 页面中的 UTF-8 时间轴 (#timeline-1)。
        避开教务处 /examPlan/detail 接口自身 ISO-8859-1 编码导致全部中文变成 '?' 且缺少座位号的问题。
        """
        if not html_text:
            return []

        # 剥离数字水印节点，避免时间戳混入正文
        cleaned_html = re.sub(
            r'<div[^>]*class=["\']watermark-text["\'][^>]*>[\s\S]*?</div>',
            "",
            html_text,
            flags=re.IGNORECASE,
        )

        # 仅截取 #timeline-1 时间轴区域（若不存在 #timeline-2 则用全文兜底）
        m_tl1 = re.search(r'<div[^>]*id=["\']timeline-1["\'][^>]*>([\s\S]*?)(?=<div[^>]*id=["\']timeline-2["\']|$)', cleaned_html, re.IGNORECASE)
        section = m_tl1.group(1) if m_tl1 else cleaned_html

        container_starts = [
            m.start()
            for m in re.finditer(r'<div[^>]*class=["\'][^"\']*\btimeline-container\b[^"\']*["\']', section, re.IGNORECASE)
        ]
        blocks: List[str] = []
        if container_starts:
            for idx, pos in enumerate(container_starts):
                end_pos = container_starts[idx + 1] if idx + 1 < len(container_starts) else len(section)
                blocks.append(section[pos:end_pos])
        else:
            blocks = [section]

        results: List[Dict[str, Any]] = []
        for block in blocks:
            term_name = ""
            m_term = re.search(
                r'<div[^>]*class=["\'][^"\']*\btimeline-label\b[^"\']*["\'][^>]*>([\s\S]*?)</div>',
                block,
                re.IGNORECASE,
            )
            if m_term:
                term_name = re.sub(
                    r"\s+",
                    " ",
                    html.unescape(_RE_HTML_TAG.sub("", m_term.group(1))).replace("\xa0", " "),
                ).strip()

            item_starts = [
                m.start()
                for m in re.finditer(r'<div[^>]*class=["\'][^"\']*\btimeline-item\b[^"\']*["\']', block, re.IGNORECASE)
            ]
            for idx, pos in enumerate(item_starts):
                end_pos = item_starts[idx + 1] if idx + 1 < len(item_starts) else len(block)
                item_html = block[pos:end_pos]

                # 左侧日期徽章兜底 (如 20270104 -> 2027-01-04)
                info_date = ""
                m_info = re.search(
                    r'<div[^>]*class=["\'][^"\']*\btimeline-info\b[^"\']*["\'][^>]*>([\s\S]*?)</div>',
                    item_html,
                    re.IGNORECASE,
                )
                if m_info:
                    m_ymd = re.search(r'(\d{4})(\d{2})(\d{2})', m_info.group(1))
                    if m_ymd:
                        info_date = f"{m_ymd.group(1)}-{m_ymd.group(2)}-{m_ymd.group(3)}"

                # 课程标题（含课程号-课序号与课程名）
                m_title = re.search(
                    r'<h5[^>]*class=["\'][^"\']*\bwidget-title\b[^"\']*["\'][^>]*>([\s\S]*?)</h5>',
                    item_html,
                    re.IGNORECASE,
                )
                if not m_title:
                    continue
                raw_title = re.sub(
                    r"\s+",
                    " ",
                    html.unescape(_RE_HTML_TAG.sub("", m_title.group(1))).replace("\xa0", " "),
                ).strip()
                if not raw_title:
                    continue

                course_code = ""
                unit_number = ""
                course_name = raw_title
                m_code = re.match(r'^[（(]\s*([A-Za-z0-9]+)(?:\s*[-－]\s*([A-Za-z0-9]+))?\s*[）)]\s*(.+)$', raw_title)
                if m_code:
                    course_code = m_code.group(1).strip()
                    unit_number = (m_code.group(2) or "").strip()
                    course_name = m_code.group(3).strip()

                # 正文明细区域（按 </br> / <br> 切分，避开内部 watermark-container 嵌套 div）
                m_main = re.search(
                    r'<div[^>]*class=["\'][^"\']*\bwidget-main\b[^"\']*["\'][^>]*>([\s\S]*)$',
                    item_html,
                    re.IGNORECASE,
                )
                body_html = m_main.group(1) if m_main else item_html
                body_html = re.split(r'<h[1-6]\b', body_html, maxsplit=1, flags=re.IGNORECASE)[0]
                raw_lines = re.split(r'</?br\s*/?>', body_html, flags=re.IGNORECASE)

                exam_name = ""
                exam_time = ""
                location = ""
                seat_number = ""
                admission_number = ""
                exam_tip = ""

                for raw_line in raw_lines:
                    line_txt = _RE_HTML_TAG.sub("", raw_line)
                    line_txt = html.unescape(line_txt).replace("\xa0", " ")
                    line_txt = re.sub(r"\s+", " ", line_txt).strip()
                    if not line_txt:
                        continue
                    m_kv = re.match(r'^([^:：]{1,14})[:：]\s*(.*)$', line_txt)
                    if not m_kv:
                        continue
                    k = re.sub(r"\s+", "", m_kv.group(1))
                    v = m_kv.group(2).strip()
                    if k == "考试名称":
                        exam_name = v
                    elif k == "考试时间":
                        exam_time = v
                    elif k in ("地点", "考试地点"):
                        location = v
                    elif k == "座位号":
                        seat_number = v
                    elif k == "准考证号":
                        admission_number = v
                    elif k in ("考试提示信息", "考试提示", "备注"):
                        exam_tip = "" if v in ("无", "暂无", "-") else v

                if exam_time and info_date and not re.search(r'\d{4}[-/年]\d{1,2}[-/月]\d{1,2}', exam_time):
                    exam_time = f"{info_date} {exam_time}".strip()
                elif not exam_time and info_date:
                    exam_time = info_date

                results.append({
                    "courseName": course_name,
                    "courseCode": course_code,
                    "unitNumber": unit_number,
                    "termName": term_name,
                    "examName": exam_name,
                    "examTime": exam_time,
                    "location": location,
                    "seatNumber": seat_number,
                    "admissionNumber": admission_number,
                    "examTip": exam_tip,
                    "status": exam_name or "已排考",
                })

        return results

    def get_exams(self, force_new_quiz: bool = False) -> Dict[str, Any]:
        """获取近期考试日程安排；若教务处要求先完成考风考纪测试，则返回同步题目与规章提醒"""
        idx_resp = self.request("GET", "/student/examinationManagement/examPlan/index")
        html_text = idx_resp.text or ""
        requires_quiz = (
            "getRandomQuestions" in html_text
            or (
                "考风考纪测试" in html_text
                and ("examPlan/tijiao" in html_text or 'id="tokenValue"' in html_text)
            )
        )

        if requires_quiz:
            token_value = self._extract_exam_token(html_text)
            questions: Optional[List[Dict[str, Any]]] = None
            with self._exam_quiz_lock:
                cached_state = self._exam_quiz_state
                if not force_new_quiz and cached_state and cached_state.get("questions"):
                    if token_value:
                        cached_state["tokenValue"] = token_value
                    else:
                        token_value = str(cached_state.get("tokenValue") or "")
                    questions = list(cached_state["questions"])

            if questions is None:
                # 严禁在持有 _exam_quiz_lock 时调用 self.request（防触发 sso_reauth_callback -> state.auth_lock 与登出形成 AB-BA 死锁）
                q_resp = self.request(
                    "POST",
                    "/student/examinationManagement/examPlan/getRandomQuestions",
                )
                q_data = _parse_json_safe(q_resp, "考风考纪抽题接口")
                if not isinstance(q_data, dict):
                    raise RuntimeError("教务系统返回考风考纪题目格式异常")
                if q_data.get("err"):
                    raise RuntimeError(f"教务系统抽题失败: {q_data.get('err')}")

                st = q_data.get("st") or []
                xx = q_data.get("xx") or []
                questions = []
                for idx, s in enumerate(st):
                    if not isinstance(s, (list, tuple)) or len(s) < 4:
                        continue
                    stem = str(s[0] or "").strip()
                    raw_type = str(s[1] or "1").strip()
                    q_type = "single" if raw_type == "1" else "multiple"
                    tip_text = self._clean_quiz_html(str(s[2] or ""))
                    qid = str(s[3] or f"q_{idx}")
                    raw_opts = [
                        x for x in xx
                        if isinstance(x, (list, tuple)) and len(x) >= 3 and str(x[0]) == qid
                    ]
                    options = [{"value": str(x[1]), "label": str(x[2]).strip()} for x in raw_opts]
                    recommended = self._infer_quiz_recommended_answers(stem, q_type, tip_text, raw_opts)
                    questions.append({
                        "index": idx,
                        "id": qid,
                        "type": q_type,
                        "typeLabel": "单选题" if q_type == "single" else "多选题",
                        "stem": stem,
                        "tip": tip_text,
                        "options": options,
                        "recommendedAnswers": recommended,
                    })

                with self._exam_quiz_lock:
                    self._exam_quiz_state = {
                        "tokenValue": token_value,
                        "questions": questions,
                        "fetchedAt": time.time(),
                    }

            return {
                "quizRequired": True,
                "quiz": {
                    "tokenValue": token_value,
                    "totalQuestions": len(questions),
                    "questions": questions,
                },
                "totalExams": 0,
                "exams": [],
                "message": "查看考试安排前需先完成四川大学考风考纪测试",
            }

        with self._exam_quiz_lock:
            self._exam_quiz_state = None

        # 优先解析 /examPlan/index 页面中的 UTF-8 时间轴 HTML（完整含课程名、地点、座位号与考务提示）
        results = self._parse_exams_from_index_html(html_text)
        has_timeline_markup = ("timeline-container" in html_text) or ("考试时间轴" in html_text)

        if not results and not has_timeline_markup:
            now = datetime.date.today()
            start_date = (now - datetime.timedelta(days=30)).strftime("%Y-%m-%d")
            end_date = (now + datetime.timedelta(days=120)).strftime("%Y-%m-%d")

            url = f"/student/examinationManagement/examPlan/detail?start={start_date}&end={end_date}"
            resp = self.request("GET", url)
            data = _parse_json_safe(resp, "考试安排接口")

            raw_list = []
            if isinstance(data, dict):
                if isinstance(data.get("list"), list):
                    raw_list = data.get("list") or []
                elif isinstance(data.get("data"), list):
                    raw_list = data.get("data") or []
            elif isinstance(data, list):
                raw_list = data

            for e in raw_list:
                if not isinstance(e, dict):
                    continue
                results.append({
                    "courseName": e.get("kcm") or e.get("title") or "",
                    "examTime": e.get("kssj") or (f"{e.get('start', '')} ~ {e.get('end', '')}" if e.get("start") else ""),
                    "location": e.get("ksdd") or e.get("place") or "",
                    "seatNumber": e.get("zwh") or "",
                    "status": e.get("status") or "",
                })

        return {
            "quizRequired": False,
            "quiz": None,
            "totalExams": len(results),
            "exams": results,
            "message": "当前区间暂无已排定的考试安排" if not results else "获取成功",
        }

    def refresh_exam_discipline_quiz(self) -> Dict[str, Any]:
        """强制刷新一组新的考风考纪测试题目"""
        return self.get_exams(force_new_quiz=True)

    def submit_exam_discipline_quiz(
        self,
        answers: Optional[Dict[str, Any]] = None,
        token_value: Optional[str] = None,
        auto_fill: bool = False,
    ) -> Dict[str, Any]:
        """
        提交四川大学考风考纪测试答案。
        按题号顺序及每题选项原始顺序拼接 `das` 并携带 `tokenValue` 提交。
        """
        with self._exam_quiz_lock:
            quiz_state = dict(self._exam_quiz_state) if self._exam_quiz_state else None

        if not quiz_state or not quiz_state.get("questions"):
            probe = self.get_exams(force_new_quiz=True)
            if not probe.get("quizRequired"):
                return {
                    "success": True,
                    "passed": True,
                    "expired": False,
                    "message": "当前账号已完成考风考纪测试",
                    **probe,
                }
            with self._exam_quiz_lock:
                quiz_state = dict(self._exam_quiz_state) if self._exam_quiz_state else None

        questions = (quiz_state or {}).get("questions") or []
        if not questions:
            raise RuntimeError("未能获取考风考纪测试题目，请刷新后重试")

        actual_token = str(token_value or "").strip() or str((quiz_state or {}).get("tokenValue") or "").strip()
        user_answers = answers if isinstance(answers, dict) else {}

        das_tokens: List[str] = []
        for idx, q in enumerate(questions):
            qid = str(q.get("id") or "")
            q_idx_key = str(q.get("index", idx))
            q_type = q.get("type", "single")
            raw_sel = user_answers.get(qid)
            if raw_sel is None:
                raw_sel = user_answers.get(q_idx_key)

            selected_list: List[str] = []
            if auto_fill:
                rec = q.get("recommendedAnswers") or []
                if rec:
                    selected_list = [str(v).strip() for v in rec if str(v).strip()]

            if not selected_list and raw_sel is not None:
                if isinstance(raw_sel, (list, tuple, set)):
                    selected_list = [str(v).strip() for v in raw_sel if str(v).strip()]
                elif isinstance(raw_sel, str):
                    selected_list = [p.strip() for p in raw_sel.split(",") if p.strip()]

            if not selected_list:
                if auto_fill:
                    raise ValueError(f"第 {idx + 1} 题无法自动确定答案，请查看规章后手动选择")
                raise ValueError(f"第 {idx + 1} 题尚未作答")

            if q_type == "single" and len(selected_list) > 1:
                selected_list = selected_list[:1]

            selected_set = set(selected_list)
            ordered_vals = [
                str(opt["value"])
                for opt in (q.get("options") or [])
                if str(opt.get("value")) in selected_set
            ]
            if not ordered_vals:
                raise ValueError(f"第 {idx + 1} 题所选选项无效")

            das_tokens.extend(ordered_vals)

        das_str = ",".join(das_tokens)
        resp = self.request(
            "POST",
            "/student/examinationManagement/examPlan/tijiao",
            data={"das": das_str, "tokenValue": actual_token},
        )
        try:
            payload = resp.json()
        except Exception:
            raise RuntimeError("提交考风考纪测试后教务系统返回非 JSON 响应，请刷新重试")

        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict):
            data = payload if isinstance(payload, dict) else {}

        result = str(data.get("result") or "").strip()
        new_token = str(data.get("token") or "").strip()

        if "/logout" in result:
            refreshed = self.get_exams(force_new_quiz=True)
            return {
                "success": True,
                "passed": False,
                "expired": True,
                "message": "答题页面已过期，已自动刷新题目，请重新提交",
                "quiz": refreshed.get("quiz"),
            }

        if result.lower() == "ok":
            with self._exam_quiz_lock:
                self._exam_quiz_state = None
            exams_res = self.get_exams()
            return {
                "success": True,
                "passed": True,
                "expired": False,
                "message": "考风考纪测试已通过，考试安排已解锁",
                **exams_res,
            }

        if new_token:
            with self._exam_quiz_lock:
                if self._exam_quiz_state is not None:
                    self._exam_quiz_state["tokenValue"] = new_token

        return {
            "success": True,
            "passed": False,
            "expired": False,
            "message": result or "答题未通过，请核对答案后重试",
            "tokenValue": new_token or actual_token,
        }

    # ================== 空闲教室 / 考研自习室查询 ==================

    SCU_CAMPUS_DICT = [
        {"name": "江安校区", "code": "03", "short": "江安"},
        {"name": "望江校区", "code": "01", "short": "望江"},
        {"name": "华西校区", "code": "02", "short": "华西"},
    ]

    # 各校区常用自习教学楼预设
    SCU_BUILDINGS_DICT = {
        "03": [
            {"code": "301", "name": "一教A座", "aliases": ["一教A座", "一教A", "301"]},
            {"code": "302", "name": "一教B座", "aliases": ["一教B座", "一教B", "302"]},
            {"code": "303", "name": "一教C座", "aliases": ["一教C座", "一教C", "303"]},
            {"code": "304", "name": "一教D座", "aliases": ["一教D座", "一教D", "304"]},
            {"code": "305", "name": "综合楼B座", "aliases": ["综合楼B座", "综B", "305"]},
            {"code": "306", "name": "综合楼C座", "aliases": ["综合楼C座", "综C", "306"]},
            {"code": "334", "name": "二基楼B座", "aliases": ["二基楼B座", "二基楼", "334"]},
            {"code": "340", "name": "文科楼一区", "aliases": ["文科楼一区", "文科楼1区", "340"]},
            {"code": "347", "name": "文科楼二区", "aliases": ["文科楼二区", "文科楼2区", "347"]},
            {"code": "349", "name": "文科楼三区", "aliases": ["文科楼三区", "文科楼3区", "349"]},
            {"code": "353", "name": "文科楼四区", "aliases": ["文科楼四区", "文科楼4区", "353"]},
            {"code": "356", "name": "匹兹堡学院北楼", "aliases": ["匹兹堡北楼", "匹兹堡学院", "356"]},
            {"code": "357", "name": "现代工学互动教学中心", "aliases": ["工学互动中心", "南楼", "357"]},
        ],
        "01": [
            {"code": "101", "name": "一教", "aliases": ["一教", "望江一教", "101"]},
            {"code": "102", "name": "二教", "aliases": ["二教", "望江二教", "102"]},
            {"code": "103", "name": "三教", "aliases": ["三教", "望江三教", "103"]},
            {"code": "104", "name": "基教楼A座", "aliases": ["基教楼A座", "基教A", "104"]},
            {"code": "105", "name": "基教楼C座", "aliases": ["基教楼C座", "基教C", "105"]},
            {"code": "106", "name": "五教", "aliases": ["五教", "106"]},
            {"code": "108", "name": "基教楼B座", "aliases": ["基教楼B座", "基教B", "电气学院", "108"]},
            {"code": "155", "name": "四教", "aliases": ["四教", "155"]},
            {"code": "176", "name": "文科楼", "aliases": ["文科楼", "望江文科楼", "176"]},
            {"code": "177", "name": "西区逸夫科技楼", "aliases": ["逸夫科技楼", "177"]},
        ],
        "02": [
            {"code": "201", "name": "临医楼", "aliases": ["临医楼", "201"]},
            {"code": "202", "name": "二教", "aliases": ["二教", "华西二教", "202"]},
            {"code": "203", "name": "三教", "aliases": ["三教", "华西三教", "203"]},
            {"code": "207", "name": "四教", "aliases": ["四教", "华西四教", "207"]},
            {"code": "208", "name": "八教", "aliases": ["八教", "208"]},
            {"code": "218", "name": "逸夫楼", "aliases": ["逸夫楼", "华西逸夫楼", "218"]},
            {"code": "220", "name": "第四教学楼", "aliases": ["第四教学楼", "220"]},
            {"code": "221", "name": "第六教学楼", "aliases": ["第六教学楼", "221"]},
        ],
    }

    # 四川大学官方本科教学作息时间表 (来源: 四川大学教务处 https://jwc.scu.edu.cn/scdxbkjxzxsj.htm)
    # 1. 望江、华西校区教学时间安排表
    SCU_TIMETABLE_WANGJIANG_HUAXI = [
        {"session": 1, "start": "08:00", "end": "08:45", "period": "上午", "label": "第1节 (08:00 - 08:45)"},
        {"session": 2, "start": "08:55", "end": "09:40", "period": "上午", "label": "第2节 (08:55 - 09:40)"},
        {"session": 3, "start": "10:00", "end": "10:45", "period": "上午", "label": "第3节 (10:00 - 10:45)"},
        {"session": 4, "start": "10:55", "end": "11:40", "period": "上午", "label": "第4节 (10:55 - 11:40)"},
        {"session": 5, "start": "14:00", "end": "14:45", "period": "下午", "label": "第5节 (14:00 - 14:45)"},
        {"session": 6, "start": "14:55", "end": "15:40", "period": "下午", "label": "第6节 (14:55 - 15:40)"},
        {"session": 7, "start": "15:50", "end": "16:35", "period": "下午", "label": "第7节 (15:50 - 16:35)"},
        {"session": 8, "start": "16:55", "end": "17:40", "period": "下午", "label": "第8节 (16:55 - 17:40)"},
        {"session": 9, "start": "17:50", "end": "18:35", "period": "下午", "label": "第9节 (17:50 - 18:35)"},
        {"session": 10, "start": "19:30", "end": "20:15", "period": "晚上", "label": "第10节 (19:30 - 20:15)"},
        {"session": 11, "start": "20:25", "end": "21:10", "period": "晚上", "label": "第11节 (20:25 - 21:10)"},
        {"session": 12, "start": "21:20", "end": "22:05", "period": "晚上", "label": "第12节 (21:20 - 22:05)"},
    ]

    # 2. 江安校区教学时间安排表
    SCU_TIMETABLE_JIANGAN = [
        {"session": 1, "start": "08:15", "end": "09:00", "period": "上午", "label": "第1节 (08:15 - 09:00)"},
        {"session": 2, "start": "09:10", "end": "09:55", "period": "上午", "label": "第2节 (09:10 - 09:55)"},
        {"session": 3, "start": "10:15", "end": "11:00", "period": "上午", "label": "第3节 (10:15 - 11:00)"},
        {"session": 4, "start": "11:10", "end": "11:55", "period": "上午", "label": "第4节 (11:10 - 11:55)"},
        {"session": 5, "start": "13:50", "end": "14:35", "period": "下午", "label": "第5节 (13:50 - 14:35)"},
        {"session": 6, "start": "14:45", "end": "15:30", "period": "下午", "label": "第6节 (14:45 - 15:30)"},
        {"session": 7, "start": "15:40", "end": "16:25", "period": "下午", "label": "第7节 (15:40 - 16:25)"},
        {"session": 8, "start": "16:45", "end": "17:30", "period": "下午", "label": "第8节 (16:45 - 17:30)"},
        {"session": 9, "start": "17:40", "end": "18:25", "period": "下午", "label": "第9节 (17:40 - 18:25)"},
        {"session": 10, "start": "19:20", "end": "20:05", "period": "晚上", "label": "第10节 (19:20 - 20:05)"},
        {"session": 11, "start": "20:15", "end": "21:00", "period": "晚上", "label": "第11节 (20:15 - 21:00)"},
        {"session": 12, "start": "21:10", "end": "21:55", "period": "晚上", "label": "第12节 (21:10 - 21:55)"},
    ]

    @classmethod
    def get_campus_timetable(cls, campus_code: str = "03") -> List[Dict[str, Any]]:
        """根据校区代码获取四川大学官方作息时刻表 (03江安 vs 01望江/02华西)"""
        if campus_code == "03":
            return cls.SCU_TIMETABLE_JIANGAN
        return cls.SCU_TIMETABLE_WANGJIANG_HUAXI

    @classmethod
    def get_current_session_by_time(cls, campus_code: str = "03", dt: Optional[datetime.datetime] = None) -> int:
        """
        根据当前时刻及所在校区推算对应上课小节 (1~12)，使用预计算分钟表零字符串拆分
        """
        if dt is None:
            dt = datetime.datetime.now()
        cur_min = dt.hour * 60 + dt.minute

        first_start = 495 if campus_code == "03" else 480
        if cur_min < first_start:
            return 1

        end_mins = _TIMETABLE_END_MINS_JA if campus_code == "03" else _TIMETABLE_END_MINS_WJ_HX
        for sess_no, s_end in end_mins:
            if cur_min <= s_end + 5:
                return sess_no
        return 0

    def _fetch_building_occupancy_cached(
        self,
        campus_code: str,
        building_code: str,
        target_date: str,
        ttl_seconds: float = 120.0,
    ) -> Dict[str, Any]:
        """
        拉取并缓存指定 (校区, 教学楼, 日期) 的整栋楼 1~12 节原始占用矩阵（带 Single-Flight 防并发击穿）。
        不同时段/节次/容量/仅看空闲筛选全部复用同一份楼栋占用数据，切筛选 0 网络 RTT。
        """
        cache_key = (campus_code, building_code, target_date)
        my_slot: Optional[_InflightSlot] = None
        wait_slot: Optional[_InflightSlot] = None
        with self._cache_lock:
            entry = self._classroom_raw_cache.get(cache_key)
            if entry is not None and (time.monotonic() - entry[0]) <= ttl_seconds:
                return entry[1]
            existing_slot = self._classroom_inflight.get(cache_key)
            if existing_slot is not None:
                wait_slot = existing_slot
            else:
                my_slot = _InflightSlot()
                self._classroom_inflight[cache_key] = my_slot

        if wait_slot is not None:
            wait_slot.event.wait(timeout=18.0)
            if wait_slot.result is not None:
                return wait_slot.result
            if wait_slot.exc is not None:
                raise wait_slot.exc
            raise RuntimeError("查询空闲教室并发等待超时，请稍后重试")

        try:
            payload = {
                "xqh": campus_code,
                "jxlh": building_code,
                "searchDate": target_date,
                "jslx": "",
                "jasm": "",
                "zwFrom": "",
                "zwTo": "",
            }
            resp = self.request("POST", "/student/teachingResources/classroomUseStatus/jasInfo", data=payload)
            data = _as_dict(_parse_json_safe(resp, "空闲教室接口"))

            teaching_week = _safe_int(data.get("jxzc"), 1) or 1
            day_of_week = _safe_int(data.get("week"), 0)
            res_date = data.get("date") or target_date
            if not day_of_week and res_date:
                try:
                    day_of_week = datetime.date.fromisoformat(str(res_date)[:10]).isoweekday()
                except Exception:
                    day_of_week = 1
            if not day_of_week:
                day_of_week = 1

            classrooms_raw = _as_list(data.get("classrooms"))
            times_raw = _as_list(data.get("classroomTime"))
            occupancy_map: Dict[str, Dict[str, Any]] = {}
            for c in classrooms_raw:
                if not isinstance(c, dict):
                    continue
                cid = _as_dict(c.get("id"))
                c_num = cid.get("classroomNumber") or c.get("classroomName") or ""
                if not c_num:
                    continue
                remark = str(c.get("remark") or "")
                has_ac = ("空调" in remark) or ("研讨" in remark)
                occupancy_map[c_num] = {
                    "name": c.get("classroomName") or c_num,
                    "roomNumber": c_num,
                    "capacity": _safe_int(c.get("placeNum"), 0),
                    "remark": remark,
                    "hasAirConditioner": has_ac,
                    "sessions": [True] * 12,
                }

            for t in times_raw:
                if not isinstance(t, dict):
                    continue
                t_id = _as_dict(t.get("id"))
                # 向后兼容过滤：若上游返回整学期排课含 xq/week 字段，则仅计入目标星期与目标周次占用
                raw_xq = t_id.get("xq")
                if raw_xq not in (None, ""):
                    if _safe_int(raw_xq, 0) != day_of_week:
                        continue
                raw_week_bm = t_id.get("week")
                if isinstance(raw_week_bm, str) and raw_week_bm and 1 <= teaching_week <= len(raw_week_bm):
                    if raw_week_bm[teaching_week - 1] != "1":
                        continue

                c_num = t_id.get("classroomNumber") or ""
                room_info = occupancy_map.get(c_num)
                if room_info is not None:
                    start_jc = _safe_int(t_id.get("sessionstart"), 1) or 1
                    continuing = _safe_int(t.get("continuingsession"), 1) or 1
                    sess_arr = room_info["sessions"]
                    for s in range(max(1, start_jc), min(start_jc + continuing, 13)):
                        sess_arr[s - 1] = False

            # 预计算每间教室的固定派生字段（occupiedSessions / isAllDayFree）
            prepared_rooms = []
            free_all_day_count = 0
            for info in occupancy_map.values():
                sess = info["sessions"]
                occupied = [idx + 1 for idx, is_free in enumerate(sess) if not is_free]
                is_all_free = not occupied
                if is_all_free:
                    free_all_day_count += 1
                prepared_rooms.append({
                    **info,
                    "occupiedSessions": occupied,
                    "isFreeAllDay": is_all_free,
                })

            snapshot = {
                "teachingWeek": teaching_week,
                "dayOfWeek": day_of_week,
                "resDate": res_date,
                "rooms": prepared_rooms,
                "totalClassrooms": len(prepared_rooms),
                "freeAllDayCount": free_all_day_count,
            }
            with self._cache_lock:
                if len(self._classroom_raw_cache) > 64:
                    self._classroom_raw_cache.clear()
                self._classroom_raw_cache[cache_key] = (time.monotonic(), snapshot)
            if my_slot is not None:
                my_slot.result = snapshot
            return snapshot
        except BaseException as exc:
            if my_slot is not None:
                my_slot.exc = exc
            raise
        finally:
            with self._cache_lock:
                slot = self._classroom_inflight.pop(cache_key, None)
            if slot is not None:
                slot.event.set()

    def get_free_classrooms(
        self,
        campus: str = "03",
        building: str = "301",
        query_date: Optional[str] = None,
        session: Optional[int] = None,
        time_slot: Optional[str] = None,
        min_capacity: int = 0,
        only_current_free: bool = False,
    ) -> Dict[str, Any]:
        """
        获取指定校区、教学楼、日期的空闲教室与占用矩阵
        支持精确指定第几节 (1~12) 或时段 (morning, afternoon, evening, all) 筛选
        """
        # 校区标准化
        campus_code = "03"
        campus_name = "江安校区"
        for c in self.SCU_CAMPUS_DICT:
            if campus in (c["code"], c["name"], c["short"]):
                campus_code = c["code"]
                campus_name = c["name"]
                break

        # 教学楼标准化
        building_code = "301" if campus_code == "03" else ("104" if campus_code == "01" else "201")
        building_name = building_code
        b_list = self.SCU_BUILDINGS_DICT.get(campus_code, [])
        for b in b_list:
            if building == b["code"] or building == b["name"] or building in b.get("aliases", ()):
                building_code = b["code"]
                building_name = b["name"]
                break
        else:
            for b in b_list:
                if b["code"] == building_code:
                    building_name = b["name"]
                    break

        # 日期默认为今天
        today_str = datetime.date.today().strftime("%Y-%m-%d")
        target_date = query_date.strip() if query_date else today_str
        is_today = (target_date == today_str)

        snapshot = self._fetch_building_occupancy_cached(campus_code, building_code, target_date)
        teaching_week = snapshot["teachingWeek"]
        day_of_week = snapshot["dayOfWeek"]
        res_date = snapshot["resDate"]
        prepared_rooms = snapshot["rooms"]

        # 获取当前校区的官方教学时刻表
        timetable = self.get_campus_timetable(campus_code)
        cur_realtime_session = self.get_current_session_by_time(campus_code) if is_today else 0

        # 解析用户目标筛选节次集合 (target_sessions)
        if session is not None and 1 <= session <= 12:
            target_sessions = [session]
            t_info = timetable[session - 1]
            target_label = f"第 {session} 节 ({t_info['start']} - {t_info['end']})"
        elif time_slot == "morning":
            target_sessions = [1, 2, 3, 4]
            target_label = f"上午 (第1~4节 · {timetable[0]['start']}-{timetable[3]['end']})"
        elif time_slot == "afternoon":
            target_sessions = [5, 6, 7, 8, 9]
            target_label = f"下午 (第5~9节 · {timetable[4]['start']}-{timetable[8]['end']})"
        elif time_slot == "evening":
            target_sessions = [10, 11, 12]
            target_label = f"晚上 (第10~12节 · {timetable[9]['start']}-{timetable[11]['end']})"
        elif is_today and cur_realtime_session > 0:
            target_sessions = [cur_realtime_session]
            t_info = timetable[cur_realtime_session - 1]
            target_label = f"当前时段: 第 {cur_realtime_session} 节 ({t_info['start']} - {t_info['end']})"
        else:
            target_sessions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
            target_label = f"全天时段 (第1~12节 · {timetable[0]['start']}-{timetable[11]['end']})"

        # 纯内存亚毫秒级筛选与排序
        classroom_items = []
        base_start_idx = (target_sessions[0] - 1) if target_sessions else 0
        target_indices = tuple(s - 1 for s in target_sessions if 1 <= s <= 12)
        realtime_idx = cur_realtime_session - 1 if 1 <= cur_realtime_session <= 12 else -1
        free_now_count = 0
        target_free_count = 0

        for info in prepared_rooms:
            sess = info["sessions"]
            is_realtime_free = sess[realtime_idx] if realtime_idx >= 0 else True
            if is_realtime_free:
                free_now_count += 1

            is_target_free = True
            for ti in target_indices:
                if not sess[ti]:
                    is_target_free = False
                    break

            if only_current_free and not is_target_free:
                continue
            if min_capacity > 0 and info["capacity"] < min_capacity:
                continue

            if is_target_free:
                target_free_count += 1

            consecutive_free = 0
            for idx in range(base_start_idx, 12):
                if sess[idx]:
                    consecutive_free += 1
                else:
                    break

            classroom_items.append({
                "name": info["name"],
                "roomNumber": info["roomNumber"],
                "capacity": info["capacity"],
                "remark": info["remark"],
                "hasAirConditioner": info["hasAirConditioner"],
                "sessions": sess,
                "occupiedSessions": info["occupiedSessions"],
                "isTargetFree": is_target_free,
                "isCurrentFree": is_realtime_free if is_today else is_target_free,
                "isFreeAllDay": info["isFreeAllDay"],
                "consecutiveFreeSessions": consecutive_free,
            })

        classroom_items.sort(
            key=lambda x: (
                1 if x["isTargetFree"] else 0,
                x["consecutiveFreeSessions"],
                x["capacity"],
                x["name"]
            ),
            reverse=True
        )

        return {
            "campus": campus_name,
            "campusCode": campus_code,
            "building": building_name,
            "buildingCode": building_code,
            "queryDate": res_date,
            "isToday": is_today,
            "teachingWeek": teaching_week,
            "dayOfWeek": day_of_week,
            "currentRealtimeSession": cur_realtime_session,
            "selectedSession": session,
            "selectedTimeSlot": time_slot,
            "targetSessions": target_sessions,
            "targetLabel": target_label,
            "targetFreeCount": target_free_count,
            "totalClassrooms": snapshot["totalClassrooms"],
            "freeNowCount": free_now_count,
            "freeAllDayCount": snapshot["freeAllDayCount"],
            "campuses": self.SCU_CAMPUS_DICT,
            "buildings": b_list,
            "timetable": timetable,
            "classrooms": classroom_items,
        }

    @staticmethod
    def score_to_gpa(score: float) -> float:
        """四川大学官方本科标准 4.0 制分数折算 GPA 模型（与 calculate_gpa / get_grades 完全对齐）"""
        if score >= 90:
            return 4.0
        if score >= 85:
            return 3.7
        if score >= 82:
            return 3.3
        if score >= 78:
            return 3.0
        if score >= 75:
            return 2.7
        if score >= 72:
            return 2.3
        if score >= 68:
            return 2.0
        if score >= 64:
            return 1.5
        if score >= 60:
            return 1.0
        return 0.0

    @staticmethod
    def _infer_default_course_credit(course_name: str, is_required: bool = True) -> float:
        """在培养方案树节点未提供学分时，按川大常见通识/体育课程规律推断默认学分"""
        norm = SCUUrpClient._normalize_course_name(course_name)
        if SCUUrpClient._is_pe_course(norm):
            return 1.0
        if "形势与政策" in norm:
            return 0.5
        if any(k in norm for k in _FIVE_HISTORIES_KEYWORDS):
            return 1.0
        return 2.0 if not is_required else 2.0

    def _fetch_course_credit_from_info2(self, fajhh: str, course_code: str) -> Optional[float]:
        """按需从培养方案详情页 info2 提取单门课程真实学分（异常时静默返回 None）"""
        if not fajhh or not course_code:
            return None
        try:
            resp = self.request(
                "GET",
                f"/student/comprehensiveQuery/search/trainProgram/info2/{fajhh}@{course_code}",
                timeout=4,
            )
            if resp.status_code != 200:
                return None
            ct = (resp.headers.get("Content-Type") or "").lower()
            if "json" in ct:
                payload = resp.json()
                jhkc = payload.get("jhkc") if isinstance(payload, dict) else None
                for container in (jhkc, payload):
                    if isinstance(container, dict):
                        for k in ("xf", "XF", "credit", "unit"):
                            val = container.get(k)
                            if val not in (None, ""):
                                return float(val)
            m_xf = _RE_CREDIT_IN_TEXT.search(resp.text or "")
            if m_xf:
                return float(m_xf.group(1))
        except Exception:
            pass
        return None

    def _score_program_record(self, rec: Dict[str, Any], major: str, college: str) -> int:
        """为培养方案候选记录打分择优，优先本专业主方案、避免误匹配辅修/拔尖/合作办学"""
        famc = str(rec.get("FAMC") or "")
        zym = str(rec.get("ZYM") or "")
        xsm = str(rec.get("XSM") or rec.get("XYMC") or "")
        if major not in famc and major not in zym:
            return -999
        score = 0
        if zym.strip() == major:
            score += 100
        elif major in zym:
            score += 60
        if major in famc:
            score += 50
        if college and (college in xsm or college in famc):
            score += 30
        for special_kw in ("辅修", "双学位", "拔尖", "强基", "中外", "合作", "微专业", "实验班"):
            if special_kw in famc and special_kw not in major:
                score -= 40
        return score

    @staticmethod
    def _cn_or_digit_to_int(token: str) -> int:
        if not token:
            return 0
        t = token.strip()
        if t.isdigit():
            return int(t)
        return _CN_NUM_MAP.get(t, 0)

    @staticmethod
    def _parse_min_credits_from_text(text: str) -> float:
        if not text:
            return 0.0
        m = _RE_GROUP_MIN_CREDITS.search(text)
        if not m:
            return 0.0
        raw = m.group(1) or m.group(2)
        try:
            return float(raw) if raw else 0.0
        except (ValueError, TypeError):
            return 0.0

    @classmethod
    def _parse_min_count_from_text(cls, text: str) -> int:
        if not text:
            return 0
        m = _RE_GROUP_MIN_COUNT.search(text)
        if not m:
            return 0
        raw = m.group(1) or m.group(2)
        return cls._cn_or_digit_to_int(raw)

    @classmethod
    def _is_choice_group_name(cls, name: str) -> bool:
        if not name:
            return False
        if any(kw in name for kw in ("选修", "限选", "任选", "选择性", "选一", "多选", "五史", "四史")):
            return True
        return bool(_RE_GROUP_MIN_COUNT.search(name))

    @staticmethod
    def _extract_js_array_literal(html_text: str, var_name: str = "zNodes") -> Optional[str]:
        """从 HTML 内联脚本中安全提取 JS 数组字面量（支持字符串内的括号与转义字符）"""
        if not html_text:
            return None
        m = re.search(rf'\b{re.escape(var_name)}\s*=\s*\[', html_text)
        if not m:
            return None
        start = m.end() - 1
        depth = 0
        in_str: Optional[str] = None
        escaped = False
        n = len(html_text)
        for i in range(start, n):
            ch = html_text[i]
            if in_str is not None:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == in_str:
                    in_str = None
                continue
            if ch in ('"', "'"):
                in_str = ch
            elif ch == "[":
                depth += 1
            elif ch == "]":
                depth -= 1
                if depth == 0:
                    return html_text[start : i + 1]
        return None

    def _fetch_group_meta_from_info1(self, info1_path: str) -> Optional[Dict[str, Any]]:
        """按需从培养方案课组详情 info1 读取官方最低学分 (zsxf) 与最低门数 (zsms)"""
        if not info1_path or not self.is_logged_in:
            return None
        try:
            resp = self.request("GET", info1_path, timeout=4)
            if resp.status_code != 200 or "json" not in (resp.headers.get("Content-Type") or "").lower():
                return None
            payload = resp.json()
            kz = payload.get("kz") if isinstance(payload, dict) else None
            if not isinstance(kz, dict):
                return None
            min_cred = 0.0
            for k in ("zsxf", "yqzxf", "zdyqzxf"):
                val = kz.get(k)
                if val not in (None, ""):
                    try:
                        min_cred = max(min_cred, float(val))
                    except (ValueError, TypeError):
                        pass
            min_cnt = 0
            zsms = kz.get("zsms")
            if zsms not in (None, ""):
                try:
                    min_cnt = max(0, int(float(zsms)))
                except (ValueError, TypeError):
                    pass
            return {
                "name": str(kz.get("kzm") or "").strip(),
                "minCredits": min_cred,
                "minCount": min_cnt,
            }
        except Exception:
            return None

    @classmethod
    def _parse_plan_completion_html(cls, html_text: str) -> Optional[Dict[str, Any]]:
        """解析 URP「培养方案完成情况」页面内嵌 zNodes：提取权威课组、最低学分、已修状态与真实学分"""
        arr_literal = cls._extract_js_array_literal(html_text, "zNodes")
        if not arr_literal:
            return None
        try:
            nodes = json.loads(arr_literal.replace(r"\/", "/"))
        except Exception:
            return None
        if not isinstance(nodes, list) or not nodes:
            return None

        nodes_by_id: Dict[str, Dict[str, Any]] = {}
        parent_ids = set()
        for node in nodes:
            if not isinstance(node, dict):
                continue
            nid = node.get("id")
            if nid is not None:
                nodes_by_id[str(nid)] = node
            pid = node.get("pId")
            if pid not in (None, "", "-1", -1):
                parent_ids.add(str(pid))

        group_meta: Dict[str, Dict[str, Any]] = {}
        raw_course_items: List[Dict[str, Any]] = []

        for node in nodes:
            if not isinstance(node, dict):
                continue
            nid = str(node.get("id") or "")
            pid = node.get("pId")
            group_id = str(pid) if pid not in (None, "", "-1", -1) else ""
            raw_html = str(node.get("name") or "")
            clean_text = html.unescape(_RE_HTML_TAG.sub("", raw_html)).replace("\xa0", " ").strip()
            if not clean_text:
                continue

            flag_type = str(node.get("flagType") or "").strip()
            m_course = _RE_PLAN_COMPLETION_COURSE.match(clean_text)
            is_group_node = (
                flag_type == "002"
                or ("最低修读学分" in clean_text)
                or (nid in parent_ids)
                or (not m_course and any(ic in raw_html for ic in ("fa-check-square-o", "fa-book", "fa-kz", "fa-folder")))
            )

            if is_group_node:
                display_name = _RE_GROUP_STATS_TAIL.sub("", clean_text).strip()
                min_credits = cls._parse_min_credits_from_text(clean_text)
                min_count = cls._parse_min_count_from_text(display_name)
                m_passed_cred = _RE_GROUP_PASSED_CREDITS.search(clean_text)
                m_passed_cnt = _RE_GROUP_PASSED_COUNT.search(clean_text)
                m_req_unread = _RE_GROUP_REQ_UNREAD.search(clean_text)

                passed_cred = float(m_passed_cred.group(1)) if m_passed_cred else 0.0
                passed_cnt = int(m_passed_cnt.group(1)) if m_passed_cnt else 0
                req_unread = int(m_req_unread.group(1)) if m_req_unread else None
                official_completed = ("fa-check-square-o" in raw_html) or ("已完成" in raw_html)
                is_five_hist = any(kw in display_name for kw in ("五史", "四史")) or ("选择性思政" in display_name)
                is_choice = cls._is_choice_group_name(display_name) or min_count > 0

                group_meta[nid] = {
                    "id": nid,
                    "parentId": group_id,
                    "name": display_name,
                    "displayName": display_name,
                    "fullDisplayName": display_name,
                    "minCredits": min_credits,
                    "minCount": min_count,
                    "officialPassedCredits": passed_cred,
                    "officialPassedCount": passed_cnt,
                    "officialReqUnread": req_unread,
                    "officialCompleted": official_completed,
                    "isChoiceGroup": is_choice,
                    "isElectiveGroup": is_choice,
                    "isFiveHistoriesGroup": is_five_hist,
                    "hasChildGroup": False,
                }
            elif m_course:
                course_code = m_course.group(1).strip()
                c_name = m_course.group(2).strip()
                bracket_meta = m_course.group(3).strip()
                tail_meta = (m_course.group(4) or "").strip()

                parsed_credit: Optional[float] = None
                m_cred = _RE_CREDIT_IN_TEXT.search(bracket_meta)
                if m_cred:
                    try:
                        parsed_credit = float(m_cred.group(1))
                    except (ValueError, TypeError):
                        pass

                suggested_term = ""
                if "," in bracket_meta:
                    parts = [p.strip() for p in bracket_meta.split(",") if p.strip()]
                    term_parts = [p for p in parts if "学分" not in p]
                    if term_parts:
                        suggested_term = term_parts[0]

                official_passed = ("fa-smile-o" in raw_html and "green" in raw_html)
                official_failed = ("fa-frown-o" in raw_html) or ("red" in raw_html and not official_passed)

                explicit_req: Optional[bool] = None
                if "必修" in tail_meta:
                    explicit_req = True
                elif any(k in tail_meta for k in ("选修", "限选", "任选")):
                    explicit_req = False

                raw_course_items.append({
                    "name": c_name,
                    "normName": cls._normalize_course_name(c_name),
                    "baseName": cls._extract_course_base_name(c_name),
                    "courseCode": course_code,
                    "credit": parsed_credit,
                    "explicitReq": explicit_req,
                    "groupId": group_id,
                    "suggestedTerm": suggested_term,
                    "officialPassed": official_passed,
                    "officialFailed": official_failed,
                })

        if not raw_course_items and not group_meta:
            return None

        # 标记有子课组的父级容器并构造清晰的层级展示名（如 "学科基础课 · 选修"）
        for g in group_meta.values():
            pid_str = g.get("parentId") or ""
            if pid_str and pid_str in group_meta:
                group_meta[pid_str]["hasChildGroup"] = True
                p_name = group_meta[pid_str].get("displayName") or ""
                d_name = g.get("displayName") or ""
                if p_name and d_name in ("必修", "选修", "限选", "任选", "必选"):
                    g["fullDisplayName"] = f"{p_name} · {d_name}"

        # 统计每个直接父组下未带官方已通过标记的课程数，用于精准推断课程必修/选修性质
        group_unread_counts: Dict[str, int] = {}
        for item in raw_course_items:
            if not item["officialPassed"]:
                gid = item["groupId"]
                group_unread_counts[gid] = group_unread_counts.get(gid, 0) + 1

        def _find_root_category(start_gid: str) -> str:
            cur_id = start_gid
            visited = set()
            last_name = "专业课程"
            while cur_id and cur_id not in visited:
                visited.add(cur_id)
                g_cur = group_meta.get(cur_id)
                if not g_cur:
                    break
                last_name = g_cur.get("displayName") or last_name
                next_pid = g_cur.get("parentId") or ""
                if not next_pid:
                    return last_name
                cur_id = next_pid
            return last_name

        tree_courses: List[Dict[str, Any]] = []
        for item in raw_course_items:
            gid = item["groupId"]
            g_info = group_meta.get(gid, {})
            group_name = g_info.get("fullDisplayName") or g_info.get("displayName") or ""

            if item["explicitReq"] is not None:
                is_req = item["explicitReq"]
            else:
                req_unread = g_info.get("officialReqUnread")
                unread_cnt = group_unread_counts.get(gid, 0)
                if req_unread == 0:
                    is_req = False
                elif req_unread is not None and unread_cnt > 0 and req_unread >= unread_cnt:
                    is_req = True
                elif any(k in group_name for k in ("选修", "限选", "任选")):
                    is_req = False
                elif "必修" in group_name:
                    is_req = True
                else:
                    is_req = False

            tree_courses.append({
                "name": item["name"],
                "normName": item["normName"],
                "baseName": item["baseName"],
                "courseCode": item["courseCode"],
                "credit": item["credit"],
                "isRequired": is_req,
                "category": _find_root_category(gid),
                "groupId": gid,
                "groupName": group_name,
                "suggestedTerm": item["suggestedTerm"],
                "officialPassed": item["officialPassed"],
                "officialFailed": item["officialFailed"],
                "isFiveHistories": cls._is_five_histories_course(item["name"], group_name),
            })

        # 提取页面顶部总要求学分（优先正文显式字段，其次顶层课组最低学分之和）
        req_total_credits: Optional[float] = None
        plain_body = re.sub(r'<script[\s\S]*?</script>', ' ', html_text, flags=re.I)
        plain_body = re.sub(r'<style[\s\S]*?</style>', ' ', plain_body, flags=re.I)
        plain_body = html.unescape(_RE_HTML_TAG.sub(' ', plain_body))
        m_tot = _RE_TOTAL_REQ_CREDITS.search(plain_body)
        if m_tot:
            try:
                val = float(m_tot.group(1))
                if val >= 60:
                    req_total_credits = val
            except (ValueError, TypeError):
                pass
        if req_total_credits is None:
            top_sum = sum(
                float(g.get("minCredits") or 0.0)
                for g in group_meta.values()
                if not g.get("parentId")
            )
            if top_sum >= 60:
                req_total_credits = round(top_sum, 1)

        return {
            "treeCourses": tree_courses,
            "groupMeta": group_meta,
            "requiredTotalCredits": req_total_credits,
        }

    def _fetch_plan_completion(self) -> Optional[Dict[str, Any]]:
        """获取并解析个人「培养方案完成情况」页面（未登录态静默返回 None 以走降级路径）"""
        if not self.is_logged_in:
            return None
        try:
            resp = self.request("GET", "/student/integratedQuery/planCompletion/index", timeout=8)
            return self._parse_plan_completion_html(resp.text or "")
        except Exception:
            return None

    @classmethod
    def _parse_program_tree(cls, tree: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], Dict[str, Dict[str, Any]]]:
        """完整解析培养方案树：提取课程号、真实学分、多级分组及其最低修读学分/门数约束"""
        nodes_by_id: Dict[str, Dict[str, Any]] = {}
        parent_ids = set()
        for node in tree:
            if not isinstance(node, dict):
                continue
            nid = node.get("id")
            if nid is not None:
                nodes_by_id[str(nid)] = node
            pid = node.get("pId")
            if pid not in (None, "", "-1", -1):
                parent_ids.add(str(pid))

        group_meta: Dict[str, Dict[str, Any]] = {}
        for nid, node in nodes_by_id.items():
            raw_g_name = html.unescape(_RE_HTML_TAG.sub("", str(node.get("name") or ""))).replace("\xa0", " ").strip()
            display_name = _RE_GROUP_STATS_TAIL.sub("", raw_g_name).strip()
            url_path = str(node.get("urlPath") or "")
            min_credits = 0.0
            for k in ("yqzxf", "zdyqzxf", "zsxf", "minCredit", "xf", "XF"):
                val = node.get(k)
                if val not in (None, ""):
                    try:
                        min_credits = max(min_credits, float(val))
                    except (ValueError, TypeError):
                        pass
            if min_credits <= 0:
                min_credits = cls._parse_min_credits_from_text(raw_g_name)

            min_count = cls._parse_min_count_from_text(display_name)
            p_id = node.get("pId")
            parent_id = str(p_id) if p_id not in (None, "", "-1", -1) else ""
            is_choice = cls._is_choice_group_name(display_name) or min_count > 0

            group_meta[nid] = {
                "id": nid,
                "parentId": parent_id,
                "name": display_name,
                "displayName": display_name,
                "fullDisplayName": display_name,
                "info1Path": url_path if "/info1/" in url_path else "",
                "minCredits": min_credits,
                "minCount": min_count,
                "officialPassedCredits": 0.0,
                "officialPassedCount": 0,
                "officialCompleted": False,
                "isChoiceGroup": is_choice,
                "isElectiveGroup": is_choice,
                "isFiveHistoriesGroup": any(kw in display_name for kw in ("五史", "四史")) or ("选择性思政" in display_name),
                "hasChildGroup": False,
            }

        for g in group_meta.values():
            pid_str = g.get("parentId") or ""
            if pid_str and pid_str in group_meta:
                group_meta[pid_str]["hasChildGroup"] = True
                p_name = group_meta[pid_str].get("displayName") or ""
                d_name = g.get("displayName") or ""
                if p_name and d_name in ("必修", "选修", "限选", "任选", "必选"):
                    g["fullDisplayName"] = f"{p_name} · {d_name}"

        def _find_root_category(start_pid: Any) -> str:
            cur_id = str(start_pid) if start_pid is not None else ""
            visited = set()
            last_name = "专业课程"
            while cur_id and cur_id != "-1" and cur_id not in visited:
                visited.add(cur_id)
                cur_node = nodes_by_id.get(cur_id)
                if not cur_node:
                    break
                last_name = _RE_HTML_TAG.sub("", str(cur_node.get("name") or "")).strip() or last_name
                next_pid = cur_node.get("pId")
                if next_pid in (-1, "-1", None, ""):
                    return last_name
                cur_id = str(next_pid)
            return last_name

        tree_courses: List[Dict[str, Any]] = []
        for node in tree:
            if not isinstance(node, dict):
                continue
            nid = str(node.get("id") or "")
            raw_html = str(node.get("name") or "")
            url_path = str(node.get("urlPath") or "")
            if "@" not in url_path:
                continue
            # 彻底过滤课组目录节点（info1 / fa-kz / 非叶子父节点），防止被当成待修课程
            if "/info1/" in url_path or "fa-kz" in raw_html or nid in parent_ids:
                continue

            raw_name = html.unescape(_RE_HTML_TAG.sub("", raw_html)).replace("\xa0", " ").strip()
            course_code = url_path.split("@", 1)[1].split("?", 1)[0].strip()

            # 解析学分（优先节点字段 -> 文本提取 -> 暂留 None 待后续补全/推断）
            parsed_credit: Optional[float] = None
            for k in ("xf", "XF", "credit", "unit"):
                val = node.get(k)
                if val not in (None, ""):
                    try:
                        parsed_credit = float(val)
                        break
                    except (ValueError, TypeError):
                        pass
            if parsed_credit is None:
                m_c = _RE_CREDIT_IN_TEXT.search(raw_name)
                if m_c:
                    try:
                        parsed_credit = float(m_c.group(1))
                    except (ValueError, TypeError):
                        pass

            c_name = _RE_COURSE_CODE_PREFIX.sub("", raw_name)
            c_name = _RE_COURSE_PROP_TAIL.sub("", c_name)
            c_name = _RE_PARENS_CREDIT.sub("", c_name)
            c_name = _RE_CREDIT_IN_TEXT.sub("", c_name)
            c_name = _RE_EMPTY_PARENS.sub("", c_name).strip(" \t\r\n-")
            if not c_name:
                continue

            p_id = node.get("pId")
            group_id = str(p_id) if p_id is not None else ""
            g_info = group_meta.get(group_id, {})
            group_name = g_info.get("fullDisplayName") or g_info.get("name", "")
            category = _find_root_category(p_id)
            is_req = ("必修" in raw_name) and not ("限选" in raw_name or "任选" in raw_name)

            tree_courses.append({
                "name": c_name,
                "normName": cls._normalize_course_name(c_name),
                "baseName": cls._extract_course_base_name(c_name),
                "courseCode": course_code,
                "credit": parsed_credit,
                "isRequired": is_req,
                "category": category,
                "groupId": group_id,
                "groupName": group_name,
                "suggestedTerm": "",
                "officialPassed": False,
                "officialFailed": False,
                "isFiveHistories": cls._is_five_histories_course(c_name, group_name),
            })

        return tree_courses, group_meta

    def get_study_plan(
        self,
        grades_data: Optional[Dict[str, Any]] = None,
        schedule_data: Optional[Dict[str, Any]] = None,
        force_refresh: bool = False,
    ) -> Dict[str, Any]:
        """
        获取学生个人培养方案完成度全景与均分测算模型数据（并行拉取成绩与课表 + 优先解析培养方案完成情况 + N选1/课组自动达标剔除）
        支持由上层路由器传入已命中的 grades_data / schedule_data 缓存，避免重复远程爬网。
        """
        # 1. 并行获取成绩与课表（当调用方未传入缓存数据时）
        if grades_data is None and schedule_data is None:
            def _safe_sched():
                try:
                    return self.get_schedule()
                except Exception:
                    return None

            with concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="urp_plan") as pool:
                f_grades = pool.submit(self.get_grades)
                f_sched = pool.submit(_safe_sched)
                grades_res = f_grades.result()
                sched_res = f_sched.result()
        else:
            grades_res = grades_data if grades_data is not None else self.get_grades()
            if schedule_data is not None:
                sched_res = schedule_data
            else:
                try:
                    sched_res = self.get_schedule()
                except Exception:
                    sched_res = None

        raw_grades = grades_res.get("grades", [])

        # 若外部传入的数据未带 isRetakeReplaced 标记，先在本地按课程号/规范化名择优去重，确保基准统计一致性
        effective_grade_records: List[Dict[str, Any]] = []
        if raw_grades and all("isRetakeReplaced" in g for g in raw_grades if isinstance(g, dict)):
            effective_grade_records = [g for g in raw_grades if isinstance(g, dict) and not g.get("isRetakeReplaced")]
        else:
            grouped: Dict[str, List[Dict[str, Any]]] = {}
            for g in raw_grades:
                if not isinstance(g, dict):
                    continue
                cno = str(g.get("courseNumber") or "").strip()
                if not cno:
                    raw_code = str(g.get("code") or "").strip()
                    cno = raw_code.split("_", 1)[0].strip() if raw_code else ""
                dk = cno if cno else self._normalize_course_name(g.get("name", ""))
                score_str = str(g.get("rawScore") or g.get("score") or "")
                djm = str(g.get("gradeLevel") or "")
                gpa_tmp = float(g["gpa"]) if g.get("gpa") is not None else self.calculate_gpa(score_str, djm)
                enriched = {
                    **g,
                    "courseNumber": cno,
                    "gpa": gpa_tmp,
                    "isPassed": g["isPassed"] if "isPassed" in g else self._is_grade_passed(score_str, djm, gpa_tmp, str(g.get("unpassReason") or "")),
                }
                grouped.setdefault(dk, []).append(enriched)
            for grp in grouped.values():
                effective_grade_records.append(max(grp, key=self._grade_rank_key))

        total_weighted_score = 0.0
        total_credit = 0.0
        passed_credit = 0.0
        req_weighted_score = 0.0
        req_credit = 0.0
        total_weighted_gpa = 0.0
        req_weighted_gpa = 0.0

        completed_courses = []
        completed_codes = set()
        completed_norm_names = set()
        completed_base_names = set()
        failed_codes = set()
        failed_norm_names = set()
        pe_completed_records: List[Tuple[str, str]] = []
        pe_in_progress_records: List[Tuple[str, str]] = []
        has_taken_five_histories = False
        five_hist_taken_names: List[str] = []

        for g in effective_grade_records:
            name = str(g.get("name") or "").strip()
            norm_name = self._normalize_course_name(name)
            base_name = self._extract_course_base_name(name)
            cno = str(g.get("courseNumber") or "").strip()
            if not cno:
                raw_code = str(g.get("code") or "").strip()
                cno = raw_code.split("_", 1)[0].strip() if raw_code else ""

            credit = _safe_float(g.get("credit"), 0.0)
            is_req = bool(g.get("isRequired"))

            try:
                score_val = float(g.get("rawScore") or g.get("score") or 0)
            except Exception:
                score_val = 75.0

            gpa_val = float(g["gpa"]) if g.get("gpa") is not None else self.score_to_gpa(score_val)
            is_passed = g["isPassed"] if "isPassed" in g else self._is_grade_passed(
                str(g.get("rawScore") or g.get("score") or ""),
                str(g.get("gradeLevel") or ""),
                gpa_val,
                str(g.get("unpassReason") or ""),
            )

            total_weighted_score += score_val * credit
            total_credit += credit
            total_weighted_gpa += gpa_val * credit
            if is_req:
                req_weighted_score += score_val * credit
                req_credit += credit
                req_weighted_gpa += gpa_val * credit

            if is_passed:
                passed_credit += credit
                if cno:
                    completed_codes.add(cno)
                if norm_name:
                    completed_norm_names.add(norm_name)
                if base_name:
                    completed_base_names.add(base_name)
                if self._is_pe_course(name):
                    pe_completed_records.append((f"grade:{cno or norm_name}:{g.get('term', '')}", base_name))
                if self._is_five_histories_course(name):
                    has_taken_five_histories = True
                    if name and name not in five_hist_taken_names:
                        five_hist_taken_names.append(name)
            else:
                if cno:
                    failed_codes.add(cno)
                if norm_name:
                    failed_norm_names.add(norm_name)

            completed_courses.append({
                "id": f"comp-{len(completed_courses)}",
                "name": name,
                "courseNumber": cno,
                "credit": credit,
                "score": score_val,
                "gradeLevel": g.get("gradeLevel", ""),
                "property": g.get("property", "必修" if is_req else "选修"),
                "isRequired": is_req,
                "isPassed": bool(is_passed),
                "status": "COMPLETED" if is_passed else "FAILED",
                "term": g.get("term", ""),
                "gpa": gpa_val,
            })

        base_overall_avg = round(total_weighted_score / total_credit, 2) if total_credit > 0 else 0.0
        base_req_avg = round(req_weighted_score / req_credit, 2) if req_credit > 0 else 0.0
        base_overall_gpa = round(total_weighted_gpa / total_credit, 2) if total_credit > 0 else 0.0
        base_req_gpa = round(req_weighted_gpa / req_credit, 2) if req_credit > 0 else 0.0

        # 2. 整理当前进行中修读课程（课表）
        in_progress_courses: List[Dict[str, Any]] = []
        in_progress_codes = set()
        in_progress_norm_names = set()
        in_progress_base_names = set()
        if sched_res:
            for c in sched_res.get("courses", []):
                c_name = str(c.get("name") or "").strip()
                c_num = str(c.get("courseNumber") or "").strip()
                c_norm = self._normalize_course_name(c_name)
                c_base = self._extract_course_base_name(c_name)

                # 仅当课程号相同、完整规范化名相同，或（非泛化“体育”且课表无子项括号时）主干名相同时，才视为同一门已通过课程；
                # 避免《大学体育(游泳)》已修导致在读的《体育(羽毛球)》被误吞并
                already_passed = bool(
                    (c_num and c_num in completed_codes)
                    or (c_norm and c_norm in completed_norm_names)
                    or (c_base and c_base != "体育" and "(" not in c_norm and c_base in completed_base_names)
                )
                if not already_passed:
                    credit = _safe_float(c.get("credit"), 2.0)
                    prop = str(c.get("property") or "必修")
                    is_req = ("必修" in prop)
                    if c_num:
                        in_progress_codes.add(c_num)
                    if c_norm:
                        in_progress_norm_names.add(c_norm)
                    if c_base:
                        in_progress_base_names.add(c_base)
                    if self._is_pe_course(c_name):
                        pe_in_progress_records.append((f"prog:{c_num or c_norm}", c_base))
                    if self._is_five_histories_course(c_name):
                        has_taken_five_histories = True
                        if c_name and c_name not in five_hist_taken_names:
                            five_hist_taken_names.append(c_name)

                    in_progress_courses.append({
                        "id": f"prog-{len(in_progress_courses)}",
                        "name": c_name,
                        "courseNumber": c_num,
                        "credit": credit,
                        "score": 85.0,
                        "gradeLevel": "B+",
                        "property": prop,
                        "isRequired": is_req,
                        "status": "IN_PROGRESS",
                        "term": "当前在读学期",
                        "gpa": self.score_to_gpa(85.0),
                    })

        # 构建体育课编号精确命中集合与无编号泛体育课计数兜底（区分已通过与在读）
        completed_pe_numbers = set()
        in_progress_pe_numbers = set()
        seen_pe_keys = set()
        unnumbered_comp_pe = 0
        for pe_key, pe_base in pe_completed_records:
            if pe_key in seen_pe_keys:
                continue
            seen_pe_keys.add(pe_key)
            m_pe = _RE_PE_NORMALIZE.match(pe_base)
            pe_num = (m_pe.group(1) or m_pe.group(2)) if m_pe else None
            if pe_num and pe_num.isdigit():
                completed_pe_numbers.add(int(pe_num))
            else:
                unnumbered_comp_pe += 1
        for slot in (1, 2, 3, 4):
            if unnumbered_comp_pe <= 0:
                break
            if slot not in completed_pe_numbers:
                completed_pe_numbers.add(slot)
                unnumbered_comp_pe -= 1

        unnumbered_prog_pe = 0
        for pe_key, pe_base in pe_in_progress_records:
            if pe_key in seen_pe_keys:
                continue
            seen_pe_keys.add(pe_key)
            m_pe = _RE_PE_NORMALIZE.match(pe_base)
            pe_num = (m_pe.group(1) or m_pe.group(2)) if m_pe else None
            if pe_num and pe_num.isdigit():
                n_val = int(pe_num)
                if n_val not in completed_pe_numbers:
                    in_progress_pe_numbers.add(n_val)
            else:
                unnumbered_prog_pe += 1
        for slot in (1, 2, 3, 4):
            if unnumbered_prog_pe <= 0:
                break
            if slot not in completed_pe_numbers and slot not in in_progress_pe_numbers:
                in_progress_pe_numbers.add(slot)
                unnumbered_prog_pe -= 1

        # 3. 提取方案大纲与待修读课程（优先复用 get_schedule 已解析的学院/专业）
        with self._cache_lock:
            college = self._cached_college
            major = self._cached_major

        grade_year = self.username[:4] if len(self.username) >= 4 and self.username[:4].isdigit() else ""
        program_name = f"{major}培养方案" if major else "本科培养方案"
        required_total_credit = 165.0

        pending_courses: List[Dict[str, Any]] = []
        satisfied_courses: List[Dict[str, Any]] = []
        course_groups: List[Dict[str, Any]] = []
        data_source = "none"
        plan_fetch_warning = ""

        try:
            if not major:
                try:
                    schedule_page = self.request("GET", "/student/personalSenate/giveLessonInfo/thisSemesterSchedule/weekLySchedule").text
                    col_m = _RE_COLLEGE.search(schedule_page)
                    maj_m = _RE_MAJOR.search(schedule_page)
                    if col_m:
                        college = col_m.group(1).strip()
                    if maj_m:
                        major = maj_m.group(1).strip()
                        program_name = f"{major}培养方案"
                    if college or major:
                        with self._cache_lock:
                            self._cached_college = college
                            self._cached_major = major
                except Exception:
                    pass

            tree_courses: List[Dict[str, Any]] = []
            group_meta: Dict[str, Dict[str, Any]] = {}
            matched_fajhh = ""

            # 3A. 优先拉取教务处权威「培养方案完成情况」页面
            plan_comp = self._fetch_plan_completion()
            if plan_comp and (plan_comp.get("treeCourses") or plan_comp.get("groupMeta")):
                tree_courses = plan_comp.get("treeCourses") or []
                group_meta = plan_comp.get("groupMeta") or {}
                if plan_comp.get("requiredTotalCredits"):
                    required_total_credit = float(plan_comp["requiredTotalCredits"])
                data_source = "planCompletion"
            elif major:
                # 3B. 降级路径：trainProgram/load + trainProgram/detail
                prog_key = (grade_year, major)
                prog_cached = None
                if not force_refresh:
                    with self._cache_lock:
                        ent = self._program_cache.get(prog_key)
                        if ent is not None and (time.monotonic() - ent[0]) <= 1800.0:
                            prog_cached = ent[1]

                if prog_cached is not None:
                    if len(prog_cached) >= 5:
                        required_total_credit, program_name, tree_courses, matched_fajhh, group_meta = prog_cached[:5]
                    else:
                        required_total_credit, program_name, tree_courses = prog_cached[:3]
                    data_source = "trainProgramCache"
                else:
                    def _post_with_epoch_retry(path: str, payload: Dict[str, Any]):
                        epoch_before = self._auth_epoch
                        resp_raw = self.session.post(
                            f"{self.BASE_URL}{path}",
                            data=payload,
                            headers=self.headers,
                            timeout=(3.05, 8.0),
                        )
                        if self._is_auth_expired_response(resp_raw):
                            reauth_cb = self.sso_reauth_callback
                            if not self.password and callable(reauth_cb):
                                with self._session_lock:
                                    already_refreshed = (self._auth_epoch != epoch_before and self.is_logged_in)
                                if not already_refreshed:
                                    try:
                                        reauth_cb(epoch_before)
                                    except TypeError:
                                        reauth_cb()
                            elif self.password:
                                with self._session_lock:
                                    if not (self._auth_epoch != epoch_before and self.is_logged_in):
                                        self._login_unlocked()
                            resp_raw = self.session.post(
                                f"{self.BASE_URL}{path}",
                                data=payload,
                                headers=self.headers,
                                timeout=(3.05, 8.0),
                            )
                        if hasattr(resp_raw, "raise_for_status"):
                            resp_raw.raise_for_status()
                        return resp_raw

                    resp_load_raw = _post_with_epoch_retry(
                        "/student/comprehensiveQuery/search/trainProgram/load",
                        {"pageNum": 1, "pageSize": 500, "nj": grade_year},
                    )
                    resp_load = _as_dict(_parse_json_safe(resp_load_raw, "培养方案列表接口"))

                    records = _as_list(_as_dict(resp_load.get("data")).get("records"))
                    best_score = -1
                    for rec in records:
                        if not isinstance(rec, dict):
                            continue
                        sc = self._score_program_record(rec, major, college)
                        if sc > best_score:
                            best_score = sc
                            matched_fajhh = rec.get("FAJHH") or ""
                            program_name = rec.get("FAMC") or program_name

                    if matched_fajhh:
                        resp_detail_raw = _post_with_epoch_retry(
                            "/student/comprehensiveQuery/search/trainProgram/detail",
                            {"fajhh": matched_fajhh, "lx": "1"},
                        )
                        resp_detail = _as_dict(_parse_json_safe(resp_detail_raw, "培养方案详情接口"))

                        jh = _as_dict(resp_detail.get("jhFajhb"))
                        required_total_credit = _safe_float(jh.get("yqzxf"), 165.0)
                        tree = _as_list(resp_detail.get("treeList"))
                        tree_courses, group_meta = self._parse_program_tree(tree)

                        # 若在线且存在缺失学分/门数约束的 info1 课组，按需补全官方最低修读学分/门数
                        if self.is_logged_in:
                            info1_budget = 15
                            used_gids = {tc.get("groupId") for tc in tree_courses if tc.get("groupId")}
                            for gid in used_gids:
                                if info1_budget <= 0:
                                    break
                                gm = group_meta.get(gid)
                                if gm and gm.get("info1Path") and gm.get("minCredits", 0) <= 0 and gm.get("minCount", 0) <= 0:
                                    info1_budget -= 1
                                    info1_data = self._fetch_group_meta_from_info1(gm["info1Path"])
                                    if info1_data:
                                        if info1_data["minCredits"] > 0:
                                            gm["minCredits"] = info1_data["minCredits"]
                                        if info1_data["minCount"] > 0:
                                            gm["minCount"] = info1_data["minCount"]
                                        if info1_data["minCount"] > 0:
                                            gm["isChoiceGroup"] = True
                                            gm["isElectiveGroup"] = True

                        with self._cache_lock:
                            self._program_cache[prog_key] = (
                                time.monotonic(),
                                (required_total_credit, program_name, tree_courses, matched_fajhh, group_meta),
                            )
                        data_source = "trainProgram"

            if tree_courses or group_meta:
                def _match_course_status(tc: Dict[str, Any]) -> str:
                    c_code = tc.get("courseCode") or ""
                    c_norm = tc.get("normName") or self._normalize_course_name(tc.get("name", ""))
                    c_base = tc.get("baseName") or self._extract_course_base_name(tc.get("name", ""))
                    is_local_failed = bool(
                        (c_code and c_code in failed_codes)
                        or (c_norm and c_norm in failed_norm_names)
                    )

                    # 1) 本地已通过成绩精确匹配
                    if (
                        (c_code and c_code in completed_codes)
                        or (c_norm and c_norm in completed_norm_names)
                        or (c_base and c_base in completed_base_names)
                    ):
                        return "COMPLETED"
                    if self._is_pe_course(c_base):
                        m_pe = _RE_PE_NORMALIZE.match(c_base)
                        if m_pe:
                            pe_n = m_pe.group(1) or m_pe.group(2)
                            if pe_n and int(pe_n) in completed_pe_numbers:
                                return "COMPLETED"
                    # 2) 官方完成情况节点自带绿色已及格标记（排除本地已知未通过）
                    if tc.get("officialPassed") and not is_local_failed:
                        return "COMPLETED"

                    # 3) 当前在读课表匹配
                    if (
                        (c_code and c_code in in_progress_codes)
                        or (c_norm and c_norm in in_progress_norm_names)
                        or (c_base and c_base in in_progress_base_names)
                    ):
                        return "IN_PROGRESS"
                    if self._is_pe_course(c_base):
                        m_pe = _RE_PE_NORMALIZE.match(c_base)
                        if m_pe:
                            pe_n = m_pe.group(1) or m_pe.group(2)
                            if pe_n and int(pe_n) in in_progress_pe_numbers:
                                return "IN_PROGRESS"

                    return "UNREAD"

                # 建立在读课程快速索引，以便回填所属课组元数据
                in_prog_by_code: Dict[str, List[Dict[str, Any]]] = {}
                in_prog_by_norm: Dict[str, List[Dict[str, Any]]] = {}
                for ipc in in_progress_courses:
                    if ipc.get("courseNumber"):
                        in_prog_by_code.setdefault(ipc["courseNumber"], []).append(ipc)
                    nm = self._normalize_course_name(ipc.get("name", ""))
                    if nm:
                        in_prog_by_norm.setdefault(nm, []).append(ipc)

                # 第一轮遍历：精确判定每门培养方案课程状态并聚合课组完成度
                group_stats: Dict[str, Dict[str, Any]] = {}
                course_statuses: List[str] = []

                for tc in tree_courses:
                    st_flag = _match_course_status(tc)
                    course_statuses.append(st_flag)
                    gid = tc.get("groupId") or ""
                    if not gid:
                        continue

                    gm = group_meta.get(gid, {})
                    tc_cred = float(
                        tc.get("credit")
                        if tc.get("credit") is not None
                        else self._infer_default_course_credit(tc["name"], tc["isRequired"])
                    )
                    gs = group_stats.setdefault(gid, {
                        "totalCourses": 0,
                        "totalCredits": 0.0,
                        "allElective": True,
                        "fiveHistCount": 0,
                        "passedCount": 0,
                        "passedCredits": 0.0,
                        "passedNames": [],
                        "inProgressCount": 0,
                        "inProgressCredits": 0.0,
                        "inProgressNames": [],
                        "omittedCount": 0,
                    })
                    gs["totalCourses"] += 1
                    gs["totalCredits"] += tc_cred
                    if tc.get("isRequired"):
                        gs["allElective"] = False
                    if tc.get("isFiveHistories"):
                        gs["fiveHistCount"] += 1

                    if st_flag == "COMPLETED":
                        gs["passedCount"] += 1
                        gs["passedCredits"] += tc_cred
                        if tc["name"] not in gs["passedNames"]:
                            gs["passedNames"].append(tc["name"])
                    elif st_flag == "IN_PROGRESS":
                        gs["inProgressCount"] += 1
                        gs["inProgressCredits"] += tc_cred
                        if tc["name"] not in gs["inProgressNames"]:
                            gs["inProgressNames"].append(tc["name"])
                        # 给在读课程补全所属课组展示名
                        disp_grp = gm.get("fullDisplayName") or gm.get("displayName") or gm.get("name") or ""
                        matched_ipcs = in_prog_by_code.get(tc.get("courseCode") or "") or in_prog_by_norm.get(tc.get("normName") or "") or []
                        for ipc in matched_ipcs:
                            ipc.setdefault("groupId", gid)
                            ipc.setdefault("groupName", disp_grp)
                            ipc.setdefault("groupDisplayName", disp_grp)

                # 预计算每个课组的“是否多选/限选达标组”与“达标方式”
                group_eval: Dict[str, Dict[str, Any]] = {}
                all_gids = list(group_meta.keys()) or list(group_stats.keys())
                for gid in all_gids:
                    gm = group_meta.get(gid, {})
                    gs = group_stats.get(gid, {
                        "totalCourses": 0,
                        "totalCredits": 0.0,
                        "allElective": False,
                        "fiveHistCount": 0,
                        "passedCount": 0,
                        "passedCredits": 0.0,
                        "passedNames": [],
                        "inProgressCount": 0,
                        "inProgressCredits": 0.0,
                        "inProgressNames": [],
                        "omittedCount": 0,
                    })
                    min_cred = float(gm.get("minCredits") or 0.0)
                    min_cnt = int(gm.get("minCount") or 0)
                    official_completed = bool(gm.get("officialCompleted"))
                    is_five_hist_group = bool(gm.get("isFiveHistoriesGroup") or gs["fiveHistCount"] >= 2)

                    eff_passed_cred = round(max(gs["passedCredits"], float(gm.get("officialPassedCredits") or 0.0)), 2)
                    eff_passed_cnt = max(gs["passedCount"], int(gm.get("officialPassedCount") or 0))
                    eff_total_cred = round(eff_passed_cred + gs["inProgressCredits"], 2)
                    eff_total_cnt = eff_passed_cnt + gs["inProgressCount"]

                    # 即使课组内课程属性为“必修”，只要满足以下任一多选特征即视为可择优达标课组
                    is_choice_group = bool(
                        gm.get("isChoiceGroup")
                        or is_five_hist_group
                        or (min_cred > 0 and gs["totalCredits"] > min_cred + 1e-6)
                        or (min_cnt > 0 and gs["totalCourses"] > min_cnt)
                        or (gs["totalCourses"] > 0 and gs["allElective"] and min_cred > 0)
                        or official_completed
                    )

                    satisfied_by: Optional[str] = None
                    if is_choice_group or is_five_hist_group:
                        if official_completed:
                            satisfied_by = "COMPLETED"
                        elif is_five_hist_group and has_taken_five_histories:
                            satisfied_by = "COMPLETED"
                        elif min_cred > 0 and eff_passed_cred >= min_cred - 1e-6:
                            satisfied_by = "COMPLETED"
                        elif min_cnt > 0 and eff_passed_cnt >= min_cnt:
                            satisfied_by = "COMPLETED"
                        elif min_cred > 0 and eff_total_cred >= min_cred - 1e-6:
                            satisfied_by = "IN_PROGRESS"
                        elif min_cnt > 0 and eff_total_cnt >= min_cnt:
                            satisfied_by = "IN_PROGRESS"

                    trigger_courses = (
                        list(gs["passedNames"]) if satisfied_by == "COMPLETED"
                        else list(dict.fromkeys(gs["passedNames"] + gs["inProgressNames"]))
                    )
                    if satisfied_by == "COMPLETED" and not trigger_courses and is_five_hist_group and five_hist_taken_names:
                        trigger_courses = list(five_hist_taken_names)

                    group_eval[gid] = {
                        "minCredits": min_cred,
                        "minCount": min_cnt,
                        "effPassedCredits": eff_passed_cred,
                        "effPassedCount": eff_passed_cnt,
                        "effTotalCredits": eff_total_cred,
                        "effTotalCount": eff_total_cnt,
                        "officialCompleted": official_completed,
                        "isChoiceGroup": is_choice_group,
                        "isFiveHistoriesGroup": is_five_hist_group,
                        "satisfiedBy": satisfied_by,
                        "triggerCourses": trigger_courses,
                    }

                # 第二轮遍历：分流未修课程 -> pendingCourses 与 satisfiedCourses（已满足要求/自动剔除）
                default_gpa_85 = self.score_to_gpa(85.0)
                info2_fetch_budget = 12
                for tc, st_flag in zip(tree_courses, course_statuses):
                    if st_flag != "UNREAD":
                        continue
                    c_name = tc["name"]
                    gid = tc.get("groupId") or ""
                    gm = group_meta.get(gid, {})
                    gev = group_eval.get(gid, {})
                    gs = group_stats.get(gid, {})

                    is_five_hist = bool(tc.get("isFiveHistories") or gev.get("isFiveHistoriesGroup"))
                    min_cred = float(gev.get("minCredits") or 0.0)
                    min_cnt = int(gev.get("minCount") or 0)
                    disp_group_name = gm.get("fullDisplayName") or gm.get("displayName") or tc.get("groupName") or ""

                    satisfied_by = gev.get("satisfiedBy")
                    trigger_courses = list(gev.get("triggerCourses") or [])
                    if is_five_hist and has_taken_five_histories and not satisfied_by:
                        satisfied_by = "COMPLETED"
                        if not trigger_courses and five_hist_taken_names:
                            trigger_courses = list(five_hist_taken_names)

                    # 解析/补全课程真实学分
                    course_credit = tc.get("credit")
                    if course_credit is None and not satisfied_by and matched_fajhh and tc.get("courseCode") and info2_fetch_budget > 0:
                        info2_fetch_budget -= 1
                        fetched_cred = self._fetch_course_credit_from_info2(matched_fajhh, tc["courseCode"])
                        if fetched_cred is not None:
                            tc["credit"] = fetched_cred
                            course_credit = fetched_cred
                    if course_credit is None:
                        course_credit = self._infer_default_course_credit(c_name, tc["isRequired"])

                    is_req = tc["isRequired"]
                    term_str = tc.get("suggestedTerm") or "后续学期"

                    if satisfied_by:
                        if gid and gs:
                            gs["omittedCount"] = gs.get("omittedCount", 0) + 1
                        trigger_text = "、".join(f"《{n}》" for n in trigger_courses[:2])
                        if len(trigger_courses) > 2:
                            trigger_text += f" 等{len(trigger_courses)}门"

                        if satisfied_by == "IN_PROGRESS":
                            if trigger_text and min_cred > 0:
                                reason = f"在读{trigger_text}，修完即满足最低 {min_cred:g} 学分要求"
                            elif trigger_text and min_cnt > 0:
                                reason = f"在读{trigger_text}，修完即满足 {min_cnt} 门要求"
                            else:
                                reason = "当前在读课程已覆盖该课组最低要求"
                        else:
                            if trigger_text and min_cred > 0:
                                reason = f"已修{trigger_text}，已满足最低 {min_cred:g} 学分要求"
                            elif trigger_text and min_cnt > 0:
                                reason = f"已修{trigger_text}，已满足 {min_cnt} 门要求"
                            elif is_five_hist:
                                reason = f"已修{trigger_text}，已满足五史任选 1 门要求" if trigger_text else "已修读其他五史/思政课程，已满足要求"
                            elif min_cred > 0:
                                reason = f"课组已达标（通过 {gev.get('effPassedCredits', 0):g} / {min_cred:g} 学分）"
                            else:
                                reason = "教务系统已标记该课组达标"

                        satisfied_courses.append({
                            "id": f"sat-{len(satisfied_courses)}",
                            "name": c_name,
                            "courseCode": tc.get("courseCode", ""),
                            "credit": float(course_credit),
                            "score": 85.0,
                            "gradeLevel": "已满足",
                            "property": "必修" if is_req else "选修",
                            "isRequired": is_req,
                            "category": tc["category"],
                            "groupId": gid,
                            "groupName": tc.get("groupName", ""),
                            "groupDisplayName": disp_group_name,
                            "groupNote": disp_group_name or "已满足课组要求",
                            "groupMinCredits": min_cred,
                            "groupMinCount": min_cnt,
                            "groupEarnedCredits": gev.get("effTotalCredits", 0.0),
                            "groupEarnedCount": gev.get("effTotalCount", 0),
                            "isChoiceGroup": True,
                            "satisfiedBy": satisfied_by,
                            "satisfiedTriggerCourses": trigger_courses,
                            "satisfiedReason": reason,
                            "status": "SATISFIED",
                            "term": term_str,
                            "gpa": default_gpa_85,
                        })
                        continue

                    # 构造未满足课组的可读提示
                    group_note = ""
                    if is_five_hist:
                        group_note = "五史任选 1 门"
                    elif gev.get("isChoiceGroup") and gm:
                        earned_cred = gev.get("effTotalCredits", 0.0)
                        earned_cnt = gev.get("effTotalCount", 0)
                        grp_label = disp_group_name or "限选组"
                        if min_cnt > 0 and min_cred > 0:
                            group_note = f"{grp_label}（需 {min_cnt} 门 / {min_cred:g} 学分，已选 {earned_cnt}/{min_cnt}）"
                        elif min_cnt > 0:
                            group_note = f"{grp_label}（需修 {min_cnt} 门，已选 {earned_cnt}/{min_cnt}）"
                        elif min_cred > 0:
                            group_note = f"{grp_label}（需修 {min_cred:g} 学分，已修 {earned_cred:g}/{min_cred:g}）"
                        else:
                            group_note = grp_label

                    pending_courses.append({
                        "id": f"pend-{len(pending_courses)}",
                        "name": c_name,
                        "courseCode": tc.get("courseCode", ""),
                        "credit": float(course_credit),
                        "score": 85.0,
                        "gradeLevel": "待修",
                        "property": "必修" if is_req else "选修",
                        "isRequired": is_req,
                        "category": tc["category"],
                        "groupId": gid,
                        "groupName": tc.get("groupName", ""),
                        "groupDisplayName": disp_group_name,
                        "groupNote": group_note,
                        "groupMinCredits": min_cred,
                        "groupMinCount": min_cnt,
                        "groupEarnedCredits": gev.get("effTotalCredits", 0.0),
                        "groupEarnedCount": gev.get("effTotalCount", 0),
                        "isChoiceGroup": bool(gev.get("isChoiceGroup")),
                        "status": "PENDING",
                        "term": term_str,
                        "gpa": default_gpa_85,
                    })

                # 汇总课组进度清单（跳过纯容器父组和空且无学分要求的组）
                for gid in all_gids:
                    gm = group_meta.get(gid, {})
                    gs = group_stats.get(gid)
                    gev = group_eval.get(gid, {})
                    total_c = gs["totalCourses"] if gs else 0
                    min_c = float(gev.get("minCredits") or 0.0)
                    min_n = int(gev.get("minCount") or 0)
                    if gm.get("hasChildGroup") and total_c == 0:
                        continue
                    if total_c == 0 and min_c <= 0 and min_n <= 0:
                        continue

                    eff_passed = gev.get("effPassedCredits", 0.0)
                    in_prog_cred = round(gs["inProgressCredits"], 2) if gs else 0.0
                    eff_total = gev.get("effTotalCredits", 0.0)
                    is_sat = bool(
                        gev.get("satisfiedBy")
                        or (min_c > 0 and eff_total >= min_c - 1e-6)
                        or (min_n > 0 and gev.get("effTotalCount", 0) >= min_n)
                        or (total_c > 0 and gs and (gs["passedCount"] + gs["inProgressCount"]) >= total_c)
                    )
                    sat_by = gev.get("satisfiedBy")
                    if not sat_by and is_sat:
                        if min_c > 0 and eff_passed >= min_c - 1e-6:
                            sat_by = "COMPLETED"
                        elif total_c > 0 and gs and gs["passedCount"] >= total_c:
                            sat_by = "COMPLETED"
                        elif gs and gs["inProgressCount"] > 0:
                            sat_by = "IN_PROGRESS"
                        else:
                            sat_by = "COMPLETED"

                    course_groups.append({
                        "id": gid,
                        "name": gm.get("displayName") or gm.get("name") or "",
                        "fullName": gm.get("fullDisplayName") or gm.get("displayName") or gm.get("name") or "",
                        "minCredits": min_c,
                        "passedCredits": eff_passed,
                        "inProgressCredits": in_prog_cred,
                        "effectiveCredits": eff_total,
                        "minCount": min_n,
                        "passedCount": gev.get("effPassedCount", 0),
                        "inProgressCount": gs["inProgressCount"] if gs else 0,
                        "totalCourses": total_c,
                        "isChoiceGroup": bool(gev.get("isChoiceGroup")),
                        "isSatisfied": is_sat,
                        "satisfiedBy": sat_by,
                        "officialCompleted": bool(gev.get("officialCompleted")),
                        "omittedCount": gs.get("omittedCount", 0) if gs else 0,
                        "takenCourseNames": list(gev.get("triggerCourses") or []),
                    })
        except Exception as plan_err:
            plan_fetch_warning = f"培养方案明细拉取失败: {plan_err}"
            _logger.warning("[get_study_plan] %s", plan_fetch_warning)

        in_progress_credits = round(sum(c["credit"] for c in in_progress_courses), 1)
        completed_credits_rounded = round(passed_credit, 1)

        plan_payload: Dict[str, Any] = {
            "programName": program_name,
            "college": college,
            "major": major,
            "grade": f"{grade_year}级" if grade_year else "",
            "requiredTotalCredits": required_total_credit,
            "completedCredits": completed_credits_rounded,
            "inProgressCredits": in_progress_credits,
            "pendingCredits": max(0.0, round(required_total_credit - completed_credits_rounded - in_progress_credits, 1)),
            "dataSource": data_source,
            "baseStats": {
                "overallAvgScore": base_overall_avg,
                "overallGpa": base_overall_gpa,
                "requiredAvgScore": base_req_avg,
                "requiredGpa": base_req_gpa,
                "totalCredit": round(total_credit, 1),
                "requiredCredit": round(req_credit, 1),
                "totalCourses": len(completed_courses),
            },
            "completedCourses": completed_courses,
            "inProgressCourses": in_progress_courses,
            "pendingCourses": pending_courses,
            "satisfiedCourses": satisfied_courses,
            "courseGroups": course_groups,
        }
        if plan_fetch_warning:
            plan_payload["planFetchWarning"] = plan_fetch_warning
        return plan_payload

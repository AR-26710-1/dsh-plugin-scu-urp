"""
四川大学校园一卡通记账统计与每日消费汇总模块
负责：
1. 纯粹按天统计每日花费 (每天花了多少钱、消费笔数、每日流水详情)
2. 周期消费大盘核算 (今日支出 / 本周支出 / 本月支出 / 累计支出 / 日均消费)
3. 近 14 天每日花费走势 (用于直观每日开销柱状图)
4. 本地单笔交易自定义记账备注持久化 (server/data/card_notes.json)
"""
import copy
import datetime
import json
import os
import threading
import time
from typing import Dict, Any, List, Optional, Tuple
from storage_utils import _norm_key, get_json_cache_version, read_json_file_cached, update_json_atomic
try:
    from path_utils import get_data_dir
    DATA_DIR = get_data_dir()
except Exception:
    DATA_DIR = os.path.join(os.path.dirname(__file__), "data")
NOTES_FILE = os.path.join(DATA_DIR, "card_notes.json")

_WEEKDAY_NAMES = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")
_RECHARGE_KEYWORDS = ("充值", "补助", "圈存", "退款")

# 记账聚合结果缓存: (records_sig, notes_file_norm, notes_ver, today_str) -> (mono_ts, result)
_ANALYSIS_CACHE_LOCK = threading.RLock()
_ANALYSIS_CACHE: Dict[Tuple[Any, ...], Tuple[float, Dict[str, Any]]] = {}
_ANALYSIS_CACHE_TTL = 30.0


def _invalidate_analysis_cache() -> None:
    with _ANALYSIS_CACHE_LOCK:
        _ANALYSIS_CACHE.clear()


def _ensure_data_dir():
    parent = os.path.dirname(NOTES_FILE) or DATA_DIR
    if parent and not os.path.exists(parent):
        os.makedirs(parent, exist_ok=True)


def load_card_notes() -> Dict[str, Any]:
    """线程安全加载所有自定义交易备注与记账标签（命中文件缓存时零读盘）"""
    _ensure_data_dir()
    data = read_json_file_cached(NOTES_FILE, default={})
    return data if isinstance(data, dict) else {}


def save_card_note(record_id: str, note: str, tag: str = "") -> bool:
    """线程安全原子保存或更新单笔交易自定义备注"""
    _ensure_data_dir()
    clean_note = note.strip()
    clean_tag = tag.strip()

    def _updater(notes: Any) -> Dict[str, Any]:
        if not isinstance(notes, dict):
            notes = {}
        if not clean_note and not clean_tag:
            notes.pop(record_id, None)
        else:
            notes[record_id] = {
                "note": clean_note,
                "tag": clean_tag,
                "updatedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            }
        return notes

    ok, _ = update_json_atomic(NOTES_FILE, dict, _updater)
    _invalidate_analysis_cache()
    return ok


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _records_signature(records: List[Dict[str, Any]]) -> Tuple[Any, ...]:
    """全量轻量化签名，彻底消除固定窗口中间记录变化时的签名碰撞"""
    if not isinstance(records, list) or not records:
        return (0,)
    return tuple(
        (r.get("id"), r.get("amount"), r.get("date"))
        for r in records
        if isinstance(r, dict)
    )


def analyze_card_records(records: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    对一卡通交易流水进行每日消费统计与核算 (无需消费场景分类，带轻量结果缓存与高速日期解析)
    """
    now = datetime.datetime.now()
    today_str = now.strftime("%Y-%m-%d")
    notes_norm = _norm_key(NOTES_FILE)
    notes_ver = get_json_cache_version(NOTES_FILE)
    cache_key = (_records_signature(records), notes_norm, notes_ver, today_str)
    mono_now = time.monotonic()

    with _ANALYSIS_CACHE_LOCK:
        cached = _ANALYSIS_CACHE.get(cache_key)
        if cached is not None and (mono_now - cached[0]) <= _ANALYSIS_CACHE_TTL:
            return copy.deepcopy(cached[1])

    notes = load_card_notes()

    # 本周起始日期 (周一)
    start_of_week = (now - datetime.timedelta(days=now.weekday())).strftime("%Y-%m-%d")
    # 本月起始日期 (当月 1 日)
    start_of_month = now.strftime("%Y-%m-01")

    today_spent = 0.0
    week_spent = 0.0
    month_spent = 0.0
    total_expense = 0.0
    total_recharge = 0.0

    # 按天汇总消费流水字典
    # date_str -> { date, shortDate, weekday, totalSpent, count, records }
    day_groups: Dict[str, Dict[str, Any]] = {}

    enhanced_records = []
    max_expense_record = None

    for item in (records or ()):
        if not isinstance(item, dict):
            continue
        r_id = str(item.get("id") or "")
        r_date = str(item.get("date") or "")
        amount = _safe_float(item.get("amount"), 0.0)
        t_type = str(item.get("type") or "消费")
        merchant = str(item.get("merchant") or "")
        raw_to = str(item.get("rawToname") or "")
        text = f"{merchant} {raw_to} {t_type}".lower()

        # 判断是否为充值补助类流水
        is_recharge = ("充值" in t_type) or any(k in text for k in _RECHARGE_KEYWORDS)

        # 挂载用户自定义备注
        user_note = notes.get(r_id, {})
        enhanced_item = {
            **item,
            "isRecharge": is_recharge,
            "userNote": user_note.get("note", ""),
            "userTag": user_note.get("tag", "")
        }
        enhanced_records.append(enhanced_item)

        if is_recharge:
            total_recharge += amount
        else:
            total_expense += amount

            if r_date == today_str:
                today_spent += amount
            if r_date >= start_of_week:
                week_spent += amount
            if r_date >= start_of_month:
                month_spent += amount

            # 单笔最大消费跟踪
            if (max_expense_record is None or amount > max_expense_record["amount"]) and amount > 0:
                max_expense_record = {
                    "amount": round(amount, 2),
                    "merchant": merchant,
                    "date": r_date,
                    "datetime": enhanced_item.get("datetime", "")
                }

        # 归入当天的分组（只统计支出，充值单独记录）
        if r_date:
            grp = day_groups.get(r_date)
            if grp is None:
                try:
                    d_obj = datetime.date.fromisoformat(r_date)
                    w_str = _WEEKDAY_NAMES[d_obj.weekday()]
                    s_date = r_date[5:]
                except Exception:
                    w_str = ""
                    s_date = r_date

                grp = {
                    "date": r_date,
                    "shortDate": s_date,
                    "weekday": w_str,
                    "totalSpent": 0.0,
                    "rechargeAmt": 0.0,
                    "count": 0,
                    "records": []
                }
                day_groups[r_date] = grp

            grp["records"].append(enhanced_item)
            if is_recharge:
                grp["rechargeAmt"] = round(grp["rechargeAmt"] + amount, 2)
            else:
                grp["totalSpent"] = round(grp["totalSpent"] + amount, 2)
                grp["count"] += 1

    # 倒序排列每天的消费明细清单
    daily_expense_list = sorted(day_groups.values(), key=lambda x: x["date"], reverse=True)

    # 构造近 14 天连续走势槽位 (无论有无消费均保证槽位完整，便于前端柱状图展示)
    daily_trend = []
    for i in range(13, -1, -1):
        target_d = (now - datetime.timedelta(days=i))
        t_str = target_d.strftime("%Y-%m-%d")
        existing = day_groups.get(t_str)
        daily_trend.append({
            "date": t_str,
            "shortDate": t_str[5:],
            "weekday": _WEEKDAY_NAMES[target_d.weekday()],
            "amount": existing["totalSpent"] if existing else 0.0,
            "count": existing["count"] if existing else 0
        })

    # 计算有实际支出的天数与日均消费
    spending_days = [d for d in daily_expense_list if d["totalSpent"] > 0]
    active_days_count = max(1, len(spending_days))
    avg_daily_spent = round(total_expense / active_days_count, 2)

    # 花费最高的一天
    max_day = max(spending_days, key=lambda x: x["totalSpent"]) if spending_days else None

    result = {
        "success": True,
        "summary": {
            "todaySpent": round(today_spent, 2),
            "weekSpent": round(week_spent, 2),
            "monthSpent": round(month_spent, 2),
            "totalExpense": round(total_expense, 2),
            "totalRecharge": round(total_recharge, 2),
            "avgDailySpent": avg_daily_spent,
            "activeDaysCount": len(spending_days),
            "totalRecords": len(records),
            "maxExpense": max_expense_record,
            "maxDay": {
                "date": max_day["date"],
                "amount": max_day["totalSpent"],
                "count": max_day["count"]
            } if max_day else None
        },
        "dailyTrend": daily_trend,            # 近 14 天每日花费走势 (绘图用)
        "dailyExpenseList": daily_expense_list, # 按天归类的账单明细列表
        "records": enhanced_records,          # 扁平化全部流水
        "lastUpdated": now.strftime("%Y-%m-%d %H:%M:%S")
    }
    with _ANALYSIS_CACHE_LOCK:
        if len(_ANALYSIS_CACHE) > 8:
            _ANALYSIS_CACHE.clear()
        _ANALYSIS_CACHE[cache_key] = (mono_now, result)
    return copy.deepcopy(result)

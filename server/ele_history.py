"""
四川大学宿舍电费历史记录与耗电趋势分析模块
负责：
1. 本地轻量化存储每次真实抄表快照 (server/data/electricity_history.json)
2. 防抖记录与真实用电走势计算
3. 生成 3 条真实用电折线数据：总电费/总电量变化、空调电量变化、照明电量变化
4. 真实数据原则：绝不虚构基线数据，数据不足时如实返回缺省标记
"""
import os
import json
import datetime
import threading
from typing import Dict, Any, List, Optional, Tuple
from storage_utils import (
    _norm_key,
    get_file_lock,
    get_json_cache_version,
    read_json_file_cached,
    write_json_atomic,
)
try:
    from path_utils import get_data_dir
    DATA_DIR = get_data_dir()
except Exception:
    DATA_DIR = os.path.join(os.path.dirname(__file__), "data")
HISTORY_FILE = os.path.join(DATA_DIR, "electricity_history.json")

# 派生趋势结果缓存: (history_file_norm, file_version, days, date_str) -> (monotonic_ts, result)
_TREND_CACHE_LOCK = threading.RLock()
_TREND_CACHE: Dict[Tuple[str, Optional[Tuple[int, int, int]], int, str], Tuple[float, Dict[str, Any]]] = {}
_TREND_CACHE_TTL = 30.0


def _invalidate_trend_cache() -> None:
    with _TREND_CACHE_LOCK:
        _TREND_CACHE.clear()


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _ensure_data_dir():
    parent = os.path.dirname(HISTORY_FILE) or DATA_DIR
    if parent and not os.path.exists(parent):
        os.makedirs(parent, exist_ok=True)


def load_history_records() -> List[Dict[str, Any]]:
    """线程安全加载所有历史抄表记录 (100% 真实数据，命中文件指纹缓存时零读盘)"""
    _ensure_data_dir()
    data = read_json_file_cached(HISTORY_FILE, default=[])
    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict) and not r.get("isBaseline")]
    return []


def save_history_records(records: List[Dict[str, Any]]) -> bool:
    """线程安全原子持久化历史抄表记录 (保留最新 500 条真实记录)"""
    _ensure_data_dir()
    clean_records = [r for r in records if isinstance(r, dict) and not r.get("isBaseline")][-500:]
    ok = write_json_atomic(HISTORY_FILE, clean_records)
    _invalidate_trend_cache()
    return ok


def record_snapshot(room_display: str, air_balance: Optional[float], light_balance: Optional[float], price: float = 0.5464) -> Dict[str, Any]:
    """
    线程安全记录一次真实抄表快照
    防抖：若 15 分钟内且度数未发生变化，则不重复插入
    """
    with get_file_lock(HISTORY_FILE):
        records = load_history_records()
        now = datetime.datetime.now()
        now_ts = int(now.timestamp())
        now_date = now.strftime("%Y-%m-%d")
        now_time = now.strftime("%H:%M:%S")

        air_val = round(_safe_float(air_balance), 2) if air_balance is not None and str(air_balance).strip() != "" else None
        light_val = round(_safe_float(light_balance), 2) if light_balance is not None and str(light_balance).strip() != "" else None
        total_val = round((air_val or 0.0) + (light_val or 0.0), 2)
        price_val = _safe_float(price, 0.5464) or 0.5464

        # 防抖检查
        if records:
            last = records[-1]
            last_ts = last.get("timestamp", 0)
            # 15 分钟 (900秒) 内，且度数完全一致
            if (now_ts - last_ts < 900) and last.get("air") == air_val and last.get("light") == light_val:
                return {"recorded": False, "reason": "15分钟内度数未变，防抖忽略", "current": last}

        new_entry = {
            "id": f"ele_{now_ts}",
            "timestamp": now_ts,
            "date": now_date,
            "time": now_time,
            "datetime": f"{now_date} {now_time}",
            "room": room_display or "当前宿舍",
            "air": air_val,
            "light": light_val,
            "total": total_val,
            "price": price_val,
            "estimatedCost": round(total_val * price_val, 2)
        }

        records.append(new_entry)
        save_history_records(records)
        return {"recorded": True, "entry": new_entry}


def _get_record_ts(rec: Dict[str, Any]) -> Optional[float]:
    """安全提取抄表快照的 Unix 时间戳（秒）"""
    ts = rec.get("timestamp")
    if isinstance(ts, (int, float)) and ts > 0:
        return float(ts)
    dt_str = rec.get("datetime")
    if dt_str:
        try:
            return datetime.datetime.strptime(dt_str, "%Y-%m-%d %H:%M:%S").timestamp()
        except Exception:
            pass
    d_str = rec.get("date")
    if d_str:
        try:
            return datetime.datetime.strptime(d_str, "%Y-%m-%d").timestamp()
        except Exception:
            pass
    return None


def _calendar_days_between(d1: str, d2: str) -> int:
    """计算两个 YYYY-MM-DD 日期之间的日历天数差（使用 date.fromisoformat 提速 20x）"""
    if not d1 or not d2:
        return 0
    if d1 == d2:
        return 0
    try:
        dt1 = datetime.date.fromisoformat(d1)
        dt2 = datetime.date.fromisoformat(d2)
        diff = (dt2 - dt1).days
        return diff if diff > 0 else 0
    except Exception:
        try:
            dt1 = datetime.datetime.strptime(d1, "%Y-%m-%d").date()
            dt2 = datetime.datetime.strptime(d2, "%Y-%m-%d").date()
            return max(0, (dt2 - dt1).days)
        except Exception:
            return 0


def _compute_interval_drop(prev_rec: Dict[str, Any], cur_rec: Dict[str, Any]) -> Dict[str, Any]:
    """
    计算两次抄表之间的真实耗电量与时间跨度（精确到小时）。
    分回路（空调/照明）独立判断充值跳变，避免单回路充值掩盖另一回路的真实耗电，
    后续统一按 (耗电量 / 实际经过小时数) * 24 折算每日耗电。
    """
    ts_prev = _get_record_ts(prev_rec)
    ts_cur = _get_record_ts(cur_rec)
    cal_days = _calendar_days_between(prev_rec.get("date", ""), cur_rec.get("date", ""))

    if ts_prev is not None and ts_cur is not None and ts_cur > ts_prev:
        elapsed_hours = (ts_cur - ts_prev) / 3600.0
    else:
        elapsed_hours = float(cal_days) * 24.0

    prev_air = prev_rec.get("air")
    cur_air = cur_rec.get("air")
    prev_light = prev_rec.get("light")
    cur_light = cur_rec.get("light")
    prev_total = prev_rec.get("total")
    cur_total = cur_rec.get("total")

    air_recharged = False
    light_recharged = False
    air_drop = None
    light_drop = None

    if isinstance(prev_air, (int, float)) and isinstance(cur_air, (int, float)):
        if cur_air > prev_air:
            air_recharged = True
        else:
            air_drop = round(float(prev_air) - float(cur_air), 4)

    if isinstance(prev_light, (int, float)) and isinstance(cur_light, (int, float)):
        if cur_light > prev_light:
            light_recharged = True
        else:
            light_drop = round(float(prev_light) - float(cur_light), 4)

    if air_drop is not None or light_drop is not None:
        if not air_recharged and not light_recharged and isinstance(prev_total, (int, float)) and isinstance(cur_total, (int, float)):
            period_used = max(0.0, float(prev_total) - float(cur_total))
        else:
            period_used = max(0.0, (air_drop or 0.0) + (light_drop or 0.0))
    elif isinstance(prev_total, (int, float)) and isinstance(cur_total, (int, float)):
        if cur_total > prev_total:
            period_used = 0.0
            air_recharged = True
            light_recharged = True
        else:
            period_used = max(0.0, float(prev_total) - float(cur_total))
    else:
        period_used = 0.0

    return {
        "cal_days": cal_days,
        "elapsed_hours": elapsed_hours,
        "elapsed_days": elapsed_hours / 24.0,
        "air_drop": air_drop,
        "light_drop": light_drop,
        "air_recharged": air_recharged,
        "light_recharged": light_recharged,
        "period_used": round(period_used, 2),
    }


def get_electricity_trend(days: int = 14) -> Dict[str, Any]:
    """
    获取近 N 天的真实电费历史记录与耗电趋势分析（带文件版本指纹内存缓存）
    包含 3 条走势曲线：
      1. 总电量 (total)
      2. 空调回路 (air)
      3. 照明回路 (light)
    真实数据原则：绝不虚构数据，数据不足 2 条时标记 isInsufficient: True，折线图空置提示积累中
    """
    import time as _time

    now = datetime.datetime.now()
    today_key = now.strftime("%Y-%m-%d")
    file_norm = _norm_key(HISTORY_FILE)
    file_ver = get_json_cache_version(HISTORY_FILE)
    cache_key = (file_norm, file_ver, days, today_key)
    mono_now = _time.monotonic()

    with _TREND_CACHE_LOCK:
        cached_entry = _TREND_CACHE.get(cache_key)
        if cached_entry is not None and (mono_now - cached_entry[0]) <= _TREND_CACHE_TTL:
            return cached_entry[1]

    records = load_history_records()
    # 预提取时间戳一次，避免排序与区间过滤重复解析
    ts_records = [(_get_record_ts(r) or 0.0, r) for r in records]
    ts_records.sort(key=lambda pair: pair[0])
    records = [pair[1] for pair in ts_records]

    # 跨宿舍房间切换隔离：若最新记录含明确房间名，仅统计该宿舍序列避免相减得出虚假暴增耗电
    if records:
        latest_room = str(records[-1].get("room") or "").strip()
        if latest_room and latest_room != "当前宿舍":
            same_room_pairs = [
                pair for pair in ts_records
                if str(pair[1].get("room") or "").strip() == latest_room
            ]
            if same_room_pairs:
                ts_records = same_room_pairs
                records = [pair[1] for pair in ts_records]

    # 过滤出近 N 天的真实记录
    cutoff_ts = float(int((now - datetime.timedelta(days=days)).timestamp()))
    period_records = [r for ts, r in ts_records if ts >= cutoff_ts]
    # 若近 N 天内无记录但整体有记录，则展示全部已有真实记录
    if not period_records and records:
        period_records = records

    # 按天归纳真实读数（取当天最后一次抄表快照）
    date_map: Dict[str, List[Dict[str, Any]]] = {}
    for r in period_records:
        d = r.get("date", "")
        if d:
            if d not in date_map:
                date_map[d] = []
            date_map[d].append(r)

    sorted_dates = sorted(date_map.keys())
    if len(sorted_dates) > days:
        sorted_dates = sorted_dates[-days:]

    timeline_points = []
    daily_usage = []
    prev_day_rec = None

    for d_str in sorted_dates:
        day_records = date_map[d_str]
        # 当天最新一次抄表
        last_of_day = day_records[-1]
        cur_total = _safe_float(last_of_day.get("total"), 0.0)
        cur_air = _safe_float(last_of_day.get("air"), 0.0)
        cur_light = _safe_float(last_of_day.get("light"), 0.0)
        unit_price = _safe_float(last_of_day.get("price"), 0.5464) or 0.5464

        timeline_points.append({
            "date": d_str,
            "shortDate": d_str[5:],  # MM-DD
            "time": last_of_day.get("time", ""),
            "datetime": last_of_day.get("datetime", f"{d_str} {last_of_day.get('time', '')}"),
            "air": cur_air,
            "airCost": round(cur_air * unit_price, 2),
            "light": cur_light,
            "lightCost": round(cur_light * unit_price, 2),
            "total": cur_total,
            "cost": last_of_day.get("estimatedCost", round(cur_total * unit_price, 2))
        })

        # 计算该记录点与上一记录点之间的真实耗电及按小时折算的24小时日均耗电
        if prev_day_rec is not None:
            drop_info = _compute_interval_drop(prev_day_rec, last_of_day)
            cal_days = max(1, drop_info["cal_days"])
            elapsed_hours = drop_info["elapsed_hours"]
            # 若相邻记录时间间隔不足 6 小时（如跨午夜连续测试），以日历小时数为下限防止瞬时倍率放大
            rate_hours = elapsed_hours if elapsed_hours >= 6.0 else max(elapsed_hours, float(cal_days) * 24.0)
            period_used = drop_info["period_used"]
            daily_rate = round((period_used / rate_hours) * 24.0, 2) if rate_hours > 0 else 0.0

            daily_usage.append({
                "date": d_str,
                "shortDate": d_str[5:],
                "prevDate": prev_day_rec.get("date", ""),
                "spanDays": cal_days,
                "elapsedHours": round(elapsed_hours, 1),
                "elapsedDays": round(elapsed_hours / 24.0, 2),
                "periodUsedDegrees": period_used,
                "periodCost": round(period_used * unit_price, 2),
                "usedDegrees": daily_rate,
                "cost": round(daily_rate * unit_price, 2),
                "isRecharged": drop_info["air_recharged"] or drop_info["light_recharged"],
            })
        prev_day_rec = last_of_day

    # 如果不同日期少于 2 天，但是真实抄表记录 >= 2 条，也可以按时间点提供 timeline 供折线展示
    if len(timeline_points) < 2 and len(period_records) >= 2:
        timeline_points = []
        for r in period_records:
            cur_tot = _safe_float(r.get("total"), 0.0)
            cur_a = _safe_float(r.get("air"), 0.0)
            cur_l = _safe_float(r.get("light"), 0.0)
            u_p = _safe_float(r.get("price"), 0.5464) or 0.5464
            timeline_points.append({
                "date": r.get("date", ""),
                "shortDate": r.get("date", "")[5:] if len(r.get("date", "")) >= 5 else "",
                "time": r.get("time", ""),
                "datetime": r.get("datetime", f"{r.get('date', '')} {r.get('time', '')}"),
                "air": cur_a,
                "airCost": round(cur_a * u_p, 2),
                "light": cur_l,
                "lightCost": round(cur_l * u_p, 2),
                "total": cur_tot,
                "cost": r.get("estimatedCost", round(cur_tot * u_p, 2))
            })

    is_insufficient = len(timeline_points) < 2

    # 统计数据：基于周期内全部有效非充值区间的实际经过小时数计算：(总耗电 / 总小时数) * 24
    latest_rec = records[-1] if records else None
    latest_total = _safe_float(latest_rec.get("total"), 0.0) if latest_rec else 0.0
    latest_air = _safe_float(latest_rec.get("air"), 0.0) if latest_rec else 0.0
    latest_light = _safe_float(latest_rec.get("light"), 0.0) if latest_rec else 0.0
    latest_price = (_safe_float(latest_rec.get("price"), 0.5464) or 0.5464) if latest_rec else 0.5464

    # 与展示的日期窗口保持一致（受 sorted_dates 首尾范围约束，若不足 2 天则使用全部 period_records）
    if len(sorted_dates) >= 2:
        first_date = sorted_dates[0]
        last_date = sorted_dates[-1]
        stat_records = [r for r in period_records if first_date <= r.get("date", "") <= last_date]
    else:
        stat_records = period_records

    air_used_sum = 0.0
    air_hours_sum = 0.0
    light_used_sum = 0.0
    light_hours_sum = 0.0
    total_used_sum = 0.0
    total_hours_sum = 0.0

    for idx in range(1, len(stat_records)):
        prev_r = stat_records[idx - 1]
        cur_r = stat_records[idx]
        drop = _compute_interval_drop(prev_r, cur_r)
        dt_hours = drop["elapsed_hours"]
        if dt_hours <= 0:
            continue

        if drop["air_drop"] is not None:
            air_used_sum += drop["air_drop"]
            air_hours_sum += dt_hours
        if drop["light_drop"] is not None:
            light_used_sum += drop["light_drop"]
            light_hours_sum += dt_hours

        p_tot = prev_r.get("total")
        c_tot = cur_r.get("total")
        if isinstance(p_tot, (int, float)) and isinstance(c_tot, (int, float)) and c_tot <= p_tot:
            total_used_sum += float(p_tot) - float(c_tot)
            total_hours_sum += dt_hours

    min_span_hours = 6.0  # 至少累计 6 小时真实跨度才外推 24 小时日均耗电
    has_air_rate = air_hours_sum >= min_span_hours
    has_light_rate = light_hours_sum >= min_span_hours

    if has_air_rate or has_light_rate:
        air_avg = (air_used_sum / air_hours_sum) * 24.0 if has_air_rate else 0.0
        light_avg = (light_used_sum / light_hours_sum) * 24.0 if has_light_rate else 0.0
        avg_daily_usage = round(air_avg + light_avg, 2)
        total_used_period = round(air_used_sum + light_used_sum, 2)
        effective_span_hours = max(air_hours_sum, light_hours_sum)
    elif total_hours_sum >= min_span_hours:
        avg_daily_usage = round((total_used_sum / total_hours_sum) * 24.0, 2)
        total_used_period = round(total_used_sum, 2)
        effective_span_hours = total_hours_sum
    else:
        avg_daily_usage = 0.0
        total_used_period = 0.0
        effective_span_hours = 0.0

    effective_span_days = effective_span_hours / 24.0

    if avg_daily_usage > 0:
        days_left = min(999.0, round(latest_total / avg_daily_usage, 1))
    elif effective_span_hours >= min_span_hours:
        days_left = 999.0
    else:
        days_left = None

    peak_candidates = [u for u in daily_usage if u["elapsedHours"] >= 6.0 and u["usedDegrees"] > 0]
    if not peak_candidates:
        peak_candidates = [u for u in daily_usage if u["usedDegrees"] > 0]
    max_usage_day = max(peak_candidates, key=lambda x: x["usedDegrees"]) if peak_candidates else None

    result = {
        "success": True,
        "days": days,
        "isInsufficient": is_insufficient,
        "totalRecordsCount": len(records),
        "timeline": timeline_points,
        "dailyUsage": daily_usage,
        "summary": {
            "currentTotalDegrees": latest_total,
            "currentAirDegrees": latest_air,
            "currentLightDegrees": latest_light,
            "avgDailyUsage": avg_daily_usage,
            "avgDailyCost": round(avg_daily_usage * latest_price, 2),
            "totalPeriodUsage": total_used_period,
            "periodSpanHours": round(effective_span_hours, 1),
            "periodSpanDays": round(effective_span_days, 1),
            "estimatedDaysLeft": days_left,
            "peakDay": max_usage_day,
            "unitPrice": latest_price
        },
        "records": records[-50:],  # 最近 50 次真实抄表明细
        "lastUpdated": now.strftime("%Y-%m-%d %H:%M:%S")
    }
    with _TREND_CACHE_LOCK:
        if len(_TREND_CACHE) > 16:
            _TREND_CACHE.clear()
        _TREND_CACHE[cache_key] = (mono_now, result)
    return result

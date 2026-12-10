"""
四川大学微服务领域路由：校园一卡通、一卡通记账、校园网在线终端、微应用广场、校车时刻表、失物招领、我的图书馆
"""
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

import state
from card_bookkeeping import analyze_card_records, save_card_note

router = APIRouter()


class DeviceOfflineRequest(BaseModel):
    deviceId: str
    ip: Optional[str] = ""


class DeviceNameRequest(BaseModel):
    mac: Optional[str] = ""
    deviceId: Optional[str] = ""
    name: str = ""


class CardNoteRequest(BaseModel):
    recordId: str
    note: str
    tag: Optional[str] = ""


@router.get("/api/wfw/card/status")
def get_wfw_card_status_api(refresh: bool = Query(default=False, description="是否强制刷新")):
    """获取校园一卡通实时卡内物理余额、今日支出、近30天明细流水与卡片状态"""
    try:
        res = state.wfw_client.get_card_status(force_refresh=refresh)
        if not res.get("success"):
            res = state.wfw_client.get_card_status(force_refresh=True)
        if not res.get("success"):
            raise HTTPException(status_code=500, detail=res.get("message", "获取一卡通信息失败"))
        return res
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"拉取一卡通微服务异常: {str(e)}")


@router.get("/api/wfw/card/bookkeeping")
def get_card_bookkeeping_api(refresh: bool = Query(default=False, description="是否强制刷新一卡通流水")):
    """获取校园一卡通消费记账统计、分类占比、近14天每日趋势与自定义备注"""
    try:
        card_res = state.wfw_client.get_card_status(force_refresh=refresh)
        if not card_res.get("success"):
            card_res = state.wfw_client.get_card_status(force_refresh=True)
        if not card_res.get("success"):
            raise HTTPException(status_code=500, detail=card_res.get("message", "获取校园卡流水失败"))

        records = card_res.get("records", [])
        analysis = analyze_card_records(records)
        analysis["balance"] = card_res.get("balance", "0.00")
        analysis["cardStatus"] = card_res.get("cardStatus", "正常")
        return analysis
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"一卡通记账分析异常: {str(e)}")


@router.post("/api/wfw/card/note")
def update_card_note_api(payload: CardNoteRequest):
    """保存或更新单笔交易流水自定义记账备注与标签（线程安全原子持久化）"""
    if not payload.recordId:
        raise HTTPException(status_code=400, detail="交易流水 ID 不能为空")
    try:
        ok = save_card_note(payload.recordId, payload.note, payload.tag or "")
        return {"success": ok, "message": "记账备注已保存" if ok else "保存失败"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"更新记账备注异常: {str(e)}")


@router.get("/api/wfw/network/status")
def get_wfw_network_status_api(refresh: bool = Query(default=False, description="是否强制刷新")):
    """获取校园网在线终端列表、连接数配额、分配 IP 与 MAC 地址"""
    try:
        res = state.wfw_client.get_network_status(force_refresh=refresh)
        if not res.get("success"):
            res = state.wfw_client.get_network_status(force_refresh=True)
        if not res.get("success"):
            raise HTTPException(status_code=500, detail=res.get("message", "获取校园网设备列表失败"))
        return res
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"拉取校园网微服务异常: {str(e)}")


@router.post("/api/wfw/network/offline")
def offline_wfw_device_api(req: DeviceOfflineRequest):
    """远程下线指定校园网在线终端设备并释放连接数"""
    if not req.deviceId:
        raise HTTPException(status_code=400, detail="设备 MAC (deviceId) 不能为空")
    try:
        res = state.wfw_client.offline_device(req.deviceId, req.ip or "")
        if not res.get("success"):
            raise HTTPException(status_code=500, detail=res.get("message", "下线终端失败"))
        return res
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"终端下线操作异常: {str(e)}")


@router.post("/api/wfw/network/device-name")
def set_wfw_device_name_api(req: DeviceNameRequest):
    """按 MAC 地址保存或清除校园网在线终端自定义名称"""
    target_mac = (req.mac or req.deviceId or "").strip()
    if not target_mac:
        raise HTTPException(status_code=400, detail="设备 MAC 地址不能为空")
    try:
        res = state.wfw_client.set_device_custom_name(target_mac, req.name or "")
        if not res.get("success"):
            raise HTTPException(status_code=500, detail=res.get("message", "保存终端名称失败"))
        return res
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"保存终端名称异常: {str(e)}")


@router.get("/api/wfw/apps/all")
def get_wfw_apps_all_api(refresh: bool = Query(default=False, description="是否强制刷新微应用广场")):
    """获取四川大学 9 大分类全量 60+ 微应用广场清单与认证跳转"""
    try:
        return state.wfw_client.get_app_square(force_refresh=refresh)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取全校微应用广场失败: {str(e)}")


@router.get("/api/wfw/apps/search")
def search_wfw_apps_api(keyword: str = Query(default="", description="搜索关键词")):
    """按关键词在全校微应用中全局搜索"""
    try:
        results = state.wfw_client.search_apps(keyword)
        return {"success": True, "keyword": keyword, "count": len(results), "apps": results}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"搜索微应用失败: {str(e)}")


@router.get("/api/wfw/card/lost_found")
def get_wfw_card_lost_found_api(student_id: str = Query(default="", description="自定义排查学号")):
    """获取全校一卡通失物招领最新列表并进行学号安全自查"""
    try:
        target_id = student_id.strip() or state.client.username or state.ele_client.cus_no or ""
        return state.wfw_client.get_card_lost_found(my_student_id=target_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取失物招领异常: {str(e)}")


@router.get("/api/wfw/bus/schedule")
async def get_wfw_shuttle_bus_api(route: Optional[str] = Query(default=None, description="可选：按路线 ID 或名称过滤")):
    """获取望江、江安、华西校区间校园交通车时刻表与下一班车倒计时"""
    try:
        return state.wfw_client.get_shuttle_bus_schedule(route=route)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取校车时刻表异常: {str(e)}")


@router.get("/api/wfw/library/status")
def get_wfw_library_status_api(refresh: bool = Query(default=False, description="是否强制刷新")):
    """获取图书馆读者证号、借阅额度、当前在借与欠费情况"""
    try:
        return state.wfw_client.get_library_status(force_refresh=refresh)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取图书馆状态异常: {str(e)}")

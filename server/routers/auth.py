"""
认证、健康探针、令牌引导与短时效 Ticket 领域路由
"""
import os
import threading
import time
from typing import Optional

from fastapi import APIRouter, Body, HTTPException, Query, Request
from pydantic import BaseModel

import state
from auth_security import (
    extract_header_token,
    extract_query_token,
    get_secret_token,
    is_trusted_origin,
    issue_ticket,
    verify_token,
)

router = APIRouter()


class LoginRequest(BaseModel):
    username: Optional[str] = ""
    password: Optional[str] = ""
    authType: Optional[str] = "unified_sso"  # "unified_sso" (统一认证，推荐) | "legacy_urp" (教务独立密码)
    remember: Optional[bool] = True
    use_saved: Optional[bool] = False
    useSaved: Optional[bool] = False


class TicketRequest(BaseModel):
    scope: str = "download"  # "download" | "sse" | "pay"
    ttlSeconds: Optional[int] = None


@router.get("/api/health")
def get_health():
    """轻量健康检查端点 (免鉴权)"""
    return {
        "status": "ok",
        "service": "scu-urp-bridge",
        "version": state.APP_VERSION,
        "pid": os.getpid(),
        "uptimeSeconds": round(time.time() - state.SERVER_START_TIME, 1),
    }


@router.post("/api/system/shutdown")
def shutdown_service():
    """受鉴权保护的服务优雅关闭端点"""
    def _delayed_exit():
        time.sleep(0.2)
        os._exit(0)

    threading.Thread(target=_delayed_exit, daemon=True).start()
    return {"success": True, "message": "本地桥接服务正在关闭..."}


@router.get("/api/auth/token")
def get_auth_token_endpoint(request: Request):
    """
    本地客户端鉴权 Token 引导获取端点 (免鉴权，严格来源隔离)：
    - 无 Origin 头的同机本地进程 (Node/CLI/TestClient) 放行
    - 有 Origin 头时严格校验受信任本地/桌面 Webview 白名单，坚决拦截 'null' 与第三方网站跨站窃取
    """
    client_host = request.client.host if request.client else ""
    origin = request.headers.get("origin")

    if origin is not None and origin != "":
        if not is_trusted_origin(origin):
            raise HTTPException(
                status_code=403,
                detail=f"Forbidden: 仅允许本地可信源请求此接口 (origin={origin})",
            )

    if client_host and client_host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(status_code=403, detail="Forbidden: 仅允许本地回环地址请求此接口")

    return {"token": get_secret_token()}


@router.post("/api/auth/ticket")
def issue_auth_ticket_endpoint(
    request: Request,
    payload: Optional[TicketRequest] = Body(default=None),
):
    """
    短时效一次性 Ticket 签发端点（仅接受有效主 Token 鉴权，禁止用 Ticket 续签 Ticket）：
    - scope="download" | "pay": 默认 60 秒有效
    - scope="sse": 默认 120 秒有效
    """
    token = extract_header_token(request) or extract_query_token(request)
    if not verify_token(token):
        raise HTTPException(
            status_code=401,
            detail="Unauthorized: 签发短时效 Ticket 必须提供有效主 Token",
        )

    req = payload or TicketRequest()
    try:
        info = issue_ticket(scope=req.scope, ttl_seconds=req.ttlSeconds)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    return {
        "success": True,
        **info,
    }


@router.get("/api/status")
def get_status():
    """获取当前服务与各子系统登录状态"""
    creds = state.cred_store.load_credentials()
    has_saved_creds = bool(creds and (creds.get("username") or creds.get("cookies")))
    auth_type = creds.get("authType", "unified_sso") if creds else "unified_sso"

    return {
        "status": "online",
        "version": state.APP_VERSION,
        "hasCredentials": has_saved_creds,
        "authType": auth_type,
        "username": state.client.username if has_saved_creds else "",
        "isLoggedIn": state.client.is_logged_in,
        "studentName": state.client.student_name,
        "electricity": {
            "isLoggedIn": state.ele_client.is_logged_in,
            "cusNo": state.ele_client.cus_no,
            "cusName": state.ele_client.cus_name,
        },
        "microservices": {
            "isReady": True,
        },
    }


@router.get("/api/auth/saved-credentials")
def get_saved_credentials():
    """读取本地加密安全保存的账号凭据状态（安全脱敏规范：严禁回传明文 password 字段）"""
    creds = state.cred_store.load_credentials()
    if not creds:
        return {
            "hasSaved": False,
            "username": "",
            "studentName": "",
            "authType": "unified_sso",
        }

    username = creds.get("username", "")
    password = creds.get("password", "")
    cookies = creds.get("cookies", {})
    auth_type = creds.get("authType", "unified_sso")
    student_name = creds.get("studentName", "")
    has_saved = bool(username and (password or cookies))

    return {
        "hasSaved": has_saved,
        "username": username if has_saved else "",
        "studentName": student_name if has_saved else "",
        "authType": auth_type,
    }


# ================== 统一身份认证扫码登录通道 ==================

@router.get("/api/auth/qrcode/new")
def create_sso_qrcode():
    """获取四川大学统一身份认证 (竹云 IDaaS) 动态二维码 (微川大 / 智慧川大 APP 扫码)"""
    try:
        return state.auth_hub.start_qrcode_session()
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取统一认证动态二维码失败: {str(e)}")


@router.get("/api/auth/qrcode/status")
def check_sso_qrcode_status(code: str = Query(..., description="临时二维码标识")):
    """
    轮询检查统一认证扫码状态
    扫码确认后自动并行换取教务处与电费系统会话，实现零二次登录
    """
    status_code, msg, access_token = state.auth_hub.check_qrcode_status(code)
    if status_code == "SUCCESS" and access_token:
        with state.auth_lock:
            state.api_cache.invalidate()
            ok_urp, _, u_data = state.auth_hub.activate_urp_session(access_token)
            if ok_urp:
                state.client.update_session(u_data["session"], u_data["username"], u_data["studentName"])

            ok_ele, _, e_data = state.auth_hub.activate_electricity_session(access_token)
            if ok_ele:
                state.ele_client.update_session(e_data["session"], e_data["cusNo"], e_data["cusName"])
                state.wfw_client.update_session(e_data["session"])
                state._last_ele_auth_at = time.time()

            state.cred_store.save_session_credentials(
                cookies=u_data.get("cookies", {}),
                username=u_data.get("username", "") or e_data.get("cusNo", ""),
                student_name=u_data.get("studentName", "") or e_data.get("cusName", ""),
                auth_type="unified_sso_qrcode",
                cus_no=e_data.get("cusNo", ""),
                cus_name=e_data.get("cusName", ""),
                ele_cookies=e_data.get("cookies", {}),
            )

            return {
                "status": "SUCCESS",
                "message": "统一身份认证扫码成功，已自动关联教务处与宿舍电费！",
                "studentName": state.client.student_name or state.ele_client.cus_name,
                "username": state.client.username or state.ele_client.cus_no,
                "electricity": {
                    "cusNo": state.ele_client.cus_no,
                    "cusName": state.ele_client.cus_name,
                },
            }

    return {
        "status": status_code,
        "message": msg,
    }


# ================== 统一身份认证与教务登录入口 ==================

@router.post("/api/login")
@router.post("/api/auth/login")
def login_api(req: LoginRequest):
    """
    多模态统一登录接口：
    1. 支持后台凭据委托登录 (use_saved: true)：直接调取本地加密凭据完成认证，前端不接触明文密码
    2. 默认 authType="unified_sso" (统一身份认证，国密 SM2 + 本地自动识别验证码，一键打通教务与电费)
    3. 可选 authType="legacy_urp" (教务系统原生独立密码，兼容旧习惯)
    """
    use_saved = bool(req.use_saved or req.useSaved)
    username = (req.username or "").strip()
    password = req.password or ""
    auth_type = req.authType or "unified_sso"
    remember = req.remember if req.remember is not None else True

    if use_saved:
        creds = state.cred_store.load_credentials()
        if not creds:
            raise HTTPException(status_code=400, detail="未找到本地已保存的登录凭据，请手动输入学号和密码")

        saved_user = (creds.get("username") or "").strip()
        if username and saved_user and username != saved_user:
            raise HTTPException(status_code=400, detail=f"请求学号 ({username}) 与已保存凭据学号 ({saved_user}) 不一致")
        username = username or saved_user

        saved_pwd = creds.get("password") or ""
        if not saved_pwd:
            raise HTTPException(status_code=400, detail="本地保存的凭据中未包含密码，请手动输入密码登录")
        password = saved_pwd

        if not req.authType or req.authType == "unified_sso":
            auth_type = creds.get("authType") or "unified_sso"
        else:
            auth_type = req.authType

    if not username or not password:
        raise HTTPException(status_code=400, detail="学号或密码不能为空")

    with state.auth_lock:
        if auth_type == "unified_sso":
            try:
                access_token = state.auth_hub.login_by_password(username, password)

                ok_urp, _, u_data = state.auth_hub.activate_urp_session(access_token)
                if ok_urp:
                    state.client.update_session(
                        u_data["session"],
                        u_data.get("username") or username,
                        u_data.get("studentName", ""),
                    )

                ok_ele, _, e_data = state.auth_hub.activate_electricity_session(access_token)
                if ok_ele:
                    state.ele_client.update_session(
                        e_data["session"],
                        e_data.get("cusNo") or username,
                        e_data.get("cusName", ""),
                    )
                    state.wfw_client.update_session(e_data["session"])
                    state._last_ele_auth_at = time.time()

                student_name = state.client.student_name or state.ele_client.cus_name or username

                state.api_cache.invalidate()
                if remember:
                    state.cred_store.save_credentials(
                        username=username,
                        password=password,
                        remember=True,
                        auth_type="unified_sso",
                        student_name=student_name,
                    )
                else:
                    state.cred_store.clear_credentials()

                return {
                    "success": True,
                    "authType": "unified_sso",
                    "message": "统一身份认证成功！教务处与电费系统已无缝打通",
                    "studentName": student_name,
                    "username": username,
                    "urpReady": state.client.is_logged_in,
                    "electricityReady": state.ele_client.is_logged_in,
                    "cusNo": state.ele_client.cus_no,
                    "cusName": state.ele_client.cus_name,
                }
            except RuntimeError as re_err:
                raise HTTPException(status_code=400, detail=str(re_err))
            except Exception as e:
                raise HTTPException(status_code=500, detail=f"统一身份认证系统通信异常: {str(e)}")

        elif auth_type == "legacy_urp":
            state.client.update_credentials(username, password)
            ok, msg = state.client.login()
            if not ok:
                raise HTTPException(status_code=400, detail=f"教务系统原生登录失败: {msg}")

            state.api_cache.invalidate()
            if remember:
                state.cred_store.save_credentials(
                    username=username,
                    password=password,
                    remember=True,
                    auth_type="legacy_urp",
                    student_name=state.client.student_name,
                )
            else:
                state.cred_store.clear_credentials()

            return {
                "success": True,
                "authType": "legacy_urp",
                "message": "教务系统原生登录成功",
                "studentName": state.client.student_name,
                "username": state.client.username,
                "urpReady": True,
                "electricityReady": False,
            }

        else:
            raise HTTPException(status_code=400, detail=f"不支持的认证类型: {auth_type}")


@router.post("/api/logout")
def logout():
    """清除本地保存的凭据、各子系统会话、缓存、待支付订单及一次性票据池"""
    state.logout_all_sessions()
    return {"success": True, "message": "已成功清除本地凭据并退出所有系统"}

"""
认证、健康探针、令牌引导与短时效 Ticket 领域路由
"""
import asyncio
import hashlib
import os
import signal
import threading
import time
from typing import Optional

from fastapi import APIRouter, Body, HTTPException, Query, Request
from pydantic import BaseModel

import code_fingerprint
import state
from auth_hub import (
    AuthAccountLockedError,
    AuthInvalidCredentialsError,
    AuthUpstreamError,
    serialize_cookiejar,
)
from auth_security import (
    exchange_client_grant,
    extract_header_token,
    extract_query_token,
    get_or_create_secret_token,
    issue_client_grant,
    issue_client_token,
    issue_ticket,
    verify_client_token,
    verify_request_session,
    verify_token,
)
from update_checker import check_plugin_update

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


class ClientTokenRequest(BaseModel):
    clientId: str
    origin: str
    ttlSeconds: Optional[int] = None


class ClientGrantExchangeRequest(BaseModel):
    grant: str
    clientId: Optional[str] = None
    ttlSeconds: Optional[int] = None


def _token_fingerprint() -> str:
    """生成用于多宿主安全比对的不可逆主密钥短指纹（不泄露任何密钥明文）"""
    tok = get_or_create_secret_token()
    return hashlib.sha256(f"scu-fp:{tok}".encode("utf-8")).hexdigest()[:12]


def _parse_parent_pid_env() -> Optional[int]:
    raw = os.environ.get("SCU_PARENT_PID", "").strip()
    if not raw:
        return None
    try:
        pid = int(raw)
    except ValueError:
        return None
    return pid if pid > 0 and pid != os.getpid() else None


@router.get("/api/health")
async def get_health():
    """轻量健康检查端点 (免鉴权，纯事件循环直出，附带宿主模式、主密钥短指纹、源码指纹与父进程 PID)"""
    fp_status = code_fingerprint.get_code_fingerprint_status(ttl_sec=1.0)
    return {
        "status": "ok",
        "service": "scu-urp-bridge",
        "version": state.APP_VERSION,
        "pid": os.getpid(),
        "parentPid": _parse_parent_pid_env(),
        "hostMode": os.environ.get("SCU_HOST_MODE", "standalone"),
        "tokenFingerprint": _token_fingerprint(),
        "codeFingerprint": fp_status["codeFingerprint"],
        "diskCodeFingerprint": fp_status["diskCodeFingerprint"],
        "codeStale": fp_status["codeStale"],
        "startedAt": int(state.SERVER_START_TIME),
        "uptimeSeconds": round(time.time() - state.SERVER_START_TIME, 1),
    }


@router.post("/api/system/shutdown")
def shutdown_service():
    """受鉴权保护的服务优雅关闭端点（优先置位 uvicorn.Server.should_exit 毫秒级退出，SIGINT 与 2.5s 看门狗兜底）"""
    state.shutdown_event.set()

    def _graceful_exit():
        time.sleep(0.08)
        has_server = state.request_graceful_shutdown("api_shutdown")
        if not has_server:
            try:
                signal.raise_signal(signal.SIGINT)
            except Exception:
                pass
        time.sleep(2.5)
        os._exit(0)

    threading.Thread(target=_graceful_exit, daemon=True, name="scu-graceful-shutdown").start()
    return {"success": True, "message": "本地桥接服务正在优雅关闭..."}


@router.get("/api/auth/token")
async def get_auth_token_endpoint():
    """
    通用主令牌免鉴权引导端点已彻底下线（防同机其他进程窃取通用凭据）：
    - 宿主主密钥 (Master Token) 仅通过父子进程环境变量或受保护磁盘密钥由 Host 持有，绝不通过 HTTP 公开下发
    - 受信前端须由宿主通过 POST /api/auth/client-token 或一次性引导码 POST /api/auth/token/exchange 获取绑定 (clientId, origin) 的短期客户端令牌
    """
    raise HTTPException(
        status_code=403,
        detail="Forbidden: 通用主令牌引导接口已停用，请通过受信宿主签发绑定客户端会话令牌 (POST /api/auth/client-token)",
    )


@router.post("/api/auth/client-token")
async def issue_client_token_endpoint(
    request: Request,
    payload: ClientTokenRequest,
):
    """
    签发绑定到特定受信客户端 (clientId + origin) 的短期会话令牌 (`cli_*`)。
    安全门禁：仅允许持有有效宿主主密钥 (Master Token) 的受信 Host 进程调用，禁止 cli_* 或未鉴权进程调用。
    """
    header_token = extract_header_token(request)
    if not verify_token(header_token):
        raise HTTPException(
            status_code=401,
            detail="Unauthorized: 仅允许受信宿主使用主密钥签发客户端绑定令牌",
        )
    try:
        info = issue_client_token(
            client_id=payload.clientId,
            origin=payload.origin,
            ttl_seconds=payload.ttlSeconds,
        )
    except ValueError as e:
        raise HTTPException(status_code=403, detail=str(e))

    return {"success": True, **info}


@router.post("/api/auth/client-grant")
async def issue_client_grant_endpoint(
    request: Request,
    payload: ClientTokenRequest,
):
    """
    由受信宿主预签发绑定 (clientId + origin) 的 60s 一次性客户端引导码 (`gnt_*`)。
    仅接受有效宿主主密钥 (Master Token)。
    """
    header_token = extract_header_token(request)
    if not verify_token(header_token):
        raise HTTPException(
            status_code=401,
            detail="Unauthorized: 仅允许受信宿主使用主密钥签发客户端引导码",
        )
    try:
        info = issue_client_grant(
            client_id=payload.clientId,
            origin=payload.origin,
            ttl_seconds=payload.ttlSeconds,
        )
    except ValueError as e:
        raise HTTPException(status_code=403, detail=str(e))

    return {"success": True, **info}


@router.post("/api/auth/token/exchange")
async def exchange_client_grant_endpoint(
    request: Request,
    payload: ClientGrantExchangeRequest,
):
    """
    受信客户端凭宿主颁发的一次性引导码 (`gnt_*`)、精确 Origin 与 X-Client-Id 兑换绑定客户端会话令牌 (`cli_*`)。
    无 Origin 的本机进程、错误 Origin、错误 clientId 或重放引导码一律拒绝。
    """
    origin = request.headers.get("origin")
    client_id = (request.headers.get("x-client-id") or payload.clientId or "").strip()
    exchanged = exchange_client_grant(
        grant=payload.grant,
        client_id=client_id,
        origin=origin,
        ttl_seconds=payload.ttlSeconds,
    )
    if not exchanged:
        raise HTTPException(
            status_code=403,
            detail="Forbidden: 一次性引导码无效、已过期，或与当前客户端标识/Origin 不匹配",
        )
    return {"success": True, **exchanged}


@router.post("/api/auth/ticket")
async def issue_auth_ticket_endpoint(
    request: Request,
    payload: Optional[TicketRequest] = Body(default=None),
):
    """
    短时效一次性 Ticket 签发端点：
    - 接受有效主 Token（Host）或有效绑定客户端令牌 `cli_*`（须同时校验 X-Client-Id 与 Origin）
    - 严禁用 Ticket 续签 Ticket
    """
    header_token = extract_header_token(request)
    query_token = extract_query_token(request)
    authorized = False
    if header_token:
        if verify_token(header_token):
            authorized = True
        elif header_token.startswith("cli_") and verify_client_token(
            header_token,
            client_id=request.headers.get("x-client-id"),
            origin=request.headers.get("origin"),
        ):
            authorized = True
    elif query_token and verify_token(query_token):
        authorized = True

    if not authorized:
        raise HTTPException(
            status_code=401,
            detail="Unauthorized: 签发短时效 Ticket 必须提供有效主 Token 或已绑定客户端令牌",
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
def get_status(request: Request):
    """
    获取当前服务与各子系统登录状态（同步路由避免在主事件循环内争抢 cred_store._lock 与 DPAPI I/O）：
    - 未鉴权调用仅返回最小公共健康态 (status / version)，严禁向陌生本机进程泄露学号与姓名
    - 携带有效主 Token 或已绑定客户端令牌时返回完整登录态与用户身份
    """
    authed, auth_kind = verify_request_session(request)
    if not authed:
        return {
            "status": "online",
            "version": state.APP_VERSION,
            "authenticated": False,
        }

    creds = state.cred_store.load_credentials()
    has_saved_creds = bool(creds and (creds.get("username") or creds.get("cookies")))
    auth_type = creds.get("authType", "unified_sso") if creds else "unified_sso"

    return {
        "status": "online",
        "version": state.APP_VERSION,
        "authenticated": True,
        "authMode": auth_kind,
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


# ================== 统一身份认证微信扫码登录通道 ==================

@router.get("/api/auth/qrcode/new")
def create_sso_qrcode():
    """获取四川大学统一身份认证 (竹云 IDaaS `scdxwechat` + 微信开放平台) 动态扫码登录二维码"""
    try:
        return state.auth_hub.start_qrcode_session()
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取微信扫码登录二维码失败: {str(e)}")


@router.get("/api/auth/qrcode/status")
def check_sso_qrcode_status(code: str = Query(..., description="微信开放平台二维码唯一标识")):
    """
    非阻塞查询统一认证微信扫码状态 (WAITING / SCANNED / SUCCESS / CANCELLED / EXPIRED / ERROR)
    使用 WAITING -> SCANNED -> ACTIVATING -> COMPLETED 幂等状态机，防轮询并发把成功态覆盖为 EXPIRED。
    """
    status_code, msg, access_token = state.auth_hub.poll_qrcode_status_for_router(code)
    if status_code == "SUCCESS":
        phase, cached_res = state.auth_hub.begin_qrcode_activation(code)
        if phase == "COMPLETED" and cached_res is not None:
            return cached_res
        if phase == "ACTIVATING":
            return {
                "status": "SCANNED",
                "message": "微信已确认，正在激活教务与电费会话...",
            }
        if phase == "MISSING" or not access_token:
            return {
                "status": "EXPIRED",
                "message": "二维码已失效，请重新生成",
            }

        try:
            with state.auth_lock:
                state.api_cache.invalidate()
                state.reset_credential_breaker()
                (ok_urp, msg_urp, u_data), (ok_ele, msg_ele, e_data) = state.activate_dual_sessions_parallel(access_token)
                if not ok_urp and not ok_ele:
                    err_payload = {
                        "status": "ERROR",
                        "message": f"微信扫码认证已通过，但激活教务/电费会话失败（教务: {msg_urp}；电费: {msg_ele}）",
                    }
                    state.auth_hub.finish_qrcode_activation(code, err_payload)
                    return err_payload

                if ok_urp:
                    state.apply_urp_session(u_data["session"], u_data.get("username", ""), u_data.get("studentName", ""))
                if ok_ele:
                    state.apply_ele_and_wfw_sessions(e_data["session"], e_data.get("cusNo", ""), e_data.get("cusName", ""))

                state.cred_store.save_session_credentials(
                    cookies=u_data.get("cookies", {}) if ok_urp else {},
                    username=(u_data.get("username", "") if ok_urp else "") or (e_data.get("cusNo", "") if ok_ele else ""),
                    student_name=(u_data.get("studentName", "") if ok_urp else "") or (e_data.get("cusName", "") if ok_ele else ""),
                    auth_type="unified_sso_qrcode",
                    cus_no=e_data.get("cusNo", "") if ok_ele else "",
                    cus_name=e_data.get("cusName", "") if ok_ele else "",
                    ele_cookies=e_data.get("cookies", {}) if ok_ele else {},
                )

                ok_payload = {
                    "status": "SUCCESS",
                    "message": "微信扫码认证成功，已自动关联教务处与宿舍电费！",
                    "studentName": state.client.student_name or state.ele_client.cus_name,
                    "username": state.client.username or state.ele_client.cus_no,
                    "electricity": {
                        "cusNo": state.ele_client.cus_no,
                        "cusName": state.ele_client.cus_name,
                    },
                }
                state.auth_hub.finish_qrcode_activation(code, ok_payload)
                return ok_payload
        except Exception as exc:
            err_payload = {
                "status": "ERROR",
                "message": f"微信扫码认证后激活会话异常: {exc}",
            }
            state.auth_hub.finish_qrcode_activation(code, err_payload)
            return err_payload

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
                access_token = state.login_idscu_with_breaker(username, password, is_manual=True)

                (ok_urp, msg_urp, u_data), (ok_ele, _, e_data) = state.activate_dual_sessions_parallel(access_token)
                if ok_urp:
                    state.apply_urp_session(
                        u_data["session"],
                        u_data.get("username") or username,
                        u_data.get("studentName", ""),
                    )

                if ok_ele:
                    state.apply_ele_and_wfw_sessions(
                        e_data["session"],
                        e_data.get("cusNo") or username,
                        e_data.get("cusName", ""),
                    )

                student_name = state.client.student_name or state.ele_client.cus_name or username

                state.api_cache.invalidate()
                if remember:
                    extra_fields = {}
                    if ok_urp:
                        extra_fields["cookies"] = u_data.get("cookies") or serialize_cookiejar(u_data["session"].cookies)
                    if ok_ele:
                        extra_fields["eleCookies"] = e_data.get("cookies") or serialize_cookiejar(e_data["session"].cookies)
                        extra_fields["cusNo"] = e_data.get("cusNo") or username
                        extra_fields["cusName"] = e_data.get("cusName", "")
                    state.cred_store.save_credentials(
                        username=username,
                        password=password,
                        remember=True,
                        auth_type="unified_sso",
                        student_name=student_name,
                        **extra_fields,
                    )
                else:
                    state.cred_store.clear_credentials()

                return {
                    "success": True,
                    "authType": "unified_sso",
                    "message": (
                        "统一身份认证成功！教务处与电费系统已无缝打通"
                        if (ok_urp and ok_ele)
                        else f"统一身份认证成功（教务: {'就绪' if ok_urp else msg_urp}，电费: {'就绪' if ok_ele else '暂未激活'}）"
                    ),
                    "studentName": student_name,
                    "username": username,
                    "urpReady": state.client.is_logged_in,
                    "electricityReady": state.ele_client.is_logged_in,
                    "cusNo": state.ele_client.cus_no,
                    "cusName": state.ele_client.cus_name,
                }
            except (AuthInvalidCredentialsError, AuthAccountLockedError) as cred_err:
                raise HTTPException(status_code=400, detail=str(cred_err))
            except AuthUpstreamError as up_err:
                raise HTTPException(status_code=503, detail=str(up_err))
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


@router.get("/api/system/check-update")
async def check_system_update(refresh: bool = Query(default=False, description="是否跳过 6 小时缓存强制联网检查")):
    """检查 GitHub 上是否有可用的插件新版本"""
    return await asyncio.to_thread(check_plugin_update, force_refresh=refresh)

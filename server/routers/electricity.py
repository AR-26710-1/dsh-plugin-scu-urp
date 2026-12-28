"""
宿舍电费领域路由：实时查询、历史趋势、校区/楼栋/单元字典、房间切换、在线充值与防注入支付中转页
"""
import html
import os
import urllib.parse

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

import state
from auth_security import issue_ticket
from ele_history import get_electricity_trend, record_snapshot

router = APIRouter()

ALLOWED_PAY_GATEWAY_HOST = "pay.scu.edu.cn"


def _resolve_local_port(request=None) -> int:
    """动态解析当前服务监听端口，彻底修复 SCU_PORT 非 48080 时电费收银台跳转断裂"""
    if request is not None:
        url_port = getattr(request.url, "port", None)
        if isinstance(url_port, int) and 1 <= url_port <= 65535:
            return url_port
    raw = os.environ.get("SCU_PORT", "").strip()
    if raw:
        try:
            p = int(raw)
            if 1 <= p <= 65535:
                return p
        except ValueError:
            pass
    return 48080


def _call_ele_with_reauth(fn):
    """
    统一电费子路由调用封装：
    - 若首次调用后检测到 ele_client.is_logged_in 被置 False 或抛出认证失效异常，
      自动触发一次 Single-Flight force_refresh=True 静默续期并重试
    - 避免把上游超时/未认证裸抛成纯文本 500
    """
    state.ensure_electricity_authenticated()
    try:
        res = fn()
        if not state.ele_client.is_logged_in:
            state.ensure_electricity_authenticated(force_refresh=True)
            res = fn()
        return res
    except HTTPException:
        raise
    except Exception as exc:
        msg = str(exc)
        if any(k in msg for k in ("会话", "过期", "登录", "未认证", "302", "401")):
            state.ensure_electricity_authenticated(force_refresh=True)
            return fn()
        raise HTTPException(status_code=503, detail=f"电费系统调用异常: {msg}")


def is_valid_scu_pay_url(pay_url: str) -> bool:
    """
    强制校验支付中转目标 URL 必须属于 https://pay.scu.edu.cn/ 白名单：
    - 必须为 https 协议
    - 主机名必须精确等于 pay.scu.edu.cn（防御 pay.scu.edu.cn.evil.com 后缀伪造）
    - 禁止内嵌 userinfo (@) 或非标准端口
    """
    if not pay_url or not isinstance(pay_url, str):
        return False
    try:
        parsed = urllib.parse.urlparse(pay_url.strip())
    except Exception:
        return False
    if parsed.scheme.lower() != "https":
        return False
    if parsed.username or parsed.password:
        return False
    if (parsed.hostname or "").lower() != ALLOWED_PAY_GATEWAY_HOST:
        return False
    if parsed.port not in (None, 443):
        return False
    if not parsed.path.startswith("/"):
        return False
    return True


class ElectricityRechargeRequest(BaseModel):
    type: int = 1  # 1 为宿舍照明电费, 2 为空调动力电费
    amount: float = 10.0


@router.get("/api/electricity/status")
def get_electricity_status_api(refresh: bool = Query(default=False, description="是否跳过30秒缓存强制刷新")):
    """获取当前宿舍的空调电费与照明电费数据 (Single-Flight 30秒内存缓存，自动打点持久化)"""
    state.ensure_electricity_authenticated()

    def _fetch_ele() -> dict:
        data = state.ele_client.query_electricity()
        if not data.get("success"):
            try:
                state.ensure_electricity_authenticated(force_refresh=True)
                data = state.ele_client.query_electricity()
            except HTTPException:
                raise
            except Exception:
                pass
        if not data.get("success"):
            raise HTTPException(status_code=503, detail=data.get("message") or "获取电费信息失败")
        try:
            air_b = data.get("air", {}).get("balance") if data.get("air") else None
            light_b = data.get("light", {}).get("balance") if data.get("light") else None
            record_snapshot(data.get("roomDisplay", ""), air_b, light_b, 0.5464)
        except Exception as e:
            print(f"[EleHistory] 自动记录快照异常: {e}")
        return data

    return state.api_cache.get_or_fetch(
        "electricity_status",
        ttl_seconds=30,
        fetcher=_fetch_ele,
        force_refresh=refresh,
        cache_if=lambda d: isinstance(d, dict) and bool(d.get("success")),
    )


@router.get("/api/electricity/history")
def get_electricity_history_api(days: int = Query(default=14, description="查询近N天耗电历史")):
    """获取宿舍电费历史抄表快照、每日耗电量变化与趋势分析数据（同步路由避免事件循环锁争抢）"""
    try:
        return get_electricity_trend(days=max(3, min(90, days)))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"获取电费历史分析异常: {str(e)}")


@router.get("/api/electricity/campuses")
def get_electricity_campuses():
    """获取电费系统的校区列表"""
    return {"campuses": _call_ele_with_reauth(state.ele_client.get_campuses)}


@router.get("/api/electricity/buildings")
def get_electricity_buildings(schoolCode: str = Query(..., description="校区代码")):
    """根据校区代码获取楼栋列表"""
    return {"buildings": _call_ele_with_reauth(lambda: state.ele_client.get_buildings(schoolCode))}


@router.get("/api/electricity/units")
def get_electricity_units(
    schoolCode: str = Query(..., description="校区代码"),
    regCode: str = Query(..., description="楼栋代码"),
):
    """根据校区与楼栋代码获取单元列表"""
    return {"units": _call_ele_with_reauth(lambda: state.ele_client.get_units(schoolCode, regCode))}


@router.post("/api/electricity/verify-room")
def verify_room_api(payload: dict = Body(...)):
    """校验并切换绑定到新宿舍房间"""
    school_code = str(payload.get("schoolCode") or "").strip()
    reg_code = str(payload.get("regCode") or "").strip()
    unit_code = str(payload.get("unitCode") or "").strip()
    room_no = str(payload.get("roomNo") or "").strip()

    if not school_code or not reg_code or not room_no:
        raise HTTPException(status_code=400, detail="校区、楼栋与房间号均不能为空")

    ok, msg = _call_ele_with_reauth(lambda: state.ele_client.verify_room(school_code, reg_code, unit_code, room_no))
    if not ok:
        raise HTTPException(status_code=400, detail=msg)

    state.api_cache.invalidate("electricity_status")
    latest = _call_ele_with_reauth(state.ele_client.query_electricity)
    if isinstance(latest, dict) and latest.get("success"):
        state.api_cache.set("electricity_status", latest)
    return {
        "success": True,
        "message": msg,
        "electricity": latest,
    }


@router.post("/api/electricity/recharge")
def recharge_electricity_api(request: Request, req: ElectricityRechargeRequest):
    """
    创建宿舍电费在线充值订单并获取四川大学官方统一支付网关凭证与收银台表单
    - type=1 为宿舍照明电，type=2 为空调动力电，金额 1~500 元
    - gatewayUrl 动态使用当前服务端口 + 短时效一次性 pay Ticket
    """
    if req.type not in (1, 2):
        raise HTTPException(status_code=400, detail="用电回路类型仅支持 1 (宿舍照明电) 或 2 (空调动力电)")
    if req.amount < 1 or req.amount > 500:
        raise HTTPException(status_code=400, detail="单次充值金额须在 1 ~ 500 元范围之内")

    res = _call_ele_with_reauth(lambda: state.ele_client.create_recharge_order(fee_type=req.type, amount=req.amount))
    if not res.get("success"):
        raise HTTPException(status_code=503, detail=res.get("message", "创建电费充值订单失败"))

    order_no = str(res.get("orderNo") or "")
    if order_no:
        state.save_recharge_order(order_no, res)

    port = _resolve_local_port(request)
    ticket_info = issue_ticket(scope="pay")
    encoded_order_no = urllib.parse.quote(order_no, safe="")
    encoded_ticket = urllib.parse.quote(ticket_info["ticket"], safe="")
    res["gatewayUrl"] = f"http://127.0.0.1:{port}/api/electricity/pay_gateway?orderNo={encoded_order_no}&token={encoded_ticket}"
    res["payTicketExpiresIn"] = ticket_info["expiresIn"]
    return res


@router.get("/api/electricity/pay_gateway", response_class=HTMLResponse)
def electricity_pay_gateway_api(orderNo: str = Query(..., description="电费充值订单编号")):
    """
    提供川大官方收银台自提交中转页面：
    - 订单受 15 分钟 TTL 限制
    - 强制校验 pay_url 属于 https://pay.scu.edu.cn/ 白名单
    - 对所有动态展示与表单属性均做 html.escape(..., quote=True) 防 XSS/属性注入
    """
    order = state.get_recharge_order(orderNo)
    if not order:
        return HTMLResponse(
            content="""<!DOCTYPE html><html><head><meta charset='utf-8'><title>订单失效</title></head>
            <body style='font-family:sans-serif;text-align:center;padding:50px;'>
            <h3 style='color:#ef4444;'>未找到对应的电费充值订单或会话已过期</h3>
            <p style='color:#71717a;'>请返回教务处插件页面重新发起充值。</p>
            </body></html>""",
            status_code=404,
        )

    pay_url = str(order.get("payUrl") or "https://pay.scu.edu.cn/paycenter/gateway_web").strip()
    if not is_valid_scu_pay_url(pay_url):
        return HTMLResponse(
            content="""<!DOCTYPE html><html><head><meta charset='utf-8'><title>非法支付网关</title></head>
            <body style='font-family:sans-serif;text-align:center;padding:50px;'>
            <h3 style='color:#ef4444;'>安全拦截：支付网关地址不在四川大学官方白名单内</h3>
            <p style='color:#71717a;'>系统仅允许向 https://pay.scu.edu.cn/ 提交支付表单。</p>
            </body></html>""",
            status_code=400,
        )

    post_data = order.get("postData") or {}
    json_val = str(post_data.get("json") or "")
    sig_val = str(post_data.get("signature") or "")
    try:
        amount = float(order.get("amount", 0))
    except (TypeError, ValueError):
        amount = 0.0
    fee_type = str(order.get("feeType") or "宿舍用电")
    room_name = str(order.get("roomName") or "")

    # 全面 HTML 与属性安全转义
    escaped_order_no = html.escape(str(orderNo), quote=True)
    escaped_fee_type = html.escape(fee_type, quote=True)
    escaped_room_name = html.escape(room_name, quote=True)
    escaped_pay_url = html.escape(pay_url, quote=True)
    escaped_json = html.escape(json_val, quote=True)
    escaped_sig = html.escape(sig_val, quote=True)

    html_content = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>正在连接四川大学官方支付收银台...</title>
  <style>
    * {{ box-sizing: border-box; }}
    body {{
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      margin: 0;
      padding: 20px;
      background: #fbfbfb;
      color: #18181b;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }}
    .card {{
      background: #ffffff;
      border: 1px solid rgba(125, 125, 125, 0.16);
      border-radius: 14px;
      padding: 36px 32px;
      max-width: 440px;
      width: 100%;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.05);
      text-align: center;
    }}
    .icon-box {{
      width: 54px;
      height: 54px;
      border-radius: 50%;
      background: rgba(16, 185, 129, 0.1);
      color: #10b981;
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto 16px auto;
      font-size: 24px;
    }}
    .title {{ font-size: 18px; font-weight: 600; margin: 0 0 8px 0; }}
    .subtitle {{ font-size: 13px; color: #71717a; margin: 0 0 20px 0; line-height: 1.5; }}
    .info-list {{
      background: rgba(125, 125, 125, 0.04);
      border: 1px solid rgba(125, 125, 125, 0.08);
      border-radius: 8px;
      padding: 14px 18px;
      font-size: 13px;
      text-align: left;
      margin-bottom: 24px;
      line-height: 1.8;
    }}
    .btn {{
      display: inline-block;
      width: 100%;
      padding: 12px 20px;
      background: #18181b;
      color: #ffffff;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 0.15s ease;
      text-decoration: none;
    }}
    .btn:hover {{ opacity: 0.9; }}
    .footer-tip {{ font-size: 11px; color: #a1a1aa; margin-top: 14px; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="icon-box">⚡</div>
    <div class="title">正在安全进入四川大学收银台</div>
    <div class="subtitle">订单已成功创建，系统正在通过官方统一支付网关安全拉起收银台...</div>
    <div class="info-list">
      <div><strong>订单编号:</strong> {escaped_order_no}</div>
      <div><strong>充值项目:</strong> {escaped_fee_type}</div>
      <div><strong>充值房间:</strong> {escaped_room_name}</div>
      <div><strong>支付金额:</strong> <span style="font-size: 16px; font-weight: 700; color: #ec1717;">¥ {amount:.2f} 元</span></div>
    </div>
    <form id="officialPayForm" method="POST" action="{escaped_pay_url}">
      <input type="hidden" name="json" value="{escaped_json}">
      <input type="hidden" name="signature" value="{escaped_sig}">
      <button type="submit" class="btn" id="submitBtn">立即前往四川大学官方收银台</button>
    </form>
    <div class="footer-tip">若浏览器未在 2 秒内自动跳转，请点击上方按钮前往支付</div>
  </div>
  <script>
    window.addEventListener('load', function() {{
      setTimeout(function() {{
        try {{
          var form = document.getElementById('officialPayForm');
          var btn = document.getElementById('submitBtn');
          if (form) {{
            if (btn) btn.innerText = '正在进入收银台...';
            form.submit();
          }}
        }} catch(e) {{
          console.error('自动提交失败:', e);
        }}
      }}, 50);
    }});
  </script>
</body>
</html>
"""
    return HTMLResponse(content=html_content)

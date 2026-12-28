"""
局域网日历一键扫码直导服务
安全设计：
- 不暴露主服务 127.0.0.1:48080，按需懒启动绑定 0.0.0.0 随机高端口的轻量 HTTP 服务
- 仅服务已登记的短时效一次性/限时随机 Token (/c/<token> 与 /c/<token>/<filename>)，其余任意路径返回 404
- 禁止目录浏览，禁止访问任何教务/个人凭据接口，默认 300 秒自动过期清理
"""
import html
import ipaddress
import re
import secrets
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, unquote

from qr_svg import render_qr_svg_data_url

DEFAULT_SHARE_TTL_SECONDS = 300
MAX_ACTIVE_SHARES = 8
_RE_SAFE_FILENAME = re.compile(r"[^A-Za-z0-9._-]")


_CGNAT_NET = ipaddress.IPv4Network("100.64.0.0/10")       # Tailscale / 校园异地组网
_BENCHMARK_NET = ipaddress.IPv4Network("198.18.0.0/15")  # Clash / Mihomo / Sing-box TUN
_DOCKER_WSL_NET = ipaddress.IPv4Network("172.16.0.0/12") # WSL2 / Hyper-V / Docker 默认网段
_RE_VIRTUAL_IFACE = re.compile(
    r"(vethernet|wsl|hyper-?v|vmware|virtualbox|vbox|clash|mihomo|sing-?box|tun|tap|tailscale|zerotier|wireguard|loopback|npcap)",
    re.IGNORECASE,
)


def _is_virtual_ip_hint(ip_str: str) -> bool:
    """启发式标注常见代理/虚拟机/异地组网网卡段，避免多网卡误选不可达 IP"""
    try:
        addr = ipaddress.IPv4Address(ip_str)
    except ValueError:
        return True
    if addr in _BENCHMARK_NET or addr in _CGNAT_NET or addr in _DOCKER_WSL_NET:
        return True
    if ip_str.startswith(("192.168.56.", "192.168.99.", "192.168.137.", "26.")):
        return True
    return False


def _probe_outbound_ipv4(target_host: str = "8.8.8.8") -> Optional[str]:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(0.35)
            s.connect((target_host, 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith(("127.", "169.254.", "0.")):
                return ip
    except OSError:
        pass
    return None


def detect_lan_ipv4_candidates() -> List[Dict[str, Any]]:
    """探测本机可用的局域网 IPv4 地址候选列表，绕过 Clash TUN / WSL2 / Tailscale 优先真实 LAN IP"""
    lan_probe_ip = (
        _probe_outbound_ipv4("192.168.1.1")
        or _probe_outbound_ipv4("192.168.0.1")
        or _probe_outbound_ipv4("10.0.0.1")
    )
    pub_probe_ip = _probe_outbound_ipv4("114.114.114.114") or _probe_outbound_ipv4("8.8.8.8")
    # 若公网探测命中的是虚拟 TUN 网卡，则优先采用私网网关探测结果
    default_ip = lan_probe_ip if (pub_probe_ip and _is_virtual_ip_hint(pub_probe_ip) and lan_probe_ip) else (pub_probe_ip or lan_probe_ip)

    discovered: List[str] = []
    for probe_ip in (lan_probe_ip, pub_probe_ip):
        if probe_ip and probe_ip not in discovered:
            discovered.append(probe_ip)

    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET, socket.SOCK_STREAM):
            ip = info[4][0]
            if ip and ip not in discovered:
                discovered.append(ip)
    except OSError:
        pass

    valid_items: List[Tuple[int, Dict[str, Any]]] = []
    for ip in discovered:
        try:
            addr = ipaddress.IPv4Address(ip)
        except ValueError:
            continue
        if addr.is_loopback or addr.is_link_local or addr.is_unspecified or addr.is_multicast:
            continue

        is_default = ip == default_ip
        is_virtual = _is_virtual_ip_hint(ip)
        is_private = addr.is_private

        # 排序分数：越小越靠前
        if is_default and not is_virtual:
            rank = 0
        elif is_private and not is_virtual:
            if ip.startswith("192.168."):
                rank = 1
            elif ip.startswith("10."):
                rank = 2
            else:
                rank = 3
        elif is_default:
            rank = 4
        elif is_private:
            rank = 5
        else:
            rank = 6

        label = ip
        if is_default and not is_virtual:
            label = f"{ip} (推荐 · 当前局域网)"
        elif is_virtual:
            label = f"{ip} (虚拟网卡/代理)"
        elif is_private:
            label = f"{ip} (局域网)"

        valid_items.append((
            rank,
            {
                "ip": ip,
                "label": label,
                "isDefault": is_default,
                "isVirtualHint": is_virtual,
            },
        ))

    valid_items.sort(key=lambda item: (item[0], item[1]["ip"]))
    candidates = [item[1] for item in valid_items]

    if not candidates:
        candidates.append({
            "ip": "127.0.0.1",
            "label": "127.0.0.1 (未检测到局域网 IP)",
            "isDefault": True,
            "isVirtualHint": False,
        })

    return candidates


def _build_mobile_landing_html(
    *,
    title: str,
    subtitle: str,
    event_count: int,
    ics_path: str,
    filename: str,
    expires_in_sec: int,
) -> str:
    safe_title = html.escape(title or "四川大学日历同步")
    safe_sub = html.escape(subtitle or "系统日历一键导入")
    safe_href = html.escape(ics_path, quote=True)
    safe_file = html.escape(filename)
    mins = max(1, (int(expires_in_sec) + 59) // 60)

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>{safe_title}</title>
  <style>
    :root {{
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --text: #111827;
      --sub: #6b7280;
      --border: #e5e7eb;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --warn-bg: #fffbeb;
      --warn-border: #fde68a;
      --warn-text: #92400e;
    }}
    @media (prefers-color-scheme: dark) {{
      :root {{
        --bg: #111317;
        --card: #1b1e24;
        --text: #f3f4f6;
        --sub: #9ca3af;
        --border: #2c313c;
        --primary: #3b82f6;
        --primary-hover: #2563eb;
        --warn-bg: #292112;
        --warn-border: #6b4e16;
        --warn-text: #fcd34d;
      }}
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      padding: 20px 16px 36px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      justify-content: center;
    }}
    .wrap {{ width: 100%; max-width: 440px; }}
    .card {{
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 22px 18px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.06);
    }}
    .badge {{
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: rgba(37, 99, 235, 0.12);
      color: var(--primary);
      margin-bottom: 10px;
    }}
    h1 {{ margin: 0 0 6px; font-size: 20px; line-height: 1.35; }}
    .sub {{ margin: 0 0 18px; font-size: 13.5px; color: var(--sub); line-height: 1.5; }}
    .meta {{
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      padding: 12px;
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 18px;
      font-size: 13px;
    }}
    .meta-k {{ color: var(--sub); font-size: 12px; margin-bottom: 3px; }}
    .meta-v {{ font-weight: 600; word-break: break-all; }}
    .btn {{
      display: block;
      width: 100%;
      padding: 14px 16px;
      border-radius: 12px;
      background: var(--primary);
      color: #ffffff;
      text-align: center;
      text-decoration: none;
      font-size: 16px;
      font-weight: 650;
    }}
    .btn:active {{ background: var(--primary-hover); }}
    .wx-tip {{
      display: none;
      margin-top: 14px;
      padding: 12px;
      border-radius: 12px;
      background: var(--warn-bg);
      border: 1px solid var(--warn-border);
      color: var(--warn-text);
      font-size: 13px;
      line-height: 1.55;
    }}
    .tips {{
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 12.5px;
      color: var(--sub);
      line-height: 1.65;
    }}
    .tips b {{ color: var(--text); }}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="badge">四川大学教务助手 · 局域网直传</div>
      <h1>{safe_title}</h1>
      <p class="sub">{safe_sub}</p>
      <div class="meta">
        <div>
          <div class="meta-k">包含日程数</div>
          <div class="meta-v">{int(event_count)} 条</div>
        </div>
        <div>
          <div class="meta-k">临时链接有效期</div>
          <div class="meta-v">约 {mins} 分钟</div>
        </div>
      </div>
      <a class="btn" href="{safe_href}">一键导入手机系统日历</a>
      <div id="wxTip" class="wx-tip">
        检测到当前处于微信内打开：微信可能会拦截日历文件拉起，请点击右上角 <b>···</b> 选择 <b>「在默认浏览器打开」</b>（iPhone 请选 <b>Safari</b>）后再点上方按钮即可一键导入。
      </div>
      <div class="tips">
        <div><b>iPhone / iPad：</b>使用自带相机或 Safari 打开点击按钮，系统会直接弹出「添加到日历」确认页，点击右上角「全部添加」即可。</div>
        <div style="margin-top:6px;"><b>Android / 鸿蒙：</b>点击下载 <code>{safe_file}</code> 后，在浏览器下载记录或通知栏点击该文件，选择「日历」打开即可批量导入。</div>
      </div>
    </div>
  </div>
  <script>
    if (/MicroMessenger/i.test(navigator.userAgent || "")) {{
      document.getElementById("wxTip").style.display = "block";
    }}
  </script>
</body>
</html>"""


class LanCalendarShareManager:
    """局域网日历临时分享管理器（按需懒启动 HTTP 服务，绑定随机端口，严控 Token 访问范围）"""

    def __init__(self, ttl_seconds: int = DEFAULT_SHARE_TTL_SECONDS, idle_shutdown_seconds: float = 20.0):
        self._lock = threading.RLock()
        self._ttl_seconds = max(30, int(ttl_seconds))
        self._idle_shutdown_seconds = max(1.0, float(idle_shutdown_seconds))
        self._idle_timer: Optional[threading.Timer] = None
        self._shares: Dict[str, Dict[str, Any]] = {}
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._port: int = 0

    def _cancel_idle_timer_locked(self) -> None:
        if self._idle_timer is not None:
            try:
                self._idle_timer.cancel()
            except Exception:
                pass
            self._idle_timer = None

    def _prune_locked(self) -> None:
        now = time.time()
        expired = [tok for tok, item in self._shares.items() if item["expiresAt"] <= now]
        for tok in expired:
            self._shares.pop(tok, None)

    def _ensure_server_locked(self) -> int:
        if self._server is not None and self._port > 0:
            return self._port

        manager = self

        class _ShareHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            timeout = 10

            def log_message(self, format, *args):
                return

            def _send_bytes(self, status: int, content_type: str, body: bytes, extra_headers: Optional[Dict[str, str]] = None) -> None:
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Cache-Control", "no-store, max-age=0")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.send_header("Connection", "close")
                    if extra_headers:
                        for k, v in extra_headers.items():
                            self.send_header(k, v)
                    self.end_headers()
                    if self.command != "HEAD":
                        self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, socket.timeout, OSError):
                    return

            def do_HEAD(self):
                self.do_GET()

            def do_GET(self):
                raw_path = (self.path or "").split("?", 1)[0]
                parts = [p for p in raw_path.split("/") if p]
                # 仅允许 /c/<token> 或 /c/<token>/<filename>
                if len(parts) not in (2, 3) or parts[0] != "c":
                    self._send_bytes(404, "text/plain; charset=utf-8", b"Not Found")
                    return

                token = unquote(parts[1])
                share = manager.get_valid_share(token)
                if not share:
                    expired_html = (
                        "<!DOCTYPE html><html lang='zh-CN'><meta charset='utf-8'>"
                        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                        "<body style='font-family:sans-serif;padding:32px;text-align:center'>"
                        "<h3>该日历分享链接已过期或已关闭</h3>"
                        "<p style='color:#666'>请在电脑端重新点击「生成扫码链接」。</p>"
                        "</body></html>"
                    ).encode("utf-8")
                    self._send_bytes(404, "text/html; charset=utf-8", expired_html)
                    return

                if len(parts) == 2:
                    ics_path = f"/c/{quote(token)}/{quote(share['filename'])}"
                    remaining = max(1, int(share["expiresAt"] - time.time()))
                    page = _build_mobile_landing_html(
                        title=share["title"],
                        subtitle=share["subtitle"],
                        event_count=share["eventCount"],
                        ics_path=ics_path,
                        filename=share["filename"],
                        expires_in_sec=remaining,
                    ).encode("utf-8")
                    self._send_bytes(200, "text/html; charset=utf-8", page)
                    return

                req_file = unquote(parts[2])
                if req_file != share["filename"]:
                    self._send_bytes(404, "text/plain; charset=utf-8", b"Not Found")
                    return

                ua = (self.headers.get("User-Agent") or "")
                is_apple_browser = bool(re.search(r"iPhone|iPad|Macintosh", ua, re.I)) and ("MicroMessenger" not in ua)
                disp_type = "inline" if is_apple_browser else "attachment"
                ics_bytes = share["icsBytes"]
                self._send_bytes(
                    200,
                    "text/calendar; charset=utf-8",
                    ics_bytes,
                    extra_headers={
                        "Content-Disposition": f'{disp_type}; filename="{share["filename"]}"',
                    },
                )

        class _ReuseThreadingServer(ThreadingHTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        server = _ReuseThreadingServer(("0.0.0.0", 0), _ShareHandler)
        port = int(server.server_address[1])
        thread = threading.Thread(
            target=server.serve_forever,
            name=f"scu-lan-ics-{port}",
            daemon=True,
        )
        thread.start()
        self._server = server
        self._thread = thread
        self._port = port
        return port

    def get_valid_share(self, token: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            self._prune_locked()
            item = self._shares.get(token)
            if not item:
                return None
            return dict(item)

    def _build_share_response(self, token: str, share: Dict[str, Any], port: int) -> Dict[str, Any]:
        selected_ip = share["selectedIp"]
        base_url = f"http://{selected_ip}:{port}/c/{token}"
        direct_ics_url = f"{base_url}/{quote(share['filename'])}"
        qr_svg_data_url = render_qr_svg_data_url(base_url, ec_level="M")
        expires_in = max(1, int(share["expiresAt"] - time.time()))
        return {
            "success": True,
            "token": token,
            "url": base_url,
            "directIcsUrl": direct_ics_url,
            "selectedIp": selected_ip,
            "candidateIps": share["candidateIps"],
            "port": port,
            "expiresIn": expires_in,
            "expiresAt": int(share["expiresAt"]),
            "qrSvgDataUrl": qr_svg_data_url,
            "eventCount": share["eventCount"],
            "filename": share["filename"],
            "title": share["title"],
        }

    def create_share(
        self,
        *,
        ics_text: str,
        filename: str,
        event_count: int,
        title: str = "四川大学日历同步",
        subtitle: str = "扫描后点击按钮即可导入手机系统日历",
        preferred_ip: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
    ) -> Dict[str, Any]:
        safe_name = _RE_SAFE_FILENAME.sub("_", (filename or "scu_calendar.ics").strip())
        if not safe_name.endswith(".ics"):
            safe_name += ".ics"

        candidates = detect_lan_ipv4_candidates()
        candidate_ip_set = {c["ip"] for c in candidates}
        selected_ip = preferred_ip if (preferred_ip and preferred_ip in candidate_ip_set) else candidates[0]["ip"]

        ttl = max(30, int(ttl_seconds or self._ttl_seconds))
        token = secrets.token_urlsafe(12)
        now = time.time()

        with self._lock:
            self._cancel_idle_timer_locked()
            self._prune_locked()
            while len(self._shares) >= MAX_ACTIVE_SHARES:
                oldest_tok = min(self._shares.items(), key=lambda kv: kv[1]["createdAt"])[0]
                self._shares.pop(oldest_tok, None)

            port = self._ensure_server_locked()
            share_record = {
                "token": token,
                "icsBytes": (ics_text or "").encode("utf-8"),
                "filename": safe_name,
                "eventCount": int(event_count),
                "title": title,
                "subtitle": subtitle,
                "selectedIp": selected_ip,
                "candidateIps": candidates,
                "createdAt": now,
                "expiresAt": now + ttl,
            }
            self._shares[token] = share_record
            self._schedule_expiry_shutdown_locked()
            return self._build_share_response(token, share_record, port)

    def switch_ip(self, token: str, ip: str) -> Optional[Dict[str, Any]]:
        clean_ip = (ip or "").strip()
        with self._lock:
            self._prune_locked()
            share = self._shares.get(token)
            if not share:
                return None
            allowed = {c["ip"] for c in share["candidateIps"]}
            if clean_ip not in allowed:
                raise ValueError(f"非本机候选局域网 IP: {clean_ip}")
            share["selectedIp"] = clean_ip
            port = self._ensure_server_locked()
            return self._build_share_response(token, share, port)

    def _schedule_expiry_shutdown_locked(self) -> None:
        """按当前所有分享中最晚过期时间安排自动空闲回收，避免关闭弹窗未撤销时 0.0.0.0 端口常驻"""
        if self._server is None or not self._shares:
            return
        max_expires = max(float(s.get("expiresAt", 0)) for s in self._shares.values())
        delay = max(1.0, (max_expires - time.time()) + self._idle_shutdown_seconds)
        self._cancel_idle_timer_locked()
        timer = threading.Timer(delay, self._close_server_if_still_idle)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _schedule_idle_shutdown(self) -> None:
        """延迟空闲回收：撤销后保留短窗口确保紧邻请求稳定收到 HTTP 404，随后自动释放 0.0.0.0 端口"""
        with self._lock:
            self._prune_locked()
            if self._shares or self._server is None:
                return
            self._cancel_idle_timer_locked()
            timer = threading.Timer(self._idle_shutdown_seconds, self._close_server_if_still_idle)
            timer.daemon = True
            self._idle_timer = timer
            timer.start()

    def _close_server_if_still_idle(self) -> None:
        server_to_close = None
        with self._lock:
            self._idle_timer = None
            self._prune_locked()
            if not self._shares and self._server is not None:
                server_to_close = self._server
                self._server = None
                self._thread = None
                self._port = 0
        if server_to_close is not None:
            try:
                server_to_close.shutdown()
                server_to_close.server_close()
            except Exception:
                pass

    def revoke_share(self, token: str) -> bool:
        with self._lock:
            removed = self._shares.pop(token, None) is not None
        if removed:
            self._schedule_idle_shutdown()
        return removed

    def shutdown(self) -> None:
        with self._lock:
            self._cancel_idle_timer_locked()
            self._shares.clear()
            server = self._server
            self._server = None
            self._thread = None
            self._port = 0
        if server is not None:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass


lan_share_manager = LanCalendarShareManager()

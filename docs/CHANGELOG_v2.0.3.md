# 川大教务助手 (SCU URP Assistant) v2.0.3 变更日志

> **定位**：全栈可靠性「异常率下降 100 倍」重构 + 白盒安全审计 4 项加固 + 发版前跨栈深度终审修复 + 前端自动化测试基线补齐。  
> **兼容范围**：Tauri 2 独立桌面端 / DeepSeek Harness (DSH) 插件 / 独立 Rust MCP Server 三端 100% 兼容。

---

## 一、可靠性与架构升级（L0 ~ L3 全栈重构）

### 1. L0 启动链路与三端数据目录统一
- **零阻塞冷启动**：`server/app.py` 移出导入期同步网络探活，`lifespan` 启动阶段纯内存 `<1ms` 恢复凭据与 Cookie，后台异步预热会话，服务首帧监听提速至百毫秒级。
- **Windows 数据与密钥目录统一**：Tauri 桌面端、DSH 插件、`start.bat` 与 `scu-mcp` 默认统一收敛至 `%APPDATA%\scu-urp`（首次启动自动无损迁移旧 `server/` 下的凭据、密钥与 `data/*.json`），彻底消除跨宿主 401 失配。
- **动态端口发现与防并发撞车**：新增 `runtime.json` 动态端口通告与回环安全校验（Tauri、DSH、MCP 三端互通），配合 OS 文件锁 `boot_<port>.lock`、绕过代理的 `/api/health` 指纹探针与 Python 环境变量全面净化，根除 `WinError 10054`、`Errno 10048` 及宿主机 `PIL._imaging` ABI 冲突。
- **独立 Rust MCP 无窗口自拉起**：新增 `mcp/src/launcher.rs`，支持回环 `.no_proxy()`、安装包自带嵌入式 `python-runtime` 优先探测、`runtime.json` 断连热发现与按需无控制台窗口自动拉起后端。

### 2. L1 后端网关、防锁号保护与持久化加固
- **防全校账号锁号熔断器**：引入 `(username, sha256(password))` 内存熔断器（密码错误静默重试 `<=1` 次即熔断，锁号冷却 15 分钟），覆盖教务、电费与微服务全部自动续期路径，并严格隔离 `legacy_urp` 与 `unified_sso` 两套密码体系。
- **跨子域 Cookie 与 Session 隔离**：`serialize_cookiejar` 彻底消除跨子域同名 `JSESSIONID` 引发的 `CookieConflictError`；`ele_client` 与 `wfw_client` 使用完全独立的克隆 `Session`；微信扫码升级为 30s 幂等状态机并保护 240s 边界活跃激活会话。
- **缓存与原子落盘**：`ApiCache.get_or_fetch` 支持 Per-Key Single-Flight、异常共享与登出/切号代次防串号；Windows 文件替换增加 6 次微退避重试与主密钥防误覆写保护；全局异常处理器统一输出结构化 JSON，杜绝裸 500 导致前端二次解析崩溃。

### 3. L2 爬虫、抢课引擎与 Android 日历同步零死锁
- **真 Single-Flight 与零死锁**：URP 请求与培养方案查询引入 `_auth_epoch` 世代校验与单调时钟水位线，严格遵守 `state.auth_lock -> client._session_lock` 单向锁序；修复 `get_exams()` 考风考纪抽题锁内发请求潜在 AB-BA 死锁。
- **抢课引擎世代隔离**：每轮运行分配独立 `run_stop_ev` 与递增 `run_gen`，根治快速启停双线程互踩与取消定时死锁；修复停止瞬间选课成功被吞与 `requeue_task` 未清零连续失败计数问题；SSE 日志流支持滑窗防 `QueueFull`、ID 去重与优雅关停秒断。
- **Android ADB 日历同步与局域网分享**：`_run_adb` 改用双 `TemporaryFile` 彻底消除 Windows `adb fork-server` 继承管道死锁；单次批量预查重提速约 45%；修复旧版 Toybox `sed` 误删末尾字母 `r` 问题并补齐清理并发锁；局域网分享识别 WSL2/Hyper-V/Tailscale/Clash TUN 虚拟网卡，并在链接自然过期后自动回收 `0.0.0.0` 监听端口。

### 4. L3 前端离线优先、防串号与崩溃自愈
- **离线快照秒开**：存在本地快照时 `<16ms` 首屏直出；`SCU_CACHE` 损坏 JSON / 非法 schema 自动清理自愈并按代次防在途旧请求回写；`SCU_CUSTOM_SCHEDULE_STORE` 不可变返回且遇 `QuotaExceededError` 自动淘汰旧学术缓存自救。
- **网络层单飞与防重发**：`getAuthToken` 单飞刷新锁修复并发清缓存竞态并补齐宿主代理/IPC 超时；严格禁止非幂等 POST（如电费下单）在断连时静默重发（前端与 DSH `index.js` 双重保障）；`safeReadJson` 兼容 502/504 非 JSON 响应。
- **切换学号清扫与错误边界自愈**：退出/切换学号全量清理学术缓存、自定义课表、待办、已忽略培养方案、在途 GET 去重表与快照态；为课表、培养方案、微服务及顶层工作台 `ErrorBoundary` 补齐一键「清除缓存并恢复」自愈路径。

---

## 二、安全加固（TODO-SEC-1 ~ TODO-SEC-4 及终审深化）

1. **ADB 日历同步零双引号展开**：行尾哨兵清洗 + 纯单引号 `_sh_single_quote` + `tr -d '\r'` + `grep -F -q --` 固定串匹配，彻底消除特殊课程名引发的 Shell 展开与正则干扰。
2. **Tauri 2 WebView CSP 精确白名单**：收紧 `"csp": null` 为最小白名单策略，仅放行 `'self'`、Tauri v2 IPC、本地回环后端、`data:`/`blob:` 与微信/微服图片域，禁用 `object-src` 与外部 `frame-ancestors`。
3. **API 文档默认鉴权收敛与全链路敏感信息脱敏**：`/docs`、`/redoc`、`/openapi.json` 默认须鉴权（仅 `SCU_ENABLE_DOCS=1` 开放）；全局异常处理器（含 `HTTPException`）与日志全面脱敏明文/URL 编码/驼峰/JSON/Basic/Bearer/Cookie/Set-Cookie 凭据及主密钥片段。
4. **Windows 本地敏感密钥 Protected DACL 权限收紧**：Python 后端、Tauri Rust（对齐安全 Win32 FFI）与 DSH `index.js`（SID 级 `icacls`）三端统一在临时文件写入前即施加受保护 DACL（仅授予 `SYSTEM` / `Administrators` / 当前登录用户 SID 完全控制并阻断继承），消除落盘 TOCTOU 窗口。
5. **MCP `runtime.json` 防 SSRF 校验**：`scu-mcp` 读取 `runtime.json` 时强制校验 `service == "scu-urp-bridge"` 且为 `http://` 本机回环地址，防止主密钥外泄。

---

## 三、质量保障与新增测试基线

- **新增前端自动化测试套件**（[tests/client/](../tests/client) + `npm run test:client`）：零外部框架污染（基于 Node.js 内置 `node:test` + 现有 `esbuild`），共 16 项用例覆盖 `utils.js`、`api.js` 单飞锁/超时/禁重发/容错、离线快照防损坏、不可变自定义课表、切号清扫与 `ErrorBoundary` 自愈。
- **全栈回归验证基线**：Python 后端单测、前端 16 项单测、前端双端构建、Tauri 资源同步（26 个 `.py` `DRIFT=0`）、Rust MCP 9 项测试与 Tauri 12 项测试全部绿灯通过。

---

## 四、升级注意事项

1. **Windows 旧版用户升级**：首次启动后端时会自动将旧 `server/` 下的加密凭据、`.auth_secret` 与 `data/*.json` 无损复制迁移至 `%APPDATA%\scu-urp`（保留旧目录文件不删除），并写入 `.migrated_from_repo` 标记；无需重新配置即可沿用既有数据。
2. **开发者调试 Swagger UI**：v2.0.3 起 `/docs`、`/redoc`、`/openapi.json` 默认受鉴权保护；如需在本地浏览器直接免鉴权调试，请在启动后端前设置环境变量 `SCU_ENABLE_DOCS=1`。
3. **DSH 插件热更新后**：若宿主页面仍停留在旧版本，请重启 DeepSeek Harness 以加载新版客户端握手通道；本版本已修复冷启动过渡态退避重握手，常规启动无需人工干预。
4. **独立测试与隔离环境**：通过环境变量 `SCU_DATA_DIR` 可完全隔离数据与密钥目录（DSH `index.js`、Python 后端、Tauri 与 MCP 四端严格遵循最高优先级）。

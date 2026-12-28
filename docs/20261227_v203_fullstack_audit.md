# 川大教务助手 v2.0.3 发版前全栈跨层白盒终审报告

- **审查日期**：2026-12-27
- **审查范围**：工作区 61 项已修改文件 + 新增文件全量白盒审查，覆盖三大运行形态（Tauri 2 桌面端 / DSH 插件 `index.js`+`client.js` / 独立 Rust MCP Server）与项目级 Hook/脚本。
- **审查结论**：共定位并修复 **P0 阻塞级缺陷 2 项**、**P1 高危缺陷 22 项**、**P2 边界加固 12 项**，其余核心安全与并发机制经逐行核验及实测确认无风险。

---

## 一、P0（阻塞/高危级：真实死锁与账号锁号风险，已全部修复并回归验证）

### [P0-1] Python 后端 AB-BA 并发死锁：`urp_client.get_exams()` 持 `_exam_quiz_lock` 期间发起网络请求
- **位置**：[server/urp_client.py](../server/urp_client.py) `get_exams()`
- **根因**：触发考风考纪测试分支时，在 `with self._exam_quiz_lock:` 临界区内调用 `self.request("POST", ".../getRandomQuestions")`。若会话恰巧过期，`self.request()` 触发 `sso_reauth_callback` -> `state.ensure_authenticated()` 申请 `state.auth_lock`；与此同时并发调用 `logout_all_sessions()` 先持 `state.auth_lock` 再在 `client.clear_state()` 中申请 `_exam_quiz_lock`，形成真实 AB-BA 死锁并锁死全局认证锁。
- **修复**：将 `self.request()` 与题库解析完全移出 `self._exam_quiz_lock`，仅在读缓存与写 `_exam_quiz_state` 时短暂持锁。
- **回归验证**：`test_reliability_100x.py::test_10_v203_audit_regressions` 跨线程验证抽题请求期间 `_exam_quiz_lock` 未被持有。

### [P0-2] 防锁号熔断器绕过 + 跨密码体系错撞：`wfw_client._ensure_session()` 直调 `auth_hub.login_by_password()`
- **位置**：[server/wfw_client.py](../server/wfw_client.py)、[server/state.py](../server/state.py)
- **根因**：`wfw_client._ensure_session()` 未校验 `creds.authType == "unified_sso"`（会拿教务独立密码 `legacy_urp` 错撞竹云 IDaaS），且绕过 `state.login_idscu_with_breaker()` 直接发起密码登录；叠加 `_request_json_with_retry()` 遇网络异常无条件失效重试，极易触发全校账号锁号风控。
- **修复**：
  1. `wfw_client` 仅在 `authType == "unified_sso"` 允许静默重连，并优先走 `state.reauthenticate_wfw_sso()` 回调（经 `login_idscu_with_breaker` 熔断保护并同步刷新 `ele_client`/`wfw_client`/`cred_store`）；
  2. `_request_json_with_retry()` 遇 `requests.RequestException` 或网关 5xx 不再盲目 `invalidate_session()` 重试。
- **回归验证**：`test_reliability_100x.py::test_10_v203_audit_regressions` 断言 `legacy_urp` 零调用 IDaaS、`unified_sso` 强制走回调熔断器。

---

## 二、P1（高优先级：安全边界、竞态隐患、串号与跨端一致性，已全部修复）

### 后端（Python `server/`）
1. **[P1-PY-1] 全局异常脱敏盲区与路由层 `HTTPException` 漏脱敏**（[server/app.py](../server/app.py)）
   - **修复**：`_handle_http_exception`、`_handle_auth_cred_error`、`_handle_auth_upstream_error` 统一接入脱敏；扩展 `sanitize_sensitive_text()` 覆盖驼峰参数（`accessToken`/`tokenValue`/`sp_code`/`wx_code`）、URL 编码参数（`%3F...%3D...%26`）、含空格 JSON 密码字符串、`Authorization: Basic/Bearer/Token`、`Cookie:` 与 `Set-Cookie:` 头。
2. **[P1-PY-2] `lifespan` 启动时序导致旧 `.auth_secret` 迁移成为死代码**（[server/app.py](../server/app.py)、[server/path_utils.py](../server/path_utils.py)）
   - **修复**：将 `migrate_legacy_repo_data_if_needed()` 提前至 `auth_security.get_or_create_secret_token()` 之前；兼容仅含旧版 `.credentials.json` 的老用户迁移；全部迁移写入改走 `write_bytes_atomic(..., chmod_mode=0o600)`。
3. **[P1-PY-3] `path_utils._ensure_writable_dir()` 多线程同探针名 Windows 冲突导致目录分裂**（[server/path_utils.py](../server/path_utils.py)）
   - **修复**：探针文件改用 `.write_probe_{pid}_{tid}_{rand}` 并对已验证可写目录做线程安全进程内缓存。
4. **[P1-PY-4] 微信扫码 240s 边界 `SUCCESS`/`ACTIVATING` 会话被 `_cleanup_qr_sessions_locked()` 误杀**（[server/auth_hub.py](../server/auth_hub.py)）
   - **修复**：保护 `SUCCESS` 与 `ACTIVATING` 态（设 60s 独立兜底超时），达到 `MAX_QR_SESSIONS` 时优先驱逐未授权/非活跃记录。
5. **[P1-PY-5] `ApiCache.get_or_fetch()` 退出登录/切号在途回写导致跨账号缓存污染**（[server/state.py](../server/state.py)）
   - **修复**：引入单调递增 `_generation`（全量 `invalidate()` 自增并清空 `_inflight`），在途请求完成时仅当 `_generation == gen_before` 才回写 `_store`。
6. **[P1-PY-6] 单飞续期墙钟精度竞态与 `get_study_plan()` 缺失 `_auth_epoch` 保护**（[server/state.py](../server/state.py)、[server/urp_client.py](../server/urp_client.py)）
   - **修复**：水位线时间戳改用 `time.monotonic()`，`reauthenticate_urp_sso(expected_epoch)` 在锁内精确比对 `client._auth_epoch`；`get_study_plan()` 补齐 `_auth_epoch` 单飞重登保护且保持对现有 `session.post` 单测 mock 的 100% 兼容。

### Rust 双端（`mcp/` 与 `src-tauri/`）
7. **[P1-RS-1] `mcp/src/launcher.rs` 在 Tauri 安装包布局下漏检同级 `resources/python-runtime`**（[mcp/src/launcher.rs](../mcp/src/launcher.rs)）
   - **修复**：在 `discover_python_bin()` 候选最前加入 `server_dir.parent()/python-runtime` 与 `root/python-runtime`，确保无系统 Python 的安装包环境稳定自拉起。
8. **[P1-RS-2] `mcp/src/config.rs` 读取 `runtime.json` 缺失 `service` 与本机回环校验（SSRF/主密钥外泄风险）**（[mcp/src/config.rs](../mcp/src/config.rs)）
   - **修复**：强制校验 `service == "scu-urp-bridge"`、`http://` 且 `is_loopback_url(url)`；同步修复 `is_loopback_url` 对 `[::1]evil.com` 前缀误判与 `?`/`#` URL 边界。
9. **[P1-RS-3] 陈旧 `runtime.json` 残留 + `mcp` 运行期无法热发现端口迁移**（[mcp/src/client.rs](../mcp/src/client.rs)、[src-tauri/src/backend.rs](../src-tauri/src/backend.rs)）
   - **修复**：`BackendClient` 改用 `RwLock<String>` 维护动态 `active_service_url`，断连时优先热重读 `runtime.json` 并探活（含回退 `48080`），防止拉起双后端；`backend.rs::terminate_child_sync()` 强杀子进程后按 PID 归属清理 `runtime.json`。
10. **[P1-RS-4] `src-tauri/src/backend.rs` Win32 ACL FFI 未对齐指针解引用 UB 与长度/空指针校验缺失**（[src-tauri/src/backend.rs](../src-tauri/src/backend.rs)）
    - **修复**：缓冲区改为自然对齐 `Vec<usize>`，校验 `needed >= size_of::<TokenUser>()` 与 `!sid.is_null()`，使用 `std::ptr::read`，移除无意义 `write_bytes(..., 0, 0)`。
11. **[P1-RS-5] `mcp/src/client.rs` 唤醒后未刷新磁盘令牌 & 401 重试比对旧变量**（[mcp/src/client.rs](../mcp/src/client.rs)）
    - **修复**：追踪当前实际使用的 `used_token`，自拉起后调用 `refresh_token_from_disk()` 刷新缓存并同步传给 401 比对与 `ensure_local_backend()`。
12. **[P1-RS-6] `mcp/src/launcher.rs` `spawn_daemon.py` 非零退出未早停 & `/api/health` 身份校验过宽**（[mcp/src/launcher.rs](../mcp/src/launcher.rs)）
    - **修复**：`probe_health_once` 严格校验 `service == "scu-urp-bridge"`；`spawn_daemon.py` 等待放宽至 10s 且非零退出立即返回 `false`；直接启动路径轮询期间检测 `child.try_wait()` 早退。
13. **[P1-RS-7] `src-tauri/src/backend.rs` 损坏短密钥回退回读 + 异步上下文同步 `cmd.output()` 阻塞**（[src-tauri/src/backend.rs](../src-tauri/src/backend.rs)）
    - **修复**：回退分支统一要求 `trimmed.len() >= 16`；`load_or_create_master_token` 先建空临时文件施 ACL 再写密钥消除 TOCTOU；`resolve_real_python_from_launcher` 移入带 4s 超时的 `spawn_blocking`。

### 前端、DSH 桥接与 Hook（`index.js`、`src/client/`、`scripts/`、`.agents/`）
14. **[P1-FE-1] `index.js` 缺失 `runtime.json` 动态端口发现**（[index.js](../index.js)）
    - **修复**：新增 250ms 节流 `getActiveServiceUrl()` 动态读取并严格校验 `{dataRootDir}/runtime.json`（`service === 'scu-urp-bridge'` + 回环 `http://`），断连时强制重读并回退默认端口，同步更新全部下载链接拼接（修复 `&token=` 硬编码）。
15. **[P1-FE-2] `index.js` `callBackend` 断线时会重发非幂等 POST（含电费购电）**（[index.js](../index.js)）
    - **修复**：仅允许幂等 `GET`/`HEAD`/令牌签发请求自动重发；非幂等写操作检测到后端离线时仅唤醒服务并明确提示用户重新提交，杜绝重复下单。
16. **[P1-FE-3] `index.js` 显式设置 `SCU_DATA_DIR` 时仍回退读取仓库 `server/.auth_secret`**（[index.js](../index.js)）
    - **修复**：`process.env.SCU_DATA_DIR` 非空时 `tokenPaths` 严格限定为 `[primaryTokenPath]`。
17. **[P1-FE-4] `index.js` `ensureBackendRunning` 丢弃 `spawnViaWindowsLauncher` 返回值 & 探活未验指纹**（[index.js](../index.js)）
    - **修复**：承接返回值 `return Boolean(ok)`；`waitForServiceReady` 校验 `tokenFingerprint` 或 `isServiceAuthorized()`。
18. **[P1-FE-5] `index.js` Windows `icacls` 改用当前用户 SID 并消除写入 TOCTOU**（[index.js](../index.js)）
    - **修复**：通过 `whoami /user /fo csv /nh` 解析并缓存 SID（`*<SID>:(F)`，失败降级 `%USERDOMAIN%\%USERNAME%`），先建空临时文件施 ACL 再写入重命名，失败打印告警。
19. **[P1-FE-6] `src/client/api.js` 单飞刷新锁竞态与无超时永久挂死**（[src/client/api.js](../src/client/api.js)）
    - **修复**：`getAuthToken(true)` 先检查 `forcedTokenPromise` 再 `clearAuthTokenCache()`；为 `requestTokenViaHostAuth` (10s) 和 `requestTokenViaTauriIpc` (15s) 补齐超时；`initBackendConfig` `.finally` 比对局部引用 `backendConfigPromise === p`。
20. **[P1-FE-7] 切学号/登出缓存串号与 `SCU_CACHE` / `SCU_CUSTOM_SCHEDULE_STORE` 损坏及配额边界**（[src/client/api.js](../src/client/api.js)、[src/client/index.jsx](../src/client/index.jsx)、[ScheduleView.jsx](../src/client/views/ScheduleView.jsx)、[ExamsView.jsx](../src/client/views/ExamsView.jsx)）
    - **修复**：`SCU_CACHE` 引入 `_cacheEpoch` 阻断切号前在途请求回写，读损坏 JSON/非法 schema 自动清理；`clearAllUserLocalState()` 同步清空 `inflightGetMap`；`SCU_CUSTOM_SCHEDULE_STORE.save()` 遇 `QuotaExceededError` 自动淘汰旧 `scu_cache_*` 重试；`hasSnapshot` 登出/切号即时复位；`ScheduleView`/`ExamsView` 全面用 `safeArray()` 兜底。
21. **[P1-FE-8] `ErrorBoundary` 清缓存自愈覆盖全视图 + `ElectricityPanel` 卸载态防护**（[src/client/index.jsx](../src/client/index.jsx)、[ElectricityPanel.jsx](../src/client/views/services/ElectricityPanel.jsx)）
    - **修复**：为 `ScheduleView`、`StudyPlanView`、`ServicesView` 与顶层工作台 `ErrorBoundary` 补齐 `onHardReset` 联动清扫；`ElectricityPanel` 购电轮询加入 `mountedRef` 防护。
22. **[P1-HOOK] `.agents/hooks/post_edit_check.py` Windows CP936 编码失效与时序漏检**（本地 Hook 文件 `.agents/hooks/post_edit_check.py`、`.agents/hooks.json`）
    - **修复**：`hooks.json` 增加 `-X utf8`，脚本改用 UTF-8 二进制读写；支持全部编辑工具与 `server`/`client`/`rust` 分维度追踪；严格按时间顺序在编辑发生后重置对应已验证状态，6 组模拟场景全绿通过。

---

## 三、P2（边界打磨与健壮性加固，已实施项与留存观察项）

### 已修复 P2 项
1. `storage_utils.py`：`write_bytes_atomic` 引入 `fd_owned` 标志消除异常路径 Double-Close FD 隐患。
2. `crypto_store.py`：主密钥 `.bak` 备份改用 `write_bytes_atomic(..., chmod_mode=0o600)`；`_clone_creds()` 补充 `list[dict]` 跨子域 Cookie 深拷。
3. `spawn_daemon.py`：`lockTimeout` 返回非零退出码；就绪探针校验 `service == SERVICE_NAME`。
4. `course_grabber.py` & `routers/grab.py`：透传独立世代 `run_stop_ev`；停止瞬间已返回 `SUCCESS` 的任务不再被吞；`requeue_task` 清零连续失败计数；SSE 推送增加 `last_sent_id` 去重。
5. `android_calendar_sync.py` & `routers/academic.py`：改用 `tr -d '\r' | sed 's/$/<<__SCU_EOL__>>/'`（规避旧版 Toybox `sed` 误删末尾字母 `r`）；先清控制字符再循环剥离嵌套哨兵；`cleanup_synced_events` 校验 `adb push` 与删除摘要并在路由加 `_adb_semaphore`。
6. `lan_calendar_share.py`：`create_share` 按最晚过期时间自动调度空闲回收定时器（防止未点撤销时 `0.0.0.0` 端口常驻），响应头增加 `Connection: close`。
7. `update_checker.py`：Single-Flight `finally` 校验 `_INFLIGHT_EVENT is my_ev` 防超时穿透误清他人事件。
8. `state.py`：`_apply_cookies_to_ele_and_wfw_memory_only` 在 `ele_client._session_lock` 内完成克隆。
9. `src-tauri/build.rs`：改为校验关键产物文件 `.is_file()` 并补齐 `rerun-if-changed` / `rerun-if-env-changed`。
10. `mcp/tests/mcp_tools_test.rs`：`Local::now()` 统一改为北京时间 UTC+8 `FixedOffset`，消除跨时区 CI 脆性。
11. `scripts/sync-server-resources.mjs`：排除 `runtime.json`/`.session.cache`/`*.auth_secret`/`*.bak`/`*.tmp`，目标目录全量清理历史脏文件与空子目录，并清理 `.tmp` 异常残留。
12. `index.js` & `.gitignore`：补齐 `scu_create_electricity_recharge`/`scu_get_card_info`/`scu_export_calendar` 参数边界校验；`.gitignore` 新增 `*.tmp`。

### 留存观察项（低风险，可在后续版本持续演进）
- `src/client/views/` 部分次要模态与操作分支仍使用 `resp.json().catch(() => ({}))`（功能安全，后续可逐步统一为 `safeReadJson` 以提升 502/504 诊断文案一致性）。
- `scripts/package-python.ps1` 解压缓存失败目前清理缓存并中止（待后续按需改为自动单次重试下载）；`start.bat` 端口冲突提示可后续细化区分退出码 `2`。
- `.agents/hooks.json` 中路径为本机工作区路径（仅用于本机 AI 助手防呆，跨机器部署时按需调整）。
- `GEMINI.md` 备注中 DSH 插件工具数可同步更新为 21 个（与 `index.js` 实际注册数及 MCP 21 工具完全对齐）。

---

## 四、已确认无风险项

- **`/docs` / `/redoc` / `/openapi.json` 默认鉴权收敛与路径绕过防护**：默认关闭免鉴权，大小写与尾斜杠变体均稳定返回 401；`HOST_ONLY_PATHS` 对 `cli_*` 返回 403；`download`/`pay` 票据用后即焚；`sse` 票据同路径 TTL 内幂等重连。
- **Tauri 2 WebView CSP 白名单兼容性**：全量扫描 `dist-web` 与 `src/client/**`，React 内联样式、Tauri v2 IPC、本地 REST + SSE `EventSource`、`data:`/`blob:` 二维码与 ICS 导出下载、`imgwfw.scu.edu.cn` 均无误杀。
- **Windows DPAPI & NTFS Protected DACL 句柄管理**：Python `storage_utils.py`、`crypto_store.py` 与 Rust `backend.rs` 全部句柄与堆内存释放路径完整无泄漏。
- **ADB Shell 注入与管道死锁防护**：单引号字面量化 + `grep -F -q --` + 双 `TemporaryFile` 根治 Windows `adb fork-server` 继承管道死锁。
- **电费支付中转页安全**：强白名单 `https://pay.scu.edu.cn/`，全量字段 `html.escape(..., quote=True)`，订单表 15 分钟 TTL + `RLock`。
- **DSH v0.3+ 宿主握手边界与前端零主密钥暴露**：`__SCU_URP_HOST_AUTH__` 与引导码读取后即从全局对象删除，绝不向前端暴露主密钥。

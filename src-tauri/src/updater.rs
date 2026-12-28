//! Tauri 2 桌面端应用内自动更新管理器：
//! - 支持从运行时 `SCU_UPDATER_PUBKEY`、编译期 `SCU_UPDATER_PUBKEY` 与 `tauri.conf.json` 加载签名公钥
//! - 未配置公钥 / 清单不可用 / 缺少签名 / 网络异常时统一返回结构化降级状态，绝不抛未捕获异常
//! - 下载阶段流式累计进度并校验 minisign 签名；仅在下载与验签 100% 成功后才关闭 Python 后端并拉起 NSIS 安装器
//! - 安全系统浏览器打开外部链接（严格仅放行合法 `https://` URL）

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;

use crate::backend::BackendManager;

/// 共享的全局退出标志：供窗口关闭拦截、托盘退出与更新重启协调使用。
pub struct AppQuittingFlag(pub Arc<AtomicBool>);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdaterCheckResult {
    pub supported: bool,
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub date: Option<String>,
    pub body: Option<String>,
    pub download_url: Option<String>,
    pub reason: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateProgress {
    pub phase: String,
    pub version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<f64>,
    pub error: Option<String>,
}

impl DesktopUpdateProgress {
    pub fn idle() -> Self {
        Self {
            phase: "idle".to_string(),
            version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            error: None,
        }
    }
}

/// 安全计算下载百分比（防除零与越界，保留 1 位小数）。
pub fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<f64> {
    match total {
        Some(t) if t > 0 => {
            let ratio = ((downloaded as f64) / (t as f64) * 100.0).clamp(0.0, 100.0);
            Some((ratio * 10.0).round() / 10.0)
        }
        _ => None,
    }
}

/// 校验并规范化 minisign Base64 公钥，过滤空值与常见占位串。
pub fn normalize_updater_pubkey(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let upper = trimmed.to_ascii_uppercase();
    if upper.contains("REPLACE_WITH")
        || upper.contains("YOUR_PUBKEY")
        || trimmed.contains('<')
        || trimmed.contains('>')
    {
        return None;
    }
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.len() < 40 {
        return None;
    }
    let valid_b64 = compact
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='));
    if !valid_b64 {
        return None;
    }
    Some(trimmed.to_string())
}

/// 按优先级解析有效更新公钥：运行时环境变量 -> 编译期环境变量 -> 配置文件公钥。
pub fn resolve_effective_pubkey(
    runtime_env: Option<&str>,
    compile_env: Option<&str>,
    config_pubkey: Option<&str>,
) -> Option<String> {
    normalize_updater_pubkey(runtime_env)
        .or_else(|| normalize_updater_pubkey(compile_env))
        .or_else(|| normalize_updater_pubkey(config_pubkey))
}

/// 解析运行时或编译期环境变量 `SCU_UPDATER_PUBKEY`。
pub fn resolve_compile_or_env_pubkey() -> Option<String> {
    let runtime_env = std::env::var("SCU_UPDATER_PUBKEY").ok();
    let compile_env = option_env!("SCU_UPDATER_PUBKEY");
    resolve_effective_pubkey(runtime_env.as_deref(), compile_env, None)
}

/// 解析可选的 `SCU_UPDATER_ENDPOINTS`（逗号分隔），仅当全部为合法 `https://` URL 时返回。
pub fn parse_custom_endpoints(raw: Option<&str>) -> Option<Vec<url::Url>> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let mut urls = Vec::new();
    for part in text.split(',') {
        let candidate = part.trim();
        if candidate.is_empty() {
            continue;
        }
        let Ok(parsed) = validate_external_https_url(candidate) else {
            return None;
        };
        urls.push(parsed);
    }
    if urls.is_empty() {
        None
    } else {
        Some(urls)
    }
}

/// 严格校验外部链接仅允许合法 `https://` URL（防 `ShellExecuteW` 协议与命令注入）。
pub fn validate_external_https_url(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("目标链接不能为空".to_string());
    }
    if trimmed
        .chars()
        .any(|c| matches!(c, '\r' | '\n' | '\0' | '"'))
    {
        return Err("目标链接包含非法字符".to_string());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("目标链接格式无效: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("仅允许在系统浏览器中打开 HTTPS 安全链接".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("目标链接缺少有效主机名".to_string());
    }
    Ok(parsed)
}

/// 在系统默认浏览器中安全打开受校验的 `https://` 链接。
#[cfg(windows)]
pub fn open_https_url_in_browser(raw: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let parsed = validate_external_https_url(raw)?;
    let op_w: Vec<u16> = std::ffi::OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let url_w: Vec<u16> = std::ffi::OsStr::new(parsed.as_str())
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            op_w.as_ptr(),
            url_w.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) <= 32 {
        return Err(format!("无法拉起系统浏览器打开下载链接 (错误码 {})", result as isize));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn open_https_url_in_browser(raw: &str) -> Result<(), String> {
    let parsed = validate_external_https_url(raw)?;
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(not(target_os = "macos"))]
    let cmd = "xdg-open";

    std::process::Command::new(cmd)
        .arg(parsed.as_str())
        .spawn()
        .map_err(|e| format!("无法拉起系统浏览器打开下载链接: {e}"))?;
    Ok(())
}

fn classify_check_error_reason(err_msg: &str) -> &'static str {
    let lower = err_msg.to_ascii_lowercase();
    if lower.contains("releasenotfound")
        || lower.contains("targetsnotfound")
        || lower.contains("targetnotfound")
        || lower.contains("valid release json")
        || lower.contains("not found")
        || lower.contains("404")
    {
        "manifest_unavailable"
    } else {
        "check_failed"
    }
}

pub struct DesktopUpdaterState {
    config_pubkey: Option<String>,
    pending_update: Mutex<Option<Update>>,
    progress: Mutex<DesktopUpdateProgress>,
    install_lock: AsyncMutex<()>,
}

impl DesktopUpdaterState {
    pub fn new(config_pubkey: Option<String>) -> Self {
        Self {
            config_pubkey,
            pending_update: Mutex::new(None),
            progress: Mutex::new(DesktopUpdateProgress::idle()),
            install_lock: AsyncMutex::new(()),
        }
    }

    pub fn current_progress(&self) -> DesktopUpdateProgress {
        self.progress
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| DesktopUpdateProgress::idle())
    }

    fn set_progress(&self, next: DesktopUpdateProgress) {
        if let Ok(mut g) = self.progress.lock() {
            *g = next;
        }
    }

    fn clear_pending_update(&self) {
        if let Ok(mut g) = self.pending_update.lock() {
            *g = None;
        }
    }

    fn effective_pubkey(&self) -> Option<String> {
        let runtime_env = std::env::var("SCU_UPDATER_PUBKEY").ok();
        let compile_env = option_env!("SCU_UPDATER_PUBKEY");
        resolve_effective_pubkey(
            runtime_env.as_deref(),
            compile_env,
            self.config_pubkey.as_deref(),
        )
    }

    /// 检查桌面端签名自动更新状态；未启用签名或清单不可用时结构化优雅降级，绝不抛异常。
    pub async fn check(
        &self,
        app: &AppHandle,
        timeout_ms: Option<u64>,
    ) -> DesktopUpdaterCheckResult {
        let current_version = app.package_info().version.to_string();
        let Some(pubkey) = self.effective_pubkey() else {
            self.clear_pending_update();
            return DesktopUpdaterCheckResult {
                supported: false,
                available: false,
                current_version,
                version: None,
                date: None,
                body: None,
                download_url: None,
                reason: "pubkey_unconfigured".to_string(),
                error: None,
            };
        };

        let clamped_timeout = timeout_ms.unwrap_or(10_000).clamp(2_000, 30_000);
        let mut builder = app
            .updater_builder()
            .pubkey(pubkey)
            .timeout(Duration::from_millis(clamped_timeout));

        if let Some(endpoints) =
            parse_custom_endpoints(std::env::var("SCU_UPDATER_ENDPOINTS").ok().as_deref())
        {
            match builder.endpoints(endpoints) {
                Ok(b) => builder = b,
                Err(e) => {
                    self.clear_pending_update();
                    return DesktopUpdaterCheckResult {
                        supported: true,
                        available: false,
                        current_version,
                        version: None,
                        date: None,
                        body: None,
                        download_url: None,
                        reason: "check_failed".to_string(),
                        error: Some(e.to_string()),
                    };
                }
            }
        }

        let updater = match builder.build() {
            Ok(u) => u,
            Err(e) => {
                self.clear_pending_update();
                return DesktopUpdaterCheckResult {
                    supported: true,
                    available: false,
                    current_version,
                    version: None,
                    date: None,
                    body: None,
                    download_url: None,
                    reason: "check_failed".to_string(),
                    error: Some(e.to_string()),
                };
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                if update.signature.trim().is_empty() {
                    self.clear_pending_update();
                    return DesktopUpdaterCheckResult {
                        supported: true,
                        available: false,
                        current_version,
                        version: Some(update.version),
                        date: update.date.as_ref().map(|d| d.to_string()),
                        body: update.body,
                        download_url: Some(update.download_url.to_string()),
                        reason: "manifest_unavailable".to_string(),
                        error: Some("更新清单缺少数字签名".to_string()),
                    };
                }
                let result = DesktopUpdaterCheckResult {
                    supported: true,
                    available: true,
                    current_version,
                    version: Some(update.version.clone()),
                    date: update.date.as_ref().map(|d| d.to_string()),
                    body: update.body.clone(),
                    download_url: Some(update.download_url.to_string()),
                    reason: "ready".to_string(),
                    error: None,
                };
                if let Ok(mut g) = self.pending_update.lock() {
                    *g = Some(update);
                }
                self.set_progress(DesktopUpdateProgress::idle());
                result
            }
            Ok(None) => {
                self.clear_pending_update();
                DesktopUpdaterCheckResult {
                    supported: true,
                    available: false,
                    current_version,
                    version: None,
                    date: None,
                    body: None,
                    download_url: None,
                    reason: "up_to_date".to_string(),
                    error: None,
                }
            }
            Err(e) => {
                self.clear_pending_update();
                let err_msg = e.to_string();
                DesktopUpdaterCheckResult {
                    supported: true,
                    available: false,
                    current_version,
                    version: None,
                    date: None,
                    body: None,
                    download_url: None,
                    reason: classify_check_error_reason(&err_msg).to_string(),
                    error: Some(err_msg),
                }
            }
        }
    }

    /// 下载并校验签名更新包；仅在校验 100% 通过后才关闭 Python 后端并拉起 NSIS 安装器重启生效。
    pub async fn download_and_install(
        &self,
        app: &AppHandle,
        backend: &Arc<BackendManager>,
        quitting: &AppQuittingFlag,
    ) -> Result<(), String> {
        let _guard = self
            .install_lock
            .try_lock()
            .map_err(|_| "更新下载任务正在进行中，请稍候".to_string())?;

        let mut cached = self.pending_update.lock().ok().and_then(|g| g.clone());
        if cached.is_none() {
            let check_res = self.check(app, None).await;
            if !check_res.available {
                return Err(check_res.error.unwrap_or_else(|| {
                    "当前未检测到可用的签名自动更新包，请使用安装包直接下载升级".to_string()
                }));
            }
            cached = self.pending_update.lock().ok().and_then(|g| g.clone());
        }

        let Some(update) = cached else {
            return Err("当前未检测到可用的签名自动更新包，请使用安装包直接下载升级".to_string());
        };

        let target_version = update.version.clone();
        self.set_progress(DesktopUpdateProgress {
            phase: "downloading".to_string(),
            version: Some(target_version.clone()),
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(0.0),
            error: None,
        });

        let downloaded_acc = AtomicU64::new(0);
        let bytes_res = update
            .download(
                |chunk_len, content_length| {
                    let current = downloaded_acc
                        .fetch_add(chunk_len as u64, Ordering::Relaxed)
                        .saturating_add(chunk_len as u64);
                    self.set_progress(DesktopUpdateProgress {
                        phase: "downloading".to_string(),
                        version: Some(target_version.clone()),
                        downloaded_bytes: current,
                        total_bytes: content_length,
                        percent: compute_percent(current, content_length),
                        error: None,
                    });
                },
                || {
                    let total = downloaded_acc.load(Ordering::Relaxed);
                    self.set_progress(DesktopUpdateProgress {
                        phase: "verifying".to_string(),
                        version: Some(target_version.clone()),
                        downloaded_bytes: total,
                        total_bytes: Some(total),
                        percent: Some(100.0),
                        error: None,
                    });
                },
            )
            .await;

        let bytes = match bytes_res {
            Ok(b) => b,
            Err(e) => {
                let err_text = format!("下载或校验更新包失败: {e}");
                self.set_progress(DesktopUpdateProgress {
                    phase: "error".to_string(),
                    version: Some(target_version),
                    downloaded_bytes: downloaded_acc.load(Ordering::Relaxed),
                    total_bytes: None,
                    percent: None,
                    error: Some(err_text.clone()),
                });
                return Err(err_text);
            }
        };

        // 下载完成且 minisign 验签通过：先置位退出标志并关闭 Python 子进程释放可执行文件锁
        self.set_progress(DesktopUpdateProgress {
            phase: "installing".to_string(),
            version: Some(target_version.clone()),
            downloaded_bytes: bytes.len() as u64,
            total_bytes: Some(bytes.len() as u64),
            percent: Some(100.0),
            error: None,
        });

        quitting.0.store(true, Ordering::SeqCst);
        backend.shutdown().await;

        self.set_progress(DesktopUpdateProgress {
            phase: "restarting".to_string(),
            version: Some(target_version.clone()),
            downloaded_bytes: bytes.len() as u64,
            total_bytes: Some(bytes.len() as u64),
            percent: Some(100.0),
            error: None,
        });

        if let Err(e) = update.restart_after_install(true).install(&bytes) {
            // 若未能成功启动安装器，立即恢复运行态并异步重启后端服务
            quitting.0.store(false, Ordering::SeqCst);
            let backend_restore = Arc::clone(backend);
            tauri::async_runtime::spawn(async move {
                let _ = backend_restore.ensure_running().await;
            });
            let err_text = format!("启动更新安装程序失败: {e}");
            self.set_progress(DesktopUpdateProgress {
                phase: "error".to_string(),
                version: Some(target_version),
                downloaded_bytes: bytes.len() as u64,
                total_bytes: Some(bytes.len() as u64),
                percent: Some(100.0),
                error: Some(err_text.clone()),
            });
            return Err(err_text);
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_PUBKEY: &str =
        "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDAxMjM0NTY3ODlBQkNERUYKUldUR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5QUJDREVGR0hJSktMTU5PUAo=";

    #[test]
    fn normalize_pubkey_filters_empty_placeholders_and_invalid_chars() {
        assert_eq!(normalize_updater_pubkey(None), None);
        assert_eq!(normalize_updater_pubkey(Some("")), None);
        assert_eq!(normalize_updater_pubkey(Some("   \n\t  ")), None);
        assert_eq!(normalize_updater_pubkey(Some("REPLACE_WITH_MINISIGN_PUBKEY_BASE64")), None);
        assert_eq!(normalize_updater_pubkey(Some("<YOUR_PUBKEY_HERE>")), None);
        assert_eq!(normalize_updater_pubkey(Some("short")), None);
        assert_eq!(
            normalize_updater_pubkey(Some("not-valid-base64!@#$%^&*()_+{}:;<>?1234567890")),
            None
        );
        assert_eq!(
            normalize_updater_pubkey(Some(&format!("  {SAMPLE_PUBKEY}  "))),
            Some(SAMPLE_PUBKEY.to_string())
        );
    }

    #[test]
    fn resolve_pubkey_follows_runtime_compile_config_priority() {
        let pk_a = "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQQ==";
        let pk_b = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQg==";
        let pk_c = "Q0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQw==";

        assert_eq!(
            resolve_effective_pubkey(Some(pk_a), Some(pk_b), Some(pk_c)),
            Some(pk_a.to_string())
        );
        assert_eq!(
            resolve_effective_pubkey(Some(""), Some(pk_b), Some(pk_c)),
            Some(pk_b.to_string())
        );
        assert_eq!(
            resolve_effective_pubkey(None, Some("REPLACE_WITH_KEY"), Some(pk_c)),
            Some(pk_c.to_string())
        );
        assert_eq!(resolve_effective_pubkey(None, None, Some("")), None);
    }

    #[test]
    fn validate_external_https_url_blocks_non_https_and_injection() {
        let ok = validate_external_https_url(
            "https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/setup.exe",
        );
        assert!(ok.is_ok());

        for bad in [
            "",
            "http://github.com/AR-26710-1/dsh-plugin-scu-urp/releases",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "cmd://whoami",
            "https://example.com/a\"b",
            "https://example.com/a\nb",
            "https://",
        ] {
            assert!(
                validate_external_https_url(bad).is_err(),
                "expected url to be rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn compute_percent_handles_zero_none_and_rounding() {
        assert_eq!(compute_percent(0, None), None);
        assert_eq!(compute_percent(1024, Some(0)), None);
        assert_eq!(compute_percent(0, Some(100)), Some(0.0));
        assert_eq!(compute_percent(1, Some(3)), Some(33.3));
        assert_eq!(compute_percent(150, Some(100)), Some(100.0));
    }

    #[test]
    fn updater_structs_serialize_with_camel_case_contract() {
        let check = DesktopUpdaterCheckResult {
            supported: true,
            available: true,
            current_version: "2.0.3".to_string(),
            version: Some("2.0.4".to_string()),
            date: None,
            body: Some("notes".to_string()),
            download_url: Some("https://example.com/app.exe".to_string()),
            reason: "ready".to_string(),
            error: None,
        };
        let check_json = serde_json::to_value(&check).expect("serialize check result");
        assert_eq!(check_json["currentVersion"], "2.0.3");
        assert_eq!(check_json["downloadUrl"], "https://example.com/app.exe");
        assert!(check_json.get("current_version").is_none());

        let prog = DesktopUpdateProgress {
            phase: "downloading".to_string(),
            version: Some("2.0.4".to_string()),
            downloaded_bytes: 512,
            total_bytes: Some(1024),
            percent: Some(50.0),
            error: None,
        };
        let prog_json = serde_json::to_value(&prog).expect("serialize progress");
        assert_eq!(prog_json["downloadedBytes"], 512);
        assert_eq!(prog_json["totalBytes"], 1024);
        assert!(prog_json.get("downloaded_bytes").is_none());
    }

    #[test]
    fn parse_custom_endpoints_requires_all_https() {
        assert!(parse_custom_endpoints(None).is_none());
        assert!(parse_custom_endpoints(Some("")).is_none());
        assert!(parse_custom_endpoints(Some("http://insecure.example/latest.json")).is_none());
        assert!(parse_custom_endpoints(Some(
            "https://a.example/latest.json, http://bad.example/latest.json"
        ))
        .is_none());
        let parsed = parse_custom_endpoints(Some(
            "https://a.example/latest.json, https://b.example/latest.json",
        ))
        .expect("valid https endpoints");
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn classify_check_error_reason_maps_missing_manifest() {
        assert_eq!(
            classify_check_error_reason("Could not fetch a valid release JSON from the remote"),
            "manifest_unavailable"
        );
        assert_eq!(
            classify_check_error_reason("HTTP 404 Not Found"),
            "manifest_unavailable"
        );
        assert_eq!(
            classify_check_error_reason("connection timed out"),
            "check_failed"
        );
    }
}

//! Tauri IPC 命令导出：`get_backend_config`、`issue_client_token`、`get_mcp_config`、桌面端自动更新与安全外链命令。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::backend::{
    find_repo_root, normalize_windows_path, BackendManager, ClientTokenResponse, DiscoveryContext,
    RestartBackendResponse,
};
use crate::updater::{
    open_https_url_in_browser, AppQuittingFlag, DesktopUpdateProgress, DesktopUpdaterCheckResult,
    DesktopUpdaterState,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackendConfig {
    pub service_url: String,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigResponse {
    pub binary_path: String,
    pub allow_write: bool,
    pub claude_desktop_json: String,
    pub cursor_json: String,
}

/// 查找 MCP 二进制 `scu-mcp.exe` 路径：
/// 1. 同级目录 `<exe_dir>/scu-mcp.exe`
/// 2. 资源目录 `resources/scu-mcp.exe`、`resources/mcp/scu-mcp.exe`
/// 3. 开发仓库 `mcp/target/release/scu-mcp.exe`
/// 4. 开发仓库 `mcp/target/debug/scu-mcp.exe`
/// 若均尚未编译生成，则回退返回预期默认路径。
pub fn discover_mcp_binary(ctx: &DiscoveryContext) -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(exe_dir) = &ctx.exe_dir {
        candidates.push(exe_dir.join("scu-mcp.exe"));
        candidates.push(exe_dir.join("resources").join("scu-mcp.exe"));
        candidates.push(exe_dir.join("resources").join("mcp").join("scu-mcp.exe"));
    }

    if let Some(res_dir) = &ctx.resource_dir {
        candidates.push(res_dir.join("scu-mcp.exe"));
        candidates.push(res_dir.join("resources").join("scu-mcp.exe"));
        candidates.push(res_dir.join("mcp").join("scu-mcp.exe"));
        candidates.push(res_dir.join("resources").join("mcp").join("scu-mcp.exe"));
    }

    let repo_root = find_repo_root(ctx).or_else(|| find_mcp_root(ctx));
    if let Some(root) = &repo_root {
        candidates.push(
            root.join("mcp")
                .join("target")
                .join("release")
                .join("scu-mcp.exe"),
        );
        candidates.push(
            root.join("mcp")
                .join("target")
                .join("debug")
                .join("scu-mcp.exe"),
        );
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return normalize_windows_path(candidate);
        }
    }

    if let Some(root) = repo_root {
        return normalize_windows_path(
            &root
                .join("mcp")
                .join("target")
                .join("release")
                .join("scu-mcp.exe"),
        );
    }
    if let Some(exe_dir) = &ctx.exe_dir {
        return normalize_windows_path(&exe_dir.join("scu-mcp.exe"));
    }
    PathBuf::from("scu-mcp.exe")
}

fn find_mcp_root(ctx: &DiscoveryContext) -> Option<PathBuf> {
    let seeds = [
        ctx.current_dir.as_deref(),
        ctx.exe_dir.as_deref(),
        ctx.manifest_dir.as_deref(),
    ];
    for seed in seeds.into_iter().flatten() {
        let mut cursor = Some(seed);
        while let Some(dir) = cursor {
            if dir.join("mcp").join("Cargo.toml").is_file() {
                return Some(normalize_windows_path(dir));
            }
            cursor = dir.parent();
        }
    }
    None
}

/// 生成合法的 Claude Desktop 与 Cursor MCP JSON 配置（绝不包含宿主 Master Token）。
pub fn build_mcp_config_response(
    binary_path: &Path,
    service_url: &str,
    data_dir: &Path,
    allow_write: bool,
) -> Result<McpConfigResponse, String> {
    let bin_str = normalize_windows_path(binary_path)
        .to_string_lossy()
        .into_owned();
    let data_dir_str = normalize_windows_path(data_dir)
        .to_string_lossy()
        .into_owned();

    let server_entry = serde_json::json!({
        "command": bin_str,
        "args": [],
        "env": {
            "SCU_SERVICE_URL": service_url,
            "SCU_DATA_DIR": data_dir_str
        }
    });

    let claude_obj = serde_json::json!({
        "mcpServers": {
            "scu-urp": server_entry
        }
    });
    let cursor_obj = serde_json::json!({
        "mcpServers": {
            "scu-urp": server_entry
        }
    });

    let claude_desktop_json = serde_json::to_string_pretty(&claude_obj)
        .map_err(|e| format!("序列化 Claude Desktop MCP 配置失败: {e}"))?;
    let cursor_json = serde_json::to_string_pretty(&cursor_obj)
        .map_err(|e| format!("序列化 Cursor MCP 配置失败: {e}"))?;

    Ok(McpConfigResponse {
        binary_path: bin_str,
        allow_write,
        claude_desktop_json,
        cursor_json,
    })
}

#[tauri::command]
pub fn get_backend_config(backend: State<'_, Arc<BackendManager>>) -> BackendConfig {
    BackendConfig {
        service_url: backend.service_url(),
        mode: "tauri".to_string(),
    }
}

#[tauri::command]
pub async fn issue_client_token(
    backend: State<'_, Arc<BackendManager>>,
    client_id: String,
    origin: String,
) -> Result<ClientTokenResponse, String> {
    let cid = client_id.trim();
    let orig = origin.trim();
    if cid.is_empty() || orig.is_empty() {
        return Err("clientId 与 origin 不能为空".to_string());
    }
    backend.issue_client_token(cid, orig).await
}

#[tauri::command]
pub fn get_mcp_config(backend: State<'_, Arc<BackendManager>>) -> Result<McpConfigResponse, String> {
    let ctx = backend.discovery_context();
    let binary_path = discover_mcp_binary(&ctx);
    let allow_write = std::env::var("SCU_MCP_ALLOW_WRITE")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    build_mcp_config_response(
        &binary_path,
        &backend.service_url(),
        backend.data_dir(),
        allow_write,
    )
}

#[tauri::command]
pub async fn check_desktop_update(
    app: AppHandle,
    updater: State<'_, Arc<DesktopUpdaterState>>,
    timeout_ms: Option<u64>,
) -> Result<DesktopUpdaterCheckResult, String> {
    Ok(updater.check(&app, timeout_ms).await)
}

#[tauri::command]
pub fn get_desktop_update_progress(
    updater: State<'_, Arc<DesktopUpdaterState>>,
) -> DesktopUpdateProgress {
    updater.current_progress()
}

#[tauri::command]
pub async fn install_desktop_update(
    app: AppHandle,
    backend: State<'_, Arc<BackendManager>>,
    updater: State<'_, Arc<DesktopUpdaterState>>,
    quitting: State<'_, AppQuittingFlag>,
) -> Result<(), String> {
    updater.download_and_install(&app, &backend, &quitting).await
}

#[tauri::command]
pub async fn restart_backend(
    backend: State<'_, Arc<BackendManager>>,
) -> Result<RestartBackendResponse, String> {
    backend.restart().await
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    open_https_url_in_browser(&url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(name: &str) -> PathBuf {
        let unique = format!(
            "scu_urp_cmd_test_{}_{}_{}",
            name,
            std::process::id(),
            rand::random::<u64>()
        );
        let dir = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn touch_file(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parent dirs");
        }
        std::fs::write(path, b"exe").expect("write placeholder exe");
    }

    #[test]
    fn mcp_binary_discovery_prefers_sibling_then_resources_then_target() {
        let root = make_temp_dir("mcp_discovery");
        let exe_dir = root.join("bin");
        let repo_dir = root.join("repo");
        touch_file(&repo_dir.join("server").join("app.py"));

        let ctx = DiscoveryContext {
            exe_dir: Some(exe_dir.clone()),
            resource_dir: Some(exe_dir.join("resources")),
            current_dir: Some(repo_dir.clone()),
            manifest_dir: None,
        };

        // 4. target/debug
        let debug_bin = repo_dir
            .join("mcp")
            .join("target")
            .join("debug")
            .join("scu-mcp.exe");
        touch_file(&debug_bin);
        assert_eq!(discover_mcp_binary(&ctx), debug_bin);

        // 3. target/release
        let release_bin = repo_dir
            .join("mcp")
            .join("target")
            .join("release")
            .join("scu-mcp.exe");
        touch_file(&release_bin);
        assert_eq!(discover_mcp_binary(&ctx), release_bin);

        // 2. resources/scu-mcp.exe
        let res_bin = exe_dir.join("resources").join("scu-mcp.exe");
        touch_file(&res_bin);
        assert_eq!(discover_mcp_binary(&ctx), res_bin);

        // 1. sibling scu-mcp.exe
        let sibling_bin = exe_dir.join("scu-mcp.exe");
        touch_file(&sibling_bin);
        assert_eq!(discover_mcp_binary(&ctx), sibling_bin);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_config_outputs_valid_json_without_master_token() {
        let bin = PathBuf::from(r"C:\Program Files\SCU-URP\scu-mcp.exe");
        let data_dir = PathBuf::from(r"C:\Users\Test\AppData\Roaming\scu-urp");
        let cfg = build_mcp_config_response(&bin, "http://127.0.0.1:48080", &data_dir, false)
            .expect("build mcp config");

        assert_eq!(cfg.binary_path, r"C:\Program Files\SCU-URP\scu-mcp.exe");
        assert!(!cfg.allow_write);

        let claude: serde_json::Value =
            serde_json::from_str(&cfg.claude_desktop_json).expect("valid claudeDesktopJson");
        let cursor: serde_json::Value =
            serde_json::from_str(&cfg.cursor_json).expect("valid cursorJson");

        for doc in [&claude, &cursor] {
            let entry = &doc["mcpServers"]["scu-urp"];
            assert_eq!(entry["command"], r"C:\Program Files\SCU-URP\scu-mcp.exe");
            assert_eq!(entry["env"]["SCU_SERVICE_URL"], "http://127.0.0.1:48080");
            assert_eq!(
                entry["env"]["SCU_DATA_DIR"],
                r"C:\Users\Test\AppData\Roaming\scu-urp"
            );
            assert!(entry["env"].get("SCU_AUTH_TOKEN").is_none());
        }

        assert!(!cfg.claude_desktop_json.contains("SCU_AUTH_TOKEN"));
        assert!(!cfg.cursor_json.contains("SCU_AUTH_TOKEN"));

        // 验证 camelCase 序列化字段名完全匹配契约
        let serialized = serde_json::to_value(&cfg).expect("serialize McpConfigResponse");
        assert!(serialized.get("binaryPath").is_some());
        assert!(serialized.get("allowWrite").is_some());
        assert!(serialized.get("claudeDesktopJson").is_some());
        assert!(serialized.get("cursorJson").is_some());
    }

    #[test]
    fn backend_config_serializes_with_exact_contract() {
        let cfg = BackendConfig {
            service_url: "http://127.0.0.1:48080".to_string(),
            mode: "tauri".to_string(),
        };
        let val = serde_json::to_value(&cfg).expect("serialize BackendConfig");
        assert_eq!(val["serviceUrl"], "http://127.0.0.1:48080");
        assert_eq!(val["mode"], "tauri");
        assert!(val.get("service_url").is_none());
    }
}

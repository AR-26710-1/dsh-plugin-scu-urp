//! 本地后端按需无窗口自拉起模块：
//! 当 `scu-mcp` 请求本地回环地址遭遇连接被拒绝时，按统一优先级探测干净的 Python 3.12 环境，
//! 净化宿主机 `PYTHONPATH` / `PYTHONHOME` / `VIRTUAL_ENV` 污染，以无控制台窗口模式独立拉起
//! `server/app.py`（通过 `spawn_daemon.py` 走 OS 文件锁防并发撞车），并以快速退避轮询 `/api/health`。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use crate::config::Config;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// 全局单飞启动锁，防止并发 MCP 工具调用重复拉起后端进程
static LAUNCH_LOCK: Mutex<()> = Mutex::const_new(());

/// 判断 URL 是否指向本机回环地址（仅对回环地址启用 `.no_proxy()` 与自拉起）
pub fn is_loopback_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
        .unwrap_or(&lower);
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    if host_port == "[::1]" || host_port.starts_with("[::1]:") {
        return true;
    }
    let host = host_port.split(':').next().unwrap_or(host_port);
    matches!(host, "127.0.0.1" | "localhost")
}

/// 从 URL 提取端口号（缺省 48080）
pub fn extract_port(url: &str) -> u16 {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let port_str = if let Some(after_bracket) = host_port.strip_prefix('[') {
        after_bracket.split("]:").nth(1)
    } else {
        host_port.rsplit_once(':').map(|(_, p)| p)
    };
    port_str
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|&p| p >= 1)
        .unwrap_or(48080)
}

/// 净化 Python 子进程环境变量，防止宿主机 venv/PYTHONPATH 污染导致 ABI 崩溃
fn sanitize_python_cmd(cmd: &mut Command) {
    for key in ["PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "VIRTUAL_ENV"] {
        cmd.env_remove(key);
    }
    cmd.env("PYTHONNOUSERSITE", "1")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("PYTHONUNBUFFERED", "1");
}

fn find_server_dir() -> Option<(PathBuf, Option<PathBuf>)> {
    let mut seeds = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        seeds.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            seeds.push(parent.to_path_buf());
        }
    }

    for seed in seeds {
        for ancestor in seed.ancestors() {
            // 1. 源码仓库根目录下的 server/app.py
            let repo_server = ancestor.join("server");
            if repo_server.join("app.py").is_file() {
                return Some((repo_server, Some(ancestor.to_path_buf())));
            }
            // 2. Tauri Release 资源目录 resources/server/app.py
            let res_server = ancestor.join("resources").join("server");
            if res_server.join("app.py").is_file() {
                return Some((res_server, Some(ancestor.to_path_buf())));
            }
        }
    }
    None
}

fn has_uvicorn_package(python_exe: &Path) -> bool {
    let Some(dir) = python_exe.parent() else {
        return false;
    };
    if dir
        .join("Lib")
        .join("site-packages")
        .join("uvicorn")
        .join("__init__.py")
        .is_file()
    {
        return true;
    }
    dir.parent()
        .map(|p| {
            p.join("Lib")
                .join("site-packages")
                .join("uvicorn")
                .join("__init__.py")
                .is_file()
        })
        .unwrap_or(false)
}

fn discover_python_bin(server_dir: &Path, root_dir: Option<&Path>) -> Option<(PathBuf, Vec<String>)> {
    if let Ok(custom) = std::env::var("SCU_PYTHON_BIN") {
        let p = PathBuf::from(custom.trim());
        if !custom.trim().is_empty() && p.is_file() {
            return Some((p, Vec::new()));
        }
    }

    let mut bases = Vec::new();
    // 兼容 Tauri 安装包布局：<install>/resources/{server, python-runtime, scu-mcp.exe} 同级目录
    if let Some(server_parent) = server_dir.parent() {
        bases.push(server_parent.join("python-runtime"));
    }
    if let Some(root) = root_dir {
        bases.push(root.join("python-runtime"));
        bases.push(root.join("resources").join("python-runtime"));
        bases.push(
            root.join("src-tauri")
                .join("resources")
                .join("python-runtime"),
        );
    }
    bases.push(server_dir.join(".venv").join("Scripts"));
    if let Some(root) = root_dir {
        bases.push(root.join(".venv").join("Scripts"));
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let prog = PathBuf::from(local_app_data).join("Programs").join("Python");
        // Python 3.12 优先，其次 3.13 / 3.11
        bases.push(prog.join("Python312"));
        bases.push(prog.join("Python313"));
        bases.push(prog.join("Python311"));
    }

    // 首轮：O(1) 校验 uvicorn 依赖存在
    for base in &bases {
        for exe_name in ["python.exe", "pythonw.exe"] {
            let cand = base.join(exe_name);
            if cand.is_file() && has_uvicorn_package(&cand) {
                return Some((cand, Vec::new()));
            }
        }
    }
    // 兜底：返回首个存在的解释器
    for base in &bases {
        for exe_name in ["python.exe", "pythonw.exe"] {
            let cand = base.join(exe_name);
            if cand.is_file() {
                return Some((cand, Vec::new()));
            }
        }
    }

    if cfg!(windows) {
        Some((PathBuf::from("py"), vec!["-3.12".to_owned()]))
    } else {
        let unix_venv = server_dir.join(".venv").join("bin").join("python");
        if unix_venv.is_file() {
            Some((unix_venv, Vec::new()))
        } else {
            Some((PathBuf::from("python3"), Vec::new()))
        }
    }
}

/// 单次探活：仅当 `/api/health` 返回 HTTP 2xx 且 `service == "scu-urp-bridge"` 时视为本后端存活
pub async fn probe_health_once(http: &reqwest::Client, service_url: &str, timeout: Duration) -> bool {
    let url = format!("{}/api/health", service_url.trim_end_matches('/'));
    if let Ok(resp) = http
        .get(&url)
        .header("Connection", "close")
        .timeout(timeout)
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<serde_json::Value>().await {
                return val.get("service").and_then(serde_json::Value::as_str)
                    == Some("scu-urp-bridge");
            }
        }
    }
    false
}

async fn wait_health_ready(http: &reqwest::Client, service_url: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut step: u32 = 0;
    while Instant::now() < deadline {
        if probe_health_once(http, service_url, Duration::from_millis(800)).await {
            return true;
        }
        let sleep_ms = if step < 5 { 80 } else if step < 12 { 150 } else { 250 };
        step = step.saturating_add(1);
        tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
    }
    false
}

/// 尝试无窗口自拉起本地 Python 后端并等待 `/api/health` 就绪（单飞防重复拉起）。
pub async fn ensure_local_backend(
    http: &reqwest::Client,
    config: &Config,
    target_url: &str,
    active_token: Option<&str>,
) -> bool {
    if !is_loopback_url(target_url) {
        return false;
    }
    let _guard = LAUNCH_LOCK.lock().await;

    // 拿锁后二次探活：可能并发调用或桌面端已就绪
    if wait_health_ready(http, target_url, Duration::from_millis(350)).await {
        return true;
    }

    let Some((server_dir, root_dir)) = find_server_dir() else {
        tracing::warn!("未能定位 server/app.py，无法自动拉起本地后端");
        return false;
    };
    let Some((py_bin, prefix_args)) = discover_python_bin(&server_dir, root_dir.as_deref()) else {
        tracing::warn!("未能定位可用的 Python 运行时，无法自动拉起本地后端");
        return false;
    };

    let app_py = server_dir.join("app.py");
    let spawn_daemon_py = server_dir.join("spawn_daemon.py");
    let port = extract_port(target_url);
    let data_root = config
        .data_dir
        .clone()
        .unwrap_or_else(|| server_dir.clone());
    let log_dir = data_root.join("data");
    let _ = std::fs::create_dir_all(&log_dir);
    let log_file = log_dir.join("daemon.log");

    let mut cmd = Command::new(&py_bin);
    sanitize_python_cmd(&mut cmd);
    cmd.args(&prefix_args)
        .current_dir(&server_dir)
        .env("SCU_DATA_DIR", &data_root)
        .env("SCU_PORT", port.to_string())
        .env("SCU_HOST_MODE", "mcp")
        .stdin(Stdio::null());

    let effective_tok = active_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| config.load_disk_token())
        .or_else(|| config.resolve_auth_token());
    if let Some(tok) = effective_tok {
        cmd.env("SCU_AUTH_TOKEN", tok);
    }

    let use_launcher = cfg!(windows) && spawn_daemon_py.is_file();
    if use_launcher {
        cmd.arg(&spawn_daemon_py)
            .arg("--app")
            .arg(&app_py)
            .arg("--log")
            .arg(&log_file)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
    } else {
        let log_handle = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_file)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        let err_handle = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_file)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        cmd.arg(&app_py).stdout(log_handle).stderr(err_handle);
    }

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);

    tracing::info!(
        python = %py_bin.display(),
        service_url = %target_url,
        data_dir = %data_root.display(),
        use_launcher,
        "检测到本地后端未启动，正在自动无窗口唤醒..."
    );

    match cmd.spawn() {
        Ok(mut child) => {
            if use_launcher {
                // 等待轻量启动器退出（最长 10s 覆盖 6s 文件锁 + 启动探测）；若返回非零码则立即中止避免空等 12s
                let launcher_ok = tokio::task::spawn_blocking(move || {
                    let deadline = Instant::now() + Duration::from_secs(10);
                    while Instant::now() < deadline {
                        match child.try_wait() {
                            Ok(Some(status)) => return Some(status.success()),
                            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
                            Err(_) => return None,
                        }
                    }
                    None
                })
                .await
                .ok()
                .flatten();

                if launcher_ok == Some(false) {
                    tracing::warn!("spawn_daemon.py 返回非零退出码（可能端口冲突、指纹失配或早退），中止等待");
                    return false;
                }
            } else {
                // 直接启动路径：轮询期间监测子进程是否早退，提前终止无效等待
                let deadline = Instant::now() + Duration::from_secs(12);
                let mut step: u32 = 0;
                while Instant::now() < deadline {
                    if probe_health_once(http, target_url, Duration::from_millis(800)).await {
                        return true;
                    }
                    if let Ok(Some(status)) = child.try_wait() {
                        tracing::warn!("直接启动的本地后端提前退出: {status}");
                        return false;
                    }
                    let sleep_ms = if step < 5 { 80 } else if step < 12 { 150 } else { 250 };
                    step = step.saturating_add(1);
                    tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                }
                return false;
            }
        }
        Err(e) => {
            tracing::warn!("自动拉起后端失败: {e}");
            return false;
        }
    }

    wait_health_ready(http, target_url, Duration::from_secs(12)).await
}
